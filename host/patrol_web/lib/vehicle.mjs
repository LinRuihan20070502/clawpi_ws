// 车辆适配器（design 5.7）：把 rosbridge 的原始话题包装成统一接口。
// 真车用 RosbridgeVehicle，无车演示用 MockVehicle（lib/mock_vehicle.mjs，接口相同）。
//
// 关键约定：
//  - 只发布 /patrol/command、/patrol/cmd_vel、/patrol/gimbal 三个话题；
//    绝不直接发布 /controller/cmd_vel 或 /joint_controller（design 5.7）。
//  - 订阅 /patrol/status、/patrol/event、/map、/scan_raw（design 5.7.1）。

import { EventEmitter } from 'node:events';
import { RosbridgeClient } from './rosbridge.mjs';
import { normalizeGrid } from './grid.mjs';
import { safeJsonParse } from './util.mjs';
import { rosbridgeUrl, videoBase, streamUrl } from './config.mjs';

export const TOPICS = Object.freeze({
  status: '/patrol/status',
  event: '/patrol/event',
  command: '/patrol/command',
  cmdVel: '/patrol/cmd_vel',
  gimbal: '/patrol/gimbal',
  map: '/map',
  scan: '/scan_raw',
});

export const TYPES = Object.freeze({
  string: 'std_msgs/msg/String',
  twist: 'geometry_msgs/msg/Twist',
  jointState: 'sensor_msgs/msg/JointState',
  occupancyGrid: 'nav_msgs/msg/OccupancyGrid',
  laserScan: 'sensor_msgs/msg/LaserScan',
});

export const GIMBAL_JOINTS = Object.freeze(['servo_pitch', 'servo_yaw']);

/** 地图版本号：用 message 里递增的计数，没有就用本地递增。 */
function mapVersionOf(msg, fallback) {
  const info = msg?.info ?? msg;
  const stamp = info?.map_load_time ?? info?.header?.stamp ?? null;
  if (stamp && typeof stamp.sec === 'number') return stamp.sec * 1000 + Math.floor((stamp.nanosec ?? 0) / 1e6);
  return fallback;
}

/** 把 rosbridge 的 /map 消息统一成内部 Grid。 */
export function gridFromOccupancyMessage(msg, prevVersion = 0) {
  if (!msg || !msg.info) throw new TypeError('/map 消息缺少 info 字段');
  const grid = normalizeGrid(msg);
  const info = msg.info;
  grid.resolution = Number(info.resolution ?? grid.resolution);
  grid.width = Number(info.width ?? grid.width);
  grid.height = Number(info.height ?? grid.height);
  if (info.origin?.position) {
    grid.origin = {
      x: Number(info.origin.position.x) || 0,
      y: Number(info.origin.position.y) || 0,
      yaw: quaternionToYaw(info.origin.orientation) ?? 0,
    };
  }
  grid.version = mapVersionOf(msg, prevVersion + 1);
  return grid;
}

/** 四元数 -> yaw（rad）。 */
export function quaternionToYaw(q) {
  if (!q) return null;
  if (typeof q.yaw === 'number') return q.yaw;
  const { x = 0, y = 0, z = 0, w = 1 } = q;
  const siny = 2 * (w * z + x * y);
  const cosy = 1 - 2 * (y * y + z * z);
  return Math.atan2(siny, cosy);
}

/** 统一 /patrol/status 形状（design 5.7.3）。 */
export function normalizeStatus(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const pose = raw.pose && typeof raw.pose === 'object' ? raw.pose : null;
  const gimbal = raw.gimbal && typeof raw.gimbal === 'object' ? raw.gimbal : null;
  const loc = raw.localization && typeof raw.localization === 'object' ? raw.localization : null;
  return {
    mode: typeof raw.mode === 'string' ? raw.mode : null,
    pose: pose
      ? {
        x: Number(pose.x) || 0,
        y: Number(pose.y) || 0,
        yaw: typeof pose.yaw === 'number' ? pose.yaw : (quaternionToYaw(pose) ?? 0),
      }
      : null,
    gimbal: gimbal
      ? { pitch: Number(gimbal.pitch) || 0, yaw: Number(gimbal.yaw) || 0 }
      : null,
    moving: Boolean(raw.moving),
    velocity: raw.velocity && typeof raw.velocity === 'object'
      ? { linear: Number(raw.velocity.linear) || 0, angular: Number(raw.velocity.angular) || 0 }
      : null,
    localization: { ready: Boolean(loc?.ready) },
    mission: raw.mission && typeof raw.mission === 'object' ? raw.mission : null,
    map: raw.map && typeof raw.map === 'object' ? raw.map : null,
    error: raw.error ?? null,
    receivedAt: Date.now(),
  };
}

/** 统一 /patrol/event 形状（design 5.7.4）。 */
export function normalizeEvent(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const type = typeof raw.type === 'string' ? raw.type : null;
  if (!type) return null;
  return {
    type,
    pointId: typeof raw.pointId === 'string' ? raw.pointId : null,
    name: typeof raw.name === 'string' ? raw.name : null,
    code: typeof raw.code === 'string' ? raw.code : null,
    message: typeof raw.message === 'string' ? raw.message : null,
    receivedAt: Date.now(),
  };
}

/** 真车适配器：通过 rosbridge 连接小车的 patrol_agent。 */
export class RosbridgeVehicle extends EventEmitter {
  #cfg;
  #client;
  #status = null;
  #map = null;
  #mapMeta = null;
  #scan = null;
  #scanAt = 0;
  #mapAt = 0;
  #statusAt = 0;

  constructor(cfg) {
    super();
    this.#cfg = cfg;
    this.#client = new RosbridgeClient(rosbridgeUrl(cfg));
    this.#wire();
  }

  get client() {
    return this.#client;
  }

  get connected() {
    return this.#client.state === 'connected';
  }

  get connectionState() {
    return this.#client.state;
  }

  #wire() {
    const c = this.#client;

    c.on('connection', (ev) => {
      this.emit('connection', {
        state: ev.state === 'connected' ? 'connected' : ev.state === 'error' ? 'error' : 'disconnected',
        detail: ev.error ?? null,
      });
      if (ev.state === 'connected') this.#subscribeAll();
    });

    c.on(`topic:${TOPICS.status}`, (msg) => {
      const parsed = typeof msg?.data === 'string' ? safeJsonParse(msg.data, null) : msg;
      const status = normalizeStatus(parsed);
      if (!status) return;
      this.#status = status;
      this.#statusAt = Date.now();
      this.emit('status', status);
    });

    c.on(`topic:${TOPICS.event}`, (msg) => {
      const parsed = typeof msg?.data === 'string' ? safeJsonParse(msg.data, null) : msg;
      const event = normalizeEvent(parsed);
      if (!event) return;
      this.emit('event', event);
    });

    c.on(`topic:${TOPICS.map}`, (msg) => {
      try {
        const grid = gridFromOccupancyMessage(msg, this.#mapMeta?.version ?? 0);
        const prevVersion = this.#mapMeta?.version ?? 0;
        if (grid.version === prevVersion && this.#map) return; // 版本没变，忽略
        this.#map = grid;
        this.#mapAt = Date.now();
        this.#mapMeta = {
          version: grid.version,
          width: grid.width,
          height: grid.height,
          resolution: grid.resolution,
          origin: grid.origin,
          name: this.#mapMeta?.name ?? null,
        };
        this.emit('map', { grid, meta: this.#mapMeta });
      } catch (err) {
        this.emit('connection', { state: 'error', detail: `/map 解析失败: ${err.message}` });
      }
    });

    c.on(`topic:${TOPICS.scan}`, (msg) => {
      this.#scan = msg;
      this.#scanAt = Date.now();
      this.emit('scan', msg);
    });
  }

  #subscribeAll() {
    const c = this.#client;
    c.subscribe(TOPICS.status, TYPES.string, { queueLength: 1 });
    c.subscribe(TOPICS.event, TYPES.string, { queueLength: 10 });
    c.subscribe(TOPICS.map, TYPES.occupancyGrid, { queueLength: 1 });
    c.subscribe(TOPICS.scan, TYPES.laserScan, { queueLength: 1 });
  }

  async connect() {
    this.#client.connect();
  }

  async disconnect() {
    await this.#client.disconnect();
  }

  /** 更新车地址/端口后重连（配置变更时调用）。 */
  async reconfigure(cfg) {
    this.#cfg = cfg;
    await this.#client.disconnect();
    this.#client.setUrl(rosbridgeUrl(cfg));
    this.#client.connect();
  }

  publishCommand(obj) {
    return this.#client.publish(TOPICS.command, TYPES.string, { data: JSON.stringify(obj) });
  }

  publishVelocity({ linear = 0, angular = 0 } = {}) {
    return this.#client.publish(TOPICS.cmdVel, TYPES.twist, {
      linear: { x: linear, y: 0, z: 0 },
      angular: { x: 0, y: 0, z: angular },
    });
  }

  publishGimbal({ pitch = 0, yaw = 0 } = {}) {
    return this.#client.publish(TOPICS.gimbal, TYPES.jointState, {
      name: [...GIMBAL_JOINTS],
      position: [pitch, yaw],
      velocity: [],
      effort: [],
    });
  }

  getStatus() {
    return this.#status;
  }

  getStatusAgeMs() {
    return this.#statusAt ? Date.now() - this.#statusAt : null;
  }

  getScan() {
    return this.#scan;
  }

  getScanAgeMs() {
    return this.#scanAt ? Date.now() - this.#scanAt : null;
  }

  getMap() {
    return this.#map;
  }

  getMapAgeMs() {
    return this.#mapAt ? Date.now() - this.#mapAt : null;
  }

  getMapMeta() {
    return this.#mapMeta;
  }

  /** 用 /map 之外的地图（例如 mock 自建的）替换，保持接口一致。 */
  setMap(grid, meta) {
    this.#map = grid;
    this.#mapAt = Date.now();
    this.#mapMeta = meta ?? {
      version: grid?.version ?? 0,
      width: grid?.width ?? 0,
      height: grid?.height ?? 0,
      resolution: grid?.resolution ?? 0,
      origin: grid?.origin ?? { x: 0, y: 0, yaw: 0 },
      name: null,
    };
    if (grid) this.emit('map', { grid, meta: this.#mapMeta });
  }

  setMapName(name) {
    if (!this.#mapMeta) return;
    this.#mapMeta = { ...this.#mapMeta, name };
  }

  videoBase() {
    return videoBase(this.#cfg);
  }

  streamUrl() {
    return streamUrl(this.#cfg);
  }

  /** 从 web_video_server 抓一帧（design 5.10）。 */
  async snapshot({ timeoutMs = 5000 } = {}) {
    const { fetchSnapshot } = await import('./media.mjs');
    return fetchSnapshot(this.#cfg, { timeoutMs });
  }
}

/** 工厂：按配置创建适配器（mock 与真车同接口，见 CONTRACT 第 8 节）。 */
export async function createVehicle(cfg, { mock = false } = {}) {
  if (mock || cfg.mock?.enabled) {
    const { MockVehicle } = await import('./mock_vehicle.mjs');
    return new MockVehicle(cfg);
  }
  return new RosbridgeVehicle(cfg);
}

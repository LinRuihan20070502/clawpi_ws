// 无车演示用的模拟小车（与 RosbridgeVehicle 同接口，见 CONTRACT 第 8 节）。
//
// 目的：在没有 ClawPi 实车的情况下，端到端跑通「建图 → 标点 → 定位 → 自动巡检
// → 复核 → 报告」全流程，用于前端联调与回归测试。
// 它在一个虚拟房间里模拟：位姿积分、撞墙检测、地图生长、激光雷达、巡检导航、
// 到点事件、抓拍图片。（design 5.7 / 5.9）

import { EventEmitter } from 'node:events';
import {
  makeGrid, normalizeGrid, worldToGrid, gridToWorld, inBounds, setOccupancy, isPassable, occupancyAt,
} from './grid.mjs';
import { encodePNG } from './grid.mjs';
import { isoNow, clamp } from './util.mjs';

const UNKNOWN = -1;
const FREE = 0;
const OCC = 100;

const TICK_MS = 100; // 10 Hz
const MAP_PERIOD_MS = 800;

/** 生成一个带墙和柱子的虚拟房间（10 m × 7.5 m）。 */
export function buildWorld({ width = 200, height = 150, resolution = 0.05 } = {}) {
  const grid = makeGrid({ width, height, resolution, origin: { x: -5, y: -3.75, yaw: 0 }, fill: FREE });
  const set = (gx, gy, v = OCC) => {
    if (inBounds(grid, gx, gy)) setOccupancy(grid, gx, gy, v);
  };
  // 四周围墙
  for (let x = 0; x < width; x += 1) {
    set(x, 0);
    set(x, height - 1);
    for (let t = 0; t < 2; t += 1) { set(x, 1 + t); set(x, height - 2 - t); }
  }
  for (let y = 0; y < height; y += 1) {
    set(0, y);
    set(width - 1, y);
    for (let t = 0; t < 2; t += 1) { set(1 + t, y); set(width - 2 - t, y); }
  }
  // 内部隔断：留出通道
  for (let y = 20; y < 90; y += 1) set(70, y);
  for (let y = 60; y < 130; y += 1) set(130, y);
  // 柱子（0.5 m 见方）
  for (let dx = 0; dx < 10; dx += 1) {
    for (let dy = 0; dy < 10; dy += 1) {
      set(100 + dx, 40 + dy);
      set(40 + dx, 105 + dy);
    }
  }
  return grid;
}

/** 机器人初始位姿：房间左下开阔处。 */
const START_POSE = { x: -4.0, y: -3.0, yaw: 0 };

export class MockVehicle extends EventEmitter {
  #cfg;
  #grid; // 真实环境（模拟器内部知道全部障碍）
  #knownGrid; // 小车“已建图”的部分，逐步揭示
  #pose = { ...START_POSE };
  #gimbal = { pitch: 0, yaw: 0 };
  #mode = 'idle'; // idle | mapping | navigation
  #connected = false;
  #tickTimer = null;
  #mapTimer = null;
  #velocity = { linear: 0, angular: 0 };
  #lastCmdAt = 0;
  #mapVersion = 0;
  #mapName = null;
  #localization = { ready: false };
  #mission = null; // {route, index, state, awaiting}
  #commandQueue = [];
  #scanCache = null;

  constructor(cfg) {
    super();
    this.#cfg = cfg;
    const m = cfg.mock ?? {};
    this.#grid = buildWorld({
      width: m.mapWidth ?? 200,
      height: m.mapHeight ?? 150,
      resolution: m.resolution ?? 0.05,
    });
    this.#knownGrid = makeGrid({
      width: this.#grid.width,
      height: this.#grid.height,
      resolution: this.#grid.resolution,
      origin: this.#grid.origin,
      fill: UNKNOWN,
    });
    this.#reveal();
  }

  // --- 连接 ---------------------------------------------------------------

  async connect() {
    if (this.#connected) return;
    this.#connected = true;
    this.#mode = 'idle';
    this.emit('connection', { state: 'connected', detail: 'mock vehicle' });
    // 立即推一次状态与地图，前端不用等
    this.#emitStatus();
    this.#emitMap();
    this.#tickTimer = setInterval(() => this.#tick(), TICK_MS);
    this.#tickTimer.unref?.();
    this.#mapTimer = setInterval(() => this.#emitMap(), MAP_PERIOD_MS);
    this.#mapTimer.unref?.();
  }

  async disconnect() {
    if (!this.#connected) return;
    this.#connected = false;
    if (this.#tickTimer) clearInterval(this.#tickTimer);
    if (this.#mapTimer) clearInterval(this.#mapTimer);
    this.#tickTimer = null;
    this.#mapTimer = null;
    this.#velocity = { linear: 0, angular: 0 };
    this.#mission = null;
    this.emit('connection', { state: 'disconnected', detail: 'mock vehicle' });
  }

  get connected() {
    return this.#connected;
  }

  get connectionState() {
    return this.#connected ? 'connected' : 'disconnected';
  }

  async reconfigure(cfg) {
    this.#cfg = cfg;
  }

  // --- 下行 ---------------------------------------------------------------

  publishCommand(obj) {
    if (!this.#connected) return false;
    this.#commandQueue.push(obj);
    // 同步处理，保证前端 POST 返回时状态已更新
    while (this.#commandQueue.length) this.#handleCommand(this.#commandQueue.shift());
    return true;
  }

  publishVelocity({ linear = 0, angular = 0 } = {}) {
    if (!this.#connected) return false;
    if (this.#mode !== 'mapping') {
      // 非建图模式下忽略手动速度（自动巡检中拒绝手动控制，design 5.6）
      this.#velocity = { linear: 0, angular: 0 };
      return false;
    }
    this.#velocity = { linear: clamp(linear, -0.5, 0.5), angular: clamp(angular, -1, 1) };
    this.#lastCmdAt = Date.now();
    return true;
  }

  publishGimbal({ pitch = 0, yaw = 0 } = {}) {
    if (!this.#connected) return false;
    const lim = this.#cfg.control?.gimbalMaxDeg ?? { pitchMin: -80, pitchMax: 80, yawMin: -90, yawMax: 90 };
    const rad = (d) => (d * Math.PI) / 180;
    this.#gimbal = {
      pitch: clamp(pitch, rad(lim.pitchMin), rad(lim.pitchMax)),
      yaw: clamp(yaw, rad(lim.yawMin), rad(lim.yawMax)),
    };
    return true;
  }

  // --- 上行快照 -----------------------------------------------------------

  getStatus() {
    return this.#statusObject();
  }

  getStatusAgeMs() {
    return this.#connected ? 0 : null;
  }

  getScan() {
    if (!this.#connected) return null;
    if (!this.#scanCache) this.#scanCache = { at: 0, msg: null };
    if (Date.now() - this.#scanCache.at < 100 && this.#scanCache.msg) return this.#scanCache.msg;
    this.#scanCache = { at: Date.now(), msg: this.#buildScan() };
    return this.#scanCache.msg;
  }

  getScanAgeMs() {
    return this.#connected ? 0 : null;
  }

  getMap() {
    return this.#connected ? this.#knownGrid : null;
  }

  getMapAgeMs() {
    return this.#connected ? 0 : null;
  }

  getMapMeta() {
    if (!this.#connected) return null;
    return {
      version: this.#mapVersion,
      width: this.#knownGrid.width,
      height: this.#knownGrid.height,
      resolution: this.#knownGrid.resolution,
      origin: { ...this.#knownGrid.origin },
      name: this.#mapName,
    };
  }

  setMap() { /* mock 不接受外部地图 */ }

  setMapName(name) {
    this.#mapName = name;
  }

  videoBase() {
    return 'mock://video';
  }

  streamUrl() {
    return '/api/video/stream'; // mock 的前端走 SSE 推送的伪流，实际由 server 处理
  }

  /** 生成一张“抓拍图”：虚拟场景俯视图 + 机器人位置标记（PNG）。 */
  async snapshot() {
    if (!this.#connected) throw new Error('mock 未连接');
    const width = 640;
    const height = 480;
    const px = Buffer.alloc(width * height * 3);
    const { gx, gy } = worldToGrid(this.#grid, this.#pose.x, this.#pose.y);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        // 把地图区域缩放铺满画面
        const sxc = clamp(Math.floor((x / width) * this.#grid.width), 0, this.#grid.width - 1);
        const syc = clamp(Math.floor((y / height) * this.#grid.height), 0, this.#grid.height - 1);
        const v = occupancyAt(this.#grid, sxc, syc);
        const i = (y * width + x) * 3;
        if (v === UNKNOWN) { px[i] = 240; px[i + 1] = 240; px[i + 2] = 240; }
        else if (v === FREE) { px[i] = 245; px[i + 1] = 244; px[i + 2] = 240; }
        else { px[i] = 70; px[i + 1] = 72; px[i + 2] = 80; }
      }
    }
    // 画一个 20px 的红色方块表示机器人
    const cx = Math.floor((gx / this.#grid.width) * width);
    const cy = Math.floor((gy / this.#grid.height) * height);
    for (let dy = -10; dy <= 10; dy += 1) {
      for (let dx = -10; dx <= 10; dx += 1) {
        const x = cx + dx;
        const y = cy + dy;
        if (x < 0 || y < 0 || x >= width || y >= height) continue;
        const i = (y * width + x) * 3;
        px[i] = 220; px[i + 1] = 60; px[i + 2] = 50;
      }
    }
    return { buffer: encodePNG(width, height, px, 3), mime: 'image/png' };
  }

  // --- 命令处理 -----------------------------------------------------------

  #handleCommand(cmd) {
    if (!cmd || typeof cmd !== 'object') return;
    switch (cmd.cmd) {
      case 'set_mode': return this.#cmdSetMode(cmd);
      case 'save_map': return this.#cmdSaveMap(cmd);
      case 'set_initial_pose': return this.#cmdSetInitialPose(cmd);
      case 'start_patrol': return this.#cmdStartPatrol(cmd);
      case 'continue': return this.#cmdContinue();
      case 'stop': return this.#cmdStop();
      case 'heartbeat': return; // 心跳无需回应
      default: return;
    }
  }

  #cmdSetMode(cmd) {
    if (cmd.mode === 'mapping') {
      this.#mode = 'mapping';
      this.#localization = { ready: false };
      this.#mission = null;
    } else if (cmd.mode === 'navigation') {
      this.#mode = 'navigation';
      this.#mapName = typeof cmd.map === 'string' ? cmd.map : this.#mapName;
      // 模拟 AMCL 需要一点时间收敛
      setTimeout(() => {
        if (this.#mode !== 'navigation') return;
        this.#localization = { ready: true };
        this.#emitStatus();
      }, 600).unref?.();
    }
    this.#emitStatus();
  }

  #cmdSaveMap(cmd) {
    if (typeof cmd.name === 'string' && cmd.name) this.#mapName = cmd.name;
    this.#emitMap();
    this.emit('event', {
      type: 'map_saved', pointId: null, name: this.#mapName, code: null, message: null, receivedAt: Date.now(),
    });
  }

  #cmdSetInitialPose(cmd) {
    if (typeof cmd.x === 'number') this.#pose.x = cmd.x;
    if (typeof cmd.y === 'number') this.#pose.y = cmd.y;
    if (typeof cmd.yaw === 'number') this.#pose.yaw = cmd.yaw;
    this.#localization = { ready: true };
    this.#emitStatus();
  }

  #cmdStartPatrol(cmd) {
    const route = Array.isArray(cmd.route) ? cmd.route.filter((p) => p && Number.isFinite(p.x) && Number.isFinite(p.y)) : [];
    if (route.length === 0) {
      this.emit('event', {
        type: 'error', pointId: null, name: null, code: 'empty_route', message: '巡检路线为空', receivedAt: Date.now(),
      });
      return;
    }
    this.#mission = {
      route,
      index: 0,
      state: 'running',
      // 第一个点立即视为“已到达”，让上位机流程立刻走起来
      awaitingContinue: false,
      arrivedEmitted: false,
    };
    this.#mode = 'navigation';
    this.#velocity = { linear: 0, angular: 0 };
    this.#emitStatus();
  }

  #cmdContinue() {
    if (!this.#mission) return;
    // 重复的 continue 直接忽略：真实小车也只在等待时接受，避免越过点位
    if (!this.#mission.awaitingContinue) return;
    this.#mission.awaitingContinue = false;
    this.#mission.arrivedEmitted = false;
    this.#mission.index += 1;
    if (this.#mission.index >= this.#mission.route.length) {
      this.#mission.state = 'finished';
      this.#emitStatus();
      this.emit('event', {
        type: 'mission_finished', pointId: null, name: null, code: null, message: null, receivedAt: Date.now(),
      });
      // 任务结束后回到起点
      this.#pose = { ...START_POSE };
      this.#mission = null;
      this.#mode = 'navigation';
      this.#emitStatus();
    } else {
      this.#emitStatus();
    }
  }

  #cmdStop() {
    this.#mission = null;
    this.#velocity = { linear: 0, angular: 0 };
    this.#emitStatus();
  }

  // --- 模拟循环 -----------------------------------------------------------

  #tick() {
    if (!this.#connected) return;
    this.#integratePose();
    if (this.#mission && this.#mission.state === 'running') this.#driveMission();
    this.#reveal();
    this.#emitStatus();
  }

  #integratePose() {
    const now = Date.now();
    const staleMs = this.#cfg.control?.teleopStaleMs ?? 350;
    if (now - this.#lastCmdAt > staleMs) this.#velocity = { linear: 0, angular: 0 };
    const v = this.#velocity;
    if (v.linear === 0 && v.angular === 0) return;
    const dt = TICK_MS / 1000;
    const nextYaw = this.#pose.yaw + v.angular * dt;
    const nx = this.#pose.x + Math.cos(nextYaw) * v.linear * dt;
    const ny = this.#pose.y + Math.sin(nextYaw) * v.linear * dt;
    // 撞墙检测：目标格不可通行则只转不走
    const { gx, gy } = worldToGrid(this.#grid, nx, ny);
    if (isPassable(this.#grid, gx, gy)) {
      this.#pose.x = nx;
      this.#pose.y = ny;
      this.#pose.yaw = nextYaw;
    } else {
      this.#pose.yaw = nextYaw;
    }
  }

  #driveMission() {
    const m = this.#mission;
    if (!m || m.state !== 'running') return;
    const target = m.route[m.index];
    if (!target) return;
    if (m.awaitingContinue) {
      this.#velocity = { linear: 0, angular: 0 };
      return;
    }
    const dx = target.x - this.#pose.x;
    const dy = target.y - this.#pose.y;
    const dist = Math.hypot(dx, dy);
    const arriveTol = 0.12;
    if (dist <= arriveTol) {
      // 到位：对准 yaw，然后发事件等上位机 continue
      if (typeof target.yaw === 'number') this.#pose.yaw = target.yaw;
      if (Array.isArray(target.gimbal) && target.gimbal.length === 2) {
        this.#gimbal = { pitch: Number(target.gimbal[0]) || 0, yaw: Number(target.gimbal[1]) || 0 };
      }
      this.#velocity = { linear: 0, angular: 0 };
      if (!m.arrivedEmitted) {
        m.arrivedEmitted = true;
        m.awaitingContinue = true;
        this.emit('event', {
          type: 'waypoint_arrived',
          pointId: typeof target.id === 'string' ? target.id : null,
          name: null,
          code: null,
          message: null,
          receivedAt: Date.now(),
        });
      }
      return;
    }
    // 朝目标转向 + 前进（简单比例控制，mock 无需真实避障）
    const desiredYaw = Math.atan2(dy, dx);
    let err = desiredYaw - this.#pose.yaw;
    while (err > Math.PI) err -= 2 * Math.PI;
    while (err < -Math.PI) err += 2 * Math.PI;
    const angular = clamp(err * 2.0, -0.8, 0.8);
    const linear = Math.abs(err) > 0.6 ? 0.02 : Math.min(0.45, dist * 1.2);
    this.#velocity = { linear, angular };
    const dt = TICK_MS / 1000;
    const nextYaw = this.#pose.yaw + angular * dt;
    const nx = this.#pose.x + Math.cos(nextYaw) * linear * dt;
    const ny = this.#pose.y + Math.sin(nextYaw) * linear * dt;
    const { gx, gy } = worldToGrid(this.#grid, nx, ny);
    if (isPassable(this.#grid, gx, gy)) {
      this.#pose.x = nx;
      this.#pose.y = ny;
      this.#pose.yaw = nextYaw;
    } else {
      // 简单脱困：原地转向
      this.#pose.yaw = nextYaw;
    }
    this.#pose.yaw = Math.atan2(Math.sin(this.#pose.yaw), Math.cos(this.#pose.yaw));
  }

  /**
   * 按激光射线揭示地图（模拟 SLAM 逐步建图）。
   *
   * 之前用固定半径的圆揭示是错的：真实 SLAM 会沿每条雷达射线一直标记自由格到
   * 命中障碍为止，因此开阔房间一次扫描就能揭示很大面积（这与质量指标
   * 「自由空间 ≥ 6 m²」的量纲一致）。这里复用与 #buildScan 相同的射线模型。
   */
  #reveal() {
    const { gx: ox, gy: oy } = worldToGrid(this.#grid, this.#pose.x, this.#pose.y);
    const step = 0.05;
    const rangeMax = this.#cfg.thresholds?.scanRangeMax ?? 8;
    const rayCount = 181;
    const angleInc = (2 * Math.PI) / (rayCount - 1);
    let changed = false;

    const mark = (x, y, value) => {
      if (!inBounds(this.#knownGrid, x, y)) return;
      const idx = y * this.#knownGrid.width + x;
      if (this.#knownGrid.data[idx] === value) return;
      this.#knownGrid.data[idx] = value;
      changed = true;
    };

    // 一个格子的距离内（最近的标记）也要算作已知
    mark(ox, oy, FREE);

    for (let i = 0; i < rayCount; i += 1) {
      const a = this.#pose.yaw - Math.PI + i * angleInc;
      const cos = Math.cos(a);
      const sin = Math.sin(a);
      let prevX = ox;
      let prevY = oy;
      for (let r = step; r <= rangeMax; r += step) {
        const { gx, gy } = worldToGrid(this.#grid, this.#pose.x + cos * r, this.#pose.y + sin * r);
        if (!inBounds(this.#grid, gx, gy)) { mark(prevX, prevY, OCC); break; }
        if (occupancyAt(this.#grid, gx, gy) >= 50) {
          // 命中的障碍格标记为占用，终止这条射线
          mark(gx, gy, OCC);
          break;
        }
        mark(gx, gy, FREE);
        prevX = gx;
        prevY = gy;
      }
    }
    if (changed) this.#emitMap();
  }

  #emitMap() {
    if (!this.#connected) return;
    // 定时推送递增版本，便于上层统计地图新鲜度（design 5.8）
    this.#mapVersion += 1;
    this.#knownGrid.version = this.#mapVersion;
    if (this.#mapName) this.#knownGrid.name = this.#mapName;
    this.emit('map', { grid: this.#knownGrid, meta: this.getMapMeta() });
  }

  #buildScan() {
    const rayCount = 181;
    const angleMin = -Math.PI;
    const angleInc = (2 * Math.PI) / (rayCount - 1);
    const rangeMax = this.#cfg.thresholds?.scanRangeMax ?? 8;
    const ranges = new Array(rayCount);
    const step = 0.05;
    for (let i = 0; i < rayCount; i += 1) {
      const a = this.#pose.yaw + angleMin + i * angleInc;
      const cos = Math.cos(a);
      const sin = Math.sin(a);
      let d = rangeMax;
      for (let r = step; r <= rangeMax; r += step) {
        const x = this.#pose.x + cos * r;
        const y = this.#pose.y + sin * r;
        const { gx, gy } = worldToGrid(this.#grid, x, y);
        if (!inBounds(this.#grid, gx, gy)) { d = r; break; }
        if (occupancyAt(this.#grid, gx, gy) >= 50) { d = r; break; }
      }
      // 少量噪声，模拟真实雷达
      ranges[i] = d >= rangeMax ? Infinity : Math.max(0.02, d + (Math.random() - 0.5) * 0.01);
    }
    return {
      header: { stamp: { sec: Math.floor(Date.now() / 1000), nanosec: (Date.now() % 1000) * 1e6 } },
      angle_min: angleMin,
      angle_max: angleMin + angleInc * (rayCount - 1),
      angle_increment: angleInc,
      range_min: this.#cfg.thresholds?.scanRangeMin ?? 0.1,
      range_max: rangeMax,
      ranges,
      receivedAt: Date.now(),
    };
  }

  #statusObject() {
    const m = this.#mission;
    return {
      mode: this.#mode,
      pose: { ...this.#pose },
      gimbal: { ...this.#gimbal },
      moving: this.#velocity.linear !== 0 || this.#velocity.angular !== 0,
      velocity: { linear: this.#velocity.linear, angular: this.#velocity.angular },
      localization: { ready: this.#localization.ready },
      mission: m
        ? { state: m.state, currentIndex: m.index, total: m.route.length }
        : null,
      map: this.#mapName ? { name: this.#mapName } : null,
      error: null,
      receivedAt: Date.now(),
    };
  }

  #emitStatus() {
    if (!this.#connected) return;
    this.emit('status', this.#statusObject());
  }
}

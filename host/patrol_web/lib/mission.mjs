// 自动巡检任务状态机（design 5.9 / 5.10）。
//
// 职责：
//  - 把 TSP 路线通过 /patrol/command 的 start_patrol 发给小车
//  - 处理 waypoint_arrived：抓拍 -> 落盘 -> 点位置 pending -> 发 continue
//  - 处理 mission_finished / error
//  - 心跳、超时、重试、停止
//  - 每一步都把会话写盘，并在状态变化时通过 onUpdate 通知上层（-> SSE）
//
// 与其余模块的边界：不直接碰 HTTP，不直接连 rosbridge（只用 VehicleAdapter 接口）。

import { EventEmitter } from 'node:events';
import { isoNow, sleep } from './util.mjs';
import {
  saveSession, addPhoto, updatePoint, findPoint, findAutoPhotoForPoint,
} from './session.mjs';
import { savePhotoFile } from './media.mjs';

export const MISSION_STATES = Object.freeze([
  'idle', 'running', 'waiting_photo', 'returning', 'finished', 'aborted', 'error',
]);

/** 把点位转成 start_patrol 的 route 项（design 5.7.2）。 */
export function routeItemForPoint(point) {
  return {
    id: point.id,
    x: round3(point.x),
    y: round3(point.y),
    yaw: round3(point.yaw ?? 0),
    gimbal: [round3(point.gimbalPitch ?? 0), round3(point.gimbalYaw ?? 0)],
  };
}

function round3(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 1000) / 1000 : 0;
}

export class MissionRunner extends EventEmitter {
  #cfg;
  #dataDir;
  #vehicle;
  #session = null;
  #heartbeatTimer = null;
  #photoTimer = null;
  #photoHandling = false;
  #lastEventAt = 0;
  #stopped = false;

  constructor({ dataDir, cfg, vehicle }) {
    super();
    this.#dataDir = dataDir;
    this.#cfg = cfg;
    this.#vehicle = vehicle;
    this.#wire();
  }

  get cfg() {
    return this.#cfg;
  }

  setConfig(cfg) {
    this.#cfg = cfg;
    if (this.#heartbeatTimer) this.#restartHeartbeat();
  }

  get session() {
    return this.#session;
  }

  get mission() {
    return this.#session?.mission ?? null;
  }

  get running() {
    const s = this.#session?.mission?.state;
    return s === 'running' || s === 'waiting_photo';
  }

  #wire() {
    this.#vehicle.on('event', (ev) => {
      this.#handleVehicleEvent(ev).catch((err) => {
        this.emit('error', { code: 'mission_internal', message: err.message });
      });
    });
  }

  /** 开始自动巡检：把顺序路线发给小车。 */
  async start({ session, orderedPoints, legs, totalMeters, startPose }) {
    if (this.running) throw Object.assign(new Error('自动巡检已在进行中'), { statusCode: 409 });
    if (!Array.isArray(orderedPoints) || orderedPoints.length === 0) {
      throw Object.assign(new Error('巡检路线为空'), { statusCode: 400 });
    }
    this.#stopped = false;
    this.#session = session;
    const route = orderedPoints.map(routeItemForPoint);
    const mission = {
      state: 'running',
      startPose: {
        x: round3(startPose?.x ?? 0),
        y: round3(startPose?.y ?? 0),
        yaw: round3(startPose?.yaw ?? 0),
      },
      route: orderedPoints.map((p) => p.id),
      legs: Array.isArray(legs) ? legs : [],
      totalMeters: round3(totalMeters ?? 0),
      startedAt: isoNow(),
      endedAt: null,
      currentIndex: 0,
      photos: [],
      error: null,
    };
    session.mission = mission;
    session.phase = 'patrolling';
    // 巡检前把旧状态复位：即将重新拍照复核
    for (const p of orderedPoints) p.status = 'pending';
    saveSession(this.#dataDir, session);

    this.#emitUpdate();
    const sent = this.#vehicle.publishCommand({ cmd: 'start_patrol', route });
    if (!sent) {
      mission.state = 'error';
      mission.error = { code: 'vehicle_offline', message: '车辆未连接，无法开始自动巡检' };
      saveSession(this.#dataDir, session);
      this.#emitUpdate();
      throw Object.assign(new Error(mission.error.message), { statusCode: 409 });
    }
    this.#restartHeartbeat();
    this.emit('started', mission);
    return mission;
  }

  /** 停止巡检并让小车停车。 */
  async stop(reason = 'operator') {
    this.#stopped = true;
    this.#clearTimers();
    if (!this.#session) return null;
    const mission = this.#session.mission;
    if (mission && (mission.state === 'running' || mission.state === 'waiting_photo')) {
      this.#vehicle.publishCommand({ cmd: 'stop' });
      this.#vehicle.publishVelocity({ linear: 0, angular: 0 });
      mission.state = 'aborted';
      mission.endedAt = isoNow();
      mission.error = { code: 'aborted', message: `巡检已停止（${reason}）` };
      this.#session.phase = 'ready';
      saveSession(this.#dataDir, this.#session);
      this.#emitUpdate();
      this.emit('stopped', { mission, reason });
    }
    return mission ?? null;
  }

  /** 会话被删除/结束时的清理。 */
  detach() {
    this.#clearTimers();
    this.#stopped = true;
    this.#session = null;
    this.#photoHandling = false;
  }

  /** 手动重试当前等待中的照片（前端「重试」按钮）。 */
  async retryPhoto() {
    if (!this.#session?.mission) return null;
    const mission = this.#session.mission;
    if (mission.state !== 'waiting_photo') {
      throw Object.assign(new Error('当前没有等待中的照片'), { statusCode: 409 });
    }
    const pointId = mission.route[mission.currentIndex];
    if (!pointId) throw Object.assign(new Error('当前点位不存在'), { statusCode: 409 });
    await this.#captureForPoint(pointId, { isRetry: true });
    return mission;
  }

  // --- 事件处理 -----------------------------------------------------------

  async #handleVehicleEvent(ev) {
    this.#lastEventAt = Date.now();
    if (!this.#session?.mission) return;
    const mission = this.#session.mission;

    switch (ev.type) {
      case 'waypoint_arrived': {
        if (mission.state !== 'running' && mission.state !== 'waiting_photo') return;
        const pointId = ev.pointId ?? mission.route[mission.currentIndex] ?? null;
        if (!pointId) {
          this.emit('error', { code: 'unknown_point', message: 'waypoint_arrived 缺少 pointId' });
          return;
        }
        const idx = mission.route.indexOf(pointId);
        if (idx >= 0) mission.currentIndex = idx;
        mission.state = 'waiting_photo';
        saveSession(this.#dataDir, this.#session);
        this.#emitUpdate();
        await this.#captureForPoint(pointId, { isRetry: false });
        return;
      }
      case 'mission_finished': {
        if (mission.state === 'aborted' || mission.state === 'finished') return;
        mission.state = 'finished';
        mission.endedAt = isoNow();
        mission.currentIndex = mission.route.length;
        this.#session.phase = 'review';
        this.#clearTimers();
        saveSession(this.#dataDir, this.#session);
        this.#emitUpdate();
        this.emit('finished', mission);
        return;
      }
      case 'map_saved': {
        if (ev.name) this.#vehicle.setMapName?.(ev.name);
        this.emit('vehicle', { type: 'map_saved', name: ev.name });
        return;
      }
      case 'error': {
        mission.state = 'error';
        mission.error = { code: ev.code ?? 'vehicle_error', message: ev.message ?? '小车报告错误' };
        mission.endedAt = isoNow();
        this.#clearTimers();
        saveSession(this.#dataDir, this.#session);
        this.#emitUpdate();
        this.emit('error', mission.error);
        return;
      }
      default:
        this.emit('vehicle', ev);
    }
  }

  /** 抓拍 + 落盘 + 更新点位 + 发 continue。失败则重试，最终报错并等待人工重试。 */
  async #captureForPoint(pointId, { isRetry }) {
    if (this.#photoHandling) return;
    this.#photoHandling = true;
    const mission = this.#session.mission;
    const retries = Math.max(0, Number(this.#cfg.mission?.photoRetries ?? 2));
    let lastErr = null;

    this.#clearPhotoTimeout();
    try {
      for (let attempt = 0; attempt <= retries; attempt += 1) {
        if (this.#stopped) return;
        try {
          const { buffer, mime } = await this.#snapshotWithTimeout(
            Number(this.#cfg.mission?.arrivePhotoTimeoutMs ?? 15000),
          );
          // 抓拍成功：照片 id 先定下来，便于与点位关联
          const photoId = this.#nextPhotoId();
          const rel = savePhotoFile(this.#dataDir, this.#session.id, photoId, buffer);
          if (!rel) throw new Error('抓拍内容不是有效图片');
          const point = findPoint(this.#session, pointId);
          const photo = {
            id: photoId,
            type: 'auto',
            pointId,
            file: rel, // savePhotoFile 已按真实 mime 决定扩展名
            capturedAt: isoNow(),
            label: point?.label ?? '',
          };
          this.#session.photos.push(photo);
          if (point) point.status = 'pending';
          const existing = mission.photos.findIndex((p) => p.pointId === pointId);
          const entry = { pointId, photoId };
          if (existing >= 0) mission.photos[existing] = entry;
          else mission.photos.push(entry);
          mission.state = 'running';
          saveSession(this.#dataDir, this.#session);
          this.#emitUpdate();
          this.emit('photo', { photo, pointId });
          this.#vehicle.publishCommand({ cmd: 'continue' });
          return;
        } catch (err) {
          lastErr = err;
          if (attempt < retries) {
            this.emit('log', {
              level: 'warn',
              message: `点位 ${pointId} 抓拍失败（第 ${attempt + 1} 次）：${err.message}，准备重试`,
              at: isoNow(),
            });
            await sleep(600);
          }
        }
      }
      // 全部尝试失败：点位留 pending，任务停在 waiting_photo，等人工重试
      const point = findPoint(this.#session, pointId);
      if (point) point.status = 'pending';
      if (mission) {
        mission.error = {
          code: 'photo_failed',
          message: `点位 ${pointId} 抓拍失败：${lastErr?.message ?? '未知错误'}`,
        };
      }
      saveSession(this.#dataDir, this.#session);
      this.#emitUpdate();
      this.emit('error', mission?.error ?? { code: 'photo_failed', message: '抓拍失败' });
      this.#startPhotoTimeout();
    } finally {
      this.#photoHandling = false;
    }
  }

  /** 等待拍照超时的保护：超时后提示人工处理（不自动跳过，design 5.7.4）。 */
  #startPhotoTimeout() {
    this.#clearPhotoTimeout();
    const ms = Number(this.#cfg.mission?.arrivePhotoTimeoutMs ?? 15000) * 2;
    this.#photoTimer = setTimeout(() => {
      this.#photoTimer = null;
      if (this.#session?.mission?.state === 'waiting_photo') {
        this.emit('error', {
          code: 'photo_pending',
          message: '照片仍未获取，可点击重试或停止巡检',
        });
      }
    }, ms);
    this.#photoTimer.unref?.();
  }

  #clearPhotoTimeout() {
    if (this.#photoTimer) {
      clearTimeout(this.#photoTimer);
      this.#photoTimer = null;
    }
  }

  async #snapshotWithTimeout(ms) {
    let timer;
    try {
      return await Promise.race([
        this.#vehicle.snapshot(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`抓拍超时（${ms} ms）`)), ms);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  #nextPhotoId() {
    let max = 0;
    for (const ph of this.#session.photos) {
      const m = /^ph(\d+)$/.exec(ph.id);
      if (m) max = Math.max(max, Number(m[1]));
    }
    return `ph${max + 1}`;
  }

  // --- 心跳 ---------------------------------------------------------------

  #restartHeartbeat() {
    this.#clearHeartbeat();
    const interval = Math.max(250, Number(this.#cfg.mission?.heartbeatMs ?? 1000));
    this.#heartbeatTimer = setInterval(() => {
      if (!this.running) {
        this.#clearHeartbeat();
        return;
      }
      this.#vehicle.publishCommand({ cmd: 'heartbeat' });
    }, interval);
    this.#heartbeatTimer.unref?.();
  }

  #clearHeartbeat() {
    if (this.#heartbeatTimer) {
      clearInterval(this.#heartbeatTimer);
      this.#heartbeatTimer = null;
    }
  }

  #clearTimers() {
    this.#clearHeartbeat();
    this.#clearPhotoTimeout();
  }

  #emitUpdate() {
    this.emit('update', {
      mission: this.#session?.mission ?? null,
      phase: this.#session?.phase ?? null,
      sessionId: this.#session?.id ?? null,
    });
  }
}

/**
 * 复核：把前端提交的点状态写回会话，并结束任务。
 * 仍有 pending 点时拒绝归档（design 5.10 要求先复核）。
 */
export function applyReview(dataDir, session, updates) {
  if (!Array.isArray(updates)) throw Object.assign(new Error('updates 必须是数组'), { statusCode: 400 });
  for (const item of updates) {
    if (!item || typeof item !== 'object') continue;
    const point = findPoint(session, item.id);
    if (!point) continue;
    if (item.status !== undefined) {
      if (!['normal', 'abnormal'].includes(item.status)) {
        throw Object.assign(new Error(`复核状态只能是 normal/abnormal，收到 ${item.status}`), { statusCode: 400 });
      }
      point.status = item.status;
    }
    if (item.note !== undefined) point.note = String(item.note).slice(0, 2000);
  }
  const stillPending = session.points.filter((p) => p.status === 'pending');
  const mission = session.mission;
  if (stillPending.length === 0 && mission && mission.state === 'finished') {
    session.phase = 'finished';
  }
  saveSession(dataDir, session);
  return { session, stillPending };
}

/** 任务摘要（给 /api/state 和前端进度条用）。 */
export function missionSummary(session) {
  const m = session?.mission;
  if (!m) return null;
  const total = Array.isArray(m.route) ? m.route.length : 0;
  return {
    state: m.state,
    total,
    currentIndex: m.currentIndex ?? 0,
    route: m.route ?? [],
    totalMeters: m.totalMeters ?? 0,
    startedAt: m.startedAt ?? null,
    endedAt: m.endedAt ?? null,
    photoCount: Array.isArray(m.photos) ? m.photos.length : 0,
    error: m.error ?? null,
  };
}

export { findAutoPhotoForPoint, addPhoto, updatePoint };

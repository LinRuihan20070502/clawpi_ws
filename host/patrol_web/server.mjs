// ClawPi 巡检系统 —— 上位机后端（design 5.5 / 5.6 / 5.7）。
//
// 零 npm 依赖：node:http + node:fs + node:zlib；原生 WebSocket 连 rosbridge。
// 职责：
//   1. 提供 REST API（会话、标点、照片、自动巡检、报告、配置）
//   2. 提供 SSE 事件流（状态/地图/照片/错误）
//   3. 静态文件服务（public/）
//   4. 控制下行（20 Hz 生成 cmd_vel、云台积分）与安全归零（design 5.6）
//   5. 图传代理（MJPEG）与照片快照
//
// 启动：node server.mjs [--mock] [--port 8090] [--data-dir <path>]

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';

import {
  DEFAULT_DATA_DIR, ROOT, ConfigError, loadConfig, patchConfig, saveConfig, sessionPaths,
} from './lib/config.mjs';
import { clamp, clampNumber, isoNow, isFiniteNumber, safeJsonParse, JSON_BODY_LIMIT, shortId } from './lib/util.mjs';
import * as gridLib from './lib/grid.mjs';
import {
  createSession, loadSession, loadActiveSession, setActiveSessionId, saveSession,
  addPoint, updatePoint, removePoint, findPoint, addPhoto, findPhoto, summarize,
  writeMapFiles, loadMapJson, loadMapPng, listSessions, normalizeSession,
  SESSION_MODES,
} from './lib/session.mjs';
import {
  fetchSnapshot, probeVideo, openMjpegStream, readPhotoFile, savePhotoFile, toDataUrl, sniffImageMime,
} from './lib/media.mjs';
import { createVehicle } from './lib/vehicle.mjs';
import { MissionRunner, applyReview, missionSummary } from './lib/mission.mjs';
import { evaluateQuality, pointReachability, pointClearances } from './lib/quality.mjs';
import { planPatrolRoute } from './lib/planner.mjs';
import { generateReportHTML } from './lib/report.mjs';

const VERSION = '0.2.0';
const PUBLIC_DIR = path.join(ROOT, 'public');

// ---------------------------------------------------------------------------
// 命令行参数
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const opts = { mock: false, port: null, host: null, dataDir: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--mock') opts.mock = true;
    else if (a === '--port') opts.port = Number(argv[++i]);
    else if (a.startsWith('--port=')) opts.port = Number(a.slice(7));
    else if (a === '--host') opts.host = argv[++i];
    else if (a.startsWith('--host=')) opts.host = a.slice(7);
    else if (a === '--data-dir') opts.dataDir = argv[++i];
    else if (a.startsWith('--data-dir=')) opts.dataDir = a.slice(11);
    else if (a === '--help' || a === '-h') opts.help = true;
  }
  return opts;
}

// ---------------------------------------------------------------------------
// 应用状态
// ---------------------------------------------------------------------------

class PatrolApp extends EventEmitter {
  dataDir;
  cfg;
  vehicle = null;
  mission = null;
  session = null;
  mock = false;
  startedAt = Date.now();

  // 控制下行状态（design 5.6）
  teleop = { forward: 0, turn: 0, at: 0 };
  gimbalTarget = { pitch: 0, yaw: 0 }; // 弧度
  gimbalInput = { up: false, down: false, left: false, right: false };
  controlTimer = null;

  // 质量与图传状态
  lastQuality = null;
  videoStatus = { state: 'unknown', error: null, checkedAt: 0 };
  lastMapUpdateAt = 0;
  lastStatusAt = 0;
  recentErrors = [];

  sseClients = new Set();
  stateTimer = null;
  lastStatePush = 0;
}

const app = new PatrolApp();

function pushError(message, detail) {
  const entry = { message: String(message), detail: detail ? String(detail) : null, at: isoNow() };
  app.recentErrors.push(entry);
  if (app.recentErrors.length > 30) app.recentErrors.shift();
  broadcast('error', { message: entry.message, detail: entry.detail });
  console.error(`[patrol] ${entry.message}${entry.detail ? ` (${entry.detail})` : ''}`);
}

// ---------------------------------------------------------------------------
// SSE
// ---------------------------------------------------------------------------

function sseWrite(res, event, data) {
  try {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  } catch {
    /* 客户端已断开，close 事件会清理 */
  }
}

function broadcast(event, data) {
  if (app.sseClients.size === 0) return;
  for (const res of app.sseClients) sseWrite(res, event, data);
}

/** 节流后的全量状态推送（≤5 Hz，design 5.12）。 */
function broadcastState({ force = false } = {}) {
  const now = Date.now();
  if (!force && now - app.lastStatePush < 200) return;
  app.lastStatePush = now;
  if (app.sseClients.size === 0) return;
  const state = buildState();
  broadcast('state', { serverTime: isoNow(), state });
}

// ---------------------------------------------------------------------------
// 状态汇总（CONTRACT 7.1）
// ---------------------------------------------------------------------------

function vehicleInfo() {
  const v = app.vehicle;
  if (!v) {
    return {
      mode: null,
      pose: null,
      gimbal: null,
      moving: false,
      localizationReady: false,
      statusAgeMs: null,
      mission: null,
    };
  }
  const st = v.getStatus?.() ?? null;
  const age = v.getStatusAgeMs?.() ?? null;
  return {
    mode: st?.mode ?? null,
    pose: st?.pose ?? null,
    gimbal: st?.gimbal ?? { pitch: app.gimbalTarget.pitch, yaw: app.gimbalTarget.yaw },
    moving: Boolean(st?.moving),
    localizationReady: Boolean(st?.localization?.ready),
    statusAgeMs: age,
    mission: st?.mission ?? null,
  };
}

function connectionInfo() {
  let rosbridge = 'disconnected';
  const state = app.vehicle?.connectionState;
  if (state === 'connected') rosbridge = 'connected';
  else if (state === 'connecting') rosbridge = 'connecting';
  const lastError =
    app.recentErrors.length > 0 ? app.recentErrors[app.recentErrors.length - 1].message : null;
  return {
    rosbridge,
    video: app.videoStatus.state,
    lastError,
  };
}

/** 当前质量评估（含最新的地图/雷达/点信息）。 */
function computeQuality({ missionRunning = app.mission?.running ?? false } = {}) {
  const v = app.vehicle;
  const cfg = app.cfg;
  const session = app.session;
  const grid = v?.getMap?.() ?? null;
  const scan = v?.getScan?.() ?? null;
  const status = v?.getStatus?.();
  const scanAgeMs = v?.getScanAgeMs?.() ?? null;
  const mapAgeMs = v?.getMapAgeMs?.() ?? null;
  const thresholds = cfg.thresholds;

  // 雷达新鲜度用“主机的接收时刻”反推，避免车端与上位机时钟不同步导致年龄为负/巨大
  // （design 5.8：雷达数据新鲜度 <= 0.5 s）。
  const scanForQuality = scan
    ? {
      ranges: scan.ranges,
      stamp: scanAgeMs === null ? undefined : Date.now() - scanAgeMs,
    }
    : null;

  return evaluateQuality({
    grid,
    scan: scanForQuality,
    scanAgeSec: scanAgeMs === null ? null : scanAgeMs / 1000,
    lastMapUpdateAgeSec: mapAgeMs === null ? null : mapAgeMs / 1000,
    points: session?.points ?? [],
    startPose: status?.pose ?? null,
    localizationReady: Boolean(status?.localization?.ready),
    videoAvailable: app.videoStatus.state === 'ok',
    thresholds,
    missionRunning,
  });
}

function buildState() {
  const session = app.session;
  const summary = session ? summarize(session) : null;
  const mission = app.mission;
  const running = mission?.running ?? false;
  const quality = app.lastQuality ?? computeQuality({ missionRunning: running });
  const status = app.vehicle?.getStatus?.();
  const statusAge = app.vehicle?.getStatusAgeMs?.() ?? null;
  const connected = app.vehicle?.connected ?? false;
  const statusFresh = statusAge !== null && statusAge <= app.cfg.control.statusStaleMs;
  const phase = session?.phase ?? 'idle';
  const pointCount = session?.points.length ?? 0;
  const pendingCount = session ? session.points.filter((p) => p.status === 'pending').length : 0;
  const missionFinished = session?.mission?.state === 'finished';

  return {
    serverTime: isoNow(),
    version: VERSION,
    mock: app.mock,
    mode: isSessionOpen(session) ? 'session' : 'idle',
    session: summary,
    connection: connectionInfo(),
    vehicle: vehicleInfo(),
    quality,
    mission: mission?.mission ? missionSummary(session) : null,
    reviewPending: pendingCount,
    can: {
      // 新建会话：没有会话，或旧会话已进入终态（已结束/已归档）。终态会话不再阻塞新建，
      // 这与 createSessionHandler 的 isSessionOpen 判据保持一致。
      startSession: !isSessionOpen(session),
      // 建图阶段 session.map 还不存在（保存地图才写入），实时栅格来自车辆的 /map 订阅，
      // 所以这里判断车辆是否已收到栅格，而不是 session.map（否则按钮永远禁用）。
      finishMap: Boolean(session) && phase === 'mapping' && Boolean(app.vehicle?.getMap?.()),
      teleop: connected && phase === 'mapping' && !running,
      gimbal: connected && phase === 'mapping' && !running,
      photo: connected && !running,
      markPoint: Boolean(session) && phase === 'mapping' && statusFresh && !running
        && session?.mode === 'manual-mark',
      autoCheck: Boolean(session) && (phase === 'ready' || phase === 'localizing') && pointCount > 0 && !running,
      autoStart: Boolean(session) && phase === 'ready' && pointCount > 0 && !running,
      autoStop: running,
      review: missionFinished,
      // 报告对应「自动巡检 + 复核」的归档（design 2.2 / 5.10）：先有完成的自动任务，
      // 且所有点位复核完毕（无 pending）。
      report: Boolean(session) && missionFinished && pendingCount === 0 && !running,
      // 结束会话：design 5.3 中「结束会话」是自动就绪之后的分支，故建图/就绪/复核完成
      // 三种阶段都应可结束；终态会话不可重复结束。
      endSession: Boolean(session) && !running && !TERMINAL_PHASES.has(phase),
    },
  };
}

// ---------------------------------------------------------------------------
// 控制下行循环（design 5.6）
// ---------------------------------------------------------------------------

function startControlLoop() {
  if (app.controlTimer) return;
  const hz = clampNumber(app.cfg.control.teleopTxHz, 1, 50, 20);
  const period = Math.max(20, Math.round(1000 / hz));
  let lastGimbalAt = 0;
  const gimbalPeriod = Math.max(20, Math.round(1000 / clampNumber(app.cfg.control.gimbalTxHz, 1, 50, 10)));

  app.controlTimer = setInterval(() => {
    const v = app.vehicle;
    if (!v?.connected) return;
    const now = Date.now();

    // 自动巡检中拒绝手动运动命令（design 5.6）
    const autoRunning = app.mission?.running ?? false;
    const staleMs = app.cfg.control.teleopStaleMs;
    const fresh = now - app.teleop.at <= staleMs;
    const forward = autoRunning || !fresh ? 0 : app.teleop.forward;
    const turn = autoRunning || !fresh ? 0 : app.teleop.turn;
    v.publishVelocity({ linear: forward, angular: turn });

    // 云台积分（按住方向键 -> 目标角按固定角速度变化）
    if (now - lastGimbalAt >= gimbalPeriod) {
      lastGimbalAt = now;
      const rate = (app.cfg.control.gimbalRateDegPerSec * Math.PI) / 180;
      const dt = (now - (app.gimbalLastTick ?? now)) / 1000;
      app.gimbalLastTick = now;
      const lim = app.cfg.control.gimbalMaxDeg;
      const rad = (d) => (d * Math.PI) / 180;
      let { pitch, yaw } = app.gimbalTarget;
      if (!autoRunning) {
        if (app.gimbalInput.up) pitch += rate * dt;
        if (app.gimbalInput.down) pitch -= rate * dt;
        if (app.gimbalInput.left) yaw += rate * dt;
        if (app.gimbalInput.right) yaw -= rate * dt;
      }
      pitch = clamp(pitch, rad(lim.pitchMin), rad(lim.pitchMax));
      yaw = clamp(yaw, rad(lim.yawMin), rad(lim.yawMax));
      app.gimbalTarget = { pitch, yaw };
      v.publishGimbal(app.gimbalTarget);
    }
  }, period);
  app.controlTimer.unref?.();
}

function stopControlLoop() {
  if (app.controlTimer) {
    clearInterval(app.controlTimer);
    app.controlTimer = null;
  }
}

/** 立即归零（blur / 页面隐藏 / SSE 断开 / 停止，design 5.6）。 */
function zeroMotion() {
  app.teleop = { forward: 0, turn: 0, at: 0 };
  app.gimbalInput = { up: false, down: false, left: false, right: false };
  app.vehicle?.publishVelocity({ linear: 0, angular: 0 });
}

// ---------------------------------------------------------------------------
// HTTP 工具
// ---------------------------------------------------------------------------

class HttpError extends Error {
  constructor(statusCode, message, detail = null) {
    super(message);
    this.name = 'HttpError';
    this.statusCode = statusCode;
    this.detail = detail;
  }
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = Buffer.from(`${JSON.stringify(payload)}\n`, 'utf8');
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function sendError(res, statusCode, message, detail = null) {
  sendJson(res, statusCode, { error: { message, ...(detail ? { detail } : {}) } });
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > JSON_BODY_LIMIT) {
      throw new HttpError(413, '请求体过大');
    }
    chunks.push(chunk);
  }
  if (total === 0) return {};
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  const parsed = safeJsonParse(text, undefined);
  if (parsed === undefined) throw new HttpError(400, '请求体不是合法 JSON');
  if (parsed === null || typeof parsed !== 'object') throw new HttpError(400, '请求体必须是 JSON 对象');
  return parsed;
}

/**
 * 会话是否仍处于「进行中」（可继续操作）。
 * 终态：已结束（finished）与已归档（archived）。design 5.3 中「结束会话」是
 * 自动就绪之后的分支，结束后会话仍保留在磁盘上供查看/重开，但不再阻塞新建。
 */
const TERMINAL_PHASES = new Set(['finished', 'archived']);

function isSessionOpen(session) {
  return Boolean(session) && !session.archivedAt && !TERMINAL_PHASES.has(session.phase);
}

/** 会话存在即可（只读接口用它：历史/已归档会话仍可查看照片与报告）。 */
function requireSession() {
  if (!app.session) throw new HttpError(409, '当前没有进行中的会话');
  return app.session;
}

/** 会话仍可写入：未结束、未归档。写接口一律用它，避免往已结束的会话里塞数据。 */
function requireOpenSession() {
  const session = requireSession();
  if (TERMINAL_PHASES.has(session.phase)) {
    throw new HttpError(409, `当前会话已结束（${session.phase}），请先新建会话`);
  }
  return session;
}

function requireVehicle() {
  const v = app.vehicle;
  if (!v?.connected) throw new HttpError(409, '车辆未连接');
  return v;
}

function freshStatus(maxAgeMs = null) {
  const v = app.vehicle;
  if (!v?.connected) throw new HttpError(409, '车辆未连接');
  const status = v.getStatus?.();
  const age = v.getStatusAgeMs?.() ?? null;
  const limit = maxAgeMs ?? app.cfg.control.statusStaleMs;
  if (!status) throw new HttpError(409, '尚未收到车辆状态，请稍候');
  if (age !== null && age > limit) throw new HttpError(409, `车辆状态已过期（${Math.round(age)} ms）`);
  return status;
}

function persist() {
  if (app.session) saveSession(app.dataDir, app.session);
}

/**
 * design 5.3：保存地图 → 进入定位 → **自动就绪**。
 * `finishMapHandler` 把 phase 置为 localizing 后，必须等到车端 `/patrol/status`
 * 报告 `localization.ready === true` 才能推进到 ready；否则「开始自动巡检」永远禁用。
 * 只做单向跃迁，且不打断巡检/复核/归档阶段。
 */
function advanceLocalizationPhase() {
  const session = app.session;
  if (!isSessionOpen(session)) return;
  if (session.phase !== 'localizing') return;
  if (app.mission?.running) return;
  const status = app.vehicle?.getStatus?.();
  if (!status?.localization?.ready) return;
  session.phase = 'ready';
  persist();
  pushLog('info', '定位已就绪，可以开始自动巡检');
  broadcastState({ force: true });
}

// ---------------------------------------------------------------------------
// 路由处理
// ---------------------------------------------------------------------------

async function handleApi(req, res, url) {
  const method = req.method ?? 'GET';
  const seg = url.pathname.split('/').filter(Boolean); // ['api', ...]
  const route = seg.slice(1); // 去掉 'api'

  // --- 配置 ---------------------------------------------------------------
  if (route[0] === 'config') {
    if (method === 'GET') {
      return sendJson(res, 200, { config: app.cfg, defaults: buildDefaults() });
    }
    if (method === 'PUT') {
      const patch = await readJsonBody(req);
      let next;
      try {
        next = patchConfig(patch, app.dataDir);
      } catch (err) {
        if (err instanceof ConfigError) throw new HttpError(400, err.message, err.field);
        throw err;
      }
      const oldCfg = app.cfg;
      app.cfg = next;
      app.mission?.setConfig(next);
      // 车地址/端口变化 -> 重连
      if (
        oldCfg.vehicle.host !== next.vehicle.host
        || oldCfg.vehicle.rosbridgePort !== next.vehicle.rosbridgePort
      ) {
        try {
          await app.vehicle?.reconfigure(next);
        } catch (err) {
          pushError('重新连接车辆失败', err.message);
        }
      }
      broadcastState({ force: true });
      return sendJson(res, 200, { config: next });
    }
    throw new HttpError(405, '方法不允许');
  }

  // --- 状态 ---------------------------------------------------------------
  if (route[0] === 'state' && route.length === 1) {
    if (method !== 'GET') throw new HttpError(405, '方法不允许');
    return sendJson(res, 200, buildState());
  }

  // --- 会话 ---------------------------------------------------------------
  if (route[0] === 'session') {
    if (route.length === 1 && method === 'POST') {
      return createSessionHandler(req, res);
    }
    if (route[1] === 'finish-map' && method === 'POST') {
      return finishMapHandler(req, res);
    }
    if (route[1] === 'end' && method === 'POST') {
      return endSessionHandler(req, res);
    }
    if (route[1] === 'list' && method === 'GET') {
      return sendJson(res, 200, { sessions: listSessions(app.dataDir) });
    }
    if (route[1] === 'load' && route[2] && method === 'POST') {
      return loadSessionHandler(res, route[2]);
    }
    throw new HttpError(404, '接口不存在');
  }

  // --- 定位 ---------------------------------------------------------------
  if (route[0] === 'localization' && route[1] === 'initial' && method === 'POST') {
    const session = requireOpenSession();
    const body = await readJsonBody(req);
    const v = requireVehicle();
    const x = Number(body.x);
    const y = Number(body.y);
    const yaw = Number(body.yaw);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(yaw)) {
      throw new HttpError(400, 'x/y/yaw 必须是数值');
    }
    v.publishCommand({ cmd: 'set_initial_pose', x, y, yaw });
    // 记录到会话，便于报告与恢复
    session.initialPose = { x, y, yaw, at: isoNow() };
    persist();
    broadcastState({ force: true });
    return sendJson(res, 200, { ok: true });
  }

  // --- 手动控制 -----------------------------------------------------------
  if (route[0] === 'teleop' && method === 'POST') {
    const body = await readJsonBody(req);
    requireOpenSession();
    if (app.mission?.running) throw new HttpError(409, '自动巡检中不接受手动运动命令');
    requireVehicle();
    const forward = clampNumber(body.forward, -1, 1, 0);
    const turn = clampNumber(body.turn, -1, 1, 0);
    app.teleop = { forward, turn, at: Date.now() };
    return sendJson(res, 200, { ok: true, applied: { forward, turn } });
  }

  if (route[0] === 'gimbal' && method === 'POST') {
    const body = await readJsonBody(req);
    requireOpenSession();
    if (app.mission?.running) throw new HttpError(409, '自动巡检中不接受手动云台命令');
    requireVehicle();
    app.gimbalInput = {
      up: Boolean(body.up),
      down: Boolean(body.down),
      left: Boolean(body.left),
      right: Boolean(body.right),
    };
    return sendJson(res, 200, { ok: true, target: { ...app.gimbalTarget } });
  }

  // --- 紧急停止（不依赖订阅状态，design 5.6）------------------------------
  if ((route[0] === 'stop' || route[0] === 'emergency-stop') && method === 'POST') {
    zeroMotion();
    if (app.mission?.running) await app.mission.stop('emergency');
    broadcastState({ force: true });
    return sendJson(res, 200, { ok: true });
  }

  // --- 照片 ---------------------------------------------------------------
  if (route[0] === 'photo') {
    if (route.length === 1 && method === 'POST') return manualPhotoHandler(res);
    if (route[1] && method === 'GET') return servePhoto(res, route[1]);
    throw new HttpError(404, '接口不存在');
  }

  // --- 点位 ---------------------------------------------------------------
  if (route[0] === 'points') {
    if (route.length === 1 && method === 'POST') return addPointHandler(req, res);
    if (route.length === 1 && method === 'GET') {
      const session = requireSession();
      return sendJson(res, 200, { points: session.points });
    }
    if (route[1] && route.length === 2 && method === 'PATCH') return patchPointHandler(req, res, route[1]);
    if (route[1] && route.length === 2 && method === 'DELETE') return deletePointHandler(res, route[1]);
    throw new HttpError(404, '接口不存在');
  }

  // --- 地图 ---------------------------------------------------------------
  if (route[0] === 'map') {
    if (route[1] === 'image' && method === 'POST') return mapImageHandler(req, res);
    if (route.length === 1 && method === 'GET') return getMapHandler(res);
    throw new HttpError(404, '接口不存在');
  }

  // --- 自动巡检 -----------------------------------------------------------
  if (route[0] === 'auto') {
    if (route[1] === 'check' && method === 'POST') return autoCheckHandler(res);
    if (route[1] === 'start' && method === 'POST') return autoStartHandler(req, res);
    if (route[1] === 'stop' && method === 'POST') {
      const mission = await app.mission?.stop('operator');
      broadcastState({ force: true });
      return sendJson(res, 200, { ok: true, mission: missionSummary(app.session) });
    }
    if (route[1] === 'review' && method === 'POST') return reviewHandler(req, res);
    if (route[1] === 'retry-photo' && method === 'POST') {
      await app.mission?.retryPhoto();
      broadcastState({ force: true });
      return sendJson(res, 200, { ok: true });
    }
    throw new HttpError(404, '接口不存在');
  }

  // --- 报告 ---------------------------------------------------------------
  if (route[0] === 'report') {
    // POST /api/report 与 POST /api/report/generate 等价（CONTRACT 7 表）
    if (method === 'POST' && (route.length === 1 || route[1] === 'generate')) {
      return generateReportHandler(req, res);
    }
    if (route.length === 1 && method === 'GET') return serveReport(res);
    throw new HttpError(404, '接口不存在');
  }

  // --- 图传 ---------------------------------------------------------------
  if (route[0] === 'video') {
    if (route[1] === 'stream' && method === 'GET') return serveVideoStream(req, res);
    if (route[1] === 'status' && method === 'GET') {
      return sendJson(res, 200, { video: app.videoStatus });
    }
    if (route[1] === 'probe' && method === 'POST') {
      const result = await probeVideo(app.cfg);
      app.videoStatus = { state: result.ok ? 'ok' : 'error', error: result.error, checkedAt: Date.now() };
      broadcastState({ force: true });
      return sendJson(res, 200, { video: app.videoStatus });
    }
    throw new HttpError(404, '接口不存在');
  }

  throw new HttpError(404, '接口不存在');
}

// --- 会话处理 -------------------------------------------------------------

function buildDefaults() {
  return {
    vehicle: { host: '192.168.149.1', rosbridgePort: 9090, videoPort: 8080 },
    server: { host: '127.0.0.1', port: 8090 },
  };
}

async function createSessionHandler(req, res) {
  const body = await readJsonBody(req);
  const mode = body.mode ?? 'manual-mark';
  if (!SESSION_MODES.includes(mode)) throw new HttpError(400, `mode 必须是 ${SESSION_MODES.join(' / ')}`);
  if (isSessionOpen(app.session)) {
    throw new HttpError(409, '已有进行中的会话，请先结束或归档');
  }
  if (app.mission?.running) throw new HttpError(409, '自动巡检进行中，不能新建会话');
  const v = app.vehicle;
  if (!v?.connected) throw new HttpError(409, '车辆未连接，无法开始建图');
  const session = createSession(app.dataDir, mode);
  app.session = session;
  app.mission?.detach();
  // 让小车进入建图模式（design 5.2）
  v.publishCommand({ cmd: 'set_mode', mode: 'mapping' });
  pushLog('info', `新建会话 ${session.id}（${mode === 'manual-mark' ? '模式1：建图标点' : '模式2：自由建图'}）`);
  broadcastState({ force: true });
  return sendJson(res, 200, { session: summarize(session) });
}

/** 地图名必须唯一，禁止覆盖旧地图（design 5.5 / 5.7.2）。 */
function makeMapName() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `patrol_${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`
    + `_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

async function finishMapHandler(req, res) {
  const session = requireOpenSession();
  const body = await readJsonBody(req);
  const v = requireVehicle();
  if (session.mode !== 'manual-mark' && session.mode !== 'manual-free') {
    throw new HttpError(409, '当前会话模式不支持完成建图');
  }
  // 保存当前栅格
  const grid = v.getMap?.() ?? null;
  if (!grid) throw new HttpError(409, '尚未收到地图数据，无法完成建图');
  const mapName = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : makeMapName();
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(mapName)) {
    throw new HttpError(400, '地图名只能包含字母、数字、下划线和连字符');
  }
  // 检查同名地图是否已在别的会话中使用（禁止覆盖，design 5.7.2）
  const existing = listSessions(app.dataDir).find(
    (s) => s.id !== session.id && s.map?.name === mapName,
  );
  if (existing) throw new HttpError(409, `地图名 ${mapName} 已被会话 ${existing.id} 使用`);

  const json = gridLib.gridToJSON(grid);
  json.name = mapName;
  json.version = grid.version ?? Date.now();
  const png = gridLib.gridToPNG(grid);
  writeMapFiles(app.dataDir, session, { gridJson: json, pngBuffer: png, name: mapName });
  // 模式 2（自由巡检）不标点、不定位、不巡检、不产生报告：保存地图后直接结束会话
  // （design 5.3 流程图 / 5.4「模式 2 会话 points 为空；不产生自动任务和报告」）。
  const freeMode = session.mode === 'manual-free';
  session.phase = freeMode ? 'finished' : 'localizing';
  if (freeMode) session.endedAt = isoNow();
  persist();
  v.setMapName?.(mapName);
  v.publishCommand({ cmd: 'save_map', name: mapName });
  if (freeMode) {
    v.publishCommand({ cmd: 'set_mode', mode: 'idle' });
  } else {
    v.publishCommand({ cmd: 'set_mode', mode: 'navigation', map: mapName });
  }
  pushLog('info', `地图已保存：${mapName}`);
  if (freeMode) pushLog('info', '自由巡检已结束（不产生自动任务与报告）');
  broadcast('map', { ...session.map });
  broadcastState({ force: true });
  return sendJson(res, 200, { session: summarize(session), map: session.map });
}

async function endSessionHandler(req, res) {
  const session = requireOpenSession();
  if (app.mission?.running) throw new HttpError(409, '自动巡检进行中，请先停止');
  session.phase = 'finished';
  session.endedAt = isoNow();
  saveSession(app.dataDir, session);
  broadcastState({ force: true });
  return sendJson(res, 200, { session: summarize(session) });
}

async function loadSessionHandler(res, id) {
  if (app.mission?.running) throw new HttpError(409, '自动巡检进行中，不能切换会话');
  const session = loadSession(app.dataDir, id);
  if (!session) throw new HttpError(404, '会话不存在');
  app.session = session;
  app.mission?.detach();
  setActiveSessionId(app.dataDir, id);
  broadcastState({ force: true });
  return sendJson(res, 200, { session: summarize(session) });
}

// --- 照片处理 -------------------------------------------------------------

function nextPhotoId(session) {
  let max = 0;
  for (const ph of session.photos) {
    const m = /^ph(\d+)$/.exec(ph.id);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `ph${max + 1}`;
}

async function manualPhotoHandler(res) {
  const session = requireOpenSession();
  if (app.mission?.running) throw new HttpError(409, '自动巡检中不能手动拍照');
  const vehicle = requireVehicle();
  let shot;
  try {
    shot = await vehicle.snapshot({ timeoutMs: 5000 });
  } catch (err) {
    app.videoStatus = { state: 'error', error: err.message, checkedAt: Date.now() };
    throw new HttpError(502, `抓拍失败：${err.message}`);
  }
  app.videoStatus = { state: 'ok', error: null, checkedAt: Date.now() };
  const photoId = nextPhotoId(session);
  const rel = savePhotoFile(app.dataDir, session.id, photoId, shot.buffer);
  if (!rel) throw new HttpError(502, '抓拍内容不是有效图片');
  const photo = addPhoto(session, { type: 'manual', pointId: null, file: rel });
  saveSession(app.dataDir, session);
  broadcast('photo', { photo });
  broadcastState();
  return sendJson(res, 200, { photo });
}

function servePhoto(res, id) {
  const session = requireSession();
  const photo = findPhoto(session, id);
  if (!photo) throw new HttpError(404, '照片不存在');
  const file = readPhotoFile(app.dataDir, session.id, photo);
  if (!file) throw new HttpError(404, '照片文件不存在');
  res.writeHead(200, {
    'content-type': file.mime,
    'content-length': file.buffer.length,
    'cache-control': 'private, max-age=3600',
  });
  res.end(file.buffer);
}

// --- 点位处理 -------------------------------------------------------------

async function addPointHandler(req, res) {
  const session = requireOpenSession();
  const body = await readJsonBody(req);
  if (session.mode === 'manual-free') {
    throw new HttpError(409, '模式2（自由巡检）不允许标点');
  }
  if (app.mission?.running) throw new HttpError(409, '自动巡检中不能标点');
  let x;
  let y;
  let yaw;
  let gimbalPitch;
  let gimbalYaw;
  if (isFiniteNumber(body.x) && isFiniteNumber(body.y)) {
    x = body.x;
    y = body.y;
    yaw = isFiniteNumber(body.yaw) ? body.yaw : 0;
    gimbalPitch = isFiniteNumber(body.gimbalPitch) ? body.gimbalPitch : app.gimbalTarget.pitch;
    gimbalYaw = isFiniteNumber(body.gimbalYaw) ? body.gimbalYaw : app.gimbalTarget.yaw;
  } else {
    // 缺省取当前小车/云台位姿（design 5.5）
    const status = freshStatus();
    if (!status.pose) throw new HttpError(409, '车辆位姿未知，无法标点');
    x = status.pose.x;
    y = status.pose.y;
    yaw = status.pose.yaw;
    gimbalPitch = status.gimbal?.pitch ?? app.gimbalTarget.pitch;
    gimbalYaw = status.gimbal?.yaw ?? app.gimbalTarget.yaw;
  }
  const maxPoints = app.cfg.thresholds.maxPoints;
  if (session.points.length >= maxPoints) {
    throw new HttpError(409, `点位数量已达上限 ${maxPoints}`);
  }
  const point = addPoint(session, {
    x, y, yaw, gimbalPitch, gimbalYaw,
    label: body.label,
    source: 'manual',
  });
  saveSession(app.dataDir, session);
  pushLog('info', `标点 ${point.id}（${point.label}）`);
  broadcastState();
  return sendJson(res, 200, { point });
}

async function patchPointHandler(req, res, id) {
  const session = requireOpenSession();
  const body = await readJsonBody(req);
  let point;
  try {
    point = updatePoint(session, id, body);
  } catch (err) {
    throw new HttpError(400, err.message);
  }
  if (!point) throw new HttpError(404, '点位不存在');
  saveSession(app.dataDir, session);
  broadcastState();
  return sendJson(res, 200, { point });
}

async function deletePointHandler(res, id) {
  const session = requireOpenSession();
  if (app.mission?.running) throw new HttpError(409, '自动巡检中不能删除点位');
  const ok = removePoint(session, id);
  if (!ok) throw new HttpError(404, '点位不存在');
  saveSession(app.dataDir, session);
  broadcastState();
  return sendJson(res, 200, { ok: true, points: session.points });
}

// --- 地图处理 -------------------------------------------------------------

async function mapImageHandler(req, res) {
  const session = requireOpenSession();
  const body = await readJsonBody(req);
  if (typeof body.dataUrl !== 'string') throw new HttpError(400, 'dataUrl 必须是字符串');
  const decoded = gridLib.decodeDataUrl(body.dataUrl);
  if (!decoded) throw new HttpError(400, 'dataUrl 格式不正确');
  const mime = sniffImageMime(decoded.buffer);
  if (mime !== 'image/png') throw new HttpError(400, '地图图片必须是 PNG');
  const paths = sessionPaths(app.dataDir, session.id);
  fs.mkdirSync(paths.photosDir, { recursive: true });
  const tmp = `${paths.mapPng}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, decoded.buffer);
  fs.renameSync(tmp, paths.mapPng);
  if (session.map) {
    session.map.image = 'map.png';
    persist();
  }
  broadcastState();
  return sendJson(res, 200, { ok: true, file: 'map.png' });
}

function getMapHandler(res) {
  const session = app.session;
  if (!session) return sendJson(res, 200, { map: null });
  const json = loadMapJson(app.dataDir, session.id);
  if (json) return sendJson(res, 200, { map: { ...json, name: json.name ?? session.map?.name ?? null } });
  // 磁盘上没有就退回实时地图（建图过程中）
  const grid = app.vehicle?.getMap?.() ?? null;
  if (!grid) return sendJson(res, 200, { map: null });
  const live = gridLib.gridToJSON(grid);
  live.name = session.map?.name ?? null;
  return sendJson(res, 200, { map: live });
}

// --- 自动巡检 -------------------------------------------------------------

function sessionStartPose() {
  const status = app.vehicle?.getStatus?.() ?? null;
  if (status?.pose) return status.pose;
  return app.session?.initialPose ?? { x: 0, y: 0, yaw: 0 };
}

/** 把质量评估 + 路线规划打包（/api/auto/check 与 /api/auto/start 共用）。 */
function prepareAuto() {
  const session = requireOpenSession();
  const cfg = app.cfg;
  const grid = app.vehicle?.getMap?.() ?? null;
  const points = session.points;
  const missionRunning = app.mission?.running ?? false;
  const quality = computeQuality({ missionRunning: false });
  app.lastQuality = quality;

  const base = {
    ready: false,
    quality,
    route: null,
    blocking: quality.blocking ?? [],
  };
  if (!grid) return { ...base, blocking: [...base.blocking, '尚未收到地图'] };
  if (points.length === 0) return { ...base, blocking: [...base.blocking, '没有可巡检的点位'] };

  const startPose = sessionStartPose();
  let plan;
  try {
    plan = planPatrolRoute(grid, {
      startPose,
      points,
      thresholds: {
        robotRadiusM: cfg.thresholds.robotRadiusM,
        clearanceM: cfg.thresholds.clearanceM,
        maxPoints: cfg.thresholds.maxPoints,
        occupiedThreshold: cfg.thresholds.occupiedThreshold,
      },
    });
  } catch (err) {
    pushError('路线规划异常', err.message);
    return { ...base, blocking: [...base.blocking, `路线规划异常：${err.message}`] };
  }

  if (!plan.ok) {
    const reasonText = {
      unreachable_points: `点位不可达：${(plan.unreachable ?? []).join('、')}`,
      clearance: `点位通行余量不足：${(plan.blockedClearance ?? []).join('、')}`,
      too_many_points: `点位数量超过上限 ${cfg.thresholds.maxPoints}`,
      no_points: '没有点位',
      no_grid: '没有地图',
    }[plan.reason] ?? `路线规划失败：${plan.reason}`;
    return { ...base, blocking: [...base.blocking, reasonText], reason: plan.reason };
  }

  const qualityReady = quality.level !== 'insufficient';
  return {
    ready: qualityReady,
    quality,
    blocking: quality.blocking ?? [],
    warnings: quality.warnings ?? [],
    route: {
      route: plan.route,
      orderedPoints: plan.orderedPoints,
      legs: plan.legs,
      totalMeters: plan.totalMeters,
      matrix: plan.matrix,
      tsp: plan.tsp,
    },
    startPose,
    sessionId: session.id,
    missionRunning,
  };
}

function autoCheckHandler(res) {
  const prepared = prepareAuto();
  broadcastState({ force: true });
  return sendJson(res, 200, prepared);
}

async function autoStartHandler(req, res) {
  const body = await readJsonBody(req);
  const ignoreWarnings = Boolean(body.ignoreWarnings);
  const session = requireOpenSession();
  if (app.mission?.running) throw new HttpError(409, '自动巡检已在进行中');
  if (session.points.length === 0) throw new HttpError(409, '没有可巡检的点位');
  if (app.cfg.thresholds.maxPoints < session.points.length) {
    throw new HttpError(409, `点位数量超过上限 ${app.cfg.thresholds.maxPoints}`);
  }
  const prepared = prepareAuto();
  if (!prepared.route) {
    throw new HttpError(409, prepared.blocking[0] ?? '未通过自动巡检前检查', prepared.blocking.join('；'));
  }
  if (prepared.quality.level === 'insufficient') {
    throw new HttpError(409, '建图质量不足，禁止自动巡检', prepared.blocking.join('；'));
  }
  if (prepared.quality.level === 'warning' && !ignoreWarnings) {
    throw new HttpError(409, '存在质量警告，需要确认后才能开始（ignoreWarnings=true）', (prepared.warnings ?? []).join('；'));
  }
  const mission = await app.mission.start({
    session,
    orderedPoints: prepared.route.orderedPoints,
    legs: prepared.route.legs,
    totalMeters: prepared.route.totalMeters,
    startPose: prepared.startPose,
  });
  broadcastState({ force: true });
  return sendJson(res, 200, {
    mission: missionSummary(session),
    route: prepared.route.route,
    orderedPoints: prepared.route.orderedPoints,
  });
}

function reviewHandler(req, res) {
  const session = requireOpenSession();
  return readJsonBody(req).then((body) => {
    const updates = Array.isArray(body.points) ? body.points : Array.isArray(body) ? body : null;
    if (!updates) throw new HttpError(400, 'points 必须是数组');
    let result;
    try {
      result = applyReview(app.dataDir, session, updates);
    } catch (err) {
      throw new HttpError(err.statusCode ?? 400, err.message);
    }
    broadcastState({ force: true });
    return sendJson(res, 200, { session: summarize(session), pending: result.stillPending.length });
  });
}

// --- 报告 -----------------------------------------------------------------

async function generateReportHandler(req, res) {
  const session = requireOpenSession();
  const body = await readJsonBody(req);
  if (app.mission?.running) throw new HttpError(409, '自动巡检进行中，不能生成报告');
  // design 5.4：模式 2 会话不产生自动任务和报告；报告只对应自动巡检归档。
  if (session.mission?.state !== 'finished') {
    throw new HttpError(409, '还没有完成的自动巡检任务，不能生成报告');
  }
  const pending = session.points.filter((p) => p.status === 'pending');
  if (pending.length > 0) {
    throw new HttpError(409, `还有 ${pending.length} 个点位待复核，不能生成报告`);
  }
  // 地图 PNG：优先用前端上传的（含点位/路线覆盖），否则用磁盘上的
  let mapDataUrl = null;
  if (typeof body.mapImage === 'string' && body.mapImage) {
    const decoded = gridLib.decodeDataUrl(body.mapImage);
    if (decoded) {
      const mime = sniffImageMime(decoded.buffer);
      if (mime === 'image/png') {
        const paths = sessionPaths(app.dataDir, session.id);
        fs.mkdirSync(paths.photosDir, { recursive: true });
        fs.writeFileSync(paths.mapPng, decoded.buffer);
        mapDataUrl = toDataUrl(decoded.buffer, 'image/png');
      }
    }
  }
  if (!mapDataUrl) {
    const png = loadMapPng(app.dataDir, session.id);
    if (png) mapDataUrl = toDataUrl(png, 'image/png');
  }

  // 自动照片 -> data URL
  const pointPhotos = [];
  for (const photo of session.photos) {
    if (photo.type !== 'auto') continue;
    const file = readPhotoFile(app.dataDir, session.id, photo);
    if (!file) continue;
    const point = findPoint(session, photo.pointId);
    pointPhotos.push({
      pointId: photo.pointId,
      photoId: photo.id,
      dataUrl: toDataUrl(file.buffer, file.mime),
      capturedAt: photo.capturedAt,
      status: point?.status ?? 'pending',
      label: point?.label ?? photo.label ?? '',
      note: point?.note ?? '',
    });
  }
  const html = generateReportHTML({
    session,
    mapImageDataUrl: mapDataUrl,
    pointPhotos,
    generatedAt: isoNow(),
  });
  const paths = sessionPaths(app.dataDir, session.id);
  const tmp = `${paths.reportFile}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, html, 'utf8');
  fs.renameSync(tmp, paths.reportFile);
  session.report = { file: 'report.html', generatedAt: isoNow() };
  session.phase = 'archived';
  session.archivedAt = isoNow();
  saveSession(app.dataDir, session);
  broadcastState({ force: true });
  return sendJson(res, 200, {
    report: { file: 'report.html', url: '/api/report', generatedAt: session.report.generatedAt },
  });
}

function serveReport(res) {
  if (!app.session) throw new HttpError(404, '当前没有会话');
  const file = sessionPaths(app.dataDir, app.session.id).reportFile;
  let html;
  try {
    html = fs.readFileSync(file, 'utf8');
  } catch {
    throw new HttpError(404, '报告尚未生成');
  }
  const body = Buffer.from(html, 'utf8');
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store',
  });
  res.end(body);
}

// --- 图传 -------------------------------------------------------------

async function serveVideoStream(req, res) {
  requireVehicle();
  let stream;
  try {
    stream = await openMjpegStream(app.cfg, {
      signal: AbortSignal.timeout(30000),
      timeoutMs: 8000,
    });
  } catch (err) {
    app.videoStatus = { state: 'error', error: err.message, checkedAt: Date.now() };
    throw new HttpError(502, `图传连接失败：${err.message}`);
  }
  app.videoStatus = { state: 'ok', error: null, checkedAt: Date.now() };
  res.writeHead(200, {
    'content-type': stream.contentType,
    'cache-control': 'no-store',
    connection: 'close',
    'x-accel-buffering': 'no',
  });
  const reader = stream.body.getReader();
  const closeAll = () => {
    try {
      reader.cancel();
    } catch { /* ignore */ }
    stream.close();
    try {
      res.end();
    } catch { /* ignore */ }
  };
  req.on('close', closeAll);
  res.on('close', closeAll);
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!res.write(Buffer.from(value))) {
        // 背压：等 drain 或断开
        await new Promise((r) => {
          const done2 = () => {
            res.off('drain', done2);
            res.off('close', done2);
            r();
          };
          res.on('drain', done2);
          res.on('close', done2);
        });
      }
    }
  } catch {
    /* 流中断属正常 */
  } finally {
    closeAll();
  }
}

// ---------------------------------------------------------------------------
// SSE 端点
// ---------------------------------------------------------------------------

function handleEvents(req, res) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  res.write('retry: 3000\n\n');
  app.sseClients.add(res);
  sseWrite(res, 'hello', { serverTime: isoNow(), state: buildState() });

  const heartbeat = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch { /* ignore */ }
  }, 15000);
  heartbeat.unref?.();

  const cleanup = () => {
    clearInterval(heartbeat);
    app.sseClients.delete(res);
    // SSE 断开必须让小车停车（design 5.6）
    if (app.sseClients.size === 0) {
      zeroMotion();
      pushLog('warn', '所有前端连接已断开，已发送零速度');
    }
  };
  req.on('close', cleanup);
  res.on('close', cleanup);
  res.on('error', cleanup);
}

function pushLog(level, message) {
  broadcast('log', { level, message, at: isoNow() });
}

// ---------------------------------------------------------------------------
// 静态文件
// ---------------------------------------------------------------------------

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function serveStatic(req, res, url) {
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  // 防路径穿越
  const abs = path.resolve(PUBLIC_DIR, `.${rel}`);
  if (abs !== PUBLIC_DIR && !abs.startsWith(`${PUBLIC_DIR}${path.sep}`)) {
    return sendError(res, 403, '禁止访问');
  }
  let stat;
  try {
    stat = fs.statSync(abs);
  } catch {
    return sendError(res, 404, '文件不存在');
  }
  if (!stat.isFile()) return sendError(res, 404, '文件不存在');
  const ext = path.extname(abs).toLowerCase();
  const headers = {
    'content-type': MIME[ext] ?? 'application/octet-stream',
    'content-length': stat.size,
    'cache-control': ext === '.html' ? 'no-cache' : 'public, max-age=300',
  };
  if (req.method === 'HEAD') {
    res.writeHead(200, headers);
    return res.end();
  }
  res.writeHead(200, headers);
  const stream = fs.createReadStream(abs);
  stream.on('error', () => res.end());
  stream.pipe(res);
}

// ---------------------------------------------------------------------------
// 服务器
// ---------------------------------------------------------------------------

function createServer() {
  return http.createServer(async (req, res) => {
    let url;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      return sendError(res, 400, '非法 URL');
    }

    // 只允许本机访问（design 8：默认不暴露到局域网）
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'no-referrer');

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
        'access-control-allow-headers': 'content-type',
        'access-control-max-age': '600',
      });
      return res.end();
    }

    try {
      if (url.pathname === '/api/events') return handleEvents(req, res);
      if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
      return serveStatic(req, res, url);
    } catch (err) {
      if (err instanceof HttpError) {
        if (!res.headersSent) return sendError(res, err.statusCode, err.message, err.detail);
        return res.end();
      }
      console.error('[patrol] 未处理异常:', err);
      if (!res.headersSent) return sendError(res, 500, '服务器内部错误', err.message);
      try {
        res.end();
      } catch { /* ignore */ }
    }
  });
}

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(`用法: node server.mjs [选项]

选项:
  --mock               使用模拟小车（无需实车）
  --port <n>           监听端口（默认 8090）
  --host <addr>        监听地址（默认 127.0.0.1）
  --data-dir <path>    数据目录（默认 ${DEFAULT_DATA_DIR}）
  -h, --help           显示本帮助
`);
    return;
  }

  const dataDir = args.dataDir ? path.resolve(args.dataDir) : DEFAULT_DATA_DIR;
  let cfg;
  try {
    cfg = loadConfig(dataDir);
  } catch (err) {
    console.error(`[patrol] 配置加载失败: ${err.message}`);
    process.exit(1);
  }
  cfg.dataDir = dataDir;
  if (args.port) cfg.server.port = args.port;
  if (args.host) cfg.server.host = args.host;
  if (args.mock) cfg.mock = { ...cfg.mock, enabled: true };

  app.dataDir = dataDir;
  app.cfg = cfg;
  app.mock = Boolean(cfg.mock.enabled);
  fs.mkdirSync(path.join(dataDir, 'sessions'), { recursive: true });

  // 恢复上次的活动会话
  const active = loadActiveSession(dataDir);
  if (isSessionOpen(active)) {
    app.session = active;
    console.log(`[patrol] 恢复会话 ${active.id}（${active.phase}）`);
  }

  // 车辆
  app.vehicle = await createVehicle(cfg, { mock: Boolean(cfg.mock.enabled) });
  app.vehicle.on('connection', (ev) => {
    if (ev.state === 'connected') {
      pushLog('info', app.mock ? '模拟小车已就绪' : '已连接小车 rosbridge');
    } else if (ev.state === 'error') {
      pushLog('error', `小车连接错误：${ev.detail ?? '未知'}`);
    } else {
      pushLog('warn', '小车连接已断开');
    }
    broadcastState({ force: true });
  });
  app.vehicle.on('status', () => {
    app.lastStatusAt = Date.now();
    advanceLocalizationPhase();
  });
  app.vehicle.on('map', (ev) => {
    app.lastMapUpdateAt = Date.now();
    const meta = ev.meta ?? {};
    broadcast('map', {
      version: meta.version,
      width: meta.width,
      height: meta.height,
      resolution: meta.resolution,
      origin: meta.origin,
      name: meta.name,
    });
  });
  app.vehicle.on('scan', () => { /* 质量评估按需拉取 */ });

  // 任务状态机
  app.mission = new MissionRunner({ dataDir, cfg, vehicle: app.vehicle });
  app.mission.on('update', () => broadcastState({ force: true }));
  app.mission.on('photo', ({ photo }) => broadcast('photo', { photo }));
  app.mission.on('error', (err) => pushError(err.message, err.code));
  app.mission.on('log', ({ level, message }) => pushLog(level, message));
  app.mission.on('finished', () => {
    pushLog('info', '自动巡检完成，等待复核');
    broadcastState({ force: true });
  });
  app.mission.on('stopped', () => broadcastState({ force: true }));

  await app.vehicle.connect();
  startControlLoop();

  // 定期刷新质量与状态（2 s 足够，且不打扰实时推流）
  app.stateTimer = setInterval(() => {
    const running = app.mission?.running ?? false;
    try {
      app.lastQuality = computeQuality({ missionRunning: running });
    } catch (err) {
      console.error('[patrol] 质量评估失败:', err.message);
    }
    broadcastState();
  }, 2000);
  app.stateTimer.unref?.();

  const server = createServer();
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`[patrol] 端口 ${cfg.server.port} 已被占用，请用 --port 换一个`);
    } else {
      console.error('[patrol] 服务器错误:', err);
    }
    process.exit(1);
  });
  server.listen(cfg.server.port, cfg.server.host, () => {
    const addr = `http://${cfg.server.host}:${cfg.server.port}`;
    console.log(`\n  ClawPi 巡检上位机 v${VERSION}`);
    console.log(`  ${app.mock ? '模拟模式（无需实车）' : `小车 ${cfg.vehicle.host}`}`);
    console.log(`  服务地址: ${addr}`);
    console.log(`  数据目录: ${dataDir}`);
    console.log('  按 Ctrl+C 停止\n');
  });

  const shutdown = async (signal) => {
    console.log(`\n[patrol] 收到 ${signal}，正在退出…`);
    stopControlLoop();
    if (app.stateTimer) clearInterval(app.stateTimer);
    zeroMotion();
    try {
      await app.mission?.stop('shutdown');
    } catch { /* ignore */ }
    try {
      await app.vehicle?.disconnect();
    } catch { /* ignore */ }
    for (const res of app.sseClients) {
      try {
        res.end();
      } catch { /* ignore */ }
    }
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref?.();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('[patrol] 启动失败:', err);
  process.exit(1);
});

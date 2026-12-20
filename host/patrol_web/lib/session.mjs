// 会话持久化（design 5.4）。
// 每个会话一个目录：data/sessions/<id>/session.json + map.json + map.png + photos/。
// 全部使用原子写（temp + rename），避免半截文件。
// 零 npm 依赖：只用 node 内置模块。

import fs from 'node:fs';
import path from 'node:path';
import { isoNow, shortId, safeJsonParse, isFiniteNumber } from './util.mjs';
import { sessionPaths, sessionsRoot } from './config.mjs';

export const POINT_STATUSES = Object.freeze(['normal', 'abnormal', 'pending']);
export const SESSION_MODES = Object.freeze(['manual-mark', 'manual-free']);
export const SESSION_PHASES = Object.freeze([
  'idle', 'mapping', 'localizing', 'ready', 'patrolling', 'review', 'finished', 'archived',
]);

/** 写 JSON 到文件（原子：先写临时文件再 rename）。 */
export function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
}

/** 写二进制到文件（原子）。 */
export function writeFileAtomic(file, buffer) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, buffer);
  fs.renameSync(tmp, file);
}

/** 读 JSON；不存在返回 fallback，损坏则告警并返回 fallback。 */
export function readJsonSafe(file, fallback = null) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') console.warn(`[session] 读取失败 ${file}: ${err.message}`);
    return fallback;
  }
  const parsed = safeJsonParse(text, fallback);
  if (parsed === fallback) console.warn(`[session] JSON 损坏，已忽略 ${file}`);
  return parsed;
}

/** 会话目录名：本地时间 YYYYMMDD-HHMMSS，冲突时加序号（design 5.4）。 */
function makeSessionId(dataDir) {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const base =
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}` +
    `-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  let id = base;
  let n = 1;
  while (fs.existsSync(sessionPaths(dataDir, id).dir)) {
    n += 1;
    id = `${base}-${n}`;
  }
  return id;
}

/** 新建会话并落盘。 */
export function createSession(dataDir, mode = 'manual-mark') {
  if (!SESSION_MODES.includes(mode)) {
    throw new TypeError(`不支持的会话模式: ${mode}`);
  }
  const id = makeSessionId(dataDir);
  const paths = sessionPaths(dataDir, id);
  fs.mkdirSync(paths.photosDir, { recursive: true });
  const session = {
    id,
    createdAt: isoNow(),
    mode,
    phase: 'mapping',
    map: null,
    points: [],
    photos: [],
    mission: null,
    report: null,
    quality: null,
    archivedAt: null,
  };
  saveSession(dataDir, session);
  setActiveSessionId(dataDir, id);
  return session;
}

/** 落盘会话。 */
export function saveSession(dataDir, session) {
  const paths = sessionPaths(dataDir, session.id);
  writeJsonAtomic(paths.sessionFile, session);
  return session;
}

/** 读取会话；不存在或损坏返回 null。 */
export function loadSession(dataDir, id) {
  if (!isValidSessionId(id)) return null;
  const paths = sessionPaths(dataDir, id);
  const raw = readJsonSafe(paths.sessionFile, null);
  if (!raw || typeof raw !== 'object') return null;
  return normalizeSession(raw, id);
}

/** 会话 id 必须是安全目录名，禁止路径穿越。 */
export function isValidSessionId(id) {
  return typeof id === 'string' && /^[0-9]{8}-[0-9]{6}(-[0-9]+)?$/.test(id);
}

/** 把磁盘上的旧/半成品会话补齐成完整形状，避免各处判空。 */
export function normalizeSession(raw, id = raw.id) {
  const session = {
    id,
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : isoNow(),
    mode: SESSION_MODES.includes(raw.mode) ? raw.mode : 'manual-mark',
    phase: SESSION_PHASES.includes(raw.phase) ? raw.phase : 'mapping',
    map: normalizeMapMeta(raw.map),
    points: Array.isArray(raw.points) ? raw.points.map(normalizePoint).filter(Boolean) : [],
    photos: Array.isArray(raw.photos) ? raw.photos.map(normalizePhoto).filter(Boolean) : [],
    mission: raw.mission && typeof raw.mission === 'object' ? raw.mission : null,
    report: raw.report && typeof raw.report === 'object' ? raw.report : null,
    quality: raw.quality && typeof raw.quality === 'object' ? raw.quality : null,
    archivedAt: typeof raw.archivedAt === 'string' ? raw.archivedAt : null,
  };
  return session;
}

function normalizeMapMeta(map) {
  if (!map || typeof map !== 'object') return null;
  const origin = map.origin && typeof map.origin === 'object' ? map.origin : { x: 0, y: 0, yaw: 0 };
  return {
    name: typeof map.name === 'string' ? map.name : 'patrol_map',
    width: Math.round(Number(map.width) || 0),
    height: Math.round(Number(map.height) || 0),
    resolution: Number(map.resolution) || 0,
    origin: { x: Number(origin.x) || 0, y: Number(origin.y) || 0, yaw: Number(origin.yaw) || 0 },
    version: Number(map.version) || 0,
    image: typeof map.image === 'string' ? map.image : null,
  };
}

function normalizePoint(p) {
  if (!p || typeof p !== 'object') return null;
  if (!isFiniteNumber(p.x) || !isFiniteNumber(p.y)) return null;
  return {
    id: typeof p.id === 'string' && p.id ? p.id : shortId('p'),
    label: typeof p.label === 'string' ? p.label : '',
    x: p.x,
    y: p.y,
    yaw: isFiniteNumber(p.yaw) ? p.yaw : 0,
    gimbalPitch: isFiniteNumber(p.gimbalPitch) ? p.gimbalPitch : 0,
    gimbalYaw: isFiniteNumber(p.gimbalYaw) ? p.gimbalYaw : 0,
    status: POINT_STATUSES.includes(p.status) ? p.status : 'pending',
    source: p.source === 'auto' ? 'auto' : 'manual',
    note: typeof p.note === 'string' ? p.note : '',
    createdAt: typeof p.createdAt === 'string' ? p.createdAt : isoNow(),
  };
}

function normalizePhoto(ph) {
  if (!ph || typeof ph !== 'object') return null;
  if (typeof ph.file !== 'string' || !ph.file) return null;
  return {
    id: typeof ph.id === 'string' && ph.id ? ph.id : shortId('ph'),
    type: ph.type === 'auto' ? 'auto' : 'manual',
    pointId: typeof ph.pointId === 'string' ? ph.pointId : null,
    file: ph.file,
    capturedAt: typeof ph.capturedAt === 'string' ? ph.capturedAt : isoNow(),
    label: typeof ph.label === 'string' ? ph.label : '',
  };
}

// ---------------------------------------------------------------------------
// 活动会话指针（跨重启保留，便于刷新页面后接着用）
// ---------------------------------------------------------------------------

function activeFile(dataDir) {
  return path.join(dataDir, 'active.json');
}

export function getActiveSessionId(dataDir) {
  const raw = readJsonSafe(activeFile(dataDir), null);
  const id = raw && typeof raw.sessionId === 'string' ? raw.sessionId : null;
  return id && isValidSessionId(id) ? id : null;
}

export function setActiveSessionId(dataDir, id) {
  writeJsonAtomic(activeFile(dataDir), { sessionId: id ?? null, updatedAt: isoNow() });
}

export function loadActiveSession(dataDir) {
  const id = getActiveSessionId(dataDir);
  if (!id) return null;
  const session = loadSession(dataDir, id);
  if (!session) {
    setActiveSessionId(dataDir, null);
    return null;
  }
  return session;
}

/** 列出全部会话摘要（新的在前）。 */
export function listSessions(dataDir) {
  const root = sessionsRoot(dataDir);
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const ent of entries) {
    if (!ent.isDirectory() || !isValidSessionId(ent.name)) continue;
    const s = loadSession(dataDir, ent.name);
    if (!s) continue;
    out.push({
      id: s.id,
      createdAt: s.createdAt,
      mode: s.mode,
      phase: s.phase,
      archivedAt: s.archivedAt,
      pointCount: s.points.length,
      photoCount: s.photos.length,
    });
  }
  out.sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
  return out;
}

// ---------------------------------------------------------------------------
// 点位
// ---------------------------------------------------------------------------

function nextNumericId(session, list, prefix) {
  let max = 0;
  for (const item of list) {
    const m = new RegExp(`^${prefix}(\\d+)$`).exec(item.id);
    if (m) max = Math.max(max, Number(m[1]));
  }
  let n = max + 1;
  const taken = new Set(list.map((i) => i.id));
  while (taken.has(`${prefix}${n}`)) n += 1;
  return `${prefix}${n}`;
}

/** 新增点位；返回新 Point。 */
export function addPoint(session, input = {}) {
  if (!isFiniteNumber(input.x) || !isFiniteNumber(input.y)) {
    throw new TypeError('点位坐标必须是有限数值');
  }
  const point = {
    id: nextNumericId(session, session.points, 'p'),
    label: typeof input.label === 'string' && input.label.trim()
      ? input.label.trim()
      : `点位 ${session.points.length + 1}`,
    x: input.x,
    y: input.y,
    yaw: isFiniteNumber(input.yaw) ? input.yaw : 0,
    gimbalPitch: isFiniteNumber(input.gimbalPitch) ? input.gimbalPitch : 0,
    gimbalYaw: isFiniteNumber(input.gimbalYaw) ? input.gimbalYaw : 0,
    status: POINT_STATUSES.includes(input.status) ? input.status : 'pending',
    source: input.source === 'auto' ? 'auto' : 'manual',
    note: typeof input.note === 'string' ? input.note : '',
    createdAt: isoNow(),
  };
  session.points.push(point);
  return point;
}

export function findPoint(session, id) {
  return session.points.find((p) => p.id === id) ?? null;
}

/** 更新点位字段（白名单）。返回更新后的 Point；不存在返回 null。 */
export function updatePoint(session, id, patch = {}) {
  const point = findPoint(session, id);
  if (!point) return null;
  if (patch.status !== undefined) {
    if (!POINT_STATUSES.includes(patch.status)) throw new TypeError(`非法点位状态: ${patch.status}`);
    point.status = patch.status;
  }
  if (patch.label !== undefined) point.label = String(patch.label).slice(0, 200);
  if (patch.note !== undefined) point.note = String(patch.note).slice(0, 2000);
  return point;
}

/** 删除点位及其自动照片记录。返回是否删除。 */
export function removePoint(session, id) {
  const idx = session.points.findIndex((p) => p.id === id);
  if (idx < 0) return false;
  session.points.splice(idx, 1);
  session.photos = session.photos.filter((ph) => ph.pointId !== id);
  return true;
}

// ---------------------------------------------------------------------------
// 照片
// ---------------------------------------------------------------------------

/** 登记一张照片（文件由 media 层写好后调用）。 */
export function addPhoto(session, { type = 'manual', pointId = null, file, label = '' } = {}) {
  if (typeof file !== 'string' || !file) throw new TypeError('照片必须有 file 字段');
  const photo = {
    id: nextNumericId(session, session.photos, 'ph'),
    type: type === 'auto' ? 'auto' : 'manual',
    pointId: pointId ?? null,
    file,
    capturedAt: isoNow(),
    label: typeof label === 'string' ? label : '',
  };
  session.photos.push(photo);
  return photo;
}

export function findPhoto(session, id) {
  return session.photos.find((p) => p.id === id) ?? null;
}

/** 按点位查找最近的自动照片。 */
export function findAutoPhotoForPoint(session, pointId) {
  for (let i = session.photos.length - 1; i >= 0; i -= 1) {
    const ph = session.photos[i];
    if (ph.type === 'auto' && ph.pointId === pointId) return ph;
  }
  return null;
}

// ---------------------------------------------------------------------------
// 地图文件
// ---------------------------------------------------------------------------

/** 写地图文件（map.json + 可选 map.png）并更新 session.map 元数据。 */
export function writeMapFiles(dataDir, session, { gridJson, pngBuffer = null, name }) {
  const paths = sessionPaths(dataDir, session.id);
  writeJsonAtomic(path.join(paths.dir, 'map.json'), gridJson);
  if (pngBuffer) writeFileAtomic(paths.mapPng, pngBuffer);
  session.map = {
    name: name || gridJson.name || 'patrol_map',
    width: gridJson.width,
    height: gridJson.height,
    resolution: gridJson.resolution,
    origin: gridJson.origin,
    version: Number(gridJson.version) || 0,
    image: pngBuffer ? 'map.png' : null,
  };
  saveSession(dataDir, session);
  return session.map;
}

/** 读地图 JSON；不存在返回 null。 */
export function loadMapJson(dataDir, sessionId) {
  return readJsonSafe(path.join(sessionPaths(dataDir, sessionId).dir, 'map.json'), null);
}

/** 读地图 PNG 字节；不存在返回 null。 */
export function loadMapPng(dataDir, sessionId) {
  try {
    return fs.readFileSync(sessionPaths(dataDir, sessionId).mapPng);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// 摘要（GET /api/state 用，见 CONTRACT 7.1）
// ---------------------------------------------------------------------------

/** Session -> SessionSummary：去掉大字段，补计数。 */
export function summarize(session) {
  if (!session) return null;
  const autoPhotos = session.photos.filter((p) => p.type === 'auto');
  const pending = session.points.filter((p) => p.status === 'pending').length;
  return {
    id: session.id,
    createdAt: session.createdAt,
    mode: session.mode,
    phase: session.phase,
    map: session.map,
    points: session.points.map((p) => ({ ...p })),
    photos: session.photos.map((p) => ({ ...p })),
    mission: session.mission,
    report: session.report,
    quality: session.quality,
    archivedAt: session.archivedAt,
    pointCount: session.points.length,
    photoCount: session.photos.length,
    autoPhotoCount: autoPhotos.length,
    pendingCount: pending,
  };
}

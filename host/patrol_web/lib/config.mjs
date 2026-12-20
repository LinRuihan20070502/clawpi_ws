// Configuration, paths and thresholds (design section 5.8 / 8).
// Zero npm dependencies: only node built-ins.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { clampNumber, isFiniteNumber } from './util.mjs';

export const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
export const DEFAULT_DATA_DIR = path.join(ROOT, 'data');

export const DEFAULTS = Object.freeze({
  vehicle: {
    host: '192.168.149.1', // robot hot-spot address; the UI must let the user change it
    rosbridgePort: 9090,
    videoPort: 8080,
  },
  server: {
    host: '127.0.0.1', // never expose to LAN by default (design 8)
    port: 8090,
  },
  dataDir: DEFAULT_DATA_DIR,
  video: {
    topic: '/image_raw', // web_video_server topic
    quality: 75,
  },
  control: {
    teleopStaleMs: 350, // no fresh teleop input -> publish zero velocity
    teleopTxHz: 20, // downlink command rate
    statusStaleMs: 2000, // /patrol/status freshness needed for marking points
    gimbalRateDegPerSec: 30, // design 5.6 suggestion
    gimbalTxHz: 10,
    gimbalMaxDeg: { pitchMin: -80, pitchMax: 80, yawMin: -90, yawMax: 90 }, //上限需实车标定
  },
  thresholds: {
    scanFreshSeconds: 0.5,
    scanMinPoints: 60,
    scanRangeMin: 0.1,
    scanRangeMax: 8.0,
    mapUpdateSeconds: 2.0,
    freeSpaceM2: 6.0,
    clearanceM: 0.15, // point clearance to nearest obstacle
    robotRadiusM: 0.05, // nav2 current robot_radius, must be calibrated
    occupiedThreshold: 50, // >= is treated as an obstacle for planning
    maxPoints: 15, // Held-Karp upper bound
  },
  mission: {
    arrivePhotoTimeoutMs: 15000, // snapshot timeout after waypoint_arrived
    photoRetries: 2,
    heartbeatMs: 1000,
    heartbeatTimeoutMs: 5000,
  },
  mock: {
    enabled: false, // --mock or PATROL_MOCK=1
    mapWidth: 200,
    mapHeight: 150,
    resolution: 0.05,
  },
});

function clone(v) {
  return structuredClone ? structuredClone(v) : JSON.parse(JSON.stringify(v));
}

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function deepMerge(base, patch) {
  if (!isPlainObject(patch)) return base;
  const out = Array.isArray(base) ? [...base] : { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (isPlainObject(v) && isPlainObject(out[k])) out[k] = deepMerge(out[k], v);
    else out[k] = v;
  }
  return out;
}

export class ConfigError extends Error {
  constructor(message, field) {
    super(message);
    this.name = 'ConfigError';
    this.statusCode = 400;
    this.field = field;
  }
}

function validHost(host) {
  if (typeof host !== 'string') return false;
  const s = host.trim();
  if (!s || s.length > 253) return false;
  if (s === 'localhost') return true;
  // IPv4 literal or a plain hostname (no scheme, no path, no whitespace)
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(s)) {
    return s.split('.').every((p) => Number(p) <= 255);
  }
  return /^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*$/.test(s);
}

function validPort(port) {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

/** Validate + normalise a full config object; throws ConfigError on bad input. */
export function normalizeConfig(raw, { base = DEFAULTS } = {}) {
  const merged = deepMerge(clone(base), raw ?? {});
  const cfg = clone(DEFAULTS);
  cfg.vehicle = {
    host: String(merged.vehicle?.host ?? DEFAULTS.vehicle.host).trim(),
    rosbridgePort: Number(merged.vehicle?.rosbridgePort ?? DEFAULTS.vehicle.rosbridgePort),
    videoPort: Number(merged.vehicle?.videoPort ?? DEFAULTS.vehicle.videoPort),
  };
  if (!validHost(cfg.vehicle.host)) {
    throw new ConfigError('vehicle.host must be an IP address or hostname', 'vehicle.host');
  }
  if (!validPort(cfg.vehicle.rosbridgePort)) {
    throw new ConfigError('vehicle.rosbridgePort must be 1..65535', 'vehicle.rosbridgePort');
  }
  if (!validPort(cfg.vehicle.videoPort)) {
    throw new ConfigError('vehicle.videoPort must be 1..65535', 'vehicle.videoPort');
  }

  cfg.server = {
    host: String(merged.server?.host ?? DEFAULTS.server.host).trim(),
    port: Number(merged.server?.port ?? DEFAULTS.server.port),
  };
  if (!validHost(cfg.server.host)) throw new ConfigError('server.host must be an IP address', 'server.host');
  if (!validPort(cfg.server.port)) throw new ConfigError('server.port must be 1..65535', 'server.port');

  const dataDir = String(merged.dataDir ?? DEFAULT_DATA_DIR).trim();
  if (!dataDir) throw new ConfigError('dataDir must not be empty', 'dataDir');
  cfg.dataDir = path.resolve(dataDir);

  cfg.video = {
    topic: typeof merged.video?.topic === 'string' && merged.video.topic.startsWith('/')
      ? merged.video.topic
      : DEFAULTS.video.topic,
    quality: Math.round(clampNumber(merged.video?.quality, 10, 100, DEFAULTS.video.quality)),
  };

  cfg.control = {
    teleopStaleMs: clampNumber(merged.control?.teleopStaleMs, 100, 5000, DEFAULTS.control.teleopStaleMs),
    teleopTxHz: clampNumber(merged.control?.teleopTxHz, 1, 50, DEFAULTS.control.teleopTxHz),
    statusStaleMs: clampNumber(merged.control?.statusStaleMs, 100, 60000, DEFAULTS.control.statusStaleMs),
    gimbalRateDegPerSec: clampNumber(
      merged.control?.gimbalRateDegPerSec, 1, 180, DEFAULTS.control.gimbalRateDegPerSec,
    ),
    gimbalTxHz: clampNumber(merged.control?.gimbalTxHz, 1, 50, DEFAULTS.control.gimbalTxHz),
    gimbalMaxDeg: {
      pitchMin: clampNumber(merged.control?.gimbalMaxDeg?.pitchMin, -180, 180, -80),
      pitchMax: clampNumber(merged.control?.gimbalMaxDeg?.pitchMax, -180, 180, 80),
      yawMin: clampNumber(merged.control?.gimbalMaxDeg?.yawMin, -180, 180, -90),
      yawMax: clampNumber(merged.control?.gimbalMaxDeg?.yawMax, -180, 180, 90),
    },
  };

  cfg.thresholds = {
    scanFreshSeconds: clampNumber(merged.thresholds?.scanFreshSeconds, 0.05, 10, 0.5),
    scanMinPoints: Math.round(clampNumber(merged.thresholds?.scanMinPoints, 1, 10000, 60)),
    scanRangeMin: clampNumber(merged.thresholds?.scanRangeMin, 0, 10, 0.1),
    scanRangeMax: clampNumber(merged.thresholds?.scanRangeMax, 0.1, 100, 8),
    mapUpdateSeconds: clampNumber(merged.thresholds?.mapUpdateSeconds, 0.1, 60, 2),
    freeSpaceM2: clampNumber(merged.thresholds?.freeSpaceM2, 0, 10000, 6),
    clearanceM: clampNumber(merged.thresholds?.clearanceM, 0, 5, 0.15),
    robotRadiusM: clampNumber(merged.thresholds?.robotRadiusM, 0, 2, 0.05),
    occupiedThreshold: Math.round(clampNumber(merged.thresholds?.occupiedThreshold, 1, 100, 50)),
    maxPoints: Math.round(clampNumber(merged.thresholds?.maxPoints, 1, 20, 15)),
  };
  if (cfg.thresholds.scanRangeMin >= cfg.thresholds.scanRangeMax) {
    throw new ConfigError('scanRangeMin must be < scanRangeMax', 'thresholds.scanRangeMin');
  }
  cfg.mission = {
    arrivePhotoTimeoutMs: clampNumber(merged.mission?.arrivePhotoTimeoutMs, 1000, 120000, 15000),
    photoRetries: Math.round(clampNumber(merged.mission?.photoRetries, 0, 5, 2)),
    heartbeatMs: clampNumber(merged.mission?.heartbeatMs, 250, 10000, 1000),
    heartbeatTimeoutMs: clampNumber(merged.mission?.heartbeatTimeoutMs, 1000, 60000, 5000),
  };

  cfg.mock = {
    enabled: Boolean(merged.mock?.enabled),
    mapWidth: Math.round(clampNumber(merged.mock?.mapWidth, 10, 2000, 200)),
    mapHeight: Math.round(clampNumber(merged.mock?.mapHeight, 10, 2000, 150)),
    resolution: clampNumber(merged.mock?.resolution, 0.005, 1, 0.05),
  };

  return cfg;
}

export function configPath(dataDir = DEFAULT_DATA_DIR) {
  return path.join(dataDir, 'config.json');
}

/** Load config from disk; missing file means defaults. */
export function loadConfig(dataDir = DEFAULT_DATA_DIR) {
  const file = configPath(dataDir);
  let raw = {};
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') {
      console.warn(`[config] ignoring unreadable ${file}: ${err.message}`);
    }
  }
  const cfg = normalizeConfig(raw);
  // A persisted dataDir wins, unless the caller passed an explicit one.
  if (raw?.dataDir && path.resolve(raw.dataDir) !== path.resolve(dataDir)) {
    cfg.dataDir = path.resolve(raw.dataDir);
  }
  return cfg;
}

/** Persist config atomically (write temp + rename). */
export function saveConfig(cfg) {
  const normal = normalizeConfig(cfg);
  fs.mkdirSync(normal.dataDir, { recursive: true });
  const file = configPath(normal.dataDir);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(normal, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
  return normal;
}

/** Merge a patch into the on-disk config and validate the result. */
export function patchConfig(patch, dataDir = DEFAULT_DATA_DIR) {
  const current = loadConfig(dataDir);
  const merged = normalizeConfig(patch ?? {}, { base: current });
  return saveConfig(merged);
}

/** Paths for one session directory (design 5.4). */
export function sessionPaths(dataDir, sessionId) {
  const dir = path.join(dataDir, 'sessions', sessionId);
  return {
    dir,
    sessionFile: path.join(dir, 'session.json'),
    mapPng: path.join(dir, 'map.png'),
    photosDir: path.join(dir, 'photos'),
    reportFile: path.join(dir, 'report.html'),
  };
}

export function sessionsRoot(dataDir = DEFAULT_DATA_DIR) {
  return path.join(dataDir, 'sessions');
}

/** Media URLs on the vehicle (web_video_server, design 5.10). */
export function videoBase(cfg) {
  return `http://${cfg.vehicle.host}:${cfg.vehicle.videoPort}`;
}

export function rosbridgeUrl(cfg) {
  return `ws://${cfg.vehicle.host}:${cfg.vehicle.rosbridgePort}`;
}

export function snapshotUrl(cfg) {
  const q = new URLSearchParams({
    topic: cfg.video.topic,
    width: '640',
    height: '480',
    quality: String(cfg.video.quality),
  });
  return `${videoBase(cfg)}/snapshot?${q.toString()}`;
}

export function streamUrl(cfg) {
  const q = new URLSearchParams({
    topic: cfg.video.topic,
    type: 'mjpeg',
    width: '640',
    height: '480',
    quality: String(cfg.video.quality),
  });
  return `${videoBase(cfg)}/stream?${q.toString()}`;
}

// OccupancyGrid primitives shared by planner / quality / server / mock.
// Pure functions over plain objects: no I/O, no dependencies.

import zlib from 'node:zlib';

/**
 * @typedef {Object} Rect
 * @property {number} x
 * @property {number} y
 * @property {number} w
 * @property {number} h
 *
 * @typedef {Object} Grid
 * @property {number} width      cells
 * @property {number} height     cells
 * @property {number} resolution meters / cell
 * @property {{x:number,y:number,yaw:number}} origin  world pose of cell (0,0) lower-left corner
 * @property {Int8Array|number[]} data  row-major occupancy, -1 unknown, 0..100 occupied
 * @property {number} [version]  monotonically increasing map version
 * @property {string} [name]
 */

export const UNKNOWN = -1;
export const FREE = 0;

/**
 * Validate + normalise anything that looks like an OccupancyGrid message
 * (`nav_msgs/OccupancyGrid` or the JSON form served by /api/map).
 * @param {any} raw
 * @returns {Grid}
 */
export function normalizeGrid(raw) {
  if (!raw || typeof raw !== 'object') throw new TypeError('grid: expected object');
  const width = Number(raw.width ?? raw.info?.width);
  const height = Number(raw.height ?? raw.info?.height);
  const resolution = Number(raw.resolution ?? raw.info?.resolution);
  const originRaw = raw.origin ?? raw.info?.origin ?? {};
  const origin = {
    x: Number(originRaw.x ?? originRaw.position?.x ?? 0),
    y: Number(originRaw.y ?? originRaw.position?.y ?? 0),
    yaw: Number(originRaw.yaw ?? 0),
  };
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new TypeError('grid: width/height must be positive integers');
  }
  if (!Number.isFinite(resolution) || resolution <= 0) {
    throw new TypeError('grid: resolution must be a positive number');
  }
  const data = toInt8(raw.data ?? raw.occupancy ?? [], width * height);
  const grid = { width, height, resolution, origin, data };
  if (Number.isFinite(raw.version)) grid.version = Number(raw.version);
  if (typeof raw.name === 'string') grid.name = raw.name;
  return grid;
}

function toInt8(data, expected) {
  if (data instanceof Int8Array) {
    if (data.length !== expected) throw new TypeError(`grid: data length ${data.length} != ${expected}`);
    return data;
  }
  if (!Array.isArray(data) && !ArrayBuffer.isView(data)) {
    throw new TypeError('grid: data must be an array');
  }
  if (data.length !== expected) throw new TypeError(`grid: data length ${data.length} != ${expected}`);
  const out = new Int8Array(expected);
  for (let i = 0; i < expected; i += 1) {
    const v = Number(data[i]);
    // JSON round-trips of int8 values are plain numbers; clamp defensively.
    out[i] = Number.isFinite(v) ? Math.max(-1, Math.min(100, Math.round(v))) : UNKNOWN;
  }
  return out;
}

/** Build a grid from explicit parameters (used by mock and tests). */
export function makeGrid({ width, height, resolution, origin = { x: 0, y: 0, yaw: 0 }, fill = UNKNOWN }) {
  return {
    width,
    height,
    resolution,
    origin: { x: Number(origin.x) || 0, y: Number(origin.y) || 0, yaw: Number(origin.yaw) || 0 },
    data: new Int8Array(width * height).fill(fill),
  };
}

export function index(grid, gx, gy) {
  return gy * grid.width + gx;
}

export function inBounds(grid, gx, gy) {
  return gx >= 0 && gy >= 0 && gx < grid.width && gy < grid.height;
}

/** Occupancy value at integer cell, or UNKNOWN outside. */
export function occupancyAt(grid, gx, gy) {
  if (!inBounds(grid, gx, gy)) return UNKNOWN;
  return grid.data[gy * grid.width + gx];
}

export function setOccupancy(grid, gx, gy, value) {
  if (!inBounds(grid, gx, gy)) return;
  grid.data[gy * grid.width + gx] = Math.max(-1, Math.min(100, Math.round(value)));
}

/** World (meters) -> fractional grid coordinates. */
export function worldToGridFloat(grid, x, y) {
  const dx = x - grid.origin.x;
  const dy = y - grid.origin.y;
  const c = Math.cos(-grid.origin.yaw);
  const s = Math.sin(-grid.origin.yaw);
  const lx = dx * c - dy * s;
  const ly = dx * s + dy * c;
  return { gx: lx / grid.resolution, gy: ly / grid.resolution };
}

/** World (meters) -> integer grid cell containing the point. */
export function worldToGrid(grid, x, y) {
  const { gx, gy } = worldToGridFloat(grid, x, y);
  return { gx: Math.floor(gx), gy: Math.floor(gy) };
}

/** Center of a cell in world coordinates. */
export function gridToWorld(grid, gx, gy) {
  const lx = (gx + 0.5) * grid.resolution;
  const ly = (gy + 0.5) * grid.resolution;
  const c = Math.cos(grid.origin.yaw);
  const s = Math.sin(grid.origin.yaw);
  return {
    x: grid.origin.x + lx * c - ly * s,
    y: grid.origin.y + lx * s + ly * c,
  };
}

export function cellCenter(grid, gx, gy) {
  return gridToWorld(grid, gx, gy);
}

/** True when the cell exists and its occupancy is below the obstacle threshold. */
export function isPassable(grid, gx, gy, { occupiedThreshold = 50, allowUnknown = false } = {}) {
  if (!inBounds(grid, gx, gy)) return false;
  const v = grid.data[gy * grid.width + gx];
  if (v === UNKNOWN) return allowUnknown;
  return v < occupiedThreshold;
}

export function isOccupied(grid, gx, gy, { occupiedThreshold = 50 } = {}) {
  if (!inBounds(grid, gx, gy)) return false;
  const v = grid.data[gy * grid.width + gx];
  return v !== UNKNOWN && v >= occupiedThreshold;
}

/** Binary obstacle mask (1 = occupied, 0 = free/unknown). */
export function obstacleMask(grid, { occupiedThreshold = 50 } = {}) {
  const n = grid.width * grid.height;
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) {
    const v = grid.data[i];
    out[i] = v !== UNKNOWN && v >= occupiedThreshold ? 1 : 0;
  }
  return out;
}

/** Binary passable mask (1 = may be traversed). Unknown counts as blocked by default. */
export function passableMask(grid, { occupiedThreshold = 50, allowUnknown = false } = {}) {
  const n = grid.width * grid.height;
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) {
    const v = grid.data[i];
    if (v === UNKNOWN) out[i] = allowUnknown ? 1 : 0;
    else out[i] = v < occupiedThreshold ? 1 : 0;
  }
  return out;
}

/**
 * Grow every obstacle by `radiusM` meters (disk shaped, Euclidean).
 * Returns a Uint8Array with 1 = blocked (original obstacle or inflated).
 * Cells outside the grid count as blocked only at the border when `borderBlocked`.
 */
export function inflateMask(mask, width, height, radiusM, resolution) {
  const radiusCells = Math.max(0, radiusM / resolution);
  if (radiusCells === 0) return Uint8Array.from(mask);
  const r = Math.ceil(radiusCells);
  const r2 = radiusCells * radiusCells;
  const out = new Uint8Array(width * height);
  const offsets = [];
  for (let dy = -r; dy <= r; dy += 1) {
    for (let dx = -r; dx <= r; dx += 1) {
      if (dx * dx + dy * dy <= r2) offsets.push([dx, dy]);
    }
  }
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (mask[y * width + x]) {
        for (const [dx, dy] of offsets) {
          const nx = x + dx;
          const ny = y + dy;
          if (nx >= 0 && ny >= 0 && nx < width && ny < height) out[ny * width + nx] = 1;
        }
      }
    }
  }
  return out;
}

/**
 * Euclidean distance (meters) from each free cell to the nearest obstacle cell,
 * capped at `maxRadiusM`. Cells outside the grid are treated as obstacles so
 * points near the map border do not get an unrealistic clearance.
 * @returns {Float32Array} clearance in meters (capped)
 */
export function clearanceFieldF(grid, { occupiedThreshold = 50, maxRadiusM = 1 }) {
  const { width, height, resolution } = grid;
  const n = width * height;
  const cap = Math.max(1, Math.ceil(maxRadiusM / resolution));
  const INF = cap + 1;
  const D1 = 1;
  const D2 = 1.41421356;
  const dist = new Float64Array(n).fill(INF);

  // Seed: obstacles, unknown cells, and the map border all count as clearance 0.
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = y * width + x;
      const v = grid.data[i];
      const blocked = v === UNKNOWN || v >= occupiedThreshold;
      const border = x === 0 || y === 0 || x === width - 1 || y === height - 1;
      if (blocked || border) dist[i] = 0;
    }
  }

  // Chamfer 3x3/8-邻域 two-pass distance transform (forward then backward).
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = y * width + x;
      let d = dist[i];
      if (d === 0) continue;
      if (x > 0) d = Math.min(d, dist[i - 1] + D1);
      if (y > 0) {
        d = Math.min(d, dist[i - width] + D1);
        if (x > 0) d = Math.min(d, dist[i - width - 1] + D2);
        if (x < width - 1) d = Math.min(d, dist[i - width + 1] + D2);
      }
      dist[i] = Math.min(d, INF);
    }
  }
  for (let y = height - 1; y >= 0; y -= 1) {
    for (let x = width - 1; x >= 0; x -= 1) {
      const i = y * width + x;
      let d = dist[i];
      if (d === 0) continue;
      if (x < width - 1) d = Math.min(d, dist[i + 1] + D1);
      if (y < height - 1) {
        d = Math.min(d, dist[i + width] + D1);
        if (x < width - 1) d = Math.min(d, dist[i + width + 1] + D2);
        if (x > 0) d = Math.min(d, dist[i + width - 1] + D2);
      }
      dist[i] = Math.min(d, INF);
    }
  }

  const out = new Float32Array(n);
  for (let i = 0; i < n; i += 1) out[i] = Math.min(dist[i], cap) * resolution;
  return out;
}

/** Clearance (meters, capped) at a world point; -1 when outside the map. */
export function clearanceAt(grid, x, y, opts = {}) {
  const { gx, gy } = worldToGrid(grid, x, y);
  if (!inBounds(grid, gx, gy)) return -1;
  const field = opts.field ?? clearanceFieldF(grid, opts);
  return field[gy * grid.width + gx];
}

/** Flood fill from a world/cell start over a binary passable mask. Returns Uint8Array. */
export function reachableFrom(mask, width, height, startGx, startGy) {
  const out = new Uint8Array(width * height);
  if (startGx < 0 || startGy < 0 || startGx >= width || startGy >= height) return out;
  const start = startGy * width + startGx;
  if (!mask[start]) return out;
  const queue = [start];
  out[start] = 1;
  for (let qi = 0; qi < queue.length; qi += 1) {
    const i = queue[qi];
    const x = i % width;
    const y = (i - x) / width;
    for (let dy = -1; dy <= 1; dy += 1) {
      for (let dx = -1; dx <= 1; dx += 1) {
        if (dx === 0 && dy === 0) continue;
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
        const ni = ny * width + nx;
        if (mask[ni] && !out[ni]) {
          out[ni] = 1;
          queue.push(ni);
        }
      }
    }
  }
  return out;
}

/** Count of cells with occupancy value 0 (free), used by the quality free-space metric. */
export function freeAreaM2(grid) {
  let count = 0;
  for (let i = 0; i < grid.data.length; i += 1) if (grid.data[i] === FREE) count += 1;
  return count * grid.resolution * grid.resolution;
}

/** Compact JSON form for /api/map (data as a plain array of int8). */
export function gridToJSON(grid) {
  return {
    width: grid.width,
    height: grid.height,
    resolution: grid.resolution,
    origin: { ...grid.origin },
    version: grid.version ?? 0,
    ...(grid.name ? { name: grid.name } : {}),
    data: Array.from(grid.data),
  };
}

// ---------------------------------------------------------------------------
// Minimal PNG encoder (node:zlib only) for map images and report embedding.
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

/**
 * Encode pixels as PNG. `pixels` is RGB (3 bytes/pixel) or gray (1 byte/pixel),
 * row-major, length = width*height*channels.
 */
export function encodePNG(width, height, pixels, channels = 3) {
  const colorType = channels === 1 ? 0 : 2;
  const stride = width * channels;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0; // filter: none
    raw.set(Buffer.from(pixels.buffer ?? pixels, (pixels.byteOffset ?? 0) + y * stride, stride), y * (stride + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Render an OccupancyGrid to a PNG: unknown white, free light gray, occupied black. */
export function gridToPNG(grid, { palette } = {}) {
  const colors = palette ?? {
    unknown: [255, 255, 255],
    free: [214, 214, 214],
    occupied: [30, 30, 30],
  };
  const { width, height, data } = grid;
  const px = Buffer.alloc(width * height * 3);
  for (let i = 0; i < width * height; i += 1) {
    const v = data[i];
    const c = v === UNKNOWN ? colors.unknown : v === 0 ? colors.free : colors.occupied;
    px[i * 3] = c[0];
    px[i * 3 + 1] = c[1];
    px[i * 3 + 2] = c[2];
  }
  return encodePNG(width, height, px, 3);
}

/** Decode a data URL into { mime, buffer }. Returns null when malformed. */
export function decodeDataUrl(dataUrl) {
  if (typeof dataUrl !== 'string') return null;
  const m = /^data:([\w/+.-]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(dataUrl.trim());
  if (!m) return null;
  try {
    return { mime: m[1], buffer: Buffer.from(m[2], 'base64') };
  } catch {
    return null;
  }
}

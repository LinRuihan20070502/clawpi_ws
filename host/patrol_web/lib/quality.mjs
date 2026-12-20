// 建图质量评估（design 5.8「地图质量指标与初始阈值」）。
//
// 本模块是纯函数集合：不读文件、不发网络请求、不持有定时器；输入是一份“状态快照”，
// 输出可直接喂给前端质量面板（每项指标 + 阈值 + 硬/软判定 + 中文原因）。
//
// 阈值字段名以 lib/config.mjs 的 DEFAULTS.thresholds 实际字段名为准
// （scanFreshSeconds / scanMinPoints / scanRangeMin / scanRangeMax / mapUpdateSeconds /
//   freeSpaceM2 / clearanceM / robotRadiusM / occupiedThreshold），
// 同时兼容其它模块常见的别名（见 THRESHOLD_ALIASES，例如 laserFreshnessSec / minValidPoints /
// mapUpdateSec / minFreeAreaM2）。缺省时用 DEFAULTS.thresholds 兜底，保证与配置模块一致。
//
// 等级规则（design 5.8）：
//   - 硬条件失败  -> level = "insufficient"（自动巡检按钮禁用）
//   - 只有软指标失败 -> level = "warning"（操作员需确认“忽略警告”）
//   - 全部通过    -> level = "ready"

import { DEFAULTS } from './config.mjs';
import { clampNumber, isFiniteNumber, isoNow } from './util.mjs';
import {
  clearanceAt,
  clearanceFieldF,
  freeAreaM2,
  inBounds,
  inflateMask,
  obstacleMask,
  passableMask,
  reachableFrom,
  worldToGrid,
} from './grid.mjs';

// ---------------------------------------------------------------------------
// 内部工具
// ---------------------------------------------------------------------------

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function round3(v) {
  return Number.isFinite(v) ? Math.round(v * 1000) / 1000 : null;
}

function round2(v) {
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : null;
}

/** 点位 id 归一化：契约里是 string，缺失时给 null（便于前端显示“未命名点位”）。 */
function pointId(point) {
  const id = point?.id;
  if (typeof id === 'string') return id;
  if (id == null) return null;
  return String(id);
}

/** 把 id 列表拼成中文原因里的短串，避免一屏几十个 id。 */
function formatIds(ids, max = 5) {
  const shown = ids.slice(0, max).map((id) => (id == null ? '未命名点位' : String(id)));
  if (ids.length > max) return `${shown.join('、')} 等 ${ids.length} 个`;
  return shown.join('、');
}

/**
 * 校验 Grid（只校验、不复制数据：大图不能在此处 clone，否则每 0.5 s 评估一次会明显抖动）。
 * 契约里的 Grid 已经是 normalizeGrid 的结果；这里只做最小结构校验。
 */
function assertGrid(grid, ctx) {
  if (!isPlainObject(grid)) throw new TypeError(`${ctx}: grid 必须是对象`);
  const { width, height, resolution, data } = grid;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new TypeError(`${ctx}: grid.width/height 必须是正整数`);
  }
  if (!Number.isFinite(resolution) || resolution <= 0) {
    throw new TypeError(`${ctx}: grid.resolution 必须是正数`);
  }
  if (!Array.isArray(data) && !ArrayBuffer.isView(data)) {
    throw new TypeError(`${ctx}: grid.data 必须是数组或 TypedArray`);
  }
  if (data.length !== width * height) {
    throw new TypeError(`${ctx}: grid.data 长度 ${data.length} != ${width * height}`);
  }
}

/** 校验点位数组（结构错误直接抛 TypeError：宁可报错也不要静默漏判某个点）。 */
function assertPoints(points, ctx) {
  if (!Array.isArray(points)) throw new TypeError(`${ctx}: points 必须是数组`);
  for (const p of points) {
    if (!isPlainObject(p)) throw new TypeError(`${ctx}: points 的每一项必须是对象`);
    if (!isFiniteNumber(p.x) || !isFiniteNumber(p.y)) {
      throw new TypeError(`${ctx}: points 的 x/y 必须是有限数值`);
    }
  }
}

// ---------------------------------------------------------------------------
// 阈值解析（以 config.mjs 的 DEFAULTS.thresholds 为准 + 常见别名）
// ---------------------------------------------------------------------------

// key = config.mjs 里的实际字段名；值是兼容别名（其它模块可能这样写）。
const THRESHOLD_ALIASES = {
  scanFreshSeconds: ['laserFreshnessSec', 'scanFreshnessSec', 'scanMaxAgeSec', 'scanAgeSec'],
  scanMinPoints: ['minValidPoints', 'minScanPoints', 'scanMinValidPoints'],
  scanRangeMin: ['rangeMin'],
  scanRangeMax: ['rangeMax'],
  mapUpdateSeconds: ['mapUpdateSec', 'mapMaxAgeSec', 'maxMapUpdateAgeSec'],
  freeSpaceM2: ['minFreeAreaM2', 'freeSpaceMinM2', 'minFreeSpaceM2'],
  clearanceM: ['minClearanceM', 'pointClearanceM'],
  robotRadiusM: ['robotRadius'],
  occupiedThreshold: ['occThreshold', 'occupiedThresh'],
  // config.mjs 里没有定位超时字段（定位就绪由 /patrol/status 的布尔量表达），
  // 这里保留一个兜底值，仅用于可选的位姿年龄判定（见 evaluateQuality 的 localizationAgeSec）。
  localizationTimeoutSec: ['localizationMaxAgeSec', 'localizationFreshSeconds', 'poseFreshSeconds'],
};

// 兜底默认值 = DEFAULTS.thresholds（同名字段直接取，避免两处写死后漂移）。
const THRESHOLD_FALLBACKS = {
  ...DEFAULTS.thresholds,
  localizationTimeoutSec: 5.0,
};

/**
 * 解析阈值：优先 thresholds 参数里的 config 字段名，其次别名，最后 DEFAULTS.thresholds。
 * 也接受整个 cfg（自动取 cfg.thresholds），方便调用方少写一层。
 */
function resolveThresholds(raw) {
  if (raw != null && typeof raw !== 'object') {
    throw new TypeError('evaluateQuality: thresholds 必须是对象');
  }
  const src = isPlainObject(raw?.thresholds) ? raw.thresholds : (raw ?? {});
  const out = {};
  for (const [key, aliases] of Object.entries(THRESHOLD_ALIASES)) {
    let value = null;
    for (const name of [key, ...aliases]) {
      const candidate = src[name];
      if (typeof candidate === 'number' && Number.isFinite(candidate)) {
        value = candidate;
        break;
      }
    }
    out[key] = value == null ? THRESHOLD_FALLBACKS[key] : value;
  }
  return out;
}

// ---------------------------------------------------------------------------
// scanStats：雷达统计（design 5.8「雷达有效点」）
// ---------------------------------------------------------------------------

const DEFAULT_RANGE_MIN = 0.1;
const DEFAULT_RANGE_MAX = 8.0;

/**
 * 统计一帧雷达的有效测距点。
 * 同时接受 sensor_msgs/LaserScan 原始消息（含 Infinity / NaN / null）与已统计对象 {validPoints}。
 * 有效点定义（design 5.8）：有限数值且 rangeMin <= r <= rangeMax。
 *
 * @param {any} scan
 * @param {{rangeMin?: number, rangeMax?: number}} [options]
 * @returns {{validPoints: number, min: number|null, max: number|null, hasData: boolean}}
 */
export function scanStats(scan, options = {}) {
  const { rangeMin = DEFAULT_RANGE_MIN, rangeMax = DEFAULT_RANGE_MAX } = options ?? {};
  const lo = Number(rangeMin);
  const hi = Number(rangeMax);
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) {
    throw new TypeError('scanStats: rangeMin/rangeMax 必须是有限数值');
  }
  if (lo > hi) throw new TypeError('scanStats: rangeMin 不能大于 rangeMax');

  if (scan == null) return { validPoints: 0, min: null, max: null, hasData: false };
  if (typeof scan !== 'object') throw new TypeError('scanStats: scan 必须是对象或 null');

  const ranges = scan.ranges;
  if (Array.isArray(ranges) || ArrayBuffer.isView(ranges)) {
    let validPoints = 0;
    let min = null;
    let max = null;
    for (let i = 0; i < ranges.length; i += 1) {
      const r = ranges[i];
      // 只认真正的有限 number：Infinity / NaN / null / 字符串一律不算有效点。
      if (typeof r !== 'number' || !Number.isFinite(r)) continue;
      if (r < lo || r > hi) continue;
      validPoints += 1;
      if (min === null || r < min) min = r;
      if (max === null || r > max) max = r;
    }
    return { validPoints, min, max, hasData: validPoints > 0 };
  }

  // 已统计过的对象：直通（服务端/适配器可能只保留统计量，不保留整帧 ranges）。
  const pre = Number(scan.validPoints);
  if (Number.isFinite(pre)) {
    const validPoints = Math.max(0, Math.trunc(pre));
    return {
      validPoints,
      min: isFiniteNumber(scan.min) ? Number(scan.min) : null,
      max: isFiniteNumber(scan.max) ? Number(scan.max) : null,
      hasData: validPoints > 0,
    };
  }

  throw new TypeError('scanStats: 需要 LaserScan.ranges 或已统计的 {validPoints}');
}

// ---------------------------------------------------------------------------
// 余量场缓存（WeakMap: 同一个 grid 对象只算一次 clearanceFieldF）
// ---------------------------------------------------------------------------

// 缓存条目与 grid 的 data 引用 / 尺寸 / version 绑定；/map 每帧都会产出新的 Grid 对象，
// 旧对象随 Map 一起被 GC，不会泄漏。
const GRID_CACHE = new WeakMap();

function cacheEntry(grid) {
  const n = grid.width * grid.height;
  const version = Number(grid.version ?? 0);
  let entry = GRID_CACHE.get(grid);
  if (!entry || entry.dataRef !== grid.data || entry.n !== n || entry.version !== version) {
    entry = { dataRef: grid.data, n, version, field: null, fieldMaxRadiusM: null, fieldOccupiedThreshold: null, freeAreaM2: null };
    GRID_CACHE.set(grid, entry);
  }
  return entry;
}

/**
 * 取（或算）余量场。
 * 只需判定 >= clearanceM，因此上限取 max(1 m, 2*clearanceM)：数值够准，且不会被截断到阈值以下。
 */
function getClearanceField(grid, { clearanceM, occupiedThreshold }) {
  const entry = cacheEntry(grid);
  const maxRadiusM = Math.max(1, clearanceM * 2);
  if (
    !entry.field ||
    entry.fieldMaxRadiusM !== maxRadiusM ||
    entry.fieldOccupiedThreshold !== occupiedThreshold
  ) {
    entry.field = clearanceFieldF(grid, { occupiedThreshold, maxRadiusM });
    entry.fieldMaxRadiusM = maxRadiusM;
    entry.fieldOccupiedThreshold = occupiedThreshold;
  }
  return entry.field;
}

/**
 * 决定用哪个余量场：调用方传入的 field 优先（复用，避免重复计算），否则内部算并缓存。
 * 传入的 field 长度不匹配属于调用方 bug，这里安全降级为自行计算（实时状态循环里不宜抛错）。
 */
function resolveClearanceField(grid, { field, clearanceField, clearanceM, occupiedThreshold }) {
  const n = grid.width * grid.height;
  const provided = field ?? clearanceField;
  if (provided != null && (Array.isArray(provided) || ArrayBuffer.isView(provided)) && provided.length === n) {
    return provided;
  }
  return getClearanceField(grid, { clearanceM, occupiedThreshold });
}

/** 缓存自由空间面积（design 5.8「自由空间面积」= 占用值 0 的栅格数 × 分辨率²）。 */
function getFreeAreaM2(grid) {
  const entry = cacheEntry(grid);
  if (entry.freeAreaM2 == null) entry.freeAreaM2 = freeAreaM2(grid);
  return entry.freeAreaM2;
}

// ---------------------------------------------------------------------------
// pointClearances：单点余量（design 5.8「标点通行余量」）
// ---------------------------------------------------------------------------

/**
 * 每个标点到最近障碍的空闲半径（米）。
 * `field` 可由调用方传入复用（quality/planner 共用同一份 clearanceFieldF 结果）；
 * 否则内部算一次并对同一个 grid 用 WeakMap 缓存，避免在循环里重复算整张图。
 *
 * @param {any} grid
 * @param {{id?:string,x:number,y:number}[]} points
 * @param {{clearanceM?:number, occupiedThreshold?:number, field?:ArrayLike<number>, clearanceField?:ArrayLike<number>}} [options]
 * @returns {{id: string|null, clearanceM: number, pass: boolean}[]}
 */
export function pointClearances(grid, points, options = {}) {
  const { clearanceM = 0.15, occupiedThreshold = 50, field, clearanceField } = options ?? {};
  assertGrid(grid, 'pointClearances');
  assertPoints(points, 'pointClearances');

  const thresholdM = clampNumber(clearanceM, 0, 100, 0.15);
  const occupied = Math.round(clampNumber(occupiedThreshold, 1, 100, 50));
  const resolvedField = resolveClearanceField(grid, {
    field,
    clearanceField,
    clearanceM: thresholdM,
    occupiedThreshold: occupied,
  });

  const out = [];
  for (const point of points) {
    const id = pointId(point);
    const clearance = clearanceAt(grid, point.x, point.y, { field: resolvedField, occupiedThreshold: occupied });
    // clearanceAt 对越界点返回 -1（design 5.8：无关卡时按 0 处理并判失败）。
    if (!Number.isFinite(clearance) || clearance < 0) {
      out.push({ id, clearanceM: 0, pass: false });
      continue;
    }
    // 保留 3 位小数（毫米级足够），并用同一数值做比较，保证“显示值/判定”自洽。
    const meters = round3(clearance);
    out.push({ id, clearanceM: meters, pass: meters >= thresholdM });
  }
  return out;
}

// ---------------------------------------------------------------------------
// pointReachability：点位连通性（design 5.8「点位连通」）
// ---------------------------------------------------------------------------

// 调试用 mask 的内存上限（格数）：超过就不返回，避免大图调用方无意中把几十 MB 数组带走。
const MASK_CELL_LIMIT = 4_000_000;

/**
 * 从机器人当前位姿出发，在“膨胀机器人半径”的可站立栅格上做连通域，判断每个点是否可达。
 * 步骤：passableMask(可通行) + obstacleMask -> inflateMask(障碍按机器人半径膨胀)
 *      -> 可站立 = 可通行 && 非膨胀障碍 -> reachableFrom(起点连通域)。
 *
 * 注意 grid.mjs 的 inflateMask 语义是“把 mask 里为 1 的格向外膨胀，输出 1=膨胀后障碍”
 * （CONTRACT.md 第 1 节），因此必须喂 obstacleMask 而不是 passableMask——
 * 若把“可通行”当成障碍去膨胀，得到的会是“可通行格附近”的集合，语义完全相反。
 *
 * @param {any} grid
 * @param {{id?:string,x:number,y:number}[]} points
 * @param {{startPose?:{x:number,y:number}, robotRadiusM?:number, occupiedThreshold?:number,
 *          allowUnknown?:boolean, includeMask?:boolean}} [options]
 * @returns {{reachable:(string|null)[], unreachable:(string|null)[], startOk:boolean, mask?:Uint8Array}}
 */
export function pointReachability(grid, points, options = {}) {
  const {
    startPose,
    robotRadiusM = 0.05,
    occupiedThreshold = 50,
    allowUnknown = false,
    includeMask = true,
  } = options ?? {};
  assertGrid(grid, 'pointReachability');
  assertPoints(points, 'pointReachability');

  const { width, height, resolution } = grid;
  const n = width * height;
  const ids = points.map((p) => pointId(p));
  const result = { reachable: [], unreachable: [], startOk: false };

  // 没有可用位姿：安全降级（不是崩溃）——起点未知，所有点位都按“不可达”报告。
  if (!isPlainObject(startPose) || !isFiniteNumber(startPose.x) || !isFiniteNumber(startPose.y)) {
    result.unreachable = [...ids];
    return result;
  }

  const occupied = Math.round(clampNumber(occupiedThreshold, 1, 100, 50));
  const radiusM = clampNumber(robotRadiusM, 0, 100, 0.05);
  // 可通行（决定能否站立；unknown 由 allowUnknown 控制是否放行）。
  const passable = passableMask(grid, { occupiedThreshold: occupied, allowUnknown: Boolean(allowUnknown) });
  // 障碍（喂给 inflateMask 的输入语义：1=障碍），未知格不在此集合内，靠 passable 兜住。
  const obstacles = obstacleMask(grid, { occupiedThreshold: occupied });
  const inflated = inflateMask(obstacles, width, height, radiusM, resolution);

  // 机器人可站立格：本身可通行，且不在膨胀后的障碍里（原地写回 passable，省一份大数组）。
  const standable = passable;
  for (let i = 0; i < n; i += 1) standable[i] = passable[i] && !inflated[i] ? 1 : 0;

  const start = worldToGrid(grid, startPose.x, startPose.y);
  const startOk = inBounds(grid, start.gx, start.gy) && standable[start.gy * width + start.gx] === 1;
  result.startOk = startOk;

  const region = startOk ? reachableFrom(standable, width, height, start.gx, start.gy) : new Uint8Array(n);
  for (let i = 0; i < points.length; i += 1) {
    const cell = worldToGrid(grid, points[i].x, points[i].y);
    const ok = inBounds(grid, cell.gx, cell.gy) && region[cell.gy * width + cell.gx] === 1;
    if (ok) result.reachable.push(ids[i]);
    else result.unreachable.push(ids[i]);
  }

  // mask 仅用于调试（1 = 机器人可站立）：契约里是可选字段，小图默认返回，
  // 超过 MASK_CELL_LIMIT 的大图即便 includeMask=true 也省略，避免调用方无意间带走几十 MB。
  if (includeMask && n <= MASK_CELL_LIMIT) result.mask = standable;
  return result;
}

// ---------------------------------------------------------------------------
// evaluateQuality：质量总评（design 5.8）
// ---------------------------------------------------------------------------

/** 把 now 参数（Date / 毫秒数 / ISO 串）归一成毫秒；缺省取当前时间。 */
function toNowMs(value) {
  if (value instanceof Date) {
    const t = value.getTime();
    if (Number.isFinite(t)) return t;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const t = Date.parse(value);
    if (Number.isFinite(t)) return t;
  }
  return Date.now();
}

/**
 * 把 ROS 时间戳（{sec,nanosec} / {secs,nsecs} / 数字 / ISO 串）转成 epoch 秒。
 * 数字约定：>= 1e12 视为毫秒时间戳，>= 1e8 视为秒时间戳；更小的数字当作“相对年龄”，
 * 由 resolveScanAgeSec 直接采用（有些适配器只保留 age 不保留 stamp）。
 */
function stampToEpochSec(stamp) {
  if (stamp == null) return null;
  if (typeof stamp === 'number') {
    if (!Number.isFinite(stamp)) return null;
    if (Math.abs(stamp) >= 1e12) return stamp / 1000;
    if (Math.abs(stamp) >= 1e8) return stamp;
    return null;
  }
  if (typeof stamp === 'string') {
    const t = Date.parse(stamp);
    return Number.isFinite(t) ? t / 1000 : null;
  }
  if (isPlainObject(stamp)) {
    const sec = Number(stamp.sec ?? stamp.secs ?? stamp.seconds);
    if (!Number.isFinite(sec) || sec <= 0) return null; // 0 表示未填（ROS 里的“空时间”）
    const nsecValue = Number(stamp.nanosec ?? stamp.nsecs ?? stamp.nsec ?? stamp.nanoseconds ?? 0);
    return sec + (Number.isFinite(nsecValue) ? nsecValue / 1e9 : 0);
  }
  return null;
}

/**
 * 解析雷达数据年龄（秒）。优先用 scan.stamp 与当前时间差；
 * 没有可用 stamp 时退回调用方给的 lastScanAgeSec；都没有则返回 null（本项不判定）。
 */
function resolveScanAgeSec(scan, { explicitAge, nowMs }) {
  if (isPlainObject(scan)) {
    const stamp = scan.stamp ?? scan.header?.stamp ?? null;
    // stamp === 0 视为“未填”（ROS 空时间 / 适配器默认值），不能当成“年龄 0 s”误判为新鲜。
    if (typeof stamp === 'number' && Number.isFinite(stamp) && stamp > 0 && stamp < 1e8) {
      // 小数字：调用方直接塞了“年龄”（秒），比 epoch 更像年龄。
      return stamp;
    }
    const epochSec = stampToEpochSec(stamp);
    if (epochSec != null) {
      const age = nowMs / 1000 - epochSec;
      // 车端时钟略超前时 age 可能为负：按 0（刚刚更新）处理，避免出现负年龄。
      return Math.max(0, age);
    }
  }
  // 注意 Number(null) === 0：必须先排除 null/undefined，否则“没给年龄”会被当成“0 s 前”误判为新鲜。
  if (explicitAge != null) {
    const explicit = Number(explicitAge);
    if (Number.isFinite(explicit) && explicit >= 0) return explicit;
  }
  return null;
}

/**
 * 质量总评（design 5.8）。
 *
 * 硬条件（失败且“当前阶段需要” -> insufficient，计入 blocking）：
 *   - 无地图：任何时候都是硬条件（没有地图什么都做不了）。
 *   - 无点位 / 点位不可达 / 定位未就绪 / 图传不可用：只在自动阶段（missionRunning=true）计入 blocking。
 *   - 标点通行余量不足：任何时候都计入 blocking（余量是点自身的属性，建图阶段即可判定；
 *     design 5.8 明确它是“自动巡检阻止”项）。
 * 软条件（失败 -> warning，计入 warnings）：雷达新鲜度、雷达有效点数、地图更新年龄、自由空间面积。
 *
 * missionRunning=false（建图阶段）的额外约定（重要）：
 *   建图时点位/图传/定位本来就还没就绪，因此这些指标仍然照常列进 metrics、照常给 pass=false 与
 *   severity="hard"，但不计入 blocking（否则建图阶段会一直是“不足”，UI 无法区分“还没开始”和
 *   “就绪失败”）。无点位时“标点数量”直接 pass=true 并附中文说明：建图标点前 0 个点是正常的。
 *
 * @param {{
 *   grid?: any, scan?: any, lastMapUpdateAgeSec?: number|null, lastScanAgeSec?: number|null,
 *   points?: any[], startPose?: {x:number,y:number}|null,
 *   localizationReady?: boolean, videoAvailable?: boolean, thresholds?: any,
 *   clearanceField?: ArrayLike<number>|null, missionRunning?: boolean,
 *   now?: Date|number|string, localizationAgeSec?: number|null
 * }} [input]
 * @returns {{level:'ready'|'warning'|'insufficient', metrics:object[], blocking:string[],
 *            warnings:string[], checkedAt:string}}
 */
export function evaluateQuality(input) {
  if (input != null && typeof input !== 'object') {
    throw new TypeError('evaluateQuality: 参数必须是对象');
  }
  const {
    grid = null,
    scan = null,
    lastMapUpdateAgeSec = null,
    mapAgeSec = null,
    lastScanAgeSec = null,
    scanAgeSec = null,
    points = null,
    startPose = null,
    localizationReady = false,
    videoAvailable = false,
    thresholds = null,
    clearanceField = null,
    missionRunning = false,
    localizationAgeSec = null,
    now = null,
  } = input ?? {};

  const nowMs = toNowMs(now);
  const th = resolveThresholds(thresholds);
  // “自动阶段”语义：只有自动巡检/自动巡检前检查时为 true；建图阶段为 false。
  const mission = Boolean(missionRunning);
  const hasGrid = grid != null;
  if (hasGrid) assertGrid(grid, 'evaluateQuality');
  const pts = points ?? [];
  assertPoints(pts, 'evaluateQuality');

  const metrics = [];
  const blocking = [];
  const warnings = [];

  /**
   * 写一条指标。
   * countAs：失败时是否计入 blocking('hard') / warnings('soft')；null 表示只展示不计数
   * （例如“无地图”导致无法评估的派生指标，避免同一个根因刷出四条原因）。
   */
  const add = (spec) => {
    const item = {
      key: spec.key,
      label: spec.label,
      value: spec.value === undefined ? null : spec.value,
      unit: spec.unit ?? '',
      threshold: spec.threshold === undefined ? null : spec.threshold,
      pass: Boolean(spec.pass),
      severity: spec.severity,
      message: spec.message ?? '',
    };
    metrics.push(item);
    if (!item.pass) {
      const text = spec.reason ?? spec.message ?? spec.label;
      if (spec.countAs === 'hard') blocking.push(text);
      else if (spec.countAs === 'soft') warnings.push(text);
    }
    return item;
  };

  // ---- 雷达统计 ----------------------------------------------------------
  const scanInfo = scan == null ? null : scanStats(scan, { rangeMin: th.scanRangeMin, rangeMax: th.scanRangeMax });
  const scanAge = resolveScanAgeSec(scan, { explicitAge: lastScanAgeSec ?? scanAgeSec, nowMs });

  // 软指标 1/4：雷达数据新鲜度（design 5.8：年龄 <= 0.5 s）。
  // 没有 stamp 也没有 lastScanAgeSec 时“不判此项”（pass=true + 说明），与“数据缺失”区分开：
  // 数据缺失由下面的“雷达有效点数”报出来。
  const freshPass = scanAge == null ? true : scanAge <= th.scanFreshSeconds;
  add({
    key: 'scanFreshness',
    label: '雷达数据新鲜度',
    value: scanAge == null ? null : round3(scanAge),
    unit: 's',
    threshold: th.scanFreshSeconds,
    pass: freshPass,
    severity: 'soft',
    countAs: 'soft',
    message: scanAge == null
      ? '未提供雷达时间戳，本项未判定'
      : freshPass
        ? ''
        : `雷达数据已 ${round3(scanAge)} s 未更新（阈值 ${th.scanFreshSeconds} s）`,
  });

  // 软指标 2/4：雷达有效点数（design 5.8：0.1–8 m 内 >= 60 点/帧）。
  const validPoints = scanInfo ? scanInfo.validPoints : 0;
  const validPointsPass = validPoints >= th.scanMinPoints;
  add({
    key: 'scanValidPoints',
    label: '雷达有效点数',
    value: validPoints,
    unit: '点',
    threshold: th.scanMinPoints,
    pass: validPointsPass,
    severity: 'soft',
    countAs: 'soft',
    message: scan == null
      ? '未收到雷达数据（/scan_raw）'
      : validPointsPass
        ? ''
        : `雷达有效点 ${validPoints} < ${th.scanMinPoints}（有效测距 ${th.scanRangeMin}–${th.scanRangeMax} m）`,
  });

  // ---- 地图相关（需要 grid 才能算） --------------------------------------
  const mapAgeRaw = lastMapUpdateAgeSec ?? mapAgeSec;
  const mapAge = Number.isFinite(Number(mapAgeRaw)) && Number(mapAgeRaw) >= 0 ? Number(mapAgeRaw) : null;
  const freeSpace = hasGrid ? round2(getFreeAreaM2(grid)) : null;

  // 软指标 3/4：地图更新频率（design 5.8：运动时最近 /map 更新年龄 <= 2 s）。
  // 无地图时本项与自由空间都只展示失败、不计入 warnings：根因由 blocking 的“缺少地图”统一说明。
  const mapAgePass = hasGrid ? (mapAge == null ? true : mapAge <= th.mapUpdateSeconds) : false;
  add({
    key: 'mapUpdate',
    label: '地图更新频率',
    value: mapAge == null ? null : round3(mapAge),
    unit: 's',
    threshold: th.mapUpdateSeconds,
    pass: mapAgePass,
    severity: 'soft',
    countAs: hasGrid ? 'soft' : null,
    message: !hasGrid
      ? '未收到地图，无法评估'
      : mapAge == null
        ? '未提供地图更新时间，本项未判定'
        : mapAgePass
          ? ''
          : `地图已 ${round3(mapAge)} s 未更新（阈值 ${th.mapUpdateSeconds} s）`,
  });

  // 软指标 4/4：自由空间面积（design 5.8：占用值 0 的栅格数 × 分辨率² >= 6.0 m²）。
  const freeSpacePass = hasGrid ? freeSpace >= th.freeSpaceM2 : false;
  add({
    key: 'freeSpace',
    label: '可通行自由空间',
    value: freeSpace,
    unit: 'm²',
    threshold: th.freeSpaceM2,
    pass: freeSpacePass,
    severity: 'soft',
    countAs: hasGrid ? 'soft' : null,
    message: !hasGrid
      ? '未收到地图，无法评估'
      : freeSpacePass
        ? ''
        : `自由空间 ${freeSpace} m² < ${th.freeSpaceM2} m²（继续建图/移动）`,
  });

  // ---- 点位相关 ----------------------------------------------------------
  // 硬指标：标点数量。
  // 建图阶段（missionRunning=false）0 个点是正常的（design 5.8：建图标点时质量可以不足，
  // 只提示继续建图/移动，不阻止标点），因此此时 pass=true 并附说明；
  // 自动阶段 0 个点是无意义的 -> 硬条件失败（blocking）。
  const pointCount = pts.length;
  const pointCountPass = pointCount > 0 || !mission;
  add({
    key: 'pointCount',
    label: '标点数量',
    value: pointCount,
    unit: '个',
    threshold: 1,
    pass: pointCountPass,
    severity: 'hard',
    countAs: mission ? 'hard' : null,
    message: pointCount > 0
      ? ''
      : mission
        ? '无标点：自动巡检至少需要 1 个点位'
        : '建图阶段暂无点位（正常，标点后自动更新）',
  });

  // 硬指标：标点通行余量（design 5.8：点位所在栅格到最近障碍的空闲半径 >= 0.15 m）。
  let clearanceResults = [];
  if (hasGrid && pointCount > 0) {
    clearanceResults = pointClearances(grid, pts, {
      clearanceM: th.clearanceM,
      occupiedThreshold: th.occupiedThreshold,
      field: clearanceField,
    });
  }
  const badClearance = clearanceResults.filter((r) => !r.pass);
  const minClearance = clearanceResults.length
    ? clearanceResults.reduce((min, r) => (min == null ? r.clearanceM : Math.min(min, r.clearanceM)), null)
    : null;
  const clearancePass = hasGrid ? badClearance.length === 0 : false;
  add({
    key: 'pointClearance',
    label: '标点通行余量',
    value: minClearance,
    unit: 'm',
    threshold: th.clearanceM,
    pass: clearancePass,
    severity: 'hard',
    countAs: hasGrid ? 'hard' : null,
    message: !hasGrid
      ? '未收到地图，无法评估'
      : pointCount === 0
        ? '暂无点位，本项空过'
        : clearancePass
          ? ''
          : `${badClearance.length} 个点位通行余量不足 ${th.clearanceM} m：${formatIds(badClearance.map((r) => r.id))}`,
  });

  // 硬指标：点位连通性（design 5.8：膨胀障碍后的栅格上，所有点与机器人当前位姿互相可达）。
  let reachability = null;
  if (hasGrid && pointCount > 0) {
    reachability = pointReachability(grid, pts, {
      startPose,
      robotRadiusM: th.robotRadiusM,
      occupiedThreshold: th.occupiedThreshold,
    });
  }
  const unreachableIds = reachability ? reachability.unreachable : [];
  const startOk = reachability ? reachability.startOk : true;
  const reachabilityPass = hasGrid ? startOk && unreachableIds.length === 0 : false;
  add({
    key: 'pointReachability',
    label: '点位连通性',
    value: hasGrid ? unreachableIds.length : null,
    unit: '个',
    threshold: 0,
    pass: reachabilityPass,
    severity: 'hard',
    countAs: hasGrid && mission ? 'hard' : null,
    message: !hasGrid
      ? '未收到地图，无法评估'
      : pointCount === 0
        ? '暂无点位，本项空过'
        : !startOk
          ? '机器人当前位置不在可通行区域内（或位姿未知），无法连通到点位'
          : reachabilityPass
            ? ''
            : `${unreachableIds.length} 个点位从当前位置不可达：${formatIds(unreachableIds)}`,
  });

  // ---- 阶段状态（自动阶段为硬条件，建图阶段只展示） ----------------------
  // 硬指标：定位状态（design 5.8：自动阶段 AMCL 位姿/地图 TF 新鲜，自动巡检前必须为真）。
  const locReady = localizationReady === true;
  // 可选的位姿年龄（caller 额外传入；契约里没有，属于可选扩展）：只在给了 localizationAgeSec 时判定。
  const locAge = Number(localizationAgeSec);
  const locAgeKnown = Number.isFinite(locAge) && locAge >= 0;
  const locAgePass = !locAgeKnown || locAge <= th.localizationTimeoutSec;
  const locPass = locReady && locAgePass;
  add({
    key: 'localization',
    label: '定位状态',
    value: locReady,
    unit: '',
    threshold: true,
    pass: locPass,
    severity: 'hard',
    countAs: mission ? 'hard' : null,
    message: locPass
      ? ''
      : locReady
        ? `定位位姿已 ${round3(locAge)} s 未更新（阈值 ${th.localizationTimeoutSec} s）`
        : '定位未就绪（等待 AMCL 位姿/地图 TF）',
  });

  // 硬指标：图传可用性（design 5.8/5.10：自动巡检抓拍依赖图传；手动模式可继续）。
  const videoOk = videoAvailable === true;
  add({
    key: 'video',
    label: '图传可用性',
    value: videoOk,
    unit: '',
    threshold: true,
    pass: videoOk,
    severity: 'hard',
    countAs: mission ? 'hard' : null,
    message: videoOk ? '' : '图传不可用（自动巡检抓拍依赖图传；手动模式可继续）',
  });

  // 无地图是唯一“无条件”的硬条件：补一条 blocking 说明（放在最前面，便于 UI 首先展示）。
  if (!hasGrid) blocking.unshift('缺少地图：尚未收到 /map，无法评估建图质量');

  // 等级规则（design 5.8）：硬条件失败 -> 不足；只有软指标失败 -> 警告；全部通过 -> 就绪。
  const level = blocking.length > 0 ? 'insufficient' : warnings.length > 0 ? 'warning' : 'ready';

  return {
    level,
    metrics,
    blocking,
    warnings,
    checkedAt: isoNow(new Date(nowMs)),
  };
}

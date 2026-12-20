// ===========================================================================
// lib/planner.mjs —— 路径规划 + 精确 TSP（design 5.9 / CONTRACT.md 第 3 节）
//
// 纯函数模块：不读文件、不发网络请求、零 npm 依赖，只依赖同目录 `./grid.mjs`。
//
// 对外 API（签名与 CONTRACT.md 第 3 节逐字一致）：
//   planPath(grid, opts)            单段 8 邻域 A*（真实米数代价 + 欧氏启发）
//   computeCostMatrix(grid, opts)   起点 + 各点两两最短路代价矩阵（对称）
//   solveTSP(matrix)                Held-Karp 精确闭环 TSP（固定从 0 出发，n ≤ 15）
//   planPatrolRoute(grid, opts)     可达性 + 通行余量 + 代价矩阵 + TSP + 回程一体化
//
// 返回约定（失败时也保持字段形状，方便集成方无脑解构）：
//   planPath        -> {ok, reason?, path:[{x,y,gx,gy}], lengthM, cells}
//   computeCostMatrix -> {ok, reason?, ids, matrix, unreachable, paths:Map}
//   solveTSP        -> {ok, order, totalCost, reason?}
//   planPatrolRoute -> {ok, reason?, route, orderedPoints, legs, totalMeters,
//                       unreachable, blockedClearance, matrix, tsp}
//
// 两点重要语义（design 5.9）：
//   1) 起/终点落在障碍或未知格时**绝不静默吸附**到最近空闲格，而是返回
//      reason = blocked_start / blocked_goal / out_of_bounds / unreachable。
//   2) computeCostMatrix 的 `ok:true` 表示"矩阵已算出"，个别点不可达时相关行
//      为 Infinity 并列入 `unreachable`；只有起点本身非法时才 `ok:false`。
//
// 性能（design 5.9 要求 4000×4000 / 1600 万格也要可接受）：
//   - A* 全迭代实现，无递归；open 集为手写二叉堆（Int32Array + Float64Array）。
//   - g 值用 Float32Array、父指针只用 1 字节方向码（8 邻域方向），1600 万格
//     的工作区约 80 MB，且**按栅格尺寸复用**，16×16 次查询不再重复分配。
//   - 可通行/膨胀掩码按 grid 对象做 WeakMap 缓存（同一张图只膨胀一次）。
// ===========================================================================

import {
  worldToGrid,
  inBounds,
  passableMask,
  inflateMask,
  clearanceFieldF,
  clearanceAt,
} from './grid.mjs';

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------

/** legs[].from / legs[].to 里代表"起点"的哨兵字符串（起点没有 pointId）。 */
const START_KEY = '__start__';

/** Held-Karp 允许的最大非起点节点数（design 5.9：点数上限 15）。 */
const TSP_MAX_N = 15;

/** 8 邻域方向表：索引 0..7 对应"父格 -> 子格"的栅格偏移。 */
const DX = [1, 1, 0, -1, -1, -1, 0, 1];
const DY = [0, 1, 1, 1, 0, -1, -1, -1];

/** 方向字节的高位用作"已出堆（closed）"标记，低位（0..8）是父方向码，0 = 无父/起点。 */
const CLOSED_BIT = 0x80;
const DIR_MASK = 0x7f;

// ---------------------------------------------------------------------------
// 输入校验小工具
// ---------------------------------------------------------------------------

function optsOf(opts, api) {
  if (opts === undefined || opts === null) return {};
  if (typeof opts !== 'object') throw new TypeError(`${api}: opts 必须是对象`);
  return opts;
}

/** 只接受有限数值，否则回退；数值选项用宽松策略（有默认值），结构输入用严格策略。 */
function finiteOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/**
 * 校验并原样返回 Grid；`null`/`undefined` 表示"没有地图"，由调用方转成 no_grid。
 * 结构非法时抛 TypeError（严格校验：不要拿原始 ROS 消息直接调用，先 normalizeGrid）。
 */
function asGrid(grid, api) {
  if (grid === undefined || grid === null) return null;
  if (typeof grid !== 'object') throw new TypeError(`${api}: grid 必须是对象或 null`);
  const { width, height, resolution, origin, data } = grid;
  if (!Number.isInteger(width) || width <= 0) throw new TypeError(`${api}: grid.width 必须是正整数`);
  if (!Number.isInteger(height) || height <= 0) throw new TypeError(`${api}: grid.height 必须是正整数`);
  if (typeof resolution !== 'number' || !Number.isFinite(resolution) || resolution <= 0) {
    throw new TypeError(`${api}: grid.resolution 必须是正数`);
  }
  if (!origin || typeof origin !== 'object') throw new TypeError(`${api}: grid.origin 必须是对象`);
  if (!Number.isFinite(origin.x) || !Number.isFinite(origin.y) || !Number.isFinite(finiteOr(origin.yaw, 0))) {
    throw new TypeError(`${api}: grid.origin.x/y/yaw 必须是有限数值`);
  }
  if (!data || typeof data.length !== 'number') throw new TypeError(`${api}: grid.data 必须是数组/类型化数组`);
  if (data.length !== width * height) {
    throw new TypeError(`${api}: grid.data 长度 ${data.length} 与 width*height=${width * height} 不符`);
  }
  return grid;
}

/** 校验 {x,y}。 */
function assertPoint(point, label) {
  if (!point || typeof point !== 'object') throw new TypeError(`${label} 必须是 {x,y} 对象`);
  if (typeof point.x !== 'number' || !Number.isFinite(point.x)) throw new TypeError(`${label}.x 必须是有限数值`);
  if (typeof point.y !== 'number' || !Number.isFinite(point.y)) throw new TypeError(`${label}.y 必须是有限数值`);
  return point;
}

/** 点的对外 id：契约要求 string；缺失时保留 null（由调用方决定如何展示）。 */
function pointIdOf(point) {
  return point && typeof point.id === 'string' ? point.id : null;
}

// ---------------------------------------------------------------------------
// 可通行掩码（含膨胀）缓存
//
// 同一张图在 computeCostMatrix 里要做最多 16×16 次查询，若每次都重新
// passableMask + inflateMask，1600 万格会白白多花几秒。这里按 grid 对象做
// WeakMap 缓存；key 里带尺寸/参数/version，并核对 data 引用。
// 注意：若调用方"原地修改 data 却不换引用也不更新 version"，缓存可能过期；
// 正常流程（normalizeGrid 每次生成新对象 / setOccupancy 后更新 version）安全。
// ---------------------------------------------------------------------------

const maskCache = new WeakMap();

function getPassableMask(grid, { occupiedThreshold, allowUnknown, inflateM, robotRadiusM }) {
  const radiusM = Math.max(0, inflateM) + Math.max(0, robotRadiusM);
  const radiusCells = radiusM / grid.resolution;
  const version = typeof grid.version === 'number' ? grid.version : null;
  const key = `${grid.width}x${grid.height}@${grid.resolution}|t=${occupiedThreshold}|u=${allowUnknown ? 1 : 0}|r=${radiusCells}`;

  const hit = maskCache.get(grid);
  if (hit && hit.key === key && hit.data === grid.data && hit.version === version) return hit.mask;

  const mask = passableMask(grid, { occupiedThreshold, allowUnknown });
  if (radiusM > 0) {
    // inflateMask 的输入语义是"1 = 障碍"，因此先把可通行掩码取反（未知格同样算障碍）。
    const n = mask.length;
    const blocked = new Uint8Array(n);
    for (let i = 0; i < n; i += 1) blocked[i] = mask[i] ? 0 : 1;
    const grown = inflateMask(blocked, grid.width, grid.height, radiusM, grid.resolution);
    for (let i = 0; i < n; i += 1) mask[i] = grown[i] ? 0 : 1;
  }
  maskCache.set(grid, { key, data: grid.data, version, mask });
  return mask;
}

// ---------------------------------------------------------------------------
// 搜索工作区：g 值（Float32，省一半内存） + 父方向（Uint8，省 3/4）
// 按栅格总格数复用，避免 16×16 次查询反复分配 / 触发 GC。
//
// 复位只回滚"本次真正碰过"的格子（touched 列表），而不是每次 fill 整张图：
// 1600 万格的图若每次查询都 memset 80 MB，16×16 次会白烧几秒；回滚是 O(visited)。
// ---------------------------------------------------------------------------

const work = { n: -1, g: null, dir: null, touched: null };

function acquireWork(n) {
  if (work.n !== n) {
    work.n = n;
    work.g = new Float32Array(n).fill(Infinity);
    work.dir = new Uint8Array(n);
    work.touched = new Int32Array(Math.min(n, 1 << 16));
  }
  return work;
}

/** 把本次搜索碰过的格子恢复到"未访问"状态（g=Infinity、dir=0）。 */
function resetTouched(touched, count) {
  const g = work.g;
  const dir = work.dir;
  for (let i = 0; i < count; i += 1) {
    const node = touched[i];
    g[node] = Infinity;
    dir[node] = 0;
  }
}

/** 记录一个首次被写入 g 的格子（必要时扩容）。 */
function markTouched(node, state) {
  if (state.len === state.arr.length) {
    const grown = new Int32Array(state.arr.length * 2);
    grown.set(state.arr);
    state.arr = grown;
    work.touched = grown;
  }
  state.arr[state.len] = node;
  state.len += 1;
}

// ---------------------------------------------------------------------------
// 手写二叉最小堆（open 集）。比较键是 f = g + h，f 相等时优先 h 更小
// （= 更靠近目标），h 也相等再按节点索引升序，保证同一输入总是同一条路径（可复现）。
//
// 为什么必须按 h 打破平局：8 邻域的"正交 + 对角"组合代价存在大量**等值路径**
// （空矩形地图上整块区域 f 都等于最优值）。只按 f 排序会去展开这片平台，实测
// 4000×4000 空图单对查询可膨胀到 970 万格（1.2 s）；优先推 g 更大/h 更小的
// 节点后，A* 会沿最陡下降方向直奔目标，膨胀量降到 O(路径长度)。
// 平局时只调换**同 f** 节点的出堆次序，不改变最优性。
// ---------------------------------------------------------------------------

const heap = {
  node: new Int32Array(2048),
  f: new Float64Array(2048),
  g: new Float64Array(2048),
  size: 0,
};

function heapClear() {
  heap.size = 0;
}

/** @param {number} node @param {number} f @param {number} g */
function heapPush(node, f, g) {
  if (heap.size === heap.node.length) {
    const cap = heap.node.length * 2;
    const nodeArr = new Int32Array(cap);
    nodeArr.set(heap.node);
    heap.node = nodeArr;
    const fArr = new Float64Array(cap);
    fArr.set(heap.f);
    heap.f = fArr;
    const gArr = new Float64Array(cap);
    gArr.set(heap.g);
    heap.g = gArr;
  }
  const nodes = heap.node;
  const fs = heap.f;
  const gs = heap.g;
  let i = heap.size;
  heap.size += 1;
  while (i > 0) {
    const p = (i - 1) >> 1;
    // 父节点已不劣于新节点 -> 新节点就位（heapLess(父,新) 为真即停）。
    if (heapLess(fs[p], gs[p], nodes[p], f, g, node)) break;
    nodes[i] = nodes[p];
    fs[i] = fs[p];
    gs[i] = gs[p];
    i = p;
  }
  nodes[i] = node;
  fs[i] = f;
  gs[i] = g;
}

/** 排序规则：f 小者优先；f 相同则 g 大者优先（更接近目标）；再相同则索引小者优先。 */
function heapLess(af, ag, anode, bf, bg, bnode) {
  if (af !== bf) return af < bf;
  if (ag !== bg) return ag > bg;
  return anode < bnode;
}

function heapPop() {
  const nodes = heap.node;
  const fs = heap.f;
  const gs = heap.g;
  const top = nodes[0];
  const last = (heap.size -= 1);
  if (last > 0) {
    const node = nodes[last];
    const f = fs[last];
    const g = gs[last];
    let i = 0;
    for (;;) {
      let c = 2 * i + 1;
      if (c >= last) break;
      if (c + 1 < last && heapLess(fs[c + 1], gs[c + 1], nodes[c + 1], fs[c], gs[c], nodes[c])) c += 1;
      if (!heapLess(fs[c], gs[c], nodes[c], f, g, node)) break;
      nodes[i] = nodes[c];
      fs[i] = fs[c];
      gs[i] = gs[c];
      i = c;
    }
    nodes[i] = node;
    fs[i] = f;
    gs[i] = g;
  }
  return top;
}

// ---------------------------------------------------------------------------
// A*（8 邻域，代价 = 真实米数：正交 resolution，对角 resolution*√2）
//
// 启发式用 **octile 距离**：h = res * (max + (√2-1) * min)，其中
// max = max(|dx|,|dy|)、min = min(|dx|,|dy|)。它就是"无障碍时 8 邻域的真实最短路
// 长度"，因此 h ≤ 真实代价（admissible）且满足一致性（consistent），
// 每个节点第一次出堆即最优，无需重开。
// 相比纯欧氏启发，octile 更紧（欧氏在混有正交步的路径上会明显低估），
// 在 1600 万格的图上是数量级的差别。
//
// 对角移动不做"禁止切角"限制（纯 8 邻域，与 CONTRACT 描述一致；实物安全由
// robotRadiusM 膨胀 + Nav2 局部重规划负责）。
// ---------------------------------------------------------------------------

const SQRT2_M1 = Math.SQRT2 - 1;

/** 栅格坐标下的 octile 距离（单位：格），调用方再乘 resolution。 */
function octile(dx, dy) {
  const adx = dx < 0 ? -dx : dx;
  const ady = dy < 0 ? -dy : dy;
  const lo = adx < ady ? adx : ady;
  const hi = adx < ady ? ady : adx;
  return hi + SQRT2_M1 * lo;
}

/**
 * @returns {{ok:boolean, indices:number[]|null, lengthM:number}}
 *   indices 为行主序格索引数组（含首尾），lengthM 用双精度按步长累加。
 */
function astarCells(grid, passable, sx, sy, tx, ty) {
  const { width, height, resolution } = grid;
  const startIdx = sy * width + sx;
  const goalIdx = ty * width + tx;
  if (startIdx === goalIdx) return { ok: true, indices: [startIdx], lengthM: 0 };

  const n = width * height;
  const state = acquireWork(n);
  const g = state.g;
  const dir = state.dir;
  const touch = { arr: state.touched, len: 0 };

  const orth = resolution;
  const diag = resolution * Math.SQRT2;
  const ddx = tx - sx;
  const ddy = ty - sy;

  g[startIdx] = 0;
  markTouched(startIdx, touch);
  heapClear();
  heapPush(startIdx, resolution * octile(ddx, ddy), 0);

  let reached = false;
  while (heap.size > 0) {
    const cur = heapPop();
    // 出堆两次以上的是被更优 g 取代的陈旧条目，直接丢弃。
    if (dir[cur] & CLOSED_BIT) continue;
    dir[cur] |= CLOSED_BIT;
    if (cur === goalIdx) {
      reached = true;
      break;
    }

    const curG = g[cur];
    const cx = cur % width;
    const cy = (cur - cx) / width;
    for (let d = 0; d < 8; d += 1) {
      const nx = cx + DX[d];
      const ny = cy + DY[d];
      if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
      const ni = ny * width + nx;
      if (passable[ni] === 0) continue;
      if (dir[ni] & CLOSED_BIT) continue; // consistent 启发式：已确定的格子不必再松弛
      const step = DX[d] !== 0 && DY[d] !== 0 ? diag : orth;
      const ng = curG + step;
      if (ng < g[ni]) {
        if (g[ni] === Infinity) markTouched(ni, touch); // 首次访问才登记，供复位
        g[ni] = ng;
        dir[ni] = d + 1;
        heapPush(ni, ng + resolution * octile(tx - nx, ty - ny), ng);
      }
    }
  }

  let result;
  if (!reached) {
    result = { ok: false, indices: null, lengthM: Infinity };
  } else {
    // 反向沿父方向回溯到起点，再翻转。
    const rev = [];
    let i = goalIdx;
    let broken = false;
    while (i !== startIdx) {
      rev.push(i);
      const d = dir[i] & DIR_MASK;
      if (d === 0) {
        broken = true; // 防御：父指针链断裂（正常不可能发生）
        break;
      }
      i -= DY[d - 1] * width + DX[d - 1];
    }
    if (broken) {
      result = { ok: false, indices: null, lengthM: Infinity };
    } else {
      rev.push(startIdx);
      rev.reverse();
      // 长度用双精度重算（g 是 Float32，只用于搜索比较）。
      let lengthM = 0;
      for (let k = 1; k < rev.length; k += 1) {
        const a = rev[k - 1];
        const b = rev[k];
        const ax = a % width;
        const ay = (a - ax) / width;
        const bx = b % width;
        const by = (b - bx) / width;
        lengthM += bx !== ax && by !== ay ? diag : orth;
      }
      result = { ok: true, indices: rev, lengthM };
    }
  }

  resetTouched(touch.arr, touch.len);
  return result;
}

/** 格索引数组 -> 世界坐标路径 [{x,y,gx,gy}]（取栅格中心，与 grid.mjs 的 gridToWorld 一致）。 */
function buildWorldPath(grid, indices) {
  const { width, resolution, origin } = grid;
  const cos = Math.cos(origin.yaw);
  const sin = Math.sin(origin.yaw);
  const path = new Array(indices.length);
  for (let k = 0; k < indices.length; k += 1) {
    const idx = indices[k];
    const gx = idx % width;
    const gy = (idx - gx) / width;
    const lx = (gx + 0.5) * resolution;
    const ly = (gy + 0.5) * resolution;
    path[k] = {
      x: origin.x + lx * cos - ly * sin,
      y: origin.y + lx * sin + ly * cos,
      gx,
      gy,
    };
  }
  return path;
}

// ---------------------------------------------------------------------------
// planPath：单段栅格最短路
// ---------------------------------------------------------------------------

/**
 * @param {object} grid Grid
 * @param {{from:{x,y}, to:{x,y}, occupiedThreshold?:number, allowUnknown?:boolean,
 *          inflateM?:number, robotRadiusM?:number}} opts
 */
export function planPath(grid, opts) {
  const api = 'planPath';
  const o = optsOf(opts, api);
  const usable = asGrid(grid, api);
  if (!usable) return { ok: false, reason: 'no_grid', path: [], lengthM: Infinity, cells: 0 };

  const from = assertPoint(o.from, `${api}: from`);
  const to = assertPoint(o.to, `${api}: to`);

  const occupiedThreshold = finiteOr(o.occupiedThreshold, 50);
  const allowUnknown = o.allowUnknown === true;
  const inflateM = Math.max(0, finiteOr(o.inflateM, 0));
  const robotRadiusM = Math.max(0, finiteOr(o.robotRadiusM, 0));

  const { width, height } = usable;
  const passable = getPassableMask(usable, { occupiedThreshold, allowUnknown, inflateM, robotRadiusM });

  const start = worldToGrid(usable, from.x, from.y);
  const goal = worldToGrid(usable, to.x, to.y);
  if (!inBounds(usable, start.gx, start.gy) || !inBounds(usable, goal.gx, goal.gy)) {
    return { ok: false, reason: 'out_of_bounds', path: [], lengthM: Infinity, cells: 0 };
  }
  if (passable[start.gy * width + start.gx] === 0) {
    return { ok: false, reason: 'blocked_start', path: [], lengthM: Infinity, cells: 0 };
  }
  if (passable[goal.gy * width + goal.gx] === 0) {
    return { ok: false, reason: 'blocked_goal', path: [], lengthM: Infinity, cells: 0 };
  }

  const found = astarCells(usable, passable, start.gx, start.gy, goal.gx, goal.gy);
  if (!found.ok) return { ok: false, reason: 'unreachable', path: [], lengthM: Infinity, cells: 0 };

  const path = buildWorldPath(usable, found.indices);
  return { ok: true, path, lengthM: found.lengthM, cells: path.length };
}

// ---------------------------------------------------------------------------
// computeCostMatrix：起点 + 各点两两最短路
//
// 索引约定：0 = 起点（ids[0] === null），1..n = points 顺序。
// matrix 对称；每个无序对只跑一次 A*，然后双向写入（省一半搜索时间）。
// paths 里每个**无序对只存一份**，键固定为 `${min}->${max}`（i<j），
// 正反方向共享同一个 path 数组，供地图叠加参考路径使用。不可达对不写键。
// ---------------------------------------------------------------------------

export function computeCostMatrix(grid, opts) {
  const api = 'computeCostMatrix';
  const o = optsOf(opts, api);

  const points = o.points;
  if (!Array.isArray(points)) throw new TypeError(`${api}: points 必须是数组`);
  const startPose = assertPoint(o.startPose, `${api}: startPose`);
  for (let k = 0; k < points.length; k += 1) assertPoint(points[k], `${api}: points[${k}]`);

  const ids = [null, ...points.map(pointIdOf)];
  const count = ids.length;
  const matrix = new Array(count);
  for (let i = 0; i < count; i += 1) {
    matrix[i] = new Array(count).fill(Infinity);
    matrix[i][i] = 0;
  }
  const paths = new Map();
  const unreachable = [];
  // 起点非法时的统一失败出口：所有点都算不可达。
  const failAll = (reason) => {
    for (let k = 1; k < count; k += 1) unreachable.push(ids[k]);
    return { ok: false, reason, ids, matrix, unreachable, paths };
  };

  const usable = asGrid(grid, api);
  if (!usable) return failAll('no_grid');

  const occupiedThreshold = finiteOr(o.occupiedThreshold, 50);
  const allowUnknown = o.allowUnknown === true;
  const robotRadiusM = Math.max(0, finiteOr(o.robotRadiusM, 0));
  const { width, height } = usable;
  const passable = getPassableMask(usable, { occupiedThreshold, allowUnknown, inflateM: 0, robotRadiusM });

  const startCell = worldToGrid(usable, startPose.x, startPose.y);
  if (!inBounds(usable, startCell.gx, startCell.gy)) return failAll('out_of_bounds');
  if (passable[startCell.gy * width + startCell.gx] === 0) return failAll('blocked_start');

  const cells = new Array(count);
  const nodeOk = new Array(count).fill(true);
  cells[0] = startCell;
  for (let k = 1; k < count; k += 1) {
    const cell = worldToGrid(usable, points[k - 1].x, points[k - 1].y);
    cells[k] = cell;
    if (!inBounds(usable, cell.gx, cell.gy) || passable[cell.gy * width + cell.gx] === 0) nodeOk[k] = false;
  }

  for (let i = 0; i < count; i += 1) {
    if (!nodeOk[i]) continue;
    for (let j = i + 1; j < count; j += 1) {
      if (!nodeOk[j]) continue;
      const a = cells[i];
      const b = cells[j];
      const found = astarCells(usable, passable, a.gx, a.gy, b.gx, b.gy);
      if (!found.ok) continue; // 不可达：保持 Infinity，不写 paths
      const meters = found.lengthM;
      matrix[i][j] = meters;
      matrix[j][i] = meters;
      paths.set(`${i}->${j}`, buildWorldPath(usable, found.indices));
    }
  }

  // "与起点不连通"是唯一正确的不可达判据（只用和第 0 行的关系，避免误报）。
  for (let k = 1; k < count; k += 1) {
    if (!nodeOk[k] || !Number.isFinite(matrix[0][k])) unreachable.push(ids[k]);
  }
  return { ok: true, ids, matrix, unreachable, paths };
}

// ---------------------------------------------------------------------------
// solveTSP：Held-Karp 精确解（design 5.9 第 1 条）
//
// n = matrix.length - 1（不含起点）。DP 用 Float64Array((1<<n)*n)，父指针
// 用 Uint8Array（保存 1..15 的前驱编号，0 = 无）。n > 15 按契约拒绝；
// 矩阵含 Infinity 时若无可行闭环则返回 reason:"unreachable"。
// 对称矩阵的闭环最优顺序与其逆序必然同价，两者都会被算作最优。
// ---------------------------------------------------------------------------

export function solveTSP(matrix) {
  const api = 'solveTSP';
  if (!Array.isArray(matrix)) throw new TypeError(`${api}: matrix 必须是二维数组`);
  const size = matrix.length;
  if (size === 0) return { ok: false, reason: 'no_matrix', order: [], totalCost: Infinity };
  for (let i = 0; i < size; i += 1) {
    const row = matrix[i];
    if (!Array.isArray(row)) throw new TypeError(`${api}: matrix[${i}] 必须是数组`);
    if (row.length !== size) throw new TypeError(`${api}: matrix 必须是方阵（第 ${i} 行长度 ${row.length} != ${size}）`);
    for (let j = 0; j < size; j += 1) {
      const v = row[j];
      if (typeof v !== 'number' || Number.isNaN(v) || v === -Infinity) {
        throw new TypeError(`${api}: matrix[${i}][${j}] 必须是有限数值或 +Infinity`);
      }
    }
  }

  const n = size - 1;
  if (n > TSP_MAX_N) return { ok: false, reason: 'too_many_points', order: [], totalCost: Infinity };
  if (n === 0) return { ok: true, order: [0], totalCost: 0 };

  const states = 1 << n;
  const dp = new Float64Array(states * n).fill(Infinity);
  const par = new Uint8Array(states * n); // 0 表示"无前驱"（起点 0 不在位掩码里）

  // 初始：从起点 0 直达每个节点 k（节点 k 对应位 (k-1)）。
  for (let k = 1; k <= n; k += 1) {
    const fromStart = matrix[0][k];
    if (Number.isFinite(fromStart)) dp[(1 << (k - 1)) * n + (k - 1)] = fromStart;
  }

  for (let mask = 1; mask < states; mask += 1) {
    const rowBaseP = mask * n;
    for (let k = 1; k <= n; k += 1) {
      const stateIdx = rowBaseP + (k - 1);
      const base = dp[stateIdx];
      if (!Number.isFinite(base)) continue;
      const kBit = 1 << (k - 1);
      if ((mask & kBit) === 0) continue;
      const edgeRow = matrix[k];
      for (let j = 1; j <= n; j += 1) {
        const jBit = 1 << (j - 1);
        if (mask & jBit) continue;
        const edge = edgeRow[j];
        if (!Number.isFinite(edge)) continue;
        const nextIdx = (mask | jBit) * n + (j - 1);
        const value = base + edge;
        if (value < dp[nextIdx]) {
          dp[nextIdx] = value;
          par[nextIdx] = k;
        }
      }
    }
  }

  // 收尾：回到起点 0 的边也必须存在。
  const full = states - 1;
  let best = Infinity;
  let bestLast = 0;
  for (let k = 1; k <= n; k += 1) {
    const pathCost = dp[full * n + (k - 1)];
    if (!Number.isFinite(pathCost)) continue;
    const back = matrix[k][0];
    if (!Number.isFinite(back)) continue;
    const total = pathCost + back;
    if (total < best) {
      best = total;
      bestLast = k;
    }
  }
  if (bestLast === 0) return { ok: false, reason: 'unreachable', order: [], totalCost: Infinity };

  // 回溯：par 里存的是"前一个节点编号"，回到位掩码只剩一位时 par 为 0（起点）。
  const reversed = [];
  let mask = full;
  let last = bestLast;
  while (last !== 0) {
    reversed.push(last);
    const prev = par[mask * n + (last - 1)];
    mask ^= 1 << (last - 1);
    last = prev;
  }
  reversed.reverse();
  return { ok: true, order: [0, ...reversed], totalCost: best };
}

// ---------------------------------------------------------------------------
// planPatrolRoute：一体化（design 5.9）
//
// 顺序：入参校验 -> 代价矩阵（可达性）-> 通行余量（design 5.8 硬条件）->
//       Held-Karp -> 生成 route / orderedPoints / legs（含回程）。
// route 不含起点、不在末尾重复起点；legs 首段 from = "__start__"，
// 末段 to = "__start__"，共 n+1 段。
// ---------------------------------------------------------------------------

const ROUTE_DEFAULTS = Object.freeze({
  robotRadiusM: 0.05, // 与 CONTRACT / config.mjs 的 DEFAULTS.thresholds 保持一致
  clearanceM: 0.15,
  maxPoints: 15,
  occupiedThreshold: 50,
});

function emptyRouteResult() {
  return {
    route: [],
    orderedPoints: [],
    legs: [],
    totalMeters: Infinity,
    unreachable: [],
    blockedClearance: [],
    matrix: null,
    tsp: { order: [], totalCost: Infinity },
  };
}

export function planPatrolRoute(grid, opts) {
  const api = 'planPatrolRoute';
  const o = optsOf(opts, api);
  const thresholds = o.thresholds && typeof o.thresholds === 'object' ? o.thresholds : {};

  const robotRadiusM = Math.max(0, finiteOr(thresholds.robotRadiusM, ROUTE_DEFAULTS.robotRadiusM));
  const clearanceM = Math.max(0, finiteOr(thresholds.clearanceM, ROUTE_DEFAULTS.clearanceM));
  const occupiedThreshold = finiteOr(thresholds.occupiedThreshold, ROUTE_DEFAULTS.occupiedThreshold);
  const maxPoints = Math.max(1, Math.floor(finiteOr(thresholds.maxPoints, ROUTE_DEFAULTS.maxPoints)));

  // 1) 地图
  const usable = asGrid(grid, api);
  if (!usable) return { ok: false, reason: 'no_grid', ...emptyRouteResult() };

  // 2) 点位
  const points = o.points;
  if (points === undefined || points === null) return { ok: false, reason: 'no_points', ...emptyRouteResult() };
  if (!Array.isArray(points)) throw new TypeError(`${api}: points 必须是数组`);
  if (points.length === 0) return { ok: false, reason: 'no_points', ...emptyRouteResult() };
  for (let k = 0; k < points.length; k += 1) assertPoint(points[k], `${api}: points[${k}]`);

  // 3) 点数上限（held-Karp 上限与配置上限取更严者，避免白算一遍矩阵）
  if (points.length > Math.min(maxPoints, TSP_MAX_N)) {
    return { ok: false, reason: 'too_many_points', ...emptyRouteResult() };
  }

  // 4) 代价矩阵（design 5.9.1）；起点非法时直接透传失败原因
  const cost = computeCostMatrix(usable, {
    startPose: o.startPose,
    points,
    occupiedThreshold,
    allowUnknown: o.allowUnknown === true,
    robotRadiusM,
  });
  if (!cost.ok) {
    return {
      ok: false,
      reason: cost.reason ?? 'unreachable',
      ...emptyRouteResult(),
      unreachable: cost.unreachable,
      matrix: cost.matrix,
    };
  }
  // 5) 不可达点先剔除（design 5.9.3：有不可达点则自动巡检按钮禁用）
  if (cost.unreachable.length > 0) {
    return {
      ok: false,
      reason: 'unreachable_points',
      ...emptyRouteResult(),
      unreachable: cost.unreachable,
      matrix: cost.matrix,
    };
  }

  // 6) 通行余量（design 5.8「标点通行余量」为硬条件）
  const field = resolveClearanceField(usable, o.clearanceField, { occupiedThreshold, clearanceM });
  const blockedClearance = [];
  for (let k = 0; k < points.length; k += 1) {
    const value = clearanceAt(usable, points[k].x, points[k].y, { field });
    // 用 !(value >= clearanceM) 同时覆盖越界（-1）与 NaN，保守判定为余量不足。
    if (!(value >= clearanceM)) blockedClearance.push(cost.ids[k + 1]);
  }
  if (blockedClearance.length > 0) {
    return {
      ok: false,
      reason: 'clearance',
      ...emptyRouteResult(),
      blockedClearance,
      matrix: cost.matrix,
    };
  }

  // 7) 精确 TSP
  const tsp = solveTSP(cost.matrix);
  if (!tsp.ok) {
    return { ok: false, reason: tsp.reason ?? 'unreachable', ...emptyRouteResult(), matrix: cost.matrix, tsp };
  }

  // 8) 结果整形：route 不含起点；legs 首尾都以 "__start__" 标记起点段
  const order = tsp.order;
  const route = [];
  const orderedPoints = [];
  for (let k = 1; k < order.length; k += 1) {
    const nodeIdx = order[k];
    route.push(cost.ids[nodeIdx]);
    orderedPoints.push(points[nodeIdx - 1]);
  }
  const legs = [];
  let prev = START_KEY;
  for (let k = 1; k < order.length; k += 1) {
    const fromNode = order[k - 1];
    const toNode = order[k];
    const meters = cost.matrix[fromNode][toNode];
    legs.push({ from: prev, to: cost.ids[toNode], meters });
    prev = cost.ids[toNode];
  }
  legs.push({ from: prev, to: START_KEY, meters: cost.matrix[order[order.length - 1]][0] });

  return {
    ok: true,
    route,
    orderedPoints,
    legs,
    totalMeters: tsp.totalCost,
    unreachable: [],
    blockedClearance: [],
    matrix: cost.matrix,
    tsp: { order: tsp.order, totalCost: tsp.totalCost },
  };
}

/**
 * 取得余量场：优先复用调用方传入的 clearanceField（quality.mjs 已算过时可直接给），
 * 否则内部按 occupiedThreshold 算一份（上限截到 clearanceM，足够做阈值比较）。
 * 传进来的场尺寸不对时报 TypeError，避免静默错位。
 */
function resolveClearanceField(grid, provided, { occupiedThreshold, clearanceM }) {
  const expected = grid.width * grid.height;
  if (provided !== undefined && provided !== null) {
    if (typeof provided !== 'object' || typeof provided.length !== 'number') {
      throw new TypeError('planPatrolRoute: clearanceField 必须是数组/类型化数组');
    }
    if (provided.length < expected) {
      throw new TypeError(`planPatrolRoute: clearanceField 长度 ${provided.length} < ${expected}`);
    }
    return provided;
  }
  const maxRadiusM = clearanceM > 0 ? clearanceM : grid.resolution;
  return clearanceFieldF(grid, { occupiedThreshold, maxRadiusM });
}

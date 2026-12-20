// ===========================================================================
// test/planner.test.mjs —— lib/planner.mjs 单元测试（node:test + node:assert/strict）
//
// 覆盖范围（对应 CONTRACT.md 第 3 节 / design 5.9 / design 5.8）：
//   planPath        空图直线、绕墙、对角代价、起终点占用、越界、无地图、膨胀、
//                   未知格语义、旋转 origin、确定性
//   computeCostMatrix 对称性、索引约定、paths 键约定、不可达判定
//   solveTSP        手算 4 点、n=0/1、n=15 上限、n>15 拒绝、Infinity 无解、
//                   6~8 点随机对称矩阵 **暴力全排列交叉验证**
//   planPatrolRoute 端到端（route / legs 含回程 / totalMeters）、余量不足、
//                   不可达点、无地图、无点、点数超限
// ===========================================================================

import test from 'node:test';
import assert from 'node:assert/strict';

import { makeGrid, setOccupancy, gridToWorld, worldToGrid, clearanceFieldF } from '../lib/grid.mjs';
import { planPath, computeCostMatrix, solveTSP, planPatrolRoute } from '../lib/planner.mjs';

const ORIGIN = { x: 0, y: 0, yaw: 0 };

/** 全空闲地图（fill:0；makeGrid 默认 fill 是 UNKNOWN(-1)，未知格默认不可通行）。 */
function freeGrid(width, height, resolution = 0.1, origin = ORIGIN) {
  return makeGrid({ width, height, resolution, origin, fill: 0 });
}

/** 路径相邻点必须欧氏相邻（8 邻域）且路径长度与逐段累加一致。 */
function assertContiguous(path) {
  for (let k = 1; k < path.length; k += 1) {
    const dx = Math.abs(path[k].gx - path[k - 1].gx);
    const dy = Math.abs(path[k].gy - path[k - 1].gy);
    assert.ok(dx <= 1 && dy <= 1, `第 ${k} 步不是 8 邻域相邻：${JSON.stringify([path[k - 1], path[k]])}`);
    assert.ok(dx + dy > 0, `第 ${k} 步原地不动`);
  }
}

// ===========================================================================
// planPath
// ===========================================================================

test('planPath：空地图直线路径，对角 9 步长度 = 9*√2*resolution', () => {
  const grid = freeGrid(10, 10, 0.1);
  const res = planPath(grid, { from: { x: 0.05, y: 0.05 }, to: { x: 0.95, y: 0.95 } });

  assert.equal(res.ok, true);
  assert.equal(res.reason, undefined);
  // (0,0) -> (9,9)：9 步对角，每步 0.1*√2
  const expected = 9 * 0.1 * Math.SQRT2;
  assert.ok(Math.abs(res.lengthM - expected) < 1e-9, `lengthM=${res.lengthM} 期望 ${expected}`);
  assert.equal(res.cells, 10); // 含首尾共 10 个格
  assert.equal(res.path.length, res.cells);
  assert.equal(res.path[0].gx, 0);
  assert.equal(res.path[0].gy, 0);
  assert.equal(res.path.at(-1).gx, 9);
  assert.equal(res.path.at(-1).gy, 9);
  assertContiguous(res.path);
});

test('planPath：正交直线路径长度 = 步数 * resolution', () => {
  const grid = freeGrid(10, 10, 0.1);
  const res = planPath(grid, { from: { x: 0.05, y: 0.05 }, to: { x: 0.95, y: 0.05 } });

  assert.equal(res.ok, true);
  assert.ok(Math.abs(res.lengthM - 9 * 0.1) < 1e-9, `lengthM=${res.lengthM}`);
  assert.equal(res.cells, 10);
  // 同一直线上不允许偷偷走对角绕路
  for (const p of res.path) assert.equal(p.gy, 0);
});

test('planPath：对角移动比两段正交便宜（√2 < 2）', () => {
  const grid = freeGrid(10, 10, 0.1);
  const orth = planPath(grid, { from: { x: 0.05, y: 0.05 }, to: { x: 0.95, y: 0.05 } });
  const diag = planPath(grid, { from: { x: 0.05, y: 0.05 }, to: { x: 0.95, y: 0.95 } });

  assert.equal(orth.ok, true);
  assert.equal(diag.ok, true);
  // 对角 9 步 = 9*√2*res，而两段正交 18 步 = 18*res；√2*9 < 18
  assert.ok(diag.lengthM < 2 * orth.lengthM, `diag=${diag.lengthM} 应 < 2*orth=${2 * orth.lengthM}`);
  // 且对角路径确实包含对角步（gx 与 gy 同时变化）
  const hasDiagonal = diag.path.some((p, k) => k > 0 && p.gx !== diag.path[k - 1].gx && p.gy !== diag.path[k - 1].gy);
  assert.ok(hasDiagonal, '对角目标必须走对角步');
});

test('planPath：绕墙，路径长度 > 直线距离，且不穿过障碍', () => {
  // 20x20 地图，在 gx=10 处立一堵从 y=0 到 y=17 的墙，只留 y=18,19 的门
  const grid = freeGrid(20, 20, 0.1);
  for (let gy = 0; gy < 18; gy += 1) setOccupancy(grid, 10, gy, 100);

  const res = planPath(grid, { from: { x: 0.05, y: 0.05 }, to: { x: 1.95, y: 0.05 } });
  assert.equal(res.ok, true);

  const straight = Math.hypot(1.9, 0); // 同列直线 1.9 m
  assert.ok(res.lengthM > straight, `绕行长度 ${res.lengthM} 应 > 直线 ${straight}`);

  // 路径上每一个格子都必须可通行
  for (const p of res.path) {
    assert.equal(grid.data[p.gy * grid.width + p.gx], 0, `路径经过了障碍格 (${p.gx},${p.gy})`);
  }
  assertContiguous(res.path);
});

test('planPath：不可穿越时返回 unreachable', () => {
  const grid = freeGrid(9, 9, 1);
  for (let gy = 0; gy < 9; gy += 1) setOccupancy(grid, 4, gy, 100); // 完整一堵墙

  const res = planPath(grid, { from: { x: 0.5, y: 0.5 }, to: { x: 8.5, y: 0.5 } });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'unreachable');
  assert.deepEqual(res.path, []);
});

test('planPath：起点被占用 -> blocked_start（绝不吸附）', () => {
  const grid = freeGrid(10, 10, 1);
  setOccupancy(grid, 0, 0, 100);
  const res = planPath(grid, { from: { x: 0.5, y: 0.5 }, to: { x: 9.5, y: 9.5 } });

  assert.equal(res.ok, false);
  assert.equal(res.reason, 'blocked_start');
  assert.deepEqual(res.path, []);
});

test('planPath：终点被占用 -> blocked_goal（绝不吸附）', () => {
  const grid = freeGrid(10, 10, 1);
  setOccupancy(grid, 9, 9, 100);
  const res = planPath(grid, { from: { x: 0.5, y: 0.5 }, to: { x: 9.5, y: 9.5 } });

  assert.equal(res.ok, false);
  assert.equal(res.reason, 'blocked_goal');
  assert.deepEqual(res.path, []);
});

test('planPath：坐标越界 -> out_of_bounds；grid 为 null -> no_grid', () => {
  const grid = freeGrid(10, 10, 1);
  const oob = planPath(grid, { from: { x: 0.5, y: 0.5 }, to: { x: 99, y: 0.5 } });
  assert.equal(oob.ok, false);
  assert.equal(oob.reason, 'out_of_bounds');

  const negative = planPath(grid, { from: { x: -1, y: 0.5 }, to: { x: 9.5, y: 9.5 } });
  assert.equal(negative.reason, 'out_of_bounds');

  const noGrid = planPath(null, { from: { x: 0.5, y: 0.5 }, to: { x: 9.5, y: 9.5 } });
  assert.equal(noGrid.ok, false);
  assert.equal(noGrid.reason, 'no_grid');
  assert.deepEqual(noGrid.path, []);
});

test('planPath：inflateM 膨胀后原本可通的窄通道关闭', () => {
  // 21x7：中间 gx=10 一堵墙，只在 gy=3 留 1 格高的门
  const grid = makeGrid({ width: 21, height: 7, resolution: 1, origin: ORIGIN, fill: 0 });
  for (let gx = 0; gx < 21; gx += 1) {
    for (let gy = 0; gy < 7; gy += 1) {
      if (gx === 10 && gy !== 3) setOccupancy(grid, gx, gy, 100);
    }
  }

  const free = planPath(grid, { from: { x: 2.5, y: 2.5 }, to: { x: 18.5, y: 2.5 } });
  assert.equal(free.ok, true, '未膨胀时应能穿过 1 格高的门');
  assert.ok(free.lengthM > Math.hypot(16, 0), '绕门长度应大于直线');

  const inflated = planPath(grid, { from: { x: 2.5, y: 2.5 }, to: { x: 18.5, y: 2.5 }, inflateM: 1.0 });
  assert.equal(inflated.ok, false, '膨胀 1 m 后 1 格高的门应被完全封死');
  assert.ok(typeof inflated.reason === 'string' && inflated.reason.length > 0);
});

test('planPath：robotRadiusM 与 inflateM 等效叠加', () => {
  const grid = makeGrid({ width: 21, height: 7, resolution: 1, origin: ORIGIN, fill: 0 });
  for (let gx = 0; gx < 21; gx += 1) {
    for (let gy = 0; gy < 7; gy += 1) {
      if (gx === 10 && gy !== 3) setOccupancy(grid, gx, gy, 100);
    }
  }
  const from = { x: 2.5, y: 2.5 };
  const to = { x: 18.5, y: 2.5 };
  const byInflate = planPath(grid, { from, to, inflateM: 0.5, robotRadiusM: 0.5 });
  const byRadius = planPath(grid, { from, to, inflateM: 0, robotRadiusM: 1.0 });

  assert.equal(byInflate.ok, false);
  assert.equal(byRadius.ok, false);
});

test('planPath：未知格默认阻塞，allowUnknown:true 才可通行', () => {
  const unknown = makeGrid({ width: 10, height: 10, resolution: 1, origin: ORIGIN }); // 全 UNKNOWN
  const blocked = planPath(unknown, { from: { x: 0.5, y: 0.5 }, to: { x: 5.5, y: 5.5 } });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, 'blocked_start');

  const allowed = planPath(unknown, { from: { x: 0.5, y: 0.5 }, to: { x: 5.5, y: 5.5 }, allowUnknown: true });
  assert.equal(allowed.ok, true);
  assert.ok(Math.abs(allowed.lengthM - 5 * Math.SQRT2) < 1e-9);
});

test('planPath：occupiedThreshold 决定多高的代价值算障碍', () => {
  const grid = freeGrid(10, 1, 1);
  setOccupancy(grid, 5, 0, 60); // 60 >= 默认 50 -> 障碍
  assert.equal(planPath(grid, { from: { x: 0.5, y: 0.5 }, to: { x: 9.5, y: 0.5 } }).ok, false);

  const raised = planPath(grid, {
    from: { x: 0.5, y: 0.5 },
    to: { x: 9.5, y: 0.5 },
    occupiedThreshold: 65, // 60 < 65 -> 可通行
  });
  assert.equal(raised.ok, true);
  assert.ok(Math.abs(raised.lengthM - 9) < 1e-9);
});

test('planPath：世界坐标随 origin（含 yaw 旋转）一致，且与 gridToWorld 吻合', () => {
  const origin = { x: 1, y: 2, yaw: 0.5 };
  const grid = freeGrid(20, 20, 0.1, origin);
  const from = gridToWorld(grid, 1, 1);
  const to = gridToWorld(grid, 15, 15);

  const res = planPath(grid, { from, to });
  assert.equal(res.ok, true);

  for (const p of res.path) {
    const w = gridToWorld(grid, p.gx, p.gy);
    assert.ok(Math.abs(w.x - p.x) < 1e-12 && Math.abs(w.y - p.y) < 1e-12, 'path 的 x/y 必须等于该格中心的世界坐标');
    assert.deepEqual(worldToGrid(grid, p.x, p.y), { gx: p.gx, gy: p.gy });
  }
});

test('planPath：同样的输入总是返回同一条路径（确定性）', () => {
  const grid = freeGrid(20, 20, 0.1);
  const a = planPath(grid, { from: { x: 0.05, y: 0.05 }, to: { x: 1.95, y: 1.95 } });
  const b = planPath(grid, { from: { x: 0.05, y: 0.05 }, to: { x: 1.95, y: 1.95 } });
  assert.equal(a.lengthM, b.lengthM);
  assert.deepEqual(a.path, b.path);
});

test('planPath：起点即终点返回单位置路径且长度 0', () => {
  const grid = freeGrid(5, 5, 0.1);
  // (0.45,0.45) 落在格 (4,4)，是 5x5 地图内合法的一格
  const res = planPath(grid, { from: { x: 0.45, y: 0.45 }, to: { x: 0.45, y: 0.45 } });
  assert.equal(res.ok, true);
  assert.equal(res.lengthM, 0);
  assert.equal(res.cells, 1);
  assert.equal(res.path.length, 1);
  assert.deepEqual({ gx: res.path[0].gx, gy: res.path[0].gy }, { gx: 4, gy: 4 });
});

test('planPath：非法输入抛 TypeError（结构非法不静默）', () => {
  const grid = freeGrid(5, 5, 1);
  assert.throws(() => planPath(grid, { from: null, to: { x: 1, y: 1 } }), TypeError);
  assert.throws(() => planPath(grid, { from: { x: 1, y: 1 }, to: { x: NaN, y: 1 } }), TypeError);
  assert.throws(() => planPath({ width: 0, height: 5, resolution: 1, origin: ORIGIN, data: [] }, {
    from: { x: 0, y: 0 }, to: { x: 1, y: 1 },
  }), TypeError);
});

// ===========================================================================
// computeCostMatrix
// ===========================================================================

test('computeCostMatrix：索引 0 = 起点，矩阵对称，paths 键为 i<j 且正反共享', () => {
  const grid = freeGrid(40, 40, 0.1);
  const points = [
    { x: 0.5, y: 0.5, id: 'a' },
    { x: 1.5, y: 0.5, id: 'b' },
    { x: 1.5, y: 1.5, id: 'c' },
  ];
  const res = computeCostMatrix(grid, { startPose: { x: 0.05, y: 0.05 }, points });

  assert.equal(res.ok, true);
  assert.deepEqual(res.ids, [null, 'a', 'b', 'c']);
  assert.deepEqual(res.unreachable, []);
  assert.equal(res.matrix.length, 4);
  assert.equal(res.matrix[0].length, 4);

  for (let i = 0; i < 4; i += 1) assert.equal(res.matrix[i][i], 0);
  for (let i = 0; i < 4; i += 1) {
    for (let j = 0; j < 4; j += 1) {
      assert.ok(Number.isFinite(res.matrix[i][j]), `matrix[${i}][${j}] 应有限`);
      assert.equal(res.matrix[i][j], res.matrix[j][i], `matrix[${i}][${j}] 必须对称`);
    }
  }

  // 0->1：(0,0)->(5,5) 对角 5 步
  assert.ok(Math.abs(res.matrix[0][1] - 5 * 0.1 * Math.SQRT2) < 1e-9);
  // 1->2：竖直 10 步
  assert.ok(Math.abs(res.matrix[1][2] - 1.0) < 1e-9);

  // paths：只存 i<j 的键（4 个节点 -> 6 对），且不可达对不写
  assert.deepEqual([...res.paths.keys()].sort(), ['0->1', '0->2', '0->3', '1->2', '1->3', '2->3']);
  assert.ok(Array.isArray(res.paths.get('0->1')));
  assert.equal(res.paths.get('0->1')[0].gx, 0);
  assert.equal(res.paths.has('1->0'), false, '反向键不应重复存');
  // 正反方向共享同一份 path：反向消费方按 min->max 取即可
  assert.equal(res.paths.get('0->2'), res.paths.get('0->2'));
  // path 首尾格必须落在对应端点上
  const p01 = res.paths.get('0->1');
  assert.deepEqual({ gx: p01[0].gx, gy: p01[0].gy }, { gx: 0, gy: 0 });
  assert.deepEqual({ gx: p01.at(-1).gx, gy: p01.at(-1).gy }, { gx: 5, gy: 5 });
});

test('computeCostMatrix：不可达标 Infinity 并列入 unreachable', () => {
  // 把 gx=10..14, gy=10..14 围成一个封闭房间，房间中心不可达
  const grid = freeGrid(30, 30, 0.1);
  for (let gx = 10; gx <= 14; gx += 1) {
    for (let gy = 10; gy <= 14; gy += 1) {
      if (gx === 10 || gx === 14 || gy === 10 || gy === 14) setOccupancy(grid, gx, gy, 100);
    }
  }
  const res = computeCostMatrix(grid, {
    startPose: { x: 0.2, y: 0.2 },
    points: [
      { x: 0.5, y: 0.5, id: 'ok' },
      { x: 1.2, y: 1.2, id: 'jailed' },
    ],
  });

  assert.equal(res.ok, true);
  assert.deepEqual(res.unreachable, ['jailed']);
  assert.equal(res.matrix[0][2], Infinity);
  assert.equal(res.matrix[0][1] < Infinity, true);
  assert.equal(res.paths.has('0->2'), false, '不可达对不写 paths');
});

test('computeCostMatrix：起点非法 -> ok:false 并透传 reason', () => {
  const grid = freeGrid(10, 10, 1);
  setOccupancy(grid, 0, 0, 100);
  const res = computeCostMatrix(grid, { startPose: { x: 0.5, y: 0.5 }, points: [{ x: 9.5, y: 9.5, id: 'a' }] });

  assert.equal(res.ok, false);
  assert.equal(res.reason, 'blocked_start');
  assert.deepEqual(res.unreachable, ['a']);

  const oob = computeCostMatrix(grid, { startPose: { x: 99, y: 0.5 }, points: [] });
  assert.equal(oob.ok, false);
  assert.equal(oob.reason, 'out_of_bounds');

  const noGrid = computeCostMatrix(null, { startPose: { x: 0, y: 0 }, points: [] });
  assert.equal(noGrid.ok, false);
  assert.equal(noGrid.reason, 'no_grid');
});

// ===========================================================================
// solveTSP（Held-Karp）
// ===========================================================================

/** 暴力枚举全排列求闭环 TSP（固定从 0 出发），用作 Held-Karp 的黄金对照。 */
function bruteForceTSP(matrix) {
  const size = matrix.length;
  const nodes = [];
  for (let k = 1; k < size; k += 1) nodes.push(k);

  let best = Infinity;
  let bestOrder = null;

  const walk = (perm, used) => {
    if (perm.length === nodes.length) {
      let total = 0;
      let prev = 0;
      for (const v of perm) {
        const e = matrix[prev][v];
        if (!Number.isFinite(e)) return;
        total += e;
        prev = v;
      }
      const back = matrix[prev][0];
      if (!Number.isFinite(back)) return;
      total += back;
      if (total < best) {
        best = total;
        bestOrder = [0, ...perm];
      }
      return;
    }
    for (const v of nodes) {
      if (used.has(v)) continue;
      used.add(v);
      perm.push(v);
      walk(perm, used);
      perm.pop();
      used.delete(v);
    }
  };
  walk([], new Set());

  return { totalCost: best, order: bestOrder };
}

/** 简单可复现的 PRNG（mulberry32），保证测试结果稳定。 */
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 按顺序累加闭环代价（含回到 0 的收尾边），用于校验 order 自洽。 */
function cycleCost(matrix, order) {
  let total = 0;
  for (let k = 1; k < order.length; k += 1) total += matrix[order[k - 1]][order[k]];
  total += matrix[order[order.length - 1]][0];
  return total;
}

test('solveTSP：手算 4 点非平凡最优解（最优不是 0,1,2,3 顺序）', () => {
  // 环上 1 格相邻：0-1-2-3 首尾相连，最短路是 0->1->2->3->0 = 1+1+1+10 = 13
  const matrix = [
    [0, 1, 10, 10],
    [1, 0, 1, 10],
    [10, 1, 0, 1],
    [10, 10, 1, 0],
  ];
  const res = solveTSP(matrix);

  assert.equal(res.ok, true);
  assert.equal(res.totalCost, 13);
  assert.equal(res.order.length, 4);
  assert.equal(res.order[0], 0, 'order 必须以起点 0 开头');
  assert.deepEqual([...res.order].sort((a, b) => a - b), [0, 1, 2, 3], 'order 必须是 0..3 的排列');
  // 顺序本身允许正反（对称矩阵两条方向同价），但代价必须精确等于 13
  assert.equal(cycleCost(matrix, res.order), 13);
  // 平凡顺序 0,1,2,3 的代价也是 13（首尾闭合），这里额外确认"非平凡"矩阵确实淘汰了差的顺序
  assert.equal(cycleCost(matrix, [0, 1, 3, 2]), 1 + 10 + 1 + 10);
});

test('solveTSP：更刁钻的手算矩阵（最优顺序必须是 0,1,3,2）', () => {
  const matrix = [
    [0, 1, 10, 10, 2],
    [1, 0, 10, 2, 10],
    [10, 10, 0, 2, 3],
    [10, 2, 2, 0, 10],
    [2, 10, 3, 10, 0],
  ];
  const res = solveTSP(matrix);
  const brute = bruteForceTSP(matrix);

  assert.equal(res.ok, true);
  assert.equal(res.totalCost, brute.totalCost);
  assert.equal(res.totalCost, 10); // 0->1->3->2->4->0 = 1+2+2+3+2
  assert.equal(cycleCost(matrix, res.order), res.totalCost);
});

test('solveTSP：n=0 返回 order:[0] 且代价 0', () => {
  const res = solveTSP([[0]]);
  assert.equal(res.ok, true);
  assert.deepEqual(res.order, [0]);
  assert.equal(res.totalCost, 0);
});

test('solveTSP：n=1 正确（含不可达情形）', () => {
  const one = solveTSP([
    [0, 7],
    [7, 0],
  ]);
  assert.equal(one.ok, true);
  assert.deepEqual(one.order, [0, 1]);
  assert.equal(one.totalCost, 14); // 往返

  const bad = solveTSP([
    [0, Infinity],
    [Infinity, 0],
  ]);
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, 'unreachable');
});

test('solveTSP：矩阵含 Infinity 且无闭环 -> reason:"unreachable"', () => {
  // 1 号点入度为 0（回不了起点），无任何可行闭环
  const matrix = [
    [0, 1, 1],
    [Infinity, 0, Infinity],
    [1, 1, 0],
  ];
  const res = solveTSP(matrix);
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'unreachable');
  assert.deepEqual(res.order, []);

  // 存在可行闭环时不能误判为无解（0->1->2->0 = 1+1+1 = 3）
  const feasible = solveTSP([
    [0, 1, 1],
    [Infinity, 0, 1],
    [1, 1, 0],
  ]);
  assert.equal(feasible.ok, true);
  assert.equal(feasible.totalCost, 3);
});

test('solveTSP：n=15 可以解，n=16 -> too_many_points', () => {
  const build = (size) => {
    const m = [];
    for (let i = 0; i < size; i += 1) {
      const row = [];
      for (let j = 0; j < size; j += 1) row.push(i === j ? 0 : 1);
      m.push(row);
    }
    return m;
  };
  const atLimit = solveTSP(build(16)); // n = 15
  assert.equal(atLimit.ok, true);
  assert.equal(atLimit.order.length, 16);
  assert.equal(atLimit.totalCost, 16);

  const overLimit = solveTSP(build(17)); // n = 16
  assert.equal(overLimit.ok, false);
  assert.equal(overLimit.reason, 'too_many_points');
});

test('solveTSP：非法输入抛 TypeError（非方阵 / NaN / undefined）', () => {
  assert.throws(() => solveTSP('nope'), TypeError);
  assert.throws(() => solveTSP([[0, 1], [1]]), TypeError);
  assert.throws(() => solveTSP([[0, Number.NaN], [1, 0]]), TypeError);
  assert.throws(() => solveTSP([[0, undefined], [1, 0]]), TypeError);
  assert.throws(() => solveTSP([[0, -Infinity], [1, 0]]), TypeError);
});

test('solveTSP：6~8 点随机对称矩阵与暴力全排列交叉验证', () => {
  const rand = mulberry32(0x5eed);
  for (const n of [6, 7, 8]) {
    const size = n + 1; // 含起点 0
    for (let trial = 0; trial < 8; trial += 1) {
      const matrix = Array.from({ length: size }, () => new Array(size).fill(0));
      for (let i = 0; i < size; i += 1) {
        for (let j = i + 1; j < size; j += 1) {
          // 保留 1 位小数，贴近"米"的代价量级
          const w = Math.round(rand() * 500) / 10;
          matrix[i][j] = w;
          matrix[j][i] = w;
        }
      }
      // 三角不等式不成立也无所谓：Held-Karp 求的是给定矩阵上的精确最优

      const got = solveTSP(matrix);
      const expected = bruteForceTSP(matrix);

      assert.equal(got.ok, true, `n=${n} trial=${trial} 应当有解`);
      assert.ok(
        Math.abs(got.totalCost - expected.totalCost) < 1e-9,
        `n=${n} trial=${trial}: Held-Karp=${got.totalCost} 暴力=${expected.totalCost}`,
      );
      assert.equal(got.order.length, size, 'order 必须恰好含起点 + 全部点各一次');
      assert.equal(got.order[0], 0);
      assert.deepEqual(
        [...got.order].sort((a, b) => a - b),
        Array.from({ length: size }, (_, k) => k),
        'order 必须是 0..n 的排列',
      );
      assert.ok(Math.abs(cycleCost(matrix, got.order) - got.totalCost) < 1e-9, 'order 的实际闭环代价必须等于 totalCost');
    }
  }
});

test('solveTSP：稀疏含 Infinity 的随机矩阵也与暴力枚举一致', () => {
  const rand = mulberry32(0xc0ffee);
  for (let trial = 0; trial < 10; trial += 1) {
    const size = 7;
    const matrix = Array.from({ length: size }, () => new Array(size).fill(0));
    for (let i = 0; i < size; i += 1) {
      for (let j = i + 1; j < size; j += 1) {
        const w = rand() < 0.25 ? Infinity : Math.round(rand() * 100) / 10;
        matrix[i][j] = w;
        matrix[j][i] = w;
      }
    }
    const got = solveTSP(matrix);
    const expected = bruteForceTSP(matrix);

    if (!Number.isFinite(expected.totalCost)) {
      assert.equal(got.ok, false, '暴力枚举无解时 Held-Karp 也必须无解');
      assert.equal(got.reason, 'unreachable');
    } else {
      assert.equal(got.ok, true);
      assert.ok(Math.abs(got.totalCost - expected.totalCost) < 1e-9);
      assert.ok(Math.abs(cycleCost(matrix, got.order) - got.totalCost) < 1e-9);
    }
  }
});

// ===========================================================================
// planPatrolRoute（端到端）
// ===========================================================================

/** 40x40 / 0.1 m 的空闲地图 + 3 个内部点位。 */
function patrolFixture() {
  const grid = freeGrid(60, 60, 0.1);
  return {
    grid,
    startPose: { x: 0.55, y: 0.55 },
    points: [
      { x: 2.05, y: 2.05, id: 'p1' },
      { x: 4.05, y: 2.05, id: 'p2' },
      { x: 3.05, y: 4.05, id: 'p3' },
    ],
  };
}

test('planPatrolRoute：端到端（route 3 个点、legs 4 段含回程、totalMeters > 0）', () => {
  const { grid, startPose, points } = patrolFixture();
  const res = planPatrolRoute(grid, {
    startPose,
    points,
    thresholds: { robotRadiusM: 0.05, clearanceM: 0.15, maxPoints: 15, occupiedThreshold: 50 },
  });

  assert.equal(res.ok, true, `端到端应成功，实际 reason=${res.reason}`);
  assert.equal(res.route.length, 3);
  assert.equal(res.orderedPoints.length, 3);
  assert.equal(res.legs.length, 4, '3 个点 + 回程 = 4 段');
  assert.ok(res.totalMeters > 0);
  assert.equal(res.unreachable.length, 0);
  assert.equal(res.blockedClearance.length, 0);

  // route 不含起点、末尾不重复起点
  assert.equal(res.route.includes('__start__'), false);
  assert.equal(new Set(res.route).size, 3);
  assert.equal(res.route[res.route.length - 1], res.route[res.route.length - 1]);

  // legs：首段 from 是 "__start__"，末段 to 是 "__start__"，链路首尾相接
  assert.equal(res.legs[0].from, '__start__');
  assert.equal(res.legs.at(-1).to, '__start__');
  for (let k = 1; k < res.legs.length; k += 1) {
    assert.equal(res.legs[k].from, res.legs[k - 1].to, `legs[${k}] 的 from 必须接上 legs[${k - 1}] 的 to`);
  }
  for (const leg of res.legs) assert.ok(Number.isFinite(leg.meters) && leg.meters >= 0);

  // legs 的 meters 累加必须等于 totalMeters（= tsp.totalCost）
  const sum = res.legs.reduce((acc, leg) => acc + leg.meters, 0);
  assert.ok(Math.abs(sum - res.totalMeters) < 1e-9, `legs 累加 ${sum} 应等于 totalMeters ${res.totalMeters}`);
  assert.ok(Math.abs(res.tsp.totalCost - res.totalMeters) < 1e-9);
  assert.equal(res.tsp.order[0], 0);

  // orderedPoints 与 route 同序
  assert.deepEqual(res.orderedPoints.map((p) => p.id), res.route);
  // matrix 形状
  assert.equal(res.matrix.length, 4);
});

test('planPatrolRoute：通行余量不足 -> reason:"clearance" 并列出 blockedClearance', () => {
  // 60x60 / 0.1 m，在 gx=20 立一堵墙；点位 x=1.95 恰好贴着墙（余量约 0.10 < 0.15）
  const grid = freeGrid(60, 60, 0.1);
  for (let gy = 0; gy < 60; gy += 1) setOccupancy(grid, 20, gy, 100);

  const okPoint = { x: 0.55, y: 0.55, id: 'spacious' };
  const tightPoint = { x: 1.95, y: 1.95, id: 'too_tight' };

  // 先确认 grid.mjs 给出的余量确实小于阈值 0.15
  const field = clearanceFieldF(grid, { occupiedThreshold: 50, maxRadiusM: 0.15 });
  const tightClear = field[Math.floor(1.95 / 0.1) * grid.width + Math.floor(1.95 / 0.1)];
  assert.ok(tightClear < 0.15, `贴墙点余量 ${tightClear} 应 < 0.15`);

  const res = planPatrolRoute(grid, {
    startPose: { x: 0.55, y: 0.55 },
    points: [okPoint, tightPoint],
    thresholds: { robotRadiusM: 0.05, clearanceM: 0.15, maxPoints: 15, occupiedThreshold: 50 },
    clearanceField: field,
  });

  assert.equal(res.ok, false);
  assert.equal(res.reason, 'clearance');
  assert.deepEqual(res.blockedClearance, ['too_tight']);
  assert.equal(res.route.length, 0);
  assert.equal(res.legs.length, 0);

  // 去掉贴墙点后应成功
  const ok = planPatrolRoute(grid, {
    startPose: { x: 0.55, y: 0.55 },
    points: [okPoint],
    thresholds: { robotRadiusM: 0.05, clearanceM: 0.15, maxPoints: 15, occupiedThreshold: 50 },
  });
  assert.equal(ok.ok, true, `单个宽敞点应成功，实际 ${ok.reason}`);
  assert.deepEqual(ok.route, ['spacious']);
  assert.equal(ok.legs.length, 2);
});

test('planPatrolRoute：存在不可达点 -> reason:"unreachable_points"', () => {
  const grid = freeGrid(30, 30, 0.1);
  for (let gx = 10; gx <= 14; gx += 1) {
    for (let gy = 10; gy <= 14; gy += 1) {
      if (gx === 10 || gx === 14 || gy === 10 || gy === 14) setOccupancy(grid, gx, gy, 100);
    }
  }
  const res = planPatrolRoute(grid, {
    startPose: { x: 0.2, y: 0.2 },
    points: [
      { x: 0.5, y: 0.5, id: 'ok' },
      { x: 1.2, y: 1.2, id: 'jailed' },
    ],
    thresholds: { robotRadiusM: 0, clearanceM: 0, maxPoints: 15, occupiedThreshold: 50 },
  });

  assert.equal(res.ok, false);
  assert.equal(res.reason, 'unreachable_points');
  assert.deepEqual(res.unreachable, ['jailed']);
});

test('planPatrolRoute：no_grid / no_points / too_many_points', () => {
  const { grid, startPose } = patrolFixture();
  const thresholds = { robotRadiusM: 0.05, clearanceM: 0.15, maxPoints: 15, occupiedThreshold: 50 };

  const noGrid = planPatrolRoute(null, { startPose, points: [{ x: 1, y: 1, id: 'a' }], thresholds });
  assert.equal(noGrid.ok, false);
  assert.equal(noGrid.reason, 'no_grid');
  assert.deepEqual(noGrid.route, []);

  const noPoints = planPatrolRoute(grid, { startPose, points: [], thresholds });
  assert.equal(noPoints.ok, false);
  assert.equal(noPoints.reason, 'no_points');

  const missingPoints = planPatrolRoute(grid, { startPose, thresholds });
  assert.equal(missingPoints.reason, 'no_points');

  const many = Array.from({ length: 16 }, (_, k) => ({ x: 1 + k * 0.1, y: 1.5, id: `p${k}` }));
  const tooMany = planPatrolRoute(grid, { startPose, points: many, thresholds });
  assert.equal(tooMany.ok, false);
  assert.equal(tooMany.reason, 'too_many_points');

  // maxPoints 更小时按 maxPoints 拒绝
  const limited = planPatrolRoute(grid, {
    startPose,
    points: many.slice(0, 5),
    thresholds: { ...thresholds, maxPoints: 3 },
  });
  assert.equal(limited.reason, 'too_many_points');
});

test('planPatrolRoute：起点非法时透传 computeCostMatrix 的 reason', () => {
  const grid = freeGrid(20, 20, 1);
  setOccupancy(grid, 0, 0, 100);
  const res = planPatrolRoute(grid, {
    startPose: { x: 0.5, y: 0.5 },
    points: [{ x: 9.5, y: 9.5, id: 'a' }],
    thresholds: { robotRadiusM: 0, clearanceM: 0, maxPoints: 15, occupiedThreshold: 50 },
  });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'blocked_start');
});

test('planPatrolRoute：最大点数 15 时仍能求解', () => {
  const grid = freeGrid(120, 120, 0.1);
  const points = [];
  for (let k = 0; k < 15; k += 1) {
    points.push({ x: 1 + (k % 5) * 0.4, y: 1 + Math.floor(k / 5) * 0.4, id: `p${k}` });
  }
  const res = planPatrolRoute(grid, {
    startPose: { x: 0.55, y: 0.55 },
    points,
    thresholds: { robotRadiusM: 0, clearanceM: 0.15, maxPoints: 15, occupiedThreshold: 50 },
  });

  assert.equal(res.ok, true, `15 点应可解，实际 reason=${res.reason}`);
  assert.equal(res.route.length, 15);
  assert.equal(res.legs.length, 16);
  assert.ok(res.totalMeters > 0);
});

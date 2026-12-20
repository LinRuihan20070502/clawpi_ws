// 建图质量评估（lib/quality.mjs）单元测试（design 5.8）。
//
// 只依赖 node:test / node:assert/strict 与项目自带的 lib/grid.mjs（零 npm 依赖）。
// 栅格约定见 CONTRACT.md 第 1 节：行主序 gy*width+gx，-1 未知 / 0 空闲 / >0 占用。
//
// 本文件统一用 40×40、分辨率 0.1 m 的栅格（世界 4 m × 4 m，全图自由 = 16 m²），
// 这样自由度、余量、连通域在数字上都好断言。

import test from 'node:test';
import assert from 'node:assert/strict';

import { clearanceFieldF, makeGrid, setOccupancy } from '../lib/grid.mjs';
import {
  evaluateQuality,
  pointClearances,
  pointReachability,
  scanStats,
} from '../lib/quality.mjs';

const RES = 0.1;

// ---------------------------------------------------------------------------
// 构造辅助
// ---------------------------------------------------------------------------

/** 全自由栅格（fill=0）。默认 40×40×0.1 m -> 16 m² 自由空间，远大于阈值 6 m²。 */
function openGrid(width = 40, height = 40) {
  return makeGrid({ width, height, resolution: RES, origin: { x: 0, y: 0, yaw: 0 }, fill: 0 });
}

/** 某个栅格中心对应的世界坐标（避免落在格子边界上产生 floor 抖动）。 */
function worldAt(gx, gy) {
  return { x: (gx + 0.5) * RES, y: (gy + 0.5) * RES };
}

/** 把整列（纵向）设为占用，用作「把地图切成两半」的墙。 */
function wallColumn(grid, gx) {
  for (let gy = 0; gy < grid.height; gy += 1) setOccupancy(grid, gx, gy, 100);
}

/** 一帧「正常」雷达：count 个 0.5~1.49 m 的有效测距点（默认 120 > 阈值 60）。 */
function goodRanges(count = 120) {
  return Array.from({ length: count }, (_, i) => 0.5 + (i % 100) * 0.01);
}

/** 一帧只有 n 个有效点的雷达（其余全部是 Infinity，模拟真实半空场景）。 */
function sparseRanges(valid, total = 360) {
  return Array.from({ length: total }, (_, i) => (i < valid ? 1.0 + i * 0.01 : Infinity));
}

/** 从 metrics 里按 key 找一项（找不到直接让测试失败，避免静默跳过断言）。 */
function metric(res, key) {
  const item = res.metrics.find((m) => m.key === key);
  assert.ok(item, `metrics 里缺少 key="${key}"`);
  return item;
}

/** 断言 metrics 的公共形状（每个指标都必须满足，UUID 之外前端直接依赖这些字段）。 */
function assertMetricShape(res) {
  assert.ok(Array.isArray(res.metrics) && res.metrics.length > 0, 'metrics 必须是非空数组');
  for (const m of res.metrics) {
    assert.equal(typeof m.key, 'string', 'metric.key 必须是字符串');
    assert.ok(m.key.length > 0, 'metric.key 不能为空');
    assert.equal(typeof m.label, 'string', 'metric.label 必须是字符串');
    assert.ok(m.label.length > 0, 'metric.label 不能为空');
    assert.equal(typeof m.pass, 'boolean', `metric "${m.key}".pass 必须是布尔`);
    assert.ok(m.severity === 'soft' || m.severity === 'hard', `metric "${m.key}".severity 取值非法`);
    assert.equal(typeof m.message, 'string', `metric "${m.key}".message 必须是字符串`);
    assert.ok(m.unit === undefined || typeof m.unit === 'string', `metric "${m.key}".unit 必须是字符串`);
    // value 允许为 null，但给了就应该是数值（bool 指标为 true/false，属于安全展示）。
    assert.ok(
      m.value === null || typeof m.value === 'number' || typeof m.value === 'boolean',
      `metric "${m.key}".value 类型非法: ${typeof m.value}`,
    );
    // 失败项必须给出中文原因（前端质量面板直接展示）；通过项允许保留说明性文案
    // （例如建图阶段 0 个点位 pass:true 但提示“标点后自动更新”，design 5.8）。
    if (!m.pass) assert.ok(m.message.length > 0, `metric "${m.key}" 失败时必须有中文原因`);
  }
}

// ---------------------------------------------------------------------------
// scanStats（design 5.8「雷达有效点」：0.1–8 m 内的有限测距）
// ---------------------------------------------------------------------------

test('scanStats: 混合 Infinity/NaN/null/越界值，validPoints 与 min/max 精确', () => {
  const scan = {
    ranges: [
      0.05, // 小于 rangeMin -> 无效
      0.1, // 正好下界 -> 有效
      1.5, // 有效
      8.0, // 正好上界 -> 有效
      8.5, // 超过 rangeMax -> 无效
      2.0, // 有效
      Infinity, // 无效
      Number.NEGATIVE_INFINITY, // 无效
      NaN, // 无效
      null, // 无效
      undefined, // 无效
      -1, // 无效
      '1.2', // 字符串不算有效点
    ],
  };
  const stats = scanStats(scan);
  assert.equal(stats.validPoints, 4);
  assert.equal(stats.min, 0.1);
  assert.equal(stats.max, 8.0);
  assert.equal(stats.hasData, true);
});

test('scanStats: 支持自定义 rangeMin/rangeMax', () => {
  const scan = { ranges: [0.05, 0.2, 1.0, 3.0, 9.0] };
  const stats = scanStats(scan, { rangeMin: 0.2, rangeMax: 3.0 });
  assert.equal(stats.validPoints, 3); // 0.2 / 1.0 / 3.0
  assert.equal(stats.min, 0.2);
  assert.equal(stats.max, 3.0);
});

test('scanStats: 空 scan -> hasData:false, min/max 为 null', () => {
  const empty = scanStats({ ranges: [] });
  assert.deepEqual(empty, { validPoints: 0, min: null, max: null, hasData: false });

  // 全部无效值（真实雷达静止/被遮挡时的常见情形）也算没有数据。
  const allInvalid = scanStats({ ranges: [Infinity, NaN, null, 99] });
  assert.equal(allInvalid.hasData, false);
  assert.equal(allInvalid.validPoints, 0);
  assert.equal(allInvalid.min, null);
  assert.equal(allInvalid.max, null);

  // null scan 安全降级，不抛错。
  assert.deepEqual(scanStats(null), { validPoints: 0, min: null, max: null, hasData: false });
});

test('scanStats: 已统计对象 {validPoints} 直通', () => {
  const stats = scanStats({ validPoints: 42, min: 0.5, max: 3.2 });
  assert.equal(stats.validPoints, 42);
  assert.equal(stats.min, 0.5);
  assert.equal(stats.max, 3.2);
  assert.equal(stats.hasData, true);

  // 已统计但为 0：hasData 必须是 false。
  assert.equal(scanStats({ validPoints: 0 }).hasData, false);
});

test('scanStats: 非法输入抛 TypeError', () => {
  assert.throws(() => scanStats(42), TypeError);
  assert.throws(() => scanStats({}), TypeError); // 既无 ranges 也无 validPoints
  assert.throws(() => scanStats({ ranges: [] }, { rangeMin: Number.NaN }), TypeError);
  assert.throws(() => scanStats({ ranges: [] }, { rangeMin: 2, rangeMax: 1 }), TypeError);
});

// ---------------------------------------------------------------------------
// pointClearances（design 5.8「标点通行余量」>= 0.15 m）
// ---------------------------------------------------------------------------

test('pointClearances: 靠墙点 pass:false，空旷点 pass:true，数值精确', () => {
  const grid = openGrid();
  // 单个障碍在 (20,20)。
  setOccupancy(grid, 20, 20, 100);

  const points = [
    { id: 'near', ...worldAt(21, 20) }, // 紧邻障碍：余量 1 格 = 0.1 m < 0.15
    { id: 'open', ...worldAt(10, 10) }, // 空旷：余量被上限截到 1.0 m >= 0.15
    { id: 'diag', ...worldAt(21, 21) }, // 对角：chamfer 距离 sqrt2 格 ≈ 0.141 m < 0.15
  ];
  const out = pointClearances(grid, points, { clearanceM: 0.15 });

  assert.equal(out.length, 3);
  const byId = new Map(out.map((r) => [r.id, r]));

  const near = byId.get('near');
  assert.equal(near.clearanceM, 0.1);
  assert.equal(near.pass, false);

  const open = byId.get('open');
  assert.equal(open.clearanceM, 1); // 40×40 图上远离障碍点被 cap=1 m 截断
  assert.equal(open.pass, true);

  // 对角点 distance transform 走 D2=1.414 格 -> 0.1414 m，仍小于阈值 -> 失败。
  const diag = byId.get('diag');
  assert.equal(diag.pass, false);
  assert.ok(diag.clearanceM > 0.14 && diag.clearanceM < 0.15, `对角余量异常: ${diag.clearanceM}`);
});

test('pointClearances: 越界点 clearance 记 0 且 pass:false', () => {
  const grid = openGrid();
  const out = pointClearances(grid, [
    { id: 'outside', x: -1, y: -1 },
    { id: 'inside', ...worldAt(20, 20) },
  ]);
  const byId = new Map(out.map((r) => [r.id, r]));
  assert.equal(byId.get('outside').clearanceM, 0);
  assert.equal(byId.get('outside').pass, false);
  assert.equal(byId.get('inside').pass, true);
});

test('pointClearances: 传入 field 复用，结果与内部自算一致', () => {
  const grid = openGrid();
  setOccupancy(grid, 20, 20, 100);
  const points = [{ id: 'a', ...worldAt(22, 20) }, { id: 'b', ...worldAt(20, 23) }];

  const auto = pointClearances(grid, points, { clearanceM: 0.15 });
  // 自己算一份余量场（模拟 planner 已算好并复用），结果必须逐点一致。
  const field = clearanceFieldF(grid, { occupiedThreshold: 50, maxRadiusM: Math.max(1, 0.15 * 2) });
  const reused = pointClearances(grid, points, { clearanceM: 0.15, field });

  assert.deepEqual(reused, auto);
});

test('pointClearances: 非法输入抛 TypeError', () => {
  const grid = openGrid();
  assert.throws(() => pointClearances(grid, 'nope'), TypeError);
  assert.throws(() => pointClearances(grid, [{ x: Number.NaN, y: 0 }]), TypeError);
  assert.throws(() => pointClearances(null, []), TypeError);
  assert.throws(() => pointClearances({ width: 0, height: 0, resolution: 0.1, data: [] }, []), TypeError);
});

// ---------------------------------------------------------------------------
// pointReachability（design 5.8「点位连通」）
// ---------------------------------------------------------------------------

test('pointReachability: 全开放地图所有点可达，startOk:true', () => {
  const grid = openGrid();
  const points = [
    { id: 'p1', ...worldAt(5, 5) },
    { id: 'p2', ...worldAt(20, 20) },
    { id: 'p3', ...worldAt(35, 35) },
  ];
  const res = pointReachability(grid, points, { startPose: worldAt(20, 10) });

  assert.equal(res.startOk, true);
  assert.deepEqual(res.reachable, ['p1', 'p2', 'p3']);
  assert.deepEqual(res.unreachable, []);
});

test('pointReachability: 被墙隔开的点进 unreachable', () => {
  const grid = openGrid();
  wallColumn(grid, 25); // 纵向整列占用，把图切成 gx<=24 / gx>=26 两半

  const points = [
    { id: 'same-side', ...worldAt(10, 10) },
    { id: 'other-side', ...worldAt(30, 30) },
  ];
  const res = pointReachability(grid, points, {
    startPose: worldAt(20, 20),
    robotRadiusM: 0.05,
  });

  assert.equal(res.startOk, true);
  assert.deepEqual(res.reachable, ['same-side']);
  assert.deepEqual(res.unreachable, ['other-side']);
});

test('pointReachability: 起点在障碍里 -> startOk:false，全部不可达', () => {
  const grid = openGrid();
  setOccupancy(grid, 20, 20, 100); // 起点所在格是障碍

  const points = [{ id: 'p1', ...worldAt(10, 10) }];
  const res = pointReachability(grid, points, { startPose: worldAt(20, 20) });

  assert.equal(res.startOk, false);
  assert.deepEqual(res.unreachable, ['p1']);
  assert.deepEqual(res.reachable, []);
});

test('pointReachability: 无 startPose 时安全降级（全部不可达、不抛错）', () => {
  const grid = openGrid();
  const points = [{ id: 'p1', ...worldAt(10, 10) }];
  const res = pointReachability(grid, points, { startPose: null });
  assert.equal(res.startOk, false);
  assert.deepEqual(res.unreachable, ['p1']);
});

test('pointReachability: 未知栅格默认不可通行，allowUnknown:true 时放行', () => {
  // 半张图未知（-1），半张图自由。
  const grid = makeGrid({ width: 40, height: 40, resolution: RES, origin: { x: 0, y: 0, yaw: 0 }, fill: -1 });
  for (let gy = 0; gy < 40; gy += 1) {
    for (let gx = 0; gx < 20; gx += 1) setOccupancy(grid, gx, gy, 0);
  }
  const points = [{ id: 'p1', ...worldAt(10, 10) }, { id: 'p2', ...worldAt(30, 30) }];

  const strict = pointReachability(grid, points, { startPose: worldAt(5, 5) });
  assert.equal(strict.startOk, true);
  assert.deepEqual(strict.reachable, ['p1']);
  assert.deepEqual(strict.unreachable, ['p2']);

  const lenient = pointReachability(grid, points, { startPose: worldAt(5, 5), allowUnknown: true });
  assert.deepEqual(lenient.unreachable, []);
});

test('pointReachability: mask 为可选调试字段（小图默认返回，可显式关闭）', () => {
  const grid = openGrid(10, 10);
  const withMask = pointReachability(grid, [], { startPose: worldAt(5, 5) });
  assert.ok(withMask.mask instanceof Uint8Array);
  assert.equal(withMask.mask.length, 100);
  // 1 = 机器人可站立格。
  assert.equal(withMask.mask[5 * 10 + 5], 1);

  const noMask = pointReachability(grid, [], { startPose: worldAt(5, 5), includeMask: false });
  assert.equal(noMask.mask, undefined);
});

test('pointReachability: 超过 400 万格的大图省略 mask（防内存意外的几十 MB 数组）', () => {
  // 2001×2001 = 4,004,001 格 > MASK_CELL_LIMIT(4,000,000)；全自由图让各步骤都是线性扫描。
  const grid = openGrid(2001, 2001);
  const res = pointReachability(grid, [], { startPose: { x: 10.0, y: 10.0 } });
  assert.equal(res.startOk, true);
  assert.equal(res.mask, undefined, '大图不应返回 mask');
});

test('pointReachability: 非法输入抛 TypeError', () => {
  const grid = openGrid(10, 10);
  assert.throws(() => pointReachability(grid, 'nope', {}), TypeError);
  assert.throws(() => pointReachability(undefined, [], {}), TypeError);
});

// ---------------------------------------------------------------------------
// evaluateQuality（design 5.8 三级判定）
// ---------------------------------------------------------------------------

/** 一份「全好」的输入基线，各测试按需覆盖其中字段。 */
function goodInput(overrides = {}) {
  const grid = openGrid();
  const points = [{ id: 'p1', ...worldAt(20, 20) }];
  return {
    grid,
    scan: { ranges: goodRanges(), stamp: null },
    lastScanAgeSec: 0.1,
    lastMapUpdateAgeSec: 0.5,
    points,
    startPose: worldAt(10, 10),
    localizationReady: true,
    videoAvailable: true,
    missionRunning: true,
    thresholds: null,
    ...overrides,
  };
}

test('evaluateQuality: 全好 -> ready，无 blocking / warnings', () => {
  const res = evaluateQuality(goodInput());

  assert.equal(res.level, 'ready');
  assert.deepEqual(res.blocking, []);
  assert.deepEqual(res.warnings, []);
  assert.equal(typeof res.checkedAt, 'string');
  assert.ok(res.checkedAt.length > 0);
  assertMetricShape(res);

  // 关键指标都必须存在且通过。
  for (const key of [
    'scanFreshness',
    'scanValidPoints',
    'mapUpdate',
    'freeSpace',
    'pointCount',
    'pointClearance',
    'pointReachability',
    'localization',
    'video',
  ]) {
    assert.equal(metric(res, key).pass, true, `指标 ${key} 应通过`);
  }
  // 中文 label 抽查（前端直接展示）。
  assert.equal(metric(res, 'scanFreshness').label, '雷达数据新鲜度');
  assert.equal(metric(res, 'scanValidPoints').label, '雷达有效点数');
  assert.equal(metric(res, 'mapUpdate').label, '地图更新频率');
  assert.equal(metric(res, 'freeSpace').label, '可通行自由空间');
  assert.equal(metric(res, 'pointClearance').label, '标点通行余量');
  assert.equal(metric(res, 'pointReachability').label, '点位连通性');
  assert.equal(metric(res, 'localization').label, '定位状态');
  assert.equal(metric(res, 'video').label, '图传可用性');
});

test('evaluateQuality: 只有雷达点数不足 -> warning，warnings 非空且 blocking 为空', () => {
  const res = evaluateQuality(
    goodInput({
      scan: { ranges: sparseRanges(10) }, // 只有 10 个有效点 < 60
      lastScanAgeSec: 0.1,
    }),
  );

  assert.equal(res.level, 'warning');
  assert.deepEqual(res.blocking, []);
  assert.ok(res.warnings.length > 0, 'warnings 应非空');

  const m = metric(res, 'scanValidPoints');
  assert.equal(m.pass, false);
  assert.equal(m.severity, 'soft');
  assert.equal(m.value, 10);
  assert.equal(m.threshold, 60);
  assert.match(m.message, /雷达有效点/);
  // 软指标失败只进 warnings，不进 blocking。
  assert.ok(res.warnings.some((w) => w.includes('雷达有效点')));
  assertMetricShape(res);
});

test('evaluateQuality: 雷达数据过期（stamp 与当前时间差 > 阈值）-> 软警告', () => {
  const now = new Date('2026-01-01T00:00:00.000Z');
  const nowSec = now.getTime() / 1000;
  const res = evaluateQuality(
    goodInput({
      now,
      // 5 s 前的帧，远超 0.5 s 阈值。
      scan: { ranges: goodRanges(), stamp: { sec: Math.floor(nowSec) - 5, nanosec: 0 } },
      lastScanAgeSec: null,
    }),
  );

  const m = metric(res, 'scanFreshness');
  assert.equal(m.pass, false);
  assert.equal(m.severity, 'soft');
  assert.ok(m.value >= 5 && m.value <= 6, `雷达年龄异常: ${m.value}`);
  assert.equal(res.level, 'warning');
  assert.deepEqual(res.blocking, []);
  assert.ok(res.warnings.some((w) => w.includes('雷达数据已')));
});

test('evaluateQuality: 无地图 + missionRunning:true -> insufficient，blocking 含缺图原因', () => {
  const res = evaluateQuality(
    goodInput({ grid: null, points: [], startPose: null }),
  );

  assert.equal(res.level, 'insufficient');
  assert.ok(res.blocking.length > 0);
  assert.ok(res.blocking.some((b) => b.includes('缺少地图')), `blocking 缺少缺图原因: ${JSON.stringify(res.blocking)}`);
  assertMetricShape(res);
  // 无地图时三张“图相关”指标都展示失败，但根因由 blocking 统一说明（不重复刷 warnings）。
  assert.equal(metric(res, 'mapUpdate').pass, false);
  assert.equal(metric(res, 'freeSpace').pass, false);
  assert.equal(metric(res, 'pointClearance').pass, false);
  assert.equal(metric(res, 'pointReachability').pass, false);
});

test('evaluateQuality: 点位不可达 + missionRunning:true -> insufficient', () => {
  const grid = openGrid();
  wallColumn(grid, 25); // 起点在左侧，点位在右侧 -> 不可达

  const res = evaluateQuality(
    goodInput({
      grid,
      points: [
        { id: 'near', ...worldAt(10, 10) },
        { id: 'behind-wall', ...worldAt(30, 30) },
      ],
      startPose: worldAt(20, 20),
    }),
  );

  assert.equal(res.level, 'insufficient');
  const m = metric(res, 'pointReachability');
  assert.equal(m.pass, false);
  assert.equal(m.severity, 'hard');
  assert.equal(m.value, 1); // 1 个点位不可达
  assert.match(m.message, /不可达/);
  assert.ok(res.blocking.some((b) => b.includes('不可达')), `blocking 缺少不可达原因: ${JSON.stringify(res.blocking)}`);
  // 不可达点自身的余量是够的（离墙 5 格 = 0.5 m），确保失败原因只有连通性。
  assert.equal(metric(res, 'pointClearance').pass, true);
});

test('evaluateQuality: 同样「点位不可达」但 missionRunning:false（建图阶段）-> 不是 insufficient', () => {
  const grid = openGrid();
  wallColumn(grid, 25);

  const res = evaluateQuality(
    goodInput({
      grid,
      points: [{ id: 'behind-wall', ...worldAt(30, 30) }],
      startPose: worldAt(20, 20),
      missionRunning: false,
    }),
  );

  // design 5.8：建图标点时质量可以不足，只提示继续建图/移动，不阻止标点。
  assert.notEqual(res.level, 'insufficient');
  assert.deepEqual(res.blocking, []);
  // 指标本身仍然照常展示失败（pass=false / severity="hard"），只是不计入 blocking。
  const m = metric(res, 'pointReachability');
  assert.equal(m.pass, false);
  assert.equal(m.severity, 'hard');
  assertMetricShape(res);
});

test('evaluateQuality: 建图阶段（missionRunning:false）0 个点位不算硬失败', () => {
  const res = evaluateQuality(
    goodInput({
      points: [],
      startPose: null,
      localizationReady: false,
      videoAvailable: false,
      missionRunning: false,
    }),
  );

  assert.notEqual(res.level, 'insufficient');
  assert.deepEqual(res.blocking, []);
  // 0 个点在建图阶段是正常的：pass:true，并给出「正常」类中文说明。
  const count = metric(res, 'pointCount');
  assert.equal(count.pass, true);
  assert.ok(count.message.length > 0);
  // 定位/图传仍列进 metrics 且 pass:false（severity 仍是 hard），但不计入 blocking。
  assert.equal(metric(res, 'localization').pass, false);
  assert.equal(metric(res, 'localization').severity, 'hard');
  assert.equal(metric(res, 'video').pass, false);
  assert.equal(metric(res, 'video').severity, 'hard');
  assertMetricShape(res);
});

test('evaluateQuality: 自动阶段 0 个点位 -> insufficient（无点位原因进 blocking）', () => {
  const res = evaluateQuality(goodInput({ points: [], startPose: null, missionRunning: true }));

  assert.equal(res.level, 'insufficient');
  assert.ok(res.blocking.some((b) => b.includes('无标点')), `blocking 缺少无点位原因: ${JSON.stringify(res.blocking)}`);
  assert.equal(metric(res, 'pointCount').pass, false);
});

test('evaluateQuality: 定位未就绪 / 图传不可用在自动阶段计入 blocking', () => {
  const noLoc = evaluateQuality(goodInput({ localizationReady: false }));
  assert.equal(noLoc.level, 'insufficient');
  assert.ok(noLoc.blocking.some((b) => b.includes('定位')));
  assert.equal(metric(noLoc, 'localization').pass, false);

  const noVideo = evaluateQuality(goodInput({ videoAvailable: false }));
  assert.equal(noVideo.level, 'insufficient');
  assert.ok(noVideo.blocking.some((b) => b.includes('图传')));
  assert.equal(metric(noVideo, 'video').pass, false);
});

test('evaluateQuality: 标点余量不足 -> insufficient（硬条件，建图阶段也阻止）', () => {
  const grid = openGrid();
  setOccupancy(grid, 30, 30, 100); // 点位紧贴障碍
  const res = evaluateQuality(
    goodInput({
      grid,
      points: [{ id: 'tight', ...worldAt(31, 30) }],
      startPose: worldAt(10, 10),
      missionRunning: true,
    }),
  );

  assert.equal(res.level, 'insufficient');
  const m = metric(res, 'pointClearance');
  assert.equal(m.pass, false);
  assert.equal(m.threshold, 0.15);
  assert.ok(m.value < 0.15, `最差余量异常: ${m.value}`);
  assert.ok(res.blocking.some((b) => b.includes('通行余量')));
});

test('evaluateQuality: 地图更新过慢 / 自由空间不足 -> warning', () => {
  const stale = evaluateQuality(goodInput({ lastMapUpdateAgeSec: 9 }));
  assert.equal(stale.level, 'warning');
  assert.equal(metric(stale, 'mapUpdate').pass, false);
  assert.equal(metric(stale, 'mapUpdate').severity, 'soft');
  assert.ok(stale.warnings.some((w) => w.includes('地图已')));

  // 10×10×0.1 m = 1 m² 自由空间，远小于 6 m²。
  const tiny = evaluateQuality(goodInput({ grid: openGrid(10, 10), points: [], startPose: null }));
  assert.equal(metric(tiny, 'freeSpace').pass, false);
  assert.ok(tiny.warnings.some((w) => w.includes('自由空间')));
});

test('evaluateQuality: 缺省参数调用不抛错，且总是返回合法结构', () => {
  const res = evaluateQuality();
  assert.ok(['ready', 'warning', 'insufficient'].includes(res.level));
  assert.ok(Array.isArray(res.metrics));
  assert.ok(Array.isArray(res.blocking));
  assert.ok(Array.isArray(res.warnings));
  assert.equal(typeof res.checkedAt, 'string');
  assertMetricShape(res);
  // 没有地图一定是 insufficient。
  assert.equal(res.level, 'insufficient');
});

test('evaluateQuality: thresholds 支持 config 字段名与常见别名', () => {
  // 别名写法（laserFreshnessSec / minValidPoints / mapUpdateSec / minFreeAreaM2）。
  const alias = evaluateQuality(
    goodInput({
      scan: { ranges: sparseRanges(10) },
      thresholds: { minValidPoints: 5, laserFreshnessSec: 10, mapUpdateSec: 30, minFreeAreaM2: 0.1 },
    }),
  );
  assert.equal(metric(alias, 'scanValidPoints').threshold, 5);
  assert.equal(metric(alias, 'scanValidPoints').pass, true);
  assert.equal(metric(alias, 'scanFreshness').threshold, 10);
  assert.equal(metric(alias, 'mapUpdate').threshold, 30);
  assert.equal(metric(alias, 'freeSpace').threshold, 0.1);

  // config 字段名写法（scanMinPoints / scanFreshSeconds ...）优先级更高。
  const canonical = evaluateQuality(
    goodInput({
      scan: { ranges: goodRanges() },
      thresholds: { scanMinPoints: 5000, minValidPoints: 1 },
    }),
  );
  assert.equal(metric(canonical, 'scanValidPoints').threshold, 5000);
  assert.equal(metric(canonical, 'scanValidPoints').pass, false);

  // 传入整个 cfg（{thresholds:{...}}）也应被识别。
  const viaCfg = evaluateQuality(goodInput({ thresholds: { thresholds: { scanMinPoints: 5000 } } }));
  assert.equal(metric(viaCfg, 'scanValidPoints').threshold, 5000);
});

test('evaluateQuality: stamp 为 0（ROS 空时间）不算新鲜，退回 lastScanAgeSec', () => {
  // 有些适配器把未填的时间戳发成 0：不能当成“刚刚更新”而误判通过。
  const res = evaluateQuality(
    goodInput({ scan: { ranges: goodRanges(), stamp: 0 }, lastScanAgeSec: 5 }),
  );
  const m = metric(res, 'scanFreshness');
  assert.equal(m.value, 5);
  assert.equal(m.pass, false);
  assert.equal(res.level, 'warning');
});

test('evaluateQuality: 既无 stamp 也无 lastScanAgeSec -> 新鲜度不判定（pass:true + 说明）', () => {
  const res = evaluateQuality(goodInput({ scan: { ranges: goodRanges() }, lastScanAgeSec: null }));
  const m = metric(res, 'scanFreshness');
  assert.equal(m.pass, true);
  assert.equal(m.value, null);
  assert.ok(m.message.length > 0, '未判定时应给出说明性文案');
  assert.equal(res.level, 'ready');
});

test('evaluateQuality: 非法输入抛 TypeError（不静默崩溃）', () => {
  assert.throws(() => evaluateQuality(42), TypeError);
  assert.throws(() => evaluateQuality({ grid: { width: 10, height: 10, resolution: 0.1 } }), TypeError);
  assert.throws(() => evaluateQuality({ points: 'nope' }), TypeError);
  assert.throws(() => evaluateQuality({ thresholds: 'nope' }), TypeError);
});

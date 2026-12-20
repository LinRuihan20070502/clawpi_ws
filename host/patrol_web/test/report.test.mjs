// test/report.test.mjs —— lib/report.mjs 单元测试（CONTRACT.md 第 2、5 节；design 5.10）
//
// 运行：node --test test/report.test.mjs
// 纯内存测试：不读写文件、不访问网络、不依赖真实浏览器。

import test from 'node:test';
import assert from 'node:assert/strict';

import { generateReportHTML, escapeHtml } from '../lib/report.mjs';

const PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAwAB/AF+8m0dAAAAAElFTkSuQmCC';
const JPG_1 = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsL';
const JPG_2 = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAkGBwgHBgkIBwgKCgkLDRYPDQwMDRs';
const JPG_3 = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEBLAEsAAD/2wCEAAoKCgoKCgsMDAwMDAwMDAwMDAwMDAw';

/** 与 design 5.4 一致的完整会话。 */
function makeSession(overrides = {}) {
  return {
    id: '20261220-153000',
    createdAt: '2026-12-20T15:30:00+08:00',
    mode: 'manual-mark',
    phase: 'review',
    map: {
      name: 'patrol_20261220_153000',
      width: 400,
      height: 300,
      resolution: 0.05,
      origin: { x: -10, y: -5, yaw: 0 },
      version: 12,
      image: 'map.png',
    },
    points: [
      { id: 'p1', label: '1', x: 1.2, y: 0.35, yaw: 0, status: 'normal', source: 'manual', note: '配电柜外观完好' },
      { id: 'p2', label: '2', x: 2.4, y: 1.1, yaw: 0, status: 'abnormal', source: 'manual', note: '地面有水渍' },
      { id: 'p3', label: '3', x: 3.6, y: -0.4, yaw: 0, status: 'pending', source: 'manual', note: '' },
    ],
    photos: [
      { id: 'ph1', type: 'auto', pointId: 'p1', file: 'photos/ph1.jpg', capturedAt: '2026-12-20T15:41:00+08:00' },
      { id: 'ph2', type: 'auto', pointId: 'p2', file: 'photos/ph2.jpg', capturedAt: '2026-12-20T15:43:00+08:00' },
      { id: 'ph3', type: 'auto', pointId: 'p3', file: 'photos/ph3.jpg', capturedAt: '2026-12-20T15:45:00+08:00' },
    ],
    mission: {
      state: 'finished',
      startPose: { x: 0, y: 0, yaw: 0 },
      route: ['p1', 'p2', 'p3'],
      legs: [
        { from: null, to: 'p1', meters: 3.5 },
        { from: 'p1', to: 'p2', meters: 5.25 },
        { from: 'p2', to: 'p3', meters: 3.75 },
      ],
      totalMeters: 12.54,
      startedAt: '2026-12-20T15:32:00+08:00',
      endedAt: '2026-12-20T15:44:34+08:00',
      currentIndex: 2,
      photos: [
        { pointId: 'p1', photoId: 'ph1' },
        { pointId: 'p2', photoId: 'ph2' },
        { pointId: 'p3', photoId: 'ph3' },
      ],
      error: null,
    },
    report: null,
    quality: null,
    archivedAt: null,
    ...overrides,
  };
}

/** 与后端组装顺序一致的 pointPhotos（已排好序）。 */
function makePointPhotos(session) {
  const dataUrls = { p1: JPG_1, p2: JPG_2, p3: JPG_3 };
  const captured = { p1: '2026-12-20T15:41:00+08:00', p2: '2026-12-20T15:43:00+08:00', p3: '2026-12-20T15:45:00+08:00' };
  return session.points.map((point) => ({
    pointId: point.id,
    photoId: `ph${point.id.slice(1)}`,
    dataUrl: dataUrls[point.id],
    capturedAt: captured[point.id],
    status: point.status,
    label: point.label,
    note: point.note,
  }));
}

function build(options = {}) {
  const session = options.session === undefined ? makeSession() : options.session;
  return generateReportHTML({
    session,
    mapImageDataUrl: options.mapImageDataUrl === undefined ? PNG_DATA_URL : options.mapImageDataUrl,
    pointPhotos: options.pointPhotos === undefined ? makePointPhotos(session) : options.pointPhotos,
    generatedAt: options.generatedAt === undefined ? '2026-12-20T15:46:00+08:00' : options.generatedAt,
    siteTitle: options.siteTitle,
  });
}

test('escapeHtml 转义所有 HTML 敏感字符', () => {
  assert.equal(escapeHtml('<script>alert("x")</script>'), '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;');
  assert.equal(escapeHtml('&<>"\''), '&amp;&lt;&gt;&quot;&#39;');
  assert.equal(escapeHtml(null), '');
  assert.equal(escapeHtml(undefined), '');
  assert.equal(escapeHtml(42), '42');
  // 不重复转义已转义实体的输入（逐字符转换，& 只转一次）
  assert.equal(escapeHtml('a&b'), 'a&amp;b');
});

test('正常数据：完整 HTML 文档骨架与 lang/charset/viewport', () => {
  const html = build();
  assert.match(html, /^<!DOCTYPE html>/);
  assert.ok(html.includes('<html lang="zh-CN">'));
  assert.ok(html.includes('<meta charset="utf-8">'));
  assert.ok(html.includes('name="viewport"'));
  assert.ok(html.trimEnd().endsWith('</html>'));
  // 自包含：内联 style，无外部资源
  assert.ok(html.includes('<style>'));
  assert.ok(html.includes('</style>'));
});

test('正常数据：标题区含站点标题、系统名、会话 ID', () => {
  const html = build({ siteTitle: '一号配电间巡检' });
  assert.ok(html.includes('一号配电间巡检'), '应含自定义站点名');
  assert.ok(html.includes('ClawPi 巡检系统'), '应含系统名');
  assert.ok(html.includes('20261220-153000'), '应含会话 ID');
  assert.ok(html.includes('打印本页'), '应含打印按钮');
  assert.ok(html.includes('window.print()'), '打印按钮应调用 window.print()');
});

test('站点标题缺省为「ClawPi 巡检报告」', () => {
  const html = build({ siteTitle: undefined });
  assert.ok(html.includes('ClawPi 巡检报告'));
  const html2 = build({ siteTitle: '' });
  assert.ok(html2.includes('ClawPi 巡检报告'));
});

test('巡检时间区：开始/结束/持续时长可读（12 分 34 秒）', () => {
  const html = build();
  assert.ok(html.includes('开始时间'));
  assert.ok(html.includes('结束时间'));
  assert.ok(html.includes('持续时长'));
  assert.ok(html.includes('2026-12-20 15:32:00'), '开始时间应为中文可读格式');
  assert.ok(html.includes('2026-12-20 15:44:34'), '结束时间应为中文可读格式');
  // 15:32:00 -> 15:44:34 = 12 分 34 秒
  assert.ok(html.includes('12 分 34 秒'), `应含人类可读持续时长，实际输出未匹配`);
});

test('巡检时间缺失时回落到 session.createdAt / generatedAt', () => {
  const session = makeSession({ mission: null });
  const html = build({ session });
  assert.ok(html.includes('2026-12-20 15:30:00'), '开始时间回落到 createdAt');
  assert.ok(html.includes('2026-12-20 15:46:00'), '结束时间回落到 generatedAt');
  // 15:30 -> 15:46 = 16 分钟整，整分钟时省略「0 秒」
  assert.ok(html.includes('16 分'), '持续时长应可计算');
});

test('地图区：data URL 内嵌为 <img>，宽度适配 A4', () => {
  const html = build();
  assert.ok(html.includes('class="map-image"'), '应渲染地图 img');
  assert.ok(/<img\b[^>]*class="map-image"[^>]*>/.test(html), '应渲染地图 img');
  assert.ok(html.includes(PNG_DATA_URL), '应内嵌地图 data URL');
  assert.ok(html.includes('巡检地图'));
  // 最大化适配：max-width:100%
  assert.ok(/\.map-image\s*\{[^}]*max-width:\s*100%/.test(html), '地图应 max-width:100% 适配 A4');
  assert.ok(html.includes('patrol_20261220_153000'), '应显示地图名');
});

test('mapImageDataUrl=null -> 显示「无地图」且不产生坏的 img 占位', () => {
  const html = build({ mapImageDataUrl: null });
  assert.ok(html.includes('无地图'), '应显示无地图');
  assert.ok(!html.includes('class="map-image"'), '不应渲染地图 img');
  assert.ok(!html.includes('src=""'), '不应出现空 src');
  // 只允许照片的 data URL img，不允许出现 null / undefined 字面量占位
  assert.ok(!/src="(?:null|undefined)"/.test(html));
  assert.ok(!html.includes('data:null'));
});

test('非 data URL 的地图输入（外链/普通路径）按无地图处理，杜绝外部资源', () => {
  const html = build({ mapImageDataUrl: 'http://127.0.0.1:8090/api/map/image' });
  assert.ok(html.includes('无地图'));
  assert.ok(!html.includes('http://127.0.0.1:8090'), '外链地图不应进入输出');
});

test('自动巡检照片表格：每张照片 dataUrl、六列表头、序号', () => {
  const html = build();
  assert.ok(html.includes('<table class="photo-table">'));
  for (const head of ['序号', '点位名称', '照片缩略图', '状态', '抓拍时间', '备注']) {
    assert.ok(html.includes(`<th>${head}</th>`), `表头缺少 ${head}`);
  }
  assert.ok(html.includes(JPG_1), '应含第 1 张照片 dataUrl');
  assert.ok(html.includes(JPG_2), '应含第 2 张照片 dataUrl');
  assert.ok(html.includes(JPG_3), '应含第 3 张照片 dataUrl');
  assert.ok(html.includes('class="photo-thumb"'), '应使用缩略图 class');
  // 缩略图限宽 160px
  assert.ok(/\.photo-thumb\s*\{[^}]*max-width:\s*160px/.test(html), '缩略图应 max-width:160px');
  // 序号 1..3 出现在行首单元格
  assert.equal((html.match(/<td>1<\/td>/g) || []).length, 1);
  assert.equal((html.match(/<td>3<\/td>/g) || []).length, 1);
});

test('状态中文映射与徽章颜色：正常/异常/待检', () => {
  const html = build();
  assert.ok(html.includes('>正常<'), '应含中文「正常」');
  assert.ok(html.includes('>异常<'), '应含中文「异常」');
  assert.ok(html.includes('>待检<'), '应含中文「待检」');
  assert.ok(html.includes('badge-normal'));
  assert.ok(html.includes('badge-abnormal'));
  assert.ok(html.includes('badge-pending'));
  // 徽章：inline-block + padding + border-radius
  assert.ok(/\.badge\s*\{[^}]*display:\s*inline-block/.test(html));
  assert.ok(/\.badge\s*\{[^}]*padding:/.test(html));
  assert.ok(/\.badge\s*\{[^}]*border-radius:/.test(html));
  // 未知状态降级为待检，不抛错
  const html2 = generateReportHTML({
    session: makeSession(),
    pointPhotos: [{ pointId: 'p1', dataUrl: JPG_1, status: 'weird', label: '1' }],
    generatedAt: '2026-12-20T15:46:00+08:00',
  });
  assert.ok(html2.includes('>待检<'));
});

test('汇总统计：总点数/正常/异常/待检/巡检总里程（1 位小数）', () => {
  const html = build();
  assert.ok(html.includes('汇总统计'));
  assert.ok(html.includes('总点数'));
  assert.ok(html.includes('巡检总里程'));
  assert.ok(html.includes('12.5 米'), '里程应保留 1 位小数（12.54 -> 12.5）');
  for (const label of ['正常', '异常', '待检']) {
    assert.ok(html.includes(`<div class="stat-label">${label}</div>`), `统计缺少 ${label}`);
  }
  // 总点数 3、正常 1、异常 1、待检 1
  const statValues = [...html.matchAll(/<div class="stat-value">([^<]*)<\/div>/g)].map((m) => m[1]);
  assert.deepEqual(statValues.slice(0, 4), ['3', '1', '1', '1']);
  assert.equal(statValues[4], '12.5 米');
});

test('无 mission.totalMeters 时由 legs 求和', () => {
  const session = makeSession();
  const mission = { ...session.mission, totalMeters: undefined };
  const html = build({ session: { ...session, mission } });
  assert.ok(html.includes('12.5 米'), '应由 legs 求和得到 12.5 米');
});

test('pointPhotos=[] -> 显示「无自动巡检照片」且不抛错', () => {
  let html;
  assert.doesNotThrow(() => {
    html = build({ pointPhotos: [] });
  });
  assert.ok(html.includes('无自动巡检照片'));
  assert.ok(!html.includes('<table class="photo-table">'), '无照片时不应有空表格');
  // 地图与统计仍正常
  assert.ok(html.includes(PNG_DATA_URL));
  assert.ok(html.includes('总点数'));
});

test('XSS 转义：点位 label/note、地图名、站点名、会话 ID 均被转义', () => {
  const session = makeSession({ id: '<img src=x onerror=alert(1)>' });
  session.points[0].label = '<script>alert(1)</script>';
  session.points[0].note = '&<>';
  session.map.name = '<b>地图</b>';
  const pointPhotos = makePointPhotos(session);
  const html = build({ session, pointPhotos, siteTitle: '<script>alert("site")</script>' });

  // 不得出现裸标签
  assert.ok(!html.includes('<script>alert(1)</script>'), '不得输出裸 <script> 注入');
  assert.ok(!html.includes('<script>alert("site")</script>'), '站点名不得输出裸 <script>');
  assert.ok(!html.includes('<b>地图</b>'), '地图名不得输出裸标签');
  assert.ok(!html.includes('<img src=x onerror=alert(1)>'), '会话 ID 不得输出裸标签');
  // 应出现转义后的形式
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), '应出现转义后的 label');
  assert.ok(html.includes('&amp;&lt;&gt;'), 'note 应转义 & < >');
  assert.ok(html.includes('&lt;b&gt;地图&lt;/b&gt;'), '地图名应被转义');
  // 全文除了我们自己的 <script> 之外没有别的注入；本实现不含内联 script 标签
  assert.ok(!html.includes('<script'), '报告不应包含 script 标签（打印按钮用 onclick 内联属性）');
  // 仍保留打印按钮
  assert.ok(html.includes('onclick="window.print()"'));
});

test('属性值转义：照片 dataUrl 中的引号不破坏属性边界', () => {
  const html = generateReportHTML({
    session: makeSession(),
    pointPhotos: [
      { pointId: 'p1', dataUrl: 'data:image/png;base64,AAA" onerror="alert(1)', status: 'normal', label: '1' },
    ],
    generatedAt: '2026-12-20T15:46:00+08:00',
  });
  assert.ok(!html.includes('onerror="alert(1)"'), '属性注入应被转义');
  assert.ok(html.includes('&quot;'), '应含转义后的引号');
});

test('打印样式：@page A4、12mm 页边距、行不拆断、表头重复、隐藏屏幕提示', () => {
  const html = build();
  assert.ok(html.includes('@page'), '应含 @page');
  assert.ok(html.includes('size: A4'), '应含 size: A4');
  assert.ok(html.includes('margin: 12mm'), '应含 margin: 12mm');
  assert.ok(/@page\s*\{[^}]*size:\s*A4[^}]*margin:\s*12mm[^}]*\}/.test(html), '@page 应同时声明 A4 与 12mm');
  assert.ok(html.includes('page-break-inside: avoid'), '应含 page-break-inside: avoid');
  assert.ok(/@media print\s*\{/.test(html), '应含 @media print 块');
  assert.ok(/@media print[\s\S]*thead\s*\{\s*display:\s*table-header-group;\s*\}/.test(html), '打印时表头应重复');
  assert.ok(/@media print[\s\S]*\.no-print\s*\{[\s\S]*display:\s*none/.test(html), '打印时应隐藏 .no-print');
  // 打印按钮位于 .no-print 容器内
  assert.ok(/class="header-actions no-print"/.test(html));
});

test('无外部资源：无 http(s) 链接、无外链 CSS/JS、图片均为 data URL', () => {
  const html = build();
  assert.ok(!html.includes('http://'), '不得出现 http://');
  assert.ok(!html.includes('https://'), '不得出现 https://');
  assert.ok(!html.includes('<link rel="stylesheet"'), '不得出现外链样式表');
  assert.ok(!/src="http/.test(html), '不得出现外链 src');
  assert.ok(!html.includes('@import'), '不得出现 CSS @import');
  assert.ok(!/<link\b/.test(html), '不得出现 <link> 标签');
  // 所有 img 的 src 都必须是 data URL
  const srcs = [...html.matchAll(/<img\b[^>]*\ssrc="([^"]*)"/g)].map((m) => m[1]);
  assert.ok(srcs.length >= 4, `应有地图 + 3 张照片，实际 ${srcs.length}`);
  for (const src of srcs) {
    assert.ok(src.startsWith('data:image/'), `img src 必须是 data URL，实际：${src.slice(0, 40)}`);
  }
});

test('异常输入健壮性：{} / null / undefined / 非数组 pointPhotos 都不抛错', () => {
  for (const input of [{}, null, undefined, { session: null }, { session: 'oops' }, { session: {} }]) {
    let html;
    assert.doesNotThrow(() => {
      html = generateReportHTML(input);
    }, `输入 ${JSON.stringify(input)} 不应抛错`);
    assert.equal(typeof html, 'string');
    assert.ok(html.includes('<html lang="zh-CN">'));
    assert.ok(html.includes('无地图'));
    assert.ok(html.includes('无自动巡检照片'));
  }
  // pointPhotos 非数组
  for (const bad of ['x', 42, {}, null, undefined]) {
    assert.doesNotThrow(() =>
      generateReportHTML({ session: makeSession(), mapImageDataUrl: PNG_DATA_URL, pointPhotos: bad }),
    );
  }
  // 数组里混入 null / 非对象元素
  const html = generateReportHTML({
    session: makeSession(),
    pointPhotos: [null, 'x', { pointId: 'p1' }, { pointId: 'p2', dataUrl: JPG_2, status: 'normal' }],
  });
  assert.ok(html.includes('照片缩略图'));
  assert.ok(html.includes(JPG_2));
});

test('异常输入：mission 字段类型错误不崩溃，时间缺失显示 —', () => {
  const html = generateReportHTML({
    session: { id: 'x', mission: { startedAt: {}, endedAt: 0, totalMeters: 'abc', legs: 'nope' }, points: 'nope' },
    pointPhotos: [],
    generatedAt: undefined,
  });
  assert.ok(html.includes('<html lang="zh-CN">'));
  assert.ok(html.includes('0.0 米'), '非法 totalMeters 应降级为 0.0 米');
  // 开始时间不可用时无法计算持续时长，降级为「—」而不是崩溃
  assert.ok(html.includes('<th scope="row">持续时长</th><td>—</td>'), '无效起止时间应降级为 —');
});

test('输出稳定可打印：同一输入两次生成完全一致（无随机数/时间戳）', () => {
  const a = build();
  const b = build();
  assert.equal(a, b);
});

test('单文件、纯字符串：不返回 Promise/Buffer，不写文件', () => {
  const html = build();
  assert.equal(typeof html, 'string');
  assert.ok(html.length > 2000, '报告应有实质内容');
  assert.ok(html.includes('<!DOCTYPE html>'));
});

// 示例报告（/tmp/report_sample.html）由交付时手动执行的一次性 node -e 命令生成，
// 常规测试不写文件，保持纯内存、可重复执行。

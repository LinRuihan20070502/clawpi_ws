// lib/report.mjs —— 单文件可打印巡检报告生成（design 5.10）
//
// 契约（CONTRACT.md 第 5 节）：
//   generateReportHTML({session, mapImageDataUrl, pointPhotos, generatedAt, siteTitle}) -> string
//
// 设计要点：
//   - 纯字符串拼装：不读文件、不写文件、不发网络请求，落盘由调用方负责。
//   - 零外部资源：样式全部内联在 <style>，图片全部 data URL，报告可单独复制/打印。
//   - 全部用户输入（点位 label/note、地图名、站点名、会话 ID、时间文本）经 escapeHtml 转义。
//   - 输入安全降级：session/mission/points/photos/generatedAt 任意缺失或类型错误都不抛错。
//   - 时间按 ISO 字面显示（session 里的时间由 isoNow() 带本地偏移写入），不做时区换算，
//     避免服务器与现场时区不一致时把巡检时间显示错。

const DEFAULT_SITE_TITLE = 'ClawPi 巡检报告';
const SYSTEM_NAME = 'ClawPi 巡检系统';
const EMPTY_CELL = '—';

/** 状态值 -> 中文显示（design 5.10：复核后只有正常/异常，未复核为待检） */
const STATUS_TEXT = Object.freeze({
  normal: '正常',
  abnormal: '异常',
  pending: '待检',
});

// 全部样式内联，屏幕与打印共用；不引用任何外部 CSS/字体/图片。
const STYLE_TEXT = `:root {
  color-scheme: light;
}
* {
  box-sizing: border-box;
}
body {
  margin: 0;
  padding: 0;
  background: #eceff3;
  color: #1f2328;
  font-family: -apple-system, "Noto Sans CJK SC", "Microsoft YaHei", sans-serif;
  font-size: 14px;
  line-height: 1.6;
  -webkit-font-smoothing: antialiased;
}
.page {
  width: 100%;
  max-width: 210mm;
  margin: 6mm auto;
  padding: 10mm 10mm 12mm;
  background: #ffffff;
  border: 1px solid #d8dee4;
  border-radius: 8px;
  box-shadow: 0 2px 12px rgba(31, 35, 40, 0.08);
}

/* ===== 标题区：深色标题 + 系统名 + 会话 ID ===== */
.report-header {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 4mm;
  padding: 5mm 6mm;
  background: #1f2d3d;
  color: #f7f9fb;
  border-radius: 6px;
}
.header-main {
  min-width: 0;
}
.report-title {
  margin: 0 0 2mm;
  font-size: 22px;
  font-weight: 700;
  letter-spacing: 0.5px;
}
.header-sub {
  margin: 0;
  font-size: 13px;
  color: #cfd8e3;
}
.system-name {
  font-weight: 600;
  color: #ffffff;
}
.session-id {
  font-family: "SFMono-Regular", Consolas, "Liberation Mono", monospace;
  color: #ffffff;
}
.print-button {
  padding: 6px 16px;
  font: inherit;
  font-size: 13px;
  color: #1f2d3d;
  background: #f7f9fb;
  border: 1px solid #f7f9fb;
  border-radius: 4px;
  cursor: pointer;
}
.print-button:hover {
  background: #e3e9f0;
}
.print-hint {
  margin: 3mm 0 0;
  font-size: 12px;
  color: #6b7684;
}

/* ===== 分区标题 ===== */
.report-body {
  margin-top: 6mm;
}
.section {
  margin: 0 0 7mm;
}
.section:last-child {
  margin-bottom: 0;
}
.section > h2 {
  margin: 0 0 3mm;
  padding: 0 0 1.5mm;
  font-size: 16px;
  font-weight: 700;
  color: #16222e;
  border-bottom: 2px solid #1f2d3d;
  page-break-after: avoid;
  break-after: avoid;
}

/* ===== 巡检时间（键值表） ===== */
.meta-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 14px;
}
.meta-table th,
.meta-table td {
  padding: 6px 10px;
  border: 1px solid #d8dee4;
  text-align: left;
  vertical-align: top;
}
.meta-table th {
  width: 30mm;
  background: #f3f5f8;
  color: #3a4654;
  font-weight: 600;
  white-space: nowrap;
}

/* ===== 地图：宽度最大化适配 A4 版心 ===== */
.map-figure {
  margin: 0;
  text-align: center;
  page-break-inside: avoid;
}
.map-image {
  display: block;
  width: auto;
  max-width: 100%;
  height: auto;
  margin: 0 auto;
  border: 1px solid #d8dee4;
  border-radius: 4px;
}
.map-caption {
  margin: 2mm 0 0;
  font-size: 12px;
  color: #5b6875;
}

/* ===== 自动巡检照片及状态表 ===== */
.photo-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
  table-layout: auto;
}
.photo-table .col-index {
  width: 10mm;
}
.photo-table .col-label {
  width: 30mm;
}
.photo-table .col-photo {
  width: 45mm;
}
.photo-table .col-status {
  width: 19mm;
}
.photo-table .col-time {
  width: 33mm;
}
/* 表头按 thead 分组渲染：分页时表头在每页重复，不会错位（design 5.10 打印要求） */
.photo-table thead {
  display: table-header-group;
}
/* 表格行不跨页拆断 */
.photo-table tr {
  page-break-inside: avoid;
}
.photo-table thead th {
  padding: 6px 8px;
  background: #eef1f5;
  color: #24313f;
  font-weight: 600;
  text-align: left;
  white-space: nowrap;
  border: 1px solid #cfd6dd;
}
.photo-table td {
  padding: 6px 8px;
  border: 1px solid #d8dee4;
  vertical-align: middle;
  word-break: break-word;
  overflow-wrap: anywhere;
}
.photo-table tbody tr:nth-child(even) {
  background: #f8fafc;
}
.photo-thumb {
  display: block;
  width: auto;
  max-width: 160px;
  height: auto;
  border: 1px solid #d8dee4;
  border-radius: 3px;
}
.point-name {
  font-weight: 600;
  color: #1f2d3d;
}
.cell-sub {
  margin-top: 1mm;
  font-size: 11px;
  color: #7a8794;
}

/* 状态徽章：正常=绿 / 异常=红 / 待检=灰 */
.badge {
  display: inline-block;
  padding: 1px 8px;
  border: 1px solid transparent;
  border-radius: 10px;
  font-size: 12px;
  line-height: 1.7;
  white-space: nowrap;
}
.badge-normal {
  background: #e6f4ea;
  color: #1a7f37;
  border-color: #b7e1c1;
}
.badge-abnormal {
  background: #fdecea;
  color: #b42318;
  border-color: #f5c2bd;
}
.badge-pending {
  background: #f1f3f4;
  color: #5f6368;
  border-color: #dcdfe3;
}

/* ===== 汇总统计 ===== */
.stats {
  display: flex;
  flex-wrap: wrap;
  gap: 3mm;
  page-break-inside: avoid;
}
.stat {
  flex: 1 1 30mm;
  min-width: 28mm;
  padding: 3mm 4mm;
  background: #fbfcfd;
  border: 1px solid #d8dee4;
  border-radius: 4px;
}
.stat-value {
  font-size: 20px;
  font-weight: 700;
  color: #16222e;
}
.stat-label {
  margin-top: 1mm;
  font-size: 12px;
  color: #5b6875;
}
.stat-normal .stat-value {
  color: #1a7f37;
}
.stat-abnormal .stat-value {
  color: #b42318;
}
.stat-pending .stat-value {
  color: #5f6368;
}

/* ===== 空状态 ===== */
.empty {
  margin: 0;
  padding: 6mm;
  text-align: center;
  color: #6b7684;
  background: #f8fafc;
  border: 1px dashed #cfd6dd;
  border-radius: 4px;
}

/* ===== 页脚 ===== */
.report-footer {
  margin-top: 7mm;
  padding-top: 3mm;
  border-top: 1px solid #d8dee4;
  font-size: 12px;
  color: #6b7684;
}

/* ===== 打印样式（design 5.10：A4 纸、12mm 页边距、表格行不拆断、表头重复） ===== */
@page { size: A4; margin: 12mm; }

@media print {
  body {
    background: #ffffff;
    color: #000000;
    font-size: 11pt;
  }
  .page {
    max-width: none;
    margin: 0;
    padding: 0;
    background: transparent;
    border: 0;
    border-radius: 0;
    box-shadow: none;
  }
  /* 深色标题在打印时改为白底黑字：多数打印机默认不打印背景色，否则标题会“消失” */
  .report-header {
    padding: 0 0 3mm;
    background: #ffffff;
    color: #000000;
    border-bottom: 2px solid #000000;
    border-radius: 0;
  }
  .report-title {
    font-size: 18pt;
    color: #000000;
  }
  .header-sub,
  .system-name,
  .session-id {
    color: #000000;
  }
  /* 屏幕提示文字（打印按钮、操作说明）打印时隐藏 */
  .no-print {
    display: none !important;
  }
  /* 表头每页重复，不因分页错位 */
  thead { display: table-header-group; }
  /* 表格行不允许跨页拆断 */
  tr { page-break-inside: avoid; break-inside: avoid; }
  .photo-thumb {
    max-width: 160px;
  }
  .badge,
  .photo-table thead th,
  .meta-table th {
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }
}
`;

/**
 * HTML 转义：文本节点与属性值都走这里（design 5.10 第 6 条）。
 * 非字符串输入按 String() 处理；null/undefined 视为空串。
 */
export function escapeHtml(value) {
  const text = value === null || value === undefined ? '' : String(value);
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** 取第一个非空文本值（字符串去空白判断，数字转字符串），用于字段降级链。 */
function firstText(...values) {
  for (const value of values) {
    if (value instanceof Date) {
      if (!Number.isNaN(value.getTime())) return formatLocalDate(value);
      continue;
    }
    if (typeof value === 'string' && value.trim() !== '') return value;
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return '';
}

/** 状态归一化：只认 normal/abnormal（大小写不敏感），其它（含缺失/未知）一律按待检显示。 */
function normalizeStatus(raw) {
  const text = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return text === 'normal' || text === 'abnormal' ? text : 'pending';
}

/**
 * 只接受内联图片 data URL（data:image/...）。
 * 传入 http(s) 外链、javascript: 伪协议或普通路径都按“无图”处理，
 * 保证报告永远不依赖外部资源（design 5.10）。
 */
function safeDataUrl(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return /^data:image\/[a-z0-9.+-]+[;,]/i.test(text) ? text : null;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

/** 按本地时区格式化 Date。 */
function formatLocalDate(date) {
  return (
    `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ` +
    `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
  );
}

/**
 * 转成中文可读时间 `2026-12-20 15:30:00`。
 * ISO 字符串保留字面本地时间（不按服务器时区换算）；无法解析返回 null。
 */
function formatDateTime(value) {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : formatLocalDate(value);
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : formatLocalDate(date);
  }
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text) return null;
  const matched = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?/.exec(text);
  if (matched) {
    return `${matched[1]}-${matched[2]}-${matched[3]} ${matched[4]}:${matched[5]}:${matched[6] || '00'}`;
  }
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? formatLocalDate(new Date(parsed)) : null;
}

/** 转毫秒时间戳；失败返回 null。 */
function toEpoch(value) {
  if (value instanceof Date) {
    const t = value.getTime();
    return Number.isNaN(t) ? null : t;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const t = Date.parse(value);
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

/** 持续时间的人类可读格式，例如「12 分 34 秒」「1 小时 2 分 5 秒」。 */
function formatDuration(ms) {
  const safeMs = Number.isFinite(ms) && ms > 0 ? ms : 0;
  const totalSeconds = Math.round(safeMs / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const parts = [];
  if (hours > 0) parts.push(`${hours} 小时`);
  if (minutes > 0) parts.push(`${minutes} 分`);
  if (seconds > 0 || parts.length === 0) parts.push(`${seconds} 秒`);
  return parts.join(' ');
}

/** 起止时间差（毫秒）；任一无法解析返回 null。 */
function durationBetween(startValue, endValue) {
  const start = toEpoch(startValue);
  const end = toEpoch(endValue);
  if (start === null || end === null) return null;
  return Math.max(0, end - start);
}

/** 选择第一个可用的日期输入（Date / ISO 字符串 / 时间戳）。 */
function pickDateValue(...values) {
  for (const value of values) {
    if (value instanceof Date || typeof value === 'number') {
      if (toEpoch(value) !== null) return value;
    } else if (typeof value === 'string' && value.trim() !== '' && toEpoch(value) !== null) {
      return value;
    }
  }
  return null;
}

/** 巡检总里程：优先 mission.totalMeters，缺失时退化为 legs 求和。 */
function totalMetersOf(mission) {
  const direct = Number(mission.totalMeters);
  if (mission.totalMeters !== null && mission.totalMeters !== undefined && Number.isFinite(direct)) {
    return direct;
  }
  if (Array.isArray(mission.legs)) {
    let sum = 0;
    let found = false;
    for (const leg of mission.legs) {
      const meters = Number(leg && leg.meters);
      if (leg && leg.meters !== null && leg.meters !== undefined && Number.isFinite(meters)) {
        sum += meters;
        found = true;
      }
    }
    if (found) return sum;
  }
  return 0;
}

/** 统计三态数量（输入对象数组）。 */
function countStatuses(items) {
  const counts = { normal: 0, abnormal: 0, pending: 0 };
  for (const item of items) {
    counts[normalizeStatus(item && item.status)] += 1;
  }
  return counts;
}

/** 地图说明文字（地图名属用户输入，调用处统一转义）。 */
function mapCaption(map) {
  if (!map) return '巡检地图';
  const name = firstText(map.name);
  const width = Number(map.width);
  const height = Number(map.height);
  const resolution = Number(map.resolution);
  const parts = [];
  if (name) parts.push(name);
  if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
    parts.push(`${width} × ${height} 格`);
  }
  if (Number.isFinite(resolution) && resolution > 0) {
    parts.push(`分辨率 ${resolution} 米/格`);
  }
  return parts.join('，');
}

/** 标题区：站点名 + 系统名 + 会话 ID + 打印按钮（design 5.10）。 */
function renderHeader(title, sessionId) {
  return [
    '<header class="report-header">',
    '  <div class="header-main">',
    `    <h1 class="report-title">${escapeHtml(title)}</h1>`,
    '    <p class="header-sub">',
    `      <span class="system-name">${escapeHtml(SYSTEM_NAME)}</span>`,
    '      <span class="header-dot" aria-hidden="true"> · </span>',
    `      <span>会话 ID：<span class="session-id">${escapeHtml(sessionId)}</span></span>`,
    '    </p>',
    '  </div>',
    '  <div class="header-actions no-print">',
    '    <button type="button" class="print-button" onclick="window.print()">打印本页</button>',
    '  </div>',
    '</header>',
  ].join('\n');
}

/** 巡检时间区：开始、结束、持续时长。 */
function renderTimeSection(started, ended, duration) {
  return [
    '<section class="section">',
    '  <h2>巡检时间</h2>',
    '  <table class="meta-table">',
    '    <tbody>',
    `      <tr><th scope="row">开始时间</th><td>${escapeHtml(started)}</td></tr>`,
    `      <tr><th scope="row">结束时间</th><td>${escapeHtml(ended)}</td></tr>`,
    `      <tr><th scope="row">持续时长</th><td>${escapeHtml(duration)}</td></tr>`,
    '    </tbody>',
    '  </table>',
    '</section>',
  ].join('\n');
}

/** 地图区：data URL 图片最大化适配 A4；无图时显示“无地图”。 */
function renderMapSection(mapDataUrl, map) {
  const lines = ['<section class="section">', '  <h2>巡检地图</h2>'];
  if (mapDataUrl) {
    const caption = mapCaption(map);
    lines.push('  <figure class="map-figure">');
    lines.push(`    <img src="${escapeHtml(mapDataUrl)}" class="map-image" alt="巡检地图">`);
    if (caption) lines.push(`    <figcaption class="map-caption">${escapeHtml(caption)}</figcaption>`);
    lines.push('  </figure>');
  } else {
    lines.push('  <p class="empty">无地图</p>');
  }
  lines.push('</section>');
  return lines.join('\n');
}

/** 自动巡检照片及状态表：序号、点位名称、照片缩略图、状态、抓拍时间、备注。 */
function renderPhotoSection(rows) {
  const lines = ['<section class="section">', '  <h2>自动巡检照片及状态</h2>'];
  if (rows.length === 0) {
    lines.push('  <p class="empty">无自动巡检照片</p>');
    lines.push('</section>');
    return lines.join('\n');
  }
  lines.push('  <table class="photo-table">');
  lines.push('    <colgroup>');
  lines.push('      <col class="col-index">', '      <col class="col-label">', '      <col class="col-photo">');
  lines.push('      <col class="col-status">', '      <col class="col-time">', '      <col class="col-note">');
  lines.push('    </colgroup>');
  lines.push('    <thead>');
  lines.push(
    '      <tr><th>序号</th><th>点位名称</th><th>照片缩略图</th><th>状态</th><th>抓拍时间</th><th>备注</th></tr>',
  );
  lines.push('    </thead>');
  lines.push('    <tbody>');
  for (const row of rows) {
    const statusText = STATUS_TEXT[row.status];
    const badge = `<span class="badge badge-${row.status}">${statusText}</span>`;
    const thumb = row.dataUrl
      ? `<img src="${escapeHtml(row.dataUrl)}" class="photo-thumb" alt="点位 ${escapeHtml(row.index)} 抓拍照片">`
      : '<span class="cell-sub">无照片</span>';
    const pointIdLine =
      row.pointId && row.pointId !== row.label
        ? `<div class="cell-sub">${escapeHtml(row.pointId)}</div>`
        : '';
    const noteCell = row.note ? escapeHtml(row.note) : EMPTY_CELL;
    lines.push(
      '      <tr>' +
        `<td>${row.index}</td>` +
        `<td><div class="point-name">${escapeHtml(row.label)}</div>${pointIdLine}</td>` +
        `<td>${thumb}</td>` +
        `<td>${badge}</td>` +
        `<td>${escapeHtml(row.capturedAt)}</td>` +
        `<td>${noteCell}</td>` +
        '</tr>',
    );
  }
  lines.push('    </tbody>');
  lines.push('  </table>');
  lines.push('</section>');
  return lines.join('\n');
}

/** 汇总统计：总点数 / 正常 / 异常 / 待检 / 巡检总里程。 */
function renderStatsSection(stats) {
  const lines = ['<section class="section">', '  <h2>汇总统计</h2>', '  <div class="stats">'];
  for (const stat of stats) {
    const cls = stat.cls ? ` ${stat.cls}` : '';
    lines.push(
      `    <div class="stat${cls}">` +
        `<div class="stat-value">${escapeHtml(stat.value)}</div>` +
        `<div class="stat-label">${escapeHtml(stat.label)}</div>` +
        '</div>',
    );
  }
  lines.push('  </div>', '</section>');
  return lines.join('\n');
}

/** 把点列表与照片列表合成报告行（pointPhotos 是主数据，缺失字段回落到 session.points）。 */
function buildRows(photos, pointById) {
  const rows = [];
  photos.forEach((entry, index) => {
    const pointId = entry.pointId === null || entry.pointId === undefined ? '' : String(entry.pointId);
    const point = pointId ? pointById.get(pointId) : undefined;
    const label = firstText(entry.label, point && point.label) || `点位 ${index + 1}`;
    const note = firstText(entry.note, point && point.note);
    rows.push({
      index: index + 1,
      pointId,
      label,
      note,
      status: normalizeStatus(firstText(entry.status, point && point.status)),
      capturedAt: formatDateTime(entry.capturedAt) || EMPTY_CELL,
      dataUrl: safeDataUrl(entry.dataUrl),
    });
  });
  return rows;
}

/**
 * 生成完整可打印巡检报告 HTML（design 5.10）。
 *
 * @param {object|undefined|null} options
 * @param {object|null} options.session        Session（含 mission/points/photos），可缺失
 * @param {string|null} options.mapImageDataUrl 地图 PNG 的 data URL，null 表示无地图
 * @param {Array} options.pointPhotos          [{pointId,photoId,dataUrl,capturedAt,status,label,note}]
 * @param {string|Date} options.generatedAt    报告生成时间（ISO，缺省用当前时间）
 * @param {string} options.siteTitle           站点标题，默认「ClawPi 巡检报告」
 * @returns {string} 完整 HTML 文档
 */
export function generateReportHTML(options) {
  const opts = options && typeof options === 'object' ? options : {};
  const session = opts.session && typeof opts.session === 'object' ? opts.session : {};
  const mission = session.mission && typeof session.mission === 'object' ? session.mission : {};
  const map = session.map && typeof session.map === 'object' ? session.map : null;
  const points = Array.isArray(session.points)
    ? session.points.filter((point) => point && typeof point === 'object')
    : [];
  const photos = Array.isArray(opts.pointPhotos)
    ? opts.pointPhotos.filter((photo) => photo && typeof photo === 'object')
    : [];

  const pointById = new Map();
  for (const point of points) {
    if (point.id !== null && point.id !== undefined) pointById.set(String(point.id), point);
  }

  const title = firstText(opts.siteTitle) || DEFAULT_SITE_TITLE;
  const sessionId = firstText(session.id) || EMPTY_CELL;

  // 巡检时间：mission 优先，缺失回落到 session.createdAt / generatedAt（design 5.10）
  const startSource = pickDateValue(mission.startedAt, session.createdAt);
  const endSource = pickDateValue(mission.endedAt, opts.generatedAt);
  const startedDisplay = formatDateTime(startSource) || EMPTY_CELL;
  const endedDisplay = formatDateTime(endSource) || EMPTY_CELL;
  const durationMs = durationBetween(startSource, endSource);
  const durationDisplay = durationMs === null ? EMPTY_CELL : formatDuration(durationMs);
  const generatedDisplay = formatDateTime(opts.generatedAt) || formatDateTime(new Date());

  const rows = buildRows(photos, pointById);

  // 汇总统计：以 session.points 为准；没有点列表时退化为照片行统计
  const counts = countStatuses(points.length > 0 ? points : rows);
  const totalPoints = points.length > 0 ? points.length : rows.length;
  const meters = totalMetersOf(mission);
  const stats = [
    { label: '总点数', value: String(totalPoints) },
    { label: '正常', value: String(counts.normal), cls: 'stat-normal' },
    { label: '异常', value: String(counts.abnormal), cls: 'stat-abnormal' },
    { label: '待检', value: String(counts.pending), cls: 'stat-pending' },
    { label: '巡检总里程', value: `${meters.toFixed(1)} 米` },
  ];

  return [
    '<!DOCTYPE html>',
    '<html lang="zh-CN">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(title)}</title>`,
    '<style>',
    STYLE_TEXT + '</style>',
    '</head>',
    '<body>',
    '<div class="page">',
    renderHeader(title, sessionId),
    '<p class="print-hint no-print">提示：点击右上角「打印本页」按钮（或按 Ctrl/⌘ + P）可打印或另存为 PDF；打印时本提示与按钮会自动隐藏。</p>',
    '<main class="report-body">',
    renderTimeSection(startedDisplay, endedDisplay, durationDisplay),
    renderMapSection(safeDataUrl(opts.mapImageDataUrl), map),
    renderPhotoSection(rows),
    renderStatsSection(stats),
    '</main>',
    `<footer class="report-footer">报告生成时间：${escapeHtml(generatedDisplay || EMPTY_CELL)} ｜ ` +
      `本报告由 ${escapeHtml(SYSTEM_NAME)} 自动生成，可单独复制或打印。</footer>`,
    '</div>',
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

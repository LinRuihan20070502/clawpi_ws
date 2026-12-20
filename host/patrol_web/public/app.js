// ClawPi 巡检上位机前端（design 6）。
//
// 设计约束：
//  - 原生 JS（ES module），无构建、无依赖、无 CDN，只保证 Firefox。
//  - 状态唯一来源：SSE `/api/events` 的 state 事件 + 主动 GET /api/state 兜底。
//  - 键盘用“按下/松开”状态机，10 Hz 上传 teleop/gimbal 输入；
//    blur / visibilitychange / SSE 断开时立刻归零（design 5.6）。
//  - 所有失败都在界面给出中文可读提示，不静默吞掉（design 6.6）。

const API = '/api';
const INPUT_HZ = 10; // design 5.6：前端 10 Hz 上报输入状态

// ---------------------------------------------------------------------------
// 全局状态
// ---------------------------------------------------------------------------

const store = {
  state: null,           // GET /api/state 的完整响应
  config: null,
  map: null,             // {width,height,resolution,origin,data[]}
  mapVersion: null,
  mapCanvas: null,       // 离线渲染的栅格位图（缓存）
  mapCanvasKey: '',
  points: [],
  selectedPointId: null,
  order: [],             // 自动巡检顺序（pointId 数组）
  route: null,           // /api/auto/check 的结果
  phase: 'boot',
  videoOn: false,
  logLines: [],
  activeTab: 'points',
  view: { scale: 1, offsetX: 0, offsetY: 0, fitted: false },
  drag: null,
  busy: 0,
};

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
    else if (v === true) node.setAttribute(k, '');
    else node.setAttribute(k, v);
  }
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    node.append(typeof c === 'string' ? document.createTextNode(c) : c);
  }
  return node;
}

const fmt = (n, digits = 2) => (Number.isFinite(n) ? n.toFixed(digits) : '—');
const rad2deg = (r) => (Number.isFinite(r) ? (r * 180) / Math.PI : NaN);

function fmtTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const p = (x) => String(x).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function fmtDateTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} `
    + `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

const STATUS_TEXT = { normal: '正常', abnormal: '异常', pending: '待检' };
const PHASE_TEXT = {
  idle: '空闲', mapping: '建图中', localizing: '定位中', ready: '就绪',
  patrolling: '巡检中', review: '复核中', finished: '已结束', archived: '已归档',
};
const MODE_TEXT = { 'manual-mark': '模式1 建图标点', 'manual-free': '模式2 自由建图' };
const LEVEL_TEXT = { ready: '就绪', warning: '警告', insufficient: '不足' };
const MISSION_TEXT = {
  idle: '空闲', running: '巡检中', waiting_photo: '等待拍照', returning: '返航中',
  finished: '已完成', aborted: '已中止', error: '出错',
};

// ---------------------------------------------------------------------------
// Toast / Modal
// ---------------------------------------------------------------------------

const TOAST_MAX = 3;

function toast(message, kind = 'info', timeoutMs = 4200) {
  const box = $('#toasts');
  const node = el('div', { class: `toast ${kind}` },
    el('span', { class: 't-msg', text: message }),
    el('button', { class: 't-close', text: '✕', onclick: () => node.remove() }));
  box.append(node);
  // 巡检过程中提示会连续到达，堆积起来会盖住右侧控制面板，只保留最近几条。
  while (box.children.length > TOAST_MAX) box.firstElementChild.remove();
  if (timeoutMs > 0) setTimeout(() => node.remove(), timeoutMs);
  return node;
}

function toastError(err, prefix = '') {
  const base = err?.message ?? String(err);
  const msg = err?.detail ? `${base}（${err.detail}）` : base;
  toast(prefix ? `${prefix}：${msg}` : msg, 'error', 6500);
}

let modalResolve = null;

function modal({ title, text = '', extra = null, okText = '确定', cancelText = '取消', showCancel = true }) {
  $('#modalTitle').textContent = title;
  $('#modalText').textContent = text;
  const box = $('#modalExtra');
  box.replaceChildren();
  if (extra) box.append(extra);
  $('#modalOk').textContent = okText;
  $('#modalCancel').textContent = cancelText;
  $('#modalCancel').classList.toggle('hidden', !showCancel);
  $('#modal').classList.remove('hidden');
  return new Promise((resolve) => { modalResolve = resolve; });
}

function closeModal(result) {
  $('#modal').classList.add('hidden');
  const fn = modalResolve;
  modalResolve = null;
  if (fn) fn(result);
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

class ApiError extends Error {
  constructor(status, message, detail = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.detail = detail;
  }
}

async function api(method, path, body) {
  const opts = { method, headers: {} };
  if (body !== undefined) {
    opts.headers['content-type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(API + path, opts);
  } catch (err) {
    throw new ApiError(0, `网络请求失败：${err.message}`);
  }
  const ctype = res.headers.get('content-type') ?? '';
  if (!ctype.includes('application/json')) {
    if (!res.ok) throw new ApiError(res.status, `HTTP ${res.status}`);
    return null;
  }
  let payload;
  try {
    payload = await res.json();
  } catch {
    throw new ApiError(res.status, '响应不是合法 JSON');
  }
  if (!res.ok) {
    const e = payload?.error ?? {};
    throw new ApiError(res.status, e.message ?? `HTTP ${res.status}`, e.detail ?? null);
  }
  return payload;
}

async function busyRun(fn) {
  store.busy += 1;
  syncButtons();
  try {
    return await fn();
  } catch (err) {
    toastError(err);
    return undefined;
  } finally {
    store.busy -= 1;
    syncButtons();
  }
}

// ---------------------------------------------------------------------------
// SSE
// ---------------------------------------------------------------------------

let sse = null;
let backendOk = false;
let sseFailures = 0;

function parseEvent(ev) {
  try {
    return JSON.parse(ev.data);
  } catch {
    return null;
  }
}

function setBackend(ok) {
  if (backendOk === ok) return;
  backendOk = ok;
  const node = $('#connBackend');
  node.classList.toggle('ok', ok);
  node.classList.toggle('bad', !ok);
  node.title = ok ? '后端已连接' : '后端连接中断';
}

function connectSSE() {
  if (sse) {
    try {
      sse.close();
    } catch { /* ignore */ }
    sse = null;
  }
  const es = new EventSource(`${API}/events`);
  sse = es;

  es.addEventListener('open', () => {
    sseFailures = 0;
    setBackend(true);
  });

  es.addEventListener('hello', (ev) => {
    setBackend(true);
    applyState(parseEvent(ev)?.state);
    void refreshMap();
  });

  es.addEventListener('state', (ev) => {
    setBackend(true);
    applyState(parseEvent(ev)?.state);
  });

  es.addEventListener('map', (ev) => {
    const meta = parseEvent(ev);
    if (meta?.version !== undefined) store.mapVersion = meta.version;
    void refreshMap();
  });

  es.addEventListener('photo', (ev) => {
    const photo = parseEvent(ev)?.photo;
    if (photo?.type === 'auto') toast(`点位 ${photo.pointId ?? '?'} 已抓拍`, 'ok', 2500);
    renderReview();
  });

  es.addEventListener('error', (ev) => {
    const data = parseEvent(ev);
    if (data?.message) {
      const text = data.detail ? `${data.message}（${data.detail}）` : data.message;
      pushLog({ level: 'error', message: text, at: new Date().toISOString() });
      toast(text, 'error', 6000);
    }
  });

  es.addEventListener('log', (ev) => {
    const data = parseEvent(ev);
    if (data) pushLog(data);
  });

  // EventSource 的连接错误也会触发 'error'（无 data）；浏览器会自动重连
  es.onerror = () => {
    setBackend(false);
    sseFailures += 1;
    if (sseFailures === 1) {
      pushLog({ level: 'warn', message: 'SSE 连接中断，正在自动重连…', at: new Date().toISOString() });
    }
    emergencyZero();
  };
}

// ---------------------------------------------------------------------------
// 状态应用与渲染
// ---------------------------------------------------------------------------

function applyState(state) {
  if (!state) return;
  store.state = state;
  store.points = state.session?.points ?? [];
  if (state.session?.phase) store.phase = state.session.phase;

  // 巡检顺序：任务里带了 route 就同步过来
  const missionRoute = state.session?.mission?.route;
  if (Array.isArray(missionRoute) && missionRoute.length > 0) {
    store.order = missionRoute.slice();
  } else if (!state.session?.mission) {
    store.order = store.order.filter((id) => store.points.some((p) => p.id === id));
  }

  // 选中的点被删掉时清空选择
  if (store.selectedPointId && !store.points.some((p) => p.id === store.selectedPointId)) {
    store.selectedPointId = null;
  }

  renderAll();
}

function renderAll() {
  renderTopbar();
  renderSession();
  renderControl();
  renderQuality();
  renderAuto();
  renderPoints();
  renderReview();
  renderOrder();
  renderReport();
  syncButtons();
  drawMap();
}

function renderTopbar() {
  const st = store.state;
  if (!st) return;
  $('#version').textContent = `v${st.version}`;
  $('#mockBadge').classList.toggle('hidden', !st.mock);
  $('#clock').textContent = fmtTime(st.serverTime);

  const rbState = st.connection?.rosbridge ?? 'disconnected';
  const rb = $('#connRosbridge');
  rb.classList.toggle('ok', rbState === 'connected');
  rb.classList.toggle('warn', rbState === 'connecting');
  rb.classList.toggle('bad', rbState === 'disconnected');
  rb.title = rbState === 'connected' ? 'rosbridge 已连接'
    : rbState === 'connecting' ? 'rosbridge 连接中…' : 'rosbridge 未连接';

  const vdState = st.connection?.video ?? 'unknown';
  const vd = $('#connVideo');
  vd.classList.toggle('ok', vdState === 'ok');
  vd.classList.toggle('bad', vdState === 'error');
  vd.title = vdState === 'ok' ? '图传可用' : vdState === 'error' ? '图传不可用' : '图传状态未知';

  const ses = st.session;
  $('#chipSession').textContent = ses
    ? `${ses.id} · ${PHASE_TEXT[ses.phase] ?? ses.phase}`
    : '无会话';

  const vm = st.vehicle?.mode;
  $('#chipVehicleMode').textContent = vm
    ? `车辆 ${vm === 'mapping' ? '建图' : vm === 'navigation' ? '导航' : vm}`
    : '车辆 —';

  const q = st.quality;
  const badge = $('#qualityBadge');
  badge.classList.remove('ready', 'warning', 'insufficient');
  if (q) {
    badge.classList.add(q.level);
    badge.textContent = `质量 ${LEVEL_TEXT[q.level] ?? q.level}`;
    badge.title = [...(q.blocking ?? []), ...(q.warnings ?? [])].join('\n') || '全部指标通过';
  } else {
    badge.textContent = '质量 —';
  }

  const pose = st.vehicle?.pose;
  $('#hudPose').textContent = pose
    ? `位姿 x ${fmt(pose.x)} y ${fmt(pose.y)} yaw ${fmt(pose.yaw)}`
    : '位姿 —';
  const g = st.vehicle?.gimbal;
  $('#hudGimbal').textContent = g
    ? `云台 ${fmt(rad2deg(g.pitch), 1)}° / ${fmt(rad2deg(g.yaw), 1)}°`
    : '云台 —';

  const meta = ses?.map;
  if (meta) {
    $('#mapMeta').textContent = `${meta.width}×${meta.height} @ ${fmt(meta.resolution, 3)} m`
      + (meta.name ? ` · ${meta.name}` : '');
  }
}

function renderSession() {
  const ses = store.state?.session;
  const hint = $('#sessionHint');
  if (!ses) {
    hint.textContent = '无进行中的会话。开始建图前请确认小车已上电并连接。';
    $('#freeModeHint').hidden = true;
    $('#btnMarkPoint').classList.remove('hidden');
    $('#btnDeletePoint').classList.remove('hidden');
    return;
  }
  const parts = [
    MODE_TEXT[ses.mode] ?? ses.mode,
    `阶段 ${PHASE_TEXT[ses.phase] ?? ses.phase}`,
    `点位 ${ses.pointCount ?? 0}`,
    `照片 ${ses.photoCount ?? 0}`,
  ];
  if (ses.map?.name) parts.push(`地图 ${ses.map.name}`);
  if (ses.archivedAt) parts.push('已归档');
  hint.textContent = parts.join(' · ');

  const freeMode = ses.mode === 'manual-free';
  $('#freeModeHint').hidden = !freeMode;
  $('#btnMarkPoint').classList.toggle('hidden', freeMode);
  $('#btnDeletePoint').classList.toggle('hidden', freeMode);
}

function renderControl() {
  const st = store.state;
  const can = st?.can ?? {};
  const missionRunning = st?.mission?.state === 'running' || st?.mission?.state === 'waiting_photo';
  $$('[data-move]').forEach((btn) => { btn.disabled = !can.teleop; });
  $$('[data-gimbal]').forEach((btn) => { btn.disabled = !can.gimbal; });
  $('#btnPhoto').disabled = !can.photo;
  $('#btnMarkPoint').disabled = !can.markPoint;
  $('#btnDeletePoint').disabled = !can.markPoint || !store.selectedPointId;
  $('#btnStopAll').disabled = false;
  if (missionRunning) {
    // 自动巡检中手动控件全部失效（design 5.6）
    $$('[data-move]').forEach((btn) => { btn.disabled = true; });
    $$('[data-gimbal]').forEach((btn) => { btn.disabled = true; });
  }
}

function renderQuality() {
  const q = store.state?.quality;
  const box = $('#qualityMetrics');
  const inline = $('#qualityInline');
  const reasons = $('#qualityReasons');
  inline.className = 'quality-inline';

  if (!q) {
    box.replaceChildren(el('p', { class: 'hint', text: '尚未评估' }));
    reasons.replaceChildren();
    inline.textContent = '';
    return;
  }
  inline.textContent = LEVEL_TEXT[q.level] ?? q.level;
  inline.classList.add(q.level);

  const rows = (q.metrics ?? []).map((m) => {
    const cls = m.pass ? 'pass' : (m.severity === 'hard' ? 'fail-hard' : 'fail-soft');
    const valueText = m.value === null || m.value === undefined
      ? '—'
      : `${typeof m.value === 'number' ? fmt(m.value, 3) : m.value}${m.unit ? ` ${m.unit}` : ''}`;
    const threshText = m.threshold === null || m.threshold === undefined
      ? ''
      : `${typeof m.threshold === 'number' ? fmt(m.threshold, 3) : m.threshold}${m.unit ?? ''}`;
    return el('div', { class: `metric ${cls}`, title: m.message || '' },
      el('span', { class: 'm-label', text: m.label }),
      el('span', { class: 'm-value', text: valueText }),
      el('span', { class: 'm-thresh', text: threshText }));
  });
  box.replaceChildren(...(rows.length ? rows : [el('p', { class: 'hint', text: '无指标' })]));

  const nodes = [];
  for (const b of q.blocking ?? []) nodes.push(el('div', { class: 'reason hard', text: `硬条件：${b}` }));
  for (const w of q.warnings ?? []) nodes.push(el('div', { class: 'reason soft', text: `警告：${w}` }));
  reasons.replaceChildren(...nodes);
}

function renderAuto() {
  const st = store.state;
  const pre = $('#precheck');
  const route = store.route;

  if (route) {
    const nodes = [];
    for (const b of route.blocking ?? []) {
      nodes.push(el('div', { class: 'check bad' }, el('span', { class: 'ic', text: '✕' }), el('span', { text: b })));
    }
    for (const w of route.warnings ?? []) {
      nodes.push(el('div', { class: 'check warn' }, el('span', { class: 'ic', text: '!' }), el('span', { text: w })));
    }
    if ((route.blocking?.length ?? 0) === 0 && (route.warnings?.length ?? 0) === 0) {
      nodes.push(el('div', { class: 'check ok' },
        el('span', { class: 'ic', text: '✓' }),
        el('span', { text: `前检查通过，${route.route?.route?.length ?? 0} 个点位，总里程 ${fmt(route.route?.totalMeters)} m` })));
    }
    if (route.route?.route?.length) {
      nodes.push(el('div', { class: 'check ok' },
        el('span', { class: 'ic', text: '→' }),
        el('span', { text: `顺序：${route.route.route.join(' → ')} → 返回起点` })));
    }
    pre.replaceChildren(...nodes);
  } else {
    pre.replaceChildren();
  }

  // 进度
  const mission = st?.mission;
  const box = $('#progressBox');
  const routeIds = st?.session?.mission?.route ?? store.order ?? [];
  if (mission && routeIds.length > 0) {
    box.classList.remove('hidden');
    const idx = Number.isFinite(mission.currentIndex) ? mission.currentIndex : 0;
    const done = mission.state === 'finished' ? routeIds.length : idx;
    const pct = Math.max(0, Math.min(100, (done / routeIds.length) * 100));
    $('#progressFill').style.width = `${pct}%`;
    const cur = routeIds[Math.min(idx, routeIds.length - 1)];
    let text = `${MISSION_TEXT[mission.state] ?? mission.state} · ${done}/${routeIds.length}`;
    if (mission.state === 'running' && cur) text += ` · 目标 ${cur}`;
    if (mission.state === 'waiting_photo') text += ' · 等待抓拍确认（可重试）';
    if (mission.error?.message) text += ` · ${mission.error.message}`;
    $('#progressText').textContent = text;
  } else {
    box.classList.add('hidden');
  }
}

function renderPoints() {
  const tbody = $('#pointsTable tbody');
  const pts = store.points;
  $('#pointCount').textContent = String(pts.length);
  $('#pointsEmpty').hidden = pts.length > 0;

  if (pts.length === 0) {
    tbody.replaceChildren();
    return;
  }
  const rows = pts.map((p, i) => {
    const tr = el('tr', {
      class: p.id === store.selectedPointId ? 'selected' : '',
      onclick: (ev) => {
        if (ev.target.closest('button') || ev.target.closest('.status-pill')) return;
        selectPoint(p.id);
      },
    },
    el('td', { text: String(i + 1) }),
    el('td', { text: p.label || p.id }),
    el('td', { class: 'coords', text: `${fmt(p.x)} / ${fmt(p.y)}` }),
    el('td', { class: 'coords', text: `${fmt(rad2deg(p.gimbalPitch), 0)}° / ${fmt(rad2deg(p.gimbalYaw), 0)}°` }),
    el('td', {}, statusPill(p)),
    el('td', { class: 'ops' },
      el('button', {
        class: 'btn small',
        text: '定位',
        title: '在地图上聚焦并选中该点',
        onclick: (ev) => {
          ev.stopPropagation();
          focusPoint(p);
        },
      }),
      ' ',
      el('button', {
        class: 'btn small',
        text: '删除',
        onclick: async (ev) => {
          ev.stopPropagation();
          await deletePoint(p.id);
        },
      })));
    return tr;
  });
  tbody.replaceChildren(...rows);
}

function statusPill(point) {
  const status = point.status ?? 'pending';
  return el('span', {
    class: `status-pill ${status}`,
    text: STATUS_TEXT[status] ?? status,
    title: '点击切换：正常 → 异常 → 待检',
    onclick: async (ev) => {
      ev.stopPropagation();
      const next = status === 'normal' ? 'abnormal' : status === 'abnormal' ? 'pending' : 'normal';
      await patchPoint(point.id, { status: next });
    },
  });
}

function renderReview() {
  const st = store.state;
  const ses = st?.session;
  const list = $('#reviewList');
  const empty = $('#reviewEmpty');
  const points = ses?.points ?? [];
  const autoPhotos = (ses?.photos ?? []).filter((p) => p.type === 'auto');
  const photoByPoint = new Map(autoPhotos.map((p) => [p.pointId, p]));
  const pending = points.filter((p) => p.status === 'pending').length;
  $('#reviewCount').textContent = String(pending);

  if (points.length === 0) {
    list.replaceChildren();
    empty.hidden = false;
    return;
  }
  empty.hidden = true;

  const nodes = points.map((p) => {
    const photo = photoByPoint.get(p.id);
    const thumb = el('div', {
      class: 'review-thumb',
      onclick: () => { if (photo) window.open(`${API}/photo/${photo.id}`, '_blank'); },
      title: photo ? '点击查看原图' : '无自动照片',
    });
    if (photo) {
      const img = el('img', { src: `${API}/photo/${photo.id}`, alt: `点位 ${p.id} 照片`, loading: 'lazy' });
      img.addEventListener('error', () => {
        thumb.replaceChildren(document.createTextNode('照片加载失败'));
      });
      thumb.append(img);
    } else {
      thumb.append(document.createTextNode('无照片'));
    }

    const noteInput = el('input', {
      class: 'review-note',
      type: 'text',
      placeholder: '备注（可选）',
      value: p.note ?? '',
    });
    noteInput.addEventListener('change', () => {
      void patchPoint(p.id, { note: noteInput.value }, { silent: true });
    });

    const actions = el('div', { class: 'review-actions' },
      el('button', {
        class: `btn small ${p.status === 'normal' ? 'active' : ''}`,
        text: '正常',
        onclick: () => patchPoint(p.id, { status: 'normal' }),
      }),
      el('button', {
        class: `btn small ${p.status === 'abnormal' ? 'active' : ''}`,
        text: '异常',
        onclick: () => patchPoint(p.id, { status: 'abnormal' }),
      }),
      el('button', {
        class: `btn small ${p.status === 'pending' ? 'active' : ''}`,
        text: '待检',
        onclick: () => patchPoint(p.id, { status: 'pending' }),
      }),
      photo
        ? el('span', { class: 'hint', text: `抓拍 ${fmtTime(photo.capturedAt)}` })
        : el('span', { class: 'hint', text: '未抓拍' }));

    return el('div', { class: `review-item ${p.status}` },
      thumb,
      el('div', { class: 'review-info' },
        el('div', { class: 'review-title' },
          el('span', { class: 'pid', text: p.id }),
          el('strong', { text: p.label || '未命名点位' }),
          statusPill(p)),
        actions,
        noteInput));
  });
  list.replaceChildren(...nodes);
}

function renderOrder() {
  const strip = $('#orderStrip');
  const ids = store.order ?? [];
  if (ids.length === 0) {
    strip.hidden = true;
    return;
  }
  strip.hidden = false;
  const mission = store.state?.mission;
  const idx = Number.isFinite(mission?.currentIndex) ? mission.currentIndex : -1;
  const items = ids.map((id, i) => {
    const cls = ['order-item'];
    if (i === idx && mission?.state === 'running') cls.push('current');
    else if (i < idx || mission?.state === 'finished') cls.push('done');
    const point = store.points.find((p) => p.id === id);
    return el('span', {
      class: cls.join(' '),
      title: point ? `${fmt(point.x)} / ${fmt(point.y)}` : id,
      onclick: () => point && focusPoint(point),
    },
    el('span', { class: 'seq', text: String(i + 1) }),
    document.createTextNode(point?.label || id));
  });
  $('#orderItems').replaceChildren(...items);
}

function renderReport() {
  const st = store.state;
  const ses = st?.session;
  const hint = $('#reportHint');
  const mission = st?.mission;
  const pending = ses?.points?.filter((p) => p.status === 'pending').length ?? 0;

  if (ses?.report) {
    hint.textContent = `报告已生成：${fmtDateTime(ses.report.generatedAt)}（可打开或打印）`;
    $('#btnOpenReport').disabled = false;
    return;
  }
  $('#btnOpenReport').disabled = true;
  if (!ses) hint.textContent = '暂无报告';
  else if (!mission || mission.state !== 'finished') hint.textContent = '自动巡检完成后可复核并生成报告';
  else if (pending > 0) hint.textContent = `还有 ${pending} 个点位待复核，全部确认后才能生成报告`;
  else hint.textContent = '全部点位已复核，可以归档并生成报告';
}

function syncButtons() {
  const st = store.state;
  const can = st?.can ?? {};
  const busy = store.busy > 0;
  const set = (id, enabled) => { $(id).disabled = busy || !enabled; };

  set('#btnStartSession', can.startSession);
  set('#btnStartFree', can.startSession);
  set('#btnFinishMap', can.finishMap);
  set('#btnEndSession', can.endSession);
  set('#btnAutoCheck', can.autoCheck);
  set('#btnAutoStart', can.autoStart);
  set('#btnAutoStop', can.autoStop);
  set('#btnGenerateReport', can.report);

  // 初始位姿：只在「定位中」提供手动设置（design 5.8：重新进入定位时须由上位机确认/设置）
  const stPhase = st?.session?.phase;
  const showPose = stPhase === 'localizing' || stPhase === 'ready';
  $('#initPoseBox').hidden = !showPose;
  set('#btnSetInitialPose', showPose && Boolean(st?.vehicle?.pose));
  set('#btnUseCurrentPose', showPose && Boolean(st?.vehicle?.pose));

  if (can.report === false) $('#btnGenerateReport').disabled = true;
  // 报告已生成时允许打开
  $('#btnOpenReport').disabled = !st?.session?.report;
}

/** 把当前位姿填进初始位姿输入框（design：「建图结束位姿作为候选」）。 */
function fillCurrentPose() {
  const pose = store.state?.vehicle?.pose;
  if (!pose) {
    toast('还没有收到车辆位姿，无法填入', 'warn');
    return;
  }
  $('#initX').value = Number(pose.x).toFixed(2);
  $('#initY').value = Number(pose.y).toFixed(2);
  $('#initYaw').value = Math.round((Number(pose.yaw) * 180) / Math.PI).toString();
}

async function setInitialPose() {
  const x = Number($('#initX').value);
  const y = Number($('#initY').value);
  const yawDeg = Number($('#initYaw').value);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(yawDeg)) {
    toast('x / y / yaw 都必须是数值', 'error');
    return;
  }
  await busyRun(async () => {
    await api('POST', '/localization/initial', { x, y, yaw: (yawDeg * Math.PI) / 180 });
    toast('初始位姿已下发，等待定位就绪', 'ok');
    pushLog({ level: 'info', message: `下发初始位姿 x=${x.toFixed(2)} y=${y.toFixed(2)} yaw=${yawDeg}°`, at: new Date().toISOString() });
    await fetchState();
  });
}

// ---------------------------------------------------------------------------
// 地图渲染（design 6.3）
// ---------------------------------------------------------------------------

const OCC_COLORS = {
  unknown: [64, 76, 90],
  free: [214, 224, 232],
  occupied: [12, 18, 26],
};
const STATUS_COLORS = { normal: '#2ecc71', abnormal: '#f2c94c', pending: '#9aa7b4' };

const canvas = $('#mapCanvas');
const ctx = canvas.getContext('2d');

function mapCanvasSize() {
  const rect = canvas.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  const w = Math.max(1, Math.round(rect.width));
  const h = Math.max(1, Math.round(rect.height));
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  return { w, h, dpr };
}

/** 把栅格渲染成一张离屏 canvas（1 像素 = 1 格），缓存到 store。 */
function buildMapBitmap() {
  const map = store.map;
  if (!map) return null;
  const key = `${map.width}x${map.height}:${map.version ?? ''}:${store.mapVersion ?? ''}`;
  if (store.mapCanvas && store.mapCanvasKey === key) return store.mapCanvas;

  const off = document.createElement('canvas');
  off.width = map.width;
  off.height = map.height;
  const octx = off.getContext('2d');
  const img = octx.createImageData(map.width, map.height);
  const th = store.config?.thresholds?.occupiedThreshold ?? 50;
  const data = map.data ?? [];
  for (let gy = 0; gy < map.height; gy += 1) {
    // 世界 +y 朝上，画布 +y 朝下：翻转到离屏位图里，后续直接贴图
    const row = map.height - 1 - gy;
    for (let gx = 0; gx < map.width; gx += 1) {
      const v = data[gy * map.width + gx];
      let color;
      if (v === undefined || v < 0) color = OCC_COLORS.unknown;
      else if (v >= th) color = OCC_COLORS.occupied;
      else color = OCC_COLORS.free;
      const o = (row * map.width + gx) * 4;
      img.data[o] = color[0];
      img.data[o + 1] = color[1];
      img.data[o + 2] = color[2];
      img.data[o + 3] = v === undefined || v < 0 ? 90 : 255; // 未知半透明
    }
  }
  octx.putImageData(img, 0, 0);
  store.mapCanvas = off;
  store.mapCanvasKey = key;
  return off;
}

function fitView() {
  const map = store.map;
  const { w, h } = mapCanvasSize();
  if (!map) {
    store.view = { scale: 1, offsetX: 0, offsetY: 0, fitted: false };
    return;
  }
  const scale = Math.min(w / map.width, h / map.height) * 0.96;
  store.view = {
    scale,
    offsetX: (w - map.width * scale) / 2,
    offsetY: (h - map.height * scale) / 2,
    fitted: true,
  };
}

/** 世界坐标 -> 画布 CSS 像素。 */
function worldToScreen(x, y) {
  const map = store.map;
  const { scale, offsetX, offsetY } = store.view;
  if (!map) return { x: 0, y: 0 };
  const res = map.resolution || 0.05;
  const gx = (x - (map.origin?.x ?? 0)) / res;
  const gy = (y - (map.origin?.y ?? 0)) / res;
  return {
    x: offsetX + gx * scale,
    y: offsetY + (map.height - gy) * scale,
  };
}

/** 画布 CSS 像素 -> 世界坐标。 */
function screenToWorld(sx, sy) {
  const map = store.map;
  const { scale, offsetX, offsetY } = store.view;
  if (!map) return { x: 0, y: 0 };
  const res = map.resolution || 0.05;
  const gx = (sx - offsetX) / scale;
  const gy = map.height - (sy - offsetY) / scale;
  return {
    x: (map.origin?.x ?? 0) + gx * res,
    y: (map.origin?.y ?? 0) + gy * res,
  };
}

function drawMap() {
  const { w, h, dpr } = mapCanvasSize();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = '#0b1016';
  ctx.fillRect(0, 0, w, h);

  const map = store.map;
  if (!map) {
    $('#mapHint').hidden = false;
    $('#mapHint').textContent = store.state?.session
      ? '等待地图数据…（确认小车已进入建图模式）'
      : '还没有地图。开始建图后这里会显示实时地图。';
    return;
  }
  $('#mapHint').hidden = true;

  if (!store.view.fitted) fitView();
  const { scale, offsetX, offsetY } = store.view;

  const bitmap = buildMapBitmap();
  if (bitmap) {
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(bitmap, offsetX, offsetY, map.width * scale, map.height * scale);
  }

  // ---- 路线（自动巡检顺序）----
  if (store.order.length > 0) {
    const pathPts = [];
    for (const id of store.order) {
      const p = store.points.find((x) => x.id === id);
      if (p) pathPts.push(worldToScreen(p.x, p.y));
    }
    const startPose = store.state?.session?.mission?.startPose;
    if (pathPts.length > 0) {
      ctx.save();
      ctx.strokeStyle = 'rgba(59, 158, 255, .75)';
      ctx.lineWidth = 2;
      ctx.setLineDash([6, 5]);
      ctx.beginPath();
      if (startPose) {
        const s = worldToScreen(startPose.x, startPose.y);
        ctx.moveTo(s.x, s.y);
        for (const p of pathPts) ctx.lineTo(p.x, p.y);
        ctx.lineTo(s.x, s.y); // 返回起点
      } else {
        ctx.moveTo(pathPts[0].x, pathPts[0].y);
        for (let i = 1; i < pathPts.length; i += 1) ctx.lineTo(pathPts[i].x, pathPts[i].y);
      }
      ctx.stroke();
      ctx.restore();
    }
  }

  // ---- 点位 ----
  for (const p of store.points) {
    const s = worldToScreen(p.x, p.y);
    const color = STATUS_COLORS[p.status] ?? STATUS_COLORS.pending;
    const selected = p.id === store.selectedPointId;
    const radius = Math.max(4, Math.min(9, scale * 1.6));

    // 朝向指示（云台 yaw 优先，没有就用车体 yaw）
    const yaw = Number.isFinite(p.gimbalYaw) && p.gimbalYaw !== 0 ? p.gimbalYaw : (p.yaw ?? 0);
    ctx.save();
    ctx.strokeStyle = color;
    ctx.globalAlpha = 0.75;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(s.x, s.y);
    ctx.lineTo(s.x + Math.cos(yaw) * (radius + 9), s.y - Math.sin(yaw) * (radius + 9));
    ctx.stroke();
    ctx.restore();

    ctx.beginPath();
    ctx.arc(s.x, s.y, radius, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = 'rgba(6, 10, 14, .85)';
    ctx.stroke();

    if (selected) {
      ctx.beginPath();
      ctx.arc(s.x, s.y, radius + 5, 0, Math.PI * 2);
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 2;
      ctx.stroke();
    }

    // 序号（有巡检顺序时）
    const orderIdx = store.order.indexOf(p.id);
    if (orderIdx >= 0) {
      ctx.font = 'bold 10px system-ui, sans-serif';
      ctx.fillStyle = '#ffffff';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(orderIdx + 1), s.x, s.y - radius - 9);
    }
  }

  // ---- 机器人 ----
  const pose = store.state?.vehicle?.pose;
  if (pose) {
    const s = worldToScreen(pose.x, pose.y);
    const size = Math.max(6, Math.min(13, scale * 2.2));
    ctx.save();
    ctx.translate(s.x, s.y);
    ctx.rotate(-(pose.yaw ?? 0)); // 世界 yaw 逆时针，画布 y 向下 => 取负
    ctx.beginPath();
    ctx.moveTo(size, 0);
    ctx.lineTo(-size * 0.7, size * 0.6);
    ctx.lineTo(-size * 0.35, 0);
    ctx.lineTo(-size * 0.7, -size * 0.6);
    ctx.closePath();
    ctx.fillStyle = '#3b9eff';
    ctx.fill();
    ctx.strokeStyle = 'rgba(230, 240, 255, .9)';
    ctx.lineWidth = 1.2;
    ctx.stroke();
    ctx.restore();
  }

  drawScaleBar(w, h);
}

function drawScaleBar(w, h) {
  const map = store.map;
  if (!map) return;
  const res = map.resolution || 0.05;
  const targetPx = 90;
  const meters = Math.max(0.5, Math.round((targetPx / store.view.scale) * res * 2) / 2);
  const px = (meters / res) * store.view.scale;
  const x = w - px - 16;
  const y = h - 18;
  ctx.save();
  ctx.strokeStyle = 'rgba(230, 240, 255, .8)';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(x, y);
  ctx.lineTo(x + px, y);
  ctx.moveTo(x, y - 4);
  ctx.lineTo(x, y + 4);
  ctx.moveTo(x + px, y - 4);
  ctx.lineTo(x + px, y + 4);
  ctx.stroke();
  ctx.fillStyle = 'rgba(230, 240, 255, .9)';
  ctx.font = '11px system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'bottom';
  ctx.fillText(`${meters} m`, x + px / 2, y - 6);
  ctx.restore();
}

/** 生成“报告用”的地图快照（栅格 + 点位 + 顺序），1:1 比例，返回 data URL。 */
function renderMapSnapshot(cellScale = 2) {
  const map = store.map;
  if (!map) return null;
  const bitmap = buildMapBitmap();
  if (!bitmap) return null;

  const w = map.width * cellScale;
  const h = map.height * cellScale;
  const off = document.createElement('canvas');
  off.width = w;
  off.height = h;
  const g = off.getContext('2d');
  g.fillStyle = '#ffffff';
  g.fillRect(0, 0, w, h);
  g.imageSmoothingEnabled = false;
  g.drawImage(bitmap, 0, 0, w, h);

  const res = map.resolution || 0.05;
  const toPx = (x, y) => ({
    x: ((x - (map.origin?.x ?? 0)) / res) * cellScale,
    y: (map.height - (y - (map.origin?.y ?? 0)) / res) * cellScale,
  });

  // 路线
  if (store.order.length > 0) {
    g.save();
    g.strokeStyle = 'rgba(31, 111, 208, .85)';
    g.lineWidth = 2;
    g.setLineDash([6, 4]);
    g.beginPath();
    const startPose = store.state?.session?.mission?.startPose;
    const list = store.order.map((id) => store.points.find((p) => p.id === id)).filter(Boolean);
    if (list.length > 0) {
      if (startPose) {
        const s = toPx(startPose.x, startPose.y);
        g.moveTo(s.x, s.y);
        for (const p of list) {
          const q = toPx(p.x, p.y);
          g.lineTo(q.x, q.y);
        }
        g.lineTo(s.x, s.y);
      } else {
        const first = toPx(list[0].x, list[0].y);
        g.moveTo(first.x, first.y);
        for (let i = 1; i < list.length; i += 1) {
          const q = toPx(list[i].x, list[i].y);
          g.lineTo(q.x, q.y);
        }
      }
    }
    g.stroke();
    g.restore();
  }

  // 点位
  for (const p of store.points) {
    const s = toPx(p.x, p.y);
    const color = STATUS_COLORS[p.status] ?? STATUS_COLORS.pending;
    g.beginPath();
    g.arc(s.x, s.y, Math.max(5, cellScale * 2.2), 0, Math.PI * 2);
    g.fillStyle = color;
    g.fill();
    g.lineWidth = 1.5;
    g.strokeStyle = '#10161d';
    g.stroke();
    const orderIdx = store.order.indexOf(p.id);
    if (orderIdx >= 0) {
      g.font = 'bold 10px sans-serif';
      g.fillStyle = '#10161d';
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.fillText(String(orderIdx + 1), s.x, s.y);
    }
  }

  try {
    return off.toDataURL('image/png');
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// 地图数据加载
// ---------------------------------------------------------------------------

let mapLoading = false;
let mapPending = false;

async function refreshMap() {
  if (mapLoading) {
    mapPending = true;
    return;
  }
  mapLoading = true;
  try {
    const data = await api('GET', '/map');
    const map = data?.map ?? null;
    if (map) {
      store.map = map;
      if (!store.view.fitted) fitView();
      drawMap();
    } else if (store.map === null) {
      drawMap();
    }
  } catch (err) {
    pushLog({ level: 'error', message: `地图加载失败：${err.message}`, at: new Date().toISOString() });
  } finally {
    mapLoading = false;
    if (mapPending) {
      mapPending = false;
      void refreshMap();
    }
  }
}

// ---------------------------------------------------------------------------
// 点位操作
// ---------------------------------------------------------------------------

function selectPoint(id) {
  store.selectedPointId = id;
  renderPoints();
  renderControl();
  drawMap();
}

function focusPoint(point) {
  selectPoint(point.id);
  const map = store.map;
  if (!map) return;
  const { w, h } = mapCanvasSize();
  const scale = Math.max(store.view.scale, Math.min(w, h) / 60);
  const center = worldToScreen(point.x, point.y);
  store.view = {
    scale,
    offsetX: store.view.offsetX + (w / 2 - center.x),
    offsetY: store.view.offsetY + (h / 2 - center.y),
    fitted: true,
  };
  drawMap();
}

async function patchPoint(id, patch, { silent = false } = {}) {
  try {
    const res = await api('PATCH', `/points/${id}`, patch);
    if (res?.point) {
      const i = store.points.findIndex((p) => p.id === id);
      if (i >= 0) store.points[i] = res.point;
      applyStateLocally();
      if (!silent) toast(`点位 ${id} 已更新`, 'ok', 1800);
    }
  } catch (err) {
    toastError(err, `修改点位 ${id} 失败`);
  }
}

/** 本地更新点位后重画相关视图（不覆盖整份 state）。 */
function applyStateLocally() {
  if (store.state?.session) store.state.session.points = [...store.points];
  renderPoints();
  renderReview();
  drawMap();
  renderControl();
}

async function deletePoint(id) {
  await busyRun(async () => {
    await api('DELETE', `/points/${id}`);
    store.points = store.points.filter((p) => p.id !== id);
    store.order = store.order.filter((x) => x !== id);
    if (store.selectedPointId === id) store.selectedPointId = null;
    if (store.state?.session) {
      store.state.session.points = [...store.points];
      store.state.session.pointCount = store.points.length;
    }
    applyStateLocally();
    renderOrder();
    toast(`已删除点位 ${id}`, 'ok', 1800);
  });
}

// ---------------------------------------------------------------------------
// 键盘 / 手动控制（design 6.2）
// ---------------------------------------------------------------------------

const keys = new Set();
const MOVE_MAP = {
  KeyW: ['forward', true],
  KeyS: ['back', true],
  KeyA: ['left', true],
  KeyD: ['right', true],
  ArrowUp: ['gimbalUp', true],
  ArrowDown: ['gimbalDown', true],
  ArrowLeft: ['gimbalLeft', true],
  ArrowRight: ['gimbalRight', true],
};

let inputTimer = null;
let lastSent = { forward: 0, turn: 0, gimbal: '----' };
let lastInputAt = 0;

function speedFactor() {
  const v = Number($('#speedSel').value);
  return Number.isFinite(v) ? v : 0.7;
}

function computeInput() {
  const forward = (keys.has('forward') ? 1 : 0) - (keys.has('back') ? 1 : 0);
  const turn = (keys.has('left') ? 1 : 0) - (keys.has('right') ? 1 : 0);
  const gimbal = [
    keys.has('gimbalUp') ? 'u' : '-',
    keys.has('gimbalDown') ? 'd' : '-',
    keys.has('gimbalLeft') ? 'l' : '-',
    keys.has('gimbalRight') ? 'r' : '-',
  ].join('');
  return { forward, turn, gimbal };
}

async function sendInput({ force = false } = {}) {
  const st = store.state;
  if (!st) return;
  const can = st.can ?? {};
  const { forward, turn, gimbal } = computeInput();
  const factor = speedFactor();

  // 没有手动权限时不要发（自动巡检中后端也会拒绝）
  if (!can.teleop && !can.gimbal) return;

  const gimbalBits = {
    up: gimbal[0] === 'u',
    down: gimbal[1] === 'd',
    left: gimbal[2] === 'l',
    right: gimbal[3] === 'r',
  };

  const teleopChanged = forward !== lastSent.forward || turn !== lastSent.turn || force;
  const gimbalChanged = gimbal !== lastSent.gimbal || force;

  try {
    if (can.teleop && teleopChanged) {
      await api('POST', '/teleop', {
        forward: forward * factor,
        turn: turn * factor,
      });
      lastSent.forward = forward;
      lastSent.turn = turn;
      lastInputAt = Date.now();
    }
    if (can.gimbal && gimbalChanged) {
      await api('POST', '/gimbal', gimbalBits);
      lastSent.gimbal = gimbal;
      lastInputAt = Date.now();
    }
  } catch (err) {
    if (err.status !== 409) toastError(err, '控制指令发送失败');
  }
}

/** 立即停止：本地清空按键 + 通知后端归零（design 5.6）。 */
async function emergencyZero() {
  keys.clear();
  lastSent = { forward: 0, turn: 0, gimbal: '----' };
  $$('.key.held').forEach((b) => b.classList.remove('held'));
  try {
    await api('POST', '/stop');
  } catch { /* 断线时后端也会因 SSE 断开自动归零 */ }
}

function startInputLoop() {
  if (inputTimer) return;
  inputTimer = setInterval(() => {
    void sendInput();
  }, Math.round(1000 / INPUT_HZ));
  inputTimer.unref?.();
}

function isTypingTarget(target) {
  if (!target) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

function keyToAction(code) {
  return MOVE_MAP[code]?.[0] ?? null;
}

function onKeyDown(ev) {
  if (isTypingTarget(ev.target)) return;
  if (ev.metaKey || ev.ctrlKey || ev.altKey) return;

  // 阻止方向键/空格滚动页面（design 6.2）
  if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space'].includes(ev.code)) {
    ev.preventDefault();
  }

  if (ev.code === 'Space') {
    void emergencyZero();
    return;
  }
  if (ev.repeat) return;

  if (ev.code === 'KeyX') {
    void takePhoto();
    return;
  }
  if (ev.code === 'KeyQ') {
    void markPoint();
    return;
  }
  if (ev.code === 'KeyE') {
    void deleteSelected();
    return;
  }

  const action = keyToAction(ev.code);
  if (action) {
    keys.add(action);
    highlightKey(action, true);
    void sendInput();
  }
}

function onKeyUp(ev) {
  const action = keyToAction(ev.code);
  if (!action) return;
  if (isTypingTarget(ev.target) && !keys.has(action)) return;
  keys.delete(action);
  highlightKey(action, false);
  void sendInput();
}

function highlightKey(action, held) {
  const map = {
    forward: '[data-move="forward"]',
    back: '[data-move="back"]',
    left: '[data-move="left"]',
    right: '[data-move="right"]',
    gimbalUp: '[data-gimbal="up"]',
    gimbalDown: '[data-gimbal="down"]',
    gimbalLeft: '[data-gimbal="left"]',
    gimbalRight: '[data-gimbal="right"]',
  };
  const node = document.querySelector(map[action]);
  if (node) node.classList.toggle('held', held);
}

// 按钮按住 = 键盘按住（鼠标也能开）
function bindHoldButton(selector, action) {
  for (const btn of $$(selector)) {
    const press = (ev) => {
      ev.preventDefault();
      if (btn.disabled) return;
      keys.add(action);
      btn.classList.add('held');
      void sendInput();
    };
    const release = () => {
      if (!keys.has(action)) return;
      keys.delete(action);
      btn.classList.remove('held');
      void sendInput();
    };
    btn.addEventListener('pointerdown', press);
    btn.addEventListener('pointerup', release);
    btn.addEventListener('pointerleave', release);
    btn.addEventListener('pointercancel', release);
  }
}

// ---------------------------------------------------------------------------
// 动作：拍照 / 标点 / 删除
// ---------------------------------------------------------------------------

async function takePhoto() {
  const can = store.state?.can ?? {};
  if (!can.photo) {
    toast('当前状态不能拍照', 'warn');
    return;
  }
  await busyRun(async () => {
    const res = await api('POST', '/photo');
    if (res?.photo) {
      toast(`已拍照 ${res.photo.id}`, 'ok', 2200);
      pushLog({ level: 'info', message: `手动拍照 ${res.photo.id}`, at: new Date().toISOString() });
      const ses = store.state?.session;
      if (ses) {
        ses.photos = [...(ses.photos ?? []), res.photo];
        renderReview();
      }
    }
  });
}

async function markPoint() {
  const st = store.state;
  const can = st?.can ?? {};
  if (!can.markPoint) {
    toast('当前状态不能标点（需要建图模式且车辆位姿有效）', 'warn');
    return;
  }
  if (st?.session?.mode === 'manual-free') {
    toast('自由巡检模式不标点', 'warn');
    return;
  }
  await busyRun(async () => {
    const res = await api('POST', '/points', {});
    if (res?.point) {
      // SSE 推来的 state 可能已经包含这个新点，按 id 去重避免表格出现重复行
      if (!store.points.some((p) => p.id === res.point.id)) {
        store.points = [...store.points, res.point];
      }
      if (store.state?.session) {
        store.state.session.points = [...store.points];
        store.state.session.pointCount = store.points.length;
      }
      selectPoint(res.point.id);
      toast(`已标点 ${res.point.id}`, 'ok', 2200);
      pushLog({ level: 'info', message: `标点 ${res.point.id}`, at: new Date().toISOString() });
    }
  });
}

async function deleteSelected() {
  if (!store.selectedPointId) {
    toast('先用鼠标点选一个点位，再按 E 删除', 'warn');
    return;
  }
  await deletePoint(store.selectedPointId);
}

// ---------------------------------------------------------------------------
// 会话动作
// ---------------------------------------------------------------------------

async function startSession(mode) {
  await busyRun(async () => {
    const res = await api('POST', '/session', { mode });
    store.points = res?.session?.points ?? [];
    store.order = [];
    store.route = null;
    store.selectedPointId = null;
    store.map = null;
    store.mapCanvas = null;
    store.mapCanvasKey = '';
    store.view.fitted = false;
    store.phase = res?.session?.phase ?? 'mapping';
    toast(`会话 ${res?.session?.id ?? ''} 已开始`, 'ok', 2600);
    await refreshMap();
  });
}

async function finishMap() {
  await busyRun(async () => {
    const res = await api('POST', '/session/finish-map', {});
    toast(`地图已保存：${res?.map?.name ?? ''}`, 'ok', 3000);
    pushLog({ level: 'info', message: `地图保存 ${res?.map?.name ?? ''}`, at: new Date().toISOString() });
    await refreshMap();
  });
}

async function endSession() {
  const ses = store.state?.session;
  if (!ses) return;
  const pending = ses.points?.filter((p) => p.status === 'pending').length ?? 0;
  const ok = await modal({
    title: '结束会话',
    text: pending > 0
      ? `还有 ${pending} 个点位待复核。结束会话后不能再复核这些点位，确定结束吗？`
      : `确定结束会话 ${ses.id} 吗？`,
    okText: '结束会话',
  });
  if (!ok) return;
  await busyRun(async () => {
    await api('POST', '/session/end');
    toast('会话已结束', 'ok', 2400);
  });
}

// ---------------------------------------------------------------------------
// 自动巡检
// ---------------------------------------------------------------------------

async function autoCheck() {
  await busyRun(async () => {
    const res = await api('POST', '/auto/check');
    store.route = res;
    if (res?.route?.orderedPoints) {
      store.order = res.route.orderedPoints.map((p) => p.id);
    }
    if (res?.ready) {
      const msg = `前检查通过：${res.route?.route?.length ?? 0} 个点位，${fmt(res.route?.totalMeters)} m`;
      toast(msg, 'ok', 3500);
      pushLog({ level: 'info', message: msg, at: new Date().toISOString() });
    } else {
      const reasons = (res?.blocking ?? []).join('；') || '存在质量问题';
      toast(`前检查未通过：${reasons}`, 'error', 7000);
      pushLog({ level: 'error', message: `前检查未通过：${reasons}`, at: new Date().toISOString() });
    }
    renderAuto();
    drawMap();
  });
}

async function autoStart() {
  if (!store.route) {
    await autoCheck();
  }
  const route = store.route;
  if (!route) return;

  if (route.blocking?.length > 0) {
    toast(`不能开始：${route.blocking.join('；')}`, 'error', 7000);
    return;
  }

  const needIgnore = (route.warnings ?? []).length > 0;
  if (needIgnore) {
    const list = el('div', {});
    list.append(el('p', { class: 'hint', text: '以下警告需要确认才能继续：' }));
    for (const w of route.warnings) list.append(el('div', { class: 'reason soft', text: w }));
    const ok = await modal({
      title: '存在质量警告',
      text: '自动巡检将按上述警告继续执行，请确认风险可接受。',
      extra: list,
      okText: '忽略警告并开始',
    });
    if (!ok) return;
  } else {
    const order = (route.route?.route ?? []).join(' → ');
    const ok = await modal({
      title: '开始自动巡检',
      text: `将按 ${route.route?.route?.length ?? 0} 个点位巡检，顺序 ${order}，最后返回出发点。\n`
        + `预计里程 ${fmt(route.route?.totalMeters)} m。\n\n开始后手动控制将被禁用。`,
      okText: '开始巡检',
    });
    if (!ok) return;
  }

  await busyRun(async () => {
    const res = await api('POST', '/auto/start', { ignoreWarnings: needIgnore });
    toast('自动巡检已开始', 'ok', 3000);
    pushLog({ level: 'info', message: '自动巡检已开始', at: new Date().toISOString() });
    if (res?.orderedPoints) store.order = res.orderedPoints.map((p) => p.id);
    // 侧栏切到“复核”以便观察
    setTab('review');
  });
}

async function autoStop() {
  const ok = await modal({
    title: '停止自动巡检',
    text: '确定立即停止自动巡检吗？小车会停在当前位置。',
    okText: '停止',
  });
  if (!ok) return;
  await busyRun(async () => {
    await api('POST', '/auto/stop');
    toast('自动巡检已停止', 'warn', 2600);
  });
}

async function retryPhoto() {
  await busyRun(async () => {
    await api('POST', '/auto/retry-photo');
    toast('正在重试抓拍…', 'info', 2400);
  });
}

// ---------------------------------------------------------------------------
// 报告
// ---------------------------------------------------------------------------

async function generateReport() {
  const ses = store.state?.session;
  if (!ses) return;
  const pending = ses.points?.filter((p) => p.status === 'pending').length ?? 0;
  if (pending > 0) {
    toast(`还有 ${pending} 个点位待复核，不能生成报告`, 'error', 5000);
    setTab('review');
    return;
  }
  const ok = await modal({
    title: '归档并生成报告',
    text: '将把当前会话归档并生成可打印的 HTML 报告。归档后不能再修改点位。',
    okText: '生成报告',
  });
  if (!ok) return;

  await busyRun(async () => {
    const mapImage = renderMapSnapshot(2);
    const res = await api('POST', '/report', mapImage ? { mapImage } : {});
    toast('报告已生成，正在打开…', 'ok', 3000);
    if (res?.report?.url) window.open(res.report.url, '_blank');
    await fetchState();
  });
}

function openReport() {
  const ses = store.state?.session;
  if (!ses?.report) {
    toast('报告尚未生成', 'warn');
    return;
  }
  window.open(`${API}/report`, '_blank');
}

// ---------------------------------------------------------------------------
// 配置 / 历史会话
// ---------------------------------------------------------------------------

async function loadConfig() {
  try {
    const res = await api('GET', '/config');
    store.config = res.config;
    const cfg = res.config;
    $('#cfgHost').value = cfg.vehicle?.host ?? '';
    $('#cfgRosPort').value = cfg.vehicle?.rosbridgePort ?? 9090;
    $('#cfgVideoPort').value = cfg.vehicle?.videoPort ?? 8080;
  } catch (err) {
    toastError(err, '读取配置失败');
  }
}

async function saveConfig() {
  const patch = {
    vehicle: {
      host: $('#cfgHost').value.trim(),
      rosbridgePort: Number($('#cfgRosPort').value),
      videoPort: Number($('#cfgVideoPort').value),
    },
  };
  await busyRun(async () => {
    const res = await api('PUT', '/config', patch);
    store.config = res.config;
    toast('配置已保存，正在重连小车…', 'ok', 3000);
    await refreshMap();
  });
}

async function loadSessionList() {
  const box = $('#sessionList');
  try {
    const res = await api('GET', '/session/list');
    const sessions = res?.sessions ?? [];
    if (sessions.length === 0) {
      box.replaceChildren(el('p', { class: 'hint', text: '还没有历史会话' }));
      return;
    }
    box.replaceChildren(...sessions.slice(0, 30).map((s) => el('div', {
      class: 'session-item',
      title: '点击切换到这个会话',
      onclick: async () => {
        const ok = await modal({
          title: '切换会话',
          text: `切换到会话 ${s.id}（${PHASE_TEXT[s.phase] ?? s.phase}）？当前未归档的改动会保留在磁盘上。`,
          okText: '切换',
        });
        if (!ok) return;
        await busyRun(async () => {
          const r = await api('POST', `/session/load/${s.id}`);
          store.points = r?.session?.points ?? [];
          store.order = [];
          store.route = null;
          store.selectedPointId = null;
          store.map = null;
          store.mapCanvas = null;
          store.mapCanvasKey = '';
          store.view.fitted = false;
          toast(`已切换到会话 ${s.id}`, 'ok', 2600);
          await refreshMap();
        });
      },
    },
    el('span', { class: 'sid', text: s.id }),
    el('span', { class: 'sphase', text: `${PHASE_TEXT[s.phase] ?? s.phase} · ${s.pointCount ?? 0} 点` }))));
  } catch (err) {
    toastError(err, '读取历史会话失败');
  }
}

// ---------------------------------------------------------------------------
// 日志
// ---------------------------------------------------------------------------

function pushLog(entry) {
  if (!entry?.message) return;
  store.logLines.push(entry);
  if (store.logLines.length > 400) store.logLines.shift();
  renderLog();
}

function renderLog() {
  const box = $('#logList');
  const lines = store.logLines.slice(-200).map((l) => el('div', { class: `log-line ${l.level ?? 'info'}` },
    el('span', { class: 'lt', text: fmtTime(l.at) }),
    el('span', { class: 'lm', text: l.message })));
  box.replaceChildren(...lines);
  box.scrollTop = box.scrollHeight;
}

// ---------------------------------------------------------------------------
// Tab 切换
// ---------------------------------------------------------------------------

function setTab(name) {
  store.activeTab = name;
  for (const t of $$('.tab')) t.classList.toggle('active', t.dataset.tab === name);
  for (const p of $$('.tab-pane')) p.classList.toggle('active', p.id === `tab${name[0].toUpperCase()}${name.slice(1)}`);
}

// ---------------------------------------------------------------------------
// 地图交互
// ---------------------------------------------------------------------------

function bindMapInteractions() {
  const wrap = $('#mapWrap');

  canvas.addEventListener('wheel', (ev) => {
    const map = store.map;
    if (!map) return;
    ev.preventDefault();
    const rect = canvas.getBoundingClientRect();
    const mx = ev.clientX - rect.left;
    const my = ev.clientY - rect.top;
    const factor = ev.deltaY < 0 ? 1.15 : 1 / 1.15;
    const { scale, offsetX, offsetY } = store.view;
    const next = Math.max(0.02, Math.min(60, scale * factor));
    const ratio = next / scale;
    store.view = {
      scale: next,
      offsetX: mx - (mx - offsetX) * ratio,
      offsetY: my - (my - offsetY) * ratio,
      fitted: true,
    };
    drawMap();
  }, { passive: false });

  canvas.addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0) return;
    store.drag = { x: ev.clientX, y: ev.clientY, offsetX: store.view.offsetX, offsetY: store.view.offsetY, moved: false };
    canvas.setPointerCapture?.(ev.pointerId);
    wrap.classList.add('dragging');
  });

  canvas.addEventListener('pointermove', (ev) => {
    const d = store.drag;
    if (!d) return;
    const dx = ev.clientX - d.x;
    const dy = ev.clientY - d.y;
    if (Math.abs(dx) > 3 || Math.abs(dy) > 3) d.moved = true;
    store.view = { ...store.view, offsetX: d.offsetX + dx, offsetY: d.offsetY + dy, fitted: true };
    drawMap();
  });

  const endDrag = (ev) => {
    const d = store.drag;
    store.drag = null;
    wrap.classList.remove('dragging');
    canvas.releasePointerCapture?.(ev.pointerId);
    if (!d || d.moved) return;
    // 点击选中最近的点位
    const rect = canvas.getBoundingClientRect();
    const sx = ev.clientX - rect.left;
    const sy = ev.clientY - rect.top;
    let best = null;
    let bestDist = 16;
    for (const p of store.points) {
      const s = worldToScreen(p.x, p.y);
      const dist = Math.hypot(s.x - sx, s.y - sy);
      if (dist < bestDist) {
        bestDist = dist;
        best = p;
      }
    }
    if (best) selectPoint(best.id);
  };
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', endDrag);

  canvas.addEventListener('dblclick', () => {
    fitView();
    drawMap();
  });
}

// ---------------------------------------------------------------------------
// 事件绑定
// ---------------------------------------------------------------------------

function bindUi() {
  // 会话
  $('#btnStartSession').addEventListener('click', () => startSession('manual-mark'));
  $('#btnStartFree').addEventListener('click', () => startSession('manual-free'));
  $('#btnFinishMap').addEventListener('click', () => finishMap());
  $('#btnEndSession').addEventListener('click', () => endSession());

  // 控制：方向按钮 -> 前进/后退/左转/右转
  bindHoldButton('[data-move="forward"]', 'forward');
  bindHoldButton('[data-move="back"]', 'back');
  bindHoldButton('[data-move="left"]', 'left');
  bindHoldButton('[data-move="right"]', 'right');
  // 云台按钮
  bindHoldButton('[data-gimbal="up"]', 'gimbalUp');
  bindHoldButton('[data-gimbal="down"]', 'gimbalDown');
  bindHoldButton('[data-gimbal="left"]', 'gimbalLeft');
  bindHoldButton('[data-gimbal="right"]', 'gimbalRight');

  $('#btnStopAll').addEventListener('click', () => emergencyZero());
  $('#btnPhoto').addEventListener('click', () => takePhoto());
  $('#btnMarkPoint').addEventListener('click', () => markPoint());
  $('#btnDeletePoint').addEventListener('click', () => deleteSelected());

  // 初始位姿（design 5.8：重新进入定位时必须由上位机确认/设置）
  $('#btnUseCurrentPose').addEventListener('click', () => fillCurrentPose());
  $('#btnSetInitialPose').addEventListener('click', () => setInitialPose());

  // 图传
  $('#btnVideoToggle').addEventListener('click', () => toggleVideo(true));
  $('#btnVideoProbe').addEventListener('click', () => probeVideo());

  // 自动巡检
  $('#btnAutoCheck').addEventListener('click', () => autoCheck());
  $('#btnAutoStart').addEventListener('click', () => autoStart());
  $('#btnAutoStop').addEventListener('click', () => autoStop());
  $('#btnRetryPhoto').addEventListener('click', () => retryPhoto());

  // 报告
  $('#btnGenerateReport').addEventListener('click', () => generateReport());
  $('#btnOpenReport').addEventListener('click', () => openReport());

  // 地图
  $('#btnFitMap').addEventListener('click', () => { fitView(); drawMap(); });
  $('#btnResetView').addEventListener('click', () => {
    store.view = { scale: 1, offsetX: 0, offsetY: 0, fitted: false };
    fitView();
    drawMap();
  });

  // 设置
  $('#settingsToggle').addEventListener('click', () => {
    const body = $('#settingsBody');
    const hidden = body.hidden;
    body.hidden = !hidden;
    $('#cardSettings').classList.toggle('collapsed', !hidden ? true : false);
    if (hidden) void loadConfig();
  });
  $('#btnSaveCfg').addEventListener('click', () => saveConfig());
  $('#btnLoadSessions').addEventListener('click', () => loadSessionList());

  // Tab
  for (const t of $$('.tab')) t.addEventListener('click', () => setTab(t.dataset.tab));

  // 键盘
  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('keyup', onKeyUp);

  // 失焦 / 页面隐藏 -> 立即归零（design 5.6）
  window.addEventListener('blur', () => { void emergencyZero(); });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) void emergencyZero();
  });

  // 窗口尺寸变化 -> 重绘
  let resizeTimer = null;
  window.addEventListener('resize', () => {
    if (resizeTimer) clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      store.view.fitted = false;
      drawMap();
    }, 120);
  });
}

// ---------------------------------------------------------------------------
// 图传（design 6.4：默认关闭，按需开启，失败要明确提示）
// ---------------------------------------------------------------------------

let videoBound = false;

function bindVideo() {
  if (videoBound) return;
  videoBound = true;
  const img = $('#videoImg');
  img.addEventListener('error', () => {
    toast('图传画面中断，正在重试…', 'warn', 3500);
    // MJPEG 流由浏览器自行重连；这里只做提示
  });
  img.addEventListener('load', () => {
    const c = $('#connVideo');
    c.classList.remove('bad');
    c.classList.add('ok');
  });
}

function toggleVideo(forceOn = null) {
  bindVideo();
  const on = forceOn === null ? !store.videoOn : Boolean(forceOn);
  const box = $('#videoBox');
  const img = $('#videoImg');
  const btn = $('#btnVideoToggle');
  store.videoOn = on;
  if (on) {
    // 加时间戳避免浏览器缓存旧流
    img.src = `${API}/video/stream?t=${Date.now()}`;
    box.classList.remove('hidden');
    btn.textContent = '关闭图传';
    toast('图传已开启（占用带宽，不用时请关闭）', 'info', 3000);
  } else {
    img.removeAttribute('src');
    box.classList.add('hidden');
    btn.textContent = '开启图传';
  }
}

async function probeVideo() {
  await busyRun(async () => {
    const res = await api('POST', '/video/probe');
    const video = res?.video ?? {};
    if (video.state === 'ok') {
      toast('图传连通性正常', 'ok', 3000);
    } else {
      toast(`图传不可用：${video.error ?? '未知原因'}`, 'error', 6000);
    }
    if (store.state) store.state.connection = { ...(store.state.connection ?? {}), video: video.state };
    renderTopbar();
  });
}

// ---------------------------------------------------------------------------
// 状态拉取（SSE 之外的兜底）
// ---------------------------------------------------------------------------

let stateInFlight = false;

async function fetchState() {
  if (stateInFlight) return;
  stateInFlight = true;
  try {
    const state = await api('GET', '/state');
    setBackend(true);
    applyState(state);
    if (store.map === null) await refreshMap();
  } catch (err) {
    setBackend(false);
    pushLog({ level: 'error', message: `状态拉取失败：${err.message}`, at: new Date().toISOString() });
  } finally {
    stateInFlight = false;
  }
}

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------

function bindModal() {
  $('#modalOk').addEventListener('click', () => closeModal(true));
  $('#modalCancel').addEventListener('click', () => closeModal(false));
  $('#modal').addEventListener('click', (ev) => {
    if (ev.target === $('#modal')) closeModal(false);
  });
  window.addEventListener('keydown', (ev) => {
    if (ev.code === 'Escape' && !$('#modal').classList.contains('hidden')) {
      closeModal(false);
    }
  });
}

async function init() {
  bindModal();
  bindUi();
  bindMapInteractions();
  setTab('points');
  renderLog();

  // 先拉一次完整状态，再开 SSE（避免首帧空白）
  await fetchState();
  connectSSE();
  startInputLoop();
  void loadConfig();

  // 兜底轮询：SSE 万一被中间层缓冲，5 秒拉一次状态
  setInterval(() => {
    if (!sse || sse.readyState === EventSource.CLOSED) {
      void fetchState();
    }
  }, 5000);

  // 服务端时间/连接灯每秒刷新一次本地时钟
  setInterval(() => {
    if (store.state?.serverTime) {
      const drift = Date.now() - new Date(store.state.serverTime).getTime();
      const d = new Date(Date.now() - (Number.isFinite(drift) ? drift : 0));
      const p = (x) => String(x).padStart(2, '0');
      $('#clock').textContent = `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
    }
  }, 1000);

  // 离开页面前归零，避免小车失控
  window.addEventListener('pagehide', () => {
    keys.clear();
    try {
      navigator.sendBeacon?.(`${API}/stop`, new Blob(['{}'], { type: 'application/json' }));
    } catch { /* ignore */ }
  });

  pushLog({ level: 'info', message: '界面已启动', at: new Date().toISOString() });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => { void init(); }, { once: true });
} else {
  void init();
}

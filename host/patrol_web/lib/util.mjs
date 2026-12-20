// Small shared helpers. No npm dependencies.

export function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

export function isoNow(date = new Date()) {
  const pad = (n, w = 2) => String(Math.abs(n)).padStart(w, '0');
  const off = -date.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}` +
    `${sign}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`
  );
}

let counter = 0;
export function shortId(prefix = '') {
  counter = (counter + 1) % 10000;
  return `${prefix}${Date.now().toString(36)}${counter.toString(36).padStart(2, '0')}`;
}

let seq = 0;
export function nextSeq() {
  return ++seq;
}

export function sleep(ms) {
  return new Promise((res) => setTimeout(res, ms));
}

export function safeJsonParse(text, fallback = null) {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

export function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

export function clampNumber(v, lo, hi, fallback = 0) {
  return isFiniteNumber(v) ? clamp(v, lo, hi) : fallback;
}

// Minimal JSON body reader used by the HTTP layer.
export const JSON_BODY_LIMIT = 32 * 1024 * 1024; // map PNG data URLs live here

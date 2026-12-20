// 照片与媒体文件（design 5.4 / 5.10）。
// 负责：抓拍落盘、照片读取、MJPEG 代理。
// 照片以 JPEG 存到 data/sessions/<id>/photos/<photoId>.jpg。

import fs from 'node:fs';
import path from 'node:path';
import { sessionPaths, snapshotUrl } from './config.mjs';
import { writeFileAtomic } from './session.mjs';

export const MIME_BY_EXT = Object.freeze({
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
});

/** 根据字节头判断图片类型（不信任扩展名/Content-Type）。 */
export function sniffImageMime(buffer) {
  if (!buffer || buffer.length < 12) return null;
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'image/png';
  if (buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46) return 'image/gif';
  if (buffer.length > 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') {
    return 'image/webp';
  }
  return null;
}

/** 扩展名 -> 存储文件名后缀。抓拍统一存 JPEG。 */
function extForMime(mime) {
  switch (mime) {
    case 'image/png': return '.png';
    case 'image/gif': return '.gif';
    case 'image/webp': return '.webp';
    default: return '.jpg';
  }
}

/** 照片文件的相对路径（相对会话目录），用于 session.json。 */
export function photoRelPath(photoId, mime = 'image/jpeg') {
  return `photos/${photoId}${extForMime(mime)}`;
}

/**
 * 把图片字节写入会话照片目录，返回相对路径。
 * 返回 null 表示内容不是可识别的图片（调用方应报错，不能静默成功）。
 */
export function savePhotoFile(dataDir, sessionId, photoId, buffer) {
  const mime = sniffImageMime(buffer);
  if (!mime) return null;
  const rel = photoRelPath(photoId, mime);
  const abs = path.join(sessionPaths(dataDir, sessionId).dir, rel);
  writeFileAtomic(abs, buffer);
  return rel;
}

/**
 * 读取照片文件。返回 {buffer, mime, ext} 或 null。
 * 只允许访问会话目录内的 photos/，防止路径穿越。
 */
export function readPhotoFile(dataDir, sessionId, photo) {
  if (!photo || typeof photo.file !== 'string') return null;
  const paths = sessionPaths(dataDir, sessionId);
  const abs = path.resolve(paths.dir, photo.file);
  const photosRoot = path.resolve(paths.photosDir);
  if (abs !== photosRoot && !abs.startsWith(`${photosRoot}${path.sep}`)) return null;
  let buffer;
  try {
    buffer = fs.readFileSync(abs);
  } catch {
    return null;
  }
  const ext = path.extname(abs).toLowerCase();
  const mime = sniffImageMime(buffer) ?? MIME_BY_EXT[ext] ?? 'application/octet-stream';
  return { buffer, mime, ext };
}

/** 读地图 PNG（报告内嵌用）。不存在返回 null。 */
export function readMapPng(dataDir, sessionId) {
  try {
    return fs.readFileSync(sessionPaths(dataDir, sessionId).mapPng);
  } catch {
    return null;
  }
}

/** PNG 字节 -> data URL。 */
export function toDataUrl(buffer, mime = 'image/png') {
  if (!buffer || buffer.length === 0) return null;
  return `data:${mime};base64,${buffer.toString('base64')}`;
}

/**
 * 从 web_video_server 抓一帧快照（design 5.10）。
 * 返回 {buffer, mime}；失败抛错，由调用方决定重试/报错。
 */
export async function fetchSnapshot(cfg, { timeoutMs = 4000, signal } = {}) {
  const url = snapshotUrl(cfg);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', () => controller.abort(), { once: true });
  }
  try {
    const res = await fetch(url, { signal: controller.signal, cache: 'no-store' });
    if (!res.ok) throw new Error(`图传快照 HTTP ${res.status}`);
    const buffer = Buffer.from(await res.arrayBuffer());
    if (buffer.length === 0) throw new Error('图传快照为空');
    const mime = sniffImageMime(buffer) ?? res.headers.get('content-type')?.split(';')[0] ?? null;
    if (!mime) throw new Error('图传快照不是可识别的图片');
    return { buffer, mime };
  } catch (err) {
    if (err.name === 'AbortError') throw new Error(`图传快照超时（${timeoutMs} ms）`);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/** 探测图传是否可用（只看 HTTP 状态与字节头，不下载整帧）。 */
export async function probeVideo(cfg, { timeoutMs = 2500 } = {}) {
  try {
    await fetchSnapshot(cfg, { timeoutMs });
    return { ok: true, error: null };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

/**
 * MJPEG 代理：把小车 web_video_server 的 multipart 流原样转发。
 * 返回 {status, headers, stream} 或抛错。
 */
export async function openMjpegStream(cfg, { signal, timeoutMs = 8000 } = {}) {
  const { streamUrl } = await import('./config.mjs');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', () => controller.abort(), { once: true });
  }
  try {
    const res = await fetch(streamUrl(cfg), {
      signal: controller.signal,
      cache: 'no-store',
      headers: { accept: 'multipart/x-mixed-replace' },
    });
    clearTimeout(timer);
    if (!res.ok || !res.body) throw new Error(`图传流 HTTP ${res.status}`);
    return {
      contentType: res.headers.get('content-type') ?? 'multipart/x-mixed-replace; boundary=boundarydonotcross',
      body: res.body,
      close: () => controller.abort(),
    };
  } catch (err) {
    clearTimeout(timer);
    if (err.name === 'AbortError') throw new Error('图传流连接超时');
    throw err;
  }
}

/**
 * 生成照片缩略图？零依赖下不做图像缩放：直接把原图作为缩略图，
 * 用 CSS 限制显示尺寸（design 5.10 未要求物理缩略图）。
 */
export const MAX_PHOTO_BYTES = 8 * 1024 * 1024;

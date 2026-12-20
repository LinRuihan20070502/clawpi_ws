// rosbridge WebSocket 客户端（design 5.7）。
// Node 24 自带 WebSocket（undici），无需 npm 依赖。
// 只做「连接 + 订阅 + 发布 + 自动重连」，不解析业务语义。

import { EventEmitter } from 'node:events';

const PROTOCOL_SUBPROTOCOL = 'rosbridge';

// 这些话题的数据量大或更新快，按需限制频率后再抛给上层（design 5.7）
const DEFAULT_QUEUE_LEN = 1;

/** 指数退避，上限 10 s。 */
function backoffMs(attempt) {
  return Math.min(10000, 300 * 2 ** Math.min(attempt, 5));
}

export class RosbridgeClient extends EventEmitter {
  #url;
  #ws = null;
  #state = 'disconnected'; // disconnected | connecting | connected
  #closedByUser = false;
  #attempt = 0;
  #reconnectTimer = null;
  #connectTimer = null;
  #subscriptions = new Map(); // topic -> {type, queueLength}
  #lastError = null;
  #messagesIn = 0;
  #messagesOut = 0;
  #lastMessageAt = null;
  #lastStatusAt = null;
  #connectTimeoutMs;

  constructor(url, { connectTimeoutMs = 8000 } = {}) {
    super();
    this.#url = url;
    this.#connectTimeoutMs = connectTimeoutMs;
  }

  get url() {
    return this.#url;
  }

  get state() {
    return this.#state;
  }

  get stats() {
    return {
      state: this.#state,
      messagesIn: this.#messagesIn,
      messagesOut: this.#messagesOut,
      lastMessageAt: this.#lastMessageAt,
      lastStatusAt: this.#lastStatusAt,
      lastError: this.#lastError,
      subscriptions: [...this.#subscriptions.keys()],
    };
  }

  setUrl(url) {
    if (url === this.#url) return;
    const wasConnected = this.#state !== 'disconnected';
    this.#url = url;
    if (wasConnected) {
      this.disconnect().then(() => {
        this.#closedByUser = false;
        this.connect();
      });
    }
  }

  connect() {
    this.#closedByUser = false;
    if (this.#state !== 'disconnected') return;
    this.#setState('connecting');
    this.#clearReconnect();
    let ws;
    try {
      ws = new WebSocket(this.#url, PROTOCOL_SUBPROTOCOL);
    } catch (err) {
      this.#fail(`创建 WebSocket 失败: ${err.message}`);
      return;
    }
    this.#ws = ws;

    this.#connectTimer = setTimeout(() => {
      if (this.#state === 'connecting') {
        this.#lastError = '连接超时';
        try {
          ws.close();
        } catch { /* ignore */ }
      }
    }, this.#connectTimeoutMs);
    this.#connectTimer.unref?.();

    ws.addEventListener('open', () => this.#onOpen());
    ws.addEventListener('message', (ev) => this.#onMessage(ev));
    ws.addEventListener('close', (ev) => this.#onClose(ev));
    ws.addEventListener('error', () => {
      // 具体错误由 close 事件统一处理；这里只记一笔
      if (this.#state !== 'connected') this.#lastError = 'WebSocket 错误';
    });
  }

  async disconnect() {
    this.#closedByUser = true;
    this.#clearReconnect();
    const ws = this.#ws;
    this.#ws = null;
    this.#setState('disconnected');
    if (ws) {
      try {
        ws.close(1000, 'client shutdown');
      } catch { /* ignore */ }
    }
  }

  /**
   * 订阅话题。重复订阅同一话题会被合并（以最后一次的 type 为准）。
   * queue_length 由 rosbridge 侧限流，避免大消息把链路打满。
   */
  subscribe(topic, type, { queueLength = DEFAULT_QUEUE_LEN, throttleMs = 0 } = {}) {
    this.#subscriptions.set(topic, { type, queueLength, throttleMs });
    if (this.#state === 'connected') this.#sendSubscribe(topic);
  }

  unsubscribe(topic) {
    this.#subscriptions.delete(topic);
    if (this.#state === 'connected') {
      this.#send({ op: 'unsubscribe', topic, id: this.#subId(topic) });
    }
  }

  /** 发布一条消息。未连接时静默丢弃（调用方自己决定是否告警）。 */
  publish(topic, type, msg) {
    if (this.#state !== 'connected') return false;
    const ok = this.#send({ op: 'publish', topic, type, msg });
    if (ok) this.#messagesOut += 1;
    return ok;
  }

  #subId(topic) {
    // 固定 id：同一话题重复订阅时 rosbridge 会覆盖而不是叠加
    return `sub_${topic.replace(/[^A-Za-z0-9_]/g, '_')}`;
  }

  #sendSubscribe(topic) {
    const entry = this.#subscriptions.get(topic);
    if (!entry) return;
    const payload = {
      op: 'subscribe',
      id: this.#subId(topic),
      topic,
      type: entry.type,
      queue_length: entry.queueLength,
    };
    if (entry.throttleMs > 0) payload.throttle_rate = entry.throttleMs;
    this.#send(payload);
  }

  #send(obj) {
    const ws = this.#ws;
    if (!ws || ws.readyState !== 1) return false;
    try {
      ws.send(JSON.stringify(obj));
      return true;
    } catch (err) {
      this.#lastError = `发送失败: ${err.message}`;
      return false;
    }
  }

  #onOpen() {
    this.#clearConnectTimer();
    this.#attempt = 0;
    this.#setState('connected');
    this.#lastError = null;
    for (const topic of this.#subscriptions.keys()) this.#sendSubscribe(topic);
  }

  #onMessage(ev) {
    this.#messagesIn += 1;
    this.#lastMessageAt = Date.now();
    let text;
    const data = ev.data;
    if (typeof data === 'string') text = data;
    else if (data instanceof ArrayBuffer) text = Buffer.from(data).toString('utf8');
    else if (ArrayBuffer.isView(data)) text = Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
    else return;

    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    const op = msg.op;
    if (op === 'publish' || op === 'png') {
      // rosbridge 可直接把消息压成 PNG（compression="png"）；这里统一转回普通结构
      const payload = op === 'png' ? pngPayloadToMessage(msg) : msg.msg;
      if (!payload) return;
      this.emit('message', { topic: msg.topic, msg: payload });
      this.emit(`topic:${msg.topic}`, payload);
    } else if (op === 'status') {
      if (msg.level === 'error') this.#lastError = typeof msg.msg === 'string' ? msg.msg : 'rosbridge 错误';
      this.emit('status', msg);
    } else if (op === 'service_response') {
      this.emit('service', msg);
    }
  }

  #onClose() {
    this.#clearConnectTimer();
    this.#ws = null;
    const wasConnected = this.#state === 'connected';
    this.#setState('disconnected');
    this.emit('disconnect', { wasConnected, error: this.#lastError });
    if (this.#closedByUser) return;
    const delay = backoffMs(this.#attempt);
    this.#attempt += 1;
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = null;
      if (!this.#closedByUser) this.connect();
    }, delay);
    this.#reconnectTimer.unref?.();
  }

  #setState(next) {
    if (this.#state === next) return;
    this.#state = next;
    if (next === 'connected') this.#lastStatusAt = Date.now();
    this.emit('connection', { state: next, url: this.#url, error: this.#lastError });
  }

  #fail(detail) {
    this.#lastError = detail;
    this.#setState('disconnected');
    this.emit('connection', { state: 'error', url: this.#url, error: detail });
    if (this.#closedByUser) return;
    const delay = backoffMs(this.#attempt);
    this.#attempt += 1;
    this.#clearReconnect();
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = null;
      if (!this.#closedByUser) this.connect();
    }, delay);
    this.#reconnectTimer.unref?.();
  }

  #clearReconnect() {
    if (this.#reconnectTimer) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
    }
  }

  #clearConnectTimer() {
    if (this.#connectTimer) {
      clearTimeout(this.#connectTimer);
      this.#connectTimer = null;
    }
  }
}

/**
 * rosbridge 的 PNG 压缩消息格式：
 *   {op:'png', topic, msg:{data:'<base64 png>', ...其他字段}}
 * 解压需要解 PNG，这里不做（我们订阅的话题不启用 png 压缩）。
 * 保留该函数以便将来需要时给出明确错误，而不是把 base64 当数据用。
 */
function pngPayloadToMessage(msg) {
  if (msg && msg.msg && typeof msg.msg === 'object') {
    const out = { ...msg.msg };
    if (typeof out.data === 'string') {
      // 无法解码：明确标记，避免上层误用
      out.__pngBase64 = out.data;
      delete out.data;
    }
    return out;
  }
  return null;
}

// Pure-TypeScript JSON-RPC client for the Hermes Mobile proxy (/api/ws).
// No React Native imports: runs in RN and in Node (scripts/test-client.mjs) unchanged.

export type GatewayEvent = { type: string; session_id?: string; payload?: any };
type Pending = { resolve: (v: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> };
type WsFactory = (url: string, origin: string) => WebSocket;

export class HermesClient {
  private ws: WebSocket | null = null;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private listeners = new Set<(ev: GatewayEvent) => void>();
  private reconnectListeners = new Set<() => void>();
  private disconnectListeners = new Set<() => void>();
  private requestHandler: ((method: string, params: any) => Promise<any> | any) | null = null;
  private autoReconnect = false;
  private closedManually = false;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private connectPromise: Promise<void> | null = null;
  readonly baseUrl: string;
  private makeWs: WsFactory;

  constructor(baseUrl: string, makeWs: WsFactory, opts?: { autoReconnect?: boolean }) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.makeWs = makeWs;
    this.autoReconnect = opts?.autoReconnect ?? true;
  }

  get origin(): string {
    return new URL(this.baseUrl).origin;
  }

  connect(timeoutMs = 10000): Promise<void> {
    this.closedManually = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws && this.ws.readyState === 1) return Promise.resolve();
    if (this.connectPromise) return this.connectPromise;
    const wsUrl = this.baseUrl.replace(/^http/, 'ws') + '/api/ws';
    const promise = new Promise<void>((resolve, reject) => {
      const ws = this.makeWs(wsUrl, this.origin);
      this.ws = ws;
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.connectPromise = null;
        reject(new Error('WebSocket connect timeout'));
        try { ws.close(); } catch {}
      }, timeoutMs);
      ws.onopen = () => {
        clearTimeout(timer);
        const wasReconnect = this.reconnectAttempts > 0;
        this.reconnectAttempts = 0;
        if (!settled) {
          settled = true;
          this.connectPromise = null;
          resolve();
        }
        if (wasReconnect) {
          for (const fn of this.reconnectListeners) { try { fn(); } catch {} }
        }
      };
      ws.onerror = () => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          this.connectPromise = null;
          reject(new Error('WebSocket error'));
        }
      };
      ws.onclose = () => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          this.connectPromise = null;
          reject(new Error('WebSocket closed'));
        }
        for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new Error('Connection closed')); }
        this.pending.clear();
        if (this.ws === ws) this.ws = null;
        if (!this.closedManually) {
          for (const fn of this.disconnectListeners) { try { fn(); } catch {} }
          if (this.autoReconnect) this.scheduleReconnect();
        }
      };
      ws.onmessage = (m: MessageEvent) => this.onMessage(String(m.data));
    });
    this.connectPromise = promise;
    return promise;
  }

  private scheduleReconnect() {
    if (this.closedManually || this.reconnectTimer) return;
    const attempt = this.reconnectAttempts++;
    const base = Math.min(15000, 1000 * Math.pow(1.6, attempt));
    const jitter = Math.random() * 400;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.closedManually) return;
      this.connect().catch(() => {
        if (!this.closedManually && this.autoReconnect) this.scheduleReconnect();
      });
    }, base + jitter);
  }

  close() {
    this.closedManually = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.connectPromise = null;
    try { this.ws?.close(); } catch {}
    this.ws = null;
  }

  get connected(): boolean {
    return !!this.ws && this.ws.readyState === 1;
  }

  onEvent(fn: (ev: GatewayEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  onReconnect(fn: () => void): () => void {
    this.reconnectListeners.add(fn);
    return () => this.reconnectListeners.delete(fn);
  }

  onDisconnect(fn: () => void): () => void {
    this.disconnectListeners.add(fn);
    return () => this.disconnectListeners.delete(fn);
  }

  /** Server→client requests (approvals, clarify). */
  onRequest(fn: (method: string, params: any) => Promise<any> | any) {
    this.requestHandler = fn;
  }

  rpc<T = any>(method: string, params: Record<string, any> = {}, timeoutMs = 30000): Promise<T> {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== 1) { reject(new Error('Not connected to Hermes')); return; }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`RPC timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    });
  }

  private onMessage(raw: string) {
    let msg: any;
    try { msg = JSON.parse(raw); } catch { return; }
    if (msg.id !== undefined && !msg.method && this.pending.has(msg.id)) {
      const p = this.pending.get(msg.id)!;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else p.resolve(msg.result);
      return;
    }
    if (msg.method === 'event' && msg.params) {
      for (const fn of this.listeners) { try { fn(msg.params); } catch {} }
      return;
    }
    if (msg.id !== undefined && msg.method) {
      const reply = (body: any) => this.ws?.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...body }));
      if (!this.requestHandler) { reply({ error: { code: -32601, message: 'No handler on this client' } }); return; }
      Promise.resolve(this.requestHandler(msg.method, msg.params))
        .then((result) => reply({ result }))
        .catch((e) => reply({ error: { code: -32000, message: String(e?.message || e) } }));
    }
  }

  // ── REST helpers (same proxy, same auth) ──
  async postJson<T = any>(path: string, body: any): Promise<T> {
    const res = await fetch(this.baseUrl + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let d: any = {};
    try { d = JSON.parse(text); } catch { throw new Error(`HTTP ${res.status}`); }
    if (!res.ok) throw new Error(d.detail || d.error || `HTTP ${res.status}`);
    return d as T;
  }

  transcribe(wavDataUrl: string): Promise<{ transcript?: string }> {
    return this.postJson('/api/audio/transcribe', { data_url: wavDataUrl, mime_type: 'audio/wav' });
  }

  speak(text: string): Promise<{ data_url?: string }> {
    return this.postJson('/api/audio/speak', { text });
  }
}

/** Markdown → something pleasant to hear. */
export function speakable(md: string): string {
  return String(md || '')
    .replace(/```[\s\S]*?```/g, ' (code omitted) ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^\s*\|.*\|\s*$/gm, '')          // tables aren't listenable
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/[*_~>#]/g, '')
    .replace(/https?:\/\/\S+/g, 'a link')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Incrementally cuts streamed text into speakable sentences so TTS can start
 * before the reply finishes. push() returns any complete sentences; flush() the rest.
 */
export class SentenceChunker {
  private buf = '';
  private inCode = false;
  private minLen: number;
  private maxLen: number;
  constructor(minLen = 30, maxLen = 280) {
    this.minLen = minLen;
    this.maxLen = maxLen;
  }

  push(delta: string): string[] {
    this.buf += delta;
    const out: string[] = [];
    for (;;) {
      // Never cut inside a fenced code block.
      const fences = (this.buf.match(/```/g) || []).length;
      this.inCode = fences % 2 === 1;
      if (this.inCode) break;
      const re = /[.!?](?=\s)|\n{2,}|:\n/g;
      let cut = -1;
      let m: RegExpExecArray | null;
      while ((m = re.exec(this.buf))) {
        const end = m.index + m[0].length;
        if (end >= this.minLen) { cut = end; break; }
      }
      if (cut < 0 && this.buf.length > this.maxLen) {
        const sp = this.buf.lastIndexOf(' ', this.maxLen);
        cut = sp > this.minLen ? sp : this.maxLen;
      }
      if (cut < 0) break;
      const piece = speakable(this.buf.slice(0, cut));
      this.buf = this.buf.slice(cut);
      if (piece) out.push(piece);
    }
    return out;
  }

  flush(): string[] {
    const piece = speakable(this.buf);
    this.buf = '';
    return piece ? [piece] : [];
  }
}

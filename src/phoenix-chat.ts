/**
 * Minimal raw-WebSocket Phoenix Channels client for the Live Service
 * (live_service/ — the Elixir/Phoenix microservice). One socket carries
 * multiple topics:
 *   - `chat:<stream_id>` — native Phoenix chat (new_msg broadcasts)
 *   - `live:<stream_id>` — auction transport relay: client pushes
 *     "cmd" with the exact FastAPI room message; the Phoenix
 *     LiveChannel forwards it over its per-viewer FastAPI WebSocket
 *     and pushes every FastAPI frame (bids, timers, pins...) back.
 * The auction engine itself stays authoritative in FastAPI.
 *
 * Implements just enough of the Phoenix v2 JSON protocol: connect with
 * ?vsn=2.0.0&token=..., phx_join per topic, pushes, heartbeat.
 */
export type PhoenixChatMessage = {
  body?: string;
  username?: string;
  user_id?: string;
  inserted_at?: string;
};

type Callbacks = {
  onEvent: (topic: string, event: string, payload: Record<string, unknown>) => void;
  onJoinStatus?: (topic: string, joined: boolean) => void;
  onError?: (topic: string, reason: string) => void;
};

export class PhoenixLiveClient {
  private ws: WebSocket | null = null;
  private readonly joinedTopics = new Set<string>();
  private joinRefs = new Map<string, string>();
  private joinPayloads = new Map<string, Record<string, unknown>>();
  private closedByUser = false;
  private refCounter = 1;
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private attempts = 0;

  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly cb: Callbacks,
  ) {}

  /** Queue a topic join (sent on socket open / immediately if open). */
  join(topic: string, payload: Record<string, unknown> = {}): void {
    this.joinPayloads.set(topic, payload);
    this.joinRefs.set(topic, String(++this.refCounter));
    if (this.ws?.readyState === WebSocket.OPEN) this.sendJoin(topic);
  }

  connect(): void {
    this.closedByUser = false;
    this.open();
  }

  /** Push an event to a joined topic. Returns false when not joined. */
  sendTo(topic: string, event: string, payload: Record<string, unknown>): boolean {
    if (!this.joinedTopics.has(topic)) return false;
    return this.sendRaw({
      topic,
      event,
      payload,
      ref: String(++this.refCounter),
      join_ref: this.joinRefs.get(topic),
    });
  }

  close(): void {
    this.closedByUser = true;
    this.stopHeartbeat();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    try { this.ws?.close(); } catch { /* ignore */ }
    this.ws = null;
    this.joinedTopics.clear();
  }

  private sendJoin(topic: string): void {
    const ref = this.joinRefs.get(topic);
    if (!ref) return;
    const payload = this.joinPayloads.get(topic) || {};
    this.sendRaw({ topic, event: 'phx_join', payload, ref, join_ref: ref });
  }

  private open(): void {
    if (this.closedByUser) return;
    const url = `${this.baseUrl}/socket/websocket?vsn=2.0.0&token=${encodeURIComponent(this.token)}`;
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      this.attempts = 0;
      // Re-join every queued topic (initial connect + reconnects).
      // Join payloads are re-sent empty except display_name, which the
      // server only needs as a fallback when the token has no username
      // claim — socket-level identity comes from the verified token.
      for (const topic of this.joinRefs.keys()) this.sendJoin(topic);
      this.startHeartbeat();
    };
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data as string) as {
          topic?: string; event?: string; ref?: string; join_ref?: string;
          payload?: { status?: string; response?: { reason?: string } } & Record<string, unknown>;
        };
        const topic = msg.topic || '';
        if (msg.event === 'phx_reply' && msg.ref) {
          const joinedTopic = [...this.joinRefs.entries()].find(([, r]) => r === msg.ref)?.[0];
          if (joinedTopic) {
            const ok = msg.payload?.status === 'ok';
            if (ok) this.joinedTopics.add(joinedTopic);
            else this.joinedTopics.delete(joinedTopic);
            this.cb.onJoinStatus?.(joinedTopic, ok);
            if (!ok) this.cb.onError?.(joinedTopic, msg.payload?.response?.reason || 'join failed');
            return;
          }
          if (msg.payload?.status === 'error') {
            this.cb.onError?.(topic, msg.payload?.response?.reason || 'error');
          }
          return;
        }
        if (topic && msg.event && this.joinedTopics.has(topic)) {
          this.cb.onEvent(topic, msg.event, (msg.payload || {}) as Record<string, unknown>);
        }
      } catch { /* ignore non-JSON frames */ }
    };
    ws.onclose = () => {
      const wasJoined = [...this.joinedTopics];
      this.joinedTopics.clear();
      this.stopHeartbeat();
      for (const t of wasJoined) this.cb.onJoinStatus?.(t, false);
      if (!this.closedByUser && this.ws === ws) this.scheduleReconnect();
    };
    ws.onerror = () => {
      try { ws.close(); } catch { /* ignore */ }
    };
  }

  private scheduleReconnect(): void {
    if (this.closedByUser || this.reconnectTimer) return;
    const delay = Math.min(8000, 1000 * 2 ** this.attempts);
    this.attempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.open();
    }, delay);
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeat = setInterval(() => {
      this.sendRaw({
        topic: 'phoenix',
        event: 'heartbeat',
        payload: {},
        ref: String(++this.refCounter),
      });
    }, 30_000);
  }

  private stopHeartbeat(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
  }

  private sendRaw(obj: unknown): boolean {
    try {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
      this.ws.send(JSON.stringify(obj));
      return true;
    } catch {
      return false;
    }
  }
}

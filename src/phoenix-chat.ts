/**
 * Minimal raw-WebSocket Phoenix Channels client for the chat-only
 * Live Service (live_service/). Implements just enough of the Phoenix
 * v2 JSON protocol: connect with ?vsn=2.0.0&token=..., phx_join the
 * room topic, push "new_msg", heartbeat, receive broadcasts.
 *
 * Auctions/timers/bids do NOT use this — they stay on the FastAPI
 * WebSocket exactly as before.
 */
export type PhoenixChatMessage = {
  body?: string;
  username?: string;
  user_id?: string;
  inserted_at?: string;
};

type Callbacks = {
  onMessage: (msg: PhoenixChatMessage) => void;
  onStatus?: (joined: boolean) => void;
  onError?: (reason: string) => void;
};

export class PhoenixChatClient {
  private ws: WebSocket | null = null;
  private joined = false;
  private closedByUser = false;
  private readonly joinRef = '1';
  private refCounter = 1;
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private attempts = 0;

  constructor(
    private readonly baseUrl: string,
    private readonly topic: string,
    private readonly token: string,
    private readonly displayName: string,
    private readonly cb: Callbacks,
  ) {}

  connect(): void {
    this.closedByUser = false;
    this.open();
  }

  /** Returns true when the message was handed to the socket. */
  send(body: string): boolean {
    if (!this.joined || !this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    const ref = String(++this.refCounter);
    return this.sendRaw({
      topic: this.topic,
      event: 'new_msg',
      payload: { body },
      ref,
      join_ref: this.joinRef,
    });
  }

  close(): void {
    this.closedByUser = true;
    this.stopHeartbeat();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    try { this.ws?.close(); } catch { /* ignore */ }
    this.ws = null;
    this.joined = false;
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
      this.sendRaw({
        topic: this.topic,
        event: 'phx_join',
        payload: { display_name: this.displayName },
        ref: this.joinRef,
        join_ref: this.joinRef,
      });
      this.startHeartbeat();
    };
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data as string) as {
          topic?: string; event?: string; ref?: string;
          payload?: { status?: string; response?: { reason?: string } } & PhoenixChatMessage;
        };
        if (msg.topic === this.topic && msg.event === 'new_msg') {
          this.cb.onMessage((msg.payload || {}) as PhoenixChatMessage);
        } else if (msg.event === 'phx_reply' && msg.ref === this.joinRef) {
          const ok = msg.payload?.status === 'ok';
          this.joined = ok;
          this.cb.onStatus?.(ok);
          if (!ok) this.cb.onError?.(msg.payload?.response?.reason || 'join failed');
        } else if (msg.event === 'phx_reply' && msg.payload?.status === 'error') {
          this.cb.onError?.(msg.payload?.response?.reason || 'error');
        }
      } catch { /* ignore non-JSON frames */ }
    };
    ws.onclose = () => {
      const wasJoined = this.joined;
      this.joined = false;
      this.stopHeartbeat();
      if (wasJoined) this.cb.onStatus?.(false);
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

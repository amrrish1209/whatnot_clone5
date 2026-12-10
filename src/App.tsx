import { Suspense, lazy, useEffect, useMemo, useRef, useState } from 'react';

// LiveKit (WebRTC) is loaded only when a live room is opened, so the
// home feed bundle stays small; the product-video stage shows meanwhile.
const LiveKitStage = lazy(() => import('./components/LiveKitStage'));
import {
  AUCTION_SECONDS,
  CATEGORIES,
  fmt,
  fmtTime,
  type Lot,
  type Room,
} from './data';

type User = { id?: number; name: string; email: string; country: string; role?: string };
type Order = {
  id: string;
  title: string;
  seller: string;
  emoji: string;
  amount: number;
  buyerId?: number;
  sellerId?: number;
  status: 'Awaiting payment' | 'Paid' | 'Shipped' | 'Delivered' | 'Cancelled' | 'Refunded';
};
type View = 'home' | 'seller' | 'orders' | 'dashboard' | 'settings';
type WsEventMsg = {
  type?: string; product_id?: number; amount?: string; current_price?: string;
  remaining_seconds?: number; username?: string; user_id?: number; text?: string; status?: string; detail?: string;
  created_at?: string;
  messages?: { username?: string; user_id?: number; text?: string; created_at?: string }[];
};

const load = <T,>(key: string, fallback: T): T => {
  try {
    const v = localStorage.getItem(key);
    return v ? (JSON.parse(v) as T) : fallback;
  } catch {
    return fallback;
  }
};
const save = (key: string, v: unknown) => {
  try {
    localStorage.setItem(key, JSON.stringify(v));
  } catch {
    /* ignore */
  }
};

// Per-tab login storage: the signed-in user/token live in sessionStorage,
// so each tab sees ONLY its own account — tabs never share or leak logins.
const loadSession = <T,>(key: string, fallback: T): T => {
  try {
    const v = sessionStorage.getItem(key);
    return v ? (JSON.parse(v) as T) : fallback;
  } catch {
    return fallback;
  }
};
const saveSession = (key: string, v: unknown) => {
  try {
    if (v == null) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, JSON.stringify(v));
  } catch {
    /* ignore */
  }
};

// A tab opened via Sign up / Log in (?auth=...) must start logged OUT:
// browsers clone the opener tab's sessionStorage into the new tab, so
// clear any inherited login before the app initializes its state.
try {
  const authParam = new URLSearchParams(window.location.search).get('auth');
  if (authParam === 'login' || authParam === 'signup') {
    sessionStorage.removeItem('bidlive-session-user');
    sessionStorage.removeItem('bidlive-session-token');
    sessionStorage.removeItem('bidlive-active-email');
  }
} catch {
  /* ignore */
}
const incrementFor = (amount: number) =>
  amount < 20 ? 1 : amount < 100 ? 2 : amount < 300 ? 5 : 10;

/* ------------------------- Backend API (FastAPI) ------------------------- */
const API_URL: string = (import.meta.env.VITE_API_URL || '').trim().replace(/\/$/, '') || 'http://localhost:8000';

class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Resolve a stored media path (uploaded "/media/..." or a pasted link) to a playable URL. */
function mediaSrc(url?: string): string | undefined {
  const u = (url ?? '').trim();
  if (!u) return undefined;
  if (/^(https?:|blob:|data:)/i.test(u)) return u;
  return u.startsWith('/') ? `${API_URL}${u}` : `${API_URL}/${u}`;
}

/** Upload a product video file (seller token required); returns its "/media/..." path. */
async function uploadVideo(file: File, token: string | null): Promise<string> {
  const form = new FormData();
  form.append('file', file);
  const res = await fetch(`${API_URL}/media/video`, {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: form,
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const detail = (data as { detail?: unknown } | null)?.detail;
    throw new ApiError(res.status, typeof detail === 'string' ? detail : `Upload failed (${res.status})`);
  }
  return String((data as { url: string }).url);
}

async function apiJson<T>(path: string, opts: { method?: string; body?: unknown; token?: string | null } = {}): Promise<T> {
  const method = opts.method ?? 'GET';
  // Network failures (e.g. free-tier backend still waking up) are retried
  // with backoff for reads and auth/payment calls. Other POSTs (bids,
  // orders) are not retried, to avoid duplicating a request whose
  // response was lost after the server processed it.
  const retryable = method === 'GET' || path.startsWith('/auth/') || path.startsWith('/payments/');
  const maxAttempts = retryable ? 6 : 1;
  const delays = [0, 2000, 4000, 8000, 13000, 18000]; // ~45s total: covers free-tier spin-up
  let lastError: unknown = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, delays[attempt] ?? 5000));
    let res: Response;
    try {
      res = await fetch(`${API_URL}${path}`, {
        method,
        headers: {
          'Content-Type': 'application/json',
          ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
        },
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      });
    } catch (err) {
      lastError = err;
      continue;
    }
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      const detail = (data as { detail?: unknown } | null)?.detail;
      let message = `Request failed (${res.status})`;
      if (typeof detail === 'string') message = detail;
      else if (Array.isArray(detail)) message = detail.map((d) => (d as { msg?: string })?.msg ?? 'Invalid input').join('; ');
      throw new ApiError(res.status, message);
    }
    return data as T;
  }
  throw lastError;
}

const emojiForCategory = (cat: string) => {
  const c = cat.toLowerCase();
  if (c.includes('trend')) return '🔥';
  if (c.includes('sneak') || c.includes('shoe')) return '👟';
  if (c.includes('comic')) return '📚';
  if (c.includes('card')) return '🃏'; // before 'car': "trading cards" is not a car
  if (c.includes('car') || c.includes('truck')) return '🚗';
  if (c.includes('dress')) return '👗';
  if (c.includes('coin')) return '🪙';
  if (c.includes('money') || c.includes('cash')) return '💵';
  if (c.includes('beauty')) return '💄';
  if (c.includes('toy')) return '🧸';
  if (c.includes('fashion') || c.includes('cloth')) return '👕';
  return '🎁';
};
const hueForString = (s: string) => {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) % 360;
  return h;
};

type ApiStream = { id: number; seller_id: number; title: string; category: string; status: string; viewer_count: number };
type ApiProduct = {
  id: number; stream_id: number; seller_id: number; title: string; description: string;
  category: string; condition: string; image_url: string; video_url: string;
  starting_price: string; buy_now_price: string | null;
  current_price: string; status: string; queue_position: number;
};
type ApiPaymentMethod = { id: number; brand: string; last4: string; is_default: boolean };
type ApiOrder = {
  id: number; product_id: number; stream_id: number; buyer_id: number; seller_id: number;
  amount: string; status: string;
};

async function fetchBackendRooms(): Promise<Room[]> {
  const streams = await apiJson<ApiStream[]>('/streams');
  const rooms: Room[] = [];
  for (const s of streams) {
    const products = await apiJson<ApiProduct[]>(`/streams/${s.id}/products`).catch(() => [] as ApiProduct[]);
    const lots: Lot[] = products.map((p) => ({
      id: `be-product-${p.id}`,
      backendId: p.id,
      backendStatus: p.status,
      title: p.title,
      detail: p.description || 'Listed via the backend API.',
      condition: p.condition || 'See seller',
      emoji: emojiForCategory(p.category),
      videoUrl: p.video_url || undefined,
      imageUrl: p.image_url || undefined,
      hue: hueForString(p.title),
      startPrice: Number(p.starting_price),
      currentBid: Number(p.current_price),
      buyNow: p.buy_now_price ? Number(p.buy_now_price) : undefined,
      endsInSec: p.status === 'live' ? AUCTION_SECONDS : 0,
      bids: [],
      sold: p.status === 'sold',
    }));
    const firstLive = lots.findIndex((l) => l.backendStatus === 'live');
    rooms.push({
      id: `be-stream-${s.id}`,
      backendId: s.id,
      backendSellerId: s.seller_id,
      seller: `Seller #${s.seller_id}`,
      handle: `@seller-${s.seller_id}`,
      followers: '—',
      rating: 5,
      title: s.title,
      category: s.category || 'Collectibles',
      viewers: s.viewer_count || 128,
      hue: hueForString(s.title),
      emoji: emojiForCategory(s.category),
      lots: lots.length ? lots : [{
        id: `be-stream-${s.id}-empty`, backendId: undefined, backendStatus: 'queued',
        title: 'First lot coming up…', detail: 'The seller has not queued any products yet.',
        condition: '—', emoji: '🎁', hue: hueForString(s.title), startPrice: 1, currentBid: 1,
        endsInSec: 0, bids: [], sold: true,
      }],
      lotIndex: firstLive >= 0 ? firstLive : 0,
      chat: [{ user: 'System', text: 'Connected to the backend — bids here are real API bids.' }],
      endedLots: [],
    });
  }
  return rooms;
}

async function fetchBackendOrders(token: string): Promise<Order[]> {
  const list = await apiJson<ApiOrder[]>('/orders', { token });
  const orders: Order[] = [];
  for (const o of list) {
    const product = await apiJson<ApiProduct>(`/products/${o.product_id}`, { token }).catch(() => null);
    const statusMap: Record<string, Order['status']> = {
      pending_payment: 'Awaiting payment',
      paid: 'Paid',
      shipped: 'Shipped',
      delivered: 'Delivered',
      cancelled: 'Cancelled',
      refunded: 'Refunded',
    };
    orders.push({
      id: `be-order-${o.id}`,
      title: product?.title ?? `Product #${o.product_id}`,
      seller: `Seller #${o.seller_id}`,
      emoji: product ? emojiForCategory(product.category) : '🎁',
      amount: Number(o.amount),
      buyerId: o.buyer_id,
      sellerId: o.seller_id,
      status: statusMap[o.status] ?? 'Paid',
    });
  }
  return orders;
}

type BeforeInstallPromptEvent = Event & {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
};

export default function App() {
  const [user, setUser] = useState<User | null>(() => loadSession<User | null>('bidlive-session-user', null));
  const [token, setToken] = useState<string | null>(() => loadSession<string | null>('bidlive-session-token', null));
  const [backendOrders, setBackendOrders] = useState<Order[]>([]);
  const [rooms, setRooms] = useState<Room[]>([]);
  const [following, setFollowing] = useState<string[]>(() => load('bidlive-following', []));
  const [view, setView] = useState<View>('home');
  const [openRoomId, setOpenRoomId] = useState<string | null>(null);
  const [authOpen, setAuthOpen] = useState<null | 'signup' | 'login'>(() => {
    const p = new URLSearchParams(window.location.search).get('auth');
    return p === 'signup' || p === 'login' ? p : null;
  });
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<string>('All');
  const [productLot, setProductLot] = useState<Lot | null>(null);
  const [toast, setToast] = useState('');
  const [accountOpen, setAccountOpen] = useState(false);
  // PWA install (phone app): capture Chrome's install prompt; hide the
  // banner entirely when already running installed/standalone.
  const [installPrompt, setInstallPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [installDismissed, setInstallDismissed] = useState(() => {
    try { return localStorage.getItem('bidlive-install-dismissed') === '1'; } catch { return false; }
  });
  const [isStandalone] = useState(
    () =>
      window.matchMedia?.('(display-mode: standalone)').matches ||
      (window.navigator as unknown as { standalone?: boolean }).standalone === true,
  );
  useEffect(() => {
    const onPrompt = (e: Event) => {
      e.preventDefault();
      setInstallPrompt(e as BeforeInstallPromptEvent);
    };
    const onInstalled = () => {
      setInstallPrompt(null);
      setInstallDismissed(true);
    };
    window.addEventListener('beforeinstallprompt', onPrompt);
    window.addEventListener('appinstalled', onInstalled);
    return () => {
      window.removeEventListener('beforeinstallprompt', onPrompt);
      window.removeEventListener('appinstalled', onInstalled);
    };
  }, []);
  const dismissInstall = () => {
    setInstallDismissed(true);
    try { localStorage.setItem('bidlive-install-dismissed', '1'); } catch { /* ignore */ }
  };
  const promptInstall = async () => {
    if (!installPrompt) return;
    await installPrompt.prompt();
    const choice = await installPrompt.userChoice.catch(() => null);
    if (choice?.outcome === 'accepted') setInstallPrompt(null);
  };
  const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent);
  const showInstallBanner = !isStandalone && !installDismissed && (!!installPrompt || isIOS);
  const openRoomIdRef = useRef<string | null>(null);
  openRoomIdRef.current = openRoomId;

  useEffect(() => saveSession('bidlive-session-user', user), [user]);
  useEffect(() => saveSession('bidlive-session-token', token), [token]);
  // Clear legacy shared-login keys from the previous multi-account version.
  useEffect(() => {
    try {
      localStorage.removeItem('bidlive-accounts');
      localStorage.removeItem('bidlive-user');
      localStorage.removeItem('bidlive-token');
    } catch { /* ignore */ }
  }, []);
  useEffect(() => save('bidlive-following', following), [following]);

  // Validate a stored JWT against the backend on load.
  useEffect(() => {
    if (!token) return;
    apiJson<{ id: number; full_name: string; username: string; email: string; country: string; role: string }>(
      '/auth/me', { token },
    )
      .then((me) => setUser({ id: me.id, name: me.full_name || me.username, email: me.email, country: me.country, role: me.role }))
      .catch((err) => {
        if (err instanceof ApiError && err.status === 401) setToken(null);
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Load real backend streams (the only rooms there are), once.
  const backendRoomsLoaded = useRef(false);
  useEffect(() => {
    if (backendRoomsLoaded.current) return;
    backendRoomsLoaded.current = true;
    fetchBackendRooms()
      .then((backendRooms) => {
        if (backendRooms.length) setRooms(backendRooms);
      })
      .catch(() => { /* backend offline — empty feed until the API is up */ });
  }, []);

  const refreshBackendOrders = () => {
    if (!token) return;
    fetchBackendOrders(token).then(setBackendOrders).catch(() => {});
  };

  const roomsRefreshing = useRef(false);
  const refreshRooms = () => {
    if (roomsRefreshing.current || openRoomIdRef.current !== null) return;
    roomsRefreshing.current = true;
    fetchBackendRooms()
      .then((fresh) => { if (openRoomIdRef.current === null) setRooms(fresh); })
      .catch(() => {})
      .finally(() => { roomsRefreshing.current = false; });
  };

  // Live feed: backend pushes stream/product changes over /ws/feed so the
  // home list updates without a reload. Polling is a fallback.
  useEffect(() => {
    let cancelled = false;
    let ws: WebSocket | null = null;
    let retry: ReturnType<typeof setTimeout> | null = null;
    const feedTypes = ['stream_created', 'stream_updated', 'product_created', 'product_updated', 'bid_placed', 'auction_ended'];
    const connect = () => {
      if (cancelled) return;
      ws = new WebSocket(`${API_URL.replace(/^http/, 'ws')}/ws/feed`);
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data as string) as { type?: string };
          if (msg.type && feedTypes.includes(msg.type)) refreshRooms();
        } catch { /* ignore non-JSON frames */ }
      };
      ws.onclose = () => { if (!cancelled) retry = setTimeout(connect, 2000); };
    };
    connect();
    const iv = setInterval(() => {
      if (document.visibilityState === 'visible') refreshRooms();
    }, 10000);
    return () => { cancelled = true; if (retry) clearTimeout(retry); clearInterval(iv); ws?.close(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (token) refreshBackendOrders();
    else setBackendOrders([]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);
  useEffect(() => {
    if (view === 'orders') refreshBackendOrders();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view]);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(''), 3200);
    return () => clearTimeout(t);
  }, [toast]);

  // Canonical app entry is ?app=1 (no phone-frame page anymore).
  // Visiting "/" adds app=1 to the URL without reloading the page.
  useEffect(() => {
    if (window.location.pathname !== '/') return;
    const params = new URLSearchParams(window.location.search);
    if (!params.has('app')) {
      params.set('app', '1');
      window.history.replaceState({}, '', `${window.location.pathname}?${params.toString()}`);
    }
  }, []);

  const logoutAccount = () => {
    setUser(null);
    setToken(null);
    setAccountOpen(false);
    setToast('Logged out.');
  };

  // Open sign-up/log-in in a NEW tab: that tab becomes the new account,
  // this tab keeps its current account untouched (per-tab session).
  const openAuthInNewTab = (mode: 'login' | 'signup') => {
    window.open(`${window.location.origin}/?auth=${mode}`, '_blank', 'noopener');
  };

  const requireUser = (action: () => void) => {
    if (!user) {
      setToast('Log in or sign up to do that.');
      setAuthOpen('signup');
      return;
    }
    action();
  };

  // Real-time events from the backend WebSocket (chat, bids, countdown
  // start/extension, auction end) — all from real accounts.
  const handleWsEvent = (roomId: string, msg: WsEventMsg) => {
    if (msg.type === 'error') {
      setToast(msg.detail || 'Something went wrong');
      return;
    }
    if (msg.type === 'chat_history') {
      const messages = (msg.messages ?? []).map((m) => ({
        user: m.username || `user-${m.user_id}`,
        text: m.text ?? '',
        at: m.created_at,
      }));
      if (messages.length) {
        setRooms((prev) => prev.map((r) => r.id !== roomId ? r : { ...r, chat: messages.slice(-100) }));
      }
      return;
    }
    if (msg.type === 'chat') {
      setRooms((prev) => prev.map((r) => r.id !== roomId ? r : {
        ...r,
        chat: [...r.chat.slice(-99), { user: msg.username || `user-${msg.user_id}`, text: msg.text ?? '', at: msg.created_at }],
      }));
      return;
    }
    if (!['auction_started', 'bid_placed', 'auction_extended', 'auction_ended'].includes(msg.type ?? '')) return;
    setRooms((prev) => prev.map((r) => {
      if (r.id !== roomId) return r;
      const idx = r.lots.findIndex((l) => l.backendId === msg.product_id);
      if (idx < 0) return r;
      const lots = r.lots.map((l, i) => {
        if (i !== idx) return l;
        if (msg.type === 'auction_started') {
          return { ...l, sold: false, backendStatus: 'live', currentBid: Number(msg.current_price ?? l.currentBid), endsInSec: msg.remaining_seconds ?? l.endsInSec };
        }
        if (msg.type === 'bid_placed') {
          return { ...l, backendStatus: 'live', currentBid: Number(msg.current_price ?? msg.amount ?? l.currentBid), endsInSec: msg.remaining_seconds ?? l.endsInSec, bids: [{ user: msg.username || `user-${msg.user_id}`, amount: Number(msg.amount ?? 0), at: 'now' }, ...l.bids] };
        }
        if (msg.type === 'auction_ended') {
          return { ...l, sold: msg.status === 'sold', backendStatus: msg.status, currentBid: msg.amount ? Number(msg.amount) : l.currentBid };
        }
        return l; // auction_extended: countdown handled in LiveRoom
      });
      if (msg.type === 'auction_ended') {
        const next = lots.findIndex((l, i) => i > idx && !l.sold);
        return {
          ...r, lots,
          lotIndex: next >= 0 ? next : idx,
          chat: [...r.chat.slice(-99), { user: 'System', text: msg.status === 'sold' ? `Sold for ${fmt(Number(msg.amount ?? 0))}!` : 'Auction ended — no winning bid.' }],
        };
      }
      return { ...r, lots };
    }));
    if (msg.type === 'auction_ended') refreshBackendOrders();
  };

  const placeBackendBid = (room: Room, lot: Lot, custom?: number) => {
    if (!user) return;
    if (!token) {
      setToast('Log in to bid.');
      setAuthOpen('login');
      return;
    }
    const min = lot.currentBid + incrementFor(lot.currentBid);
    const amount = custom && custom >= min ? custom : min;
    if (custom && custom < min) {
      setToast(`Minimum bid is ${fmt(min)}`);
      return;
    }
    apiJson(`/products/${lot.backendId}/bids`, {
      method: 'POST',
      body: { amount: String(amount) },
      token,
    })
      .then(async () => {
        const p = await apiJson<ApiProduct>(`/products/${lot.backendId}`, { token });
        const soldNow = p.status === 'sold';
        setRooms((prev) =>
          prev.map((r) =>
            r.id !== room.id
              ? r
              : {
                  ...r,
                  chat: [...r.chat.slice(-99), { user: 'System', text: soldNow ? `Sold to you for ${fmt(Number(p.current_price))}!` : `You bid ${fmt(amount)} — confirmed by the backend.` }],
                  lots: r.lots.map((l, i) =>
                    i === r.lotIndex
                      ? { ...l, currentBid: Number(p.current_price), sold: soldNow, backendStatus: p.status, bids: [{ user: user.name, amount: Number(p.current_price), at: 'now' }, ...l.bids] }
                      : l,
                  ),
                  lotIndex: soldNow && r.lotIndex < r.lots.length - 1 ? r.lotIndex + 1 : r.lotIndex,
                },
          ),
        );
        if (soldNow) setToast(`Won “${lot.title}” — it will appear in Orders once paid status syncs.`);
        refreshBackendOrders();
      })
      .catch((err) => {
        setToast(err instanceof ApiError ? err.message : 'Backend unreachable right now — if the server was asleep, wait a minute and try again.');
      });
  };

  const placeBid = (room: Room, custom?: number) => {
    const lot = room.lots[room.lotIndex];
    if (!lot || lot.sold || !user || lot.backendId === undefined) return;
    placeBackendBid(room, lot, custom);
  };

  const buyNow = (room: Room) => {
    const lot = room.lots[room.lotIndex];
    if (!lot?.buyNow || !user || lot.backendId === undefined) return;
    placeBackendBid(room, lot, lot.buyNow);
  };

  const toggleFollow = (handle: string) => {
    requireUser(() => {
      setFollowing((prev) =>
        prev.includes(handle) ? prev.filter((h) => h !== handle) : [...prev, handle],
      );
    });
  };

  const filteredRooms = useMemo(() => {
    const q = query.trim().toLowerCase();
    return rooms.filter((r) => {
      if (category !== 'All' && r.category !== category) return false;
      if (!q) return true;
      const hay = `${r.title} ${r.seller} ${r.category} ${r.lots.map((l) => l.title).join(' ')}`.toLowerCase();
      return hay.includes(q);
    });
  }, [rooms, query, category]);

  const openRoom = rooms.find((r) => r.id === openRoomId) ?? null;

  const go = (v: View) => {
    setView(v);
    setOpenRoomId(null);
    window.scrollTo({ top: 0 });
  };

  const actionableOrders = backendOrders.filter(
    (o) =>
      (o.buyerId === user?.id && o.status === 'Awaiting payment') ||
      (o.sellerId === user?.id && o.status === 'Paid'),
  ).length;

  return (
    <div className="app">
      <header className={'topbar' + (view === 'home' && !openRoom ? ' on-yellow' : '')}>
        <button className="logo" onClick={() => go('home')} aria-label="Whatnot home">
          <span className="logo-mark">w</span>whatnot
        </button>
        <div className="searchbox" role="search">
          <span aria-hidden>🔎</span>
          <input
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setView('home');
              setOpenRoomId(null);
            }}
            placeholder="Search shows, sellers and products…"
            aria-label="Search shows, sellers and products"
          />
        </div>
        <nav className="topnav">
          <button className="linkbtn" onClick={() => go('seller')}>Become a Seller</button>
          {user ? (
            <>
              <button className="linkbtn" onClick={() => go('orders')}>
                Orders{actionableOrders > 0 && (
                  <span className="badge">{actionableOrders}</span>
                )}
              </button>
              <div className="account-menu-wrap">
                <button
                  className="avatar"
                  title={user.email}
                  aria-label="Account menu"
                  aria-haspopup="menu"
                  aria-expanded={accountOpen}
                  onClick={() => setAccountOpen((o) => !o)}
                >
                  {user.name.slice(0, 1).toUpperCase()}
                </button>
                {accountOpen && (
                  <>
                    <div className="account-backdrop" onClick={() => setAccountOpen(false)} />
                    <div className="account-menu" role="menu">
                      <div className="account-menu-head">
                        <span className="avatar" aria-hidden>{user.name.slice(0, 1).toUpperCase()}</span>
                        <div className="seller-meta">
                          <strong>{user.name}</strong>
                          <span className="muted small block">{user.email}</span>
                          <span className="role-pill">{user.role === 'seller' ? 'Seller' : 'Buyer'}</span>
                        </div>
                      </div>
                      <button className="menu-item" role="menuitem" onClick={() => { setAccountOpen(false); go('settings'); }}>Account &amp; settings</button>
                      <button className="menu-item" role="menuitem" onClick={() => { setAccountOpen(false); go('orders'); }}>My Orders</button>
                      {user.role === 'seller' ? (
                        <button className="menu-item" role="menuitem" onClick={() => { setAccountOpen(false); go('dashboard'); }}>My Studio</button>
                      ) : (
                        <button className="menu-item" role="menuitem" onClick={() => { setAccountOpen(false); go('seller'); }}>Become a seller</button>
                      )}
                      <button className="menu-item" role="menuitem" onClick={logoutAccount}>
                        Log out
                      </button>
                    </div>
                  </>
                )}
              </div>
            </>
          ) : (
            <>
              <button className="linkbtn" onClick={() => openAuthInNewTab('login')}>Log in</button>
              <button className="btn primary" onClick={() => openAuthInNewTab('signup')}>Sign up</button>
            </>
          )}
        </nav>
      </header>

      {showInstallBanner && (
        <div className="pwa-install-banner" role="region" aria-label="Install Whatnot app">
          <div className="pwa-install-text">
            <strong>📱 Install Whatnot as an app</strong>
            <span>
              {installPrompt
                ? 'Full-screen phone app — no browser bars.'
                : 'Tap Share, then “Add to Home Screen”.'}
            </span>
          </div>
          {installPrompt && (
            <button className="btn primary small" onClick={() => void promptInstall()}>
              Install
            </button>
          )}
          <button className="pwa-install-close" onClick={dismissInstall} aria-label="Dismiss install banner">
            ✕
          </button>
        </div>
      )}

      {openRoom ? (
        <LiveRoom
          room={openRoom}
          user={user}
          following={following.includes(openRoom.handle)}
          onBack={() => setOpenRoomId(null)}
          onFollow={() => toggleFollow(openRoom.handle)}
          onBid={(custom) => requireUser(() => placeBid(openRoom, custom))}
          onBuyNow={() => requireUser(() => buyNow(openRoom))}
          onProduct={setProductLot}
          onChat={(text) =>
            setRooms((prev) =>
              prev.map((r) =>
                r.id === openRoom.id
                  ? { ...r, chat: [...r.chat.slice(-99), { user: user?.name ?? 'Guest', text, at: new Date().toISOString() }] }
                  : r,
              ),
            )
          }
          token={token}
          onWsEvent={(msg) => handleWsEvent(openRoom.id, msg)}
          notify={setToast}
        />
      ) : view === 'seller' ? (
        <SellerPage
          onStart={() => (user ? go('dashboard') : setAuthOpen('signup'))}
          onBrowse={() => go('home')}
        />
      ) : view === 'orders' ? (
        <OrdersPage
          token={token}
          userId={user?.id}
          role={user?.role}
          orders={backendOrders}
          onPay={(id, newStatus) => {
            const oid = Number(id.replace('be-order-', ''));
            if (!token || Number.isNaN(oid)) return;
            apiJson(`/orders/${oid}/status`, { method: 'PATCH', body: { status: newStatus }, token })
              .then(() => refreshBackendOrders())
              .catch((err) => setToast(err instanceof ApiError ? err.message : 'Backend unreachable'));
          }}
          onBrowse={() => go('home')}
        />
      ) : view === 'settings' ? (
        <SettingsPage
          user={user}
          token={token}
          onUserUpdate={setUser}
          onLogout={() => { logoutAccount(); go('home'); }}
          go={go}
        />
      ) : view === 'dashboard' ? (
        <Dashboard
          user={user}
          token={token}
          onCreate={async (room) => {
            if (token) {
              try {
                const stream = await apiJson<ApiStream>('/streams', {
                  method: 'POST',
                  body: { title: room.title, category: room.category },
                  token,
                });
                const lot0 = room.lots[0];
                const product = await apiJson<ApiProduct>(`/streams/${stream.id}/products`, {
                  method: 'POST',
                  body: {
                    title: lot0.title,
                    description: lot0.detail,
                    category: room.category,
                    condition: lot0.condition,
                    image_url: lot0.imageUrl ?? '',
                    video_url: lot0.videoUrl ?? '',
                    starting_price: String(lot0.startPrice),
                    buy_now_price: lot0.buyNow ? String(lot0.buyNow) : null,
                  },
                  token,
                });
                await apiJson(`/streams/${stream.id}/status`, { method: 'PATCH', body: { status: 'live' }, token }).catch(() => {});
                // Lot stays queued: the seller pins/starts it in the room (30s auction).
                const backendRooms = await fetchBackendRooms();
                const mine = backendRooms.find((r) => r.backendId === stream.id);
                if (mine) {
                  setRooms((prev) => [mine, ...prev.filter((r) => r.id !== mine.id)]);
                  setView('home');
                  setOpenRoomId(mine.id);
                  setToast('Your show is live on the backend!');
                  return;
                }
              } catch (err) {
                setToast(err instanceof ApiError ? err.message : 'Backend unreachable right now — if the server was asleep, wait a minute and try again.');
                return;
              }
            } else {
              setToast('Log in with a seller account to go live.');
              setAuthOpen('signup');
              return;
            }
          }}
        />
      ) : (
        <Home
          rooms={filteredRooms}
          totalRooms={rooms.length}
          category={category}
          setCategory={(c) => {
            setCategory(c);
            setView('home');
          }}
          following={following}
          user={user}
          onOpen={(id) => setOpenRoomId(id)}
          onFollow={toggleFollow}
          onProduct={setProductLot}
          onSeller={() => go('seller')}
          onJoin={() => openAuthInNewTab('signup')}
        />
      )}

      <Footer go={go} setToast={setToast} />

      <nav className="mobile-nav" aria-label="Primary">
        <button className={view === 'home' && !openRoom ? 'active' : ''} onClick={() => go('home')}>
          <span className="mobile-nav-icon" aria-hidden>🏠</span>Home
        </button>
        <button className={view === 'seller' ? 'active' : ''} onClick={() => go('seller')}>
          <span className="mobile-nav-icon" aria-hidden>▶</span>Sell
        </button>
        <button className={view === 'orders' ? 'active' : ''} onClick={() => (user ? go('orders') : setAuthOpen('login'))}>
          <span className="mobile-nav-icon" aria-hidden>🧾</span>Orders
        </button>
        <button className={view === 'settings' ? 'active' : ''} onClick={() => (user ? go('settings') : setAuthOpen('login'))}>
          <span className="mobile-nav-icon nav-avatar" aria-hidden>{user ? user.name.slice(0, 1).toUpperCase() : '👤'}</span>Account
        </button>
      </nav>

      {authOpen && (
        <AuthModal
          mode={authOpen}
          setMode={setAuthOpen}
          onClose={() => setAuthOpen(null)}
          onSuccess={(u, tok) => {
            setUser(u);
            setToken(tok);
            if (new URLSearchParams(window.location.search).has('auth')) {
              const clean = new URL(window.location.href);
              clean.searchParams.delete('auth');
              window.history.replaceState({}, '', clean.toString());
            }
            setAuthOpen(null);
            setToast(`Welcome${u.name ? ', ' + u.name.split(' ')[0] : ''}! Signed in as ${u.email}.`);
          }}
        />
      )}

      {productLot && (
        <ProductModal lot={productLot} onClose={() => setProductLot(null)} />
      )}

      {toast && <div className="toast" role="status">{toast}</div>}
    </div>
  );
}

/* ---------------------------------- Home ---------------------------------- */

function Home(props: {
  rooms: Room[];
  totalRooms: number;
  category: string;
  setCategory: (c: string) => void;
  following: string[];
  user: User | null;
  onOpen: (id: string) => void;
  onFollow: (h: string) => void;
  onProduct: (l: Lot) => void;
  onSeller: () => void;
  onJoin: () => void;
}) {
  const { rooms, category, setCategory, following } = props;
  return (
    <main>
      <section className="live-drop">
        <div>
          <h2>🔥 LIVE DROP EVENT</h2>
          <p>Tap any stream — the seller pins a lot, then you have 30 seconds to bid.</p>
        </div>
        <button className="btn live-drop-btn" onClick={props.onSeller}>+ Go Live</button>
      </section>

      <section>
        <div className="section-head">
          <h2>Live now</h2>
          <span className="muted">{rooms.length} of {props.totalRooms} shows</span>
        </div>
        <div className="chips" role="tablist" aria-label="Categories">
          {CATEGORIES.map((c) => (
            <button
              key={c}
              role="tab"
              aria-selected={category === c}
              className={'chip' + (category === c ? ' active' : '')}
              onClick={() => setCategory(c)}
            >
              {c}
            </button>
          ))}
        </div>

        {rooms.length === 0 ? (
          <p className="empty">{props.totalRooms === 0 ? 'No live shows right now. Sellers can go live from My Studio — buyers save a card in Orders before bidding.' : 'No live shows match your search. Try another category or clear the search.'}</p>
        ) : (
          <div className="grid">
            {rooms.map((room) => {
              const lot = room.lots[room.lotIndex];
              const ended = lot?.sold && room.lotIndex === room.lots.length - 1;
              return (
                <article key={room.id} className="card">
                  <button
                    className="card-cover"
                    style={{ background: `linear-gradient(135deg, hsl(${room.hue} 80% 45%), hsl(${(room.hue + 60) % 360} 85% 30%))` }}
                    onClick={() => props.onOpen(room.id)}
                    aria-label={`Watch ${room.seller}`}
                  >
                    <span className="live-pill">{ended ? 'ENDED' : '● LIVE'}</span>
                    <span className="viewers">👁 {room.viewers.toLocaleString()}</span>
                    {lot ? <LotMedia lot={lot} variant="cover" /> : <span className="cover-emoji">{room.emoji}</span>}
                    {lot && (
                      <span
                        className="card-lot-overlay"
                        onClick={(e) => { e.stopPropagation(); props.onProduct(lot); }}
                      >
                        <span className="lot-title">{lot.emoji} {lot.title}</span>
                        <span className="card-lot-row">
                          <span className="card-price">{lot.sold ? 'Sold' : fmt(lot.currentBid)}</span>
                          <span className="bid-pill">{lot.sold ? 'SOLD' : 'BID'}</span>
                        </span>
                      </span>
                    )}
                  </button>
                  <div className="card-body">
                    <button className="card-title" onClick={() => props.onOpen(room.id)}>{room.title}</button>
                    <div className="seller-row">
                      <span className="avatar sm" aria-hidden>{room.seller.slice(0, 1)}</span>
                      <div className="seller-meta">
                        <button className="seller-name" onClick={() => props.onOpen(room.id)}>{room.seller}</button>
                        <span className="muted small">{room.handle} · ★ {room.rating}</span>
                      </div>
                      <button
                        className={'btn small' + (following.includes(room.handle) ? ' ghost' : ' primary')}
                        onClick={() => props.onFollow(room.handle)}
                      >
                        {following.includes(room.handle) ? 'Following' : 'Follow'}
                      </button>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>

      <section className="dark-band" id="how">
        <p className="eyebrow light">How it works</p>
        <h2>Join the fun</h2>
        <p className="band-sub">
          Take part in fast-paced auctions, incredible flash sales, live show giveaways
          and so much more.
        </p>
        <div className="steps3">
          <div><span className="step-num">1</span><h3>Find a live show</h3><p>Browse categories or search for exactly what you're hunting for.</p></div>
          <div><span className="step-num">2</span><h3>Bid in real time</h3><p>Auctions run for seconds, not days. Raise the current bid or tap Buy Now.</p></div>
          <div><span className="step-num">3</span><h3>Win &amp; check out</h3><p>Winning lots land in your Orders. Pay once, sellers ship — usually next day.</p></div>
        </div>
      </section>

      <section className="yellow-band">
        <h2>Find incredible deals on name brands</h2>
        <p>
          From the brands you love, to hard-to-find speciality products. There's a deal
          on whatever you're looking for.
        </p>
        <div className="deal-tiles" aria-hidden>
          {['👟', '🃏', '📚', '🧸', '🪙', '💄'].map((e) => (
            <span key={e}>{e}</span>
          ))}
        </div>
      </section>
    </main>
  );
}

/* -------------------------------- Live room -------------------------------- */

function LiveRoom(props: {
  room: Room;
  user: User | null;
  following: boolean;
  token: string | null;
  onBack: () => void;
  onFollow: () => void;
  onBid: (custom?: number) => void;
  onBuyNow: () => void;
  onProduct: (l: Lot) => void;
  onChat: (text: string) => void;
  onWsEvent: (msg: WsEventMsg) => void;
  notify: (msg: string) => void;
}) {
  const { room } = props;
  const lot = room.lots[room.lotIndex];
  const [customBid, setCustomBid] = useState('');
  const [chatText, setChatText] = useState('');
  const [tab, setTab] = useState<'bids' | 'lots'>('bids');
  const chatRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    chatRef.current?.scrollTo({ top: chatRef.current.scrollHeight });
  }, [room.chat.length]);

  const minBid = lot.currentBid + incrementFor(lot.currentBid);
  const iAmWinning = !!props.user && lot.bids[0]?.user === props.user.name;
  const showEnded = lot.sold && room.lotIndex === room.lots.length - 1;
  const isOwner = !!props.user?.id && room.backendSellerId === props.user.id;

  // Live WebSocket for backend rooms: real chat, bids and the seller's
  // 30-second countdown (with server anti-sniping extensions).
  const wsRef = useRef<WebSocket | null>(null);
  const [wsOpen, setWsOpen] = useState(false);
  const [endsAtMs, setEndsAtMs] = useState<number | null>(null);
  const [remainingSec, setRemainingSec] = useState<number | null>(null);
  // Seller's before-you-go-live choice for this lot: show the product
  // image, or preview their camera first and then start the bidding.
  const [stageMode, setStageMode] = useState<'image' | 'camera'>('image');
  useEffect(() => {
    setStageMode('image');
  }, [lot.backendId]);
  const onWsEventRef = useRef(props.onWsEvent);
  onWsEventRef.current = props.onWsEvent;

  useEffect(() => {
    if (room.backendId === undefined || !props.token) return;
    let cancelled = false;
    let ws: WebSocket | null = null;
    let retry: ReturnType<typeof setTimeout> | null = null;
    const connect = () => {
      if (cancelled) return;
      const url = `${API_URL.replace(/^http/, 'ws')}/ws/stream/${room.backendId}?token=${props.token}`;
      ws = new WebSocket(url);
      wsRef.current = ws;
      ws.onopen = () => setWsOpen(true);
      ws.onclose = () => {
        setWsOpen(false);
        if (wsRef.current === ws) wsRef.current = null;
        if (!cancelled) retry = setTimeout(connect, 1000); // auto-reconnect (e.g. background-tab suspension)
      };
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data as string) as WsEventMsg;
          if (typeof msg.remaining_seconds === 'number' && (msg.type === 'auction_started' || msg.type === 'bid_placed' || msg.type === 'auction_extended')) {
            setEndsAtMs(Date.now() + msg.remaining_seconds * 1000);
          }
          if (msg.type === 'auction_ended') { setEndsAtMs(null); setRemainingSec(0); }
          onWsEventRef.current(msg);
        } catch { /* ignore non-JSON frames */ }
      };
    };
    connect();
    return () => { cancelled = true; if (retry) clearTimeout(retry); ws?.close(); };
  }, [room.backendId, props.token]);

  useEffect(() => {
    if (endsAtMs === null) return;
    const tick = () => setRemainingSec(Math.max(0, (endsAtMs - Date.now()) / 1000));
    tick();
    const iv = setInterval(tick, 200);
    return () => clearInterval(iv);
  }, [endsAtMs]);

  const sendWs = (payload: unknown): boolean => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify(payload));
      return true;
    }
    return false;
  };
  const handleBid = (custom?: number) => {
    if (custom && custom < minBid) { props.notify(`Minimum bid is ${fmt(minBid)}`); return; }
    const amount = custom && custom >= minBid ? custom : minBid;
    if (lot.backendId !== undefined && sendWs({ type: 'place_bid', product_id: lot.backendId, amount: String(amount) })) return;
    props.onBid(custom);
  };
  const handleBuyNow = () => {
    if (lot.backendId !== undefined && lot.buyNow && sendWs({ type: 'place_bid', product_id: lot.backendId, amount: String(lot.buyNow) })) return;
    props.onBuyNow();
  };
  const handlePin = () => {
    if (lot.backendId !== undefined && sendWs({ type: 'pin_product', product_id: lot.backendId, duration_seconds: AUCTION_SECONDS })) return;
    props.notify('Live connection closed — reconnecting…');
  };
  const handleChat = (text: string) => {
    if (sendWs({ type: 'chat', text })) return;
    props.onChat(text);
  };

  return (
    <main className="room">
      <button className="linkbtn back" onClick={props.onBack}>← All shows</button>

      <div className="room-grid">
        <section className="stage" style={{ background: `linear-gradient(160deg, hsl(${room.hue} 75% 32%), hsl(${(room.hue + 70) % 360} 80% 14%))` }}>
          <div className="stage-top">
            <span className="live-pill">{showEnded ? 'SHOW ENDED' : '● LIVE'}</span>
            <span className="viewers">👁 {room.viewers.toLocaleString()} watching</span>
          </div>
          <Suspense fallback={<LotMedia lot={lot} variant="stage" />}>
            <LiveKitStage
              streamId={room.backendId}
              authToken={props.token}
              isPublisher={isOwner}
              cameraFirst={stageMode === 'camera'}
              enabled={!showEnded && (!isOwner || stageMode === 'camera')}
              apiUrl={API_URL}
              title={lot.title}
              fallback={<LotMedia lot={lot} variant="stage" />}
            />
          </Suspense>
          <strong className="stage-lot">{lot.title}</strong>
          <span className="stage-detail">{lot.detail}</span>
          <div className="stage-upnext">
            {room.lots.map((l, i) => (
              <span key={l.id} className={'mini-lot' + (i === room.lotIndex ? ' current' : '') + (l.sold ? ' sold' : '')}>
                {l.emoji} {l.sold ? 'Sold' : i === room.lotIndex ? (l.backendId !== undefined ? `${fmt(l.currentBid)} · ${remainingSec !== null ? fmtTime(Math.ceil(remainingSec)) : (l.backendStatus ?? '').toUpperCase()}` : `${fmt(l.currentBid)} · ${fmtTime(l.endsInSec)}`) : 'Up next'}
              </span>
            ))}
          </div>
        </section>

        <aside className="room-side">
          <div className="room-seller">
            <span className="avatar" aria-hidden>{room.seller.slice(0, 1)}</span>
            <div>
              <strong>{room.seller}</strong>
              <span className="muted small block">{room.handle} · ★ {room.rating} · {room.followers} followers</span>
            </div>
            <button className={'btn small' + (props.following ? ' ghost' : ' primary')} onClick={props.onFollow}>
              {props.following ? 'Following' : 'Follow'}
            </button>
          </div>
          <p className="room-title">{room.title}</p>

          <div className="bid-box">
            <div className="bid-head">
              <div>
                <span className="muted small">Current bid</span>
                <strong className="bid-amount">{fmt(lot.currentBid)}</strong>
                <span className="muted small block">{lot.bids[0] ? `by ${lot.bids[0].user}` : 'No bids yet'}</span>
              </div>
              <div className={'countdown' + (!lot.sold && remainingSec !== null && remainingSec <= 10 ? ' urgent' : '')}>
                {lot.sold ? 'SOLD' : remainingSec !== null ? fmtTime(Math.ceil(remainingSec)) : lot.backendId !== undefined ? (lot.backendStatus ?? '').toUpperCase() : fmtTime(lot.endsInSec)}
              </div>
            </div>

            {iAmWinning && !lot.sold && <p className="winning">🏆 You're the high bidder!</p>}
            {lot.sold && <p className="winning">🎉 Sold to {lot.bids[0]?.user} for {fmt(lot.currentBid)}</p>}

            {isOwner && lot.backendId !== undefined && !lot.sold && (
              <>
                <div className="stage-mode-toggle">
                  <span className="muted small block">Before you go live — bidding people will see:</span>
                  <div className="stage-mode-row">
                    <button
                      type="button"
                      className={'btn small' + (stageMode === 'image' ? ' primary' : ' ghost')}
                      disabled={remainingSec !== null && remainingSec > 0}
                      onClick={() => setStageMode('image')}
                    >
                      🖼️ Product image
                    </button>
                    <button
                      type="button"
                      className={'btn small' + (stageMode === 'camera' ? ' primary' : ' ghost')}
                      disabled={remainingSec !== null && remainingSec > 0}
                      onClick={() => setStageMode('camera')}
                    >
                      🎥 My camera — preview first
                    </button>
                  </div>
                  {stageMode === 'camera' && (
                    <span className="muted small block">
                      Check yourself in the camera preview above, then press the countdown button to start bidding.
                    </span>
                  )}
                </div>
                <button className="btn yellow full" onClick={handlePin}>
                  {lot.backendStatus === 'live' ? `↻ Restart countdown · ${AUCTION_SECONDS}s` : `▶ Start auction · ${AUCTION_SECONDS}s`}
                </button>
              </>
            )}
            {!lot.sold && (
              lot.backendId !== undefined && lot.backendStatus !== 'live' ? (
                <p className="winning">{isOwner ? `Pin this lot to start the ${AUCTION_SECONDS}-second auction.` : 'Waiting for the seller to start this auction…'}</p>
              ) : (
                <>
                  <button className="btn primary big full" onClick={() => handleBid()}>
                    Bid {fmt(minBid)}
                  </button>
                  <div className="bid-custom">
                    <label>
                      <span className="sr-only">Custom bid in pounds</span>
                      <input
                        type="number"
                        min={minBid}
                        value={customBid}
                        onChange={(e) => setCustomBid(e.target.value)}
                        placeholder={`£${minBid}+`}
                      />
                    </label>
                    <button
                      className="btn ghost"
                      onClick={() => handleBid(customBid ? Number(customBid) : undefined)}
                    >
                      Place bid
                    </button>
                  </div>
                  {lot.buyNow && (
                    <button className="btn yellow full" onClick={handleBuyNow}>
                      Buy Now · {fmt(lot.buyNow)}
                    </button>
                  )}
                  <p className="muted small">Bids in the final 5 seconds extend the timer by 5s. The winner is charged to their saved card automatically.</p>
                </>
              )
            )}
            {showEnded && (
              <button className="btn primary full" onClick={props.onBack}>← Back to all shows</button>
            )}
          </div>

          <div className="tabs">
            <button className={tab === 'bids' ? 'active' : ''} onClick={() => setTab('bids')}>Bid history</button>
            <button className={tab === 'lots' ? 'active' : ''} onClick={() => setTab('lots')}>All lots</button>
          </div>
          {tab === 'bids' ? (
            <ul className="bid-list">
              {lot.bids.map((b, i) => (
                <li key={i} className={i === 0 ? 'top' : ''}>
                  <span>{b.user}</span>
                  <span>{fmt(b.amount)} <small className="muted">{b.at}</small></span>
                </li>
              ))}
              {lot.bids.length === 0 && <li className="muted">No bids yet — be the first.</li>}
            </ul>
          ) : (
            <ul className="bid-list">
              {room.lots.map((l, i) => (
                <li key={l.id}>
                  <button className="lot-link" onClick={() => props.onProduct(l)}>
                    {l.emoji} {l.title} — {l.sold ? `sold ${fmt(l.currentBid)}` : fmt(l.currentBid)}
                  </button>
                  {i === room.lotIndex && <span className="live-dot"> live</span>}
                </li>
              ))}
            </ul>
          )}
        </aside>

        <section className="chat-panel">
          <h3>Chat</h3>
          <div className="chat" ref={chatRef} aria-live="polite">
            {room.chat.map((m, i) => (
              <div key={i} className={'chat-msg' + (m.user === 'System' ? ' sys' : '') + (m.user === 'Product Assistant' ? ' assistant' : '')}>
                <span
                  className="chat-avatar"
                  style={{ background: `hsl(${hueForString(m.user)} 70% 45%)` }}
                  aria-hidden
                >
                  {m.user.slice(0, 1).toUpperCase()}
                </span>
                <span className="chat-body">
                  <strong style={{ color: `hsl(${hueForString(m.user)} 90% 65%)` }}>{m.user}</strong>{' '}
                  <span>{m.text}</span>
                  {m.at && (
                    <span className="chat-time">
                      {new Date(m.at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}
                    </span>
                  )}
                </span>
              </div>
            ))}
          </div>
          <div className="chat-reactions">
            {['🔥', '👏', '❤️', '😂', '👍'].map((e) => (
              <button key={e} type="button" onClick={() => handleChat(e)} aria-label={`Send ${e}`}>
                {e}
              </button>
            ))}
          </div>
          <form
            className="chat-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (!chatText.trim()) return;
              handleChat(chatText.trim());
              setChatText('');
            }}
          >
            <input
              value={chatText}
              onChange={(e) => setChatText(e.target.value)}
              placeholder={props.user ? 'Say something nice…' : 'Log in to chat'}
              aria-label="Chat message"
            />
            <button className="btn primary" type="submit">Send</button>
          </form>
        </section>
      </div>
    </main>
  );
}

/* -------------------------------- Seller page ------------------------------- */

const SELLER_STORIES = [
  { cat: 'Sports cards', who: 'Adam, Yorkshire Collector', handle: '@yorkshirecollector', quote: 'One of the big benefits is that it is community driven — it is not just sales, there are people that spend all day here, every day.', stat: '110,000+', statLabel: 'Items sold' },
  { cat: 'Coins and money', who: 'Oliver and Anna, Oliver’s Bullion', handle: '@olliversbullion', quote: 'The live format creates genuine connections with customers. We have built an incredible community while growing sales far beyond expectations.', stat: '72,000', statLabel: 'Items sold' },
  { cat: 'Women’s fashion', who: 'Michael and Annabel, Wear Deadstock', handle: '@weardeadstock', quote: 'A fantastic space to connect more closely with our customers, share what we love in real time, and bring even more energy to what we do.', stat: '125,000', statLabel: 'Followers' },
  { cat: 'Beauty', who: 'Sammie and Davey, Sammie Serenity', handle: '@sammieserenity', quote: 'Being owners of two independent local businesses, this was something completely new to us. It has allowed us to build a community of amazing customers.', stat: '110,000+', statLabel: 'Followers' },
];

const FEE_TIERS = [
  { range: 'First £25k / period', rate: '8.0%' },
  { range: '£25k – £100k', rate: '6.5%' },
  { range: '£100k – £500k', rate: '5.0%' },
  { range: 'Over £500k', rate: '3.0%' },
];

function SellerPage({ onStart, onBrowse }: { onStart: () => void; onBrowse: () => void }) {
  const [idx, setIdx] = useState(0);
  const [openFaq, setOpenFaq] = useState<number | null>(0);
  const story = SELLER_STORIES[idx];
  const faqs = [
    { q: '1. It’s fast and easy to start selling live', a: 'Create a show, add your first lot, and go live from your phone or desktop studio. Listings, auctions and shipping labels are built in.' },
    { q: '2. Millions of shoppers, ready to buy', a: 'Buyers join live shows every week and most come back monthly — your regulars become your community.' },
    { q: '3. Auctions, fixed price, flash sales — more ways to sell', a: 'Run timed auctions, Buy Now lots, or surprise flash sales mid-show. Mix formats per lot.' },
  ];
  return (
    <main>
      <section className="seller-hero">
        <div>
          <p className="eyebrow">Selling on Whatnot</p>
          <h1>The fastest and most fun way to sell</h1>
          <p>Live shopping brings back the energy of selling in person — to millions of buyers.</p>
          <div className="hero-cta">
            <button className="btn primary big" onClick={onStart}>Start selling</button>
            <button className="btn ghost big" onClick={onBrowse}>Watch shows first</button>
          </div>
        </div>
        <div className="stat-stack">
          <div><strong>650k+</strong><span>people join every week</span></div>
          <div><strong>80%</strong><span>of buyers purchase monthly</span></div>
          <div><strong>10×</strong><span>more sales than similar marketplaces*</span></div>
        </div>
      </section>

      <section>
        <h2>Big businesses are being built here</h2>
        <div className="story-card">
          <p className="eyebrow">{story.cat}</p>
          <blockquote>“{story.quote}”</blockquote>
          <p><strong>{story.who}</strong> <span className="muted">{story.handle}</span></p>
          <p className="story-stat">{story.stat} <span className="muted">{story.statLabel}</span></p>
          <div className="story-nav">
            <button className="btn ghost small" onClick={() => setIdx((idx - 1 + SELLER_STORIES.length) % SELLER_STORIES.length)}>← Previous</button>
            <span className="muted">{idx + 1} / {SELLER_STORIES.length}</span>
            <button className="btn ghost small" onClick={() => setIdx((idx + 1) % SELLER_STORIES.length)}>Next →</button>
          </div>
        </div>
        <p className="muted small">*Seller stories are excerpts from the public seller page.</p>
      </section>

      <section className="band">
        <h2>Lowest rates in the industry</h2>
        <p>Your commission rate drops as your sales grow — as low as 3% each period.</p>
        <table className="fees">
          <thead><tr><th>Sales per period</th><th>Commission</th></tr></thead>
          <tbody>
            {FEE_TIERS.map((t) => (
              <tr key={t.range}><td>{t.range}</td><td><strong>{t.rate}</strong></td></tr>
            ))}
          </tbody>
        </table>
      </section>

      <section>
        <h2>Start selling today — everything you need is built in</h2>
        {faqs.map((f, i) => (
          <div key={f.q} className="faq">
            <button onClick={() => setOpenFaq(openFaq === i ? null : i)} aria-expanded={openFaq === i}>
              {f.q} <span>{openFaq === i ? '−' : '+'}</span>
            </button>
            {openFaq === i && <p>{f.a}</p>}
          </div>
        ))}
        <button className="btn primary big" onClick={onStart}>Start selling</button>
      </section>
    </main>
  );
}

/* --------------------------------- Orders ---------------------------------- */

type ApiMe = { id: number; username: string; email: string; full_name: string; country: string; role: string; created_at: string };

function SettingsPage({ user, token, onUserUpdate, onLogout, go }: {
  user: User | null;
  token: string | null;
  onUserUpdate: (u: User) => void;
  onLogout: () => void;
  go: (v: View) => void;
}) {
  const [me, setMe] = useState<ApiMe | null>(null);
  const [fullName, setFullName] = useState(user?.name ?? '');
  const [country, setCountry] = useState(user?.country ?? 'United Kingdom');
  const [profileMsg, setProfileMsg] = useState('');
  const [profileErr, setProfileErr] = useState('');
  const [busyProfile, setBusyProfile] = useState(false);
  const [curPw, setCurPw] = useState('');
  const [newPw, setNewPw] = useState('');
  const [confirmPw, setConfirmPw] = useState('');
  const [pwMsg, setPwMsg] = useState('');
  const [pwErr, setPwErr] = useState('');
  const [busyPw, setBusyPw] = useState(false);

  useEffect(() => {
    if (!token) return;
    apiJson<ApiMe>('/auth/me', { token })
      .then((m) => {
        setMe(m);
        setFullName(m.full_name || m.username);
        setCountry(m.country || 'United Kingdom');
      })
      .catch(() => {});
  }, [token]);

  if (!user) {
    return (
      <main>
        <h1>Account settings</h1>
        <p className="muted">Log in to see your account.</p>
      </main>
    );
  }

  const saveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    setProfileErr('');
    setProfileMsg('');
    setBusyProfile(true);
    try {
      const m = await apiJson<ApiMe>('/auth/me', {
        method: 'PATCH',
        body: { full_name: fullName.trim(), country },
        token,
      });
      setMe(m);
      onUserUpdate({ id: m.id, name: m.full_name || m.username, email: m.email, country: m.country, role: m.role });
      setProfileMsg('Profile saved.');
    } catch (err) {
      setProfileErr(err instanceof ApiError ? err.message : 'Backend unreachable right now — if the server was asleep, wait a minute and try again.');
    } finally {
      setBusyProfile(false);
    }
  };

  const changePw = async (e: React.FormEvent) => {
    e.preventDefault();
    setPwErr('');
    setPwMsg('');
    if (newPw.length < 8) { setPwErr('New password must be at least 8 characters.'); return; }
    if (newPw !== confirmPw) { setPwErr('New passwords do not match.'); return; }
    setBusyPw(true);
    try {
      await apiJson('/auth/change-password', {
        method: 'POST',
        body: { current_password: curPw, new_password: newPw },
        token,
      });
      setPwMsg('Password changed.');
      setCurPw(''); setNewPw(''); setConfirmPw('');
    } catch (err) {
      setPwErr(err instanceof ApiError ? err.message : 'Backend unreachable right now — if the server was asleep, wait a minute and try again.');
    } finally {
      setBusyPw(false);
    }
  };

  return (
    <main>
      <h1>Account settings</h1>
      <div className="settings-grid">
        <section className="form-card">
          <div className="profile-head">
            <span className="avatar lg" aria-hidden>{(fullName || user.name).slice(0, 1).toUpperCase()}</span>
            <div>
              <strong>{fullName || user.name}</strong>
              <span className="muted small block">{me?.email ?? user.email}</span>
              <span className="muted small block">@{me?.username ?? ''}{me ? ` · Member since ${new Date(me.created_at).toLocaleDateString('en-GB')}` : ''}</span>
              <span className="role-pill">{user.role === 'seller' ? 'Seller' : 'Buyer'}</span>
            </div>
          </div>
          <form onSubmit={saveProfile} className="auth-form">
            <label>Full name<input value={fullName} onChange={(e) => setFullName(e.target.value)} autoComplete="name" /></label>
            <label>Country
              <select value={country} onChange={(e) => setCountry(e.target.value)}>
                <option>United Kingdom</option><option>United States</option><option>Canada</option>
                <option>Germany</option><option>France</option><option>Australia</option><option>Spain</option>
              </select>
            </label>
            <label>Email<input value={me?.email ?? user.email} disabled /></label>
            {profileErr && <p className="error" role="alert">{profileErr}</p>}
            {profileMsg && <p className="paid">{profileMsg}</p>}
            <button className="btn primary" type="submit" disabled={busyProfile}>{busyProfile ? 'Saving…' : 'Save changes'}</button>
          </form>
        </section>
        <div className="settings-side">
          <PaymentMethodsPanel token={token} />
          <form className="form-card" onSubmit={changePw}>
            <h3>Change password</h3>
            <label>Current password<input type="password" value={curPw} onChange={(e) => setCurPw(e.target.value)} autoComplete="current-password" /></label>
            <label>New password<input type="password" value={newPw} onChange={(e) => setNewPw(e.target.value)} autoComplete="new-password" /></label>
            <label>Confirm new password<input type="password" value={confirmPw} onChange={(e) => setConfirmPw(e.target.value)} autoComplete="new-password" /></label>
            {pwErr && <p className="error" role="alert">{pwErr}</p>}
            {pwMsg && <p className="paid">{pwMsg}</p>}
            <button className="btn primary" type="submit" disabled={busyPw}>{busyPw ? 'Changing…' : 'Change password'}</button>
          </form>
          {user.role !== 'seller' && (
            <section className="band">
              <h3>Sell on Whatnot</h3>
              <p className="muted small">Host live shows, pin lots for 30-second auctions and get paid automatically when you sell.</p>
              <button className="btn primary" onClick={() => go('seller')}>Become a seller</button>
            </section>
          )}
          <button className="btn ghost" onClick={onLogout}>Log out</button>
        </div>
      </div>
    </main>
  );
}

function PaymentMethodsPanel({ token }: { token: string | null }) {
  const [methods, setMethods] = useState<ApiPaymentMethod[]>([]);
  const [cardKind, setCardKind] = useState('pm_card_visa');
  const [payError, setPayError] = useState('');
  const [busy, setBusy] = useState(false);

  const loadMethods = () => {
    if (!token) return;
    apiJson<ApiPaymentMethod[]>('/payments/methods', { token })
      .then(setMethods)
      .catch(() => {});
  };
  useEffect(loadMethods, [token]);

  const saveCard = async () => {
    if (!token) return;
    setBusy(true);
    setPayError('');
    try {
      await apiJson('/payments/method', { method: 'POST', body: { payment_method_id: cardKind, set_as_default: true }, token });
      loadMethods();
    } catch (err) {
      setPayError(err instanceof ApiError ? err.message : 'Backend unreachable right now — if the server was asleep, wait a minute and try again.');
    } finally {
      setBusy(false);
    }
  };

  if (!token) return null;
  return (
    <section className="band pay-panel">
      <h3>Saved payment methods</h3>
      <p className="muted small">Save a card before bidding — winners are charged automatically when the auction ends.</p>
      {methods.length ? (
        <ul className="bid-list">
          {methods.map((m) => (
            <li key={m.id}>
              <span>{m.brand || 'Card'} •••• {m.last4}</span>
              {m.is_default && <span className="live-dot">default</span>}
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted small">No card saved yet.</p>
      )}
      <div className="bid-custom">
        <select aria-label="Test card" value={cardKind} onChange={(e) => setCardKind(e.target.value)}>
          <option value="pm_card_visa">Visa …4242 (test card)</option>
          <option value="pm_card_mastercard">Mastercard …5555 (test card)</option>
          <option value="pm_card_chargeDeclined">Declined card (test)</option>
        </select>
        <button className="btn primary" onClick={saveCard} disabled={busy}>{busy ? 'Saving…' : 'Save card'}</button>
      </div>
      {payError && <p className="error" role="alert">{payError}</p>}
    </section>
  );
}

function OrdersPage({ token, userId, role, orders, onPay, onBrowse }: { token: string | null; userId?: number; role?: string; orders: Order[]; onPay: (id: string, status: 'paid' | 'shipped' | 'delivered') => void; onBrowse: () => void }) {
  const purchases = userId ? orders.filter((o) => o.buyerId === userId) : orders;
  const sales = userId ? orders.filter((o) => o.sellerId === userId) : [];
  const [tab, setTab] = useState<'bought' | 'sold'>(role === 'seller' ? 'sold' : 'bought');
  const visible = tab === 'bought' ? purchases : sales;
  const totalDue = purchases.filter((o) => o.status === 'Awaiting payment').reduce((s, o) => s + o.amount, 0);
  return (
    <main>
      <h1>My Orders</h1>
      <p className="muted">{role === 'seller' ? "What you've sold — buyers are charged automatically when they win." : 'Won orders are charged to your saved card automatically.'} {orders.length} order{orders.length === 1 ? '' : 's'}{totalDue > 0 && <> · <strong>{fmt(totalDue)}</strong> awaiting payment</>}.</p>
      <PaymentMethodsPanel token={token} />
      <div className="tabs" role="tablist" aria-label="Orders">
        <button role="tab" aria-selected={tab === 'bought'} className={tab === 'bought' ? 'active' : ''} onClick={() => setTab('bought')}>
          Bought ({purchases.length})
        </button>
        <button role="tab" aria-selected={tab === 'sold'} className={tab === 'sold' ? 'active' : ''} onClick={() => setTab('sold')}>
          Sold ({sales.length})
        </button>
      </div>
      {visible.length === 0 ? (
        <div className="empty-box">
          <p>{tab === 'sold' ? 'Nothing sold yet. Host a live show from My Studio and pin your lots to sell.' : 'Nothing bought yet. Win a lot in a live show and it will appear here.'}</p>
          <button className="btn primary" onClick={onBrowse}>Browse live shows</button>
        </div>
      ) : (
        <ul className="orders">
          {visible.map((o) => (
            <li key={o.id} className="order">
              <span className="lot-emoji lg" style={{ background: '#eee' }}>{o.emoji}</span>
              <div className="order-meta">
                <strong>{o.title}</strong>
                <span className="muted small">{tab === 'bought' ? `from ${o.seller}` : `to Buyer #${o.buyerId}`} · {o.status}</span>
              </div>
              <strong>{fmt(o.amount)}</strong>
              {tab === 'bought' ? (
                o.status === 'Awaiting payment' ? (
                  <button className="btn primary" onClick={() => onPay(o.id, 'paid')}>Pay now</button>
                ) : (
                  <span className="paid">✓ {o.status === 'Paid' ? 'Paid · shipping soon' : o.status}</span>
                )
              ) : o.status === 'Paid' ? (
                <button className="btn primary" onClick={() => onPay(o.id, 'shipped')}>Mark shipped</button>
              ) : o.status === 'Shipped' ? (
                <button className="btn yellow" onClick={() => onPay(o.id, 'delivered')}>Mark delivered</button>
              ) : (
                <span className="paid">✓ {o.status}</span>
              )}
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}

/* -------------------------------- Dashboard --------------------------------- */

function Dashboard({ user, token, onCreate }: { user: User | null; token: string | null; onCreate: (r: Room) => void }) {
  const [title, setTitle] = useState('');
  const [category, setCategory] = useState('Collectibles');
  const [lotTitle, setLotTitle] = useState('');
  const [startPrice, setStartPrice] = useState('10');
  const [buyNow, setBuyNow] = useState('');
  const [videoUrl, setVideoUrl] = useState('');
  const [imageUrl, setImageUrl] = useState('');
  const [uploadState, setUploadState] = useState<'idle' | 'uploading' | 'done' | 'error'>('idle');
  const [uploadMsg, setUploadMsg] = useState('');
  const [fillBusy, setFillBusy] = useState(false);
  const [fillMsg, setFillMsg] = useState('');

  // One click repairs this seller's listings: blank images get a matching
  // picture (real Pokemon TCG scan / stored sample / AI image) and any
  // self-hosted copies lost in a server redeploy are recreated.
  const fillMissingImages = async () => {
    if (!token) {
      setFillMsg('Log in as a seller first.');
      return;
    }
    setFillBusy(true);
    setFillMsg('Checking your shows…');
    try {
      const streams = await apiJson<ApiStream[]>('/streams', { token });
      const mine = streams.filter((s) => s.seller_id === user?.id);
      let updatedTotal = 0;
      for (const s of mine) {
        const res = await apiJson<{ updated: number[]; count: number }>(
          `/streams/${s.id}/backfill-images`,
          { method: 'POST', token },
        );
        updatedTotal += res.count;
      }
      setFillMsg(
        mine.length === 0
          ? 'No shows found for your account yet.'
          : updatedTotal > 0
            ? `Done ✓ Filled/restored ${updatedTotal} product image(s) across ${mine.length} show(s). Refresh the home feed to see them.`
            : `Done ✓ Checked ${mine.length} show(s) — all product images already present.`,
      );
    } catch (err) {
      setFillMsg(err instanceof ApiError ? err.message : 'Could not fill images — try again.');
    } finally {
      setFillBusy(false);
    }
  };

  const handleVideoFile = async (file: File | undefined) => {
    if (!file) return;
    setUploadState('uploading');
    setUploadMsg(`Uploading “${file.name}”…`);
    try {
      const url = await uploadVideo(file, token);
      setVideoUrl(url);
      setUploadState('done');
      setUploadMsg('Video uploaded ✓ — it will play in the live room while bidding.');
    } catch (err) {
      setUploadState('error');
      setUploadMsg(err instanceof ApiError ? err.message : 'Upload failed — check your connection and try again.');
    }
  };

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const sp = Math.max(1, Number(startPrice) || 1);
    const emoji = emojiForCategory(category);
    const room: Room = {
      id: 'mine-' + Date.now(),
      seller: user?.name ?? 'You',
      handle: '@' + (user?.email.split('@')[0] ?? 'you'),
      followers: '0',
      rating: 5.0,
      title: title.trim() || 'My first live show!',
      category,
      viewers: 3,
      hue: Math.floor(Math.random() * 360),
      emoji,
      lotIndex: 0,
      endedLots: [],
      chat: [{ user: 'System', text: 'You are live!' }],
      lots: [
        {
          id: 'mine-lot-' + Date.now(),
          title: lotTitle.trim() || 'Opening lot',
          detail: 'Listed from your studio. Describe condition honestly — buyers reward it.',
          condition: 'As described',
          emoji,
          videoUrl: videoUrl.trim() || undefined,
          imageUrl: imageUrl.trim() || undefined,
          hue: Math.floor(Math.random() * 360),
          startPrice: sp,
          currentBid: sp,
          buyNow: buyNow ? Number(buyNow) : undefined,
          endsInSec: 120,
          bids: [],
        },
      ],
    };
    onCreate(room);
  };

  if (!user) return <main><h1>My Studio</h1><p>Log in to start selling.</p></main>;
  return (
    <main>
      <h1>Seller Studio</h1>
      <p className="muted">Create a show and it goes live at the top of the feed instantly. Pin each lot in the room to start its 30-second auction.</p>
      <section className="form-card">
        <h3>Missing or blank product images?</h3>
        <p className="muted small">
          One click fills blank listings and repairs images lost after server restarts — real Pokemon
          card scans for Pokemon items, stored samples, or a matching AI image for everything else.
        </p>
        <button className="btn yellow" type="button" disabled={fillBusy} onClick={() => void fillMissingImages()}>
          {fillBusy ? 'Filling images…' : '🖼️ Fill missing images for all my shows'}
        </button>
        {fillMsg && <p className="muted small" role="status">{fillMsg}</p>}
      </section>
      <form className="form-card" onSubmit={submit}>
        <label>Show title<input required value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Friday night grails — everything auctioned" /></label>
        <label>Category
          <select value={category} onChange={(e) => setCategory(e.target.value)}>
            {CATEGORIES.filter((c) => c !== 'All').map((c) => <option key={c}>{c}</option>)}
          </select>
        </label>
        <label>First lot title<input required value={lotTitle} onChange={(e) => setLotTitle(e.target.value)} placeholder="What are you selling first?" /></label>
        <div className="form-row">
          <label>Starting price (£)<input type="number" min="1" value={startPrice} onChange={(e) => setStartPrice(e.target.value)} /></label>
          <label>Buy Now price (£, optional)<input type="number" min="1" value={buyNow} onChange={(e) => setBuyNow(e.target.value)} placeholder="Leave blank for auction only" /></label>
        </div>
        <label>Product video link (MP4/WebM, optional)
          <input type="url" value={videoUrl} onChange={(e) => { setVideoUrl(e.target.value); setUploadState('idle'); setUploadMsg(''); }} placeholder="https://…/product-video.mp4" />
        </label>
        <label>…or upload a video from this device
          <input
            type="file"
            accept="video/*"
            disabled={uploadState === 'uploading'}
            onChange={(e) => { void handleVideoFile(e.target.files?.[0]); e.target.value = ''; }}
          />
        </label>
        {uploadMsg && <p className="muted small" role="status">{uploadMsg}</p>}
        <label>Product image link (optional, shown if no video)
          <input type="url" value={imageUrl} onChange={(e) => setImageUrl(e.target.value)} placeholder="https://…/product.jpg" />
        </label>
        <p className="muted small">🎥 The video plays for every viewer in the live room while this lot is being auctioned.</p>
        <p className="muted small">Commission at this volume is 8.0% — see the seller page fee tiers.</p>
        <button className="btn primary big" type="submit">🔴 Go live</button>
      </form>
    </main>
  );
}

/* ---------------------------------- Modals ---------------------------------- */

function AuthModal({ mode, setMode, onClose, onSuccess }: {
  mode: 'signup' | 'login';
  setMode: (m: 'signup' | 'login') => void;
  onClose: () => void;
  onSuccess: (u: User, token: string | null) => void;
}) {
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [country, setCountry] = useState('United Kingdom');
  const [role, setRole] = useState<'buyer' | 'seller'>('buyer');
  const [ageOk, setAgeOk] = useState(false);
  const [showPw, setShowPw] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (mode === 'signup') {
      if (!name.trim()) return setError('Please enter your full name.');
      if (!ageOk) return setError('Please confirm you are at least 18 years old.');
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return setError('Please enter a valid email.');
      if (password.length < 8) return setError('Password must be at least 8 characters.');
    }
    if (!password) return setError('Please enter your password.');
    setBusy(true);
    try {
      const username = (email.split('@')[0] || 'user').toLowerCase().replace(/[^a-z0-9_]/g, '_').slice(0, 80) || 'user';
      const data = await apiJson<{
        access_token: string;
        user: { id: number; full_name: string; username: string; email: string; country: string; role: string };
      }>(mode === 'signup' ? '/auth/register' : '/auth/login', {
        method: 'POST',
        body: mode === 'signup'
          ? { email, username, full_name: name.trim(), password, role, country }
          : { email, password },
      });
      onSuccess(
        { id: data.user.id, name: data.user.full_name || data.user.username, email: data.user.email, country: data.user.country, role: data.user.role },
        data.access_token,
      );
    } catch (err) {
      if (err instanceof ApiError) {
        setError(err.message);
      } else {
        setError('Cannot reach the backend right now. If the server was asleep (free tier), wait about a minute and try again.');
      }
    } finally {
      setBusy(false);
    }
  };

  const social = (provider: string) =>
    setError(`${provider} sign-in isn't set up yet — use email above.`);

  return (
    <div className="overlay" role="dialog" aria-modal="true" aria-label={mode === 'signup' ? 'Join Whatnot' : 'Log in'}>
      <div className="modal">
        <div className="modal-head">
          <strong>{mode === 'signup' ? 'Join Whatnot!' : 'Join Whatnot!'}</strong>
          <button className="iconbtn" onClick={onClose} aria-label="Close modal">✕</button>
        </div>
        <div className="tabs center">
          <button className={mode === 'signup' ? 'active' : ''} onClick={() => { setMode('signup'); setError(''); }}>Sign up</button>
          <button className={mode === 'login' ? 'active' : ''} onClick={() => { setMode('login'); setError(''); }}>Log in</button>
        </div>
        <div className="socials">
          <button className="btn ghost full" onClick={() => social('Google')}><span className="soc-g">G</span> Continue with Google</button>
          <button className="btn ghost full" onClick={() => social('Facebook')}><span className="soc-f">f</span> Continue with Facebook</button>
          {mode === 'login' && (
            <button className="btn ghost full" onClick={() => social('Apple')}><span className="soc-a"></span> Continue with Apple</button>
          )}
        </div>
        <div className="divider"><span>or</span></div>
        <form onSubmit={submit} className="auth-form">
          {mode === 'signup' && (
            <label>Full name<input value={name} onChange={(e) => setName(e.target.value)} placeholder="Alex Rivera" autoComplete="name" /></label>
          )}
          <label>{mode === 'signup' ? 'Email' : 'Email or username'}
            <input value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com" autoComplete="email" />
          </label>
          <label>Password
            <span className="pw-row">
              <input type={showPw ? 'text' : 'password'} value={password} onChange={(e) => setPassword(e.target.value)} placeholder="••••••••" autoComplete={mode === 'signup' ? 'new-password' : 'current-password'} />
              <button type="button" className="btn ghost small" onClick={() => setShowPw(!showPw)}>{showPw ? 'Hide' : 'Show'}</button>
            </span>
          </label>
          {mode === 'signup' && (
            <>
              <label>Country
                <select value={country} onChange={(e) => setCountry(e.target.value)}>
                  <option>United Kingdom</option><option>United States</option><option>Canada</option>
                  <option>Germany</option><option>France</option><option>Australia</option><option>Spain</option>
                </select>
              </label>
              <label>Account type
                <select value={role} onChange={(e) => setRole(e.target.value as 'buyer' | 'seller')}>
                  <option value="buyer">Buyer — shop &amp; bid</option>
                  <option value="seller">Seller — host live shows</option>
                </select>
              </label>
              <label className="check">
                <input type="checkbox" checked={ageOk} onChange={(e) => setAgeOk(e.target.checked)} />
                I am at least 18 years old
              </label>
            </>
          )}
          {error && <p className="error" role="alert">{error}</p>}
          <button className="btn primary big full" type="submit" disabled={busy}>{busy ? 'Please wait…' : mode === 'signup' ? 'Sign up' : 'Log in'}</button>
          {mode === 'signup' ? (
            <p className="muted small center">By continuing, you agree to our Terms of Service and Privacy Policy.</p>
          ) : (
            <p className="center"><button type="button" className="linkbtn" onClick={() => setError('Password reset isn’t set up yet — log in with your password.')}>Forgot your password?</button></p>
          )}
          <p className="muted small center">Accounts run on the backend API with JWT auth.</p>
        </form>
      </div>
    </div>
  );
}

/** Lot visual: product video (auto-playing) → product image → emoji tile. */
function LotMedia({ lot, variant }: { lot: Lot; variant: 'stage' | 'cover' | 'modal' }) {
  const video = mediaSrc(lot.videoUrl);
  const image = mediaSrc(lot.imageUrl);
  if (variant === 'cover') {
    if (video) return <video key={video} className="cover-video" src={video} autoPlay muted loop playsInline preload="metadata" aria-label={lot.title} />;
    if (image) return <img className="cover-img" src={image} alt={lot.title} />;
    return <span className="cover-emoji">{lot.emoji}</span>;
  }
  if (variant === 'modal') {
    if (video) return <video key={video} className="modal-video" src={video} controls autoPlay muted loop playsInline preload="auto" aria-label={lot.title} />;
    if (image) return <img className="modal-img" src={image} alt={lot.title} />;
    return <span>{lot.emoji}</span>;
  }
  if (video) {
    return (
      <div className="stage-video-wrap">
        <video key={video} className="stage-video" src={video} autoPlay muted loop playsInline preload="auto" aria-label={lot.title} />
        <span className="live-video-badge">▶ LIVE VIDEO</span>
      </div>
    );
  }
  if (image) return <img className="stage-img" src={image} alt={lot.title} />;
  return <span className="stage-emoji">{lot.emoji}</span>;
}

function ProductModal({ lot, onClose }: { lot: Lot; onClose: () => void }) {
  return (
    <div className="overlay" role="dialog" aria-modal="true" aria-label={lot.title}>
      <div className="modal">
        <div className="modal-head">
          <strong>Lot details</strong>
          <button className="iconbtn" onClick={onClose} aria-label="Close">✕</button>
        </div>
        <div className="product-hero" style={{ background: `linear-gradient(135deg, hsl(${lot.hue} 75% 70%), hsl(${(lot.hue + 60) % 360} 75% 45%))` }}>
          <LotMedia lot={lot} variant="modal" />
        </div>
        <h3>{lot.title}</h3>
        <p>{lot.detail}</p>
        <ul className="specs">
          <li><span>Condition</span><strong>{lot.condition}</strong></li>
          <li><span>Starting price</span><strong>{fmt(lot.startPrice)}</strong></li>
          <li><span>Current bid</span><strong>{lot.sold ? `Sold ${fmt(lot.currentBid)}` : lot.backendId !== undefined ? `${fmt(lot.currentBid)} · ${(lot.backendStatus ?? '').toUpperCase()}` : `${fmt(lot.currentBid)} · ${fmtTime(lot.endsInSec)} left`}</strong></li>
          {lot.buyNow && <li><span>Buy Now</span><strong>{fmt(lot.buyNow)}</strong></li>}
          <li><span>Bids</span><strong>{lot.bids.length}</strong></li>
        </ul>
        <button className="btn primary full" onClick={onClose}>Close</button>
      </div>
    </div>
  );
}

/* ---------------------------------- Footer ---------------------------------- */

function Footer({ go, setToast }: { go: (v: View) => void; setToast: (t: string) => void }) {
  const dead = (label: string) => setToast(`“${label}” isn’t part of this build yet.`);
  return (
    <footer>
      <div className="foot-grid">
        <div>
          <strong className="logo small-logo"><span className="logo-mark">w</span>whatnot</strong>
          <ul>
            <li><button className="linkbtn" onClick={() => dead('Blog')}>Blog</button></li>
            <li><button className="linkbtn" onClick={() => dead('Engineering')}>Engineering</button></li>
            <li><button className="linkbtn" onClick={() => dead('Careers')}>Careers</button></li>
            <li><button className="linkbtn" onClick={() => dead('FAQ')}>FAQ</button></li>
          </ul>
        </div>
        <div>
          <strong>Get Help</strong>
          <ul>
            <li><button className="linkbtn" onClick={() => go('orders')}>Order Status</button></li>
            <li><button className="linkbtn" onClick={() => dead('Shipping and Delivery')}>Shipping and Delivery</button></li>
            <li><button className="linkbtn" onClick={() => dead('Returns')}>Returns</button></li>
            <li><button className="linkbtn" onClick={() => dead('Payment Options')}>Payment Options</button></li>
            <li><button className="linkbtn" onClick={() => dead('Contact Us')}>Contact Us</button></li>
          </ul>
        </div>
        <div>
          <strong>Clone notes</strong>
          <p className="muted small">
            Live shopping with backend auctions, JWT accounts, saved cards
            and automatic winner charging. Not affiliated with Whatnot Inc.
          </p>
          <p className="muted small">© 2026 Whatnot clone · Terms · Privacy · Not affiliated with Whatnot Inc.</p>
        </div>
      </div>
    </footer>
  );
}

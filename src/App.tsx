import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';

// LiveKit (WebRTC) is loaded only when a live room is opened, so the
// home feed bundle stays small; the product-video stage shows meanwhile.
const LiveKitStage = lazy(() => import('./components/LiveKitStage'));
import {
  ALL_CATEGORY_NAMES,
  AUCTION_SECONDS,
  CATEGORIES,
  fmt,
  fmtTime,
  type Lot,
  type Room,
} from './data';
import {
  effectiveQty,
  formatShowDateTime,
  isSequentialListing,
  listingPrice,
  loadSellerStore,
  saveSellerStore,
  slotLabel,
  type Listing,
  type ScheduledShow,
  type SellerStore,
} from './seller-store';
import {
  CreateListingPage,
  InventoryPage,
  PreLivePage,
  ProfileShopPage,
  RehearsalPage,
  ScheduleShowPage,
  SellerHubPage,
  ShowDetailPage,
  ShowSummaryPage,
  type ShowSummaryData,
} from './seller-pages';
import {
  FIREBASE_CONFIGURED,
  firebaseCurrentIdToken,
  firebaseEmailLogin,
  firebaseChangePassword,
  firebaseEmailSignup,
  firebaseErrorMessage,
  firebaseLinkPassword,
  firebaseProviders,
  firebaseGoogleLogin,
  firebaseRedirectIdToken,
  firebaseResetPassword,
  firebaseSignOutUser,
  firebasePushToken,
  onForegroundPush,
  pushPermissionState,
} from './firebase';
import { PhoenixLiveClient } from './phoenix-chat';

type User = { id?: number; name: string; email: string; country: string; phone?: string; role?: string; is_admin?: boolean };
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
type View = 'home' | 'categories' | 'seller' | 'orders' | 'dashboard' | 'settings' | 'adPanel' | 'createlisting' | 'inventory' | 'scheduleshow' | 'profileshop' | 'showdetail' | 'prelive' | 'rehearsal' | 'showsummary';
type DmMsg = { id: number; sender_id: number; recipient_id: number; sender_username: string; body: string; created_at: string; read_at?: string | null };
type Conversation = { user_id: number; username: string; full_name: string; role?: string; last_body: string; last_at: string; unread_count?: number };
type DmPeer = { user_id: number; username: string; full_name: string };
type WsEventMsg = {
  type?: string; product_id?: number; amount?: string; current_price?: string;
  remaining_seconds?: number; username?: string; user_id?: number; text?: string; status?: string; detail?: string;
  created_at?: string;
  messages?: { username?: string; user_id?: number; text?: string; created_at?: string }[];
  // Sequential auction workflow fields (server-authoritative timer sync).
  ends_at?: string; server_time?: number; sudden_death?: boolean; is_sudden_death?: boolean;
  mode?: string; bid_count?: number; winner_username?: string | null; winner_id?: number | null;
  stock_remaining?: number; price?: string; pinned_product_id?: number | null;
  buyer_id?: number | null;
  auction?: { product_id?: number; ends_at?: string; remaining_seconds?: number; server_time?: number; sudden_death?: boolean } | null;
  viewer_count?: number; chat_enabled?: boolean; slow_mode?: boolean;
  stage_mode?: string | null;
  entrants_count?: number;
  giveaway?: { product_id?: number; ends_at?: string; entrants_count?: number } | null;
  products?: ApiProduct[];
  offer?: ApiOffer;
  product?: {
    id?: number; status?: string; current_price?: string; stock?: number;
    listing_type?: string; sudden_death?: boolean; auction_ends_at?: string | null;
    title?: string; category?: string;
    allow_pre_bids?: boolean; accept_offers?: boolean; flash_sale?: boolean;
    flash_price?: string | null; flash_ends_at?: string | null;
    lot_number?: number | null; lot_total?: number | null;
  };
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
/** Parse a server ISO timestamp; naive values (no tz suffix, e.g. from
 *  SQLite) are UTC, not local time — appending 'Z' keeps countdowns and
 *  elapsed times correct regardless of backend storage. */
const parseServerTime = (s?: string | null): number => {
  if (!s) return NaN;
  const t = s.trim();
  if (!t.includes('T')) return Date.parse(t);
  return /(Z|[+-]\d{2}:?\d{2})$/i.test(t) ? Date.parse(t) : Date.parse(t + 'Z');
};
const incrementFor = (amount: number) =>
  amount < 10 ? 1 : amount < 50 ? 2 : amount < 100 ? 5 : 10;
const lotTypeFromApi = (t?: string): Lot['listingType'] => (t === 'buy_now' ? 'buy_now' : t === 'giveaway' ? 'giveaway' : 'auction');

/* ------------------------- Backend API (FastAPI) ------------------------- */
// Deployed builds use same-origin relative URLs: worker.ts proxies API
// paths to the Render backend, so there is no CORS anywhere. Local dev
// (vite on localhost) talks to the FastAPI backend on :8000 directly.
const API_URL: string =
  (import.meta.env.VITE_API_URL || '').trim().replace(/\/$/, '') ||
  (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1'
    ? 'http://localhost:8000'
    : '');
// WebSockets always connect straight to the Render backend.
const WS_BASE: string = API_URL.replace(/^http/, 'ws') || 'wss://whatnot-clone5.onrender.com';
// Google Sign-In (Identity Services). Set at build/deploy time; the same
// client id must be configured as GOOGLE_CLIENT_ID on the backend.
// Empty = Google button shows a "not configured" notice instead.
const GOOGLE_CLIENT_ID: string = (import.meta.env.VITE_GOOGLE_CLIENT_ID || '').trim();
// Phoenix Live Service (chat + auction relay transport; the FastAPI
// engine stays authoritative). Empty = previous FastAPI-only transport.
const LIVE_SERVICE_URL: string = (import.meta.env.VITE_LIVE_SERVICE_URL || '')
  .trim()
  .replace(/\/$/, '')
  .replace(/^http/, 'ws');

/** Room broadcast types the Phoenix live relay forwards (everything the
 *  FastAPI manager broadcasts except chat, which has its own Phoenix
 *  channel). Used to drop FastAPI duplicates when Phoenix is joined. */
const PHOENIX_RELAY_PREFIXES = ['auction:', 'bid:', 'item:', 'buy_now:', 'offer:', 'giveaway:', 'store:'];
const PHOENIX_RELAY_EXACT = new Set(['product_updated', 'viewer:count', 'stage:mode', 'chat:settings', 'show:ended']);
function isRelayedBroadcastType(t?: string): boolean {
  if (!t) return false;
  return PHOENIX_RELAY_EXACT.has(t) || PHOENIX_RELAY_PREFIXES.some((p) => t.startsWith(p));
}

/* Firebase Auth: Firebase verifies the credential (email/password or
   Google); the backend verifies the Firebase ID token and issues our
   session JWT (POST /auth/firebase) so roles/admin/suspend stay ours. */
type BackendAuthUser = { id: number; full_name: string; username: string; email: string; country: string; phone?: string; role: string; is_admin?: boolean };
function authUserFromBackend(u: BackendAuthUser): User {
  return { id: u.id, name: u.full_name || u.username, email: u.email, country: u.country, phone: u.phone || '', role: u.role, is_admin: !!u.is_admin };
}
async function exchangeFirebaseToken(
  idToken: string,
  role: 'buyer' | 'seller',
  profile?: { full_name?: string; country?: string; phone?: string; create_only?: boolean },
): Promise<{ access_token: string; user: BackendAuthUser }> {
  return apiJson<{ access_token: string; user: BackendAuthUser }>('/auth/firebase', {
    method: 'POST',
    body: {
      id_token: idToken,
      role,
      full_name: profile?.full_name || '',
      country: profile?.country || '',
      phone: profile?.phone || '',
      create_only: !!profile?.create_only,
    },
  });
}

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
  if (c.includes('watch')) return '⌚';
  if (c.includes('jewel')) return '💍';
  if (c.includes('electronic') || c.includes('headphone')) return '🎧';
  if (c.includes('music') || c.includes('guitar') || c.includes('vinyl')) return '🎸';
  if (c.includes('card')) return '🃏';
  if (c.includes('video game') || c.includes('game')) return '🎮';
  if (c.includes('crystal') || c.includes('gemstone') || c.includes('rock')) return '💎';
  if (c.includes('baby') || c.includes('children')) return '👶';
  if (c.includes('knit') || c.includes('yarn') || c.includes('handmade')) return '🧶';
  if (c.includes('outdoor') || c.includes('hiking') || c.includes('backpack')) return '🎒';
  if (c.includes('wholesale')) return '📦';
  if (c.includes('food') || c.includes('candy') || c.includes('sweet')) return '🍬';
  if (c.includes('sport') || c.includes('basketball') || c.includes('football')) return '🏀';
  if (c.includes('pet') || c.includes('dog')) return '🐾';
  if (c.includes('japan')) return '🇯🇵';
  if (c.includes('plant') || c.includes('garden') || c.includes('home')) return '🪴';
  if (c.includes('book') || c.includes('movie')) return '📚';
  if (c.includes('antique') || c.includes('vase') || c.includes('vintage decor')) return '🏺';
  if (c.includes('bag') || c.includes('purse')) return '👜';
  if (c.includes('sneak') || c.includes('shoe')) return '👟';
  if (c.includes('comic') || c.includes('manga') || c.includes('anime')) return '📚';
  if (c.includes('car') || c.includes('truck')) return '🚗'; // (card check above runs first: "trading cards" is not a car)
  if (c.includes('dress')) return '👗';
  if (c.includes('coin')) return '🪙';
  if (c.includes('money') || c.includes('cash')) return '💵';
  if (c.includes('beauty') || c.includes('lipstick') || c.includes('perfume')) return '💄';
  if (c.includes('toy')) return '🧸';
  if (c.includes('vintage')) return '🧥';
  if (c.includes('fashion') || c.includes('cloth')) return '👕';
  return '🎁';
};
const hueForString = (s: string) => {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) % 360;
  return h;
};

type ApiStream = { id: number; seller_id: number; seller_username?: string; seller_name?: string; title: string; category: string; status: string; viewer_count: number; started_at?: string | null };
type ApiProduct = {
  id: number; stream_id: number; seller_id: number; title: string; description: string;
  category: string; condition: string; image_url: string; video_url: string;
  starting_price: string; buy_now_price: string | null;
  current_price: string; status: string; queue_position: number;
  listing_type?: string; stock?: number; min_increment?: string | null;
  auction_ends_at?: string | null; sudden_death?: boolean;
  allow_pre_bids?: boolean; accept_offers?: boolean; flash_sale?: boolean;
  flash_price?: string | null; flash_ends_at?: string | null;
  lot_number?: number | null; lot_total?: number | null;
};
type ApiOffer = {
  id: number; product_id: number; stream_id: number; buyer_id: number; seller_id: number;
  amount: string; status: string; buyer_username?: string | null; username?: string | null;
};
type ApiPaymentMethod = { id: number; brand: string; last4: string; is_default: boolean };
type ApiOrder = {
  id: number; product_id: number; stream_id: number; buyer_id: number; seller_id: number;
  seller_username?: string; seller_name?: string;
  amount: string; status: string;
};

async function fetchBackendRooms(): Promise<Room[]> {
  const streams = await apiJson<ApiStream[]>('/streams');
  // Fetch every stream's products in parallel (was sequential — each
  // extra stream added a full round-trip to first paint).
  const rooms: Room[] = await Promise.all(streams.map(async (s) => {
    const products = await apiJson<ApiProduct[]>(`/streams/${s.id}/products`).catch(() => [] as ApiProduct[]);
    const lots: Lot[] = products.map((p) => ({
      id: `be-product-${p.id}`,
      backendId: p.id,
      backendStatus: p.status,
      title: p.title,
      detail: p.description || 'Listed via the backend API.',
      condition: p.condition || 'See seller',
      emoji: emojiForCategory(p.category),
      category: p.category,
      listingType: lotTypeFromApi(p.listing_type),
      stock: p.stock ?? 1,
      minIncrement: p.min_increment ? Number(p.min_increment) : undefined,
      suddenDeath: !!p.sudden_death,
      allowPreBids: !!p.allow_pre_bids,
      acceptOffers: !!p.accept_offers,
      flashSale: !!p.flash_sale,
      flashPrice: p.flash_price ? Number(p.flash_price) : undefined,
      flashEndsAt: p.flash_ends_at || undefined,
      lotNumber: p.lot_number ?? undefined,
      lotTotal: p.lot_total ?? undefined,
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
    const firstLive = lots.findIndex((l) => l.backendStatus === 'live' || l.backendStatus === 'pinned');
    return {
      id: `be-stream-${s.id}`,
      backendId: s.id,
      backendSellerId: s.seller_id,
      streamStatus: s.status,
      startedAt: s.started_at || undefined,
      seller: s.seller_name || s.seller_username || `Seller #${s.seller_id}`,
      handle: s.seller_username ? `@${s.seller_username}` : `@seller-${s.seller_id}`,
      followers: '—',
      rating: 5,
      title: s.title,
      category: s.category || 'Collectibles',
      viewers: s.viewer_count || 0,
      hue: hueForString(s.title),
      emoji: emojiForCategory(s.category),
      lots: lots.length ? lots : [{
        id: `be-stream-${s.id}-empty`, backendId: undefined, backendStatus: 'queued',
        title: 'First lot coming up…', detail: 'The seller has not queued any products yet.',
        condition: '—', emoji: '🎁', hue: hueForString(s.title), startPrice: 1, currentBid: 1,
        endsInSec: 0, bids: [], sold: true,
      }],
      lotIndex: firstLive >= 0 ? firstLive : 0,
      chat: [],
      endedLots: [],
    };
  }));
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
      seller: o.seller_name || o.seller_username || `Seller #${o.seller_id}`,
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
  // Set on explicit logout so the Firebase session-restore effect does
  // not immediately re-exchange the (still signing-out) Firebase session
  // and log the user straight back in. Reset on manual login.
  const firebaseRestoreSuppressedRef = useRef(false);
  const [backendOrders, setBackendOrders] = useState<Order[]>([]);
  const [rooms, setRooms] = useState<Room[]>([]);
  const [roomsLoaded, setRoomsLoaded] = useState(false);
  const [following, setFollowing] = useState<string[]>(() => load('bidlive-following', []));
  const [view, setView] = useState<View>('home');
  const [openRoomId, setOpenRoomId] = useState<string | null>(() => {
    // Deep link from a push notification tap (?room=be-stream-{id}).
    try { return new URLSearchParams(window.location.search).get('room'); } catch { return null; }
  });
  const [authOpen, setAuthOpen] = useState<null | 'signup' | 'login'>(() => {
    const p = new URLSearchParams(window.location.search).get('auth');
    return p === 'signup' || p === 'login' ? p : null;
  });
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<string>('All');
  const [productLot, setProductLot] = useState<Lot | null>(null);
  const [toast, setToast] = useState('');
  const [inboxOpen, setInboxOpen] = useState(false);
  const [inboxUnread, setInboxUnread] = useState(0);
  const reloadInboxUnread = useCallback(() => {
    if (!user || !token) {
      setInboxUnread(0);
      return;
    }
    apiJson<Conversation[]>('/messages/conversations', { token })
      .then((list) => {
        if (Array.isArray(list)) setInboxUnread(list.reduce((s, c) => s + (c.unread_count || 0), 0));
      })
      .catch(() => { /* badge refresh is best-effort */ });
  }, [user, token]);
  useEffect(() => {
    reloadInboxUnread();
    if (!user || !token) return;
    const iv = setInterval(reloadInboxUnread, 15000);
    return () => clearInterval(iv);
  }, [reloadInboxUnread, user, token]);

  // Web Push: if this device already granted notification permission,
  // (re)register its FCM token with the backend for go-live alerts.
  useEffect(() => {
    if (!user || !token) return;
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
    let live = true;
    firebasePushToken()
      .then(async (t) => {
        if (!live || !t) return;
        try { localStorage.setItem('bidlive-fcm-token', t); } catch { /* ignore */ }
        await apiJson('/push/tokens', { method: 'POST', body: { token: t, platform: 'web' }, token }).catch(() => {});
      })
      .catch(() => { /* push registration is best-effort */ });
    return () => { live = false; };
  }, [user, token]);

  // Foreground pushes (app open) arrive here; background ones are shown
  // by the FCM service worker.
  useEffect(() => {
    if (!user || !token) return;
    let live = true;
    let unsub: (() => void) | null = null;
    onForegroundPush((p) => {
      if (live) setToast(`🔴 ${p.title}${p.body ? ` — ${p.body}` : ''}`);
    })
      .then((u) => { if (live) unsub = u; else u?.(); })
      .catch(() => { /* foreground push optional */ });
    return () => { live = false; unsub?.(); };
  }, [user, token]);

  // Backfill: follows made before backend follow-sync existed live only in
  // this device's localStorage. Once rooms (with seller ids) are loaded,
  // mirror each of those follows to the backend (idempotent POST) so
  // go-live push alerts include them.
  const followSyncedRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!user || !token || !roomsLoaded) return;
    for (const handle of following) {
      if (followSyncedRef.current.has(handle)) continue;
      const sellerId = rooms.find((r) => r.handle === handle)?.backendSellerId;
      if (sellerId === undefined) continue;
      followSyncedRef.current.add(handle);
      apiJson(`/follows/${sellerId}`, { method: 'POST', token }).catch(() => {
        followSyncedRef.current.delete(handle);
      });
    }
  }, [user, token, roomsLoaded, rooms, following]);

  // One-time hint (per session) pointing at the push opt-in — the browser
  // permission prompt itself still only happens from a user tap.
  const pushHintShownRef = useRef(false);
  useEffect(() => {
    if (!user || !token || pushHintShownRef.current) return;
    if (pushPermissionState() !== 'default') return;
    pushHintShownRef.current = true;
    setToast('🔴 Turn on notifications in Account → Live notifications to get alerted when a seller you follow goes live.');
  }, [user, token]);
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
  const isMobileBrowser =
    typeof window !== 'undefined' &&
    (window.matchMedia?.('(max-width: 640px)').matches || 'ontouchstart' in window);
  // Show on every mobile browser open (not just when Chrome fires its
  // prompt): a browser tab always looks like a website — installing is
  // what makes it open full-screen like the real app.
  const showInstallBanner = !isStandalone && !installDismissed && (!!installPrompt || isIOS || isMobileBrowser);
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
    apiJson<{ id: number; full_name: string; username: string; email: string; country: string; phone?: string; role: string; is_admin?: boolean }>(
      '/auth/me', { token },
    )
      .then((me) => {
        setUser({ id: me.id, name: me.full_name || me.username, email: me.email, country: me.country, phone: me.phone || '', role: me.role, is_admin: !!me.is_admin });
        if (me.is_admin) setView('adPanel');
      })
      .catch(async (err) => {
        if (err instanceof ApiError && err.status === 401) {
          setToken(null);
          // Stored session expired — if Firebase still has a sign-in,
          // silently exchange it for a fresh backend session.
          if (FIREBASE_CONFIGURED && !firebaseRestoreSuppressedRef.current) {
            const idToken = await firebaseCurrentIdToken().catch(() => null);
            if (idToken && !firebaseRestoreSuppressedRef.current) {
              try {
                const data = await exchangeFirebaseToken(idToken, 'buyer');
                if (firebaseRestoreSuppressedRef.current) return;
                setToken(data.access_token);
                setUser(authUserFromBackend(data.user));
                if (data.user.is_admin) setView('adPanel');
              } catch { /* stay logged out */ }
            }
          }
        }
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Restore a Firebase session (e.g. after Google redirect sign-in) when
  // this tab has no stored backend token.
  useEffect(() => {
    if (token || !FIREBASE_CONFIGURED || firebaseRestoreSuppressedRef.current) return;
    let cancelled = false;
    (async () => {
      // Create-only Google sign-up via redirect: account was created,
      // now sign straight back out instead of restoring a session.
      try {
        if (sessionStorage.getItem('bidlive-fb-create-only') === '1') {
          sessionStorage.removeItem('bidlive-fb-create-only');
          await firebaseRedirectIdToken().catch(() => null);
          await firebaseSignOutUser().catch(() => { /* ignore */ });
          return;
        }
      } catch { /* ignore */ }
      const idToken =
        (await firebaseRedirectIdToken().catch(() => null)) ||
        (await firebaseCurrentIdToken().catch(() => null));
      if (cancelled || firebaseRestoreSuppressedRef.current || !idToken) return;
      try {
        const data = await exchangeFirebaseToken(idToken, 'buyer');
        if (cancelled || firebaseRestoreSuppressedRef.current) return;
        setToken(data.access_token);
        setUser(authUserFromBackend(data.user));
        if (data.user.is_admin) setView('adPanel');
      } catch { /* not signed in / backend unreachable — stay logged out */ }
    })();
    return () => { cancelled = true; };
  }, [token]);

  // Admin accounts live only in the Admin Console (plus Account settings
  // for password/email): any other navigation bounces back to the panel.
  useEffect(() => {
    if (user?.is_admin && view !== 'adPanel' && view !== 'settings') setView('adPanel');
  }, [user?.is_admin, view]);

  // Load real backend streams (the only rooms there are), once.
  const backendRoomsLoaded = useRef(false);
  useEffect(() => {
    if (backendRoomsLoaded.current) return;
    backendRoomsLoaded.current = true;
    fetchBackendRooms()
      .then((backendRooms) => {
        if (backendRooms.length) setRooms(backendRooms);
      })
      .catch(() => { /* backend offline — empty feed until the API is up */ })
      .finally(() => setRoomsLoaded(true));
  }, []);

  // Preload the LiveKit stage chunk in the background so tapping a live
  // card opens the room instantly instead of downloading it on tap.
  useEffect(() => {
    const t = window.setTimeout(() => { void import('./components/LiveKitStage').catch(() => {}); }, 2500);
    return () => window.clearTimeout(t);
  }, []);

  const refreshBackendOrders = () => {
    if (!token) return;
    fetchBackendOrders(token).then(setBackendOrders).catch(() => {});
  };

  // ---- Seller Hub / listing flow / scheduled shows (device-local store) ----
  const [sellerStore, setSellerStore] = useState<SellerStore>(() => loadSellerStore(user?.id ?? 'seed'));
  useEffect(() => { saveSellerStore(sellerStore); }, [sellerStore]);
  const [sellMenuOpen, setSellMenuOpen] = useState(false);
  const [listingIntent, setListingIntent] = useState<{ id?: string; returnShowId?: string; nonce: number } | null>(null);
  const [schedulePreset, setSchedulePreset] = useState<{ showId?: string; listingId?: string; step?: number } | null>(null);
  const [detailShowId, setDetailShowId] = useState<string | null>(null);
  const [preliveShowId, setPreliveShowId] = useState<string | null>(null);
  const [rehearsalShowId, setRehearsalShowId] = useState<string | null>(null);
  const [showSummary, setShowSummary] = useState<ShowSummaryData | null>(null);
  const [shopSeller, setShopSeller] = useState<{ id: string | number; name: string } | null>(null);
  const openCreateListing = (opts?: { id?: string; returnShowId?: string }) => {
    setListingIntent({ id: opts?.id, returnShowId: opts?.returnShowId, nonce: Date.now() });
    setView('createlisting');
    setOpenRoomId(null);
    window.scrollTo({ top: 0 });
  };
  const createBackendProduct = async (
    listing: Listing,
    streamId: number,
    lot?: { n: number; total: number },
  ): Promise<ApiProduct | null> => {
    if (!token) return null;
    const firstMedia = listing.media[0]?.url || '';
    const imageUrl = /^https?:\/\//i.test(firstMedia) || firstMedia.startsWith('/media/') ? firstMedia : '';
    try {
      return await apiJson<ApiProduct>(`/streams/${streamId}/products`, {
        method: 'POST',
        token,
        body: {
          title: lot ? `${listing.title || 'Untitled'} #${lot.n}` : (listing.title || 'Untitled'),
          description: listing.description || 'Listed from Seller Hub.',
          category: listing.category || 'Collectibles',
          condition: listing.condition || 'As described',
          image_url: imageUrl,
          video_url: '',
          starting_price: listing.format === 'giveaway' ? '1' : String(Math.max(1, listingPrice(listing) || 1)),
          buy_now_price: listing.format === 'buy_now' ? String(Math.max(1, listingPrice(listing) || 1)) : null,
          listing_type: listing.format,
          stock: lot ? 1 : Math.max(1, effectiveQty(listing) || 1),
          lot_number: lot?.n ?? null,
          lot_total: lot?.total ?? null,
          min_increment: null,
          allow_pre_bids: !!listing.allowPreBids,
          accept_offers: !!listing.acceptOffers,
        },
      });
    } catch {
      return null;
    }
  };
  // Sequential batches become one backend Product per unit ("#1".." #N"),
  // each its own timed auction with its own order; everything else stays
  // a single product exactly as before.
  const createBackendProductUnits = async (listing: Listing, streamId: number): Promise<ApiProduct[]> => {
    if (!isSequentialListing(listing)) {
      const p = await createBackendProduct(listing, streamId);
      return p ? [p] : [];
    }
    const total = Math.min(100, effectiveQty(listing));
    // Create units in parallel batches (lot numbers are explicit in each
    // request body, and results are reassembled in lot order) — creating
    // e.g. 50 lots one-by-one made "going live" take tens of seconds.
    const results: Array<ApiProduct | null> = new Array(total).fill(null);
    for (let i = 0; i < total; i += 8) {
      const batch = await Promise.all(
        Array.from({ length: Math.min(8, total - i) }, (_, k) =>
          createBackendProduct(listing, streamId, { n: i + k + 1, total })),
      );
      batch.forEach((p, k) => { results[i + k] = p; });
    }
    return results.filter((p): p is ApiProduct => !!p);
  };
  const publishListingToBackend = async (listing: Listing) => {
    if (!token) return;
    let updated = listing;
    for (const showId of listing.showIds) {
      const show = sellerStore.shows.find((s) => s.id === showId);
      if (!show?.streamId || updated.productId) continue;
      const units = await createBackendProductUnits(updated, show.streamId);
      if (units.length) updated = { ...updated, productId: units[0].id, productIds: units.map((u) => u.id), streamId: show.streamId };
    }
    if (updated !== listing) {
      setSellerStore((prev) => ({ ...prev, listings: prev.listings.map((l) => (l.id === updated.id ? updated : l)) }));
    }
  };
  const goLiveShow = async (show: ScheduledShow) => {
    if (!token) { setAuthOpen('login'); return; }
    try {
      const stream = await apiJson<ApiStream>('/streams', { method: 'POST', body: { title: show.title || 'My Live Show', category: show.category || 'Collectibles' }, token });
      await apiJson(`/streams/${stream.id}/status`, { method: 'PATCH', body: { status: 'live' }, token }).catch(() => {});
      // Carry the Pre-Live camera choice into this show's room (the room
      // reads `stage-mode-<streamId>` on mount, before it first renders).
      try {
        const pref = sessionStorage.getItem('bidlive-stage-mode-pref');
        if (pref === 'camera' || pref === 'image') sessionStorage.setItem(`stage-mode-${stream.id}`, pref);
      } catch { /* ignore */ }
      // Open the room as soon as the stream is live. Products are created
      // in the background (parallel batches) and appear in the queue as
      // they land (the room polls product states), instead of blocking
      // "going live" on every single product upload first.
      setSellerStore((prev) => ({
        ...prev,
        shows: prev.shows.map((s) => (s.id === show.id ? { ...s, streamId: stream.id, status: 'live' } : s)),
        sessions: [...prev.sessions, {
          id: 'session-' + Date.now(), showId: show.id, streamId: stream.id, title: show.title,
          startedAt: new Date().toISOString(), peakViewers: 0, salesTotal: 0, ordersCount: 0,
          tipsTotal: 0, itemsSold: 0, giveawaysWon: 0, topItemTitle: '', chat: [],
        }],
      }));
      const fresh = await fetchBackendRooms().catch(() => [] as Room[]);
      if (fresh.length) setRooms(fresh);
      setOpenRoomId(`be-stream-${stream.id}`);
      setToast('🔴 You are LIVE!');
      void (async () => {
        const created: Record<string, { first: number; ids: number[] }> = {};
        for (const lid of show.listingIds) {
          const listing = sellerStore.listings.find((l) => l.id === lid);
          if (!listing || listing.productId) continue;
          const units = await createBackendProductUnits(listing, stream.id);
          if (units.length) created[listing.id] = { first: units[0].id, ids: units.map((u) => u.id) };
        }
        if (Object.keys(created).length) {
          setSellerStore((prev) => ({
            ...prev,
            listings: prev.listings.map((l) => (created[l.id] ? { ...l, productId: created[l.id].first, productIds: created[l.id].ids, streamId: stream.id } : l)),
          }));
        }
        fetchBackendRooms().then((fresh2) => { if (fresh2.length) setRooms(fresh2); }).catch(() => {});
      })();
    } catch (err) {
      setToast(err instanceof ApiError ? err.message : 'Could not go live — backend unreachable.');
    }
  };
  const buyListingLocal = (listing: Listing) => {
    if (!user) { setAuthOpen('signup'); return; }
    if (listing.format === 'giveaway') {
      const me = user.name || user.email;
      setSellerStore((prev) => ({
        ...prev,
        listings: prev.listings.map((l) => l.id === listing.id && !(l.entrants || []).includes(me) ? { ...l, entrants: [...(l.entrants || []), me] } : l),
      }));
      setToast(`Entered the giveaway for “${listing.title}” — good luck!`);
      return;
    }
    if (listing.productId && token) {
      apiJson(`/products/${listing.productId}/buy-now`, { method: 'POST', token })
        .then((o: unknown) => {
          const ord = o as { amount?: string };
          setSellerStore((prev) => ({
            ...prev,
            listings: prev.listings.map((l) => {
              if (l.id !== listing.id) return l;
              const qty = Math.max(0, effectiveQty(l) - 1);
              return { ...l, quantity: l.variantsEnabled ? l.quantity : qty, status: qty === 0 ? 'sold' : l.status };
            }),
          }));
          setToast(`Bought “${listing.title}”${ord?.amount ? ` for ${fmt(Number(ord.amount))}` : ''} — charged to your saved card.`);
          refreshBackendOrders();
        })
        .catch((err) => setToast(err instanceof ApiError ? err.message : 'Purchase failed — try again in the live room.'));
      return;
    }
    setSellerStore((prev) => ({
      ...prev,
      listings: prev.listings.map((l) => {
        if (l.id !== listing.id) return l;
        const qty = Math.max(0, effectiveQty(l) - 1);
        return { ...l, quantity: l.variantsEnabled ? l.quantity : qty, status: qty === 0 ? 'sold' : l.status };
      }),
      mockOrders: [...prev.mockOrders, {
        id: 'mock-' + Date.now(), listingId: listing.id, title: listing.title,
        lotLabel: isSequentialListing(listing) ? slotLabel(listing, Math.max(1, effectiveQty(listing))) : undefined,
        amount: listingPrice(listing), buyerName: user.name, sellerName: user.name,
        kind: 'buy_now', status: 'pending_payment', createdAt: new Date().toISOString(),
      }],
    }));
    setToast(`Bought “${listing.title}” (demo checkout).`);
  };

  const roomsRefreshing = useRef(false);
  const refreshRooms = () => {
    if (roomsRefreshing.current || openRoomIdRef.current !== null) return;
    roomsRefreshing.current = true;
    fetchBackendRooms()
      // Never blank the feed on a transient empty response (cold
      // backend, momentarily no streams): keep the last good rooms.
      .then((fresh) => { if (openRoomIdRef.current === null && fresh.length > 0) setRooms(fresh); })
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
      ws = new WebSocket(`${WS_BASE}/ws/feed`);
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
    // Suppress Firebase auto-restore BEFORE clearing the token, otherwise
    // the restore effect re-exchanges the still-present Firebase session
    // (sign-out is async) and logs the user straight back in.
    firebaseRestoreSuppressedRef.current = true;
    if (FIREBASE_CONFIGURED) void firebaseSignOutUser().catch(() => { /* ignore */ });
    // Unregister this device's push token so alerts stop for this account.
    try {
      const savedPush = localStorage.getItem('bidlive-fcm-token');
      if (savedPush && token) {
        void apiJson('/push/tokens', { method: 'DELETE', body: { token: savedPush }, token }).catch(() => {});
      }
      localStorage.removeItem('bidlive-fcm-token');
    } catch { /* ignore */ }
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
  const lotFromPayload = (p: ApiProduct): Lot => ({
    id: `be-product-${p.id}`,
    backendId: p.id,
    backendStatus: p.status,
    title: p.title,
    detail: p.description || 'Listed via the backend API.',
    condition: p.condition || 'See seller',
    emoji: emojiForCategory(p.category),
    category: p.category,
    listingType: lotTypeFromApi(p.listing_type),
    stock: p.stock ?? 1,
    minIncrement: p.min_increment ? Number(p.min_increment) : undefined,
    suddenDeath: !!p.sudden_death,
    allowPreBids: !!p.allow_pre_bids,
    acceptOffers: !!p.accept_offers,
    flashSale: !!p.flash_sale,
    flashPrice: p.flash_price ? Number(p.flash_price) : undefined,
    flashEndsAt: p.flash_ends_at || undefined,
    lotNumber: p.lot_number ?? undefined,
    lotTotal: p.lot_total ?? undefined,
    videoUrl: p.video_url || undefined,
    imageUrl: p.image_url || undefined,
    hue: hueForString(p.title),
    startPrice: Number(p.starting_price),
    currentBid: Number(p.current_price),
    buyNow: p.buy_now_price ? Number(p.buy_now_price) : undefined,
    endsInSec: p.status === 'live' ? AUCTION_SECONDS : 0,
    bids: [],
    sold: p.status === 'sold',
  });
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
    if (msg.type === 'stage:mode' && (msg.mode === 'camera' || msg.mode === 'image')) {
      // Seller switched between fullscreen camera and product+face
      // window — every viewer in the room follows.
      window.dispatchEvent(new CustomEvent('bidlive-stage-mode', { detail: { mode: msg.mode, roomId } }));
      return;
    }
    const ev = msg.type ?? '';
    if (ev === 'room:resync' && Array.isArray(msg.products)) {
      // In-room REST resync (poll/visibility): merge fresh product states
      // and jump the stage to the live/pinned lot. Self-heals any missed
      // WS event without needing a page reload.
      const products = msg.products;
      const byId = new Map(products.map((p) => [p.id, p]));
      setRooms((prev) => prev.map((r) => {
        if (r.id !== roomId) return r;
        const lots = r.lots.map((l) => {
          const p = l.backendId !== undefined ? byId.get(l.backendId) : undefined;
          if (!p) return l;
          return {
            ...l,
            backendStatus: p.status,
            currentBid: Number(p.current_price),
            stock: p.stock ?? l.stock,
            listingType: lotTypeFromApi(p.listing_type),
            suddenDeath: !!p.sudden_death,
            allowPreBids: !!p.allow_pre_bids,
            acceptOffers: !!p.accept_offers,
            flashSale: !!p.flash_sale,
            flashPrice: p.flash_price ? Number(p.flash_price) : l.flashPrice,
            flashEndsAt: p.flash_ends_at || l.flashEndsAt,
            lotNumber: p.lot_number ?? l.lotNumber,
            lotTotal: p.lot_total ?? l.lotTotal,
            sold: p.status === 'sold' ? true : l.sold,
          };
        });
        // Append lots added mid-stream (Quick Add) that this client has
        // not seen yet, so pin/start for them works without a reload.
        const known = new Set(lots.map((l) => l.backendId));
        for (const p of products) {
          if (!known.has(p.id)) lots.push(lotFromPayload(p));
        }
        const liveIdx = lots.findIndex((l) => l.backendStatus === 'live');
        const pinnedIdx = lots.findIndex((l) => l.backendStatus === 'pinned');
        return { ...r, lots, lotIndex: liveIdx >= 0 ? liveIdx : pinnedIdx >= 0 ? pinnedIdx : r.lotIndex };
      }));
      return;
    }
    if (ev === 'auction:cancelled' || ev === 'auction_cancelled') {
      setRooms((prev) => prev.map((r) => {
        if (r.id !== roomId) return r;
        const lots = r.lots.map((l) => (l.backendId === msg.product_id ? { ...l, backendStatus: 'queued', currentBid: l.startPrice, bids: [], suddenDeath: false, sold: false } : l));
        return { ...r, lots };
      }));
      return;
    }
    // Pin/showcase + store sync: switch the stage to the pinned lot and
    // refresh stock/status/prices on the affected lot.
    if (ev === 'item:pinned' || ev === 'store:updated' || ev === 'buy_now:claimed') {
      const pid = msg.product_id ?? msg.product?.id;
      if (pid === undefined) return;
      setRooms((prev) => prev.map((r) => {
        if (r.id !== roomId) return r;
        const idx = r.lots.findIndex((l) => l.backendId === pid);
        if (idx < 0) {
          // Lot added mid-stream (Quick Add) — append it, and jump to it
          // when the seller pins it for showcase.
          const p = msg.product;
          if (!p?.id || ev === 'buy_now:claimed') return r;
          const lots = [...r.lots, lotFromPayload(p as unknown as ApiProduct)];
          return ev === 'item:pinned' ? { ...r, lots, lotIndex: lots.length - 1 } : { ...r, lots };
        }
        const lots = r.lots.map((l, i) => {
          if (i !== idx) return l;
          const p = msg.product;
          return {
            ...l,
            backendStatus: p?.status ?? l.backendStatus,
            currentBid: p?.current_price ? Number(p.current_price) : l.currentBid,
            stock: ev === 'buy_now:claimed' ? (msg.stock_remaining ?? l.stock) : (p?.stock ?? l.stock),
            listingType: p?.listing_type ? lotTypeFromApi(p.listing_type) : l.listingType,
            suddenDeath: p?.sudden_death ?? l.suddenDeath,
            allowPreBids: p?.allow_pre_bids ?? l.allowPreBids,
            acceptOffers: p?.accept_offers ?? l.acceptOffers,
            flashSale: p?.flash_sale ?? l.flashSale,
            flashPrice: p?.flash_price ? Number(p.flash_price) : l.flashPrice,
            flashEndsAt: p?.flash_ends_at ?? l.flashEndsAt,
            lotNumber: p?.lot_number ?? l.lotNumber,
            lotTotal: p?.lot_total ?? l.lotTotal,
            sold: p?.status === 'sold' ? true : l.sold,
          };
        });
        return ev === 'item:pinned' ? { ...r, lots, lotIndex: idx } : { ...r, lots };
      }));
      return;
    }
    const isStarted = ev === 'auction:started' || ev === 'auction_started';
    const isBid = ev === 'bid:placed' || ev === 'bid_placed';
    const isEnded = ev === 'auction:ended' || ev === 'auction_ended';
    const isExtended = ev === 'auction:extended' || ev === 'auction_extended';
    if (!isStarted && !isBid && !isEnded && !isExtended) return;
    setRooms((prev) => prev.map((r) => {
      if (r.id !== roomId) return r;
      const idx = r.lots.findIndex((l) => l.backendId === msg.product_id);
      if (idx < 0) return r;
      const lots = r.lots.map((l, i) => {
        if (i !== idx) return l;
        if (isStarted) {
          return { ...l, sold: false, backendStatus: 'live', currentBid: Number(msg.current_price ?? l.currentBid), endsInSec: msg.remaining_seconds ?? l.endsInSec, suddenDeath: msg.sudden_death ?? msg.is_sudden_death ?? l.suddenDeath };
        }
        if (isBid) {
          return { ...l, backendStatus: 'live', currentBid: Number(msg.current_price ?? msg.amount ?? l.currentBid), endsInSec: msg.remaining_seconds ?? l.endsInSec, suddenDeath: msg.sudden_death ?? msg.is_sudden_death ?? l.suddenDeath, bids: [{ user: msg.username || `user-${msg.user_id}`, userId: msg.user_id, amount: Number(msg.amount ?? 0), at: 'now' }, ...l.bids] };
        }
        if (isEnded) {
          return { ...l, sold: msg.status === 'sold', backendStatus: msg.status, currentBid: msg.amount ? Number(msg.amount) : l.currentBid };
        }
        return l; // extended: countdown handled in LiveRoom
      });
      if (isEnded) {
        // Stay on the sold lot so the winner overlay shows; the seller
        // moves on with Next Item (item:pinned switches the stage).
        // No chat announcement — like the real app, the win is shown by
        // the center overlay + dock, chat stays viewer messages only.
        return { ...r, lots };
      }
      // Started: jump straight to the started lot (buyers may have been
      // viewing a different queued lot than the seller started).
      if (isStarted) return { ...r, lots, lotIndex: idx };
      return { ...r, lots };
    }));
    if (isEnded) refreshBackendOrders();
  };

  const placeBackendBid = (room: Room, lot: Lot, custom?: number) => {
    if (!user) return;
    if (!token) {
      setToast('Log in to bid.');
      setAuthOpen('login');
      return;
    }
    const min = lot.currentBid + (lot.minIncrement ?? incrementFor(lot.currentBid));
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
                  lots: r.lots.map((l, i) =>
                    i === r.lotIndex
                      ? { ...l, currentBid: Number(p.current_price), sold: soldNow, backendStatus: p.status, bids: [{ user: user.name, userId: user.id, amount: Number(p.current_price), at: 'now' }, ...l.bids] }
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

  // Ask for notification permission (from a user-gesture call chain) and
  // register this device's FCM token for "seller is LIVE" push alerts.
  const enablePushForUser = async (): Promise<boolean> => {
    const t = await firebasePushToken().catch(() => null);
    if (!t || !token) return false;
    try { localStorage.setItem('bidlive-fcm-token', t); } catch { /* ignore */ }
    await apiJson('/push/tokens', { method: 'POST', body: { token: t, platform: 'web' }, token }).catch(() => {});
    return true;
  };

  const toggleFollow = (handle: string) => {
    requireUser(() => {
      const wasFollowing = following.includes(handle);
      setFollowing((prev) =>
        prev.includes(handle) ? prev.filter((h) => h !== handle) : [...prev, handle],
      );
      // Mirror the follow to the backend (by seller id) so going live can
      // push-notify this buyer. Rooms without a backend seller (mock/demo
      // rooms) keep just the local follow state.
      const sellerId = rooms.find((r) => r.handle === handle)?.backendSellerId;
      if (sellerId !== undefined && token) {
        if (wasFollowing) {
          apiJson(`/follows/${sellerId}`, { method: 'DELETE', token }).catch(() => {});
        } else {
          apiJson(`/follows/${sellerId}`, { method: 'POST', token }).catch(() => {});
          // Following a seller is the natural moment to ask for push
          // permission (only prompted while still undecided).
          if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
            void enablePushForUser();
          }
        }
      }
    });
  };

  // Category filtering works end-to-end: a seller picks a category in
  // Seller Studio, it is stored on the stream AND each product, and this
  // matcher checks the stream category, every lot's category, and (for
  // legacy shows) lot titles — so tapping "Watches" shows watch shows
  // and any show containing a watch lot. Older synonym names used by
  // seeded streams (Sneakers, Collectibles, Dress…) are grouped too.
  const CAT_GROUPS: Record<string, { cat: string[]; title: string[] }> = {
    'watches': { cat: ['watch'], title: ['watch'] },
    'sneakers & shoes': { cat: ['sneak', 'shoe'], title: ['sneaker', 'shoe', 'jordan', 'nike'] },
    'shoes': { cat: ['sneak', 'shoe'], title: ['sneaker', 'shoe', 'jordan', 'nike'] },
    'trading card games': { cat: ['trading card', 'pokemon', 'entertainment card'], title: ['pokemon', 'pikachu', 'charizard', 'trading card'] },
    'trading cards': { cat: ['trading card', 'pokemon', 'collectible', 'entertainment'], title: ['pokemon', 'pikachu', 'charizard', 'trading card', 'collectible'] },
    'sports cards': { cat: ['sports card', 'sport card', 'baseball card'], title: ['baseball card', 'sports card', 'basketball card', 'football card'] },
    'entertainment cards': { cat: ['entertainment card', 'trading card', 'pokemon'], title: ['pokemon', 'entertainment card'] },
    'jewellery': { cat: ['jewel'], title: ['ring', 'necklace', 'jewel'] },
    'electronics': { cat: ['electronic', 'gadget', 'headphone'], title: ['headphone', 'console', 'phone', 'camera', 'electronic'] },
    "men's fashion": { cat: ['men', 'fashion'], title: ['jacket', 'shirt', 'hoodie', 'jean'] },
    "women's fashion": { cat: ['women', 'dress', 'fashion'], title: ['dress', 'skirt', 'heel'] },
    'fashion': { cat: ['fashion', 'dress', 'cloth'], title: ['dress', 'jacket', 'shirt'] },
    'home & garden': { cat: ['home', 'garden', 'decor', 'plant'], title: ['plant', 'lamp', 'decor'] },
    'books & movies': { cat: ['book', 'movie', 'comic'], title: ['book', 'comic', 'novel', 'dvd'] },
    'toys & hobbies': { cat: ['toy', 'hobb'], title: ['toy', 'figure', 'figurine', 'lego'] },
    'designer toys': { cat: ['toy'], title: ['toy', 'figure', 'figurine'] },
    'coins & money': { cat: ['coin', 'money', 'cash'], title: ['coin', 'gold coin'] },
    'coins': { cat: ['coin', 'money'], title: ['coin'] },
    'estate sales & storage units': { cat: ['estate', 'storage', 'vintage'], title: ['vintage', 'antique', 'suitcase'] },
    'sports memorabilia': { cat: ['memorabilia'], title: ['helmet', 'jersey', 'memorabilia', 'autograph'] },
    'bags & accessories': { cat: ['bag', 'accessor'], title: ['bag', 'purse', 'handbag', 'wallet'] },
    'beauty': { cat: ['beauty'], title: ['lipstick', 'makeup', 'beauty', 'perfume', 'skincare'] },
    'music': { cat: ['music', 'instrument', 'vinyl', 'record'], title: ['guitar', 'vinyl', 'record', 'radio', 'instrument'] },
    'video games': { cat: ['video game', 'game', 'console'], title: ['ps5', 'xbox', 'nintendo', 'controller', 'game'] },
    'antiques & vintage decor': { cat: ['antique', 'vintage decor'], title: ['antique', 'vase', 'vintage'] },
    'rocks & crystals': { cat: ['rock', 'crystal', 'gem'], title: ['crystal', 'gemstone'] },
    'baby & children': { cat: ['baby', 'children', 'kids'], title: ['baby', 'kids', 'onesie'] },
    'arts & handmade': { cat: ['art', 'handmade'], title: ['handmade', 'yarn', 'knit', 'painting'] },
    'comics': { cat: ['comic'], title: ['comic', 'manga'] },
    'anime & manga': { cat: ['anime', 'manga', 'comic'], title: ['manga', 'anime'] },
    'outdoors': { cat: ['outdoor', 'hiking', 'camping'], title: ['backpack', 'hiking', 'camping', 'tent'] },
    'wholesale & deals': { cat: ['wholesale', 'deal'], title: ['wholesale', 'bulk'] },
    'food & drink': { cat: ['food', 'drink', 'candy', 'sweet'], title: ['candy', 'gummy', 'snack', 'food'] },
    'and whatnot': { cat: [], title: [] },
    'sporting goods': { cat: ['sporting', 'sporting goods'], title: ['basketball', 'football', 'bat', 'glove'] },
    'pets': { cat: ['pet', 'dog', 'cat'], title: ['pet', 'dog', 'puppy'] },
    'shop from japan': { cat: ['japan'], title: ['japan'] },
    'vintage': { cat: ['vintage'], title: ['vintage'] },
    'holiday shopping': { cat: ['holiday', 'christmas'], title: ['christmas', 'holiday', 'gift'] },
    'cars': { cat: ['car', 'auto', 'vehicle'], title: ['car', 'vehicle'] },
    'collectibles': { cat: ['collectible', 'trading card', 'pokemon'], title: ['pokemon', 'pikachu', 'collectible'] },
  };
  const roomMatchesCategory = (r: Room, chip: string) => {
    if (chip === 'All' || chip === 'Trending' || chip === 'For You') return true;
    const norm = (s: string) => s.toLowerCase().trim();
    const cats = [norm(r.category), ...r.lots.map((l) => norm(l.category ?? ''))].filter(Boolean);
    if (cats.includes(norm(chip))) return true;
    const group = CAT_GROUPS[norm(chip)];
    if (!group) return false;
    if (cats.some((c) => group.cat.some((k) => c.includes(k)))) return true;
    const titles = [norm(r.title), ...r.lots.map((l) => norm(l.title))];
    return titles.some((t) => group.title.some((k) => t.includes(k)));
  };

  const filteredRooms = useMemo(() => {
    const q = query.trim().toLowerCase();
    return rooms.filter((r) => {
      if (!roomMatchesCategory(r, category)) return false;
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

  // ---- Swipe-to-go-back (mobile) ----
  // Swipe right anywhere: live room leaves on the first swipe (seller ->
  // Seller Hub, buyer -> Home), other screens go back one level, and Home
  // exits on the second quick swipe (the first only shows a hint). The
  // physical/browser back button gets the same treatment via a history
  // guard entry (mobile/standalone only).
  const exitArmedAtRef = useRef(0);
  const exitingRef = useRef(false);
  const navRef = useRef({
    view, openRoomId, authOpen, hasProduct: !!productLot, sellMenuOpen,
    isSeller: user?.role === 'seller',
    roomIsMine: !!openRoom && !!user?.id && openRoom.backendSellerId === user.id,
    roomLive: openRoom?.streamStatus === 'live',
  });
  navRef.current = {
    view, openRoomId, authOpen, hasProduct: !!productLot, sellMenuOpen,
    isSeller: user?.role === 'seller',
    roomIsMine: !!openRoom && !!user?.id && openRoom.backendSellerId === user.id,
    roomLive: openRoom?.streamStatus === 'live',
  };
  const swipeBackNavigate = (): boolean => {
    const n = navRef.current;
    if (n.authOpen) return false;
    if (n.hasProduct) { setProductLot(null); return true; }
    if (n.sellMenuOpen) { setSellMenuOpen(false); return true; }
    if (n.openRoomId) {
      if (n.roomIsMine) {
        go('dashboard');
        if (n.roomLive) setToast('👀 You are still LIVE — reopen your show any time from Seller Hub.');
      } else {
        go('home');
      }
      return true;
    }
    switch (n.view) {
      case 'prelive':
      case 'rehearsal':
        go('scheduleshow');
        return true;
      case 'createlisting':
      case 'inventory':
      case 'scheduleshow':
      case 'showdetail':
      case 'showsummary':
        go(n.isSeller ? 'dashboard' : 'home');
        return true;
      case 'home':
        return false;
      default:
        go('home');
        return true;
    }
  };
  const attemptExitApp = () => {
    exitingRef.current = true;
    exitArmedAtRef.current = 0;
    try { window.close(); } catch { /* ignore */ }
    try { window.history.back(); } catch { /* ignore */ }
  };
  const handleHomeSwipeBack = () => {
    const now = Date.now();
    if (now - exitArmedAtRef.current < 3000) {
      attemptExitApp();
    } else {
      exitArmedAtRef.current = now;
      setToast('Swipe again to exit 👋');
    }
  };
  const askInnerSheetsToClose = (): boolean => {
    const ev = new CustomEvent('bidlive-swipe-back', { cancelable: true });
    window.dispatchEvent(ev);
    return ev.defaultPrevented;
  };
  useEffect(() => {
    let start: { x: number; y: number; t: number; id: number } | null = null;
    const onStart = (e: TouchEvent) => {
      if (e.touches.length !== 1) { start = null; return; }
      const t = e.changedTouches[0];
      if (t) start = { x: t.clientX, y: t.clientY, t: Date.now(), id: t.identifier };
    };
    const onEnd = (e: TouchEvent) => {
      if (!start) return;
      const s = start;
      start = null;
      const t = Array.from(e.changedTouches).find((x) => x.identifier === s.id);
      if (!t) return;
      const dx = t.clientX - s.x;
      const dy = Math.abs(t.clientY - s.y);
      if (Date.now() - s.t > 800 || dy > 70) return;
      // Swipe right anywhere counts: live room leaves on one swipe,
      // Home exits on two quick swipes, other screens go back one level.
      if (dx < 70) return;
      if (askInnerSheetsToClose()) return;
      const n = navRef.current;
      if (n.openRoomId || n.view !== 'home') swipeBackNavigate();
      else handleHomeSwipeBack();
    };
    window.addEventListener('touchstart', onStart, { passive: true });
    window.addEventListener('touchend', onEnd, { passive: true });
    return () => {
      window.removeEventListener('touchstart', onStart);
      window.removeEventListener('touchend', onEnd);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (!(isMobileBrowser || isStandalone)) return;
    if (!window.history.state?.bidliveGuard) window.history.pushState({ bidliveGuard: true }, '');
    const onPop = () => {
      if (exitingRef.current) return; // intentional exit in progress
      window.history.pushState({ bidliveGuard: true }, '');
      if (askInnerSheetsToClose()) return;
      const n = navRef.current;
      if (n.openRoomId || n.view !== 'home') swipeBackNavigate();
      else handleHomeSwipeBack();
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const actionableOrders = backendOrders.filter(
    (o) =>
      (o.buyerId === user?.id && o.status === 'Awaiting payment') ||
      (o.sellerId === user?.id && o.status === 'Paid'),
  ).length;

  // Seller-only areas (hub, listing flow, inventory, schedule): the backend
  // already rejects buyer calls with 403 — this gate makes the UI match.
  const sellerOnly = user?.role === 'seller';
  const sellerGate = (
    <main className="hub-page">
      <div className="activity-empty">
        <div className="activity-empty-icon" aria-hidden><span>w</span></div>
        <p className="activity-empty-title">Seller accounts only</p>
        <p className="activity-empty-sub">Only a seller account can create listings, schedule shows, and open the Seller Hub. Your buyer account can still bid and buy.</p>
      </div>
      <div className="success-actions">
        {user ? (
          <button className="btn primary big full" onClick={() => { logoutAccount(); setAuthOpen('signup'); }}>Log out &amp; sign up as a seller</button>
        ) : (
          <button className="btn primary big full" onClick={() => setAuthOpen('signup')}>Sign up as a seller</button>
        )}
        <button className="btn ghost big full" onClick={() => go('home')}>Browse live shows</button>
      </div>
    </main>
  );
  const nextUpcomingShow = sellerStore.shows
    .filter((s) => s.status === 'scheduled' && (!s.dateTime || new Date(s.dateTime).getTime() > Date.now()))
    .sort((a, b) => String(a.dateTime).localeCompare(String(b.dateTime)))[0];
  const mockAsOrders: Order[] = user
    ? sellerStore.mockOrders
        .filter((m) => m.buyerName === user.name || m.sellerName === user.name)
        .map((m) => ({
          id: `mock-${m.id}`,
          title: m.lotLabel || m.title,
          seller: m.sellerName || 'Seller',
          emoji: '🎁',
          amount: m.amount,
          buyerId: m.buyerName === user.name ? user.id : 0,
          sellerId: m.sellerName === user.name ? user.id : 0,
          status: 'Paid' as Order['status'],
        }))
    : [];

  return (
    <div className={'app' + (view === 'categories' && !openRoom ? ' cat-dark' : '') + (openRoom ? ' room-full' : '') + (openRoom && !(user?.id && openRoom.backendSellerId === user.id) ? ' buyer-locked' : '')}>
      <header className="topbar">
        <div className="searchbox" role="search">
          <span aria-hidden>🔎</span>
          <input
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setView('home');
              setOpenRoomId(null);
            }}
            placeholder="Search Whatnot"
            aria-label="Search shows, sellers and products"
          />
        </div>
        <div className="header-icons">
          <button
            className="icon-head-btn"
            aria-label="Messages"
            onClick={() => (user ? setInboxOpen(true) : setAuthOpen('login'))}
          >
            💬
            {inboxUnread > 0 && <span className="msgs-badge">{inboxUnread > 9 ? '9+' : inboxUnread}</span>}
          </button>
          <button
            className="icon-head-btn"
            aria-label="Notifications"
            onClick={() => (user ? setToast(actionableOrders > 0 ? `You have ${actionableOrders} order${actionableOrders === 1 ? '' : 's'} needing attention.` : 'No new notifications.') : setAuthOpen('login'))}
          >
            🔔
          </button>
          <button
            className="gift-btn"
            aria-label="Gifts"
            onClick={() => (user ? setToast('🎁 Daily gift drops happen inside live shows — tap a LIVE card to join!') : setAuthOpen('signup'))}
          >
            🎁
          </button>
        </div>
      </header>

      {showInstallBanner && (
        <div className="pwa-install-banner" role="region" aria-label="Install Whatnot app">
          <div className="pwa-install-text">
            <strong>📱 Install Whatnot as an app</strong>
            <span>
              {installPrompt
                ? 'Full-screen phone app — no browser bars.'
                : isIOS
                  ? 'Tap Share, then “Add to Home Screen”.'
                  : 'Tap ⋮ menu → “Add to Home screen” to install the app.'}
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
          onRemoteChat={(fromUser, text, at) =>
            setRooms((prev) =>
              prev.map((r) =>
                r.id === openRoom.id
                  ? { ...r, chat: [...r.chat.slice(-99), { user: fromUser, text, at }] }
                  : r,
              ),
            )
          }
          token={token}
          onWsEvent={(msg) => handleWsEvent(openRoom.id, msg)}
          notify={setToast}
          onShowEnded={(summary, chat) => {
            setShowSummary(summary);
            setSellerStore((prev) => ({
              ...prev,
              shows: prev.shows.map((s) => (s.streamId === summary.streamId ? { ...s, status: 'past' as const } : s)),
              sessions: prev.sessions.map((s) => (s.streamId === summary.streamId && !s.endedAt ? {
                ...s, endedAt: new Date().toISOString(), peakViewers: summary.peakViewers,
                salesTotal: summary.grossSales, ordersCount: summary.ordersCount, tipsTotal: summary.tips,
                itemsSold: summary.itemsSold, giveawaysWon: summary.giveawaysWon, topItemTitle: summary.topItemTitle, chat,
              } : s)),
            }));
            setOpenRoomId(null);
            setView('showsummary');
            window.scrollTo({ top: 0 });
          }}
          onLotAdded={(newLot) =>
            setRooms((prev) => prev.map((r) => (r.id === openRoom.id ? { ...r, lots: [...r.lots, newLot] } : r)))
          }
          onViewShop={() => { setShopSeller({ id: openRoom.backendSellerId ?? openRoom.handle, name: openRoom.seller }); setOpenRoomId(null); setView('profileshop'); }}
          giveawayListings={sellerStore.listings.filter((l) => l.format === 'giveaway' && ((l.productId !== undefined && openRoom.lots.some((x) => x.backendId === l.productId)) || l.showIds.some((sid) => sellerStore.shows.find((s) => s.id === sid)?.streamId === openRoom.backendId)))}
          onStartGiveaway={(listing) => {
            const candidates = [...new Set([...openRoom.lots.flatMap((x) => x.bids.map((b) => b.user)), ...openRoom.chat.map((c) => c.user)])].filter((u) => u !== openRoom.seller && u !== 'System' && u !== 'Product Assistant');
            if (!candidates.length) { setToast('No eligible viewers yet — wait for bids or chat first.'); return; }
            const winner = candidates[Math.floor(Math.random() * candidates.length)];
            setSellerStore((prev) => ({
              ...prev,
              listings: prev.listings.map((l) => (l.id === listing.id ? { ...l, status: 'sold' } : l)),
              mockOrders: [...prev.mockOrders, {
                id: 'mock-' + Date.now(), listingId: listing.id, title: listing.title, amount: 0,
                buyerName: winner, sellerName: user?.name || 'Seller', kind: 'giveaway',
                status: 'pending_payment', createdAt: new Date().toISOString(),
              }],
            }));
            setToast(`🎉 @${winner} won the giveaway “${listing.title}”!`);
          }}
          onEnterGiveaway={(listing) => {
            if (!user) { setAuthOpen('login'); return; }
            const me = user.name || user.email;
            setSellerStore((prev) => ({ ...prev, listings: prev.listings.map((l) => (l.id === listing.id && !(l.entrants || []).includes(me) ? { ...l, entrants: [...(l.entrants || []), me] } : l)) }));
            setToast(`Entered the giveaway for “${listing.title}” — good luck!`);
          }}
        />
      ) : view === 'categories' ? (
        <CategoriesPage
          liveRooms={rooms}
          onOpenRoom={(id) => setOpenRoomId(id)}
          onPick={(name, isSearch) => {
            if (isSearch) {
              setCategory('All');
              setQuery(name);
            } else {
              setCategory(name === 'and Whatnot' ? 'All' : name);
              setQuery('');
            }
            go('home');
          }}
        />
      ) : view === 'seller' ? (
        <SellerPage
          onStart={() => (user?.role === 'seller' ? go('dashboard') : user ? setToast('You are signed in as a buyer — log out and sign up as a seller to start selling.') : setAuthOpen('signup'))}
          onBrowse={() => go('home')}
        />
      ) : view === 'orders' ? (
        <ActivityPage
          token={token}
          userId={user?.id}
          role={user?.role}
          orders={[...backendOrders, ...mockAsOrders]}
          following={following}
          rooms={rooms}
          onOpenRoom={(id) => setOpenRoomId(id)}
          notify={setToast}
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
          onViewProfile={() => { setShopSeller({ id: user?.id ?? '', name: user?.name ?? 'Seller' }); setOpenRoomId(null); setView('profileshop'); window.scrollTo({ top: 0 }); }}
          go={go}
        />
            ) : !sellerOnly && (view === 'createlisting' || view === 'inventory' || view === 'scheduleshow' || view === 'dashboard' || view === 'prelive' || view === 'rehearsal') ? (
        sellerGate
      ) : view === 'createlisting' ? (
        <CreateListingPage
          key={listingIntent?.nonce ?? 'new-listing'}
          store={sellerStore}
          onChange={setSellerStore}
          sellerId={user?.id ?? 'seed'}
          initial={listingIntent?.id ? sellerStore.listings.find((l) => l.id === listingIntent.id) : undefined}
          onDone={(dest, listingId) => {
            if (dest === 'schedule') {
              if (listingId && listingIntent?.returnShowId) {
                setSellerStore((prev) => ({
                  ...prev,
                  shows: prev.shows.map((s) => (s.id === listingIntent.returnShowId ? { ...s, listingIds: [...new Set([...s.listingIds, listingId])] } : s)),
                  listings: prev.listings.map((l) => (l.id === listingId ? { ...l, showIds: [...new Set([...l.showIds, listingIntent.returnShowId!])] } : l)),
                }));
                setSchedulePreset({ showId: listingIntent.returnShowId });
              } else if (listingId) {
                setSchedulePreset({ listingId });
              }
              go('scheduleshow');
            } else if (dest === 'inventory') {
              go('inventory');
            } else {
              go('dashboard');
            }
          }}
          onPublishBackend={publishListingToBackend}
          notify={setToast}
        />
      ) : view === 'inventory' ? (
        <InventoryPage
          store={sellerStore}
          onChange={setSellerStore}
          onCreateListing={() => openCreateListing()}
          onEditListing={(id) => openCreateListing({ id })}
          onAddToShow={(listingId) => { setSchedulePreset({ listingId }); go('scheduleshow'); }}
          onBuyListing={buyListingLocal}
          notify={setToast}
        />
      ) : view === 'scheduleshow' ? (
        <ScheduleShowPage
          key={`${schedulePreset?.showId || schedulePreset?.listingId || 'shows'}-${schedulePreset?.step ?? 1}`}
          store={sellerStore}
          onChange={setSellerStore}
          sellerId={user?.id ?? 'seed'}
          sellerName={user?.name ?? 'Seller'}
          initialShowId={schedulePreset?.showId}
          presetListingId={schedulePreset?.listingId}
          initialStep={schedulePreset?.step}
          liveStreamIds={rooms.map((r) => r.backendId).filter((x): x is number => x !== undefined)}
          onCreateQuality={(showId) => openCreateListing({ returnShowId: showId })}
          onPreLive={(showId) => { setPreliveShowId(showId); setView('prelive'); window.scrollTo({ top: 0 }); }}
          onRehearse={(showId) => { setRehearsalShowId(showId); setView('rehearsal'); window.scrollTo({ top: 0 }); }}
          onViewShow={(showId) => { setDetailShowId(showId); setView('showdetail'); setOpenRoomId(null); window.scrollTo({ top: 0 }); }}
          onDoneHub={() => go('dashboard')}
          notify={setToast}
        />
      ) : view === 'showdetail' ? (() => {
        const detailShow = sellerStore.shows.find((s) => s.id === detailShowId);
        if (!detailShow) {
          return (
            <main className="hub-page">
              <button className="linkbtn back" onClick={() => setView('home')}>← Back</button>
              <div className="activity-empty">
                <div className="activity-empty-icon" aria-hidden><span>w</span></div>
                <p className="activity-empty-title">Show not found</p>
                <p className="activity-empty-sub">It may have been cancelled.</p>
              </div>
            </main>
          );
        }
        const detailIsOwner = !!user && user.role === 'seller' && (String(detailShow.sellerId) === String(user.id) || detailShow.sellerId === 'seed');
        const detailSellerName = detailIsOwner ? (user?.name ?? 'Seller') : (rooms.find((r) => r.backendId === detailShow.streamId)?.seller || 'Seller');
        return (
          <ShowDetailPage
            show={detailShow}
            store={sellerStore}
            sellerName={detailSellerName}
            isOwner={detailIsOwner}
            bookmarked={sellerStore.bookmarks.includes(detailShow.id)}
            onToggleBookmark={() => {
              const has = sellerStore.bookmarks.includes(detailShow.id);
              setSellerStore((prev) => ({ ...prev, bookmarks: has ? prev.bookmarks.filter((x) => x !== detailShow.id) : [...prev.bookmarks, detailShow.id] }));
              setToast(has ? 'Removed from your bookmarks.' : '🔖 Bookmarked — we will remind you before it starts!');
            }}
            onEdit={(step) => { setSchedulePreset({ showId: detailShow.id, step }); go('scheduleshow'); }}
            onCancel={() => {
              setSellerStore((prev) => ({
                ...prev,
                shows: prev.shows.filter((s) => s.id !== detailShow.id),
                listings: prev.listings.map((l) => ({ ...l, showIds: l.showIds.filter((x) => x !== detailShow.id) })),
              }));
              setToast('Show cancelled — products stay in your Inventory.');
              go('scheduleshow');
            }}
            onPreLive={(showId) => { setPreliveShowId(showId); setView('prelive'); window.scrollTo({ top: 0 }); }}
            onRehearse={(showId) => { setRehearsalShowId(showId); setView('rehearsal'); window.scrollTo({ top: 0 }); }}
            onBuyListing={buyListingLocal}
            onBack={() => setView('home')}
            notify={setToast}
          />
        );
      })()
      : view === 'prelive' ? (() => {
        const preShow = sellerStore.shows.find((s) => s.id === preliveShowId);
        if (!preShow) return <main className="hub-page"><p className="muted center">Show not found.</p><p className="center"><button className="btn primary" onClick={() => go('scheduleshow')}>Back to Shows</button></p></main>;
        return (
          <PreLivePage
            show={preShow}
            listings={preShow.listingIds.map((id) => sellerStore.listings.find((l) => l.id === id)).filter((l): l is Listing => !!l)}
            sellerName={user?.name ?? 'Seller'}
            onStart={() => goLiveShow(preShow)}
            onBack={() => go('scheduleshow')}
            notify={setToast}
          />
        );
      })() : view === 'rehearsal' ? (() => {
        const rehShow = sellerStore.shows.find((s) => s.id === rehearsalShowId);
        if (!rehShow) return <main className="hub-page"><p className="muted center">Show not found.</p><p className="center"><button className="btn primary" onClick={() => go('scheduleshow')}>Back to Shows</button></p></main>;
        return (
          <RehearsalPage
            show={rehShow}
            listings={rehShow.listingIds.map((id) => sellerStore.listings.find((l) => l.id === id)).filter((l): l is Listing => !!l)}
            sellerName={user?.name ?? 'Seller'}
            onExit={() => { setSchedulePreset({ showId: rehShow.id }); go('scheduleshow'); }}
            notify={setToast}
          />
        );
      })() : view === 'showsummary' ? (
        showSummary ? (
          <ShowSummaryPage
            summary={showSummary}
            onOrders={() => go('orders')}
            onInventory={() => go('inventory')}
            onScheduleAnother={() => { setSchedulePreset({}); go('scheduleshow'); }}
            onHub={() => go('dashboard')}
          />
        ) : (
          <main className="hub-page"><p className="muted center">No show summary available.</p></main>
        )
      ) : view === 'adPanel' ? (
        user?.is_admin ? (
          <AdminPage token={token} userEmail={user?.email ?? ''} onSignOut={() => { logoutAccount(); go('home'); }} notify={setToast} />
        ) : (
          <main className="hub-page"><p className="muted center">Admin access only — this page is restricted to the admin account.</p><p className="center"><button className="btn primary" onClick={() => go('home')}>Back to Home</button></p></main>
        )
      ) : view === 'profileshop' ? (
        <ProfileShopPage
          sellerId={shopSeller?.id ?? ''}
          sellerName={shopSeller?.name ?? 'Seller'}
          store={sellerStore}
          rooms={rooms}
          onBack={() => setView('home')}
          onOpenRoom={(id) => setOpenRoomId(id)}
          onBuyListing={buyListingLocal}
          onViewShow={(showId) => { setDetailShowId(showId); setView('showdetail'); window.scrollTo({ top: 0 }); }}
          liveStreamIds={rooms.map((r) => r.backendId).filter((x): x is number => x !== undefined)}
          notify={setToast}
        />
      ) : view === 'dashboard' ? (
        <SellerHubPage
          store={sellerStore}
          userName={user?.name ?? ''}
          salesOrders={backendOrders.filter((o) => o.sellerId === user?.id)}
          onCreateListing={() => openCreateListing()}
          onScheduleShow={() => { setSchedulePreset({}); go('scheduleshow'); }}
          onInventory={() => go('inventory')}
          onShows={() => go('scheduleshow')}
          onOrders={() => go('orders')}
          onSettings={() => go('settings')}
          notify={setToast}
        />

      ) : (
        <Home
          rooms={filteredRooms}
          totalRooms={rooms.length}
          loading={!roomsLoaded}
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
          bookmarkedShows={sellerStore.shows.filter((s) => sellerStore.bookmarks.includes(s.id) && s.status !== 'past').map((s) => ({ id: s.id, title: s.title, whenLabel: formatShowDateTime(s.dateTime, s.timezone), category: s.category }))}
          onOpenShow={(id) => { setDetailShowId(id); setView('showdetail'); setOpenRoomId(null); window.scrollTo({ top: 0 }); }}
        />
      )}

      <Footer go={go} setToast={setToast} />

      <nav className="mobile-nav" aria-label="Primary">
        <button
          className={view === 'home' && !openRoom ? 'active' : ''}
          onClick={() => {
            // Home = back to the full feed: clear any category/search filter
            // left over from the Categories page or the search bar.
            setQuery('');
            setCategory('All');
            go('home');
          }}
        >
          <span className="mobile-nav-icon" aria-hidden>🏠</span>Home
        </button>
        <button className={view === 'categories' ? 'active' : ''} onClick={() => go('categories')}>
          <span className="mobile-nav-icon" aria-hidden>🔍</span>Categories
        </button>
        <button className={view === 'seller' || view === 'dashboard' || view === 'createlisting' || view === 'inventory' || view === 'scheduleshow' ? 'active' : ''} onClick={() => (user ? (user.role === 'seller' ? setSellMenuOpen(true) : setToast('Only seller accounts can create listings — log out and sign up as a seller to sell.')) : setAuthOpen('signup'))}>
          <span className="mobile-nav-icon nav-sell" aria-hidden>+</span>Sell
        </button>
        <button className={view === 'orders' ? 'active' : ''} onClick={() => (user ? go('orders') : setAuthOpen('login'))}>
          <span className="mobile-nav-icon" aria-hidden>♥</span>Activity
        </button>
        <button className={view === 'settings' ? 'active' : ''} onClick={() => (user ? go('settings') : setAuthOpen('login'))}>
          <span className="mobile-nav-icon nav-avatar" aria-hidden>{user ? user.name.slice(0, 1).toUpperCase() : '👤'}</span>Account
        </button>
      </nav>

      {sellMenuOpen && (
        <div className="overlay sheet-overlay" role="dialog" aria-modal="true" aria-label="Sell menu" onClick={() => setSellMenuOpen(false)}>
          <div className="store-sheet sell-menu-sheet" onClick={(e) => e.stopPropagation()}>
            <div className="store-head">
              <strong>Sell</strong>
              <button className="iconbtn" onClick={() => setSellMenuOpen(false)} aria-label="Close sell menu">✕</button>
            </div>
            <div className="sell-menu-list">
              {nextUpcomingShow && (
                <button className="hub-row" onClick={() => { setSellMenuOpen(false); setPreliveShowId(nextUpcomingShow.id); setView('prelive'); window.scrollTo({ top: 0 }); }}>
                  <span className="hub-row-icon" aria-hidden>🔴</span>
                  <span className="hub-row-text"><strong>Go Live — {nextUpcomingShow.title}</strong><small>{formatShowDateTime(nextUpcomingShow.dateTime, nextUpcomingShow.timezone)}</small></span>
                  <span className="hub-row-arrow">›</span>
                </button>
              )}
              <button className="hub-row" onClick={() => { setSellMenuOpen(false); openCreateListing(); }}>
                <span className="hub-row-icon" aria-hidden>＋</span>
                <span className="hub-row-text"><strong>List an Item</strong><small>Auction, Buy It Now, or Giveaway</small></span>
                <span className="hub-row-arrow">›</span>
              </button>
              <button className="hub-row" onClick={() => { setSellMenuOpen(false); setSchedulePreset({}); go('scheduleshow'); }}>
                <span className="hub-row-icon" aria-hidden>📅</span>
                <span className="hub-row-text"><strong>Schedule a Show</strong><small>Plan your next live show</small></span>
                <span className="hub-row-arrow">›</span>
              </button>
              <button className="hub-row" onClick={() => { setSellMenuOpen(false); go('dashboard'); }}>
                <span className="hub-row-icon" aria-hidden>🏪</span>
                <span className="hub-row-text"><strong>Seller Hub / My Inventory</strong><small>Listings, orders, finances, analytics</small></span>
                <span className="hub-row-arrow">›</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {inboxOpen && user && (
        <InboxScreen
          token={token}
          meId={user.id}
          notify={setToast}
          onClose={() => { setInboxOpen(false); reloadInboxUnread(); }}
        />
      )}

      {authOpen && (
        <AuthModal
          mode={authOpen}
          setMode={setAuthOpen}
          onClose={() => setAuthOpen(null)}
          onSuccess={(u, tok) => {
            firebaseRestoreSuppressedRef.current = false;
            setUser(u);
            setToken(tok);
            if (new URLSearchParams(window.location.search).has('auth')) {
              const clean = new URL(window.location.href);
              clean.searchParams.delete('auth');
              window.history.replaceState({}, '', clean.toString());
            }
            setAuthOpen(null);
            if (u.is_admin) setView('adPanel');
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

/* Home pill row: For You + Trending, then EVERY category (sideways scroll),
   each pill filtering the feed exactly like the Categories page grid.
   Small text-only pills like the real Whatnot feed (no emoji tiles). */
const HOME_TILES: { label: string; value: string; emoji: string }[] = [
  { label: 'For You', value: 'All', emoji: '👤' },
  { label: 'Trending', value: 'Trending', emoji: '🔥' },
  ...ALL_CATEGORY_NAMES.map((name) => ({ label: name, value: name, emoji: emojiForCategory(name) })),
];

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
  bookmarkedShows?: { id: string; title: string; whenLabel: string; category: string }[];
  onOpenShow?: (id: string) => void;
  loading?: boolean;
}) {
  const { rooms, category, setCategory, following } = props;
  return (
    <main>
      <section>
        <div className="cat-tiles" role="tablist" aria-label="Categories">
          {HOME_TILES.map((t) => (
            <button
              key={t.value}
              role="tab"
              aria-selected={category === t.value}
              className={'cat-tile' + (category === t.value ? ' active' : '')}
              onClick={() => setCategory(t.value)}
            >
              <span className="tile-label">{t.label}</span>
            </button>
          ))}
        </div>

        {(props.bookmarkedShows ?? []).length > 0 && (
          <section className="live-now-strip" aria-label="Your bookmarked shows">
            <h3>🔖 Your upcoming shows</h3>
            <div className="live-now-row">
              {(props.bookmarkedShows ?? []).map((s) => (
                <button key={s.id} type="button" className="live-now-chip" onClick={() => props.onOpenShow?.(s.id)}>
                  <span className="live-pill upcoming">Remind Me ✓</span>
                  <strong>{s.title}</strong>
                  <small>{s.whenLabel} · {s.category}</small>
                </button>
              ))}
            </div>
          </section>
        )}

        {rooms.length === 0 ? (
          <p className="empty" aria-live="polite">{props.loading ? 'Loading live shows…' : props.totalRooms === 0 ? 'No live shows right now. Sellers can go live from My Studio — buyers save a card in Activity before bidding.' : 'No live shows match your search. Try another category or clear the search.'}</p>
        ) : (
          <div className="grid">
            {rooms.map((room) => {
              const lot = room.lots[room.lotIndex];
              const ended = lot?.sold && room.lotIndex === room.lots.length - 1;
              return (
                <article key={room.id} className="card">
                  <button className="seller-top" onClick={() => props.onOpen(room.id)} aria-label={`Watch ${room.seller}`}>
                    <span className="avatar sm" aria-hidden>{room.seller.slice(0, 1)}</span>
                    <span className="seller-top-meta">
                      <strong>{room.seller}</strong>
                    </span>
                  </button>
                  <button
                    className="card-cover"
                    style={{ background: `linear-gradient(135deg, hsl(${room.hue} 80% 45%), hsl(${(room.hue + 60) % 360} 85% 30%))` }}
                    onClick={() => props.onOpen(room.id)}
                    aria-label={`Watch ${room.seller}`}
                  >
                    <span className={'live-pill' + (ended ? ' ended' : '')}>{ended ? 'ENDED' : `Live • ${room.viewers.toLocaleString()}`}</span>
                    {lot ? <LotMedia lot={lot} variant="cover" /> : <span className="cover-emoji">{room.emoji}</span>}
                  </button>
                  <button className="card-title" onClick={() => props.onOpen(room.id)}>{room.title}</button>
                  <p className="card-sub">
                    <span className="card-cat">{room.category}</span>
                    <span className="card-subdetail"> · {lot?.title ?? ''}</span>
                  </p>
                </article>
              );
            })}
          </div>
        )}
      </section>

    </main>
  );
}

/* ------------------------------ Categories page ------------------------------ */
/* Dark categories screen (Trending Today + photo tiles), matching the
   Whatnot app's Categories tab. Photos are public-domain/CC images found
   via Openverse for each category subject; viewer counts are display data. */

const CATEGORY_PHOTOS: Record<string, string> = {
  'Watches': 'https://live.staticflickr.com/8718/16981557572_3a6c295127_b.jpg',
  'Sneakers & Shoes': 'https://live.staticflickr.com/3745/13553039153_e60b1dcaef_b.jpg',
  'Trading Card Games': 'https://images.pokemontcg.io/basep/1_hires.png',
  'Jewellery': 'https://live.staticflickr.com/2483/3914799933_7f5b46814f.jpg',
  'Sports Cards': 'https://upload.wikimedia.org/wikipedia/commons/thumb/7/74/Dave_Brain_baseball_card.jpg/500px-Dave_Brain_baseball_card.jpg',
  'Electronics': 'https://live.staticflickr.com/8505/8503452992_5bd2c82b11_b.jpg',
  "Men's Fashion": 'https://live.staticflickr.com/2013/2506693648_924365f263.jpg',
  'Home & Garden': 'https://live.staticflickr.com/7644/16229156313_86257f9c46_b.jpg',
  "Women's Fashion": 'https://live.staticflickr.com/7051/7018498429_b0cb0e3b4b_m.jpg',
  'Entertainment Cards': 'https://upload.wikimedia.org/wikipedia/commons/8/8a/Samlekort%2C_Per_Spelmann_Bj%C3%B8rneseths_Kaffe_kaffehus_Bergen._Collectible_trade_card_coffee_house_Norway_c_1910-15._Traditional_Norwegian_folk_song_Einar_%C3%98klands_trykksaker%2C_Bergen_Public_Library._No_known_copyright.jpg',
  'Books & Movies': 'https://live.staticflickr.com/3125/4563914649_c37c028cba_b.jpg',
  'Toys & Hobbies': 'https://live.staticflickr.com/7194/6935132983_406d9e0e8f_b.jpg',
  'Coins & Money': 'https://live.staticflickr.com/3645/3487810383_21d6643550_b.jpg',
  'Estate Sales & Storage Units': 'https://live.staticflickr.com/7572/15514909918_38037e68d2_b.jpg',
  'Sports Memorabilia': 'https://live.staticflickr.com/5281/5276892200_82da74e75d_b.jpg',
  'Bags & Accessories': 'https://live.staticflickr.com/149/368799924_a37b50bc6b_b.jpg',
  'Beauty': 'https://live.staticflickr.com/8111/8513781345_a61fd7742b_b.jpg',
  'Music': 'https://upload.wikimedia.org/wikipedia/commons/c/c2/A_vintage_wooden_radio_sits_on_a_rustic_shelf.jpg',
  'Video Games': 'https://live.staticflickr.com/3167/2295802559_49c7338099_b.jpg',
  'Antiques & Vintage Decor': 'https://live.staticflickr.com/2869/11460749983_33791b5559_b.jpg',
  'Rocks & Crystals': 'https://live.staticflickr.com/7529/28019794165_6dcfdfc4a1_b.jpg',
  'Baby & Children': 'https://live.staticflickr.com/2817/9560424310_c9bd78dc12_b.jpg',
  'Arts & Handmade': 'https://live.staticflickr.com/8381/8496545806_cffbe36441_b.jpg',
  'Comics': 'https://live.staticflickr.com/2762/4385882612_efbc245854_b.jpg',
  'Outdoors': 'https://live.staticflickr.com/4411/37000797096_3921f09f37_b.jpg',
  'Wholesale & Deals': 'https://live.staticflickr.com/180/454494396_9afb8c3607_b.jpg',
  'Anime & Manga': 'https://live.staticflickr.com/6169/6151046815_ff449ea177_b.jpg',
  'Food & Drink': 'https://live.staticflickr.com/8201/8272773954_a375240e44_b.jpg',
  'Sporting Goods': 'https://live.staticflickr.com/5594/14178602445_d77ae85f7a_b.jpg',
  'Pets': 'https://live.staticflickr.com/31/48331634_71df91501e_b.jpg',
  'Shop from Japan': 'https://live.staticflickr.com/2549/4112241573_374ec465bd_b.jpg',
  'Vintage': 'https://live.staticflickr.com/2510/3684604124_cd1316d334_b.jpg',
  'Holiday Shopping': 'https://live.staticflickr.com/8065/8241704405_88b5e88e9b_b.jpg',
  'Needoh': 'https://live.staticflickr.com/4112/5051280009_03f1f6a861_b.jpg',
  'Perfume': 'https://live.staticflickr.com/3537/3301171124_850fd70a5a_b.jpg',
  'Nike': 'https://live.staticflickr.com/3034/2620250416_b3a8bdb6c5_b.jpg',
  'PS5': 'https://live.staticflickr.com/77/181447361_0945439dbc.jpg',
  'Christmas': 'https://live.staticflickr.com/3240/3128999525_4421ba2df4_b.jpg',
  'Sweets': 'https://live.staticflickr.com/3840/14252471380_417b30b107_b.jpg',
};

type CategoryTile = { name: string; viewers: string; viewersNum: number; chip?: string };
const CATEGORY_TILES: CategoryTile[] = [
  { name: 'Watches', viewers: '588 Viewers', viewersNum: 588 },
  { name: 'Sneakers & Shoes', viewers: '958 Viewers', viewersNum: 958, chip: 'Shoes' },
  { name: 'Trading Card Games', viewers: '13.9K Viewers', viewersNum: 13900, chip: 'Trading Cards' },
  { name: 'Jewellery', viewers: '3.2K Viewers', viewersNum: 3200 },
  { name: 'Sports Cards', viewers: '5.6K Viewers', viewersNum: 5600, chip: 'Trading Cards' },
  { name: 'Electronics', viewers: '5.8K Viewers', viewersNum: 5800 },
  { name: "Men's Fashion", viewers: '2.8K Viewers', viewersNum: 2800, chip: 'Fashion' },
  { name: 'Home & Garden', viewers: '1.6K Viewers', viewersNum: 1600 },
  { name: "Women's Fashion", viewers: '13.7K Viewers', viewersNum: 13700, chip: 'Fashion' },
  { name: 'Entertainment Cards', viewers: '411 Viewers', viewersNum: 411, chip: 'Trading Cards' },
  { name: 'Books & Movies', viewers: '81 Viewers', viewersNum: 81 },
  { name: 'Toys & Hobbies', viewers: '4K Viewers', viewersNum: 4000, chip: 'Designer Toys' },
  { name: 'Coins & Money', viewers: '4.9K Viewers', viewersNum: 4900, chip: 'Coins & Money' },
  { name: 'Estate Sales & Storage Units', viewers: '395 Viewers', viewersNum: 395 },
  { name: 'Sports Memorabilia', viewers: '5 Events', viewersNum: 500 },
  { name: 'Bags & Accessories', viewers: '2.9K Viewers', viewersNum: 2900 },
  { name: 'Beauty', viewers: '3.6K Viewers', viewersNum: 3600, chip: 'Beauty' },
  { name: 'Music', viewers: '105 Viewers', viewersNum: 105 },
  { name: 'Video Games', viewers: '161 Viewers', viewersNum: 161 },
  { name: 'Antiques & Vintage Decor', viewers: '344 Viewers', viewersNum: 344 },
  { name: 'Rocks & Crystals', viewers: '441 Viewers', viewersNum: 441 },
  { name: 'Baby & Children', viewers: '487 Viewers', viewersNum: 487 },
  { name: 'Arts & Handmade', viewers: '323 Viewers', viewersNum: 323 },
  { name: 'Comics', viewers: '458 Viewers', viewersNum: 458, chip: 'Comics' },
  { name: 'Outdoors', viewers: '351 Viewers', viewersNum: 351 },
  { name: 'Wholesale & Deals', viewers: '3.2K Viewers', viewersNum: 3200 },
  { name: 'Anime & Manga', viewers: '200 Viewers', viewersNum: 200, chip: 'Comics' },
  { name: 'Food & Drink', viewers: '432 Viewers', viewersNum: 432 },
  { name: 'and Whatnot', viewers: '258 Viewers', viewersNum: 258 },
  { name: 'Sporting Goods', viewers: '121 Viewers', viewersNum: 121 },
  { name: 'Pets', viewers: '38 Viewers', viewersNum: 38 },
  { name: 'Shop from Japan', viewers: '119 Viewers', viewersNum: 119 },
  { name: 'Vintage', viewers: '676 Viewers', viewersNum: 676 },
  { name: 'Holiday Shopping', viewers: '4K Viewers', viewersNum: 4000 },
];

const TRENDING_TILES = [
  { name: 'Needoh', viewers: '547 Viewers' },
  { name: 'Perfume', viewers: '1.2K Viewers' },
  { name: 'Nike', viewers: '877 Viewers' },
  { name: 'PS5', viewers: '22 Viewers' },
  { name: 'Christmas', viewers: '4.2K Viewers' },
  { name: 'Sweets', viewers: '354 Viewers' },
];

function CategoriesPage(props: { onPick: (name: string, isSearch?: boolean) => void; liveRooms?: Room[]; onOpenRoom?: (id: string) => void }) {
  const [sort, setSort] = useState<'recommended' | 'popular' | 'az'>('recommended');
  const tiles = [...CATEGORY_TILES].sort((a, b) =>
    sort === 'popular' ? b.viewersNum - a.viewersNum : sort === 'az' ? a.name.localeCompare(b.name) : 0,
  );
  const photo = (name: string) => (
    <>
      <span className="cat-emoji-fallback" aria-hidden>{emojiForCategory(name)}</span>
      {CATEGORY_PHOTOS[name] && (
        <img
          src={CATEGORY_PHOTOS[name]}
          alt={name}
          loading="lazy"
          onError={(e) => { e.currentTarget.style.display = 'none'; }}
        />
      )}
    </>
  );
  return (
    <main className="categories-page">
      <div className="cat-head-row">
        <h2>Trending Today</h2>
        <button className="cat-showall" onClick={() => setSort('popular')}>Show All ›</button>
      </div>
      <div className="trend-row">
        {TRENDING_TILES.map((t) => (
          <button key={t.name} className="trend-card" onClick={() => props.onPick(t.name, true)}>
            <span className="trend-img">{photo(t.name)}</span>
            <span className="trend-meta">
              <strong>{t.name}</strong>
              <span className="cat-viewers-row"><span className="cat-dot" />{t.viewers}</span>
            </span>
          </button>
        ))}
      </div>

      <h2 className="cat-page-title">Categories</h2>
      <div className="cat-sort-tabs" role="tablist" aria-label="Sort categories">
        {([['recommended', 'Recommended'], ['popular', 'Popular'], ['az', 'A-Z']] as const).map(([key, label]) => (
          <button
            key={key}
            role="tab"
            aria-selected={sort === key}
            className={'cat-sort-tab' + (sort === key ? ' active' : '')}
            onClick={() => setSort(key)}
          >
            {label}
          </button>
        ))}
      </div>

      <div className="cat-grid">
        {tiles.map((t) => (
          <button key={t.name} className="cat-card" onClick={() => props.onPick(t.name)}>
            <span className="cat-name">{t.name}</span>
            <span className="cat-imgwrap">
              {t.name === 'and Whatnot' ? (
                <span className="cat-wlogo" aria-hidden>w</span>
              ) : (
                photo(t.name)
              )}
            </span>
            <span className="cat-viewers-row"><span className="cat-dot" />{t.viewers}</span>
          </button>
        ))}
      </div>
    </main>
  );
}

/* ------------------------------ DM screen ------------------------------ */
/** Full-screen 1:1 conversation (dark, like the real app): centered
 *  profile header, message thread (polled), photo + text sending.
 *  Used from the live-room seller sheet and the Account inbox. */
function DmScreen(props: {
  token: string | null;
  meId?: number;
  otherUserId: number;
  username: string;
  displayName: string;
  onClose: () => void;
  onViewProfile?: () => void;
  onRead?: () => void;
}) {
  const [messages, setMessages] = useState<DmMsg[]>([]);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  useEffect(() => {
    if (!props.token) return;
    let cancelled = false;
    const loadThread = () => {
      apiJson<DmMsg[]>(`/messages/thread/${props.otherUserId}`, { token: props.token })
        .then((msgs) => {
          if (cancelled || !Array.isArray(msgs)) return;
          setMessages(msgs);
          // Viewing the thread marks incoming messages read (Inbox unread).
          if (props.meId !== undefined && msgs.some((m) => m.sender_id !== props.meId && !m.read_at)) {
            apiJson(`/messages/read/${props.otherUserId}`, { method: 'POST', token: props.token })
              .then(() => { if (!cancelled) props.onRead?.(); })
              .catch(() => { /* next poll retries */ });
          }
        })
        .catch(() => { /* transient — next poll retries */ });
    };
    loadThread();
    const iv = setInterval(loadThread, 3000);
    return () => { cancelled = true; clearInterval(iv); };
  }, [props.otherUserId, props.token]);

  const sendBody = async (body: string) => {
    if (!props.token) {
      setErr('Log in to send messages.');
      return;
    }
    setBusy(true);
    setErr('');
    try {
      const msg = await apiJson<DmMsg>('/messages', {
        method: 'POST',
        body: { recipient_id: props.otherUserId, body },
        token: props.token,
      });
      setMessages((prev) => [...prev, msg]);
    } catch (err2) {
      setErr(err2 instanceof ApiError ? err2.message : 'Could not send — try again.');
    } finally {
      setBusy(false);
    }
  };

  const sendText = async (e: React.FormEvent) => {
    e.preventDefault();
    const t = text.trim();
    if (!t || busy) return;
    setText('');
    await sendBody(t);
  };

  const sendPhoto = async (file: File | undefined) => {
    if (!file || !props.token) return;
    setBusy(true);
    setErr('');
    try {
      const form = new FormData();
      form.append('file', file);
      const res = await fetch(`${API_URL}/media/image`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${props.token}` },
        body: form,
      });
      const data = (await res.json().catch(() => null)) as { url?: string; detail?: string } | null;
      if (!res.ok || !data?.url) {
        throw new ApiError(res.status, typeof data?.detail === 'string' ? data.detail : `Photo upload failed (${res.status})`);
      }
      await sendBody(data.url);
    } catch (err2) {
      setErr(err2 instanceof ApiError ? err2.message : 'Could not send photo — try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="dm-screen" role="dialog" aria-modal="true" aria-label={`Messages with ${props.displayName}`}>
      <button type="button" className="dm-back" onClick={props.onClose} aria-label="Back">‹</button>
      <div className="dm-head">
        <span className="dm-avatar" aria-hidden>{props.displayName.slice(0, 1)}</span>
        <strong className="dm-username">{props.username}</strong>
        <span className="dm-displayname">{props.displayName}</span>
        {props.onViewProfile && (
          <button type="button" className="dm-view-profile" onClick={props.onViewProfile}>View Profile</button>
        )}
      </div>
      <div className="dm-list">
        {messages.map((m) => (
          <div key={m.id} className={'dm-bubble-row' + (m.sender_id === props.meId ? ' me' : '')}>
            <div className="dm-bubble">
              {m.body.startsWith('/media/') ? <img src={mediaSrc(m.body)} alt="" /> : m.body}
            </div>
          </div>
        ))}
        {messages.length === 0 && <p className="dm-empty">No messages yet — say hi to {props.displayName}!</p>}
      </div>
      {err && <p className="dm-err" role="alert">{err}</p>}
      <form className="dm-inputbar" onSubmit={sendText}>
        <label className="dm-camera" aria-label="Send a photo">
          📷
          <input type="file" accept="image/*" hidden onChange={(e) => { void sendPhoto(e.target.files?.[0]); e.target.value = ''; }} />
        </label>
        <input className="dm-text" value={text} onChange={(e) => setText(e.target.value)} placeholder="Send Message..." aria-label="Message" />
        <button type="submit" className="dm-send" disabled={busy || !text.trim()}>Send</button>
      </form>
    </div>
  );
}

/* ------------------------------ Inbox (top-bar chat icon) ------------------------------ */
function fmtInboxTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  if (d.toDateString() === now.toDateString()) {
    return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  }
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (d.toDateString() === yesterday.toDateString()) return 'Yesterday';
  return d.toLocaleDateString([], { month: 'numeric', day: 'numeric', year: 'numeric' });
}

/** Compose: search any user by username/name (or pick a recent conversation)
 *  and open a DM with them. */
function ComposeScreen(props: {
  token: string | null;
  recent: Conversation[];
  onClose: () => void;
  onPick: (peer: DmPeer) => void;
}) {
  const [q, setQ] = useState('');
  const [results, setResults] = useState<DmPeer[]>([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const term = q.trim();
    if (!term || !props.token) {
      setResults([]);
      setBusy(false);
      return;
    }
    setBusy(true);
    const t = setTimeout(() => {
      apiJson<Array<{ id: number; username: string; full_name: string }>>(
        `/messages/search-users?q=${encodeURIComponent(term)}`,
        { token: props.token },
      )
        .then((list) => setResults(Array.isArray(list) ? list.map((u) => ({ user_id: u.id, username: u.username, full_name: u.full_name })) : []))
        .catch(() => setResults([]))
        .finally(() => setBusy(false));
    }, 250);
    return () => clearTimeout(t);
  }, [q, props.token]);

  const searching = q.trim() !== '';
  return (
    <div className="compose-screen" role="dialog" aria-modal="true" aria-label="New message">
      <button type="button" className="dm-back" onClick={props.onClose} aria-label="Back">‹</button>
      <div className="compose-title">New message</div>
      <input
        className="compose-search"
        autoFocus
        value={q}
        onChange={(e) => setQ(e.target.value)}
        placeholder="Search by username or name"
        aria-label="Search people"
      />
      <div className="compose-list">
        {!searching && props.recent.length > 0 && <p className="compose-hint">Recent conversations</p>}
        {!searching && props.recent.length === 0 && (
          <p className="compose-hint">Search by username or name to message someone new.</p>
        )}
        {!searching && props.recent.map((c) => (
          <button
            key={c.user_id}
            type="button"
            className="inbox-row"
            onClick={() => props.onPick({ user_id: c.user_id, username: c.username, full_name: c.full_name })}
          >
            <span className="inbox-avatar" aria-hidden>{(c.full_name || c.username || '?').slice(0, 1)}</span>
            <span className="inbox-meta">
              <strong>{c.username}</strong>
              <small>{c.last_body.startsWith('/media/') ? '📷 Photo' : c.last_body}</small>
            </span>
          </button>
        ))}
        {searching && busy && results.length === 0 && <p className="compose-hint">Searching…</p>}
        {searching && !busy && results.length === 0 && <p className="compose-hint">No people found for “{q.trim()}”.</p>}
        {searching && results.map((p) => (
          <button key={p.user_id} type="button" className="inbox-row" onClick={() => props.onPick(p)}>
            <span className="inbox-avatar" aria-hidden>{(p.full_name || p.username || '?').slice(0, 1)}</span>
            <span className="inbox-meta">
              <strong>{p.username}</strong>
              <small>{p.full_name}</small>
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}

/** Full-screen Inbox (dark, like the real app): every DM conversation with
 *  Newest/Oldest sort, Purchases (seller) and Unread filters, an options
 *  menu, and a Compose button to start a new conversation. */
function InboxScreen(props: {
  token: string | null;
  meId?: number;
  onClose: () => void;
  notify: (msg: string) => void;
}) {
  const [convos, setConvos] = useState<Conversation[]>([]);
  const [loading, setLoading] = useState(true);
  const [sort, setSort] = useState<'newest' | 'oldest'>('newest');
  const [sortOpen, setSortOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [purchasesOnly, setPurchasesOnly] = useState(false);
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [composeOpen, setComposeOpen] = useState(false);
  const [peer, setPeer] = useState<DmPeer | null>(null);

  const loadConvos = useCallback(() => {
    if (!props.token) return;
    apiJson<Conversation[]>('/messages/conversations', { token: props.token })
      .then((list) => { if (Array.isArray(list)) setConvos(list); })
      .catch(() => { /* inbox refresh is best-effort */ })
      .finally(() => setLoading(false));
  }, [props.token]);

  useEffect(() => {
    loadConvos();
    const iv = setInterval(loadConvos, 5000);
    return () => clearInterval(iv);
  }, [loadConvos]);

  const markAllRead = async () => {
    setMenuOpen(false);
    const targets = convos.filter((c) => (c.unread_count || 0) > 0);
    if (!targets.length) {
      props.notify('No unread messages.');
      return;
    }
    try {
      await Promise.all(targets.map((c) => apiJson(`/messages/read/${c.user_id}`, { method: 'POST', token: props.token })));
      loadConvos();
      props.notify('All messages marked as read.');
    } catch {
      props.notify('Could not mark all read — try again.');
    }
  };

  const filtered = convos
    .filter((c) => (!purchasesOnly || c.role === 'seller') && (!unreadOnly || (c.unread_count || 0) > 0))
    .slice()
    .sort((a, b) => (sort === 'newest'
      ? +new Date(b.last_at) - +new Date(a.last_at)
      : +new Date(a.last_at) - +new Date(b.last_at)));

  const emptyTitle = convos.length === 0 ? 'No messages' : purchasesOnly ? 'No purchases yet' : unreadOnly ? 'No unread messages' : 'No messages';
  const emptySub = convos.length === 0
    ? "When you have messages, they'll appear here."
    : purchasesOnly
      ? 'Conversations with sellers about your purchases will appear here.'
      : "You're all caught up.";

  const openPeer = (p: DmPeer) => {
    setPeer(p);
    setComposeOpen(false);
    setMenuOpen(false);
    setSortOpen(false);
  };
  const closePeer = () => {
    setPeer(null);
    loadConvos();
  };

  return (
    <div className="inbox-screen" role="dialog" aria-modal="true" aria-label="Inbox">
      <div className="inbox-head">
        <button type="button" className="inbox-back" onClick={props.onClose} aria-label="Back">‹</button>
        <strong className="inbox-title">Inbox</strong>
        <button
          type="button"
          className="inbox-menu-btn"
          onClick={() => { setMenuOpen((o) => !o); setSortOpen(false); }}
          aria-label="Inbox options"
          aria-expanded={menuOpen}
        >
          ☰
        </button>
        {menuOpen && (
          <div className="inbox-menu">
            <button type="button" onClick={() => { setMenuOpen(false); loadConvos(); }}>Refresh inbox</button>
            <button type="button" onClick={() => { void markAllRead(); }}>Mark all read</button>
            <button type="button" onClick={() => { setMenuOpen(false); setComposeOpen(true); }}>New message</button>
          </div>
        )}
      </div>
      <p className="inbox-banner">Messages from BidLive, employees of BidLive, or outside partners like postal carriers will never be sent here.</p>
      <div className="inbox-chips">
        <div className="inbox-sort-wrap">
          <button
            type="button"
            className="inbox-chip"
            onClick={() => { setSortOpen((o) => !o); setMenuOpen(false); }}
            aria-expanded={sortOpen}
            aria-label="Sort conversations"
          >
            {sort === 'newest' ? 'Newest' : 'Oldest'} <span aria-hidden>⌄</span>
          </button>
          {sortOpen && (
            <div className="inbox-sort-menu">
              <button type="button" onClick={() => { setSort('newest'); setSortOpen(false); }}>{sort === 'newest' ? '✓ Newest first' : 'Newest first'}</button>
              <button type="button" onClick={() => { setSort('oldest'); setSortOpen(false); }}>{sort === 'oldest' ? '✓ Oldest first' : 'Oldest first'}</button>
            </div>
          )}
        </div>
        <button
          type="button"
          className={'inbox-chip' + (purchasesOnly ? ' active' : '')}
          onClick={() => setPurchasesOnly((v) => !v)}
          aria-pressed={purchasesOnly}
        >
          Purchases
        </button>
        <button
          type="button"
          className={'inbox-chip' + (unreadOnly ? ' active' : '')}
          onClick={() => setUnreadOnly((v) => !v)}
          aria-pressed={unreadOnly}
        >
          Unread
        </button>
      </div>
      <div className="inbox-list">
        {loading && convos.length === 0 ? (
          <p className="inbox-loading">Loading messages…</p>
        ) : filtered.length === 0 ? (
          <div className="inbox-empty">
            <div className="inbox-empty-logo" aria-hidden>W</div>
            <strong>{emptyTitle}</strong>
            <span>{emptySub}</span>
          </div>
        ) : (
          filtered.map((c) => (
            <button
              key={c.user_id}
              type="button"
              className="inbox-row"
              onClick={() => openPeer({ user_id: c.user_id, username: c.username, full_name: c.full_name })}
            >
              <span className="inbox-avatar" aria-hidden>{(c.full_name || c.username || '?').slice(0, 1)}</span>
              <span className="inbox-meta">
                <span className="inbox-row-top">
                  <strong>{c.username}</strong>
                  <small>{fmtInboxTime(c.last_at)}</small>
                </span>
                <small className={'inbox-preview' + ((c.unread_count || 0) > 0 ? ' unread' : '')}>
                  {c.last_body.startsWith('/media/') ? '📷 Photo' : c.last_body}
                </small>
              </span>
              {(c.unread_count || 0) > 0 && <span className="inbox-unread-badge">{c.unread_count}</span>}
            </button>
          ))
        )}
      </div>
      <button type="button" className="inbox-compose-fab" onClick={() => setComposeOpen(true)}>
        <span aria-hidden>✎</span> Compose
      </button>
      {composeOpen && (
        <ComposeScreen token={props.token} recent={convos} onClose={() => setComposeOpen(false)} onPick={openPeer} />
      )}
      {peer && (
        <DmScreen
          token={props.token}
          meId={props.meId}
          otherUserId={peer.user_id}
          username={peer.username}
          displayName={peer.full_name || peer.username}
          onClose={closePeer}
          onRead={loadConvos}
        />
      )}
    </div>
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
  onRemoteChat?: (user: string, text: string, at?: string) => void;
  onWsEvent: (msg: WsEventMsg) => void;
  notify: (msg: string) => void;
  onLotAdded?: (lot: Lot) => void;
  onViewShop?: () => void;
  giveawayListings?: Listing[];
  onStartGiveaway?: (listing: Listing) => void;
  onEnterGiveaway?: (listing: Listing) => void;
  onShowEnded?: (summary: ShowSummaryData & { streamId?: number }, chat: Room['chat']) => void;
}) {
  const { room } = props;
  const lot = room.lots[room.lotIndex];
  const [customBid, setCustomBid] = useState('');
  const [customBidOpen, setCustomBidOpen] = useState(false);
  const [chatText, setChatText] = useState('');
  const [tab, setTab] = useState<'bids' | 'lots'>('bids');
  const chatRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    chatRef.current?.scrollTo({ top: chatRef.current.scrollHeight });
  }, [room.chat.length]);

  const minBid = lot.currentBid + (lot.minIncrement ?? incrementFor(lot.currentBid));
  const iAmWinning = !!props.user && !!lot.bids[0] && (lot.bids[0].userId !== undefined ? lot.bids[0].userId === props.user.id : lot.bids[0].user === props.user.name);
  const showEnded = lot.sold && room.lotIndex === room.lots.length - 1;
  const isOwner = !!props.user?.id && room.backendSellerId === props.user.id;

  // Live WebSocket for backend rooms: real chat, bids and the seller's
  // 30-second countdown (with server anti-sniping extensions).
  const wsRef = useRef<WebSocket | null>(null);
  // Phoenix chat transport (only when LIVE_SERVICE_URL is configured);
  // auction events always stay on the FastAPI wsRef above.
  const phoenixClientRef = useRef<PhoenixLiveClient | null>(null);
  const phoenixActiveRef = useRef(false); // Phoenix chat topic joined
  const liveActiveRef = useRef(false); // Phoenix live (auction relay) topic joined
  const phoenixInjectRef = useRef(false); // true while feeding a Phoenix-sourced msg into the room handler
  const processRoomMessageRef = useRef<((ev: MessageEvent) => void) | null>(null);
  const remoteChatRef = useRef(props.onRemoteChat);
  remoteChatRef.current = props.onRemoteChat;
  const [wsOpen, setWsOpen] = useState(false);
  const [endsAtMs, setEndsAtMs] = useState<number | null>(null);
  const [remainingSec, setRemainingSec] = useState<number | null>(null);
  // Seller's before-you-go-live choice for this lot: show the product
  // image, or preview their camera first and then start the bidding.
  // Camera choice persists for the whole show (and across room re-entry):
  // switching items must never turn the seller's camera off.
  const [stageMode, setStageMode] = useState<'image' | 'camera'>(() => {
    try {
      const stored = sessionStorage.getItem(`stage-mode-${room.backendId}`);
      if (stored === 'camera' || stored === 'image') return stored;
      // New show: honour the Pre-Live check camera choice.
      return sessionStorage.getItem('bidlive-stage-mode-pref') === 'camera' ? 'camera' : 'image';
    } catch {
      return 'image';
    }
  });
  useEffect(() => {
    try {
      sessionStorage.setItem(`stage-mode-${room.backendId}`, stageMode);
    } catch { /* ignore */ }
  }, [stageMode, room.backendId]);
  // Camera publishing is separate from stage mode: in "product image"
  // mode the seller's camera keeps publishing as a small face window
  // over the product, so buyers always see the seller's face.
  const [camPublish, setCamPublish] = useState<boolean>(() => {
    try {
      const k = sessionStorage.getItem(`cam-publish-${room.backendId}`);
      if (k === 'on') return true;
      if (k === 'off') return false;
      return stageMode === 'camera';
    } catch {
      return false;
    }
  });
  useEffect(() => {
    try {
      sessionStorage.setItem(`cam-publish-${room.backendId}`, camPublish ? 'on' : 'off');
    } catch { /* ignore */ }
  }, [camPublish, room.backendId]);
  // Sequential auction controls + store drawer.
  const [durationSel, setDurationSel] = useState(30);
  const [suddenSel, setSuddenSel] = useState(false);
  const [extSel, setExtSel] = useState(0);
  const [storeOpen, setStoreOpen] = useState(false);
  const [storeTab, setStoreTab] = useState<'queue' | 'buy' | 'sold' | 'giveaway' | 'offers' | 'tips'>('queue');
  const [newProto, setNewProto] = useState(false);
  const newProtoRef = useRef(false);
  const pendingStartRef = useRef<number | null>(null);
  const [quickAddOpen, setQuickAddOpen] = useState(false);
  const serverOffsetRef = useRef(0);
  // Phase 3 live stats + controls (all local mirrors of server state).
  const [viewerCount, setViewerCount] = useState(room.viewers || 128);
  const [nowTick, setNowTick] = useState(Date.now());
  const [salesTotal, setSalesTotal] = useState(() => room.lots.filter((l) => l.sold).reduce((s, l) => s + l.currentBid, 0));
  const [ordersCount, setOrdersCount] = useState(() => room.lots.filter((l) => l.sold).length);
  const [tipsTotal, setTipsTotal] = useState(0);
  const [chatEnabled, setChatEnabled] = useState(true);
  const [slowMode, setSlowMode] = useState(false);
  const [simOn, setSimOn] = useState(false);
  // Seller profile bottom sheet (tap seller header in the live room).
  const [sellerSheetOpen, setSellerSheetOpen] = useState(false);
  const [sheetAction, setSheetAction] = useState<'tip' | 'message' | 'block' | 'report' | null>(null);
  // DM conversation with the seller (full-screen DmScreen, like the real app).
  const [dmOpen, setDmOpen] = useState(false);
  const [sheetReportText, setSheetReportText] = useState('');
  const [sheetMsg, setSheetMsg] = useState('');
  const [blockedUsers, setBlockedUsers] = useState<string[]>([]);
  // Center-screen winner announcement shown to the whole room on a sale:
  // the winner sees "You won!", everyone else sees "@username won!".
  const [winnerBanner, setWinnerBanner] = useState<{ user: string; amount: number; title: string; isMe: boolean; key: number } | null>(null);
  useEffect(() => {
    if (!winnerBanner) return;
    const t = window.setTimeout(() => setWinnerBanner(null), 12000);
    return () => window.clearTimeout(t);
  }, [winnerBanner]);
  const [cancelConfirm, setCancelConfirm] = useState(false);
  const [endConfirm, setEndConfirm] = useState(false);
  const [hiddenMsgs, setHiddenMsgs] = useState<string[]>([]);
  const [mutedUsers, setMutedUsers] = useState<string[]>([]);
  const [selectedMsg, setSelectedMsg] = useState<string | null>(null);
  const [offers, setOffers] = useState<ApiOffer[]>([]);
  const [enteredGiveaways, setEnteredGiveaways] = useState<string[]>([]);
  const [giveawayState, setGiveawayState] = useState<{ productId: number; endsAtMs: number; entrants: number } | null>(null);
  const [giveawayDurSel, setGiveawayDurSel] = useState(30);
  const [offerDraft, setOfferDraft] = useState<{ productId: number; amount: string } | null>(null);
  const [flashPriceInput, setFlashPriceInput] = useState('');
  const [flashDurSel, setFlashDurSel] = useState(300);
  const [checkoutOpen, setCheckoutOpen] = useState(false);
  const pendingActionRef = useRef<(() => void) | null>(null);
  const [checkoutAddr, setCheckoutAddr] = useState<{ name?: string; line?: string; city?: string; zip?: string }>(() => {
    try { return JSON.parse(localStorage.getItem('bidlive-shipping-address') || '{}'); } catch { return {}; }
  });
  const [savedCard, setSavedCard] = useState<{ brand: string; last4: string } | null>(null);
  const salesRef = useRef(room.lots.filter((l) => l.sold).reduce((s, l) => s + l.currentBid, 0));
  const ordersRef = useRef(room.lots.filter((l) => l.sold).length);
  const tipsRef = useRef(0);
  const giveawaysRef = useRef(0);
  const peakRef = useRef(room.viewers || 0);
  const endedRef = useRef(false);
  // True ONLY when the show itself has ended (End Show tapped / server
  // show:ended) — unlike `showEnded` below (last lot sold), which must
  // NOT stop the seller's camera: the seller stays live to thank the
  // buyer, talk, or add the next item.
  const [showReallyEnded, setShowReallyEnded] = useState(false);
  const roomRef = useRef(room);
  roomRef.current = room;
  const bumpSale = (amount: number) => { salesRef.current += amount; setSalesTotal(salesRef.current); };
  const bumpOrder = () => { ordersRef.current += 1; setOrdersCount(ordersRef.current); };
  // Add-to-queue form (seller): title, price, listing type, stock.
  const [newLotTitle, setNewLotTitle] = useState('');
  const [newLotPrice, setNewLotPrice] = useState('10');
  const [newLotType, setNewLotType] = useState<'auction' | 'buy_now'>('auction');
  const [newLotStock, setNewLotStock] = useState('1');
  const [newLotSequential, setNewLotSequential] = useState(true);
  // NOTE: no per-lot stageMode reset — the seller's camera stays live
  // across Pin / Start / Next Item switches for the whole show.
  const onWsEventRef = useRef(props.onWsEvent);
  onWsEventRef.current = props.onWsEvent;

  useEffect(() => {
    if (room.backendId === undefined || !props.token) return;
    let cancelled = false;
    let ws: WebSocket | null = null;
    let retry: ReturnType<typeof setTimeout> | null = null;
    const connect = () => {
      if (cancelled) return;
      const url = `${WS_BASE}/ws/stream/${room.backendId}?token=${props.token}`;
      ws = new WebSocket(url);
      wsRef.current = ws;
      ws.onopen = () => setWsOpen(true);
      ws.onclose = () => {
        setWsOpen(false);
        if (wsRef.current === ws) wsRef.current = null;
        if (!cancelled) retry = setTimeout(connect, 1000); // auto-reconnect (e.g. background-tab suspension)
      };
      const handleMessageEvent = (ev: MessageEvent) => {
        try {
          const msg = JSON.parse(ev.data as string) as WsEventMsg;
          // Transport dedupe: when Phoenix is the joined transport for
          // a topic, FastAPI copies of the same broadcast are ignored.
          // Phoenix-sourced messages (phoenixInjectRef) always process.
          // Unicast types (connected, chat_history, error, resync...)
          // are never relayed, so they always flow through here.
          if (!phoenixInjectRef.current) {
            if (phoenixActiveRef.current && msg.type === 'chat') return;
            if (liveActiveRef.current && isRelayedBroadcastType(msg.type)) return;
          }
          if (typeof msg.server_time === 'number') {
            serverOffsetRef.current = msg.server_time - Date.now();
            setNewProto(true);
            newProtoRef.current = true;
          }
          const endsAt = msg.ends_at ?? (msg.type === 'connected' ? msg.auction?.ends_at : undefined);
          const rem = typeof msg.remaining_seconds === 'number' ? msg.remaining_seconds : (msg.type === 'connected' ? msg.auction?.remaining_seconds : undefined);
          if (endsAt) {
            setEndsAtMs(Date.parse(endsAt));
          } else if (typeof rem === 'number' && (msg.type?.includes('auction') || msg.type?.includes('bid'))) {
            setEndsAtMs(Date.now() + serverOffsetRef.current + rem * 1000);
          }
          // NOTE: don't clear the winner banner on pin — the seller's
          // auto-advance pins the next lot ~1.5s after a sale, and the
          // whole room still needs to see who won. It clears on the next
          // auction start or after its 8s display window.
          if (msg.type === 'item:pinned') { setEndsAtMs(null); setRemainingSec(null); }
          if (msg.type === 'auction:started' || msg.type === 'auction_started') setWinnerBanner(null);
          if (msg.type === 'auction:ended' || msg.type === 'auction_ended') {
            setEndsAtMs(null); setRemainingSec(0);
            if (msg.status === 'sold') {
              bumpSale(Number(msg.amount || 0)); bumpOrder();
              const winTitle = roomRef.current.lots.find((l) => l.backendId === msg.product_id)?.title || 'Item';
              setWinnerBanner({
                user: msg.winner_username || msg.username || 'the winner',
                amount: Number(msg.amount || 0),
                title: winTitle,
                isMe: msg.winner_id !== undefined && msg.winner_id !== null && props.user?.id === msg.winner_id,
                key: Date.now(),
              });
            }
            // Auto-advance (seller, stays on camera): pin the next lot
            // ~1.5s after the winner banner so #2 is loaded in the sticky
            // bar, ready for a one-tap Start with the same settings.
            if (isOwner) {
              window.setTimeout(() => {
                const r = roomRef.current;
                const isNext = (l: Lot, i: number) => l.backendId !== undefined && l.listingType === 'auction' && !l.sold && l.backendStatus !== 'sold' && l.backendStatus !== 'unsold' && l.backendStatus !== 'cancelled' && l.backendStatus !== 'live';
                const next = r.lots.find((l, i) => i > r.lotIndex && isNext(l, i)) || r.lots.find((l, i) => isNext(l, i));
                if (!next?.backendId) return;
                if (newProtoRef.current) {
                  try { wsRef.current?.send(JSON.stringify({ type: 'pin_item', product_id: next.backendId })); } catch { /* ignore */ }
                } else {
                  props.notify(`⏭ Up next: ${next.title} — tap Start Auction when ready.`);
                }
              }, 1500);
            }
          }
          if (typeof msg.viewer_count === 'number') {
            setViewerCount(msg.viewer_count);
            peakRef.current = Math.max(peakRef.current, msg.viewer_count);
          }
          if (msg.type === 'chat:settings') {
            setChatEnabled(msg.chat_enabled !== false);
            setSlowMode(!!msg.slow_mode);
          }
          if (msg.type === 'connected' && (msg.stage_mode === 'camera' || msg.stage_mode === 'image')) {
            setStageMode(msg.stage_mode);
          }
          if (msg.type === 'offer:created' && msg.offer) {
            const o = msg.offer;
            setOffers((prev) => [o, ...prev.filter((x) => x.id !== o.id)]);
          }
          if (msg.type === 'offer:updated' && msg.offer) {
            const o = msg.offer;
            setOffers((prev) => prev.map((x) => (x.id === o.id ? o : x)));
          }
          if (msg.type === 'giveaway:started' && msg.product_id) {
            setGiveawayState({ productId: msg.product_id, endsAtMs: Date.parse((msg as { ends_at?: string }).ends_at || '') || Date.now(), entrants: 0 });
          }
          if (msg.type === 'connected' && msg.giveaway?.ends_at && msg.giveaway.product_id) {
            setGiveawayState({ productId: msg.giveaway.product_id, endsAtMs: Date.parse(msg.giveaway.ends_at), entrants: msg.giveaway.entrants_count ?? 0 });
          }
          if (msg.type === 'giveaway:entered') {
            setGiveawayState((g) => (g && g.productId === msg.product_id ? { ...g, entrants: msg.entrants_count ?? g.entrants + 1 } : g));
            if (msg.user_id !== undefined && msg.user_id === props.user?.id && msg.product_id) {
              setEnteredGiveaways((prev) => [...new Set([...prev, String(msg.product_id)])]);
            }
          }
          if (msg.type === 'giveaway:winner') {
            setGiveawayState(null);
            giveawaysRef.current += 1;
            bumpOrder();
            props.notify(`🎉 @${msg.winner_username || 'winner'} won the giveaway!`);
          }
          if (msg.type === 'giveaway:ended' || msg.type === 'giveaway:cancelled') setGiveawayState(null);
          if (msg.type === 'buy_now:claimed') {
            bumpSale(Number(msg.price || 0)); bumpOrder();
            const claimTitle = roomRef.current.lots.find((l) => l.backendId === msg.product_id)?.title || 'Item';
            setWinnerBanner({
              user: msg.username || 'a buyer',
              amount: Number(msg.price || 0),
              title: claimTitle,
              isMe: msg.buyer_id !== undefined && msg.buyer_id !== null && props.user?.id === msg.buyer_id,
              key: Date.now(),
            });
          }
          if (msg.type === 'auction:cancelled') { setEndsAtMs(null); setRemainingSec(null); setCancelConfirm(false); }
          if (msg.type === 'show:ended') handleShowEndedLocal();
          onWsEventRef.current(msg);
        } catch { /* ignore non-JSON frames */ }
      };
      processRoomMessageRef.current = handleMessageEvent;
      ws.onmessage = handleMessageEvent;
    };
    connect();
    return () => { cancelled = true; if (retry) clearTimeout(retry); ws?.close(); };
  }, [room.backendId, props.token]);

  // Phoenix Live Service: ONE socket carries both chat (native Phoenix
  // ChatChannel) and the auction relay (Phoenix LiveChannel <-> FastAPI
  // engine, per-viewer authenticated). When both topics join, Phoenix
  // is the room transport: sends go there first and FastAPI copies of
  // the same broadcasts are deduped in handleMessageEvent. When not
  // joined (or no LIVE_SERVICE_URL), everything uses the direct
  // FastAPI socket exactly as before. Auction logic itself is
  // unchanged — Phoenix is transport only.
  useEffect(() => {
    if (!LIVE_SERVICE_URL || room.backendId === undefined || !props.token) return;
    const chatTopic = `chat:${room.backendId}`;
    const liveTopic = `live:${room.backendId}`;
    const client = new PhoenixLiveClient(LIVE_SERVICE_URL, props.token, {
      onEvent: (topic, event, payload) => {
        if (topic === chatTopic && event === 'new_msg') {
          const m = payload as { body?: string; username?: string; inserted_at?: string };
          const text = (m.body || '').trim();
          if (!text) return;
          const from = m.username || 'Guest';
          if (remoteChatRef.current) remoteChatRef.current(from, text, m.inserted_at);
          else props.onChat(text);
        } else if (topic === liveTopic) {
          const msg = {
            ...(payload as Record<string, unknown>),
            type: ((payload as { type?: string }).type as string) || event,
          } as unknown as WsEventMsg;
          phoenixInjectRef.current = true;
          try {
            processRoomMessageRef.current?.({ data: JSON.stringify(msg) } as MessageEvent);
          } catch { /* ignore */ } finally {
            phoenixInjectRef.current = false;
          }
        }
      },
      onJoinStatus: (topic, joined) => {
        if (topic === chatTopic) phoenixActiveRef.current = joined;
        else if (topic === liveTopic) liveActiveRef.current = joined;
      },
      onError: (topic, reason) => {
        if (topic === chatTopic && reason === 'slow_down') {
          props.notify('Slow down — chat again in a second.');
        }
      },
    });
    client.join(chatTopic, { display_name: props.user?.name ?? 'Guest' });
    client.join(liveTopic, {});
    phoenixClientRef.current = client;
    client.connect();
    return () => {
      phoenixActiveRef.current = false;
      liveActiveRef.current = false;
      if (phoenixClientRef.current === client) phoenixClientRef.current = null;
      client.close();
    };
    // props.user?.name only seeds join params; reconnect on token/room change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [room.backendId, props.token]);

  // In-room resync: poll product states every 5s (and on tab-visible) so a
  // missed WS event (socket hiccup, backgrounded tab) self-heals within
  // seconds instead of waiting for a manual reload.
  useEffect(() => {
    if (room.backendId === undefined || !props.token) return;
    let cancelled = false;
    const poll = () => {
      apiJson<ApiProduct[]>(`/streams/${room.backendId}/products`, { token: props.token })
        .then((ps) => {
          if (cancelled || !ps?.length) return;
          onWsEventRef.current({ type: 'room:resync', products: ps });
          const live = ps.find((p) => p.status === 'live' && p.auction_ends_at);
          if (live?.auction_ends_at) setEndsAtMs(parseServerTime(live.auction_ends_at));
        })
        .catch(() => { /* next poll retries */ });
    };
    poll();
    const iv = setInterval(poll, 5000);
    const onVis = () => { if (document.visibilityState === 'visible') poll(); };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      cancelled = true;
      clearInterval(iv);
      document.removeEventListener('visibilitychange', onVis);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [room.backendId, props.token]);

  useEffect(() => {
    if (endsAtMs === null) return;
    const tick = () => setRemainingSec(Math.max(0, (endsAtMs - (Date.now() + serverOffsetRef.current)) / 1000));
    tick();
    const iv = setInterval(tick, 200);
    return () => clearInterval(iv);
  }, [endsAtMs]);

  const sendWs = (payload: unknown): boolean => {
    // Phoenix live relay first when joined (same FastAPI message,
    // forwarded by Phoenix over its per-viewer FastAPI socket);
    // otherwise the direct FastAPI socket, exactly as before.
    if (
      liveActiveRef.current &&
      room.backendId !== undefined &&
      phoenixClientRef.current?.sendTo(`live:${room.backendId}`, 'cmd', {
        payload: payload as Record<string, unknown>,
      })
    ) {
      return true;
    }
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify(payload));
      return true;
    }
    return false;
  };
  // Seller broadcasts stage mode so buyers' layout follows (fullscreen
  // camera vs product + face window).
  useEffect(() => {
    if (isOwner && wsOpen) sendWs({ type: 'stage_mode', mode: stageMode });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOwner, wsOpen, stageMode]);
  // Apply seller stage-mode broadcasts as a viewer.
  useEffect(() => {
    const h = (e: Event) => {
      const d = (e as CustomEvent<{ mode?: string; roomId?: string }>).detail;
      if (d?.mode === 'camera' || d?.mode === 'image') setStageMode(d.mode);
    };
    window.addEventListener('bidlive-stage-mode', h);
    return () => window.removeEventListener('bidlive-stage-mode', h);
  }, []);
  // Mock checkout-readiness sheet gate (real payments are a later phase).
  const checkoutSeen = () => { try { return sessionStorage.getItem('bidlive-checkout-seen') === '1'; } catch { return true; } };
  const requireCheckout = (action: () => void) => {
    if (checkoutSeen()) { action(); return; }
    pendingActionRef.current = action;
    setCheckoutOpen(true);
  };
  const confirmCheckout = () => {
    try {
      localStorage.setItem('bidlive-shipping-address', JSON.stringify(checkoutAddr));
      sessionStorage.setItem('bidlive-checkout-seen', '1');
    } catch { /* ignore */ }
    setCheckoutOpen(false);
    const act = pendingActionRef.current;
    pendingActionRef.current = null;
    act?.();
  };
  useEffect(() => {
    if (!props.token) return;
    apiJson<ApiPaymentMethod[]>('/payments/methods', { token: props.token })
      .then((ms) => { const d = ms.find((m) => m.is_default) || ms[0]; if (d) setSavedCard({ brand: d.brand || 'Card', last4: d.last4 }); })
      .catch(() => {});
  }, [props.token]);
  useEffect(() => {
    if (room.backendId === undefined || !props.token) return;
    apiJson<ApiOffer[]>(`/streams/${room.backendId}/offers`, { token: props.token })
      .then((os) => setOffers(os))
      .catch(() => {});
  }, [room.backendId, props.token]);
  // Always-on clock tick for elapsed show time + flash-sale countdowns.
  useEffect(() => {
    const iv = setInterval(() => setNowTick(Date.now()), 500);
    return () => clearInterval(iv);
  }, []);
  const buildSummary = (): ShowSummaryData & { streamId?: number } => {
    const r = roomRef.current;
    const soldLots = r.lots.filter((l) => l.sold);
    const top = [...r.lots].sort((a, b) => b.currentBid - a.currentBid)[0];
    return {
      showId: String(r.backendId ?? ''),
      streamId: r.backendId,
      title: r.title,
      durationMins: r.startedAt ? Math.max(0, (Date.now() - parseServerTime(r.startedAt)) / 60000) : 0,
      peakViewers: peakRef.current,
      itemsSold: soldLots.length,
      grossSales: salesRef.current,
      tips: tipsRef.current,
      ordersCount: ordersRef.current,
      giveawaysWon: giveawaysRef.current,
      topItemTitle: top?.title || '',
      unsoldTitles: r.lots.filter((l) => !l.sold).map((l) => l.title),
    };
  };
  const handleShowEndedLocal = () => {
    if (endedRef.current) return;
    endedRef.current = true;
    setShowReallyEnded(true);
    props.onShowEnded?.(buildSummary(), roomRef.current.chat);
  };
  // Simulated viewers/bids/chat (seller-enabled test mode, local only).
  const SIM_VIEWERS = ['collector_k', 'maya.j', 'retro_fan88', 'grail_hunter', 'sneaker_mia'];
  useEffect(() => {
    if (!simOn || !isOwner) return;
    const MOCKS = SIM_VIEWERS;
    const chatLines = ['Great item!', 'How much is shipping?', 'Been waiting for this one 🔥', 'Love this show!', 'Is this still available?'];
    const chatIv = setInterval(() => {
      const user = MOCKS[Math.floor(Math.random() * MOCKS.length)];
      onWsEventRef.current({ type: 'chat', username: user, user_id: 900000 + Math.floor(Math.random() * 100), text: chatLines[Math.floor(Math.random() * chatLines.length)], created_at: new Date().toISOString() });
    }, 6000);
    const viewerIv = setInterval(() => {
      setViewerCount((v) => {
        const next = Math.max(1, v + (Math.random() > 0.5 ? 1 : -1));
        peakRef.current = Math.max(peakRef.current, next);
        return next;
      });
    }, 7000);
    return () => { clearInterval(chatIv); clearInterval(viewerIv); };
  }, [simOn, isOwner]);
  useEffect(() => {
    if (!simOn || !isOwner) return;
    let timer: ReturnType<typeof setTimeout>;
    let cancelled = false;
    const schedule = () => {
      timer = setTimeout(() => {
        if (cancelled) return;
        const r = roomRef.current;
        const cur = r.lots[r.lotIndex];
        if (cur && cur.backendStatus === 'live' && !cur.sold && cur.backendId !== undefined) {
          const user = SIM_VIEWERS[Math.floor(Math.random() * SIM_VIEWERS.length)];
          const amount = cur.currentBid + (cur.minIncrement ?? incrementFor(cur.currentBid));
          onWsEventRef.current({ type: 'bid:placed', product_id: cur.backendId, amount: String(amount), current_price: String(amount), username: user, user_id: 900000 + Math.floor(Math.random() * 100) });
          if (!cur.suddenDeath) {
            setEndsAtMs((prev) => {
              if (prev === null) return prev;
              const leftMs = prev - (Date.now() + serverOffsetRef.current);
              return leftMs <= 10000 ? prev + 5000 : prev;
            });
          }
        }
        schedule();
      }, 2500 + Math.random() * 2500);
    };
    schedule();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [simOn, isOwner]);
  const flashActiveFor = (l: Lot) => !!l.flashPrice && !!l.flashEndsAt && Date.parse(l.flashEndsAt) > nowTick;
  const buyPriceFor = (l: Lot) => (flashActiveFor(l) ? l.flashPrice! : l.buyNow ?? l.currentBid);
  const handleBid = (custom?: number) => {
    if (isOwner) { props.notify("You can't bid on your own item."); return; }
    if (custom && custom < minBid) { props.notify(`Minimum bid is ${fmt(minBid)}`); return; }
    requireCheckout(() => {
      const amount = custom && custom >= minBid ? custom : minBid;
      if (lot.backendId !== undefined && sendWs({ type: 'place_bid', product_id: lot.backendId, amount: String(amount) })) return;
      props.onBid(custom);
    });
  };
  const handleBuyNow = () => {
    requireCheckout(() => {
      if (lot.backendId !== undefined && lot.buyNow && sendWs({ type: 'place_bid', product_id: lot.backendId, amount: String(buyPriceFor(lot)) })) return;
      props.onBuyNow();
    });
  };
  const handlePinItem = (productId: number) => {
    if (sendWs({ type: 'pin_item', product_id: productId })) return;
    props.notify('Live connection closed — reconnecting…');
  };
  const handleStartAuction = () => {
    if (lot.backendId === undefined) return;
    if (newProto) {
      if (sendWs({ type: 'start_auction', product_id: lot.backendId, duration_seconds: durationSel, sudden_death: suddenSel, extension_seconds: extSel, window_seconds: 10 })) return;
    } else if (sendWs({ type: 'pin_product', product_id: lot.backendId, duration_seconds: durationSel })) {
      return; // legacy backend: pin starts the countdown immediately
    }
    props.notify('Live connection closed — reconnecting…');
  };
  const handleNextItem = () => {
    const next = room.lots.find((l, i) => i > room.lotIndex && l.backendId !== undefined && !l.sold && l.backendStatus !== 'cancelled' && l.listingType !== 'buy_now');
    if (!next?.backendId) {
      props.notify('Queue empty — add more lots in Seller Studio.');
      return;
    }
    if (newProto) {
      handlePinItem(next.backendId);
    } else if (!sendWs({ type: 'pin_product', product_id: next.backendId, duration_seconds: durationSel })) {
      props.notify('Live connection closed — reconnecting…');
    }
  };
  const handleBuyNowItem = (target: Lot) => requireCheckout(() => doBuyNowItem(target));
  const doBuyNowItem = (target: Lot) => {
    if (target.backendId === undefined) return;
    if (sendWs({ type: 'buy_now', product_id: target.backendId })) return;
    if (props.token) {
      apiJson(`/products/${target.backendId}/buy-now`, { method: 'POST', token: props.token })
        .then(() => props.notify(`Bought “${target.title}” — charged to your saved card.`))
        .catch((err) => props.notify(err instanceof ApiError ? err.message : 'Buy failed — check your connection and try again.'));
      return;
    }
    props.notify('Log in to buy.');
  };
  const lotFromApi = (p: ApiProduct): Lot => ({
    id: `be-product-${p.id}`,
    backendId: p.id,
    backendStatus: p.status,
    title: p.title,
    detail: p.description || 'Listed from your studio.',
    condition: p.condition || 'As described',
    emoji: emojiForCategory(p.category),
    category: p.category,
    listingType: lotTypeFromApi(p.listing_type),
    stock: p.stock ?? 1,
    suddenDeath: !!p.sudden_death,
    lotNumber: p.lot_number ?? undefined,
    lotTotal: p.lot_total ?? undefined,
    videoUrl: p.video_url || undefined,
    imageUrl: p.image_url || undefined,
    hue: hueForString(p.title),
    startPrice: Number(p.starting_price),
    currentBid: Number(p.current_price),
    buyNow: p.buy_now_price ? Number(p.buy_now_price) : undefined,
    endsInSec: 0,
    bids: [],
  });
  const handleAddLot = (e: React.FormEvent) => {
    e.preventDefault();
    if (room.backendId === undefined || !props.token || !newLotTitle.trim()) return;
    const price = Math.max(1, Number(newLotPrice) || 1);
    const qty = Math.min(100, Math.max(1, Number(newLotStock) || 1));
    const sequential = newLotSequential && newLotType === 'auction' && qty > 1;
    const total = sequential ? qty : 1;
    const baseTitle = newLotTitle.trim();
    const streamId = room.backendId;
    const token = props.token;
    void (async () => {
      try {
        for (let n = 1; n <= total; n++) {
          const p = await apiJson<ApiProduct>(`/streams/${streamId}/products`, {
            method: 'POST',
            token,
            body: {
              title: sequential ? `${baseTitle} #${n}` : baseTitle,
              description: 'Added live from the show queue.',
              category: room.category,
              condition: 'As described',
              starting_price: String(price),
              buy_now_price: newLotType === 'buy_now' ? String(price) : null,
              listing_type: newLotType,
              stock: sequential ? 1 : qty,
              lot_number: sequential ? n : null,
              lot_total: sequential ? total : null,
              min_increment: null,
            },
          });
          props.onLotAdded?.(lotFromApi(p));
        }
        setNewLotTitle('');
        setQuickAddOpen(false);
        props.notify(sequential ? `Added ${total} numbered lots (${baseTitle} #1–#${total}).` : `“${baseTitle}” added to the queue.`);
      } catch (err) {
        props.notify(err instanceof ApiError ? err.message : 'Could not add lot — try again.');
      }
    })();
  };
  // Sticky bar "Start Auction" for a lot that isn't on stage yet: pin it
  // first, then start as soon as the pin lands (same settings, one tap).
  useEffect(() => {
    if (!pendingStartRef.current) return;
    const t = room.lots.find((l) => l.backendId === pendingStartRef.current);
    if (t?.backendStatus === 'pinned') {
      pendingStartRef.current = null;
      sendWs({ type: 'start_auction', product_id: t.backendId, duration_seconds: durationSel, sudden_death: suddenSel, extension_seconds: extSel, window_seconds: 10 });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [room.lots]);
  const barLot: Lot | null = (() => {
    const cur = room.lots[room.lotIndex];
    if (cur && !cur.sold && cur.backendStatus !== 'sold' && cur.backendStatus !== 'unsold' && cur.backendStatus !== 'cancelled') return cur;
    return room.lots.find((l) => l.listingType === 'auction' && !l.sold && l.backendStatus !== 'sold' && l.backendStatus !== 'unsold' && l.backendStatus !== 'cancelled') || null;
  })();
  const handleBarStart = () => {
    if (!barLot?.backendId) return;
    if (barLot.backendId === lot.backendId) { handleStartAuction(); return; }
    pendingStartRef.current = barLot.backendId;
    handlePinItem(barLot.backendId);
  };
  const handleChat = (text: string) => {
    // Phoenix chat first when that transport is joined; the broadcast
    // echo appends the message (no local echo here to avoid duplicates).
    if (
      room.backendId !== undefined &&
      phoenixClientRef.current?.sendTo(`chat:${room.backendId}`, 'new_msg', { body: text })
    ) return;
    if (sendWs({ type: 'chat', text })) return;
    props.onChat(text);
  };
  const wsOrNotify = (payload: unknown, failMsg: string) => {
    if (sendWs(payload)) return true;
    props.notify(failMsg);
    return false;
  };
  const handleCancelAuction = () => {
    if (lot.backendId === undefined) return;
    if (!cancelConfirm) { setCancelConfirm(true); return; }
    setCancelConfirm(false);
    wsOrNotify({ type: 'cancel_auction', product_id: lot.backendId }, 'Live connection closed — reconnecting, try again in a moment.');
  };
  const handleEndShow = () => {
    if (!endConfirm) { setEndConfirm(true); return; }
    setEndConfirm(false);
    if (sendWs({ type: 'end_show' })) return;
    // WS down: fall back to REST, then show the summary locally.
    if (room.backendId !== undefined && props.token) {
      apiJson(`/streams/${room.backendId}/status`, { method: 'PATCH', body: { status: 'ended' }, token: props.token })
        .catch(() => {})
        .finally(() => handleShowEndedLocal());
    } else handleShowEndedLocal();
  };
  const handleFlashStart = (target: Lot) => {
    if (target.backendId === undefined) return;
    const price = Number(flashPriceInput);
    if (!price || price <= 0 || price >= buyPriceFor(target)) { props.notify('Enter a flash price below the Buy It Now price.'); return; }
    wsOrNotify({ type: 'flash_sale', product_id: target.backendId, price: String(price), duration_seconds: flashDurSel }, 'Live connection closed — reconnecting, try again in a moment.');
  };
  const handleFlashStop = (target: Lot) => {
    if (target.backendId === undefined) return;
    wsOrNotify({ type: 'flash_sale_stop', product_id: target.backendId }, 'Live connection closed — reconnecting, try again in a moment.');
  };
  const handleMakeOffer = (target: Lot) => {
    if (target.backendId === undefined || !offerDraft || offerDraft.productId !== target.backendId) return;
    const amount = Number(offerDraft.amount);
    if (!amount || amount <= 0) { props.notify('Enter an offer amount.'); return; }
    requireCheckout(() => wsOrNotify({ type: 'make_offer', product_id: target.backendId, amount: String(amount) }, 'Live connection closed — reconnecting, try again in a moment.'));
  };
  const handleOfferDecision = (offerId: number, accept: boolean) =>
    wsOrNotify({ type: accept ? 'accept_offer' : 'decline_offer', offer_id: offerId }, 'Live connection closed — reconnecting, try again in a moment.');
  const handleGiveawayStart = (productId: number) =>
    wsOrNotify({ type: 'giveaway_start', product_id: productId, duration_seconds: giveawayDurSel }, 'Live connection closed — reconnecting, try again in a moment.');
  const handleGiveawayCancel = (productId: number) =>
    wsOrNotify({ type: 'giveaway_cancel', product_id: productId }, 'Live connection closed — reconnecting, try again in a moment.');
  const handleGiveawayEnter = (productId: number) => {
    if (enteredGiveaways.includes(String(productId))) return;
    wsOrNotify({ type: 'giveaway_enter', product_id: productId }, 'Live connection closed — reconnecting, try again in a moment.');
  };
  const handleChatToggle = (enabled: boolean) =>
    wsOrNotify({ type: 'chat_toggle', enabled }, 'Live connection closed — reconnecting, try again in a moment.');
  const handleSlowMode = (enabled: boolean) =>
    wsOrNotify({ type: 'slow_mode', enabled }, 'Live connection closed — reconnecting, try again in a moment.');
  const handleTip = (amt: number) => {
    tipsRef.current += amt;
    setTipsTotal(tipsRef.current);
    props.notify(`Thanks for the £${amt} tip! 💛`);
  };
  const msgKey = (m: { user: string; text: string; at?: string }) => `${m.user}|${m.text}|${m.at ?? ''}`;
  const elapsedSec = room.startedAt ? Math.max(0, Math.floor((nowTick - parseServerTime(room.startedAt)) / 1000)) : 0;
  const visibleChat = room.chat.filter((m) => !hiddenMsgs.includes(msgKey(m)) && !mutedUsers.includes(m.user) && !blockedUsers.includes(m.user));
  // Swipe/back closes an open sheet or confirm first; only then does the
  // app-level handler leave the live room.
  useEffect(() => {
    const onSwipeBack = (e: Event) => {
      if (quickAddOpen) {
        setQuickAddOpen(false);
        e.preventDefault();
      } else if (checkoutOpen) {
        setCheckoutOpen(false);
        pendingActionRef.current = null;
        e.preventDefault();
      } else if (storeOpen) {
        setStoreOpen(false);
        e.preventDefault();
      } else if (endConfirm || cancelConfirm) {
        setEndConfirm(false);
        setCancelConfirm(false);
        e.preventDefault();
      } else if (selectedMsg) {
        setSelectedMsg(null);
        e.preventDefault();
      }
    };
    window.addEventListener('bidlive-swipe-back', onSwipeBack);
    return () => window.removeEventListener('bidlive-swipe-back', onSwipeBack);
  }, [quickAddOpen, checkoutOpen, storeOpen, endConfirm, cancelConfirm, selectedMsg]);

  return (
    <main className="room">
      <button className="linkbtn back" onClick={props.onBack}>← All shows</button>

      <div className="room-grid">
        <section className={'stage stage-mode-' + stageMode + (!isOwner ? ' buyer-dock-mode' : '')} style={{ background: `linear-gradient(160deg, hsl(${room.hue} 75% 32%), hsl(${(room.hue + 70) % 360} 80% 14%))` }}>
          <div className="stage-bg" aria-hidden>
            <LotMedia lot={lot} variant="stage" />
          </div>
          <div className="stage-head">
            <div className="stage-head-left">
              <button type="button" className="seller-chip" onClick={() => { if (isOwner) { props.onViewShop?.(); } else { setSellerSheetOpen(true); setSheetAction(null); setSheetMsg(''); } }} aria-label={isOwner ? 'View your seller profile' : `View seller profile for ${room.seller}`}>
                <span className="avatar" aria-hidden>{room.seller.slice(0, 1)}</span>
                <span className="stage-head-meta">
                  <strong>{room.seller}</strong>
                  <span>★ {room.rating.toFixed(1)} · 🚚 {'<1d'}</span>
                </span>
              </button>
              {!isOwner && (
                <button className={'btn small' + (props.following ? ' ghost' : ' primary')} onClick={props.onFollow}>
                  {props.following ? 'Following' : 'Follow'}
                </button>
              )}
            </div>
            <div className="stage-head-right">
              <button className="head-pill-btn" aria-label="Top supporters" onClick={() => props.notify('👑 Top supporters get a shout-out in chat!')}>👑</button>
              <span className="viewers-pill"><span className="viewers-dot" />{viewerCount >= 1000 ? `${(viewerCount / 1000).toFixed(1).replace(/\.0$/, '')}K` : viewerCount.toLocaleString()}</span>
              <button className="head-pill-btn" aria-label="Back to all shows" onClick={props.onBack}>⌄</button>
            </div>
          </div>
          {!isOwner && !lot.sold && lot.listingType === 'auction' && lot.backendStatus !== 'live' && (
            <div className="waiting-host-banner" role="status">
              <span>Waiting for Host…</span>
              <button type="button" className="btn yellow full" onClick={() => { try { void navigator.clipboard?.writeText(window.location.href); } catch { /* ignore */ } props.notify('🔗 Show link copied — share it with friends!'); }}>↗ Share Show</button>
            </div>
          )}
          <Suspense fallback={null}>
            <LiveKitStage
              streamId={room.backendId}
              authToken={props.token}
              isPublisher={isOwner}
              cameraFirst={camPublish}
              facingMode={(() => { try { return sessionStorage.getItem('bidlive-camera-facing') === 'environment' ? 'environment' : 'user'; } catch { return 'user'; } })()}
              enabled={!showReallyEnded && (!isOwner || camPublish)}
              apiUrl={API_URL}
              title={lot.title}
              fallback={null}
            />
          </Suspense>
          {isOwner && stageMode === 'image' && !showReallyEnded && (
            camPublish ? (
              <button type="button" className="btn ghost camera-on-cta" onClick={() => setStageMode('camera')}>
                ⛶ Camera fullscreen
              </button>
            ) : (
              <button type="button" className="btn yellow camera-on-cta" onClick={() => setCamPublish(true)}>
                🎥 Turn camera ON
              </button>
            )
          )}
          {lot.backendStatus === 'live' && !lot.sold && (
            <>
              <div className="watch-earn" aria-hidden>
                <span className="earn-icon">💛</span>
                <span className="earn-text">
                  <strong>Watch to earn</strong>
                  <small>{remainingSec !== null ? fmtTime(Math.ceil(remainingSec)) : '00:50'}</small>
                </span>
                <span className="earn-bar"><span style={{ width: `${Math.min(100, ((remainingSec ?? 30) / 30) * 100)}%` }} /></span>
              </div>
              <button className="giveaway-card" onClick={() => props.notify('🎁 Giveaway entries open during the auction — every bid is an entry!')}>
                <strong>🎁 Giveaway</strong>
                <small>{room.lots.reduce((n, l) => n + l.bids.length, 0)} Entries</small>
              </button>
            </>
          )}
          <strong className="stage-lot">{lot.title}</strong>
          <span className="stage-detail">{lot.detail}</span>
        <section className="chat-panel">
          <h3>Chat{!chatEnabled ? ' (off)' : slowMode ? ' (slow mode)' : ''}</h3>
          {isOwner && selectedMsg && (
            <div className="chat-mod-bar" role="group" aria-label="Moderate selected message">
              <span className="muted small">Moderate: {selectedMsg.split('|')[0]}</span>
              <button type="button" className="btn ghost small" onClick={() => { setHiddenMsgs((p) => [...p, selectedMsg]); setSelectedMsg(null); }}>Hide message</button>
              <button type="button" className="btn ghost small" onClick={() => { setMutedUsers((p) => [...new Set([...p, selectedMsg.split('|')[0]])]); setSelectedMsg(null); }}>Mute user</button>
              <button type="button" className="btn ghost small" onClick={() => setSelectedMsg(null)}>Cancel</button>
            </div>
          )}
          {isOwner && (hiddenMsgs.length > 0 || mutedUsers.length > 0) && (
            <p className="muted small">{hiddenMsgs.length} hidden · {mutedUsers.length} muted (this device) <button type="button" className="linkbtn" onClick={() => { setHiddenMsgs([]); setMutedUsers([]); }}>Reset</button></p>
          )}
          {!chatEnabled && <p className="winning">💬 Chat is turned off by the host right now.</p>}
          <div className="chat" ref={chatRef} aria-live="polite">
            {visibleChat.map((m, i) => (
              <div
                key={i}
                className={'chat-msg' + (m.user === 'System' ? ' sys' : '') + (m.user === 'Product Assistant' ? ' assistant' : '') + (isOwner && selectedMsg === msgKey(m) ? ' selected' : '')}
                onClick={isOwner ? () => setSelectedMsg(msgKey(m)) : undefined}
                title={isOwner ? 'Tap to moderate this message' : undefined}
              >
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
              disabled={!chatEnabled && !isOwner}
              placeholder={!chatEnabled && !isOwner ? 'Chat is off' : props.user ? 'Say something nice…' : 'Log in to chat'}
              aria-label="Chat message"
            />
            <button className="btn primary" type="submit" disabled={!chatEnabled && !isOwner}>Send</button>
          </form>
        </section>
          {!isOwner && (
            <div className="buyer-bid-dock" aria-label="Bid controls">
              <p className="dock-banner" role="status">
                <span className="viewers-dot" aria-hidden />
                {lot.sold
                  ? `🎉 Sold to @${lot.bids[0]?.user ?? 'the winner'} for ${fmt(lot.currentBid)}`
                  : lot.bids[0] && lot.backendStatus === 'live'
                    ? `${lot.bids[0].user} is winning!`
                    : lot.listingType === 'giveaway'
                      ? '🎁 FREE Giveaway — winner pays £0'
                      : lot.backendStatus === 'live' && lot.suddenDeath
                        ? '⚡ Sudden Death — timer will not extend'
                        : '🔴 Live auction'}
              </p>
              <div className="dock-product">
                <span className="dock-thumb" aria-hidden><LotMedia lot={lot} variant="cover" /></span>
                <span className="dock-meta">
                  <strong className="dock-title">{lot.title}{lot.lotNumber ? <span className="lot-badge">Lot #{lot.lotNumber} of {lot.lotTotal}</span> : null}</strong>
                  <small>{lot.condition || lot.category || ''}{lot.listingType === 'buy_now' ? ` · ${lot.stock ?? 0} left` : ''}</small>
                  {lot.detail && <small className="dock-desc">{lot.detail}</small>}
                </span>
                <span className="dock-price">
                  <strong>{fmt(lot.listingType === 'buy_now' ? buyPriceFor(lot) : lot.currentBid)}</strong>
                  <small className={'dock-countdown' + (!lot.sold && remainingSec !== null && remainingSec <= 5 ? ' urgent' : '')}>
                    {lot.sold ? 'Sold' : remainingSec !== null ? `🕐 ${fmtTime(Math.ceil(remainingSec))}` : lot.listingType === 'buy_now' ? 'Buy It Now' : (lot.backendStatus ?? '').toUpperCase()}
                  </small>
                </span>
              </div>
              {lot.sold ? (
                <p className="dock-waiting">Awaiting Next Item</p>
              ) : lot.listingType === 'giveaway' ? (
                giveawayState?.productId === lot.backendId ? (
                  <button type="button" className="btn yellow big full" disabled={enteredGiveaways.includes(String(lot.backendId))} onClick={() => lot.backendId !== undefined && handleGiveawayEnter(lot.backendId)}>
                    {enteredGiveaways.includes(String(lot.backendId)) ? 'Entered ✓ — good luck!' : `🎁 Enter giveaway · ${giveawayState!.entrants} in`}
                  </button>
                ) : (
                  <p className="dock-waiting">Giveaway opens soon…</p>
                )
              ) : lot.listingType === 'buy_now' ? (
                <>
                  {lot.acceptOffers && offerDraft?.productId === lot.backendId && (
                    <div className="dock-custom-row">
                      <input type="number" min="1" value={offerDraft!.amount} onChange={(e) => setOfferDraft({ productId: lot.backendId!, amount: e.target.value })} placeholder={`Offer under ${fmt(buyPriceFor(lot))}`} aria-label="Offer amount in pounds" />
                      <button type="button" className="btn ghost" onClick={() => handleMakeOffer(lot)}>Send offer</button>
                    </div>
                  )}
                  <div className="dock-actions">
                    {lot.acceptOffers && (
                      <button type="button" className="btn ghost dock-custom-btn" onClick={() => setOfferDraft(offerDraft?.productId === lot.backendId ? null : { productId: lot.backendId!, amount: '' })}>Make Offer</button>
                    )}
                    <button type="button" className="btn yellow big dock-bid-btn" disabled={(lot.stock ?? 0) <= 0} onClick={() => handleBuyNowItem(lot)}>
                      {(lot.stock ?? 0) <= 0 ? 'Sold out' : `Buy Now · ${fmt(buyPriceFor(lot))}`}
                    </button>
                  </div>
                </>
              ) : lot.backendStatus === 'live' || lot.allowPreBids ? (
                <>
                  {customBidOpen && (
                    <div className="dock-custom-row">
                      <input type="number" min={minBid} value={customBid} onChange={(e) => setCustomBid(e.target.value)} placeholder={`£${minBid}+`} aria-label="Custom bid in pounds" />
                      <button type="button" className="btn ghost" onClick={() => handleBid(customBid ? Number(customBid) : undefined)}>Place bid</button>
                    </div>
                  )}
                  <div className="dock-actions">
                    <button type="button" className="btn ghost dock-custom-btn" onClick={() => setCustomBidOpen((v) => !v)}>Custom</button>
                    <button type="button" className="btn yellow big dock-bid-btn" disabled={iAmWinning} onClick={() => handleBid()}>
                      {iAmWinning ? '🏆 Winning' : `Bid ${fmt(minBid)} >>`}
                    </button>
                  </div>
                  {lot.buyNow && (
                    <button type="button" className="btn ghost full dock-buynow" onClick={handleBuyNow}>Buy Now · {fmt(buyPriceFor(lot))}</button>
                  )}
                </>
              ) : (
                <p className="dock-waiting">Waiting for host to start…</p>
              )}
            </div>
          )}
          {winnerBanner && (
            <div className="winner-center" key={winnerBanner.key} role="status" aria-live="assertive">
              <span className="winner-avatar" aria-hidden>{(winnerBanner.user || '?').slice(0, 1).toLowerCase()}</span>
              <strong className="winner-name">{winnerBanner.user}</strong>
              <span className="winner-sub">Won the auction!</span>
            </div>
          )}
          {sellerSheetOpen && (
            <div className="seller-sheet-backdrop" onClick={() => setSellerSheetOpen(false)}>
              <div className="seller-sheet" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-label="Seller profile">
                <span className="sheet-handle" aria-hidden />
                <div className="seller-sheet-head">
                  <span className="avatar lg seller-sheet-avatar" aria-hidden>{room.seller.slice(0, 1)}</span>
                  <div className="seller-sheet-meta">
                    <strong>{room.seller}</strong>
                    <span>★ {room.rating.toFixed(1)} · {room.handle}</span>
                  </div>
                  <button type="button" className={'btn small' + (props.following ? ' ghost' : ' yellow')} onClick={props.onFollow}>
                    {props.following ? 'Following' : '👤+ Follow'}
                  </button>
                </div>
                <div className="seller-stats">
                  <div className="seller-stat"><span aria-hidden>★</span><strong>{room.rating.toFixed(1)}</strong><small>{ordersCount} Reviews</small></div>
                  <div className="seller-stat"><span aria-hidden>🚚</span><strong>{'<1d'}</strong><small>Avg Ship Time</small></div>
                  <div className="seller-stat"><span aria-hidden>🏷️</span><strong>{room.lots.filter((l) => l.sold).length}</strong><small>Sold</small></div>
                </div>
                <button type="button" className="seller-sheet-row" onClick={() => setSheetAction(sheetAction === 'tip' ? null : 'tip')}>
                  <span className="acct-icon" aria-hidden>💸</span><span>Tip or Boost</span><span className="acct-chev" aria-hidden>›</span>
                </button>
                {sheetAction === 'tip' && (
                  isOwner ? <p className="acct-note">This is your own shop — tips from viewers appear in your show stats.</p> : (
                    <div className="dock-row seller-tip-row">
                      {[1, 3, 5, 10].map((a) => (
                        <button key={a} type="button" className="btn ghost small" onClick={() => handleTip(a)}>£{a}</button>
                      ))}
                    </div>
                  )
                )}
                <button type="button" className="seller-sheet-row" onClick={() => { setSellerSheetOpen(false); props.onViewShop?.(); }}>
                  <span className="acct-icon" aria-hidden>👤</span><span>View Profile</span><span className="acct-chev" aria-hidden>›</span>
                </button>
                <button type="button" className="seller-sheet-row" onClick={() => {
                  if (isOwner) { setSheetMsg('This is your own shop — buyers can message you from their side.'); return; }
                  if (!props.user) { setSellerSheetOpen(false); props.notify('Log in to message the seller.'); return; }
                  if (room.backendSellerId === undefined) { setSheetMsg('Messaging is unavailable in this room.'); return; }
                  setSellerSheetOpen(false);
                  setDmOpen(true);
                }}>
                  <span className="acct-icon" aria-hidden>💬</span><span>Message</span><span className="acct-chev" aria-hidden>›</span>
                </button>
                <button type="button" className="seller-sheet-row" onClick={() => { setSellerSheetOpen(false); setChatText(`@${room.seller} `); window.setTimeout(() => document.querySelector<HTMLTextAreaElement | HTMLInputElement>('.chat-form input')?.focus(), 60); }}>
                  <span className="acct-icon" aria-hidden>💭</span><span>Mention in Chat</span><span className="acct-chev" aria-hidden>›</span>
                </button>
                <button type="button" className="seller-sheet-row" onClick={() => setSheetAction(sheetAction === 'block' ? null : 'block')}>
                  <span className="acct-icon" aria-hidden>🚫</span><span>Block</span><span className="acct-chev" aria-hidden>›</span>
                </button>
                {sheetAction === 'block' && (
                  blockedUsers.includes(room.seller) ? <p className="acct-ok">🚫 {room.seller} is blocked — their messages are hidden in this room.</p> : (
                    <div className="seller-sheet-form">
                      <p className="acct-note">Block {room.seller}? Their messages will be hidden for you in this room.</p>
                      <div className="acct-btn-row">
                        <button type="button" className="btn yellow small" onClick={() => { setBlockedUsers((prev) => [...new Set([...prev, room.seller, room.handle.replace(/^@/, '')])]); setSheetMsg(`Blocked ${room.seller}.`); }}>Yes, block</button>
                        <button type="button" className="btn ghost small" onClick={() => setSheetAction(null)}>Cancel</button>
                      </div>
                    </div>
                  )
                )}
                <button type="button" className="seller-sheet-row" onClick={() => setSheetAction(sheetAction === 'report' ? null : 'report')}>
                  <span className="acct-icon" aria-hidden>⚠️</span><span>Report</span><span className="acct-chev" aria-hidden>›</span>
                </button>
                {sheetAction === 'report' && (
                  <form className="seller-sheet-form" onSubmit={(e) => {
                    e.preventDefault();
                    if (!sheetReportText.trim()) return;
                    try {
                      const prev = JSON.parse(localStorage.getItem('bidlive-user-reports') || '[]');
                      localStorage.setItem('bidlive-user-reports', JSON.stringify([...prev, { text: `Seller ${room.seller} (${room.handle}): ${sheetReportText.trim()}`, at: new Date().toISOString() }]));
                    } catch { /* ignore */ }
                    setSheetReportText('');
                    setSheetMsg('Report sent — thank you, our team will review it.');
                  }}>
                    <textarea value={sheetReportText} onChange={(e) => setSheetReportText(e.target.value)} rows={3} placeholder="Tell us what happened…" aria-label="Report details" />
                    <button className="btn yellow small" type="submit" disabled={!sheetReportText.trim()}>Send report</button>
                  </form>
                )}
                {sheetMsg && <p className="acct-ok seller-sheet-msg">{sheetMsg}</p>}
              </div>
            </div>
          )}
          {dmOpen && room.backendSellerId !== undefined && (
            <DmScreen
              token={props.token}
              meId={props.user?.id}
              otherUserId={room.backendSellerId}
              username={room.handle.replace(/^@/, '')}
              displayName={room.seller}
              onClose={() => setDmOpen(false)}
              onViewProfile={() => { setDmOpen(false); if (isOwner) props.onViewShop?.(); else setSellerSheetOpen(true); }}
            />
          )}
          <div className="right-rail">
            <button
              type="button"
              className="rail-btn"
              onClick={() => {
                try { void navigator.clipboard?.writeText(window.location.href); } catch { /* ignore */ }
                props.notify('🔗 Show link copied — share it with friends!');
              }}
              aria-label="Share"
            >
              <span className="rail-icon" aria-hidden>↗</span>
              <span className="rail-badge">{viewerCount >= 1000 ? `${(viewerCount / 1000).toFixed(1).replace(/\.0$/, '')}K` : viewerCount}</span>
              <span>Share</span>
            </button>
            <button type="button" className="rail-btn" onClick={() => props.notify('🗒️ Notes are not available in this demo yet.')} aria-label="Notes">
              <span className="rail-icon" aria-hidden>🗒️</span><span>Notes</span>
            </button>
            <button type="button" className="rail-btn" onClick={() => props.notify('👛 Wallet: winnings are charged to your saved card in Activity → Purchases.')} aria-label="Wallet">
              <span className="rail-icon" aria-hidden>👛</span><span>Wallet</span>
            </button>
            <button type="button" className="rail-btn" onClick={() => setStoreOpen(true)} aria-label="Shop">
              <span className="rail-thumb" aria-hidden><LotMedia lot={lot} variant="cover" /></span>
              <span className="rail-badge">{room.lots.length}</span>
              <span>Shop</span>
            </button>
            <button type="button" className="rail-btn rail-heart" onClick={() => handleChat('❤️')} aria-label="Send heart">
              <span className="rail-icon" aria-hidden>❤️</span>
            </button>
          </div>
          <div className="stage-upnext">
            {room.lots.map((l, i) => (
              <span key={l.id} className={'mini-lot' + (i === room.lotIndex ? ' current' : '') + (l.sold ? ' sold' : '')}>
                {l.emoji} {l.sold ? 'Sold' : i === room.lotIndex ? (l.backendId !== undefined ? `${fmt(l.currentBid)} · ${remainingSec !== null ? fmtTime(Math.ceil(remainingSec)) : (l.backendStatus ?? '').toUpperCase()}` : `${fmt(l.currentBid)} · ${fmtTime(l.endsInSec)}`) : 'Up next'}
              </span>
            ))}
          </div>
          {isOwner && room.backendId !== undefined && (
            <div className="sticky-lot-bar" aria-label="Up next lot controls">
              <span className="sticky-lot-label">
                {barLot ? barLot.title : 'No lots queued'}
                {barLot?.lotNumber ? <span className="lot-badge">Lot #{barLot.lotNumber} of {barLot.lotTotal}</span> : null}
              </span>
              {barLot && <span className="sticky-lot-meta">{fmt(barLot.currentBid)} · {durationSel}s{suddenSel ? ' · ⚡ Sudden Death' : ` · +${extSel}s ext`}</span>}
              {barLot && barLot.backendStatus === 'live' && !barLot.sold ? (
                <span className="live-pill">● LIVE {remainingSec !== null ? fmtTime(Math.ceil(remainingSec)) : ''}</span>
              ) : barLot && barLot.listingType === 'auction' && !barLot.sold ? (
                <button type="button" className="btn yellow small" onClick={handleBarStart}>▶ Start Auction</button>
              ) : null}
              <button type="button" className="iconbtn sticky-gear" aria-label="Auction settings" onClick={() => document.querySelector('.seller-dock')?.scrollIntoView({ behavior: 'smooth', block: 'center' })}>⚙️</button>
              <button type="button" className="btn ghost small" onClick={() => setQuickAddOpen(true)}>＋ Quick Add</button>
            </div>
          )}
        </section>

        <aside className={'room-side' + (!isOwner ? ' buyer-hidden-side' : '')}>
          <div className="room-seller">
            <span className="avatar" aria-hidden>{room.seller.slice(0, 1)}</span>
            <div>
              {props.onViewShop ? (
                <button type="button" className="seller-name-link" onClick={props.onViewShop}>{room.seller}</button>
              ) : (
                <strong>{room.seller}</strong>
              )}
              <span className="muted small block">{room.handle} · ★ {room.rating} · {room.followers} followers</span>
            </div>
            <button className={'btn small' + (props.following ? ' ghost' : ' primary')} onClick={props.onFollow}>
              {props.following ? 'Following' : 'Follow'}
            </button>
          </div>
          <p className="room-title">{room.title}</p>

          <div className="live-stats" aria-label="Live show stats">
            <span>👁 {viewerCount.toLocaleString()} watching</span>
            <span>⏱ {room.startedAt ? fmtTime(elapsedSec) : '—'}</span>
            <span>💰 {fmt(salesTotal)} sales</span>
            <span>🧾 {ordersCount} orders</span>
            {isOwner && <span>💛 {fmt(tipsTotal)} tips</span>}
          </div>
          {giveawayState && (
            <p className="winning giveaway-live" role="status">
              🎁 Giveaway live — {Math.max(0, Math.ceil((giveawayState.endsAtMs - nowTick) / 1000))}s left · {giveawayState.entrants} entered
              {!isOwner && (
                <button type="button" className="btn yellow small" disabled={enteredGiveaways.includes(String(giveawayState.productId))} onClick={() => handleGiveawayEnter(giveawayState.productId)}>
                  {enteredGiveaways.includes(String(giveawayState.productId)) ? 'Entered ✓' : 'Enter giveaway'}
                </button>
              )}
              {isOwner && <button type="button" className="btn ghost small" onClick={() => handleGiveawayCancel(giveawayState.productId)}>Cancel giveaway</button>}
            </p>
          )}

          <div className="bid-box">
            <div className="bid-head">
              <span className="bid-thumb" aria-hidden><LotMedia lot={lot} variant="cover" /></span>
              <div>
                <span className="muted small">{lot.listingType === 'buy_now' ? 'Buy It Now price' : lot.backendStatus === 'pinned' ? 'Starting price' : 'Current bid'}</span>
                <strong className="bid-amount">{fmt(lot.listingType === 'buy_now' ? buyPriceFor(lot) : lot.currentBid)}</strong>
                {lot.lotNumber ? <span className="lot-badge block">Lot #{lot.lotNumber} of {lot.lotTotal}</span> : null}
                <span className="muted small block">{lot.bids[0] ? `by ${lot.bids[0].user}` : 'No bids yet'}</span>
              </div>
              <div className={'countdown' + (!lot.sold && remainingSec !== null && remainingSec <= 5 ? ' urgent' : '')}>
                {lot.sold ? 'SOLD' : remainingSec !== null ? fmtTime(Math.ceil(remainingSec)) : lot.backendStatus === 'pinned' ? '—' : lot.backendId !== undefined ? (lot.backendStatus ?? '').toUpperCase() : fmtTime(lot.endsInSec)}
              </div>
            </div>

            {lot.backendStatus === 'live' && lot.suddenDeath && !lot.sold && <p className="sudden-badge">⚡ Sudden Death — timer will not extend</p>}
            {iAmWinning && !lot.sold && <p className="winning">🏆 You're the high bidder!</p>}
            {lot.sold && <p className="winning">🎉 Sold to {lot.bids[0]?.user} for {fmt(lot.currentBid)}</p>}

            {isOwner && lot.backendId !== undefined && (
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
                      onClick={() => { setStageMode('camera'); setCamPublish(true); }}
                    >
                      🎥 My camera — preview first
                    </button>
                  </div>
                  {stageMode === 'camera' && (
                    <span className="muted small block">
                      Check yourself in the camera preview above, then start the auction below.
                    </span>
                  )}
                  {stageMode === 'image' && camPublish && (
                    <span className="muted small block">
                      Your face stays in a small window over the product — buyers see both.
                    </span>
                  )}
                </div>
                <div className="seller-dock">
                  <div className="dock-row">
                    <span className="muted small">Duration</span>
                    {([10, 15, 30, 60] as const).map((d) => (
                      <button
                        key={d}
                        type="button"
                        className={'duration-chip' + (durationSel === d ? ' active' : '')}
                        onClick={() => setDurationSel(d)}
                      >
                        {d}s
                      </button>
                    ))}
                    <input
                      type="number"
                      min="5"
                      value={[10, 15, 30, 60].includes(durationSel) ? '' : durationSel}
                      onChange={(e) => { const v = Math.max(5, Number(e.target.value) || 5); setDurationSel(v); }}
                      placeholder="Custom s"
                      aria-label="Custom auction duration in seconds"
                      style={{ width: 82 }}
                    />
                  </div>
                  <div className="dock-row">
                    <span className="muted small">Counter-bid extension</span>
                    {[0, 5, 10, 15, 30].map((d) => (
                      <button key={d} type="button" className={'duration-chip' + (extSel === d ? ' active' : '')} onClick={() => setExtSel(d)}>{d === 0 ? 'Off' : `${d}s`}</button>
                    ))}
                    <span className="muted small">in final 10s</span>
                  </div>
                  <label className="check dock-check">
                    <input type="checkbox" checked={suddenSel} disabled={lot.backendStatus === 'live'} onChange={(e) => setSuddenSel(e.target.checked)} />
                    ⚡ Sudden Death (timer never extends)
                  </label>
                  <label className="check dock-check">
                    <input type="checkbox" checked={simOn} onChange={(e) => setSimOn(e.target.checked)} />
                    🎭 Simulate viewers/bids (local test mode)
                  </label>
                  {!lot.sold && lot.backendStatus !== 'unsold' ? (
                    newProto ? (
                      <>
                        <button className="btn ghost full" onClick={() => handlePinItem(lot.backendId!)} disabled={lot.backendStatus === 'pinned' || lot.backendStatus === 'live'}>
                          📌 Pin to Screen
                        </button>
                        <button className="btn yellow full" onClick={handleStartAuction} disabled={lot.listingType === 'buy_now'}>
                          {lot.backendStatus === 'live' ? `↻ Restart · ${durationSel}s` : '▶ Start Auction'}
                        </button>
                      </>
                    ) : (
                      <button className="btn yellow full" onClick={handleStartAuction} disabled={lot.listingType === 'buy_now'}>
                        {lot.backendStatus === 'live' ? `↻ Restart countdown · ${durationSel}s` : `▶ Start auction · ${durationSel}s`}
                      </button>
                    )
                  ) : (
                    <button className="btn yellow full" onClick={handleNextItem}>⏭ Next Item</button>
                  )}
                  {lot.listingType === 'buy_now' && (
                    <p className="muted small">Buy It Now item — buyers purchase instantly at {fmt(buyPriceFor(lot))} while you're live. Stock left: {lot.stock ?? 0}</p>
                  )}
                  {lot.backendStatus === 'live' && !lot.sold && (
                    <button type="button" className="btn ghost full danger" onClick={handleCancelAuction}>
                      {cancelConfirm ? '⚠️ Confirm — cancel auction (bids discarded, back to queue)' : '✕ Cancel auction'}
                    </button>
                  )}
                  {lot.listingType === 'buy_now' && lot.buyNow !== undefined && !lot.sold && (
                    <div className="flash-controls">
                      <strong className="small">⚡ Flash sale</strong>
                      {flashActiveFor(lot) ? (
                        <>
                          <p className="muted small">Flash price {fmt(lot.flashPrice!)} · ends in {Math.max(0, Math.ceil((Date.parse(lot.flashEndsAt!) - nowTick) / 1000))}s</p>
                          <button type="button" className="btn ghost full" onClick={() => handleFlashStop(lot)}>Stop flash sale</button>
                        </>
                      ) : (
                        <div className="dock-row">
                          <input type="number" min="1" value={flashPriceInput} onChange={(e) => setFlashPriceInput(e.target.value)} placeholder={`Flash £ (now ${fmt(lot.buyNow)})`} aria-label="Flash sale price" style={{ width: 120 }} />
                          {[60, 300, 600].map((d) => (
                            <button key={d} type="button" className={'duration-chip' + (flashDurSel === d ? ' active' : '')} onClick={() => setFlashDurSel(d)}>{d / 60}m</button>
                          ))}
                          <button type="button" className="btn yellow small" onClick={() => handleFlashStart(lot)}>Start flash</button>
                        </div>
                      )}
                    </div>
                  )}
                  {lot.listingType === 'giveaway' && !lot.sold && (
                    <div className="flash-controls">
                      <strong className="small">🎁 Giveaway</strong>
                      {giveawayState?.productId === lot.backendId ? (
                        <p className="muted small">Running — {giveawayState.entrants} entered · {Math.max(0, Math.ceil((giveawayState.endsAtMs - nowTick) / 1000))}s left</p>
                      ) : (
                        <div className="dock-row">
                          <span className="muted small">Entry timer</span>
                          {[10, 30, 60, 120].map((d) => (
                            <button key={d} type="button" className={'duration-chip' + (giveawayDurSel === d ? ' active' : '')} onClick={() => setGiveawayDurSel(d)}>{d}s</button>
                          ))}
                          <button type="button" className="btn yellow small" onClick={() => lot.backendId !== undefined && handleGiveawayStart(lot.backendId)}>🎉 Start giveaway</button>
                        </div>
                      )}
                    </div>
                  )}
                  <div className="dock-row">
                    <button type="button" className={'btn small' + (chatEnabled ? ' ghost' : ' primary')} onClick={() => handleChatToggle(!chatEnabled)}>{chatEnabled ? '💬 Chat ON' : '💬 Chat OFF'}</button>
                    <button type="button" className={'btn small' + (slowMode ? ' primary' : ' ghost')} onClick={() => handleSlowMode(!slowMode)}>{slowMode ? '🐢 Slow mode ON' : '🐢 Slow mode'}</button>
                  </div>
                  <button type="button" className="btn ghost full danger" onClick={handleEndShow}>
                    {endConfirm ? '⚠️ Confirm — End Show (running auction is cancelled, no winner)' : '⏹ End Show'}
                  </button>
                </div>
              </>
            )}
            {!lot.sold && lot.listingType === 'giveaway' ? (
              <div className="buy-now-box">
                <p className="winning">🎁 FREE Giveaway — winner pays £0 (seller-covered)</p>
                {isOwner ? (
                  giveawayState?.productId === lot.backendId ? (
                    <p className="muted small">{giveawayState!.entrants} entered · {Math.max(0, Math.ceil((giveawayState!.endsAtMs - nowTick) / 1000))}s left — winner picked automatically.</p>
                  ) : (
                    <button className="btn yellow big full" disabled={lot.backendId === undefined} onClick={() => lot.backendId !== undefined && handleGiveawayStart(lot.backendId)}>🎉 Start giveaway ({giveawayDurSel}s)</button>
                  )
                ) : giveawayState?.productId === lot.backendId ? (
                  <button className="btn yellow big full" disabled={enteredGiveaways.includes(String(lot.backendId))} onClick={() => lot.backendId !== undefined && handleGiveawayEnter(lot.backendId)}>
                    {enteredGiveaways.includes(String(lot.backendId)) ? 'Entered ✓ — good luck!' : `Enter giveaway · ${giveawayState!.entrants} in`}
                  </button>
                ) : (
                  <p className="winning">Giveaway opens soon — the host starts the entry timer.</p>
                )}
              </div>
            ) : !lot.sold && lot.listingType === 'buy_now' ? (
              <div className="buy-now-box">
                <p className="winning">
                  🛍️ Buy It Now · {flashActiveFor(lot) ? <><s>{fmt(lot.buyNow ?? lot.currentBid)}</s> <strong>{fmt(lot.flashPrice!)}</strong> ⚡ Flash {Math.max(0, Math.ceil((Date.parse(lot.flashEndsAt!) - nowTick) / 1000))}s left</> : fmt(lot.buyNow ?? lot.currentBid)} · {lot.stock ?? 0} left
                </p>
                {!isOwner && (
                  <>
                    <button className="btn yellow big full" disabled={(lot.stock ?? 0) <= 0} onClick={() => handleBuyNowItem(lot)}>
                      {(lot.stock ?? 0) <= 0 ? 'Sold out' : `Buy Now · ${fmt(buyPriceFor(lot))}`}
                    </button>
                    {lot.acceptOffers && (lot.stock ?? 0) > 0 && (
                      <div className="offer-controls">
                        <div className="bid-custom">
                          <input
                            type="number"
                            min="1"
                            value={offerDraft?.productId === lot.backendId ? offerDraft!.amount : ''}
                            onChange={(e) => setOfferDraft({ productId: lot.backendId!, amount: e.target.value })}
                            placeholder={`Offer under ${fmt(buyPriceFor(lot))}`}
                            aria-label="Offer amount in pounds"
                          />
                          <button className="btn ghost" onClick={() => handleMakeOffer(lot)}>Make Offer</button>
                        </div>
                        <p className="muted small">The seller accepts or declines your offer in this room.</p>
                      </div>
                    )}
                  </>
                )}
                {isOwner && <p className="muted small">You can't buy your own item. Buyers see the live price above.</p>}
              </div>
            ) : !lot.sold && (
              lot.backendId !== undefined && lot.backendStatus !== 'live' ? (
                isOwner ? (
                  <p className="winning">{lot.backendStatus === 'pinned' ? 'Item pinned — buyers can see it now. Press Start Auction when ready.' : 'Pin this lot to showcase it, then start the auction.'} You can't bid on your own item.</p>
                ) : lot.allowPreBids ? (
                  <>
                    <p className="winning">🎯 Pre-bids open — bidding now sets the starting price when the auction starts.</p>
                    <button className="btn primary big full" disabled={iAmWinning} onClick={() => handleBid()}>
                      {iAmWinning ? '🏆 Your pre-bid is highest' : `Pre-bid ${fmt(minBid)}`}
                    </button>
                    <div className="bid-custom">
                      <input type="number" min={minBid} value={customBid} onChange={(e) => setCustomBid(e.target.value)} placeholder={`£${minBid}+`} aria-label="Custom pre-bid in pounds" />
                      <button className="btn ghost" onClick={() => handleBid(customBid ? Number(customBid) : undefined)}>Place pre-bid</button>
                    </div>
                  </>
                ) : (
                  <p className="winning">Waiting for host to start…</p>
                )
              ) : isOwner ? (
                <p className="winning">This is your item — sit back and watch the bids come in 👀</p>
              ) : (
                <>
                  <button className="btn primary big full" disabled={iAmWinning} onClick={() => handleBid()}>
                    {iAmWinning ? '🏆 Winning' : `Bid ${fmt(minBid)}`}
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
                      Buy Now · {fmt(buyPriceFor(lot))}
                    </button>
                  )}
                  <p className="muted small">{lot.suddenDeath ? '⚡ Sudden Death: the timer never extends — highest bid when it hits 00:00 wins.' : 'Bids in the final 10 seconds extend the timer by 5s. The winner is charged to their saved card automatically.'}</p>
                </>
              )
            )}
            {showEnded && (
              <button className="btn primary full" onClick={props.onBack}>← Back to all shows</button>
            )}
            <button className="btn ghost full" onClick={() => setStoreOpen(true)}>🛍️ Show Store</button>
          </div>

          <div className="tabs">
            <button className={tab === 'bids' ? 'active' : ''} onClick={() => setTab('bids')}>Bid history</button>
            <button className={tab === 'lots' ? 'active' : ''} onClick={() => setTab('lots')}>Show Queue</button>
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
            <>
            {isOwner && room.backendId !== undefined && (
              <form className="add-lot-form" onSubmit={handleAddLot}>
                <strong className="small">Add to queue</strong>
                <input value={newLotTitle} onChange={(e) => setNewLotTitle(e.target.value)} placeholder="Lot title" aria-label="New lot title" required />
                <div className="dock-row">
                  <input type="number" min="1" value={newLotPrice} onChange={(e) => setNewLotPrice(e.target.value)} placeholder="£" aria-label="New lot price" style={{ width: 72 }} />
                  <select value={newLotType} onChange={(e) => setNewLotType(e.target.value as 'auction' | 'buy_now')} aria-label="Listing type">
                    <option value="auction">🔨 Auction</option>
                    <option value="buy_now">🛍️ Buy It Now</option>
                  </select>
                  <input type="number" min="1" max="100" value={newLotStock} onChange={(e) => setNewLotStock(e.target.value)} placeholder={newLotType === 'buy_now' ? 'Stock' : 'Qty'} aria-label="Quantity" style={{ width: 64 }} />
                  <button className="btn primary small" type="submit">Add</button>
                </div>
                {newLotType === 'auction' && (
                  <label className="check dock-check">
                    <input type="checkbox" checked={newLotSequential} onChange={(e) => setNewLotSequential(e.target.checked)} />
                    Run as Sequential Numbered Lots (#1, #2, …)
                  </label>
                )}
              </form>
            )}
            <ul className="bid-list">
              {room.lots.map((l, i) => (
                <li key={l.id} className="queue-row">
                  <button className="lot-link" onClick={() => props.onProduct(l)}>
                    {l.emoji} {l.title}{l.lotNumber ? ` · Lot #${l.lotNumber} of ${l.lotTotal}` : ''} — {l.listingType === 'giveaway' ? '🎁 FREE giveaway' : l.listingType === 'buy_now' ? `${fmt(buyPriceFor(l))} · Buy It Now · ${l.stock ?? 0} left` : l.sold ? `sold ${fmt(l.currentBid)}` : fmt(l.currentBid)}
                  </button>
                  {i === room.lotIndex && l.backendStatus === 'live' && <span className="live-dot"> live</span>}
                  {i === room.lotIndex && l.backendStatus === 'pinned' && <span className="live-dot"> 📌 pinned</span>}
                  {isOwner && l.backendId !== undefined && l.listingType === 'auction' && !l.sold && l.backendStatus !== 'sold' && l.backendStatus !== 'unsold' && i !== room.lotIndex && (
                    <button className="btn ghost small" onClick={() => handlePinItem(l.backendId!)} disabled={!newProto}>📌 Pin</button>
                  )}
                </li>
              ))}
            </ul>
            </>
          )}
        </aside>


      </div>

      {storeOpen && (
        <div className="overlay sheet-overlay" role="dialog" aria-modal="true" aria-label="Show Store" onClick={() => setStoreOpen(false)}>
          <div className="store-sheet" onClick={(e) => e.stopPropagation()}>
            <div className="store-head">
              <strong>🛍️ Show Store</strong>
              <button className="iconbtn" onClick={() => setStoreOpen(false)} aria-label="Close store">✕</button>
            </div>
            <div className="store-tabs" role="tablist" aria-label="Store">
              {([['queue', 'Auction Queue'], ['buy', 'Buy It Now'], ['sold', 'Sold'], ['giveaway', 'Giveaway'], ['offers', 'Offers'], ['tips', 'Tips']] as const).map(([key, label]) => (
                <button key={key} role="tab" aria-selected={storeTab === key} className={'store-tab' + (storeTab === key ? ' active' : '')} onClick={() => setStoreTab(key)}>
                  {label}
                </button>
              ))}
            </div>
            <div className="store-body">
              {storeTab === 'queue' && (
                room.lots.filter((l) => l.listingType !== 'buy_now').length === 0
                  ? <p className="muted center">No auction items in this show yet.</p>
                  : room.lots.filter((l) => l.listingType !== 'buy_now').map((l) => (
                    <button key={l.id} className="store-row" onClick={() => { setStoreOpen(false); props.onProduct(l); }}>
                      <span className="lot-emoji" style={{ background: 'var(--soft)' }}>{l.emoji}</span>
                      <span className="store-row-meta">
                        <strong>{l.title}</strong>
                        <span className="muted small">{l.sold ? `Sold ${fmt(l.currentBid)}` : `${fmt(l.currentBid)} · ${(l.backendStatus ?? 'queued').toUpperCase()}`}</span>
                      </span>
                    </button>
                  ))
              )}
              {storeTab === 'buy' && (
                room.lots.filter((l) => l.listingType === 'buy_now').length === 0
                  ? <p className="muted center">No Buy It Now items yet — fixed-price items will appear here.</p>
                  : room.lots.filter((l) => l.listingType === 'buy_now').map((l) => (
                    <div key={l.id} className="store-row">
                      <span className="lot-emoji" style={{ background: 'var(--soft)' }}>{l.emoji}</span>
                      <span className="store-row-meta">
                        <strong>{l.title}</strong>
                        <span className="muted small">{flashActiveFor(l) ? `⚡ ${fmt(l.flashPrice!)} (was ${fmt(l.buyNow ?? l.currentBid)}) · ` : ''}{fmt(buyPriceFor(l))} · {l.stock ?? 0} left{l.acceptOffers ? ' · Offers accepted' : ''}</span>
                      </span>
                      {!isOwner && (
                        <button className="btn yellow small" disabled={(l.stock ?? 0) <= 0} onClick={() => handleBuyNowItem(l)}>
                          {(l.stock ?? 0) <= 0 ? 'Sold out' : 'Buy'}
                        </button>
                      )}
                    </div>
                  ))
              )}
              {storeTab === 'sold' && (
                room.lots.filter((l) => l.sold).length === 0
                  ? <p className="muted center">Nothing sold yet in this show.</p>
                  : room.lots.filter((l) => l.sold).map((l) => (
                    <div key={l.id} className="store-row">
                      <span className="lot-emoji" style={{ background: 'var(--soft)' }}>{l.emoji}</span>
                      <span className="store-row-meta">
                        <strong>{l.title}</strong>
                        <span className="muted small">Sold {fmt(l.currentBid)}{l.bids[0] ? ` to ${l.bids[0].user}` : ''}</span>
                      </span>
                      <span className="paid">✓ Sold</span>
                    </div>
                  ))
              )}
              {storeTab === 'giveaway' && (
                <>
                  {room.lots.filter((l) => l.listingType === 'giveaway').map((l) => (
                    <div key={l.id} className="store-row">
                      <span className="lot-emoji" style={{ background: 'var(--soft)' }}>{l.emoji}</span>
                      <span className="store-row-meta">
                        <strong>🎁 {l.title}</strong>
                        <span className="muted small">{l.sold ? 'Winner picked ✓' : giveawayState?.productId === l.backendId ? `${giveawayState!.entrants} entered · ${Math.max(0, Math.ceil((giveawayState!.endsAtMs - nowTick) / 1000))}s left` : 'FREE · £0 seller-covered'}</span>
                      </span>
                      {isOwner ? (
                        giveawayState?.productId === l.backendId ? (
                          <button className="btn ghost small" onClick={() => l.backendId !== undefined && handleGiveawayCancel(l.backendId)}>Cancel</button>
                        ) : (
                          <button className="btn yellow small" disabled={l.sold || l.backendId === undefined} onClick={() => l.backendId !== undefined && handleGiveawayStart(l.backendId)}>🎉 Start ({giveawayDurSel}s)</button>
                        )
                      ) : (
                        <button className="btn yellow small" disabled={l.sold || giveawayState?.productId !== l.backendId || enteredGiveaways.includes(String(l.backendId))} onClick={() => l.backendId !== undefined && handleGiveawayEnter(l.backendId)}>
                          {l.sold ? 'Done' : giveawayState?.productId === l.backendId ? (enteredGiveaways.includes(String(l.backendId)) ? 'Entered ✓' : 'Enter') : 'Opens soon'}
                        </button>
                      )}
                    </div>
                  ))}
                  {(props.giveawayListings ?? []).filter((l) => !room.lots.some((x) => x.backendId === l.productId)).map((l) => (
                    <div key={l.id} className="store-row">
                      <span className="lot-emoji" style={{ background: 'var(--soft)' }}>{emojiForCategory(l.category)}</span>
                      <span className="store-row-meta">
                        <strong>🎁 {l.title}</strong>
                        <span className="muted small">{l.followersOnly ? 'Followers only · ' : ''}{(l.entrants || []).length} entered</span>
                      </span>
                      {isOwner ? (
                        <button className="btn yellow small" onClick={() => props.onStartGiveaway?.(l)}>🎉 Pick Winner</button>
                      ) : (
                        <button className="btn yellow small" disabled={(l.entrants || []).includes(props.user?.name || '')} onClick={() => props.onEnterGiveaway?.(l)}>
                          {(l.entrants || []).includes(props.user?.name || '') ? 'Entered ✓' : 'Enter'}
                        </button>
                      )}
                    </div>
                  ))}
                </>
              )}
              {storeTab === 'offers' && (
                offers.filter((o) => isOwner || o.buyer_id === props.user?.id).length === 0
                  ? <p className="muted center">No offers yet — buyers can make offers on Buy It Now items that accept offers.</p>
                  : offers.filter((o) => isOwner || o.buyer_id === props.user?.id).map((o) => {
                      const prod = room.lots.find((l) => l.backendId === o.product_id);
                      return (
                        <div key={o.id} className="store-row">
                          <span className="lot-emoji" style={{ background: 'var(--soft)' }}>{prod?.emoji ?? '💬'}</span>
                          <span className="store-row-meta">
                            <strong>{prod?.title ?? `Item #${o.product_id}`}</strong>
                            <span className="muted small">{isOwner ? `by ${o.buyer_username || `user-${o.buyer_id}`} · ` : ''}{fmt(Number(o.amount))} · {o.status}</span>
                          </span>
                          {isOwner && o.status === 'pending' && (
                            <>
                              <button className="btn yellow small" onClick={() => handleOfferDecision(o.id, true)}>Accept</button>
                              <button className="btn ghost small" onClick={() => handleOfferDecision(o.id, false)}>Decline</button>
                            </>
                          )}
                          {!isOwner && o.status === 'pending' && <span className="muted small">Awaiting seller</span>}
                        </div>
                      );
                    })
              )}
              {storeTab === 'tips' && (
                <div className="tips-row">
                  <p className="muted small">Enjoying the show? Send a tip (demo):</p>
                  <div className="dock-row">
                    {[1, 3, 5, 10].map((a) => (
                      <button key={a} type="button" className="btn ghost small" onClick={() => handleTip(a)}>£{a}</button>
                    ))}
                  </div>
                  {isOwner && <p className="muted small">Tips received this show: {fmt(tipsTotal)}</p>}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {quickAddOpen && (
        <div className="overlay sheet-overlay" role="dialog" aria-modal="true" aria-label="Quick Add lot" onClick={() => setQuickAddOpen(false)}>
          <div className="store-sheet checkout-sheet" onClick={(e) => e.stopPropagation()}>
            <div className="store-head">
              <strong>＋ Quick Add — mid-stream batch</strong>
              <button className="iconbtn" onClick={() => setQuickAddOpen(false)} aria-label="Close quick add">✕</button>
            </div>
            <form className="add-lot-form" onSubmit={handleAddLot}>
              <input value={newLotTitle} onChange={(e) => setNewLotTitle(e.target.value)} placeholder="Lot title" aria-label="New lot title" required />
              <div className="dock-row">
                <input type="number" min="1" value={newLotPrice} onChange={(e) => setNewLotPrice(e.target.value)} placeholder="£" aria-label="New lot price" style={{ width: 72 }} />
                <select value={newLotType} onChange={(e) => setNewLotType(e.target.value as 'auction' | 'buy_now')} aria-label="Listing type">
                  <option value="auction">🔨 Auction</option>
                  <option value="buy_now">🛍️ Buy It Now</option>
                </select>
                <input type="number" min="1" max="100" value={newLotStock} onChange={(e) => setNewLotStock(e.target.value)} placeholder={newLotType === 'buy_now' ? 'Stock' : 'Qty'} aria-label="Quantity" style={{ width: 64 }} />
              </div>
              {newLotType === 'auction' && (
                <label className="check dock-check">
                  <input type="checkbox" checked={newLotSequential} onChange={(e) => setNewLotSequential(e.target.checked)} />
                  Run as Sequential Numbered Lots (#1, #2, … up to #100)
                </label>
              )}
              <button className="btn yellow big full" type="submit">Add to queue</button>
              <button type="button" className="btn ghost full" onClick={() => setQuickAddOpen(false)}>Cancel</button>
            </form>
          </div>
        </div>
      )}

      {checkoutOpen && (
        <div className="overlay sheet-overlay" role="dialog" aria-modal="true" aria-label="Checkout readiness" onClick={() => { setCheckoutOpen(false); pendingActionRef.current = null; }}>
          <div className="store-sheet checkout-sheet" onClick={(e) => e.stopPropagation()}>
            <div className="store-head">
              <strong>🧾 Almost there — confirm checkout details</strong>
              <button className="iconbtn" onClick={() => { setCheckoutOpen(false); pendingActionRef.current = null; }} aria-label="Close checkout sheet">✕</button>
            </div>
            <p className="muted small">Real payments come later — for now, confirm where this would ship and that your saved card is ready. No card numbers are collected here.</p>
            <label className="field"><span>Full name</span>
              <input value={checkoutAddr.name ?? ''} onChange={(e) => setCheckoutAddr((p) => ({ ...p, name: e.target.value }))} placeholder="e.g. Alex Morgan" autoComplete="name" />
            </label>
            <label className="field"><span>Shipping address</span>
              <input value={checkoutAddr.line ?? ''} onChange={(e) => setCheckoutAddr((p) => ({ ...p, line: e.target.value }))} placeholder="House / street" autoComplete="street-address" />
            </label>
            <div className="dock-row">
              <label className="field" style={{ flex: 1 }}><span>City</span>
                <input value={checkoutAddr.city ?? ''} onChange={(e) => setCheckoutAddr((p) => ({ ...p, city: e.target.value }))} placeholder="City" autoComplete="address-level2" />
              </label>
              <label className="field" style={{ width: 110 }}><span>Postcode</span>
                <input value={checkoutAddr.zip ?? ''} onChange={(e) => setCheckoutAddr((p) => ({ ...p, zip: e.target.value }))} placeholder="Postcode" autoComplete="postal-code" />
              </label>
            </div>
            <p className="muted small">{savedCard ? `💳 Saved card: ${savedCard.brand} •••• ${savedCard.last4}` : '💳 No saved card yet — you can add one in Activity → Purchases before real checkout. Bids/offers still work in this demo.'}</p>
            <button className="btn yellow big full" disabled={!checkoutAddr.name?.trim() || !checkoutAddr.line?.trim()} onClick={confirmCheckout}>
              {checkoutAddr.name?.trim() && checkoutAddr.line?.trim() ? '✓ Confirm — continue' : 'Enter name + address to continue'}
            </button>
            <button className="btn ghost full" onClick={() => { setCheckoutOpen(false); pendingActionRef.current = null; }}>Cancel</button>
          </div>
        </div>
      )}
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

type ApiMe = { id: number; username: string; email: string; full_name: string; country: string; phone?: string; role: string; is_admin?: boolean; created_at: string };

type AdminStats = { users: number; buyers: number; sellers: number; admins: number; sellers_live: number; buyers_today: number; pending_kyc: number; streams: number; streams_live: number; products: number; orders: number; gross_sales: string };
type AdminUser = {
  id: number; email: string; username: string; full_name: string; role: string; is_admin: boolean;
  kyc_status: string; has_card: boolean;
  phone?: string;
  country: string; is_active: boolean; created_at: string | null;
  streams_count: number; products_count: number; purchases_count: number; sales_count: number; bids_count: number;
  total_spent: string; total_earned: string;
  payment_methods?: { id: number; brand: string; last4: string; exp_month: number | null; exp_year: number | null; is_default: boolean }[];
  recent_orders?: { id: number; product_id: number; product_title: string | null; amount: string; status: string; as_buyer: boolean; created_at: string | null }[];
  // Detail-sheet extras (only present on GET /admin/users/{id}).
  primary_category?: string;
  pending_payout?: string;
  payout_account?: string;
  recent_streams?: { id: number; title: string; status: string; viewer_count: number; date: string | null; gross_sales: string }[];
};

function AdminPage({ token, userEmail, onSignOut, notify }: { token: string | null; userEmail: string; onSignOut: () => void; notify: (m: string) => void }) {
  const [secOpen, setSecOpen] = useState(false);
  const [adminCurPw, setAdminCurPw] = useState('');
  const [adminNewPw, setAdminNewPw] = useState('');
  const [adminConfirmPw, setAdminConfirmPw] = useState('');
  const [secMsg, setSecMsg] = useState('');
  const [secErr, setSecErr] = useState('');
  const [secBusy, setSecBusy] = useState(false);
  const changeAdminPw = async (e: React.FormEvent) => {
    e.preventDefault();
    setSecErr(''); setSecMsg('');
    if (adminNewPw.length < 8) { setSecErr('New password must be at least 8 characters.'); return; }
    if (adminNewPw !== adminConfirmPw) { setSecErr('New passwords do not match.'); return; }
    setSecBusy(true);
    try {
      await apiJson('/auth/change-password', { method: 'POST', body: { current_password: adminCurPw, new_password: adminNewPw }, token });
      setSecMsg('Password changed. Use it next time you sign in.');
      setAdminCurPw(''); setAdminNewPw(''); setAdminConfirmPw('');
    } catch (err2) {
      setSecErr(err2 instanceof ApiError ? err2.message : 'Could not change password — try again.');
    } finally { setSecBusy(false); }
  };
  const [stats, setStats] = useState<AdminStats | null>(null);
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [detail, setDetail] = useState<AdminUser | null>(null);
  const [tab, setTab] = useState<'seller' | 'buyer'>('seller');
  const [q, setQ] = useState('');
  const [statusF, setStatusF] = useState<'all' | 'active' | 'pending' | 'suspended'>('all');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirmSuspendId, setConfirmSuspendId] = useState<number | null>(null);
  const load = (t = tab, s = statusF, search = q) => {
    if (!token) return;
    setBusy(true); setErr('');
    const qs = new URLSearchParams({ role: t, status: s });
    if (search.trim()) qs.set('q', search.trim());
    Promise.all([
      apiJson<AdminStats>('/admin/stats', { token }),
      apiJson<AdminUser[]>(`/admin/users?${qs.toString()}`, { token }),
    ]).then(([st, us]) => { setStats(st); setUsers(us); })
      .catch((e) => setErr(e instanceof ApiError ? e.message : 'Could not load admin data — backend unreachable.'))
      .finally(() => setBusy(false));
  };
  useEffect(() => { load('seller', 'all', ''); }, [token]);
  const switchTab = (t: 'seller' | 'buyer') => { setTab(t); setDetail(null); load(t, statusF, q); };
  const switchStatus = (s: 'all' | 'active' | 'pending' | 'suspended') => { setStatusF(s); load(tab, s, q); };
  const openDetail = (id: number) => {
    if (!token) return;
    apiJson<AdminUser>(`/admin/users/${id}`, { token }).then(setDetail).catch((e) => notify(e instanceof ApiError ? e.message : 'Could not load user details.'));
  };
  const act = async (path: string, body: unknown, doneMsg: string) => {
    if (!token) return;
    try {
      const updated = await apiJson<AdminUser>(path, { method: 'POST', body, token });
      notify(doneMsg);
      setConfirmSuspendId(null);
      // Re-fetch the detail so sheet-only fields (category, streams…) stay
      // populated after an action; the action response is only a summary.
      if (detail?.id === updated.id) openDetail(updated.id);
      load();
    } catch (e) {
      notify(e instanceof ApiError ? e.message : 'Action failed — try again.');
    }
  };
  const initials = (u: AdminUser) => (u.full_name || u.username || 'U').split(/\s+/).map((w) => w[0]).slice(0, 2).join('').toUpperCase();
  const avatarBg = (id: number) => ['var(--yellow)', '#ddd6fe', '#bfdbfe', '#fde68a'][id % 4];
  return (
    <main className="admin-page">
      <div className="admin-head">
        <span className="admin-logo" aria-hidden>W</span>
        <div className="admin-head-meta">
          <strong>Admin Console <span className="admin-env">whatnot-clone5</span></strong>
          <small>Logged in: {userEmail}</small>
        </div>
        <button type="button" className="admin-guard" onClick={() => setSecOpen((v) => !v)} aria-expanded={secOpen}>🔒 Role Guard</button>
      </div>
      {secOpen && (
        <form className="admin-sec-form" onSubmit={changeAdminPw}>
          <strong>🔒 Role Guard — admin security</strong>
          <p className="acct-note">Only the admin account can open this console (enforced by the backend). Change the admin password here:</p>
          <label>Current password<input type="password" value={adminCurPw} onChange={(e) => setAdminCurPw(e.target.value)} autoComplete="current-password" /></label>
          <label>New password<input type="password" value={adminNewPw} onChange={(e) => setAdminNewPw(e.target.value)} autoComplete="new-password" /></label>
          <label>Confirm new password<input type="password" value={adminConfirmPw} onChange={(e) => setAdminConfirmPw(e.target.value)} autoComplete="new-password" /></label>
          {secErr && <p className="error" role="alert">{secErr}</p>}
          {secMsg && <p className="acct-ok">{secMsg}</p>}
          <div className="acct-btn-row">
            <button className="btn yellow small" type="submit" disabled={secBusy}>{secBusy ? 'Changing…' : 'Change password'}</button>
            <button type="button" className="btn ghost small" onClick={onSignOut}>↩ Sign out</button>
          </div>
        </form>
      )}
      {err && <p className="error" role="alert">{err}</p>}
      {stats && (
        <div className="admin-stats">
          <div className="admin-stat-card"><small>TOTAL SELLERS</small><span className="admin-stat-row"><strong>{stats.sellers}</strong><em className="admin-badge green">{stats.sellers_live} Live</em></span></div>
          <div className="admin-stat-card"><small>TOTAL BUYERS</small><span className="admin-stat-row"><strong>{stats.buyers}</strong><em className="admin-badge blue">+{stats.buyers_today} today</em></span></div>
          <div className="admin-stat-card"><small>TOTAL SALES</small><span className="admin-stat-row"><strong>{fmt(Number(stats.gross_sales || 0))}</strong></span></div>
          <button type="button" className="admin-stat-card admin-stat-btn" onClick={() => { setTab('seller'); setStatusF('pending'); load('seller', 'pending', q); }}>
            <small>PENDING KYC</small><span className="admin-stat-row"><strong>{stats.pending_kyc}</strong><em className="admin-badge amber">Review</em></span>
          </button>
        </div>
      )}
      <div className="admin-tabs" role="tablist" aria-label="User type">
        <button type="button" role="tab" aria-selected={tab === 'seller'} className={tab === 'seller' ? 'active' : ''} onClick={() => switchTab('seller')}>Sellers</button>
        <button type="button" role="tab" aria-selected={tab === 'buyer'} className={tab === 'buyer' ? 'active' : ''} onClick={() => switchTab('buyer')}>Buyers</button>
      </div>
      <div className="admin-search">
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search username, email, or city…" aria-label="Search users" onKeyDown={(e) => { if (e.key === 'Enter') load(); }} />
      </div>
      <div className="admin-chips" role="tablist" aria-label="Status filter">
        {([['all', 'All'], ['active', 'Active'], ['pending', 'Pending'], ['suspended', 'Suspended']] as const).map(([k, label]) => (
          <button key={k} type="button" role="tab" aria-selected={statusF === k} className={'admin-chip' + (statusF === k ? ' active' : '')} onClick={() => switchStatus(k)}>{label}</button>
        ))}
      </div>
      <p className="muted small">{busy ? 'Loading…' : `${users.length} ${tab === 'seller' ? 'seller(s)' : 'buyer(s)'}`}</p>
      <div className="admin-user-list">
        {users.map((u) => {
          const isSeller = u.role === 'seller';
          const pendingKyc = isSeller && u.kyc_status === 'pending';
          const verifyBadge = isSeller
            ? (pendingKyc ? <em className="admin-badge amber">PENDING KYC</em> : <em className="admin-badge purple">KYC VERIFIED</em>)
            : (u.has_card ? <em className="admin-badge purple">CARD VERIFIED</em> : <em className="admin-badge amber">UNVERIFIED CARD</em>);
          return (
            <article key={u.id} className="admin-user-card">
              <div className="admin-user-head">
                <span className="admin-avatar" style={{ background: avatarBg(u.id) }} aria-hidden>{initials(u)}</span>
                <div className="admin-user-meta">
                  <strong>{u.full_name || u.username}</strong>
                  <small>@{u.username}{u.email ? ` • ${u.email}` : ''}{u.country ? ` • ${u.country}` : ''}</small>
                </div>
                <span className="admin-badges">
                  {u.is_active ? <em className="admin-badge green">ACTIVE</em> : <em className="admin-badge red">SUSPENDED</em>}
                  {verifyBadge}
                </span>
              </div>
              <div className="admin-user-stats">
                {isSeller ? (
                  <>
                    <span><small>Streams Hosted</small><strong>{u.streams_count} shows</strong></span>
                    <span><small>Total Sales</small><strong className="admin-green">{fmt(Number(u.total_earned || 0))}</strong></span>
                  </>
                ) : (
                  <>
                    <span><small>Orders Won</small><strong>{u.purchases_count} won ({u.bids_count} bids)</strong></span>
                    <span><small>Total Spent</small><strong className="admin-green">{fmt(Number(u.total_spent || 0))}</strong></span>
                  </>
                )}
              </div>
              <div className="admin-user-actions">
                <button type="button" className="btn admin-details-btn" onClick={() => openDetail(u.id)}>View Details</button>
                {pendingKyc && (
                  <button type="button" className="btn yellow small admin-approve-btn" onClick={() => void act(`/admin/users/${u.id}/kyc`, { status_value: 'verified' }, `KYC approved for ${u.full_name || u.username}.`)}>Approve KYC</button>
                )}
                {u.is_active ? (
                  confirmSuspendId === u.id ? (
                    <>
                      <button type="button" className="btn small admin-suspend-btn confirm" onClick={() => void act(`/admin/users/${u.id}/suspend`, { suspended: true }, `${u.full_name || u.username} suspended — they can no longer log in.`)}>Confirm suspend</button>
                      <button type="button" className="btn ghost small" onClick={() => setConfirmSuspendId(null)}>Cancel</button>
                    </>
                  ) : (
                    <button type="button" className="btn small admin-suspend-btn" disabled={u.is_admin} onClick={() => setConfirmSuspendId(u.id)}>{u.is_admin ? 'Admin' : 'Suspend'}</button>
                  )
                ) : (
                  <button type="button" className="btn small admin-activate-btn" onClick={() => void act(`/admin/users/${u.id}/suspend`, { suspended: false }, `${u.full_name || u.username} activated.`)}>Activate</button>
                )}
              </div>
            </article>
          );
        })}
        {users.length === 0 && !busy && <p className="muted center">No {tab}s match this filter.</p>}
      </div>
      {detail && (() => {
        const isSeller = detail.role === 'seller';
        const detailPendingKyc = isSeller && detail.kyc_status === 'pending';
        const dbId = `${detail.is_admin ? 'ADM' : isSeller ? 'SEL' : 'BUY'}-${detail.id}`;
        const fmtDay = (iso: string | null | undefined) =>
          iso ? new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : '—';
        const fmtShort = (iso: string | null | undefined) =>
          iso ? new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : '—';
        const row = (k: string, v: React.ReactNode) => (
          <div className="admin-sheet-row" key={k}><span>{k}</span><strong>{v}</strong></div>
        );
        return (
          <div className="admin-sheet-backdrop" onClick={() => setDetail(null)}>
            <section className="admin-sheet" role="dialog" aria-modal="true" aria-label="User details" onClick={(e) => e.stopPropagation()}>
              <div className="admin-sheet-handle" aria-hidden />
              <div className="admin-sheet-head">
                <span className="admin-avatar admin-sheet-avatar" style={{ background: avatarBg(detail.id) }} aria-hidden>{initials(detail)}</span>
                <div className="admin-sheet-head-meta">
                  <strong>{detail.full_name || detail.username}</strong>
                  <small>@{detail.username}{detail.country ? ` • ${detail.country}` : ''}</small>
                </div>
                <button type="button" className="admin-sheet-close" onClick={() => setDetail(null)}>Close</button>
              </div>

              <div className="admin-sheet-card">
                <h4>IDENTITY &amp; KYC DETAILS</h4>
                {row('Database ID', dbId)}
                {row('Email', detail.email)}
                {row('Phone', detail.phone || '—')}
                {row('Joined', fmtDay(detail.created_at))}
                {row('Category', detail.primary_category || '—')}
                {isSeller
                  ? row('KYC Status', (detail.kyc_status || 'pending').toUpperCase())
                  : row('Verification', detail.has_card ? 'CARD VERIFIED' : 'NO CARD SAVED')}
              </div>

              <div className="admin-sheet-card">
                <h4>{isSeller ? 'PAYOUT & SALES SUMMARY' : 'PURCHASE SUMMARY'}</h4>
                {isSeller ? (
                  <>
                    {row('Gross Sales', fmt(Number(detail.total_earned || 0)))}
                    {row('Pending Payout', fmt(Number(detail.pending_payout || 0)))}
                    {row('Payout Account', detail.payout_account || 'Not connected')}
                  </>
                ) : (
                  <>
                    {row('Total Spent', fmt(Number(detail.total_spent || 0)))}
                    {row('Pending Payment', fmt(Number(detail.pending_payout || 0)))}
                    {row('Saved Card', detail.payout_account || 'No card saved')}
                  </>
                )}
              </div>

              <div className="admin-sheet-card">
                <h4>{isSeller ? 'RECENT STREAMS HOSTED' : 'RECENT ORDERS'}</h4>
                {isSeller ? (
                  (detail.recent_streams || []).length ? (
                    <div className="admin-sheet-list">
                      {(detail.recent_streams || []).map((s) => (
                        <div className="admin-sheet-list-row" key={s.id}>
                          <div className="admin-sheet-list-meta">
                            <strong>{s.title}</strong>
                            <small>{fmtShort(s.date)} • {s.viewer_count} viewers</small>
                          </div>
                          <span className="admin-green">{fmt(Number(s.gross_sales || 0))}</span>
                        </div>
                      ))}
                    </div>
                  ) : <p className="admin-sheet-empty">No streams hosted yet.</p>
                ) : (
                  (detail.recent_orders || []).length ? (
                    <div className="admin-sheet-list">
                      {(detail.recent_orders || []).map((o) => (
                        <div className="admin-sheet-list-row" key={o.id}>
                          <div className="admin-sheet-list-meta">
                            <strong>{o.product_title || `Product #${o.product_id}`}</strong>
                            <small>{fmtShort(o.created_at)} • {o.as_buyer ? 'Bought' : 'Sold'} • {o.status}</small>
                          </div>
                          <span className="admin-green">{fmt(Number(o.amount))}</span>
                        </div>
                      ))}
                    </div>
                  ) : <p className="admin-sheet-empty">No orders yet.</p>
                )}
                {(detail.payment_methods || []).length > 0 && (
                  <p className="admin-sheet-note">
                    Saved cards: {(detail.payment_methods || []).map((m) => `${m.brand || 'Card'} •••• ${m.last4}${m.is_default ? ' (default)' : ''}`).join(' · ')}
                  </p>
                )}
              </div>

              <div className="admin-sheet-actions">
                {detailPendingKyc && (
                  <button type="button" className="btn yellow full admin-sheet-approve" onClick={() => void act(`/admin/users/${detail.id}/kyc`, { status_value: 'verified' }, `KYC approved for ${detail.full_name || detail.username}.`)}>Approve KYC</button>
                )}
                {detail.is_active ? (
                  confirmSuspendId === detail.id ? (
                    <div className="admin-sheet-confirm">
                      <button type="button" className="admin-sheet-suspend" onClick={() => void act(`/admin/users/${detail.id}/suspend`, { suspended: true }, `${detail.full_name || detail.username} suspended — they can no longer log in.`)}>Confirm Suspend Account</button>
                      <button type="button" className="btn ghost admin-sheet-cancel" onClick={() => setConfirmSuspendId(null)}>Cancel</button>
                    </div>
                  ) : (
                    <button type="button" className="admin-sheet-suspend" disabled={detail.is_admin} onClick={() => setConfirmSuspendId(detail.id)}>{detail.is_admin ? 'Admin Account' : 'Suspend Account'}</button>
                  )
                ) : (
                  <button type="button" className="admin-sheet-activate" onClick={() => void act(`/admin/users/${detail.id}/suspend`, { suspended: false }, `${detail.full_name || detail.username} activated.`)}>Activate Account</button>
                )}
              </div>
            </section>
          </div>
        );
      })()}
      <nav className="admin-bottom-nav" aria-label="Admin sections">
        <button type="button" className={tab === 'seller' ? 'active' : ''} onClick={() => switchTab('seller')}><span aria-hidden>🛍️</span>Sellers</button>
        <button type="button" className={tab === 'buyer' ? 'active' : ''} onClick={() => switchTab('buyer')}><span aria-hidden>👥</span>Buyers</button>
      </nav>
    </main>
  );
}


function SettingsPage({ user, token, onUserUpdate, onLogout, onViewProfile, go }: {
  user: User | null;
  token: string | null;
  onUserUpdate: (u: User) => void;
  onLogout: () => void;
  onViewProfile: () => void;
  go: (v: View) => void;
}) {
  const [me, setMe] = useState<ApiMe | null>(null);
  const [fullName, setFullName] = useState(user?.name ?? '');
  const [country, setCountry] = useState(user?.country ?? 'United Kingdom');
  const [phone, setPhone] = useState(user?.phone ?? '');
  const [profileMsg, setProfileMsg] = useState('');
  const [profileErr, setProfileErr] = useState('');
  const [busyProfile, setBusyProfile] = useState(false);
  const [curPw, setCurPw] = useState('');
  const [newPw, setNewPw] = useState('');
  const [confirmPw, setConfirmPw] = useState('');
  const [pwMsg, setPwMsg] = useState('');
  const [pwErr, setPwErr] = useState('');
  const [busyPw, setBusyPw] = useState(false);
  // Account-page accordion + device-persisted preferences.
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [newEmail, setNewEmail] = useState('');
  const [emailPw, setEmailPw] = useState('');
  const [emailMsg, setEmailMsg] = useState('');
  const [emailErr, setEmailErr] = useState('');
  const [busyEmail, setBusyEmail] = useState(false);
  const [addr, setAddr] = useState(() => { try { return JSON.parse(localStorage.getItem('bidlive-shipping-address') || '{}'); } catch { return {}; } });
  const [addrMsg, setAddrMsg] = useState('');
  const [notif, setNotif] = useState(() => load('bidlive-notifications', { win: true, outbid: true, giveaway: true, reminders: false }));
  const [prefs, setPrefs] = useState(() => load('bidlive-prefs', { sound: true, compact: false }));
  const [passkeyId, setPasskeyId] = useState(() => { try { return localStorage.getItem('bidlive-passkey') || ''; } catch { return ''; } });
  const [passkeyBusy, setPasskeyBusy] = useState(false);
  const [passkeyMsg, setPasskeyMsg] = useState('');
  const [passkeyErr, setPasskeyErr] = useState('');
  const [reportText, setReportText] = useState('');
  const [reportMsg, setReportMsg] = useState('');
  const [taxRequested, setTaxRequested] = useState(() => { try { return localStorage.getItem('bidlive-tax-exempt') === 'requested'; } catch { return false; } });
  const [contactMsg, setContactMsg] = useState('');
  // Firebase providers for the signed-in Firebase user (null = not a
  // Firebase session / not configured) — drives Set/Change password UI.
  const [fbProviders, setFbProviders] = useState<string[] | null>(null);
  // Web Push ("seller you follow is LIVE") opt-in state for this device.
  const [pushState, setPushState] = useState<string>('');
  const [pushMsg, setPushMsg] = useState('');
  useEffect(() => { setPushState(pushPermissionState()); }, []);
  const enablePush = async () => {
    const t = await firebasePushToken().catch(() => null);
    if (t && token) {
      try { localStorage.setItem('bidlive-fcm-token', t); } catch { /* ignore */ }
      await apiJson('/push/tokens', { method: 'POST', body: { token: t, platform: 'web' }, token }).catch(() => {});
      setPushState('granted');
      setPushMsg('🔴 On — you will get a notification when a seller you follow goes live.');
    } else {
      const s = pushPermissionState();
      setPushState(s);
      setPushMsg(s === 'denied'
        ? 'Notifications are blocked in your browser settings — allow them for this site to enable alerts.'
        : 'Push is not available right now on this device/browser.');
    }
  };
  const disablePush = async () => {
    let t: string | null = null;
    try { t = localStorage.getItem('bidlive-fcm-token'); } catch { /* ignore */ }
    if (t && token) {
      await apiJson('/push/tokens', { method: 'DELETE', body: { token: t }, token }).catch(() => {});
    }
    try { localStorage.removeItem('bidlive-fcm-token'); } catch { /* ignore */ }
    setPushState(pushPermissionState());
    setPushMsg('Push notifications turned off on this device.');
  };
  // DM inbox (conversations list + open thread overlay).
  const [convos, setConvos] = useState<Conversation[]>([]);
  const [dmPeer, setDmPeer] = useState<Conversation | null>(null);
  const loadConvos = useCallback(() => {
    if (!token) return;
    apiJson<Conversation[]>('/messages/conversations', { token })
      .then((list) => { if (Array.isArray(list)) setConvos(list); })
      .catch(() => { /* inbox refresh is best-effort */ });
  }, [token]);
  useEffect(() => {
    loadConvos();
    const iv = setInterval(loadConvos, 5000);
    return () => clearInterval(iv);
  }, [loadConvos]);

  useEffect(() => {
    if (!FIREBASE_CONFIGURED) return;
    let live = true;
    firebaseProviders()
      .then((p) => { if (live) setFbProviders(p); })
      .catch(() => { if (live) setFbProviders(null); });
    return () => { live = false; };
  }, []);

  useEffect(() => {
    if (!token) return;
    apiJson<ApiMe>('/auth/me', { token })
      .then((m) => {
        setMe(m);
        setFullName(m.full_name || m.username);
        setCountry(m.country || 'United Kingdom');
        setPhone(m.phone || '');
      })
      .catch(() => {});
  }, [token]);

  if (!user) {
    return (
      <main className="account-page">
        <h1>Account</h1>
        <p className="acct-note">Log in to see your account.</p>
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
        body: { full_name: fullName.trim(), country, phone: phone.trim() },
        token,
      });
      setMe(m);
      onUserUpdate({ id: m.id, name: m.full_name || m.username, email: m.email, country: m.country, phone: m.phone || '', role: m.role, is_admin: !!m.is_admin });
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

  // Firebase: link a password onto a Google-only account so
  // email+password login works alongside Google sign-in.
  const setFbPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setPwErr('');
    setPwMsg('');
    if (newPw.length < 8) { setPwErr('Password must be at least 8 characters.'); return; }
    if (newPw !== confirmPw) { setPwErr('Passwords do not match.'); return; }
    setBusyPw(true);
    try {
      await firebaseLinkPassword(newPw);
      setFbProviders((prev) => [...(prev || []), 'password']);
      setPwMsg('Password set — you can now log in with your email and this password.');
      setNewPw(''); setConfirmPw('');
    } catch (err) {
      setPwErr(firebaseErrorMessage(err));
    } finally {
      setBusyPw(false);
    }
  };

  // Firebase: change password for an existing email/password account.
  const changeFbPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setPwErr('');
    setPwMsg('');
    if (newPw.length < 8) { setPwErr('New password must be at least 8 characters.'); return; }
    if (newPw !== confirmPw) { setPwErr('New passwords do not match.'); return; }
    setBusyPw(true);
    try {
      await firebaseChangePassword(curPw, newPw);
      setPwMsg('Password changed.');
      setCurPw(''); setNewPw(''); setConfirmPw('');
    } catch (err) {
      setPwErr(firebaseErrorMessage(err));
    } finally {
      setBusyPw(false);
    }
  };

  const changeEmail = async (e: React.FormEvent) => {
    e.preventDefault();
    setEmailErr(''); setEmailMsg('');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newEmail.trim())) { setEmailErr('Enter a valid new email address.'); return; }
    setBusyEmail(true);
    try {
      const m = await apiJson<ApiMe>('/auth/me', { method: 'PATCH', body: { email: newEmail.trim(), current_password: emailPw }, token });
      setMe(m);
      onUserUpdate({ id: m.id, name: m.full_name || m.username, email: m.email, country: m.country, phone: m.phone || '', role: m.role, is_admin: !!m.is_admin });
      setEmailMsg(`Email changed to ${m.email}. Use it to log in next time.`);
      setNewEmail(''); setEmailPw('');
    } catch (err) {
      setEmailErr(err instanceof ApiError ? err.message : 'Backend unreachable — if the server was asleep, wait a minute and try again.');
    } finally { setBusyEmail(false); }
  };
  const saveAddr = (e: React.FormEvent) => {
    e.preventDefault();
    try { localStorage.setItem('bidlive-shipping-address', JSON.stringify(addr)); } catch { /* ignore */ }
    setAddrMsg('Address saved on this device — it will pre-fill checkout.');
  };
  const toggleNotif = (k: keyof typeof notif) => {
    setNotif((prev) => { const next = { ...prev, [k]: !prev[k] }; try { localStorage.setItem('bidlive-notifications', JSON.stringify(next)); } catch { /* ignore */ } return next; });
  };
  const togglePref = (k: keyof typeof prefs) => {
    setPrefs((prev) => { const next = { ...prev, [k]: !prev[k] }; try { localStorage.setItem('bidlive-prefs', JSON.stringify(next)); } catch { /* ignore */ } return next; });
  };
  const registerPasskey = async () => {
    setPasskeyErr(''); setPasskeyMsg('');
    if (!window.PublicKeyCredential || !navigator.credentials?.create) { setPasskeyErr('Passkeys are not supported on this device/browser.'); return; }
    setPasskeyBusy(true);
    try {
      const cred = await navigator.credentials.create({ publicKey: {
        challenge: crypto.getRandomValues(new Uint8Array(32)),
        rp: { name: 'Whatnot Clone', id: window.location.hostname },
        user: { id: crypto.getRandomValues(new Uint8Array(16)), name: user.email, displayName: user.name },
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
        authenticatorSelection: { userVerification: 'preferred' },
        timeout: 60000,
      } });
      if (!cred) throw new Error('cancelled');
      try { localStorage.setItem('bidlive-passkey', cred.id); } catch { /* ignore */ }
      setPasskeyId(cred.id);
      setPasskeyMsg('Passkey registered on this device.');
    } catch {
      setPasskeyErr('Passkey setup was cancelled or is not available on this device.');
    } finally { setPasskeyBusy(false); }
  };
  const removePasskey = () => {
    try { localStorage.removeItem('bidlive-passkey'); } catch { /* ignore */ }
    setPasskeyId('');
    setPasskeyMsg('Passkey removed from this device.');
  };
  const submitReport = (e: React.FormEvent) => {
    e.preventDefault();
    if (!reportText.trim()) return;
    try {
      const prev = JSON.parse(localStorage.getItem('bidlive-user-reports') || '[]');
      localStorage.setItem('bidlive-user-reports', JSON.stringify([...prev, { text: reportText.trim(), at: new Date().toISOString() }]));
    } catch { /* ignore */ }
    setReportText('');
    setReportMsg('Report sent — thank you, our team will review it.');
  };
  const requestTaxExempt = () => {
    try { localStorage.setItem('bidlive-tax-exempt', 'requested'); } catch { /* ignore */ }
    setTaxRequested(true);
  };
  const Row = ({ k, icon, title, sub, children }: { k: string; icon: string; title: string; sub?: string; children: React.ReactNode }) => (
    <div className="acct-row-wrap">
      <button type="button" className="acct-row" onClick={() => { if (k === 'messages') loadConvos(); setOpenKey(openKey === k ? null : k); }} aria-expanded={openKey === k}>
        <span className="acct-icon" aria-hidden>{icon}</span>
        <span className="acct-row-text"><strong>{title}</strong>{sub && <small>{sub}</small>}</span>
        <span className="acct-chev" aria-hidden>{openKey === k ? '⌄' : '›'}</span>
      </button>
      {openKey === k && <div className="acct-panel">{children}</div>}
    </div>
  );

  return (
    <main className={'account-page' + (prefs.compact ? ' compact' : '')}>
      <div className="acct-head">
        <span className="acct-avatar" aria-hidden>{(user.name || 'U').slice(0, 1).toLowerCase()}</span>
        <div className="acct-head-meta">
          <strong>{user.name}</strong>
          <button type="button" className="acct-view-profile" onClick={onViewProfile}>View Profile</button>
        </div>
      </div>

      <h2 className="acct-section">Account</h2>
      {user.is_admin && (
        <div className="acct-row-wrap">
          <button type="button" className="acct-row" onClick={() => go('adPanel')}>
            <span className="acct-icon" aria-hidden>🛡️</span>
            <span className="acct-row-text"><strong>Admin Panel</strong><small>All buyers &amp; sellers — admin only</small></span>
            <span className="acct-chev" aria-hidden>›</span>
          </button>
        </div>
      )}
      <Row k="health" icon="🛡️" title="Account Health">
        <p className="acct-ok">✅ Good standing — no strikes or restrictions.</p>
        <ul className="acct-specs">
          <li><span>Account type</span><strong>{user.role === 'seller' ? 'Seller' : 'Buyer'}</strong></li>
          <li><span>Username</span><strong>@{me?.username ?? '…'}</strong></li>
          <li><span>Email</span><strong>{me?.email ?? user.email}</strong></li>
          <li><span>Country</span><strong>{me?.country ?? user.country}</strong></li>
          <li><span>Member since</span><strong>{me ? new Date(me.created_at).toLocaleDateString('en-GB') : '…'}</strong></li>
        </ul>
      </Row>
      <Row k="payments" icon="💳" title="Payments & Shipping">
        <PaymentMethodsPanel token={token} />
        <p className="acct-note">Shipping labels and payouts are not live yet — winners are charged to the saved card on file.</p>
      </Row>
      <Row k="addresses" icon="📍" title="Addresses">
        <form onSubmit={saveAddr} className="acct-form">
          <label>Full name<input value={addr.name ?? ''} onChange={(e) => setAddr({ ...addr, name: e.target.value })} autoComplete="name" /></label>
          <label>Shipping address<input value={addr.line ?? ''} onChange={(e) => setAddr({ ...addr, line: e.target.value })} autoComplete="street-address" /></label>
          <div className="acct-form-row">
            <label>City<input value={addr.city ?? ''} onChange={(e) => setAddr({ ...addr, city: e.target.value })} autoComplete="address-level2" /></label>
            <label>Postcode<input value={addr.zip ?? ''} onChange={(e) => setAddr({ ...addr, zip: e.target.value })} autoComplete="postal-code" /></label>
          </div>
          {addrMsg && <p className="acct-ok">{addrMsg}</p>}
          <button className="btn yellow" type="submit">Save address</button>
        </form>
      </Row>
      <Row k="messages" icon="💬" title="Messages">
        {convos.length === 0 ? (
          <p className="acct-note">No conversations yet. Message a seller from their profile in a live room — replies will appear here.</p>
        ) : (
          <div className="dm-conv-list">
            {convos.map((c) => (
              <button key={c.user_id} type="button" className="dm-conv-row" onClick={() => setDmPeer(c)}>
                <span className="avatar" aria-hidden>{(c.full_name || c.username || '?').slice(0, 1)}</span>
                <span className="dm-conv-meta">
                  <strong>{c.username}</strong>
                  <small>{c.last_body.startsWith('/media/') ? '📷 Photo' : c.last_body}</small>
                </span>
              </button>
            ))}
          </div>
        )}
      </Row>
      {dmPeer && (
        <DmScreen
          token={token}
          meId={user.id}
          otherUserId={dmPeer.user_id}
          username={dmPeer.username}
          displayName={dmPeer.full_name || dmPeer.username}
          onClose={() => { setDmPeer(null); loadConvos(); }}
        />
      )}
      <Row k="push" icon="🔴" title="Live notifications">
        <p className="acct-note">Get a push notification when a seller you follow goes live — even with the app closed.</p>
        {pushState === 'unconfigured' && <p className="acct-note">Push alerts activate once Firebase push is configured for this app.</p>}
        {pushState === 'unsupported' && <p className="acct-note">This browser/device does not support push notifications. On iPhone, add the app to your Home Screen first (iOS 16.4+).</p>}
        {pushState === 'denied' && <p className="acct-note">Notifications are blocked for this site in your browser settings — allow them there to turn alerts on.</p>}
        {(pushState === 'default' || pushState === 'denied') && (
          <button type="button" className="btn yellow" onClick={() => void enablePush()}>Turn on notifications</button>
        )}
        {pushState === 'granted' && (
          <button type="button" className="btn ghost" onClick={() => void disablePush()}>Turn off on this device</button>
        )}
        {pushMsg && <p className="acct-ok">{pushMsg}</p>}
      </Row>
      <Row k="notifications" icon="🔔" title="Notifications">
        {([['win', 'When I win an auction'], ['outbid', 'When I am outbid'], ['giveaway', 'Giveaway results'], ['reminders', 'Show reminders & bookmarks']] as const).map(([k, label]) => (
          <label key={k} className="acct-toggle">
            <span>{label}</span>
            <input type="checkbox" checked={!!notif[k]} onChange={() => toggleNotif(k)} aria-label={label} />
          </label>
        ))}
        <p className="acct-note">Preferences are saved on this device.</p>
      </Row>
      <Row k="controls" icon="👤⚙️" title="Account Controls">
        <form onSubmit={saveProfile} className="acct-form">
          <label>Full name<input value={fullName} onChange={(e) => setFullName(e.target.value)} autoComplete="name" /></label>
          <label>Country
            <select value={country} onChange={(e) => setCountry(e.target.value)}>
              <option>United Kingdom</option><option>United States</option><option>Canada</option>
              <option>Germany</option><option>France</option><option>Australia</option><option>Spain</option>
            </select>
          </label>
          <label>Phone (optional)<input value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="+44 7000 000000" autoComplete="tel" inputMode="tel" /></label>
          {profileErr && <p className="error" role="alert">{profileErr}</p>}
          {profileMsg && <p className="acct-ok">{profileMsg}</p>}
          <button className="btn yellow" type="submit" disabled={busyProfile}>{busyProfile ? 'Saving…' : 'Save changes'}</button>
        </form>
        {user.role !== 'seller' && (
          <div className="acct-subblock">
            <p className="acct-note">Host live shows, pin lots for timed auctions and get paid when you sell.</p>
            <button className="btn yellow" onClick={() => go('seller')}>Become a seller</button>
          </div>
        )}
      </Row>
      <Row k="email" icon="✉️" title="Change email" sub={me?.email ?? user.email}>
        <form onSubmit={changeEmail} className="acct-form">
          <label>New email<input type="email" value={newEmail} onChange={(e) => setNewEmail(e.target.value)} placeholder="you@example.com" autoComplete="email" /></label>
          <label>Current password<input type="password" value={emailPw} onChange={(e) => setEmailPw(e.target.value)} autoComplete="current-password" /></label>
          {emailErr && <p className="error" role="alert">{emailErr}</p>}
          {emailMsg && <p className="acct-ok">{emailMsg}</p>}
          <button className="btn yellow" type="submit" disabled={busyEmail}>{busyEmail ? 'Saving…' : 'Change email'}</button>
        </form>
      </Row>
      <Row k="password" icon="🔒" title={FIREBASE_CONFIGURED && fbProviders !== null && !fbProviders.includes('password') ? 'Set password' : 'Change password'}>
        {FIREBASE_CONFIGURED && fbProviders !== null && !fbProviders.includes('password') ? (
          <form onSubmit={setFbPassword} className="acct-form">
            <p className="acct-note">You signed in with Google, so this account has no password yet. Set one to also log in with your email + password.</p>
            <label>New password<input type="password" value={newPw} onChange={(e) => setNewPw(e.target.value)} autoComplete="new-password" /></label>
            <label>Confirm new password<input type="password" value={confirmPw} onChange={(e) => setConfirmPw(e.target.value)} autoComplete="new-password" /></label>
            {pwErr && <p className="error" role="alert">{pwErr}</p>}
            {pwMsg && <p className="acct-ok">{pwMsg}</p>}
            <button className="btn yellow" type="submit" disabled={busyPw}>{busyPw ? 'Setting…' : 'Set password'}</button>
          </form>
        ) : FIREBASE_CONFIGURED && fbProviders !== null && fbProviders.includes('password') ? (
          <form onSubmit={changeFbPassword} className="acct-form">
            <label>Current password<input type="password" value={curPw} onChange={(e) => setCurPw(e.target.value)} autoComplete="current-password" /></label>
            <label>New password<input type="password" value={newPw} onChange={(e) => setNewPw(e.target.value)} autoComplete="new-password" /></label>
            <label>Confirm new password<input type="password" value={confirmPw} onChange={(e) => setConfirmPw(e.target.value)} autoComplete="new-password" /></label>
            {pwErr && <p className="error" role="alert">{pwErr}</p>}
            {pwMsg && <p className="acct-ok">{pwMsg}</p>}
            <button className="btn yellow" type="submit" disabled={busyPw}>{busyPw ? 'Changing…' : 'Change password'}</button>
          </form>
        ) : (
          <form onSubmit={changePw} className="acct-form">
            <label>Current password<input type="password" value={curPw} onChange={(e) => setCurPw(e.target.value)} autoComplete="current-password" /></label>
            <label>New password<input type="password" value={newPw} onChange={(e) => setNewPw(e.target.value)} autoComplete="new-password" /></label>
            <label>Confirm new password<input type="password" value={confirmPw} onChange={(e) => setConfirmPw(e.target.value)} autoComplete="new-password" /></label>
            {pwErr && <p className="error" role="alert">{pwErr}</p>}
            {pwMsg && <p className="acct-ok">{pwMsg}</p>}
            <button className="btn yellow" type="submit" disabled={busyPw}>{busyPw ? 'Changing…' : 'Change password'}</button>
          </form>
        )}
      </Row>
      <Row k="passkey" icon="🔑" title="Passkey">
        {passkeyId ? (
          <>
            <p className="acct-ok">✅ Passkey registered on this device.</p>
            <button type="button" className="btn ghost" onClick={removePasskey}>Remove passkey</button>
          </>
        ) : (
          <>
            <p className="acct-note">Add a passkey to sign in faster with your face or fingerprint on supported devices. Password sign-in keeps working either way.</p>
            <button type="button" className="btn yellow" onClick={() => void registerPasskey()} disabled={passkeyBusy}>{passkeyBusy ? 'Waiting for device…' : 'Add a passkey'}</button>
          </>
        )}
        {passkeyErr && <p className="error" role="alert">{passkeyErr}</p>}
        {passkeyMsg && <p className="acct-ok">{passkeyMsg}</p>}
      </Row>
      <Row k="preferences" icon="⚙️" title="Preferences">
        <label className="acct-toggle"><span>Sound effects</span><input type="checkbox" checked={prefs.sound} onChange={() => togglePref('sound')} aria-label="Sound effects" /></label>
        <label className="acct-toggle"><span>Compact spacing (this page)</span><input type="checkbox" checked={prefs.compact} onChange={() => togglePref('compact')} aria-label="Compact spacing" /></label>
        <p className="acct-note">Preferences are saved on this device.</p>
      </Row>

      <h2 className="acct-section">Help &amp; Legal</h2>
      <Row k="contact" icon="💬" title="Contact Us">
        <p className="acct-note">Questions about an order, a show, or your account? Email us — we usually reply within a day.</p>
        <div className="acct-btn-row">
          <a className="btn yellow" href="mailto:support@whatnot-clone.app">Email support</a>
          <button type="button" className="btn ghost" onClick={() => { try { void navigator.clipboard?.writeText('support@whatnot-clone.app'); } catch { /* ignore */ } setContactMsg('Support email copied.'); }}>Copy email</button>
        </div>
        {contactMsg && <p className="acct-ok">{contactMsg}</p>}
      </Row>
      <Row k="reports" icon="⚠️" title="User Reports">
        <form onSubmit={submitReport} className="acct-form">
          <label>Report<textarea value={reportText} onChange={(e) => setReportText(e.target.value)} rows={3} placeholder="Tell us what happened — include the seller, show, or item name…" /></label>
          {reportMsg && <p className="acct-ok">{reportMsg}</p>}
          <button className="btn yellow" type="submit" disabled={!reportText.trim()}>Send report</button>
        </form>
      </Row>
      <Row k="tax" icon="🧾" title="Sales Tax Exemption">
        <p className="acct-note">Status: <strong>{taxRequested ? 'Requested — pending review' : 'Not exempt'}</strong></p>
        <p className="acct-note">Approved resale certificates will skip tax on purchases once verified by our team.</p>
        {!taxRequested && <button type="button" className="btn yellow" onClick={requestTaxExempt}>Request exemption</button>}
        {taxRequested && <p className="acct-ok">✅ Request received — we will email you once it is reviewed.</p>}
      </Row>
      <Row k="privacy" icon="📄" title="Privacy Policy">
        <div className="acct-legal">
          <p>We store your account details (name, email, country), saved payment-method references (never full card numbers), bids, orders, and device-local seller data (listings, shows, preferences) to run live shows and auctions.</p>
          <p>We do not sell your personal data. Payment processing is handled by our payment provider; we only keep tokenized references and card display details (brand, last 4 digits, expiry).</p>
          <p>You can request a copy or deletion of your data any time via Contact Us.</p>
        </div>
      </Row>
      <Row k="terms" icon="📄" title="Terms &amp; Conditions">
        <div className="acct-legal">
          <p>By using this app you agree to buy and sell in good faith: descriptions must be accurate, items must ship within the promised window, and winning bids are charged to the saved card on file.</p>
          <p>Sellers are responsible for item authenticity and condition as described. Buyers are responsible for payment through saved payment methods.</p>
          <p>Abuse, shill bidding, or fraudulent listings may result in account suspension.</p>
        </div>
      </Row>
      <Row k="faq" icon="❓" title="FAQ's">
        <div className="acct-legal">
          <p><strong>How do auctions work?</strong> The seller pins a lot, starts the timer (10–60s), and the highest bid at zero wins and is charged automatically. Late bids extend the timer unless Sudden Death is on.</p>
          <p><strong>How do I sell?</strong> Sign up as a seller, create a listing (or a temporary one in Schedule Show), set a date, then Go Live from the show page.</p>
          <p><strong>When do I get paid?</strong> Payouts are coming soon — orders currently track as Paid in Activity once charged.</p>
          <p><strong>Shipping?</strong> Sellers ship with their chosen shipping profile; combined shipping applies when enabled on the show.</p>
        </div>
      </Row>

      <button type="button" className="acct-signout" onClick={onLogout}>↩ Sign out</button>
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

type MyBidRow = {
  key: string;
  title: string;
  category: string;
  amount: number;
  currentPrice: number;
  productStatus: string;
  streamId: number;
};

/**
 * Activity page (Whatnot-style): Purchases / Bids / Offers / Saved tabs.
 * Purchases = your won orders (with status sub-filters + saved cards),
 * Bids = every bid you have placed on the backend, Offers = empty for now,
 * Saved = live shows from sellers you follow. Sellers also get a Sales tab.
 */
function ActivityPage({ token, userId, role, orders, following = [], rooms = [], onPay, onBrowse, onOpenRoom, notify }: {
  token: string | null;
  userId?: number;
  role?: string;
  orders: Order[];
  following?: string[];
  rooms?: Room[];
  onPay: (id: string, status: 'paid' | 'shipped' | 'delivered') => void;
  onBrowse: () => void;
  onOpenRoom: (id: string) => void;
  notify: (msg: string) => void;
}) {
  const purchases = userId ? orders.filter((o) => o.buyerId === userId) : orders;
  const sales = userId ? orders.filter((o) => o.sellerId === userId) : [];
  const [tab, setTab] = useState<'purchases' | 'bids' | 'offers' | 'saved' | 'sales'>('purchases');
  const [sub, setSub] = useState('All');
  const [myBids, setMyBids] = useState<MyBidRow[]>([]);
  const [bidsLoading, setBidsLoading] = useState(false);

  // Bids tab: pull every product's bids from the backend and keep mine.
  useEffect(() => {
    if (tab !== 'bids' || !token || !userId) return;
    let cancelled = false;
    setBidsLoading(true);
    (async () => {
      try {
        const streams = await apiJson<ApiStream[]>('/streams');
        const rows: MyBidRow[] = [];
        for (const s of streams) {
          const prods = await apiJson<ApiProduct[]>(`/streams/${s.id}/products`).catch(() => [] as ApiProduct[]);
          for (const p of prods) {
            const bs = await apiJson<{ id: number; user_id: number; amount: string }[]>(`/products/${p.id}/bids`).catch(() => []);
            for (const b of bs) {
              if (b.user_id === userId) {
                rows.push({
                  key: `bid-${b.id}`,
                  title: p.title,
                  category: p.category,
                  amount: Number(b.amount),
                  currentPrice: Number(p.current_price),
                  productStatus: p.status,
                  streamId: s.id,
                });
              }
            }
          }
        }
        if (!cancelled) setMyBids(rows.sort((a, b) => b.amount - a.amount));
      } catch {
        if (!cancelled) setMyBids([]);
      } finally {
        if (!cancelled) setBidsLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [tab, token, userId]);

  const SUBS = ['All', 'Presale', 'In Progress', 'Completed', 'Refunds', 'Cancelled'] as const;
  const purchaseFilter = (o: Order) =>
    sub === 'All' ? true
    : sub === 'Presale' ? o.status === 'Awaiting payment'
    : sub === 'In Progress' ? o.status === 'Paid' || o.status === 'Shipped'
    : sub === 'Completed' ? o.status === 'Delivered'
    : sub === 'Refunds' ? o.status === 'Refunded'
    : o.status === 'Cancelled';
  const visiblePurchases = purchases.filter(purchaseFilter);
  const savedRooms = rooms.filter((r) => following.includes(r.handle));
  const totalDue = purchases.filter((o) => o.status === 'Awaiting payment').reduce((s, o) => s + o.amount, 0);

  const emptyState = (title: string, sub: string) => (
    <div className="activity-empty">
      <div className="activity-empty-icon" aria-hidden><span>w</span></div>
      <p className="activity-empty-title">{title}</p>
      <p className="activity-empty-sub">{sub}</p>
    </div>
  );

  const orderRow = (o: Order, kind: 'bought' | 'sold') => (
    <li key={o.id} className="order">
      <span className="lot-emoji lg" style={{ background: 'var(--soft)' }}>{o.emoji}</span>
      <div className="order-meta">
        <strong>{o.title}</strong>
        <span className="muted small">{kind === 'bought' ? `from ${o.seller}` : `to Buyer #${o.buyerId}`} · {o.status}</span>
      </div>
      <strong>{fmt(o.amount)}</strong>
      {kind === 'bought' ? (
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
  );

  const bidStatus = (b: MyBidRow) =>
    b.productStatus === 'sold' ? (b.amount >= b.currentPrice ? 'Won' : 'Lost')
    : b.productStatus === 'live' ? (b.amount >= b.currentPrice ? '🏆 Winning' : 'Outbid')
    : b.productStatus === 'unsold' ? 'Closed'
    : 'Waiting';

  const tabs = [
    ['purchases', 'Purchases'],
    ['bids', 'Bids'],
    ['offers', 'Offers'],
    ['saved', 'Saved'],
    ...(role === 'seller' || sales.length > 0 ? [['sales', 'Sales'] as const] : []),
  ] as const;

  return (
    <main className="activity-page">
      <div className="activity-head">
        <h1 className="activity-title">Activity</h1>
        <div className="activity-head-actions">
          <button className="find-friends-btn" onClick={() => notify('👥 Find Friends is not available yet — follow sellers from their live shows!')}>
            👥 Find Friends
          </button>
          <button className="gift-btn" aria-label="Gifts" onClick={() => notify('🎁 Daily gift drops happen inside live shows — tap a LIVE card to join!')}>
            🎁
          </button>
        </div>
      </div>

      <div className="activity-tabs" role="tablist" aria-label="Activity">
        {tabs.map(([key, label]) => (
          <button
            key={key}
            role="tab"
            aria-selected={tab === key}
            className={'activity-tab' + (tab === key ? ' active' : '')}
            onClick={() => setTab(key)}
          >
            {label}
          </button>
        ))}
      </div>

      {tab === 'purchases' && (
        <>
          <div className="activity-subchips" role="tablist" aria-label="Purchase status">
            {SUBS.map((s) => (
              <button key={s} role="tab" aria-selected={sub === s} className={'activity-subchip' + (sub === s ? ' active' : '')} onClick={() => setSub(s)}>
                {s}
              </button>
            ))}
          </div>
          <PaymentMethodsPanel token={token} />
          {totalDue > 0 && sub === 'All' && (
            <p className="muted small">{fmt(totalDue)} awaiting payment — winners are charged to your saved card automatically.</p>
          )}
          {visiblePurchases.length === 0 ? (
            emptyState(sub === 'All' ? "There's nothing here at the moment!" : `No purchases in “${sub}” yet.`, 'Start shopping today!')
          ) : (
            <ul className="orders">{visiblePurchases.map((o) => orderRow(o, 'bought'))}</ul>
          )}
        </>
      )}

      {tab === 'bids' && (
        bidsLoading ? <p className="muted center">Loading your bids…</p>
        : myBids.length === 0 ? emptyState('No bids yet.', 'Place a bid in a live show and it will show up here.')
        : (
          <ul className="orders">
            {myBids.map((b) => (
              <li key={b.key} className="order">
                <span className="lot-emoji lg" style={{ background: 'var(--soft)' }}>{emojiForCategory(b.category)}</span>
                <div className="order-meta">
                  <strong>{b.title}</strong>
                  <span className="muted small">{b.category} · {bidStatus(b)}</span>
                </div>
                <strong>{fmt(b.amount)}</strong>
                <button className="btn small" onClick={() => onOpenRoom(`be-stream-${b.streamId}`)}>View</button>
              </li>
            ))}
          </ul>
        )
      )}

      {tab === 'offers' && emptyState('No offers yet.', 'Offers from sellers will appear here.')}

      {tab === 'saved' && (
        savedRooms.length === 0 ? emptyState('Nothing saved yet.', 'Follow a seller in a live show and their shows will appear here.')
        : (
          <ul className="orders">
            {savedRooms.map((r) => (
              <li key={r.id} className="order">
                <span className="avatar sm" aria-hidden>{r.seller.slice(0, 1)}</span>
                <div className="order-meta">
                  <strong>{r.seller}</strong>
                  <span className="muted small">{r.handle} · {r.title}</span>
                </div>
                <button className="btn primary small" onClick={() => onOpenRoom(r.id)}>Watch</button>
              </li>
            ))}
          </ul>
        )
      )}

      {tab === 'sales' && (
        sales.length === 0 ? emptyState('Nothing sold yet.', 'Host a live show from the Sell tab and pin your lots to sell.')
        : <ul className="orders">{sales.map((o) => orderRow(o, 'sold'))}</ul>
      )}

      {tab === 'purchases' && purchases.length === 0 && (
        <p className="center"><button className="btn primary" onClick={onBrowse}>Browse live shows</button></p>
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
  const [listingType, setListingType] = useState<'auction' | 'buy_now'>('auction');
  const [stock, setStock] = useState('1');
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
    if (listingType === 'buy_now' && !(Number(buyNow) > 0)) {
      setUploadMsg('Buy It Now items need a fixed price — enter the Buy Now price below.');
      setUploadState('error');
      return;
    }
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
      chat: [],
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
          listingType,
          stock: Math.max(0, Number(stock) || 1),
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
      <p className="muted">Create a show and it goes live at the top of the feed instantly. In the room, pin a lot to showcase it, then start a 10/15/30s auction — or list it as Buy It Now.</p>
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
            {ALL_CATEGORY_NAMES.map((c) => <option key={c}>{c}</option>)}
          </select>
        </label>
        <label>First lot title<input required value={lotTitle} onChange={(e) => setLotTitle(e.target.value)} placeholder="What are you selling first?" /></label>
        <label>Listing type
          <select value={listingType} onChange={(e) => setListingType(e.target.value as 'auction' | 'buy_now')}>
            <option value="auction">🔨 Auction item (timed bidding)</option>
            <option value="buy_now">🛍️ Buy It Now (fixed price, instant purchase)</option>
          </select>
        </label>
        <div className="form-row">
          <label>Starting price (£)<input type="number" min="1" value={startPrice} onChange={(e) => setStartPrice(e.target.value)} /></label>
          <label>{listingType === 'buy_now' ? 'Fixed price (£) — required' : 'Buy Now price (£, optional)'}<input type="number" min="1" value={buyNow} onChange={(e) => setBuyNow(e.target.value)} placeholder={listingType === 'buy_now' ? 'e.g. 80' : 'Leave blank for auction only'} /></label>
        </div>
        {listingType === 'buy_now' && (
          <label>Stock<input type="number" min="0" value={stock} onChange={(e) => setStock(e.target.value)} /></label>
        )}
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
  const [phone, setPhone] = useState('');
  const [role, setRole] = useState<'buyer' | 'seller'>('buyer');
  const [ageOk, setAgeOk] = useState(false);
  const [showPw, setShowPw] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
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
    setNotice('');
    try {
      const cleanEmail = email.trim().toLowerCase();
      if (FIREBASE_CONFIGURED) {
        // Firebase owns the credential check; backend exchanges the
        // verified Firebase ID token for our session JWT.
        try {
          if (mode === 'signup') {
            // Create-only sign-up: first check our own account book (covers
            // accounts first created through Google or before Firebase), then
            // create the Firebase account and immediately sign back out — the
            // user logs in themselves from the Log in tab.
            const check = await apiJson<{ exists: boolean }>('/auth/check-email', {
              method: 'POST',
              body: { email: cleanEmail },
            });
            if (check.exists) {
              setError('An account with this email already exists — please log in instead.');
              return;
            }
            await firebaseEmailSignup(cleanEmail, password);
            await firebaseSignOutUser().catch(() => { /* ignore */ });
            setEmail(cleanEmail);
            setPassword('');
            setNotice('Account created — please log in with your email and password.');
            setMode('login');
            return;
          }
          const idToken = await firebaseEmailLogin(cleanEmail, password);
          const data = await exchangeFirebaseToken(idToken, role, {
            full_name: name.trim(), country, phone: phone.trim(),
          });
          onSuccess(authUserFromBackend(data.user), data.access_token);
        } catch (err) {
          // Transitional fallback: accounts created before the Firebase
          // migration exist only in the backend. If Firebase rejects the
          // credential (no such Firebase user / wrong Firebase password),
          // try the backend email+password login before giving up.
          // Firebase stays primary whenever the Firebase account works.
          const code = (err as { code?: string })?.code || '';
          const isCredentialMiss = ['auth/invalid-credential', 'auth/wrong-password', 'auth/user-not-found'].includes(code);
          if (mode === 'login' && isCredentialMiss && !(err instanceof ApiError)) {
            try {
              const data = await apiJson<{
                access_token: string;
                user: { id: number; full_name: string; username: string; email: string; country: string; phone?: string; role: string; is_admin?: boolean };
              }>('/auth/login', {
                method: 'POST',
                body: { email: cleanEmail, password },
              });
              onSuccess(authUserFromBackend(data.user), data.access_token);
              return;
            } catch { /* fall through to the Firebase error message */ }
          }
          if (err instanceof ApiError) setError(err.message);
          else setError(firebaseErrorMessage(err));
        }
        return;
      }
      const username = (cleanEmail.split('@')[0] || 'user').toLowerCase().replace(/[^a-z0-9_]/g, '_').slice(0, 80) || 'user';
      const data = await apiJson<{
        access_token: string;
        user: { id: number; full_name: string; username: string; email: string; country: string; phone?: string; role: string; is_admin?: boolean };
      }>(mode === 'signup' ? '/auth/register' : '/auth/login', {
        method: 'POST',
        body: mode === 'signup'
          ? { email: cleanEmail, username, full_name: name.trim(), password, role, country, phone: phone.trim() }
          : { email: cleanEmail, password },
      });
      if (mode === 'signup') {
        // Create-only sign-up (backend path): account now exists, but do
        // not log in — send them to the Log in tab to sign in themselves.
        setEmail(cleanEmail);
        setPassword('');
        setNotice('Account created — please log in.');
        setMode('login');
        return;
      }
      onSuccess(
        { id: data.user.id, name: data.user.full_name || data.user.username, email: data.user.email, country: data.user.country, phone: data.user.phone || '', role: data.user.role, is_admin: !!data.user.is_admin },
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

  // --- Google Sign-In (real, via Google Identity Services) ---
  // The official Google button is rendered into googleBtnRef; its callback
  // sends the ID token to POST /auth/google, which verifies it server-side
  // and returns the same {access_token, user} shape as email login.
  const googleBtnRef = useRef<HTMLDivElement | null>(null);
  const roleRef = useRef(role);
  useEffect(() => { roleRef.current = role; }, [role]);

  const handleGoogleCredential = async (response: { credential?: string }) => {
    if (!response?.credential) {
      setError('Google did not return a credential. Please try again.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const data = await apiJson<{
        access_token: string;
        user: { id: number; full_name: string; username: string; email: string; country: string; phone?: string; role: string; is_admin?: boolean };
      }>('/auth/google', {
        method: 'POST',
        body: { credential: response.credential, role: roleRef.current, create_only: mode === 'signup' },
      });
      if (mode === 'signup') {
        // Create-only sign-up: backend account now exists; do not log in.
        try {
          const g = (window as unknown as { google?: { accounts?: { id?: { disableAutoSelect?: () => void } } } }).google;
          g?.accounts?.id?.disableAutoSelect?.();
        } catch { /* ignore */ }
        setNotice('Account created — please log in with Google.');
        setMode('login');
        return;
      }
      onSuccess(
        { id: data.user.id, name: data.user.full_name || data.user.username, email: data.user.email, country: data.user.country, phone: data.user.phone || '', role: data.user.role, is_admin: !!data.user.is_admin },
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

  // Google sign-in via Firebase (popup, redirect fallback handled by the
  // restore effect in App after the round-trip).
  const handleFirebaseGoogle = async () => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const idToken = await firebaseGoogleLogin();
      if (mode === 'signup') {
        // Create-only sign-up: verify with the backend that the account is
        // new (create it now); an existing account comes back as 409 so we
        // can say it already exists. Always sign back out of Firebase after.
        try {
          await exchangeFirebaseToken(idToken, roleRef.current, {
            full_name: name.trim(), country, phone: phone.trim(), create_only: true,
          });
        } finally {
          await firebaseSignOutUser().catch(() => { /* ignore */ });
        }
        setNotice('Account created — please log in with Google.');
        setMode('login');
        return;
      }
      const data = await exchangeFirebaseToken(idToken, roleRef.current, {
        full_name: name.trim(), country, phone: phone.trim(),
      });
      onSuccess(authUserFromBackend(data.user), data.access_token);
    } catch (err) {
      if (err instanceof ApiError) {
        setError(err.message);
      } else if (err instanceof Error && err.message === '__redirecting__') {
        // If this redirect began from Sign up, the restore effect will
        // sign the new Firebase session straight back out (create-only).
        if (mode === 'signup') {
          try { sessionStorage.setItem('bidlive-fb-create-only', '1'); } catch { /* ignore */ }
        }
        setError('Redirecting to Google to finish sign-in…');
      } else {
        setError(firebaseErrorMessage(err));
      }
    } finally {
      setBusy(false);
    }
  };

  const handleForgotPassword = async () => {
    setError('');
    setNotice('');
    if (!FIREBASE_CONFIGURED) {
      setError('Password reset isn’t set up yet — log in with your password.');
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      setError('Enter your email above first, then tap Forgot password.');
      return;
    }
    try {
      await firebaseResetPassword(email.trim().toLowerCase());
      setNotice('Password reset email sent — check your inbox to choose a new password.');
    } catch (err) {
      setError(firebaseErrorMessage(err));
    }
  };

  useEffect(() => {
    if (!GOOGLE_CLIENT_ID) return;
    let cancelled = false;
    const renderGoogleButton = () => {
      const g = (window as unknown as { google?: { accounts?: { id?: {
        initialize: (cfg: unknown) => void;
        renderButton: (el: HTMLElement, opts: unknown) => void;
        cancel?: () => void;
      } } } }).google;
      if (cancelled || !g?.accounts?.id || !googleBtnRef.current) return;
      g.accounts.id.initialize({
        client_id: GOOGLE_CLIENT_ID,
        callback: handleGoogleCredential,
      });
      const width = Math.min(400, Math.max(240, googleBtnRef.current.clientWidth || 300));
      googleBtnRef.current.innerHTML = '';
      g.accounts.id.renderButton(googleBtnRef.current, {
        type: 'standard',
        theme: 'outline',
        size: 'large',
        text: mode === 'signup' ? 'signup_with' : 'signin_with',
        shape: 'pill',
        logo_alignment: 'left',
        width,
      });
    };
    const w = window as unknown as { google?: { accounts?: { id?: unknown } } };
    if (w.google?.accounts?.id) {
      renderGoogleButton();
    } else {
      const script = document.createElement('script');
      script.src = 'https://accounts.google.com/gsi/client';
      script.async = true;
      script.onload = renderGoogleButton;
      script.onerror = () => {
        if (!cancelled) setError('Google sign-in failed to load — check your connection and try again.');
      };
      document.head.appendChild(script);
    }
    return () => {
      cancelled = true;
      try {
        const g = (window as unknown as { google?: { accounts?: { id?: { cancel?: () => void } } } }).google;
        g?.accounts?.id?.cancel?.();
      } catch { /* ignore */ }
    };
    // Re-render when switching Sign up / Log in so the button text matches.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode]);

  return (
    <div className="overlay" role="dialog" aria-modal="true" aria-label={mode === 'signup' ? 'Join Whatnot' : 'Log in'}>
      <div className="modal">
        <div className="modal-head">
          <strong>{mode === 'signup' ? 'Join Whatnot!' : 'Join Whatnot!'}</strong>
          <button className="iconbtn" onClick={onClose} aria-label="Close modal">✕</button>
        </div>
        <div className="tabs center">
          <button className={mode === 'signup' ? 'active' : ''} onClick={() => { setMode('signup'); setError(''); setNotice(''); }}>Sign up</button>
          <button className={mode === 'login' ? 'active' : ''} onClick={() => { setMode('login'); setError(''); setNotice(''); }}>Log in</button>
        </div>
        <div className="socials">
          {FIREBASE_CONFIGURED ? (
            <button className="btn ghost full" onClick={() => void handleFirebaseGoogle()} disabled={busy}>
              <span className="soc-g">G</span> Continue with Google
            </button>
          ) : GOOGLE_CLIENT_ID ? (
            <div className="google-btn-wrap">
              <div ref={googleBtnRef} className="google-btn" />
              {busy && <span className="google-busy">Signing you in…</span>}
            </div>
          ) : (
            <button className="btn ghost full" onClick={() => setError('Google sign-in is not configured yet — please use email below.')}>
              <span className="soc-g">G</span> Continue with Google
            </button>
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
              <label>Phone (optional)<input value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="+44 7000 000000" autoComplete="tel" inputMode="tel" /></label>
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
          {notice && <p className="acct-ok" role="status">{notice}</p>}
          {error && <p className="error" role="alert">{error}</p>}
          <button className="btn primary big full" type="submit" disabled={busy}>{busy ? 'Please wait…' : mode === 'signup' ? 'Sign up' : 'Log in'}</button>
          {mode === 'signup' ? (
            <p className="muted small center">By continuing, you agree to our Terms of Service and Privacy Policy.</p>
          ) : (
            <p className="center"><button type="button" className="linkbtn" onClick={() => void handleForgotPassword()}>Forgot your password?</button></p>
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
    // Emoji tile sits behind the photo: if the image is missing/slow the
    // card shows the gradient + emoji, never the img alt text stamped on top.
    return (
      <>
        <span className="cover-emoji" aria-hidden>{lot.emoji}</span>
        {image && (
          <img
            className="cover-img"
            src={image}
            alt=""
            onError={(e) => { e.currentTarget.style.display = 'none'; }}
          />
        )}
      </>
    );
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

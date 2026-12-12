import { Suspense, lazy, useEffect, useMemo, useRef, useState } from 'react';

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
  listingPrice,
  loadSellerStore,
  saveSellerStore,
  type Listing,
  type ScheduledShow,
  type SellerStore,
} from './seller-store';
import {
  CreateListingPage,
  InventoryPage,
  ProfileShopPage,
  ScheduleShowPage,
  SellerHubPage,
  ShowDetailPage,
} from './seller-pages';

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
type View = 'home' | 'categories' | 'seller' | 'orders' | 'dashboard' | 'settings' | 'createlisting' | 'inventory' | 'scheduleshow' | 'profileshop' | 'showdetail';
type WsEventMsg = {
  type?: string; product_id?: number; amount?: string; current_price?: string;
  remaining_seconds?: number; username?: string; user_id?: number; text?: string; status?: string; detail?: string;
  created_at?: string;
  messages?: { username?: string; user_id?: number; text?: string; created_at?: string }[];
  // Sequential auction workflow fields (server-authoritative timer sync).
  ends_at?: string; server_time?: number; sudden_death?: boolean; is_sudden_death?: boolean;
  mode?: string; bid_count?: number; winner_username?: string | null; winner_id?: number | null;
  stock_remaining?: number; price?: string; pinned_product_id?: number | null;
  auction?: { product_id?: number; ends_at?: string; remaining_seconds?: number; server_time?: number; sudden_death?: boolean } | null;
  product?: {
    id?: number; status?: string; current_price?: string; stock?: number;
    listing_type?: string; sudden_death?: boolean; auction_ends_at?: string | null;
    title?: string; category?: string;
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
const incrementFor = (amount: number) =>
  amount < 20 ? 1 : amount < 100 ? 2 : amount < 300 ? 5 : 10;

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

type ApiStream = { id: number; seller_id: number; title: string; category: string; status: string; viewer_count: number };
type ApiProduct = {
  id: number; stream_id: number; seller_id: number; title: string; description: string;
  category: string; condition: string; image_url: string; video_url: string;
  starting_price: string; buy_now_price: string | null;
  current_price: string; status: string; queue_position: number;
  listing_type?: string; stock?: number; min_increment?: string | null;
  auction_ends_at?: string | null; sudden_death?: boolean;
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
      category: p.category,
      listingType: p.listing_type === 'buy_now' ? 'buy_now' : 'auction',
      stock: p.stock ?? 1,
      minIncrement: p.min_increment ? Number(p.min_increment) : undefined,
      suddenDeath: !!p.sudden_death,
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

  // ---- Seller Hub / listing flow / scheduled shows (device-local store) ----
  const [sellerStore, setSellerStore] = useState<SellerStore>(() => loadSellerStore(user?.id ?? 'seed'));
  useEffect(() => { saveSellerStore(sellerStore); }, [sellerStore]);
  const [sellMenuOpen, setSellMenuOpen] = useState(false);
  const [listingIntent, setListingIntent] = useState<{ id?: string; returnShowId?: string; nonce: number } | null>(null);
  const [schedulePreset, setSchedulePreset] = useState<{ showId?: string; listingId?: string; step?: number } | null>(null);
  const [detailShowId, setDetailShowId] = useState<string | null>(null);
  const [shopSeller, setShopSeller] = useState<{ id: string | number; name: string } | null>(null);
  const openCreateListing = (opts?: { id?: string; returnShowId?: string }) => {
    setListingIntent({ id: opts?.id, returnShowId: opts?.returnShowId, nonce: Date.now() });
    setView('createlisting');
    setOpenRoomId(null);
    window.scrollTo({ top: 0 });
  };
  const createBackendProduct = async (listing: Listing, streamId: number): Promise<ApiProduct | null> => {
    if (!token || listing.format === 'giveaway') return null;
    const firstMedia = listing.media[0]?.url || '';
    const imageUrl = /^https?:\/\//i.test(firstMedia) || firstMedia.startsWith('/media/') ? firstMedia : '';
    try {
      return await apiJson<ApiProduct>(`/streams/${streamId}/products`, {
        method: 'POST',
        token,
        body: {
          title: listing.title || 'Untitled',
          description: listing.description || 'Listed from Seller Hub.',
          category: listing.category || 'Collectibles',
          condition: listing.condition || 'As described',
          image_url: imageUrl,
          video_url: '',
          starting_price: String(Math.max(1, listingPrice(listing) || 1)),
          buy_now_price: listing.format === 'buy_now' ? String(Math.max(1, listingPrice(listing) || 1)) : null,
          listing_type: listing.format,
          stock: Math.max(1, effectiveQty(listing) || 1),
          min_increment: null,
        },
      });
    } catch {
      return null;
    }
  };
  const publishListingToBackend = async (listing: Listing) => {
    if (!token) return;
    let updated = listing;
    for (const showId of listing.showIds) {
      const show = sellerStore.shows.find((s) => s.id === showId);
      if (!show?.streamId || updated.productId) continue;
      const p = await createBackendProduct(updated, show.streamId);
      if (p) updated = { ...updated, productId: p.id, streamId: show.streamId };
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
      const created: Record<string, number> = {};
      for (const lid of show.listingIds) {
        const listing = sellerStore.listings.find((l) => l.id === lid);
        if (!listing || listing.productId) continue;
        const p = await createBackendProduct(listing, stream.id);
        if (p) created[listing.id] = p.id;
      }
      setSellerStore((prev) => ({
        ...prev,
        shows: prev.shows.map((s) => (s.id === show.id ? { ...s, streamId: stream.id, status: 'live' } : s)),
        listings: prev.listings.map((l) => (created[l.id] ? { ...l, productId: created[l.id], streamId: stream.id } : l)),
      }));
      fetchBackendRooms().then((fresh) => { if (fresh.length) setRooms(fresh); }).catch(() => {});
      setOpenRoomId(`be-stream-${stream.id}`);
      setToast('🔴 You are LIVE!');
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
    }));
    setToast(`Bought “${listing.title}” (demo checkout).`);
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
    const ev = msg.type ?? '';
    // Pin/showcase + store sync: switch the stage to the pinned lot and
    // refresh stock/status/prices on the affected lot.
    if (ev === 'item:pinned' || ev === 'store:updated' || ev === 'buy_now:claimed') {
      const pid = msg.product_id ?? msg.product?.id;
      if (pid === undefined) return;
      setRooms((prev) => prev.map((r) => {
        if (r.id !== roomId) return r;
        const idx = r.lots.findIndex((l) => l.backendId === pid);
        if (idx < 0) return r;
        const lots = r.lots.map((l, i) => {
          if (i !== idx) return l;
          const p = msg.product;
          return {
            ...l,
            backendStatus: p?.status ?? l.backendStatus,
            currentBid: p?.current_price ? Number(p.current_price) : l.currentBid,
            stock: ev === 'buy_now:claimed' ? (msg.stock_remaining ?? l.stock) : (p?.stock ?? l.stock),
            listingType: p?.listing_type === 'buy_now' ? 'buy_now' as const : l.listingType,
            suddenDeath: p?.sudden_death ?? l.suddenDeath,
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
        // Stay on the sold lot so the winner banner shows; the seller
        // moves on with Next Item (item:pinned switches the stage).
        const winnerText = msg.winner_username || msg.username || 'the high bidder';
        return {
          ...r, lots,
          chat: [...r.chat.slice(-99), { user: 'System', text: msg.status === 'sold' ? `Sold to @${winnerText} for ${fmt(Number(msg.amount ?? 0))}!` : 'Auction ended — no winning bid.' }],
        };
      }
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
                  chat: [...r.chat.slice(-99), { user: 'System', text: soldNow ? `Sold to you for ${fmt(Number(p.current_price))}!` : `You bid ${fmt(amount)} — confirmed by the backend.` }],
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

  const toggleFollow = (handle: string) => {
    requireUser(() => {
      setFollowing((prev) =>
        prev.includes(handle) ? prev.filter((h) => h !== handle) : [...prev, handle],
      );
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

  return (
    <div className={'app' + (view === 'categories' && !openRoom ? ' cat-dark' : '') + (openRoom ? ' room-full' : '')}>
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
            onClick={() => setToast(user ? 'No new messages — chat lives inside each live room.' : 'Log in to see your messages.')}
          >
            💬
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
          token={token}
          onWsEvent={(msg) => handleWsEvent(openRoom.id, msg)}
          notify={setToast}
          onLotAdded={(newLot) =>
            setRooms((prev) => prev.map((r) => (r.id === openRoom.id ? { ...r, lots: [...r.lots, newLot] } : r)))
          }
          onViewShop={() => { setShopSeller({ id: openRoom.backendSellerId ?? openRoom.handle, name: openRoom.seller }); setOpenRoomId(null); setView('profileshop'); }}
          giveawayListings={sellerStore.listings.filter((l) => l.format === 'giveaway' && ((l.productId !== undefined && openRoom.lots.some((x) => x.backendId === l.productId)) || l.showIds.some((sid) => sellerStore.shows.find((s) => s.id === sid)?.streamId === openRoom.backendId)))}
          onStartGiveaway={(listing) => {
            const candidates = [...new Set([...openRoom.lots.flatMap((x) => x.bids.map((b) => b.user)), ...openRoom.chat.map((c) => c.user)])].filter((u) => u !== openRoom.seller && u !== 'System' && u !== 'Product Assistant');
            if (!candidates.length) { setToast('No eligible viewers yet — wait for bids or chat first.'); return; }
            const winner = candidates[Math.floor(Math.random() * candidates.length)];
            setSellerStore((prev) => ({ ...prev, listings: prev.listings.map((l) => (l.id === listing.id ? { ...l, status: 'sold' } : l)) }));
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
          orders={backendOrders}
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
          go={go}
        />
            ) : !sellerOnly && (view === 'createlisting' || view === 'inventory' || view === 'scheduleshow' || view === 'dashboard') ? (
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
          onGoLive={goLiveShow}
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
            onGoLive={goLiveShow}
            onBuyListing={buyListingLocal}
            onBack={() => setView('home')}
            notify={setToast}
          />
        );
      })()
      : view === 'profileshop' ? (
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
          <span className="mobile-nav-icon" aria-hidden>🔍</span>Browse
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

/* Pastel tile backgrounds, like the category tiles in the Whatnot app. */
const TILE_BG = ['#ffe414', '#f3ece4', '#f7ecd2', '#e8eff7', '#f7e8ee', '#eef3e4', '#f3ece4', '#e8eff7', '#f7ecd2', '#f7e8ee', '#eef3e4'];

/* Home tile row: For You + Trending, then EVERY category (sideways scroll),
   each tile filtering the feed exactly like the Categories page grid. */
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
}) {
  const { rooms, category, setCategory, following } = props;
  return (
    <main>
      <section>
        <div className="cat-tiles" role="tablist" aria-label="Categories">
          {HOME_TILES.map((t, i) => (
            <button
              key={t.value}
              role="tab"
              aria-selected={category === t.value}
              className={'cat-tile' + (category === t.value ? ' active' : '')}
              style={category === t.value ? undefined : { background: TILE_BG[i % TILE_BG.length] }}
              onClick={() => setCategory(t.value)}
            >
              <span className="tile-label">{t.label}</span>
              <span className="tile-emoji" aria-hidden>{t.emoji}</span>
            </button>
          ))}
        </div>

        {rooms.length === 0 ? (
          <p className="empty">{props.totalRooms === 0 ? 'No live shows right now. Sellers can go live from My Studio — buyers save a card in Activity before bidding.' : 'No live shows match your search. Try another category or clear the search.'}</p>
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
                      <span>★ {room.rating.toFixed(1)} · 🚚 {'<1d'}</span>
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

function CategoriesPage(props: { onPick: (name: string, isSearch?: boolean) => void }) {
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
  onLotAdded?: (lot: Lot) => void;
  onViewShop?: () => void;
  giveawayListings?: Listing[];
  onStartGiveaway?: (listing: Listing) => void;
  onEnterGiveaway?: (listing: Listing) => void;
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

  const minBid = lot.currentBid + (lot.minIncrement ?? incrementFor(lot.currentBid));
  const iAmWinning = !!props.user && !!lot.bids[0] && (lot.bids[0].userId !== undefined ? lot.bids[0].userId === props.user.id : lot.bids[0].user === props.user.name);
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
  // Camera choice persists for the whole show (and across room re-entry):
  // switching items must never turn the seller's camera off.
  const [stageMode, setStageMode] = useState<'image' | 'camera'>(() => {
    try {
      return sessionStorage.getItem(`stage-mode-${room.backendId}`) === 'camera' ? 'camera' : 'image';
    } catch {
      return 'image';
    }
  });
  useEffect(() => {
    try {
      sessionStorage.setItem(`stage-mode-${room.backendId}`, stageMode);
    } catch { /* ignore */ }
  }, [stageMode, room.backendId]);
  // Sequential auction controls + store drawer.
  const [durationSel, setDurationSel] = useState<10 | 15 | 30>(30);
  const [suddenSel, setSuddenSel] = useState(false);
  const [storeOpen, setStoreOpen] = useState(false);
  const [storeTab, setStoreTab] = useState<'queue' | 'buy' | 'sold' | 'giveaway' | 'offers' | 'tips'>('queue');
  const [newProto, setNewProto] = useState(false);
  const serverOffsetRef = useRef(0);
  // Add-to-queue form (seller): title, price, listing type, stock.
  const [newLotTitle, setNewLotTitle] = useState('');
  const [newLotPrice, setNewLotPrice] = useState('10');
  const [newLotType, setNewLotType] = useState<'auction' | 'buy_now'>('auction');
  const [newLotStock, setNewLotStock] = useState('1');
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
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data as string) as WsEventMsg;
          if (typeof msg.server_time === 'number') {
            serverOffsetRef.current = msg.server_time - Date.now();
            setNewProto(true);
          }
          const endsAt = msg.ends_at ?? (msg.type === 'connected' ? msg.auction?.ends_at : undefined);
          const rem = typeof msg.remaining_seconds === 'number' ? msg.remaining_seconds : (msg.type === 'connected' ? msg.auction?.remaining_seconds : undefined);
          if (endsAt) {
            setEndsAtMs(Date.parse(endsAt));
          } else if (typeof rem === 'number' && (msg.type?.includes('auction') || msg.type?.includes('bid'))) {
            setEndsAtMs(Date.now() + serverOffsetRef.current + rem * 1000);
          }
          if (msg.type === 'item:pinned') { setEndsAtMs(null); setRemainingSec(null); }
          if (msg.type === 'auction:ended' || msg.type === 'auction_ended') { setEndsAtMs(null); setRemainingSec(0); }
          onWsEventRef.current(msg);
        } catch { /* ignore non-JSON frames */ }
      };
    };
    connect();
    return () => { cancelled = true; if (retry) clearTimeout(retry); ws?.close(); };
  }, [room.backendId, props.token]);

  useEffect(() => {
    if (endsAtMs === null) return;
    const tick = () => setRemainingSec(Math.max(0, (endsAtMs - (Date.now() + serverOffsetRef.current)) / 1000));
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
  const handlePinItem = (productId: number) => {
    if (sendWs({ type: 'pin_item', product_id: productId })) return;
    props.notify('Live connection closed — reconnecting…');
  };
  const handleStartAuction = () => {
    if (lot.backendId === undefined) return;
    if (newProto) {
      if (sendWs({ type: 'start_auction', product_id: lot.backendId, duration_seconds: durationSel, sudden_death: suddenSel })) return;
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
  const handleBuyNowItem = (target: Lot) => {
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
  const handleAddLot = (e: React.FormEvent) => {
    e.preventDefault();
    if (room.backendId === undefined || !props.token || !newLotTitle.trim()) return;
    const price = Math.max(1, Number(newLotPrice) || 1);
    apiJson<ApiProduct>(`/streams/${room.backendId}/products`, {
      method: 'POST',
      token: props.token,
      body: {
        title: newLotTitle.trim(),
        description: 'Added live from the show queue.',
        category: room.category,
        condition: 'As described',
        starting_price: String(price),
        buy_now_price: newLotType === 'buy_now' ? String(price) : null,
        listing_type: newLotType,
        stock: Math.max(0, Number(newLotStock) || 1),
        min_increment: null,
      },
    })
      .then((p) => {
        props.onLotAdded?.({
          id: `be-product-${p.id}`,
          backendId: p.id,
          backendStatus: p.status,
          title: p.title,
          detail: p.description || 'Listed from your studio.',
          condition: p.condition || 'As described',
          emoji: emojiForCategory(p.category),
          category: p.category,
          listingType: p.listing_type === 'buy_now' ? 'buy_now' : 'auction',
          stock: p.stock ?? 1,
          suddenDeath: !!p.sudden_death,
          videoUrl: p.video_url || undefined,
          imageUrl: p.image_url || undefined,
          hue: hueForString(p.title),
          startPrice: Number(p.starting_price),
          currentBid: Number(p.current_price),
          buyNow: p.buy_now_price ? Number(p.buy_now_price) : undefined,
          endsInSec: 0,
          bids: [],
        });
        setNewLotTitle('');
        props.notify(`“${p.title}” added to the queue.`);
      })
      .catch((err) => props.notify(err instanceof ApiError ? err.message : 'Could not add lot — try again.'));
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
          <div className="stage-bg" aria-hidden>
            <LotMedia lot={lot} variant="stage" />
          </div>
          <div className="stage-head">
            <div className="stage-head-left">
              <span className="avatar" aria-hidden>{room.seller.slice(0, 1)}</span>
              <span className="stage-head-meta">
                <strong>{room.seller}</strong>
                <span>★ {room.rating.toFixed(1)} · 🚚 {'<1d'}</span>
              </span>
              <button className={'btn small' + (props.following ? ' ghost' : ' primary')} onClick={props.onFollow}>
                {props.following ? 'Following' : 'Follow'}
              </button>
            </div>
            <div className="stage-head-right">
              <button className="head-pill-btn" aria-label="Top supporters" onClick={() => props.notify('👑 Top supporters get a shout-out in chat!')}>👑</button>
              <span className="viewers-pill"><span className="viewers-dot" />{room.viewers >= 1000 ? `${(room.viewers / 1000).toFixed(1).replace(/\.0$/, '')}K` : room.viewers.toLocaleString()}</span>
              <button className="head-pill-btn" aria-label="Back to all shows" onClick={props.onBack}>⌄</button>
            </div>
          </div>
          <Suspense fallback={null}>
            <LiveKitStage
              streamId={room.backendId}
              authToken={props.token}
              isPublisher={isOwner}
              cameraFirst={stageMode === 'camera'}
              enabled={!showEnded && (!isOwner || stageMode === 'camera')}
              apiUrl={API_URL}
              title={lot.title}
              fallback={null}
            />
          </Suspense>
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
          <div className="right-rail">
            <button type="button" className="rail-btn" onClick={() => props.notify('More actions are coming soon to this demo room.')} aria-label="More">
              <span className="rail-icon" aria-hidden>•••</span><span>More</span>
            </button>
            <button type="button" className="rail-btn" onClick={() => props.notify('🎬 Clips are not available in this demo yet.')} aria-label="Clip">
              <span className="rail-icon" aria-hidden>🎬</span><span>Clip</span>
            </button>
            <button type="button" className="rail-btn" onClick={() => props.notify('🚀 Boost is not available in this demo yet.')} aria-label="Boost">
              <span className="rail-icon" aria-hidden>🚀</span><span>Boost</span>
            </button>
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
              <span className="rail-badge">{room.viewers >= 1000 ? `${(room.viewers / 1000).toFixed(1).replace(/\.0$/, '')}K` : room.viewers}</span>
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
        </section>

        <aside className="room-side">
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

          <div className="bid-box">
            <div className="bid-head">
              <span className="bid-thumb" aria-hidden><LotMedia lot={lot} variant="cover" /></span>
              <div>
                <span className="muted small">{lot.listingType === 'buy_now' ? 'Buy It Now price' : lot.backendStatus === 'pinned' ? 'Starting price' : 'Current bid'}</span>
                <strong className="bid-amount">{fmt(lot.listingType === 'buy_now' ? (lot.buyNow ?? lot.currentBid) : lot.currentBid)}</strong>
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
                      onClick={() => setStageMode('camera')}
                    >
                      🎥 My camera — preview first
                    </button>
                  </div>
                  {stageMode === 'camera' && (
                    <span className="muted small block">
                      Check yourself in the camera preview above, then start the auction below.
                    </span>
                  )}
                </div>
                <div className="seller-dock">
                  <div className="dock-row">
                    <span className="muted small">Duration</span>
                    {([10, 15, 30] as const).map((d) => (
                      <button
                        key={d}
                        type="button"
                        className={'duration-chip' + (durationSel === d ? ' active' : '')}
                        onClick={() => setDurationSel(d)}
                      >
                        {d}s
                      </button>
                    ))}
                  </div>
                  <label className="check dock-check">
                    <input type="checkbox" checked={suddenSel} disabled={lot.backendStatus === 'live'} onChange={(e) => setSuddenSel(e.target.checked)} />
                    ⚡ Sudden Death (timer never extends)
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
                    <p className="muted small">Buy It Now item — buyers purchase instantly at {fmt(lot.buyNow ?? lot.currentBid)} while you're live. Stock left: {lot.stock ?? 0}</p>
                  )}
                </div>
              </>
            )}
            {!lot.sold && lot.listingType === 'buy_now' ? (
              <div className="buy-now-box">
                <p className="winning">🛍️ Buy It Now · {fmt(lot.buyNow ?? lot.currentBid)} · {lot.stock ?? 0} left</p>
                {!isOwner && (
                  <button className="btn yellow big full" disabled={(lot.stock ?? 0) <= 0} onClick={() => handleBuyNowItem(lot)}>
                    {(lot.stock ?? 0) <= 0 ? 'Sold out' : `Buy Now · ${fmt(lot.buyNow ?? lot.currentBid)}`}
                  </button>
                )}
              </div>
            ) : !lot.sold && (
              lot.backendId !== undefined && lot.backendStatus !== 'live' ? (
                <p className="winning">{isOwner ? (lot.backendStatus === 'pinned' ? 'Item pinned — buyers can see it now. Press Start Auction when ready.' : 'Pin this lot to showcase it, then start the auction.') : 'Waiting for host to start…'}</p>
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
                      Buy Now · {fmt(lot.buyNow)}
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
                  {newLotType === 'buy_now' && (
                    <input type="number" min="0" value={newLotStock} onChange={(e) => setNewLotStock(e.target.value)} placeholder="Stock" aria-label="Stock" style={{ width: 64 }} />
                  )}
                  <button className="btn primary small" type="submit">Add</button>
                </div>
              </form>
            )}
            <ul className="bid-list">
              {room.lots.map((l, i) => (
                <li key={l.id} className="queue-row">
                  <button className="lot-link" onClick={() => props.onProduct(l)}>
                    {l.emoji} {l.title} — {l.listingType === 'buy_now' ? `${fmt(l.buyNow ?? l.currentBid)} · Buy It Now · ${l.stock ?? 0} left` : l.sold ? `sold ${fmt(l.currentBid)}` : fmt(l.currentBid)}
                  </button>
                  {i === room.lotIndex && l.backendStatus === 'live' && <span className="live-dot"> live</span>}
                  {i === room.lotIndex && l.backendStatus === 'pinned' && <span className="live-dot"> 📌 pinned</span>}
                  {isOwner && l.backendId !== undefined && l.listingType !== 'buy_now' && !l.sold && l.backendStatus !== 'sold' && l.backendStatus !== 'unsold' && i !== room.lotIndex && (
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
                      <span className="lot-emoji" style={{ background: '#eee' }}>{l.emoji}</span>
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
                      <span className="lot-emoji" style={{ background: '#eee' }}>{l.emoji}</span>
                      <span className="store-row-meta">
                        <strong>{l.title}</strong>
                        <span className="muted small">{fmt(l.buyNow ?? l.currentBid)} · {l.stock ?? 0} left</span>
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
                      <span className="lot-emoji" style={{ background: '#eee' }}>{l.emoji}</span>
                      <span className="store-row-meta">
                        <strong>{l.title}</strong>
                        <span className="muted small">Sold {fmt(l.currentBid)}{l.bids[0] ? ` to ${l.bids[0].user}` : ''}</span>
                      </span>
                      <span className="paid">✓ Sold</span>
                    </div>
                  ))
              )}
              {storeTab === 'giveaway' && (
                (props.giveawayListings ?? []).length === 0
                  ? <p className="muted center">No giveaways in this show yet.</p>
                  : (props.giveawayListings ?? []).map((l) => (
                    <div key={l.id} className="store-row">
                      <span className="lot-emoji" style={{ background: '#eee' }}>{emojiForCategory(l.category)}</span>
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
                  ))
              )}
              {storeTab === 'offers' && <p className="muted center">No offers yet — buyers can make offers on Buy It Now items.</p>}
              {storeTab === 'tips' && (
                <div className="tips-row">
                  <p className="muted small">Enjoying the show? Send a tip (demo):</p>
                  <div className="dock-row">
                    {[1, 3, 5, 10].map((a) => (
                      <button key={a} type="button" className="btn ghost small" onClick={() => props.notify(`Thanks for the £${a} tip! 💛`)}>£{a}</button>
                    ))}
                  </div>
                </div>
              )}
            </div>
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
      <span className="lot-emoji lg" style={{ background: '#eee' }}>{o.emoji}</span>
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
                <span className="lot-emoji lg" style={{ background: '#eee' }}>{emojiForCategory(b.category)}</span>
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

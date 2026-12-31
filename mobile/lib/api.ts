import AsyncStorage from '@react-native-async-storage/async-storage';
import Constants from 'expo-constants';
import { Platform } from 'react-native';

export const C = {
  bg: '#ffffff',
  card: '#ffffff',
  border: '#E8E6E3',
  text: '#161415',
  heading: '#282527',
  muted: '#6B6769',
  input: '#F4F3F2',
  pink: '#161415',
  pinkLight: '#D81F36',
  live: '#D81F36',
  yellow: '#FFE406',
  yellowPressed: '#F2D600',
  onYellow: '#282527',
  green: '#12805C',
  urgent: '#C2410C',
  error: '#D92D20',
  link: '#1A73E8',
};

export type User = {
  id: number;
  email: string;
  username: string;
  full_name: string;
  role: string;
  country: string;
  is_admin?: boolean;
  created_at?: string;
};

export type StreamRaw = {
  id: number;
  seller_id: number;
  seller_name?: string;
  seller_username?: string;
  title: string;
  category: string;
  cover_url?: string;
  status: string;
  viewer_count: number;
  sequential?: boolean;
  planned_lot_count?: number | null;
  lot_count?: number | null;
  current_lot?: number | null;
  video_mode?: string;
  recorded_video_url?: string;
  video_duration_seconds?: number | null;
  video_thumbnail_url?: string;
  video_paused?: boolean;
  video_pause_started_at?: string | null;
  video_total_paused_seconds?: number;
  scheduled_at?: string | null;
  started_at?: string | null;
  last_seen_at?: string | null;
};

export type DmMsg = {
  id: number;
  sender_id: number;
  recipient_id: number;
  sender_username: string;
  body: string;
  created_at: string;
  read_at?: string | null;
};

export type Conversation = {
  user_id: number;
  username: string;
  full_name: string;
  role?: string;
  last_body: string;
  last_at: string;
  unread_count?: number;
};

export type ProductRaw = {
  id: number;
  stream_id: number;
  seller_id: number;
  title: string;
  description: string;
  category: string;
  condition: string;
  image_url: string;
  video_url: string;
  starting_price: string;
  buy_now_price: string | null;
  current_price: string;
  status: string;
  queue_position: number;
  listing_type?: string;
  stock?: number;
  lot_number?: number | null;
  lot_total?: number | null;
  allow_pre_bids?: boolean;
  accept_offers?: boolean;
  flash_sale?: boolean;
  flash_price?: string | null;
  flash_ends_at?: string | null;
  auction_ends_at?: string | null;
  duration_seconds?: number;
  sudden_death?: boolean;
  giveaway_duration_seconds?: number;
  giveaway_state?: string;
  giveaway_ends_at?: string | null;
  giveaway_winner_user_id?: number | null;
  giveaway_winner_username?: string | null;
  giveaway_drawn_at?: string | null;
  giveaway_entrants_count?: number;
};

export type OfferRaw = {
  id: number;
  product_id: number;
  stream_id: number;
  buyer_id: number;
  seller_id: number;
  amount: string;
  status: string;
  buyer_username?: string | null;
  username?: string | null;
};

export type ShippingAddress = {
  full_name?: string;
  line: string;
  line2?: string;
  city: string;
  state: string;
  postcode: string;
  country: string;
  phone: string;
};

export type AddressBookEntry = ShippingAddress & {
  id: number;
  full_name: string;
  line2: string;
  is_default_shipping: boolean;
  is_return_address: boolean;
  created_at?: string | null;
};

export type NotificationRaw = {
  id: number;
  type: string;
  title: string;
  body: string;
  data: Record<string, unknown> | null;
  is_read: boolean;
  created_at: string;
};

export type OrderRaw = {
  id: number;
  product_id: number;
  stream_id: number;
  buyer_id: number;
  seller_id: number;
  amount: string;
  product_title?: string;
  lot_number?: number | null;
  status: string;
  payment_status?: string;
  payment_intent_id?: string | null;
  shipping_address?: ShippingAddress | null;
};

export type PaymentMethodRaw = {
  id: number;
  brand: string;
  last4: string;
  is_default: boolean;
};

export type FeedRoom = { stream: StreamRaw; products: ProductRaw[] };

export function apiBase(): string {
  const fromEnv = (process.env.EXPO_PUBLIC_API_URL || '').trim();
  if (fromEnv) return fromEnv.replace(/\/$/, '');
  // Cloud backend (same one the PWA uses) — works with no PC running.
  // For local backend testing, set EXPO_PUBLIC_API_URL=http://<lan-ip>:8000.
  void Constants;
  return 'https://whatnot-clone5.onrender.com';
}

export const wsBase = () => apiBase().replace(/^http/, 'ws');

/** Phoenix Live Service (chat + auction relay), same as the PWA. */
export const PHOENIX_URL = (process.env.EXPO_PUBLIC_LIVE_SERVICE_URL || 'wss://whatnot-live.onrender.com').replace(/\/$/, '');

/** Resolve a stored media path (uploaded "/media/..." or a pasted link) to a playable URL. */
export function mediaSrc(url?: string | null): string | undefined {
  const u = (url ?? '').trim();
  if (!u) return undefined;
  if (/^(https?:|blob:|data:)/i.test(u)) return u;
  return u.startsWith('/') ? `${apiBase()}${u}` : `${apiBase()}/${u}`;
}

/**
 * Upload a picked image to POST /media/image; returns its /media URL.
 * Native FormData wants {uri, name, type}; web wants a real Blob/File
 * (sending the RN object shape on web uploads "[object Object]" and
 * the backend rightly rejects it with 422).
 *
 * Native uploads go through XMLHttpRequest (React Native's networking)
 * instead of fetch: Expo's fetch cannot send a {uri, name, type} part
 * ("Unsupported FormDataPart implementation"), while RN's XHR streams
 * the file from its URI natively.
 */
export async function uploadMediaImage(
  token: string,
  uri: string,
  name: string,
  mimeType: string,
): Promise<string> {
  const form = new FormData();
  let status = 0;
  let raw = '';
  if (Platform.OS === 'web') {
    const blob = await (await fetch(uri)).blob();
    form.append('file', blob, name);
    const res = await fetch(`${apiBase()}/media/image`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    });
    status = res.status;
    raw = await res.text();
  } else {
    form.append('file', { uri, name, type: mimeType } as never);
    ({ status, raw } = await new Promise<{ status: number; raw: string }>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', `${apiBase()}/media/image`);
      xhr.setRequestHeader('Authorization', `Bearer ${token}`);
      xhr.onload = () => resolve({ status: xhr.status, raw: xhr.responseText || '' });
      xhr.onerror = () => reject(new Error('Upload failed — check your internet connection'));
      xhr.ontimeout = () => reject(new Error('Upload timed out — try a smaller image'));
      xhr.send(form as never);
    }));
  }
  let data: { url?: string; detail?: string } | null = null;
  try {
    data = JSON.parse(raw) as { url?: string; detail?: string };
  } catch {
    data = null;
  }
  if (status < 200 || status >= 300 || !data?.url) {
    throw new Error(typeof data?.detail === 'string' ? data.detail : `Upload failed (${status})`);
  }
  return data.url;
}

/**
 * Upload a picked recorded video to POST /media/video (seller only,
 * 100 MB cap server-side); returns its /media URL. Progress via XHR
 * upload events (native); web falls back to fetch without progress.
 */
export async function uploadMediaVideo(
  token: string,
  uri: string,
  name: string,
  mimeType: string,
  onProgress?: (pct: number) => void,
): Promise<string> {
  const form = new FormData();
  let status = 0;
  let raw = '';
  if (Platform.OS === 'web') {
    const blob = await (await fetch(uri)).blob();
    form.append('file', blob, name);
    const res = await fetch(`${apiBase()}/media/video`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    });
    status = res.status;
    raw = await res.text();
    onProgress?.(100);
  } else {
    form.append('file', { uri, name, type: mimeType } as never);
    ({ status, raw } = await new Promise<{ status: number; raw: string }>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', `${apiBase()}/media/video`);
      xhr.setRequestHeader('Authorization', `Bearer ${token}`);
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable && e.total > 0) onProgress?.(Math.min(100, Math.round((e.loaded / e.total) * 100)));
      };
      xhr.onload = () => resolve({ status: xhr.status, raw: xhr.responseText || '' });
      xhr.onerror = () => reject(new Error('Upload failed — check your internet connection'));
      xhr.ontimeout = () => reject(new Error('Upload timed out — try again'));
      xhr.send(form as never);
    }));
  }
  let data: { url?: string; detail?: string } | null = null;
  try {
    data = JSON.parse(raw) as { url?: string; detail?: string };
  } catch {
    data = null;
  }
  if (status < 200 || status >= 300 || !data?.url) {
    throw new Error(typeof data?.detail === 'string' ? data.detail : `Upload failed (${status})`);
  }
  return data.url;
}

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function apiJson<T>(
  path: string,
  opts: { method?: string; body?: unknown; token?: string | null } = {},
): Promise<T> {
  const method = opts.method ?? 'GET';
  // Retry network failures (and transient 5xx on reads) with backoff for
  // reads and auth/payment calls (covers free-tier backends waking from
  // sleep). Other POSTs are not retried, to avoid duplicating bids/orders.
  // Each attempt has a timeout; retryable calls give up after ~55s total.
  const retryable =
    method === 'GET' || path.startsWith('/auth/') || path.startsWith('/payments/');
  const delays = [2000, 4000, 7000, 10000, 14000];
  const budgetMs = retryable ? 55000 : 20000;
  const startedAt = Date.now();
  let lastError: unknown = null;
  for (let attempt = 0; ; attempt++) {
    const elapsed = Date.now() - startedAt;
    if (attempt > 0) {
      if (!retryable || elapsed >= budgetMs) break;
      await new Promise((r) => setTimeout(r, delays[attempt - 1] ?? 5000));
      if (Date.now() - startedAt >= budgetMs) break;
    }
    const remaining = budgetMs - (Date.now() - startedAt);
    const timeoutMs = retryable ? Math.min(20000, Math.max(3000, remaining)) : 20000;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    let res: Response;
    try {
      res = await fetch(`${apiBase()}${path}`, {
        method,
        headers: {
          'Content-Type': 'application/json',
          ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
        },
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        signal: ctrl.signal,
      });
    } catch (err) {
      // Technical details go to the dev console only — never to the UI.
      console.warn(`[api] ${method} ${path} attempt ${attempt + 1} failed`, err);
      lastError = err;
      continue;
    } finally {
      clearTimeout(timer);
    }
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      const transient = res.status === 502 || res.status === 503 || res.status === 504;
      const detail = (data as { detail?: unknown } | null)?.detail;
      let message: string;
      if (res.status >= 500) {
        message = 'Something went wrong on our side. Please try again.';
      } else if (typeof detail === 'string') {
        message = detail;
      } else if (Array.isArray(detail)) {
        message = detail.map((d) => (d as { msg?: string })?.msg ?? 'Invalid input').join('; ');
      } else {
        message = 'Request failed. Please try again.';
      }
      const apiErr = new ApiError(res.status, message);
      // A sleeping backend often answers 502/503 while it wakes: retry reads.
      if (retryable && transient && method === 'GET' && Date.now() - startedAt < budgetMs) {
        console.warn(`[api] ${method} ${path} attempt ${attempt + 1} -> ${res.status} (retrying)`);
        lastError = apiErr;
        continue;
      }
      throw apiErr;
    }
    return data as T;
  }
  console.warn(`[api] ${method} ${path} failed after retries`, lastError);
  throw new ApiError(0, 'Could not connect. Check your connection and try again.');
}

let feedCache: { at: number; data: FeedRoom[] } | null = null;
let feedInflight: Promise<FeedRoom[]> | null = null;
const FEED_TTL_MS = 20000;

/** Buyer feed: live+scheduled only server-side (ended excluded), capped,
 *  shared in-memory cache + in-flight dedupe so Home/Categories tab
 *  switches within the TTL render instantly with no network. `force`
 *  (pull-to-refresh / live-feed events) bypasses the TTL. On network
 *  failure a stale cache is returned instead of an empty screen. */
export async function fetchFeed(force = false): Promise<FeedRoom[]> {
  if (!force && feedCache && Date.now() - feedCache.at < FEED_TTL_MS) {
    return feedCache.data;
  }
  if (feedInflight) return feedInflight;
  feedInflight = (async () => {
    try {
      const streams = await apiJson<StreamRaw[]>('/streams?status=live,scheduled&limit=24');
      // Products for every stream in parallel (was sequential — one round
      // trip per extra show before first paint).
      const data = await Promise.all(
        streams.map(async (s) => ({
          stream: s,
          products: await apiJson<ProductRaw[]>(`/streams/${s.id}/products`).catch(
            () => [] as ProductRaw[],
          ),
        })),
      );
      feedCache = { at: Date.now(), data };
      return data;
    } catch (e) {
      if (feedCache) return feedCache.data;
      throw e;
    } finally {
      feedInflight = null;
    }
  })();
  return feedInflight;
}

/** Fire-and-forget backend warm-up (cold-start wake + cache priming). */
export function warmUpFeed(): void {
  void fetchFeed().catch(() => {});
}

/* -------------------------------- follows --------------------------------- */

export async function loadFollowingHandles(): Promise<string[]> {
  try {
    const v = await AsyncStorage.getItem('following-handles');
    const parsed = v ? JSON.parse(v) : [];
    return Array.isArray(parsed) ? parsed.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export async function saveFollowingHandles(handles: string[]): Promise<void> {
  try {
    await AsyncStorage.setItem('following-handles', JSON.stringify(handles));
  } catch {
    // storage is best-effort
  }
}

/** Seller ids this account follows on the backend (for go-live alerts). */
export async function fetchMyFollowSellerIds(token: string | null): Promise<number[]> {
  if (!token) return [];
  try {
    const rows = await apiJson<{ seller_id: number }[]>('/follows', { token });
    return rows.map((r) => r.seller_id);
  } catch {
    return [];
  }
}

export async function followSeller(token: string | null, sellerId: number): Promise<void> {
  if (!token) return;
  try {
    await apiJson(`/follows/${sellerId}`, { method: 'POST', token });
  } catch {
    return;
  }
  // Good moment (and the only automatic one) to ask for push permission:
  // the user just followed a seller, so "alert me when they go live" is
  // exactly what they want. Dynamic import avoids a push.ts <-> api.ts
  // cycle; failures are non-fatal (Account toggle remains available).
  try {
    const { promptPushPermissionAtGoodMoment } = await import('./push');
    void promptPushPermissionAtGoodMoment(token);
  } catch {
    // push prompt unavailable in this runtime
  }
}

export async function unfollowSeller(token: string | null, sellerId: number): Promise<void> {
  if (!token) return;
  await apiJson(`/follows/${sellerId}`, { method: 'DELETE', token }).catch(() => {});
}

/** Seller display name for a stream (backend hybrids, then fallback). */
export function sellerNameOf(stream: StreamRaw): string {
  return stream.seller_name || stream.seller_username || `Seller #${stream.seller_id}`;
}

// Per-install session (this device/app copy = one account at a time).
export async function loadSession(): Promise<{ user: User | null; token: string | null }> {
  try {
    const [u, t] = await AsyncStorage.multiGet(['session-user', 'session-token']);
    return {
      user: u[1] ? (JSON.parse(u[1]) as User) : null,
      token: t[1] ? (JSON.parse(t[1]) as string) : null,
    };
  } catch {
    return { user: null, token: null };
  }
}

export async function saveSession(user: User, token: string): Promise<void> {
  await AsyncStorage.multiSet([
    ['session-user', JSON.stringify(user)],
    ['session-token', JSON.stringify(token)],
  ]);
}

export async function clearSession(): Promise<void> {
  await AsyncStorage.multiRemove(['session-user', 'session-token']);
}

export const money = (v: string | number) => '£' + Number(v).toLocaleString('en-GB');

export const fmtTime = (s: number) => {
  const m = Math.floor(s / 60);
  const sec = s % 60;
  return m > 0 ? `${m}:${String(sec).padStart(2, '0')}` : `${sec}s`;
};

export function emojiFor(category: string, title = ''): string {
  const c = `${category} ${title}`.toLowerCase();
  if (c.includes('sneak') || c.includes('shoe') || c.includes('jordan')) return '👟';
  if (c.includes('comic') || c.includes('charizard') || c.includes('card')) return '🃏';
  if (c.includes('coin')) return '🪙';
  if (c.includes('beauty') || c.includes('lip') || c.includes('skin')) return '💄';
  if (c.includes('trend')) return '🔥';
  if (c.includes('car') || c.includes('truck')) return '🚗'; // after the card check above
  if (c.includes('dress')) return '👗';
  if (c.includes('money') || c.includes('cash') || c.includes('banknote')) return '💵';
  if (c.includes('toy')) return '🧸';
  if (c.includes('fashion') || c.includes('cloth') || c.includes('jacket')) return '👕';
  if (c.includes('watch')) return '⌚';
  if (c.includes('game') || c.includes('pokemon')) return '🎮';
  return '🎁';
}

const PALETTE = ['#7c3aed', '#db2777', '#ea580c', '#059669', '#2563eb', '#0891b2', '#dc2626'];
export function colorFor(seed: string | number): string {
  const n =
    typeof seed === 'number'
      ? seed
      : seed.split('').reduce((a, ch) => a + ch.charCodeAt(0), 0);
  return PALETTE[Math.abs(n) % PALETTE.length];
}

/** Every category a seller can pick; 'All' first for the home chips. */
export const CATEGORIES = [
  'All',
  'Watches',
  'Sneakers & Shoes',
  'Trading Card Games',
  'Jewellery',
  'Sports Cards',
  'Electronics',
  "Men's Fashion",
  'Home & Garden',
  "Women's Fashion",
  'Entertainment Cards',
  'Books & Movies',
  'Toys & Hobbies',
  'Coins & Money',
  'Estate Sales & Storage Units',
  'Sports Memorabilia',
  'Bags & Accessories',
  'Beauty',
  'Music',
  'Video Games',
  'Antiques & Vintage Decor',
  'Rocks & Crystals',
  'Baby & Children',
  'Arts & Handmade',
  'Comics',
  'Outdoors',
  'Wholesale & Deals',
  'Anime & Manga',
  'Food & Drink',
  'and ShopOn',
  'Sporting Goods',
  'Pets',
  'Shop from Japan',
  'Vintage',
  'Holiday Shopping',
  'Cars',
  'Collectibles',
  'Trading Cards',
  'Shoes',
  'Fashion',
  'Designer Toys',
];

/** Category groups: keywords matched against stream/product categories and titles. */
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
  // Display name is "and ShopOn"; legacy backend data may still carry the
  // old category string, so match both (internal alias only, not shown).
  'and shopon': { cat: ['and shopon', 'and whatnot'], title: [] },
  'sporting goods': { cat: ['sporting', 'sporting goods'], title: ['basketball', 'football', 'bat', 'glove'] },
  'pets': { cat: ['pet', 'dog', 'cat'], title: ['pet', 'dog', 'puppy'] },
  'shop from japan': { cat: ['japan'], title: ['japan'] },
  'vintage': { cat: ['vintage'], title: ['vintage'] },
  'holiday shopping': { cat: ['holiday', 'christmas'], title: ['christmas', 'holiday', 'gift'] },
  'cars': { cat: ['car', 'auto', 'vehicle'], title: ['car', 'vehicle'] },
  'collectibles': { cat: ['collectible', 'trading card', 'pokemon'], title: ['pokemon', 'pikachu', 'collectible'] },
};

/**
 * Does this stream belong under `chip`? Checks the stream category, every
 * product's category, and (legacy fallback) product/show titles.
 */
export function categoryMatches(
  roomCategory: string,
  chip: string,
  lotCategories: string[] = [],
  lotTitles: string[] = [],
  roomTitle = '',
): boolean {
  if (chip === 'All' || chip === 'Trending' || chip === 'For You') return true;
  const norm = (s: string) => (s || '').toLowerCase().trim();
  const cats = [norm(roomCategory), ...lotCategories.map(norm)].filter(Boolean);
  if (cats.includes(norm(chip))) return true;
  const group = CAT_GROUPS[norm(chip)];
  if (!group) return false;
  if (cats.some((c) => group.cat.some((k) => c.includes(k)))) return true;
  const titles = [norm(roomTitle), ...lotTitles.map(norm)];
  return titles.some((t) => group.title.some((k) => t.includes(k)));
}

export const AUCTION_SECONDS = 10;

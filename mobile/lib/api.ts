import AsyncStorage from '@react-native-async-storage/async-storage';
import Constants from 'expo-constants';

export const C = {
  bg: '#0b0b0f',
  card: '#17171c',
  border: '#26262e',
  text: '#ffffff',
  muted: '#9aa0aa',
  pink: '#ff2d55',
  pinkLight: '#ff5c7a',
  yellow: '#ffe414',
  green: '#2fd67a',
};

export type User = {
  id: number;
  email: string;
  username: string;
  full_name: string;
  role: string;
  country: string;
  created_at?: string;
};

export type StreamRaw = {
  id: number;
  seller_id: number;
  title: string;
  category: string;
  status: string;
  viewer_count: number;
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
};

export type OrderRaw = {
  id: number;
  product_id: number;
  stream_id: number;
  buyer_id: number;
  seller_id: number;
  amount: string;
  status: string;
  payment_status?: string;
  payment_intent_id?: string | null;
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
  const hostUri = Constants.expoConfig?.hostUri as string | undefined;
  const host = hostUri?.split(':')[0];
  if (host) return `http://${host}:8000`;
  return 'http://localhost:8000';
}

export const wsBase = () => apiBase().replace(/^http/, 'ws');

/** Resolve a stored media path (uploaded "/media/..." or a pasted link) to a playable URL. */
export function mediaSrc(url?: string | null): string | undefined {
  const u = (url ?? '').trim();
  if (!u) return undefined;
  if (/^(https?:|blob:|data:)/i.test(u)) return u;
  return u.startsWith('/') ? `${apiBase()}${u}` : `${apiBase()}/${u}`;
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
  // Retry network failures with backoff for reads and auth/payment calls
  // (covers free-tier backends waking from sleep). Other POSTs are not
  // retried, to avoid duplicating bids/orders.
  const retryable =
    method === 'GET' || path.startsWith('/auth/') || path.startsWith('/payments/');
  const maxAttempts = retryable ? 6 : 1;
  const delays = [0, 2000, 4000, 8000, 13000, 18000];
  let lastError: unknown = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, delays[attempt] ?? 5000));
    let res: Response;
    try {
      res = await fetch(`${apiBase()}${path}`, {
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
      else if (Array.isArray(detail))
        message = detail.map((d) => (d as { msg?: string })?.msg ?? 'Invalid input').join('; ');
      throw new ApiError(res.status, message);
    }
    return data as T;
  }
  throw lastError;
}

export async function fetchFeed(): Promise<FeedRoom[]> {
  const streams = await apiJson<StreamRaw[]>('/streams');
  const rooms: FeedRoom[] = [];
  for (const s of streams) {
    const products = await apiJson<ProductRaw[]>(`/streams/${s.id}/products`).catch(
      () => [] as ProductRaw[],
    );
    rooms.push({ stream: s, products });
  }
  return rooms;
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

export const CATEGORIES = [
  'All',
  'Trending',
  'Cars',
  'Comics',
  'Shoes',
  'Dress',
  'Toys',
  'Coins',
  'Money',
  'Beauty',
];

export const AUCTION_SECONDS = 30;

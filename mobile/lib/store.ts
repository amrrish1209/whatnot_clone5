import AsyncStorage from '@react-native-async-storage/async-storage';

/**
 * Seller-side data (listings, scheduled shows, shipping profiles) —
 * the Expo mirror of the web app's localStorage seller store. Records
 * are device-local; when a show goes live, its listings become real
 * backend Products (see lib/golive.ts), exactly like the PWA flow.
 */

export type ListingFormat = 'auction' | 'buy_now' | 'giveaway';

export interface MediaItem {
  kind: 'photo' | 'video';
  url: string;
  name: string;
}

export interface Listing {
  id: string;
  title: string;
  description: string;
  category: string;
  subcategory?: string;
  condition: string;
  format: ListingFormat;
  startingBid: string;
  fixedPrice: string;
  quantity: number;
  sequentialLots?: boolean;
  auctionDuration?: number;
  /** Giveaway entry window in seconds (seller-saved, default 60). */
  giveawayDuration?: number;
  suddenDeath: boolean;
  allowPreBids: boolean;
  acceptOffers: boolean;
  media: MediaItem[];
  shippingProfileId?: string;
  showIds: string[];
  productId?: number;
  productIds?: number[];
  streamId?: number;
  createdAt: string;
  updatedAt: string;
}

export interface ShippingProfile {
  id: string;
  name: string;
  costType: 'flat' | 'calculated' | 'free';
  cost: string;
}

export interface ScheduledShow {
  id: string;
  title: string;
  description: string;
  category: string;
  dateTime: string; // "YYYY-MM-DDTHH:mm" local
  coverUrl?: string;
  visibility: 'public' | 'followers';
  combinedShipping: boolean;
  /** Planned start as UTC ISO (backend scheduled_at). dateTime stays the
   *  legacy local wall-clock string for older displays/sorting. */
  scheduledAt?: string;
  /** IANA zone the seller picked the wall time in (default Asia/Kolkata). */
  timeZone?: string;
  /** Sequential roll for the show. Seller choice, default OFF (manual);
   *  only an explicit true enables auto-starting lots. */
  sequential?: boolean;
  /** Planned lots in the lineup (1-50) from the "How many lots" picker. */
  plannedLotCount?: number;
  /** Number-only sequential lots (1-100): generic Lot 1..N records are
   *  generated at go-live; no per-lot product entry required. */
  lotCount?: number;
  genericLots?: boolean;
  /** Optional common details applied to every generic lot. */
  commonTitle?: string;
  commonStartBid?: string;
  commonDuration?: number;
  /** How the show is presented: live seller camera (default) or a
   *  recorded video uploaded by the seller (camera stays off). */
  videoMode?: 'camera' | 'recorded';
  recordedVideoUrl?: string;
  recordedVideoDuration?: number | null;
  recordedVideoName?: string;
  recordedVideoSize?: number | null;
  listingIds: string[];
  status: 'draft' | 'scheduled' | 'live' | 'past';
  streamId?: number;
  createdAt: string;
  updatedAt: string;
}

export interface SellerStore {
  listings: Listing[];
  shows: ScheduledShow[];
  shippingProfiles: ShippingProfile[];
  bookmarks: string[];
}

const KEY = 'expo-seller-store-v1';

export function uid(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function effectiveQty(l: Listing): number {
  return Math.max(1, Math.floor(l.quantity) || 1);
}

/** Subcategory options per category (mirrors the web app's taxonomy). */
export function subcategoriesFor(category: string): string[] {
  const c = (category || '').toLowerCase();
  if (c.includes('sneak') || c.includes('shoe')) return ['Lifestyle', 'Running', 'Basketball', 'Skate', 'Boots', 'Sandals'];
  if (c.includes('watch')) return ['Modern Watches', 'Luxury Watches', 'Vintage Watches', 'Smartwatches'];
  if (c.includes('trading card') || c.includes('tcg')) return ['Pokémon', 'Sports Cards', 'Magic: The Gathering', 'Yu-Gi-Oh!', 'Entertainment Cards'];
  if (c.includes('sport')) return ['Baseball', 'Basketball', 'Football', 'Soccer', 'Hockey'];
  if (c.includes('fashion')) return ["Men's", "Women's", 'Unisex', 'Kids'];
  if (c.includes('electronic')) return ['Audio', 'Phones', 'Computers', 'Cameras', 'Gaming'];
  if (c.includes('home')) return ['Decor', 'Kitchen', 'Garden', 'Lighting'];
  return [];
}

export function isSequentialListing(l: Listing): boolean {
  return l.format === 'auction' && l.sequentialLots === true && effectiveQty(l) > 1;
}

export function listingPrice(l: Listing): number {
  const raw = l.format === 'buy_now' ? l.fixedPrice : l.startingBid;
  return Math.max(0, Number(raw) || 0);
}

function seedStore(): SellerStore {
  const now = new Date().toISOString();
  const tomorrow = new Date(Date.now() + 24 * 3600 * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  const dt = `${tomorrow.getFullYear()}-${pad(tomorrow.getMonth() + 1)}-${pad(tomorrow.getDate())}T19:00`;
  const l1: Listing = {
    id: 'seed-listing-charizard',
    title: 'Charizard Pokemon Card — Near Mint',
    description: 'Holo rare, sleeve + toploader included.',
    category: 'Trading Card Games',
    condition: 'Used — like new',
    format: 'auction',
    startingBid: '10',
    fixedPrice: '',
    quantity: 3,
    sequentialLots: true,
    auctionDuration: 10,
    suddenDeath: false,
    allowPreBids: true,
    acceptOffers: false,
    media: [],
    showIds: ['seed-show-upcoming'],
    createdAt: now,
    updatedAt: now,
  };
  const l2: Listing = {
    id: 'seed-listing-watch',
    title: 'Gold Automatic Watch',
    description: 'Box and papers, worn once.',
    category: 'Watches',
    condition: 'Used — like new',
    format: 'buy_now',
    startingBid: '',
    fixedPrice: '120',
    quantity: 1,
    suddenDeath: false,
    allowPreBids: false,
    acceptOffers: true,
    media: [],
    showIds: ['seed-show-upcoming'],
    createdAt: now,
    updatedAt: now,
  };
  return {
    listings: [l1, l2],
    shows: [
      {
        id: 'seed-show-upcoming',
        title: 'Weekend Grails Live',
        description: 'Singles, watches and grails — £1 starts.',
        category: 'Trading Card Games',
        dateTime: dt,
        visibility: 'public',
        combinedShipping: true,
        listingIds: [l1.id, l2.id],
        status: 'scheduled',
        createdAt: now,
        updatedAt: now,
      },
    ],
    shippingProfiles: [
      { id: 'ship-default', name: 'Standard (2–3 days)', costType: 'flat', cost: '3.50' },
    ],
    bookmarks: [],
  };
}

export async function loadStore(): Promise<SellerStore> {
  try {
    const raw = await AsyncStorage.getItem(KEY);
    if (!raw) {
      const seeded = seedStore();
      await saveStore(seeded);
      return seeded;
    }
    const parsed = JSON.parse(raw) as SellerStore;
    return {
      listings: Array.isArray(parsed.listings) ? parsed.listings : [],
      shows: Array.isArray(parsed.shows) ? parsed.shows : [],
      shippingProfiles: Array.isArray(parsed.shippingProfiles) ? parsed.shippingProfiles : [],
      bookmarks: Array.isArray(parsed.bookmarks) ? parsed.bookmarks : [],
    };
  } catch {
    return seedStore();
  }
}

export async function saveStore(store: SellerStore): Promise<void> {
  try {
    await AsyncStorage.setItem(KEY, JSON.stringify(store));
  } catch {
    // storage is best-effort
  }
}

export function showBucket(s: ScheduledShow): 'upcoming' | 'live' | 'past' {
  if (s.status === 'live') return 'live';
  if (s.status === 'past') return 'past';
  const t = new Date(s.scheduledAt || s.dateTime).getTime();
  if (!Number.isNaN(t) && t < Date.now() - 6 * 3600 * 1000) return 'past';
  return 'upcoming';
}

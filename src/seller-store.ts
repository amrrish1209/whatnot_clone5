/**
 * Seller-side data (multi-step listing flow, shipping profiles, scheduled
 * shows). These are device-local records persisted in localStorage; when a
 * listing is assigned to a live backend show it is ALSO created as a real
 * backend Product (see App.tsx publish flow), so it shows up in the actual
 * live room queue / Show Store.
 */

export type ListingStatus = 'draft' | 'active' | 'inactive' | 'sold';
export type ListingFormat = 'auction' | 'buy_now' | 'giveaway';

export interface MediaItem {
  kind: 'photo' | 'video';
  url: string; // data URL (photos), http(s) link, or session object URL (videos)
  name: string;
}

export interface VariantRow {
  id: string;
  name: string; // e.g. Size
  value: string; // e.g. 10
  qty: number;
  price?: string;
  sku?: string;
}

export interface Listing {
  id: string;
  sellerId: string | number;
  status: ListingStatus;
  media: MediaItem[];
  category: string;
  subcategory: string;
  attrs: Record<string, string>;
  title: string;
  description: string;
  condition: string;
  brand: string;
  size: string;
  color: string;
  quantity: number;
  variantsEnabled: boolean;
  variants: VariantRow[];
  sku: string;
  costPerItem: string;
  format: ListingFormat;
  startingBid: string;
  fixedPrice: string;
  suddenDeath: boolean;
  /** Seller-set auction length for this listing (seconds); rehearsal/live default. */
  auctionDuration?: number;
  reserveForLive: boolean;
  allowPreBids: boolean;
  acceptOffers: boolean;
  flashSale: boolean;
  followersOnly: boolean;
  buyerAppreciation: boolean;
  showIds: string[];
  shippingProfileId: string;
  hazmat: string;
  entrants?: string[];
  /** Quick-created from inside a show (Phase 2 temporary listing). */
  isTemporary?: boolean;
  /**
   * Run a multi-quantity auction as sequential numbered lots
   * (#1, #2, ... #N), one backend Product per unit, so each unit sells
   * as its own timed auction and its order carries the exact lot label.
   */
  sequentialLots?: boolean;
  productId?: number; // backend product id once published into a live show
  productIds?: number[]; // per-unit backend ids for sequential batches
  streamId?: number;
  createdAt: string;
  updatedAt: string;
}

export interface ShippingProfile {
  id: string;
  name: string;
  weight: string;
  dims: string;
  packageType: string;
  costType: 'flat' | 'calculated' | 'free';
  cost: string;
}

export interface ScheduledShow {
  id: string;
  sellerId: string | number;
  title: string;
  description: string;
  category: string;
  dateTime: string; // datetime-local value (local time, no tz suffix)
  timezone: string; // IANA tz name captured at creation (e.g. Asia/Calcutta)
  thumbnailUrl: string;
  tags: string[];
  /** Primary Selling Format chosen at scheduling (Singles/Breaks/Surprise Sets). */
  primaryFormat?: 'singles' | 'breaks' | 'surprise';
  /** Moderator usernames added at scheduling (shown on the show page). */
  moderators?: string[];
  repeat: 'none' | 'daily' | 'weekly';
  durationMins: string; // estimated duration label, e.g. "1h"
  shippingProfileId: string;
  shippingNote: string;
  combinedShipping: boolean;
  sellerNotes: string;
  visibility: 'public' | 'followers';
  listingIds: string[]; // selling order == array order
  status: 'draft' | 'scheduled' | 'live' | 'past';
  seriesId?: string; // shared by repeat occurrences (each occurrence editable alone)
  streamId?: number;
  createdAt: string;
  updatedAt: string;
}

/** Display bucket for a show in Shows lists (computed, never stored). */
export function showBucket(s: ScheduledShow, liveStreamIds: number[] = []): 'upcoming' | 'live' | 'past' {
  if (s.status === 'live' || (s.streamId !== undefined && liveStreamIds.includes(s.streamId))) return 'live';
  if (s.status === 'past') return 'past';
  const t = new Date(s.dateTime).getTime();
  if (!s.dateTime || Number.isNaN(t) || t < Date.now() - 3600_000) return s.status === 'draft' ? 'upcoming' : 'past';
  return 'upcoming';
}

export function formatShowDateTime(dateTime: string, timezone?: string): string {
  const d = new Date(dateTime);
  if (Number.isNaN(d.getTime())) return 'No date set';
  try {
    return new Intl.DateTimeFormat('en-US', {
      weekday: 'short', month: 'short', day: 'numeric', year: 'numeric',
      hour: 'numeric', minute: '2-digit', timeZone: timezone || undefined, timeZoneName: 'short',
    }).format(d);
  } catch {
    return d.toLocaleString();
  }
}

export function deviceTimeZone(): string {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Local'; } catch { return 'Local'; }
}

export interface LiveSession {
  id: string;
  showId?: string;
  streamId?: number;
  title: string;
  startedAt: string;
  endedAt?: string;
  peakViewers: number;
  salesTotal: number;
  ordersCount: number;
  tipsTotal: number;
  itemsSold: number;
  giveawaysWon: number;
  topItemTitle: string;
  chat: { user: string; text: string; at?: string }[];
}

export interface MockOrder {
  id: string;
  listingId: string;
  title: string;
  /** Exact batch slot label (e.g. "Card #2") so lot -> buyer mapping survives restarts. */
  lotLabel?: string;
  amount: number;
  buyerName: string;
  sellerName: string;
  kind: 'buy_now' | 'giveaway' | 'offer';
  status: string;
  createdAt: string;
}

export interface SellerStore {
  listings: Listing[];
  shippingProfiles: ShippingProfile[];
  shows: ScheduledShow[];
  recentCategories: string[];
  /** Show ids the device user bookmarked / set Remind Me on (buyer side). */
  bookmarks: string[];
  sessions: LiveSession[];
  mockOrders: MockOrder[];
}

const KEY = 'bidlive-seller-store-v1';

export const CONDITIONS = ['New', 'Like New', 'Used - Good', 'Used - Fair', 'Damaged', 'For parts'];
export const HAZMAT_OPTIONS = [
  'No hazardous materials',
  'Lithium batteries',
  'Fragrance',
  'Nail polish',
  'Other restricted item',
];

export function blankListing(sellerId: string | number): Listing {
  const now = new Date().toISOString();
  return {
    id: 'listing-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8),
    sellerId,
    status: 'draft',
    media: [],
    category: '',
    subcategory: '',
    attrs: {},
    title: '',
    description: '',
    condition: '',
    brand: '',
    size: '',
    color: '',
    quantity: 1,
    variantsEnabled: false,
    variants: [],
    sku: '',
    costPerItem: '',
    format: 'auction',
    startingBid: '',
    fixedPrice: '',
    suddenDeath: false,
    auctionDuration: 30,
    reserveForLive: true,
    allowPreBids: false,
    acceptOffers: false,
    flashSale: false,
    followersOnly: false,
    buyerAppreciation: false,
    sequentialLots: true,
    showIds: [],
    shippingProfileId: '',
    hazmat: HAZMAT_OPTIONS[0],
    entrants: [],
    createdAt: now,
    updatedAt: now,
  };
}

export function effectiveQty(l: Listing): number {
  if (l.variantsEnabled) return l.variants.reduce((s, v) => s + Math.max(0, Number(v.qty) || 0), 0);
  return Math.max(0, Number(l.quantity) || 0);
}

/** True when this listing runs as numbered per-unit auction lots. */
export function isSequentialListing(l: Listing): boolean {
  return l.format === 'auction' && l.sequentialLots !== false && effectiveQty(l) > 1;
}

/** Exact slot label, e.g. "Charizard #2" (plain title for single lots). */
export function slotLabel(l: Listing, n: number): string {
  return isSequentialListing(l) ? `${l.title || 'Untitled'} #${n}` : (l.title || 'Untitled');
}

export interface LineupSlot {
  listing: Listing;
  listingIndex: number;
  n: number; // 1-based unit number (1 for non-sequential listings)
  total: number;
  label: string;
}

/** Expand listings into display slots: sequential batches become #1..#N rows. */
export function expandSlots(listings: Listing[]): LineupSlot[] {
  const out: LineupSlot[] = [];
  listings.forEach((listing, listingIndex) => {
    if (isSequentialListing(listing)) {
      const total = effectiveQty(listing);
      for (let n = 1; n <= total; n++) out.push({ listing, listingIndex, n, total, label: slotLabel(listing, n) });
    } else {
      out.push({ listing, listingIndex, n: 1, total: 1, label: listing.title || 'Untitled' });
    }
  });
  return out;
}

export function listingPrice(l: Listing): number {
  if (l.format === 'buy_now') return Number(l.fixedPrice) || 0;
  return Number(l.startingBid) || 0;
}

export const FORMAT_LABEL: Record<ListingFormat, string> = {
  auction: 'Auction',
  buy_now: 'Buy It Now',
  giveaway: 'Giveaway',
};

const nowIso = () => new Date().toISOString();

export function seedStore(sellerId: string | number): SellerStore {
  const tomorrow = new Date(Date.now() + 24 * 3600_000);
  const yesterday = new Date(Date.now() - 24 * 3600_000);
  const local = (d: Date) => {
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:00`;
  };
  const base = blankListing(sellerId);
  const sneaker: Listing = {
    ...base,
    id: 'seed-listing-sneaker',
    status: 'active',
    title: 'Nike Air Jordan 1 Retro High',
    description: 'Worn twice, soles clean. No box. Includes extra laces.',
    condition: 'Like New',
    brand: 'Nike',
    size: '10',
    color: 'Red/Black',
    category: 'Sneakers & Shoes',
    subcategory: 'Basketball',
    attrs: { Model: 'Jordan 1 Retro High', Size: '10', Color: 'Red/Black' },
    quantity: 1,
    format: 'auction',
    startingBid: '50',
    suddenDeath: false,
    reserveForLive: true,
    showIds: ['seed-show-upcoming'],
    shippingProfileId: 'ship-standard',
    createdAt: nowIso(),
    updatedAt: nowIso(),
  };
  const watch: Listing = {
    ...blankListing(sellerId),
    id: 'seed-listing-watch',
    status: 'active',
    title: 'Gold Automatic Watch',
    description: 'Automatic movement, keeps accurate time. Minor desk-diving marks on clasp.',
    condition: 'Used - Good',
    brand: 'Seiko',
    category: 'Watches',
    subcategory: 'Modern Watches',
    attrs: { Model: 'Seiko 5 Automatic', 'Case Size': '38mm' },
    quantity: 9,
    variantsEnabled: true,
    variants: [
      { id: 'v1', name: 'Size', value: '10', qty: 4, price: '120', sku: 'GW-10' },
      { id: 'v2', name: 'Size', value: '11', qty: 3, price: '120', sku: 'GW-11' },
      { id: 'v3', name: 'Size', value: '12', qty: 2, price: '120', sku: 'GW-12' },
    ],
    format: 'buy_now',
    fixedPrice: '120',
    reserveForLive: false,
    shippingProfileId: 'ship-standard',
    createdAt: nowIso(),
    updatedAt: nowIso(),
  };
  const draft: Listing = {
    ...blankListing(sellerId),
    id: 'seed-listing-draft',
    status: 'draft',
    title: 'Mystery Card Lot',
    category: 'Trading Card Games',
    createdAt: nowIso(),
    updatedAt: nowIso(),
  };
  return {
    listings: [sneaker, watch, draft],
    shippingProfiles: [
      { id: 'ship-standard', name: 'Standard Box · 1 lb', weight: '1 lb', dims: '12×9×6 in', packageType: 'Box', costType: 'flat', cost: '4.99' },
      { id: 'ship-polymailer', name: 'Polymailer · 8 oz', weight: '8 oz', dims: '10×13 in', packageType: 'Polymailer', costType: 'calculated', cost: '' },
      { id: 'ship-free', name: 'Free shipping · padded envelope', weight: '4 oz', dims: '9×12 in', packageType: 'Padded envelope', costType: 'free', cost: '' },
    ],
    shows: [
      {
        id: 'seed-show-upcoming',
        sellerId,
        title: 'Weekend Grails Live',
        description: 'Sneaker grails and a few watches. Auctions every few minutes.',
        category: 'Sneakers & Shoes',
        dateTime: local(tomorrow),
        timezone: deviceTimeZone(),
        thumbnailUrl: '',
        tags: ['grails', 'jordan', 'weekend'],
        repeat: 'weekly',
        durationMins: '2h',
        shippingProfileId: 'ship-standard',
        shippingNote: 'Ships next business day.',
        combinedShipping: true,
        sellerNotes: '',
        visibility: 'public',
        listingIds: ['seed-listing-sneaker'],
        status: 'scheduled',
        createdAt: nowIso(),
        updatedAt: nowIso(),
      },
      {
        id: 'seed-show-past',
        sellerId,
        title: 'First Test Show',
        description: 'Warm-up show.',
        category: 'Collectibles',
        dateTime: local(yesterday),
        timezone: deviceTimeZone(),
        thumbnailUrl: '',
        tags: [],
        repeat: 'none',
        durationMins: '1h',
        shippingProfileId: 'ship-polymailer',
        shippingNote: '',
        combinedShipping: false,
        sellerNotes: '',
        visibility: 'public',
        listingIds: [],
        status: 'past',
        createdAt: nowIso(),
        updatedAt: nowIso(),
      },
    ],
    recentCategories: [],
    bookmarks: [],
    sessions: [],
    mockOrders: [],
  };
}

export function loadSellerStore(sellerId: string | number): SellerStore {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as SellerStore;
      if (parsed && Array.isArray(parsed.listings)) {
        const merged: SellerStore = { ...seedStore(sellerId), ...parsed, bookmarks: parsed.bookmarks || [], sessions: parsed.sessions || [], mockOrders: parsed.mockOrders || [] };
        // Backfill Phase-2 fields on shows saved by Phase 1.
        merged.shows = merged.shows.map((s) => ({
          ...s,
          tags: s.tags || [],
          timezone: s.timezone || deviceTimeZone(),
          durationMins: s.durationMins || '1h',
          combinedShipping: s.combinedShipping ?? false,
          sellerNotes: s.sellerNotes || '',
          visibility: s.visibility || 'public',
        }));
        return merged;
      }
    }
  } catch { /* fall through to seed */ }
  return seedStore(sellerId);
}

export function saveSellerStore(store: SellerStore): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(store));
  } catch {
    /* quota (large media) — keep in-memory state, validated on next load */
  }
}

/** Extra form fields shown for a category (keys stored in Listing.attrs). */
export function fieldsForCategory(category: string): { key: string; label: string; placeholder: string }[] {
  const c = category.toLowerCase();
  if (c.includes('sneak') || c.includes('shoe')) {
    return [
      { key: 'Model', label: 'Model', placeholder: 'Air Jordan 1 Retro High' },
      { key: 'Size', label: 'Size', placeholder: '10' },
      { key: 'Color', label: 'Color', placeholder: 'Red/Black' },
    ];
  }
  if (c.includes('watch')) {
    return [
      { key: 'Model', label: 'Model', placeholder: 'Seiko 5 Automatic' },
      { key: 'Case Size', label: 'Case size', placeholder: '38mm' },
      { key: 'Material', label: 'Material', placeholder: 'Stainless steel' },
    ];
  }
  if (c.includes('card') || c.includes('comic') || c.includes('manga') || c.includes('anime')) {
    return [
      { key: 'Set', label: 'Set', placeholder: 'Base Set / Prizm…' },
      { key: 'Card Number', label: 'Card number', placeholder: '4/102' },
      { key: 'Grade', label: 'Grade', placeholder: 'PSA 9, Raw…' },
      { key: 'Year', label: 'Year', placeholder: '1999' },
    ];
  }
  if (c.includes('book') || c.includes('movie')) {
    return [
      { key: 'Author', label: 'Author', placeholder: 'Author name' },
      { key: 'Publisher', label: 'Publisher', placeholder: 'Publisher' },
      { key: 'Genre', label: 'Genre', placeholder: 'Sci-fi / Drama…' },
    ];
  }
  if (c.includes('fashion') || c.includes('dress') || c.includes('clothing')) {
    return [
      { key: 'Size', label: 'Size', placeholder: 'M / UK 10…' },
      { key: 'Color', label: 'Color', placeholder: 'Black' },
      { key: 'Material', label: 'Material', placeholder: 'Cotton / Leather…' },
    ];
  }
  if (c.includes('electronic')) {
    return [
      { key: 'Model', label: 'Model', placeholder: 'WH-1000XM5' },
      { key: 'Color', label: 'Color', placeholder: 'Silver' },
    ];
  }
  if (c.includes('jewel')) {
    return [
      { key: 'Material', label: 'Material', placeholder: 'Gold plated / Silver…' },
      { key: 'Size', label: 'Size / length', placeholder: '18 in…' },
    ];
  }
  return [{ key: 'Details', label: 'Details', placeholder: 'Anything buyers should know…' }];
}

export function subcategoriesFor(category: string): string[] {
  const c = category.toLowerCase();
  if (c.includes('sneak') || c.includes('shoe')) return ['Lifestyle', 'Running', 'Basketball', 'Skate', 'Boots', 'Sandals'];
  if (c.includes('watch')) return ['Modern Watches', 'Luxury Watches', 'Vintage Watches', 'Smartwatches'];
  if (c.includes('trading card') || c.includes('tcg')) return ['Pokémon', 'Sports Cards', 'Magic: The Gathering', 'Yu-Gi-Oh!', 'Entertainment Cards'];
  if (c.includes('sport')) return ['Baseball', 'Basketball', 'Football', 'Soccer', 'Hockey'];
  if (c.includes('fashion')) return ["Men's", "Women's", 'Unisex', 'Kids'];
  if (c.includes('electronic')) return ['Audio', 'Phones', 'Computers', 'Cameras', 'Gaming'];
  if (c.includes('home')) return ['Decor', 'Kitchen', 'Garden', 'Lighting'];
  return [];
}

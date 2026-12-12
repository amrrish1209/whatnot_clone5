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
  productId?: number; // backend product id once published into a live show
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
  thumbnailUrl: string;
  repeat: 'none' | 'daily' | 'weekly';
  shippingProfileId: string;
  shippingNote: string;
  listingIds: string[];
  status: 'draft' | 'scheduled' | 'live' | 'past';
  streamId?: number;
  createdAt: string;
  updatedAt: string;
}

export interface SellerStore {
  listings: Listing[];
  shippingProfiles: ShippingProfile[];
  shows: ScheduledShow[];
  recentCategories: string[];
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
    reserveForLive: true,
    allowPreBids: false,
    acceptOffers: false,
    flashSale: false,
    followersOnly: false,
    buyerAppreciation: false,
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
        thumbnailUrl: '',
        repeat: 'weekly',
        shippingProfileId: 'ship-standard',
        shippingNote: 'Ships next business day.',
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
        thumbnailUrl: '',
        repeat: 'none',
        shippingProfileId: 'ship-polymailer',
        shippingNote: '',
        listingIds: [],
        status: 'past',
        createdAt: nowIso(),
        updatedAt: nowIso(),
      },
    ],
    recentCategories: [],
  };
}

export function loadSellerStore(sellerId: string | number): SellerStore {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as SellerStore;
      if (parsed && Array.isArray(parsed.listings)) return { ...seedStore(sellerId), ...parsed };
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

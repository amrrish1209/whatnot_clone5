export type Bid = { user: string; amount: number; at: string; userId?: number };
export type Lot = {
  id: string;
  title: string;
  detail: string;
  condition: string;
  emoji: string;
  /** Backend product category (e.g. "Watches") — used by category filtering. */
  category?: string;
  /** Optional product video (MP4/WebM link or uploaded /media/... path).
      Played in the room while this lot is being bid on, instead of the emoji. */
  videoUrl?: string;
  /** Optional product image link; used when there is no video. */
  imageUrl?: string;
  hue: number;
  startPrice: number;
  currentBid: number;
  buyNow?: number;
  endsInSec: number;
  bids: Bid[];
  sold?: boolean;
  /** Set when this lot mirrors a backend Product (FastAPI). */
  backendId?: number;
  backendStatus?: string;
  /** Auction item (timed) or fixed-price Buy It Now item. */
  listingType?: 'auction' | 'buy_now' | 'giveaway';
  /** Remaining stock for Buy It Now items. */
  stock?: number;
  /** Seller-set minimum bid increment (backend-derived when absent). */
  minIncrement?: number;
  /** True while a Sudden Death auction is running on this lot. */
  suddenDeath?: boolean;
  /** Phase 3 live-sale flags mirrored from the backend product. */
  allowPreBids?: boolean;
  acceptOffers?: boolean;
  flashSale?: boolean;
  flashPrice?: number;
  flashEndsAt?: string;
  /** Batch position ("Lot #2 of 10") for sequential numbered lots. */
  lotNumber?: number;
  lotTotal?: number;
};
export type Room = {
  id: string;
  seller: string;
  handle: string;
  followers: string;
  rating: number;
  title: string;
  category: string;
  viewers: number;
  hue: number;
  emoji: string;
  lots: Lot[];
  lotIndex: number;
  chat: { user: string; text: string; at?: string }[];
  endedLots: string[];
  /** Set when this room mirrors a backend Stream (FastAPI). */
  backendId?: number;
  backendSellerId?: number;
  streamStatus?: string;
  startedAt?: string;
};

export const CATEGORIES = [
  'All',
  'Trending',
  'Trading Cards',
  'Comics',
  'Shoes',
  'Fashion',
  'Cars',
  'Designer Toys',
  'Coins & Money',
  'Beauty',
  'Collectibles',
] as const;

/**
 * Every category a seller can pick in Seller Studio (the Whatnot app's
 * category list + legacy names). The picked name is stored on the stream
 * and its products, and the Categories page filters by these names.
 */
export const ALL_CATEGORY_NAMES = [
  'Pokemon Cards',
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
  'and Whatnot',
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
] as const;

/** Seller-set auction length, in seconds (matches the backend WS default). */
export const AUCTION_SECONDS = 30;

export const fmt = (n: number) => '£' + n.toLocaleString('en-GB');
export const fmtTime = (s: number) => {
  const m = Math.floor(s / 60);
  const sec = s % 60;
  return m > 0 ? `${m}:${String(sec).padStart(2, '0')}` : `${sec}s`;
};

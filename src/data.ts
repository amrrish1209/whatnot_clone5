export type Bid = { user: string; amount: number; at: string };
export type Lot = {
  id: string;
  title: string;
  detail: string;
  condition: string;
  emoji: string;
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
  chat: { user: string; text: string }[];
  endedLots: string[];
  /** Set when this room mirrors a backend Stream (FastAPI). */
  backendId?: number;
  backendSellerId?: number;
};

export const CATEGORIES = [
  'All',
  'Trading Cards',
  'Comics',
  'Sneakers',
  'Fashion',
  'Designer Toys',
  'Coins & Money',
  'Beauty',
  'Collectibles',
] as const;

/** Seller-set auction length, in seconds (matches the backend WS default). */
export const AUCTION_SECONDS = 30;

export const fmt = (n: number) => '£' + n.toLocaleString('en-GB');
export const fmtTime = (s: number) => {
  const m = Math.floor(s / 60);
  const sec = s % 60;
  return m > 0 ? `${m}:${String(sec).padStart(2, '0')}` : `${sec}s`;
};

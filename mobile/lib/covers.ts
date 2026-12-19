import type { ImageSourcePropType } from 'react-native';

/**
 * Bundled category cover art (864x1152) used as the show-card/stage image
 * when a show has no uploaded cover and its lots have no photo yet.
 */
const COVERS: Record<string, ImageSourcePropType> = {
  watches: require('../assets/covers/watches.jpg'),
  sneakers: require('../assets/covers/sneakers.jpg'),
  cards: require('../assets/covers/cards.jpg'),
  electronics: require('../assets/covers/electronics.jpg'),
  jewellery: require('../assets/covers/jewellery.jpg'),
  fashion: require('../assets/covers/fashion.jpg'),
  home: require('../assets/covers/home.jpg'),
  beauty: require('../assets/covers/beauty.jpg'),
  comics: require('../assets/covers/comics.jpg'),
  toys: require('../assets/covers/toys.jpg'),
  coins: require('../assets/covers/coins.jpg'),
  music: require('../assets/covers/music.jpg'),
  default: require('../assets/covers/default.jpg'),
};

const CATEGORY_GROUP: Record<string, string> = {
  Watches: 'watches',
  'Sneakers & Shoes': 'sneakers',
  'Trading Card Games': 'cards',
  'Sports Cards': 'cards',
  'Entertainment Cards': 'cards',
  Jewellery: 'jewellery',
  Electronics: 'electronics',
  "Men's Fashion": 'fashion',
  "Women's Fashion": 'fashion',
  'Bags & Accessories': 'fashion',
  'Home & Garden': 'home',
  Beauty: 'beauty',
  Perfume: 'beauty',
  Comics: 'comics',
  'Books & Movies': 'comics',
  'Anime & Manga': 'comics',
  'Toys & Hobbies': 'toys',
  'Video Games': 'toys',
  Needoh: 'toys',
  PS5: 'toys',
  'Coins & Money': 'coins',
  Music: 'music',
};

/** Bundled cover for a category (falls back to a generic live-auction art). */
export function categoryCover(category?: string | null): ImageSourcePropType {
  const group = CATEGORY_GROUP[String(category || '')] || 'default';
  return COVERS[group] || COVERS.default;
}

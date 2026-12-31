import { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Image,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from 'react-native';
import { useFocusEffect, useLocalSearchParams, useRouter, type Href } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useVideoPlayer, VideoView } from 'expo-video';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { ArrowLeft, Gavel, Heart, Share2, ShieldCheck, Truck, Zap } from 'lucide-react-native';

import {
  ApiError,
  C,
  ProductRaw,
  StreamRaw,
  User,
  apiJson,
  categoryMatches,
  colorFor,
  fetchFeed,
  fetchMyFollowSellerIds,
  fmtTime,
  followSeller,
  loadSession,
  mediaSrc,
  money,
  sellerNameOf,
  unfollowSeller,
} from '../../lib/api';
import { categoryCover } from '../../lib/covers';
import { readPushWanted, registerExpoPushToken, syncExpoPushToken } from '../../lib/push';
import { ShareOptionsSheet, productShareMessage, productShareUrl, trackShare } from '../../lib/share';
import { enterGiveaway as enterGiveawayApi, fetchGiveawayState } from '../../lib/giveaway';

/** Auto-playing product video slide (module-scope: stable component identity). */
function ProductVideo({ source }: { source: string }) {
  const player = useVideoPlayer(source, (p) => {
    p.loop = true;
    p.muted = true;
    p.play();
  });
  return <VideoView player={player} style={styles.mediaImg} contentFit="cover" nativeControls={false} />;
}

export default function ProductScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const params = useLocalSearchParams<{ id: string }>();
  const productId = Number(params.id);

  const [product, setProduct] = useState<ProductRaw | null>(null);
  const [stream, setStream] = useState<StreamRaw | null>(null);
  const [related, setRelated] = useState<ProductRaw[]>([]);
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [following, setFollowing] = useState(false);
  const [saved, setSaved] = useState(false);
  const [me, setMe] = useState<User | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [sellerShows, setSellerShows] = useState(0);
  const [gwEntered, setGwEntered] = useState(false);
  const [slide, setSlide] = useState(0);
  const [now, setNow] = useState(Date.now());

  const load = useCallback(async () => {
    try {
      const { user, token: tok } = await loadSession();
      setMe(user);
      setToken(tok);
      const p = await apiJson<ProductRaw>(`/products/${productId}`);
      setProduct(p);
      const s = await apiJson<StreamRaw>(`/streams/${p.stream_id}`).catch(() => null);
      setStream(s);
      if (tok && s) {
        const ids = await fetchMyFollowSellerIds(tok);
        setFollowing(ids.includes(s.seller_id));
      }
      if (s) {
        const mine = await apiJson<StreamRaw[]>('/streams?include_ended=true&limit=200').catch(() => []);
        setSellerShows(mine.filter((x) => x.seller_id === s.seller_id).length);
      }
      try {
        const savedRaw = await AsyncStorage.getItem('saved-products');
        const arr: number[] = savedRaw ? JSON.parse(savedRaw) : [];
        setSaved(Array.isArray(arr) && arr.includes(productId));
      } catch {
        setSaved(false);
      }
      try {
        const rooms = await fetchFeed();
        const rel: ProductRaw[] = [];
        for (const r of rooms) {
          for (const rp of r.products) {
            if (rp.id !== p.id && categoryMatches(rp.category, p.category, [], [rp.title], '')) rel.push(rp);
          }
        }
        setRelated(rel.slice(0, 6));
      } catch {
        setRelated([]);
      }
    } catch {
      setNotice('Could not load this product — try again.');
    } finally {
      setLoading(false);
    }
  }, [productId]);

  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load]),
  );

  // Giveaway: sync my entered state for this product.
  useEffect(() => {
    if (!token || !product || product.listing_type !== 'giveaway') return;
    let cancelled = false;
    fetchGiveawayState(token, product.id)
      .then((st) => {
        if (cancelled) return;
        setGwEntered(st.entered_by_me);
        setProduct((p) =>
          p ? { ...p, giveaway_state: st.state, giveaway_ends_at: st.ends_at, giveaway_entrants_count: st.entrants_count, giveaway_winner_user_id: st.winner_user_id, giveaway_winner_username: st.winner_username } : p,
        );
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on id/token only; depending on `product` would refetch-loop via setProduct above
  }, [token, product?.id, product?.listing_type]);

  // 1s ticker drives the live countdown / flash-sale remaining time.
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  const toggleSave = async () => {
    const next = !saved;
    setSaved(next);
    try {
      const raw = await AsyncStorage.getItem('saved-products');
      const arr: number[] = raw ? JSON.parse(raw) : [];
      const list = next ? [...new Set([...arr, productId])] : arr.filter((x) => x !== productId);
      await AsyncStorage.setItem('saved-products', JSON.stringify(list));
    } catch {
      // best-effort local save
    }
  };

  const [shareOpen, setShareOpen] = useState(false);
  const share = () => {
    if (product) setShareOpen(true);
  };

  const toggleFollow = async () => {
    if (!stream) return;
    if (!me) {
      router.push('/account' as Href);
      return;
    }
    const was = following;
    setFollowing(!was);
    if (was) {
      await unfollowSeller(token, stream.seller_id);
    } else {
      await followSeller(token, stream.seller_id);
      if (await readPushWanted()) {
        const t = await registerExpoPushToken().catch(() => null);
        if (t) await syncExpoPushToken(token).catch(() => false);
      }
    }
  };

  const enterGiveawayProduct = async () => {
    if (!product || busy) return;
    if (!token) {
      router.push('/account' as Href);
      return;
    }
    setBusy(true);
    setNotice('');
    try {
      const r = await enterGiveawayApi(token, product.id);
      setGwEntered(true);
      setProduct((p) => (p ? { ...p, giveaway_entrants_count: r.entrants_count, giveaway_ends_at: r.ends_at, giveaway_state: r.state } : p));
      setNotice("🎁 You're in! Good luck.");
    } catch (e) {
      if (e instanceof ApiError && e.status === 409 && e.message.includes('Already entered')) {
        setGwEntered(true);
        setNotice("You're already in! 🎁 Good luck.");
      } else {
        setNotice(e instanceof Error && e.message ? e.message : 'Could not enter the giveaway.');
        void load();
      }
    } finally {
      setBusy(false);
    }
  };

  const buyNow = async () => {
    if (!product || busy) return;
    if (!token) {
      router.push('/account' as Href);
      return;
    }
    setBusy(true);
    setNotice('');
    try {
      await apiJson(`/products/${product.id}/buy-now`, { method: 'POST', token });
      setNotice(`🎉 You bought "${product.title}" — see Activity for your order.`);
      void load();
    } catch (e) {
      setNotice(e instanceof Error ? e.message : 'Buy Now failed');
    } finally {
      setBusy(false);
    }
  };

  if (loading) {
    return (
      <View style={styles.center}>
        <ActivityIndicator color={C.yellow} size="large" />
      </View>
    );
  }

  if (!product) {
    return (
      <View style={styles.center}>
        <Text style={styles.emptyText}>This product could not be loaded.</Text>
        {notice ? <Text style={styles.noticeInline}>{notice}</Text> : null}
        <Pressable style={styles.backBtn} onPress={() => router.back()}>
          <Text style={styles.backBtnText}>‹ Back</Text>
        </Pressable>
        <Pressable style={[styles.backBtn, { marginTop: 10 }]} onPress={() => router.replace('/' as Href)}>
          <Text style={styles.backBtnText}>Home</Text>
        </Pressable>
      </View>
    );
  }

  const sellerName = stream ? sellerNameOf(stream) : `Seller #${product.seller_id}`;
  const sellerUsername = stream?.seller_username || '';
  const isSelf = !!me && me.id === product.seller_id;
  const sold = product.status === 'sold' || product.status === 'unsold';
  const flashActive =
    !!product.flash_sale &&
    !!product.flash_price &&
    !!product.flash_ends_at &&
    Date.parse(product.flash_ends_at) > now;
  const isBuyNow = product.listing_type === 'buy_now';
  const isGiveaway = product.listing_type === 'giveaway';
  const stakes = Number(product.current_price) || 0;
  const displayPrice = flashActive
    ? product.flash_price!
    : isBuyNow
      ? product.buy_now_price || product.current_price
      : product.current_price;
  const priceLabel = isGiveaway
    ? 'Giveaway — free entry'
    : flashActive
      ? 'Flash sale'
      : isBuyNow
        ? 'Buy now'
        : sold
          ? 'Sold for'
          : product.status === 'live'
            ? 'Current bid'
            : 'Starting bid';
  const minBid =
    stakes + (stakes < 10 ? 1 : stakes < 50 ? 2 : stakes < 100 ? 5 : 10);
  const endsAt = product.auction_ends_at ? Date.parse(product.auction_ends_at) : NaN;
  const remaining = product.status === 'live' && !Number.isNaN(endsAt) ? Math.max(0, Math.ceil((endsAt - now) / 1000)) : null;
  const flashLeft = flashActive && product.flash_ends_at ? Math.max(0, Math.ceil((Date.parse(product.flash_ends_at) - now) / 1000)) : null;
  const typeLabel = isGiveaway ? '🎁 Giveaway' : isBuyNow ? '🛍️ Buy It Now' : '🔨 Auction';
  const video = mediaSrc(product.video_url);
  const image = mediaSrc(product.image_url);

  const openRoom = () => router.push(`/room/${product.stream_id}` as Href);
  const openShop = () =>
    router.push({
      pathname: '/shop/[sellerId]',
      params: { sellerId: String(product.seller_id), name: sellerName, username: sellerUsername },
    } as Href);

  const primary = (() => {
    if (sold) return { label: product.status === 'sold' ? 'Sold' : 'Ended', sub: undefined as string | undefined, disabled: true, onPress: undefined as undefined | (() => void) };
    if (flashActive) return { label: `Buy now · ${money(displayPrice)}`, sub: undefined, disabled: busy, onPress: () => void buyNow() };
    if (isBuyNow && product.buy_now_price) {
      const out = (product.stock ?? 1) <= 0;
      return { label: out ? 'Sold out' : `Buy now · ${money(displayPrice)}`, sub: undefined, disabled: out || busy, onPress: out ? undefined : () => void buyNow() };
    }
    if (isGiveaway) {
      if (product.giveaway_state === 'drawn') {
        const iWon = !!me && product.giveaway_winner_user_id != null && product.giveaway_winner_user_id === me.id;
        return {
          label: iWon ? '🎉 You won this giveaway!' : product.giveaway_winner_username ? `🎁 Winner: @${product.giveaway_winner_username}` : '🎁 Winner drawn',
          sub: undefined,
          disabled: true,
          onPress: undefined as undefined | (() => void),
        };
      }
      if (product.giveaway_state === 'running') {
        return gwEntered
          ? { label: "🎁 You're in! Good luck", sub: `${product.giveaway_entrants_count ?? 0} entered`, disabled: true, onPress: undefined as undefined | (() => void) }
          : {
              label: '🎁 Enter giveaway — free',
              sub: `${product.giveaway_entrants_count ?? 0} entered`,
              disabled: busy,
              onPress: () => void enterGiveawayProduct(),
            };
      }
      return { label: '🎁 Watch live show', sub: undefined, disabled: false, onPress: openRoom };
    }
    return {
      label: product.status === 'live' ? `Bid ${money(minBid)}` : 'Bid live',
      sub: undefined as string | undefined,
      disabled: false,
      onPress: openRoom,
    };
  })();

  return (
    <View style={styles.flex}>
      <ShareOptionsSheet
        visible={shareOpen}
        onClose={() => setShareOpen(false)}
        message={productShareMessage(product)}
        url={productShareUrl(product.id)}
        onShared={() => void trackShare('product', product.id, token)}
        onCopied={() => setNotice('Link copied')}
      />
      <ScrollView contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
        {/* Media carousel (full-bleed top) */}
        <View style={styles.mediaWrap}>
          <ScrollView
            horizontal
            pagingEnabled
            showsHorizontalScrollIndicator={false}
            onMomentumScrollEnd={(e) => setSlide(Math.round(e.nativeEvent.contentOffset.x / width))}
          >
            {video ? (
              <View style={[styles.mediaSlide, { width }]}>
                <ProductVideo source={video} />
              </View>
            ) : null}
            <View style={[styles.mediaSlide, { width }]}>
              {image ? (
                <Image source={{ uri: image }} style={styles.mediaImg} resizeMode="cover" />
              ) : (
                <Image source={categoryCover(product.category)} style={styles.mediaImg} resizeMode="cover" />
              )}
            </View>
          </ScrollView>

          <View style={[styles.topRow, { paddingTop: insets.top + 8 }]}>
            <Pressable style={styles.circleBtn} onPress={() => router.back()} accessibilityLabel="Back" hitSlop={6}>
              <ArrowLeft color={C.text} size={20} strokeWidth={2.4} />
            </Pressable>
            <View style={styles.topRowRight}>
              <Pressable style={styles.circleBtn} onPress={() => void share()} accessibilityLabel="Share" hitSlop={6}>
                <Share2 color={C.text} size={19} strokeWidth={2.2} />
              </Pressable>
              <Pressable style={styles.circleBtn} onPress={() => void toggleSave()} accessibilityLabel="Save" hitSlop={6}>
                <Heart color={saved ? C.live : C.text} size={20} strokeWidth={2.2} fill={saved ? C.live : 'none'} />
              </Pressable>
            </View>
          </View>

          <View style={styles.badgeRow}>
            {sold ? (
              <View style={[styles.badge, styles.badgeSold]}>
                <Text style={styles.badgeSoldText}>{product.status === 'sold' ? 'SOLD' : 'ENDED'}</Text>
              </View>
            ) : product.status === 'live' ? (
              <View style={[styles.badge, styles.badgeLive]}>
                <Text style={styles.badgeLiveText}>● LIVE</Text>
              </View>
            ) : null}
            {flashActive ? (
              <View style={[styles.badge, styles.badgeFlash]}>
                <Zap color={C.onYellow} size={12} strokeWidth={2.6} />
                <Text style={styles.badgeFlashText}>FLASH {flashLeft !== null ? `${flashLeft}s` : ''}</Text>
              </View>
            ) : null}
            {isGiveaway ? (
              <View style={[styles.badge, styles.badgeGive]}>
                <Text style={styles.badgeGiveText}>🎁 GIVEAWAY</Text>
              </View>
            ) : null}
          </View>

          {(video ? 2 : 1) > 1 ? (
            <View style={styles.dots}>
              {Array.from({ length: video ? 2 : 1 }).map((_, i) => (
                <View key={i} style={[styles.dot, slide === i && styles.dotOn]} />
              ))}
            </View>
          ) : null}
        </View>

        <View style={styles.body}>
          {/* Price + timer row */}
          <View style={styles.priceRow}>
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text style={styles.priceLabel}>{priceLabel}</Text>
              <View style={styles.priceLine}>
                <Text style={styles.price}>{isGiveaway ? 'Free' : money(displayPrice)}</Text>
                {flashActive && product.buy_now_price ? (
                  <Text style={styles.priceWas}>{money(product.buy_now_price)}</Text>
                ) : null}
              </View>
            </View>
            {remaining !== null ? (
              <View style={[styles.timerPill, remaining <= 10 && styles.timerPillUrgent]}>
                <Text style={[styles.timerText, remaining <= 10 && styles.timerTextUrgent]}>{fmtTime(remaining)}</Text>
              </View>
            ) : null}
          </View>

          <Text style={styles.title}>{product.title}</Text>

          <View style={styles.chips}>
            {product.condition ? <Text style={styles.chip}>{product.condition}</Text> : null}
            {product.category ? <Text style={styles.chip}>{product.category}</Text> : null}
            <Text style={styles.chip}>{typeLabel}</Text>
            {isGiveaway && product.giveaway_state === 'drawn' && product.giveaway_winner_username ? (
              <Text style={styles.chip}>Winner @{product.giveaway_winner_username}</Text>
            ) : isGiveaway && (product.giveaway_entrants_count ?? 0) > 0 ? (
              <Text style={styles.chip}>{product.giveaway_entrants_count} entered</Text>
            ) : null}
            {product.lot_number != null && product.lot_total != null ? (
              <Text style={styles.chip}>Lot #{product.lot_number} of {product.lot_total}</Text>
            ) : null}
          </View>

          {/* Seller row */}
          <Pressable style={styles.sellerRow} onPress={openShop}>
            <View style={[styles.avatar, { backgroundColor: colorFor(product.seller_id) }]}>
              <Text style={styles.avatarText}>{sellerName.slice(0, 1)}</Text>
            </View>
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text style={styles.sellerName} numberOfLines={1}>{sellerName}</Text>
              <Text style={styles.sellerSub} numberOfLines={1}>
                {sellerUsername ? `@${sellerUsername} · ` : ''}{sellerShows > 0 ? `${sellerShows} show${sellerShows === 1 ? '' : 's'} · ` : ''}&lt;1d shipping
              </Text>
            </View>
            {!isSelf ? (
              <Pressable
                style={[styles.followBtn, following && styles.followBtnOn]}
                onPress={(e) => {
                  e.stopPropagation();
                  void toggleFollow();
                }}
              >
                <Text style={[styles.followBtnText, following && styles.followBtnTextOn]}>
                  {following ? 'Following' : 'Follow'}
                </Text>
              </Pressable>
            ) : null}
          </Pressable>

          {/* Description */}
          <Text style={styles.h2}>Description</Text>
          <Text style={styles.desc}>{product.description?.trim() || 'No description provided.'}</Text>

          {/* Shipping */}
          <View style={styles.infoCard}>
            <View style={styles.infoIcon}>
              <Truck color={C.text} size={20} strokeWidth={2} />
            </View>
            <View style={{ flex: 1 }}>
              <Text style={styles.infoTitle}>Shipping</Text>
              <Text style={styles.infoBody}>Shipping calculated at checkout. Combined shipping applies when enabled on the show.</Text>
            </View>
          </View>

          {/* Buyer protection */}
          <View style={styles.infoCard}>
            <View style={[styles.infoIcon, styles.infoIconGreen]}>
              <ShieldCheck color={C.green} size={20} strokeWidth={2} />
            </View>
            <View style={{ flex: 1 }}>
              <Text style={styles.infoTitle}>Buyer Protection</Text>
              <Text style={styles.infoBody}>Get a full refund if your item isn&apos;t as described or arrives damaged.</Text>
            </View>
          </View>

          {/* Details */}
          <Text style={styles.h2}>Details</Text>
          <View style={styles.detailCard}>
            {product.condition ? (
              <View style={styles.detailRow}>
                <Text style={styles.detailKey}>Condition</Text>
                <Text style={styles.detailVal}>{product.condition}</Text>
              </View>
            ) : null}
            {product.category ? (
              <View style={styles.detailRow}>
                <Text style={styles.detailKey}>Category</Text>
                <Text style={styles.detailVal}>{product.category}</Text>
              </View>
            ) : null}
            <View style={styles.detailRow}>
              <Text style={styles.detailKey}>Format</Text>
              <Text style={styles.detailVal}>{typeLabel.replace(/^\S+\s/, '')}</Text>
            </View>
            {product.lot_number != null && product.lot_total != null ? (
              <View style={styles.detailRow}>
                <Text style={styles.detailKey}>Lot</Text>
                <Text style={styles.detailVal}>#{product.lot_number} of {product.lot_total}</Text>
              </View>
            ) : null}
            {isBuyNow ? (
              <View style={styles.detailRow}>
                <Text style={styles.detailKey}>Quantity available</Text>
                <Text style={styles.detailVal}>{Math.max(0, product.stock ?? 1)}</Text>
              </View>
            ) : null}
            {product.sudden_death ? (
              <View style={styles.detailRow}>
                <Text style={styles.detailKey}>Sudden death</Text>
                <Text style={styles.detailVal}>On</Text>
              </View>
            ) : null}
          </View>

          {/* Related */}
          {related.length > 0 ? (
            <>
              <Text style={styles.h2}>You may also like</Text>
              <View style={styles.relatedGrid}>
                {related.map((r) => (
                  <Pressable
                    key={r.id}
                    style={styles.relatedCard}
                    onPress={() => router.push(`/product/${r.id}` as Href)}
                  >
                    <View style={[styles.relatedThumb, { backgroundColor: colorFor(r.id) }]}>
                      {r.image_url ? (
                        <Image source={{ uri: mediaSrc(r.image_url) }} style={styles.relatedImg} resizeMode="cover" />
                      ) : (
                        <Image source={categoryCover(r.category)} style={styles.relatedImg} resizeMode="cover" />
                      )}
                      {r.status === 'live' ? (
                        <View style={styles.relatedLive}>
                          <Text style={styles.relatedLiveText}>● LIVE</Text>
                        </View>
                      ) : null}
                    </View>
                    <Text style={styles.relatedTitle} numberOfLines={2}>{r.title}</Text>
                    <Text style={styles.relatedPrice}>{money(r.buy_now_price || r.current_price)}</Text>
                    <Text style={styles.relatedCat} numberOfLines={1}>{r.category || 'Collectibles'}</Text>
                  </Pressable>
                ))}
              </View>
            </>
          ) : null}
          <View style={{ height: 16 }} />
        </View>
      </ScrollView>

      {notice ? <Text style={styles.notice}>{notice}</Text> : null}

      {/* Sticky bottom bar */}
      <View style={[styles.bottomBar, { paddingBottom: insets.bottom + 10 }]}>
        {!isSelf && product.accept_offers && !sold ? (
          <Pressable style={styles.offerBtn} onPress={openRoom}>
            <Text style={styles.offerBtnText}>Make offer</Text>
          </Pressable>
        ) : null}
        <Pressable
          style={[styles.primaryBtn, primary.disabled && styles.primaryBtnDisabled]}
          disabled={primary.disabled || !primary.onPress}
          onPress={primary.onPress}
        >
          {busy ? (
            <ActivityIndicator color={C.onYellow} />
          ) : (
            <Text style={styles.primaryBtnText} numberOfLines={1}>
              {primary.label}
            </Text>
          )}
        </Pressable>
        {isSelf ? (
          <Pressable style={styles.roomBtn} onPress={openRoom}>
            <Gavel color={C.text} size={18} strokeWidth={2.2} />
            <Text style={styles.roomBtnText}>Live show</Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, backgroundColor: C.card },
  center: { flex: 1, backgroundColor: C.card, alignItems: 'center', justifyContent: 'center', padding: 24, gap: 12 },
  content: { backgroundColor: C.card, paddingBottom: 8 },
  mediaWrap: { position: 'relative', backgroundColor: C.input },
  mediaSlide: { height: 420, backgroundColor: C.input },
  mediaImg: { width: '100%', height: '100%' },
  topRow: {
    position: 'absolute', top: 0, left: 0, right: 0,
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    paddingHorizontal: 12, paddingBottom: 8,
  },
  topRowRight: { flexDirection: 'row', gap: 8 },
  circleBtn: {
    width: 40, height: 40, borderRadius: 20,
    backgroundColor: 'rgba(255,255,255,0.92)',
    alignItems: 'center', justifyContent: 'center',
    shadowColor: '#282527', shadowOpacity: 0.14, shadowRadius: 8, shadowOffset: { width: 0, height: 2 }, elevation: 4,
  },
  badgeRow: { position: 'absolute', left: 12, bottom: 14, flexDirection: 'row', gap: 6 },
  badge: { borderRadius: 999, paddingHorizontal: 10, paddingVertical: 4, flexDirection: 'row', alignItems: 'center', gap: 4 },
  badgeLive: { backgroundColor: C.live },
  badgeLiveText: { color: '#fff', fontSize: 11, fontWeight: '800', letterSpacing: 0.6 },
  badgeSold: { backgroundColor: C.heading },
  badgeSoldText: { color: '#fff', fontSize: 11, fontWeight: '800', letterSpacing: 0.6 },
  badgeFlash: { backgroundColor: '#FF8A00' },
  badgeFlashText: { color: C.onYellow, fontSize: 11, fontWeight: '800', letterSpacing: 0.4 },
  badgeGive: { backgroundColor: C.yellow },
  badgeGiveText: { color: C.onYellow, fontSize: 11, fontWeight: '800', letterSpacing: 0.4 },
  dots: { position: 'absolute', bottom: 14, left: 0, right: 0, flexDirection: 'row', justifyContent: 'center', gap: 6 },
  dot: { width: 7, height: 7, borderRadius: 4, backgroundColor: 'rgba(255,255,255,0.55)' },
  dotOn: { backgroundColor: '#fff' },
  body: { paddingHorizontal: 16, paddingTop: 16 },
  priceRow: { flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12 },
  priceLabel: { color: C.muted, fontSize: 12, fontWeight: '700', textTransform: 'uppercase', letterSpacing: 0.5 },
  priceLine: { flexDirection: 'row', alignItems: 'baseline', gap: 8 },
  price: { color: C.text, fontSize: 28, fontWeight: '800', marginTop: 2 },
  priceWas: { color: C.muted, fontSize: 16, fontWeight: '600', textDecorationLine: 'line-through' },
  timerPill: { backgroundColor: C.input, borderRadius: 999, paddingHorizontal: 12, paddingVertical: 6 },
  timerPillUrgent: { backgroundColor: '#FDE7D6' },
  timerText: { color: C.text, fontSize: 16, fontWeight: '800' },
  timerTextUrgent: { color: C.urgent },
  title: { color: C.text, fontSize: 20, fontWeight: '800', lineHeight: 26, marginTop: 8 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 10 },
  chip: {
    backgroundColor: C.input, color: C.text, borderRadius: 999,
    paddingHorizontal: 10, paddingVertical: 5, fontSize: 12, fontWeight: '700', overflow: 'hidden',
  },
  sellerRow: {
    flexDirection: 'row', alignItems: 'center', gap: 12,
    backgroundColor: C.card, borderWidth: 1, borderColor: C.border, borderRadius: 16,
    padding: 12, marginTop: 16,
    shadowColor: '#282527', shadowOpacity: 0.08, shadowRadius: 12, shadowOffset: { width: 0, height: 2 }, elevation: 2,
  },
  avatar: { width: 44, height: 44, borderRadius: 22, alignItems: 'center', justifyContent: 'center' },
  avatarText: { color: '#fff', fontWeight: '900', fontSize: 18 },
  sellerName: { color: C.text, fontSize: 15, fontWeight: '800' },
  sellerSub: { color: C.muted, fontSize: 12, fontWeight: '600', marginTop: 2 },
  followBtn: { backgroundColor: C.yellow, borderRadius: 999, paddingHorizontal: 16, paddingVertical: 9 },
  followBtnOn: { backgroundColor: C.text },
  followBtnText: { color: C.onYellow, fontWeight: '800', fontSize: 13 },
  followBtnTextOn: { color: C.yellow },
  h2: { color: C.heading, fontSize: 17, fontWeight: '800', marginTop: 22, marginBottom: 8 },
  desc: { color: C.text, fontSize: 15, lineHeight: 22 },
  infoCard: {
    flexDirection: 'row', gap: 12, alignItems: 'flex-start',
    backgroundColor: C.card, borderWidth: 1, borderColor: C.border, borderRadius: 16,
    padding: 14, marginTop: 14,
    shadowColor: '#282527', shadowOpacity: 0.08, shadowRadius: 12, shadowOffset: { width: 0, height: 2 }, elevation: 2,
  },
  infoIcon: { width: 40, height: 40, borderRadius: 20, backgroundColor: C.input, alignItems: 'center', justifyContent: 'center' },
  infoIconGreen: { backgroundColor: '#E7F4EE' },
  infoTitle: { color: C.text, fontSize: 15, fontWeight: '800' },
  infoBody: { color: C.muted, fontSize: 13, lineHeight: 19, marginTop: 3 },
  detailCard: { backgroundColor: C.card, borderWidth: 1, borderColor: C.border, borderRadius: 16, paddingHorizontal: 14, paddingVertical: 4 },
  detailRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingVertical: 11, borderBottomWidth: 1, borderBottomColor: C.border },
  detailKey: { color: C.muted, fontSize: 13, fontWeight: '600' },
  detailVal: { color: C.text, fontSize: 14, fontWeight: '700', flexShrink: 1, textAlign: 'right' },
  relatedGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 12 },
  relatedCard: { width: '47%' },
  relatedThumb: { aspectRatio: 4 / 4.6, borderRadius: 14, overflow: 'hidden', backgroundColor: C.input },
  relatedImg: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, width: '100%', height: '100%' },
  relatedLive: { position: 'absolute', top: 8, left: 8, backgroundColor: C.live, borderRadius: 999, paddingHorizontal: 8, paddingVertical: 3 },
  relatedLiveText: { color: '#fff', fontSize: 10, fontWeight: '800' },
  relatedTitle: { color: C.text, fontWeight: '700', fontSize: 14, marginTop: 8, lineHeight: 18 },
  relatedPrice: { color: C.text, fontWeight: '800', fontSize: 15, marginTop: 3 },
  relatedCat: { color: C.muted, fontSize: 12, fontWeight: '600', marginTop: 2 },
  notice: { color: '#b45309', backgroundColor: '#fffbe6', paddingHorizontal: 16, paddingVertical: 9, fontWeight: '700', fontSize: 13 },
  noticeInline: { color: '#b45309', backgroundColor: '#fffbe6', borderRadius: 10, padding: 9, fontWeight: '600', textAlign: 'center' },
  emptyText: { color: C.muted, fontSize: 15, textAlign: 'center' },
  backBtn: { backgroundColor: C.input, borderRadius: 999, paddingHorizontal: 18, paddingVertical: 10 },
  backBtnText: { color: C.text, fontWeight: '800' },
  bottomBar: {
    flexDirection: 'row', alignItems: 'center', gap: 8,
    backgroundColor: C.card, borderTopWidth: 1, borderTopColor: C.border,
    paddingHorizontal: 16, paddingTop: 12,
  },
  primaryBtn: {
    flex: 1, height: 54, borderRadius: 999, backgroundColor: C.yellow,
    alignItems: 'center', justifyContent: 'center', paddingHorizontal: 14,
  },
  primaryBtnDisabled: { opacity: 0.45 },
  primaryBtnText: { color: C.onYellow, fontWeight: '800', fontSize: 16 },
  offerBtn: {
    height: 54, borderRadius: 999, borderWidth: 1.5, borderColor: C.border,
    alignItems: 'center', justifyContent: 'center', paddingHorizontal: 16, backgroundColor: C.card,
  },
  offerBtnText: { color: C.text, fontWeight: '800', fontSize: 14 },
  roomBtn: {
    height: 54, borderRadius: 999, borderWidth: 1.5, borderColor: C.border,
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, paddingHorizontal: 16, backgroundColor: C.card,
  },
  roomBtnText: { color: C.text, fontWeight: '800', fontSize: 14 },
});

import { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Image,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useFocusEffect, useRouter, type Href } from 'expo-router';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Bell, CloudOff, Gift, MessageCircle, Search, Share2 } from 'lucide-react-native';

import { useLiveFeedRefresh } from '../../lib/feedLive';

import {
  C,
  CATEGORIES,
  Conversation,
  FeedRoom,
  StreamRaw,
  apiJson,
  categoryMatches,
  colorFor,
  fetchFeed,
  fetchMyFollowSellerIds,
  loadFollowingHandles,
  loadSession,
  mediaSrc,
  money,
  sellerNameOf,
} from '../../lib/api';
import { categoryCover } from '../../lib/covers';
import { TAB_BAR_BASE_HEIGHT } from './_layout';
import { BuyerReadiness, BuyerSetupBanner, BuyerSetupSheet, fetchBuyerReadiness } from '../../lib/buyerSetup';
import { comingLabel, isBuyerVisibleStream, sortBuyerRooms } from '../../lib/buyerFeed';
import { ShareOptionsSheet, showShareMessage, showShareUrl, trackShare } from '../../lib/share';

function fmtViewers(n: number): string {
  if (n >= 1000) {
    const v = (n / 1000).toFixed(1).replace(/\.0$/, '');
    return `${v}K`;
  }
  return String(n);
}

export default function HomeScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const [rooms, setRooms] = useState<FeedRoom[]>([]);
  const [category, setCategory] = useState('All');
  const [query, setQuery] = useState('');
  const [followingIds, setFollowingIds] = useState<number[]>([]);
  const [followingHandles, setFollowingHandles] = useState<string[]>([]);
  const [unread, setUnread] = useState(0);
  const [giftMsg, setGiftMsg] = useState('');
  const [readiness, setReadiness] = useState<BuyerReadiness>({ hasAddress: null, hasPayment: null });
  const [setupOpen, setSetupOpen] = useState(false);
  const [shareStream, setShareStream] = useState<StreamRaw | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  const [slowWake, setSlowWake] = useState(false);
  const load = useCallback(async (force = false) => {
    try {
      // Category hand-off from the Categories tab: land on Home with
      // that category already selected.
      try {
        const pending = await AsyncStorage.getItem('expo-home-category');
        if (pending) {
          setCategory(pending);
          await AsyncStorage.removeItem('expo-home-category');
        }
      } catch {
        // no pending category
      }
      setRooms(await fetchFeed(force));
      setError('');
    } catch (e) {
      // Friendly message only — technical details stay in the console.
      console.warn('[home] feed load failed', e);
      setRooms([]);
      setError('load-failed');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
    // Followed hosts + inbox badge (best-effort, needs login).
    try {
      const { user: me, token } = await loadSession();
      setFollowingHandles(await loadFollowingHandles());
      if (token) {
        setFollowingIds(await fetchMyFollowSellerIds(token));
        const convos = await apiJson<Conversation[]>('/messages/conversations', { token }).catch(() => []);
        setUnread(Array.isArray(convos) ? convos.reduce((s, c) => s + (c.unread_count || 0), 0) : 0);
      }
      // Buyer setup banner (buyers only; never slows the feed itself).
      if (me && me.role !== 'seller') {
        setReadiness(await fetchBuyerReadiness(token));
      } else {
        setReadiness({ hasAddress: null, hasPayment: null });
      }
    } catch {
      // optional chrome
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      load();
    }, [load]),
  );

  // Refresh automatically when a seller goes live / feed changes —
  // no manual reload needed (see lib/feedLive.ts). Live events force a
  // fresh fetch past the shared cache TTL.
  useLiveFeedRefresh(useCallback(() => load(true), [load]));

  // Friendly wake-up message if the backend is cold-starting (~24s on
  // the free tier) instead of an endless spinner.
  useEffect(() => {
    if (!loading) return undefined;
    const t = setTimeout(() => setSlowWake(true), 8000);
    return () => clearTimeout(t);
  }, [loading]);

  const q = query.trim().toLowerCase();
  const filtered = rooms.filter((r) => {
    // Buyer browsing: live + coming shows (missed shows only within the
    // 2-hour grace). Ended shows never appear on Home.
    if (!isBuyerVisibleStream(r.stream)) return false;
    if (q) {
      const hay = `${r.stream.title} ${sellerNameOf(r.stream)} ${r.stream.category} ${r.products.map((p) => p.title).join(' ')}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    if (category === 'following') {
      const handle = r.stream.seller_username ? `@${r.stream.seller_username}` : '';
      return followingIds.includes(r.stream.seller_id) || followingHandles.includes(handle) || followingHandles.includes(`seller-${r.stream.seller_id}`);
    }
    return categoryMatches(
      r.stream.category,
      category,
      r.products.map((p) => p.category),
      r.products.map((p) => p.title),
      r.stream.title,
    );
  });
  // Live now first, then Coming up soonest first. Trending sorts by
  // viewers, like the PWA pill.
  const visible = category === 'Trending'
    ? [...filtered].sort((a, b) => (b.stream.viewer_count || 0) - (a.stream.viewer_count || 0))
    : sortBuyerRooms(filtered);

  if (loading) {
    return (
      <View style={styles.center}>
        <View style={styles.skeletonCard} />
        <View style={styles.skeletonCard} />
        <View style={styles.skeletonCard} />
        <ActivityIndicator color={C.pink} size="large" style={{ marginTop: 8 }} />
        {slowWake ? (
          <>
            <Text style={styles.wakeText}>Waking up ShopOn…</Text>
            <Text style={styles.wakeSub}>The server may be starting — this can take up to 30 seconds.</Text>
            <Pressable
              style={styles.retryBtn}
              onPress={() => {
                setSlowWake(false);
                setLoading(true);
                void load(true);
              }}
            >
              <Text style={styles.retryBtnText}>Retry</Text>
            </Pressable>
          </>
        ) : null}
      </View>
    );
  }

  // PWA-style small text pills: For You / Trending / Followed Hosts, then
  // every category.
  const pills: { key: string; label: string }[] = [
    { key: 'All', label: 'For You' },
    { key: 'Trending', label: 'Trending' },
    { key: 'following', label: 'Followed Hosts' },
    ...CATEGORIES.filter((c) => c !== 'All').map((c) => ({ key: c, label: c })),
  ];

  return (
    <>
    <FlatList
      data={visible}
      keyExtractor={(r) => String(r.stream.id)}
      numColumns={2}
      columnWrapperStyle={styles.row}
      contentContainerStyle={[styles.list, { paddingTop: insets.top + 12, paddingBottom: TAB_BAR_BASE_HEIGHT + insets.bottom + 28 }]}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => { setRefreshing(true); void load(true); }} tintColor={C.pink} />}
      ListHeaderComponent={
        <View>
          <View style={styles.searchRow}>
            <View style={styles.searchBox}>
              <Search color={C.muted} size={18} strokeWidth={2.4} />
              <TextInput
                style={styles.searchInput}
                value={query}
                onChangeText={setQuery}
                placeholder="Search ShopOn"
                placeholderTextColor={C.muted}
                autoCapitalize="none"
                autoCorrect={false}
                returnKeyType="search"
              />
            </View>
            <Pressable style={styles.iconBtn} onPress={() => router.push('/inbox' as Href)} accessibilityLabel="Messages">
              <MessageCircle color={C.text} size={22} strokeWidth={2.2} />
              {unread > 0 ? (
                <View style={styles.iconBadge}>
                  <Text style={styles.iconBadgeText}>{unread > 9 ? '9+' : unread}</Text>
                </View>
              ) : null}
            </Pressable>
            <Pressable style={styles.iconBtn} onPress={() => router.push('/notifications' as Href)} accessibilityLabel="Notifications">
              <Bell color={C.text} size={22} strokeWidth={2.2} />
            </Pressable>
            <Pressable
              style={styles.iconBtnYellow}
              onPress={() => setGiftMsg('🎁 Daily gift drops happen inside live shows — tap a LIVE card to join!')}
              accessibilityLabel="Gifts"
            >
              <Gift color={C.onYellow} size={20} strokeWidth={2.2} />
            </Pressable>
          </View>
          {giftMsg ? <Text style={styles.giftMsg}>{giftMsg}</Text> : null}

          <BuyerSetupBanner readiness={readiness} onPress={() => setSetupOpen(true)} />

          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.tiles}>
            {pills.map((t) => {
              const active = category === t.key;
              return (
                <Pressable
                  key={t.key}
                  onPress={() => setCategory(t.key)}
                  style={[styles.pill, active && styles.pillActive]}
                >
                  <Text style={[styles.pillLabel, active && styles.pillLabelActive]} numberOfLines={1}>{t.label}</Text>
                </Pressable>
              );
            })}
          </ScrollView>

          {error ? (
            <View style={styles.errorCard}>
              <View style={styles.errorIcon}>
                <CloudOff color={C.text} size={22} strokeWidth={2} />
              </View>
              <View style={{ flex: 1 }}>
                <Text style={styles.errorTitle}>Couldn&apos;t load shows</Text>
                <Text style={styles.errorBody}>Check your connection and try again.</Text>
              </View>
              <Pressable
                style={styles.retryBtn}
                onPress={() => {
                  setLoading(true);
                  setError('');
                  void load();
                }}
              >
                <Text style={styles.retryBtnText}>Retry</Text>
              </Pressable>
            </View>
          ) : (
            <Text style={styles.h}>{category === 'following' ? 'Followed hosts' : 'Live now'} <Text style={styles.count}>{visible.length} shows</Text></Text>
          )}
        </View>
      }
      ListEmptyComponent={
        error ? <View /> : (
          <Text style={styles.empty}>
            {category === 'following'
              ? 'No live shows from sellers you follow right now. Tap Follow in a live room and their shows appear here.'
              : 'No live shows right now. Sellers can go live from the Sell tab.'}
          </Text>
        )
      }
      renderItem={({ item }) => {
        const lot = item.products[0];
        // Badge + tap come from the real stream status, never the lot.
        const isLive = item.stream.status === 'live';
        const isComing = item.stream.status === 'scheduled';
        if (!isLive && !isComing) return null;
        const sName = sellerNameOf(item.stream);
        return (
          <Pressable
            style={styles.card}
            onPress={() => {
              if (isLive) router.push(`/room/${item.stream.id}` as Href);
              else router.push(`/show/${item.stream.id}` as Href);
            }}
          >
            <View style={styles.sellerRow}>
              <View style={[styles.avatar, { backgroundColor: colorFor(item.stream.seller_id) }]}>
                <Text style={styles.avatarText}>{sName.slice(0, 1)}</Text>
              </View>
              <Text style={styles.sellerName} numberOfLines={1}>{sName}</Text>
            </View>
            <View style={[styles.cover, { backgroundColor: colorFor(item.stream.id) }]}>
              {isLive ? (
                <View style={styles.livePill}>
                  <Text style={styles.livePillText}>
                    {item.stream.video_mode === 'recorded'
                      ? `Live • Recorded • ${fmtViewers(item.stream.viewer_count || 0)}`
                      : `Live • ${fmtViewers(item.stream.viewer_count || 0)}`}
                  </Text>
                </View>
              ) : (
                <View style={styles.comingPill}>
                  <Text style={styles.comingPillText}>{comingLabel(item.stream)}</Text>
                </View>
              )}
              {lot?.image_url ? (
                <Image source={{ uri: mediaSrc(lot.image_url) }} style={styles.coverImg} resizeMode="cover" />
              ) : item.stream.cover_url ? (
                <Image source={{ uri: mediaSrc(item.stream.cover_url) }} style={styles.coverImg} resizeMode="cover" />
              ) : (
                <Image source={categoryCover(item.stream.category)} style={styles.coverImg} resizeMode="cover" />
              )}
              <Pressable
                style={styles.shareIconBtn}
                onPress={() => setShareStream(item.stream)}
                accessibilityLabel={`Share ${item.stream.title}`}
                hitSlop={6}
              >
                <Share2 size={16} color="#fff" strokeWidth={2.2} />
              </Pressable>
            </View>
            <Text style={styles.cardTitle} numberOfLines={2}>{item.stream.title}</Text>
            <Text style={styles.cardSub} numberOfLines={1}>
              <Text style={styles.cardCat}>{item.stream.category || 'Collectibles'}</Text>
              {lot ? ` · ${lot.status === 'sold' ? 'Sold' : `${money(lot.current_price)} starting`}` : ''}
            </Text>
          </Pressable>
        );
      }}
    >
      <BuyerSetupSheet
        visible={setupOpen}
        readiness={readiness}
        onClose={() => setSetupOpen(false)}
        onReady={() => {
          setReadiness({ hasAddress: true, hasPayment: true });
        }}
      />
    </FlatList>
    {shareStream ? (
      <ShareOptionsSheet
        visible={!!shareStream}
        onClose={() => setShareStream(null)}
        message={showShareMessage(shareStream)}
        url={showShareUrl(shareStream)}
        onShared={() => void trackShare('stream', shareStream.id)}
        onCopied={() => setGiftMsg('Link copied')}
      />
    ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  center: { flex: 1, backgroundColor: C.bg, alignItems: 'center', justifyContent: 'center' },
  skeletonCard: { width: '86%', height: 120, borderRadius: 16, backgroundColor: C.input, marginBottom: 12 },
  wakeText: { color: C.text, fontSize: 16, fontWeight: '800', marginTop: 12 },
  wakeSub: { color: C.muted, fontSize: 13, marginTop: 4, marginBottom: 14, textAlign: 'center', paddingHorizontal: 32 },
  list: { padding: 12, paddingBottom: 28, backgroundColor: C.bg },
  row: { gap: 12 },
  searchRow: { flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 12 },
  searchBox: {
    flex: 1, flexDirection: 'row', alignItems: 'center', gap: 8,
    backgroundColor: C.input, borderRadius: 999, paddingHorizontal: 14, paddingVertical: 2,
  },
  searchInput: { flex: 1, color: C.text, fontSize: 15, paddingVertical: 10 },
  iconBtn: { width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center' },
  iconBtnYellow: { width: 40, height: 40, borderRadius: 20, backgroundColor: C.yellow, alignItems: 'center', justifyContent: 'center' },
  iconBadge: { position: 'absolute', top: 0, right: 0, minWidth: 18, height: 18, borderRadius: 9, backgroundColor: C.yellow, borderWidth: 1.5, borderColor: C.text, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 4 },
  iconBadgeText: { color: C.text, fontSize: 10, fontWeight: '800' },
  giftMsg: { color: '#555555', fontSize: 13, marginBottom: 10 },
  tiles: { gap: 8, paddingBottom: 14 },
  tile: {
    width: 92, backgroundColor: C.input, borderRadius: 16, borderWidth: 2, borderColor: 'transparent',
    paddingVertical: 12, paddingHorizontal: 6, alignItems: 'center', gap: 6,
  },
  tileActive: { backgroundColor: C.yellow, borderColor: C.text },
  tileEmoji: { fontSize: 34 },
  tileLabel: { color: C.text, fontWeight: '700', fontSize: 12, textAlign: 'center' },
  pill: { backgroundColor: C.input, borderWidth: 2, borderColor: 'transparent', borderRadius: 999, paddingHorizontal: 16, paddingVertical: 9 },
  pillActive: { backgroundColor: C.yellow, borderColor: C.text },
  pillLabel: { color: '#333333', fontWeight: '700', fontSize: 13 },
  pillLabelActive: { color: C.text },
  h: { color: C.text, fontSize: 20, fontWeight: '800', marginBottom: 10 },
  count: { color: C.muted, fontSize: 13, fontWeight: '600' },
  error: { color: '#b91c1c', marginBottom: 12 },
  errorCard: {
    flexDirection: 'row', alignItems: 'center', gap: 12,
    backgroundColor: C.card, borderWidth: 1, borderColor: C.border, borderRadius: 16,
    padding: 14, marginBottom: 12,
  },
  errorIcon: { width: 42, height: 42, borderRadius: 21, backgroundColor: C.input, alignItems: 'center', justifyContent: 'center' },
  errorTitle: { color: C.text, fontSize: 15, fontWeight: '800' },
  errorBody: { color: C.muted, fontSize: 13, marginTop: 2 },
  retryBtn: { backgroundColor: C.yellow, borderRadius: 999, paddingHorizontal: 16, paddingVertical: 9 },
  retryBtnText: { color: C.onYellow, fontWeight: '800', fontSize: 13 },
  empty: { color: C.muted, marginTop: 24, textAlign: 'center', lineHeight: 20 },
  // Fixed half width (not flex:1): a lone last card in a row must stay
  // half-width like the cards above, not stretch full-width.
  card: { flexBasis: '48.5%', flexGrow: 0, marginBottom: 18 },
  sellerRow: { flexDirection: 'row', alignItems: 'center', gap: 7, marginBottom: 7 },
  avatar: { width: 26, height: 26, borderRadius: 13, alignItems: 'center', justifyContent: 'center' },
  avatarText: { color: '#fff', fontWeight: '900', fontSize: 12 },
  sellerName: { color: C.text, fontWeight: '700', fontSize: 13, flexShrink: 1 },
  cover: {
    aspectRatio: 4 / 5, borderRadius: 16, alignItems: 'center', justifyContent: 'center', overflow: 'hidden',
  },
  coverImg: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, width: '100%', height: '100%' },
  coverEmoji: { fontSize: 56 },
  livePill: {
    position: 'absolute', top: 10, left: 10, zIndex: 2,
    backgroundColor: C.live, borderRadius: 999, paddingHorizontal: 9, paddingVertical: 3,
  },
  livePillEnded: { backgroundColor: '#555555' },
  shareIconBtn: {
    position: 'absolute', top: 10, right: 10, zIndex: 3,
    width: 32, height: 32, borderRadius: 16, backgroundColor: 'rgba(0,0,0,0.45)',
    alignItems: 'center', justifyContent: 'center',
  },
  comingPill: {
    position: 'absolute', top: 10, left: 10, zIndex: 2,
    backgroundColor: 'rgba(255,255,255,0.92)', borderRadius: 999, paddingHorizontal: 9, paddingVertical: 3,
  },
  comingPillText: { color: C.text, fontSize: 10, fontWeight: '800' },
  livePillText: { color: '#fff', fontSize: 10, fontWeight: '800' },
  cardTitle: { color: C.text, fontWeight: '800', fontSize: 14, marginTop: 8, lineHeight: 18 },
  cardSub: { color: C.muted, fontSize: 12, marginTop: 3 },
  cardCat: { color: '#2563eb', fontWeight: '600' },
});

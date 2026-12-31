import { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Image,
  Pressable,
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
  emojiFor,
  fetchFeed,
  loadSession,
  mediaSrc,
  money,
  sellerNameOf,
} from '../../lib/api';
import { categoryCover } from '../../lib/covers';
import { TAB_BAR_BASE_HEIGHT } from './_layout';
import { comingLabel, isBuyerVisibleStream, sortBuyerRooms } from '../../lib/buyerFeed';
import { ShareOptionsSheet, showShareMessage, showShareUrl, trackShare } from '../../lib/share';

export default function CategoriesScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const [rooms, setRooms] = useState<FeedRoom[]>([]);
  const [category, setCategory] = useState('All');
  const [sortTab, setSortTab] = useState<'recommended' | 'popular' | 'az'>('recommended');
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState('');
  const [unread, setUnread] = useState(0);
  const [giftMsg, setGiftMsg] = useState('');
  const [loadError, setLoadError] = useState(false);
  const [shareStream, setShareStream] = useState<StreamRaw | null>(null);

  const [slowWake, setSlowWake] = useState(false);
  const load = useCallback(async (force = false) => {
    setLoadError(false);
    try {
      setRooms(await fetchFeed(force));
    } catch (e) {
      console.warn('[categories] feed load failed', e);
      setRooms([]);
      setLoadError(true);
    } finally {
      setLoading(false);
    }
    // Inbox badge for the chat icon (best-effort, needs login).
    try {
      const { token } = await loadSession();
      if (token) {
        const convos = await apiJson<Conversation[]>('/messages/conversations', { token }).catch(() => []);
        setUnread(Array.isArray(convos) ? convos.reduce((s, c) => s + (c.unread_count || 0), 0) : 0);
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

  // Stay fresh automatically when shows/products change (see lib/feedLive.ts).
  useLiveFeedRefresh(useCallback(() => load(true), [load]));

  useEffect(() => {
    if (!loading) return undefined;
    const t = setTimeout(() => setSlowWake(true), 8000);
    return () => clearTimeout(t);
  }, [loading]);

  // Buyer browsing only: live + scheduled/coming. Ended shows never count
  // on tiles and never appear in the lists below.
  const buyerRooms = rooms.filter((r) => isBuyerVisibleStream(r.stream));
  const countFor = (c: string) =>
    buyerRooms.filter((r) =>
      categoryMatches(r.stream.category, c, r.products.map((p) => p.category), r.products.map((p) => p.title), r.stream.title),
    ).length;
  const sortedCats = [...CATEGORIES.filter((c) => c !== 'All')].sort((a, b) => {
    if (sortTab === 'popular') return countFor(b) - countFor(a);
    if (sortTab === 'az') return a.localeCompare(b);
    return 0;
  });

  const q = query.trim().toLowerCase();
  const filteredCats = q ? sortedCats.filter((c) => c.toLowerCase().includes(q)) : sortedCats;

  const visible = sortBuyerRooms(buyerRooms.filter((r) =>
    categoryMatches(
      r.stream.category,
      category,
      r.products.map((p) => p.category),
      r.products.map((p) => p.title),
      r.stream.title,
    ),
  ));

  // Tapping a category card goes to Home with that category selected,
  // showing its live shows there (like the PWA Categories flow).
  const openCategory = async (c: string) => {
    try {
      await AsyncStorage.setItem('expo-home-category', c);
    } catch {
      // fall back to local filter below
    }
    setCategory(c);
    router.replace('/' as Href);
  };

  const trending = [...buyerRooms]
    .filter((r) => r.stream.status === 'live')
    // Trending follows the selected category tile, so tapping "Watches"
    // never leaves unrelated trending cards above the watches list.
    .filter((r) =>
      categoryMatches(
        r.stream.category,
        category,
        r.products.map((p) => p.category),
        r.products.map((p) => p.title),
        r.stream.title,
      ),
    )
    .sort((a, b) => (b.stream.viewer_count || 0) - (a.stream.viewer_count || 0))
    .slice(0, 6);

  if (loading) {
    return (
      <View style={styles.center}>
        <ActivityIndicator color={C.pink} size="large" />
        {slowWake ? (
          <>
            <Text style={{ color: C.text, fontSize: 16, fontWeight: '800', marginTop: 12 }}>Waking up ShopOn…</Text>
            <Text style={{ color: C.muted, fontSize: 13, marginTop: 4, marginBottom: 14 }}>The server may be starting — this can take up to 30 seconds.</Text>
            <Pressable
              style={{ backgroundColor: C.yellow, borderRadius: 999, paddingHorizontal: 16, paddingVertical: 9 }}
              onPress={() => { setSlowWake(false); setLoading(true); void load(true); }}
            >
              <Text style={{ color: C.onYellow, fontWeight: '800', fontSize: 13 }}>Retry</Text>
            </Pressable>
          </>
        ) : null}
      </View>
    );
  }

  return (
    <>
    <ScrollView contentContainerStyle={[styles.content, { paddingTop: insets.top + 16, paddingBottom: TAB_BAR_BASE_HEIGHT + insets.bottom + 40 }]} keyboardShouldPersistTaps="handled" keyboardDismissMode="none">
      {/* Same top row as Home: search + chat/bell/gift, no page title. */}
      <View style={styles.searchRow}>
        <View style={styles.searchBox}>
          <Search color={C.muted} size={18} strokeWidth={2.4} />
          <TextInput
            style={styles.searchInput}
            value={query}
            onChangeText={setQuery}
            placeholder="Search categories"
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
      <View style={styles.sortRow}>
        {(
          [
            ['recommended', 'Recommended'],
            ['popular', 'Popular'],
            ['az', 'A–Z'],
          ] as ['recommended' | 'popular' | 'az', string][]
        ).map(([key, label]) => (
          <Pressable
            key={key}
            style={[styles.sortChip, sortTab === key && styles.sortChipActive]}
            onPress={() => setSortTab(key)}
          >
            <Text style={[styles.sortChipText, sortTab === key && styles.sortChipTextActive]}>{label}</Text>
          </Pressable>
        ))}
      </View>

      {loadError ? (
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
              void load();
            }}
          >
            <Text style={styles.retryBtnText}>Retry</Text>
          </Pressable>
        </View>
      ) : null}

      {trending.length > 0 ? (
        <>
          <Text style={styles.h2}>{category === 'All' ? '🔥 Trending now' : `🔥 Trending in ${category}`}</Text>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.trendRow}>
            {trending.map(({ stream, products }) => {
              const lot = products[0];
              return (
                <Pressable key={stream.id} style={styles.trendCard} onPress={() => router.push(`/room/${stream.id}` as Href)}>
                  <View style={[styles.trendCover, { backgroundColor: colorFor(stream.id) }]}>
                    {lot?.image_url ? (
                      <Image source={{ uri: mediaSrc(lot.image_url) }} style={styles.thumbImg} resizeMode="cover" />
                    ) : stream.cover_url ? (
                      <Image source={{ uri: mediaSrc(stream.cover_url) }} style={styles.thumbImg} resizeMode="cover" />
                    ) : (
                      <Image source={categoryCover(stream.category)} style={styles.thumbImg} resizeMode="cover" />
                    )}
                    <View style={styles.livePill}>
                      <Text style={styles.livePillText}>● LIVE{stream.video_mode === 'recorded' ? ' · Recorded' : ''} · {stream.viewer_count || 0}</Text>
                    </View>
                    <Pressable
                      style={styles.shareIconBtn}
                      onPress={() => setShareStream(stream)}
                      accessibilityLabel={`Share ${stream.title}`}
                      hitSlop={6}
                    >
                      <Share2 size={15} color="#fff" strokeWidth={2.2} />
                    </Pressable>
                  </View>
                  <Text style={styles.roomTitle} numberOfLines={1}>{stream.title}</Text>
                  <Text style={styles.roomSub} numberOfLines={1}>{sellerNameOf(stream)}</Text>
                </Pressable>
              );
            })}
          </ScrollView>
        </>
      ) : null}

      {q && filteredCats.length === 0 ? (
        <Text style={styles.muted}>No categories match “{query.trim()}”.</Text>
      ) : null}
      <View style={styles.grid}>
        {filteredCats.map((c) => {
          const n = countFor(c);
          return (
            <Pressable
              key={c}
              style={[styles.tile, category === c && styles.tileActive]}
              onPress={() => void openCategory(c)}
            >
              <Text style={styles.tileEmoji}>{emojiFor(c)}</Text>
              <Text style={styles.tileLabel} numberOfLines={2}>{c}</Text>
              {n > 0 ? <Text style={styles.tileCount}>{n} live</Text> : null}
            </Pressable>
          );
        })}
      </View>
      <Text style={styles.h2}>{category === 'All' ? 'All live shows' : category} · {visible.length}</Text>
      {visible.length === 0 ? (
        loadError ? null : (
          <Text style={styles.muted}>No live or upcoming shows in this category right now.</Text>
        )
      ) : (
        <View style={styles.rooms}>
          {visible.map(({ stream, products }) => {
            const lot = products[0];
            const live = stream.status === 'live';
            const coming = stream.status === 'scheduled';
            if (!live && !coming) return null;
            return (
              <Pressable
                key={stream.id}
                style={styles.roomCard}
                onPress={() => {
                  if (live) router.push(`/room/${stream.id}` as Href);
                  else router.push(`/show/${stream.id}` as Href);
                }}
              >
                <View style={[styles.thumb, { backgroundColor: colorFor(stream.id) }]}>
                  {lot?.image_url ? (
                    <Image source={{ uri: mediaSrc(lot.image_url) }} style={styles.thumbImg} resizeMode="cover" />
                  ) : stream.cover_url ? (
                    <Image source={{ uri: mediaSrc(stream.cover_url) }} style={styles.thumbImg} resizeMode="cover" />
                  ) : (
                    <Image source={categoryCover(stream.category)} style={styles.thumbImg} resizeMode="cover" />
                  )}
                  {live ? (
                    <View style={styles.livePill}>
                      <Text style={styles.livePillText}>● LIVE{stream.video_mode === 'recorded' ? ' · Recorded' : ''}</Text>
                    </View>
                  ) : (
                    <View style={styles.comingPill}>
                      <Text style={styles.comingPillText}>{comingLabel(stream)}</Text>
                    </View>
                  )}
                  <Pressable
                    style={styles.shareIconBtn}
                    onPress={() => setShareStream(stream)}
                    accessibilityLabel={`Share ${stream.title}`}
                    hitSlop={6}
                  >
                    <Share2 size={15} color="#fff" strokeWidth={2.2} />
                  </Pressable>
                </View>
                <Text style={styles.roomTitle} numberOfLines={1}>{stream.title}</Text>
                <Text style={styles.roomSub} numberOfLines={1}>
                  {sellerNameOf(stream)} · {lot ? money(lot.current_price) : '—'}
                </Text>
              </Pressable>
            );
          })}
        </View>
      )}
    </ScrollView>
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
  shareIconBtn: {
    position: 'absolute', top: 8, right: 8, zIndex: 3,
    width: 32, height: 32, borderRadius: 16, backgroundColor: 'rgba(0,0,0,0.45)',
    alignItems: 'center', justifyContent: 'center',
  },
  center: { flex: 1, backgroundColor: C.bg, alignItems: 'center', justifyContent: 'center' },
  content: { padding: 16, backgroundColor: C.bg, flexGrow: 1 },
  h: { color: C.text, fontSize: 22, fontWeight: '800', marginBottom: 12 },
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
  h2: { color: C.text, fontSize: 17, fontWeight: '800', marginTop: 18, marginBottom: 10 },
  muted: { color: C.muted },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  tile: {
    width: '31%', height: 104, backgroundColor: C.input, borderRadius: 14, paddingVertical: 12, paddingHorizontal: 6,
    alignItems: 'center', justifyContent: 'center', gap: 4,
  },
  tileActive: { backgroundColor: C.yellow },
  tileEmoji: { fontSize: 22 },
  tileLabel: { color: C.text, fontWeight: '700', fontSize: 12, lineHeight: 15, textAlign: 'center' },
  tileCount: { color: '#b91c1c', fontWeight: '800', fontSize: 10 },
  errorCard: {
    flexDirection: 'row', alignItems: 'center', gap: 12,
    backgroundColor: C.card, borderWidth: 1, borderColor: C.border, borderRadius: 16,
    padding: 14, marginBottom: 14,
  },
  errorIcon: { width: 42, height: 42, borderRadius: 21, backgroundColor: C.input, alignItems: 'center', justifyContent: 'center' },
  errorTitle: { color: C.text, fontSize: 15, fontWeight: '800' },
  errorBody: { color: C.muted, fontSize: 13, marginTop: 2 },
  retryBtn: { backgroundColor: C.yellow, borderRadius: 999, paddingHorizontal: 16, paddingVertical: 9 },
  retryBtnText: { color: C.onYellow, fontWeight: '800', fontSize: 13 },
  sortRow: { flexDirection: 'row', gap: 8, marginBottom: 12 },
  sortChip: { backgroundColor: C.input, borderRadius: 999, paddingHorizontal: 14, paddingVertical: 8 },
  sortChipActive: { backgroundColor: C.text },
  sortChipText: { color: '#333333', fontWeight: '700', fontSize: 13 },
  sortChipTextActive: { color: '#fff' },
  trendRow: { gap: 12, paddingBottom: 4 },
  trendCard: { width: 150 },
  trendCover: { height: 96, borderRadius: 14, alignItems: 'center', justifyContent: 'center', overflow: 'hidden' },
  rooms: { flexDirection: 'row', flexWrap: 'wrap', gap: 12 },
  roomCard: { width: '47%', marginBottom: 16 },
  thumb: { aspectRatio: 4 / 4.6, borderRadius: 16, alignItems: 'center', justifyContent: 'center', overflow: 'hidden' },
  thumbImg: { position: 'absolute', inset: 0, width: '100%', height: '100%' },
  thumbEmoji: { fontSize: 44 },
  livePill: { position: 'absolute', top: 8, left: 8, backgroundColor: C.live, borderRadius: 999, paddingHorizontal: 8, paddingVertical: 3 },
  livePillOff: { backgroundColor: '#555555' },
  comingPill: { position: 'absolute', top: 8, left: 8, backgroundColor: 'rgba(255,255,255,0.92)', borderRadius: 999, paddingHorizontal: 8, paddingVertical: 3 },
  comingPillText: { color: C.text, fontSize: 10, fontWeight: '800' },
  livePillText: { color: '#fff', fontSize: 10, fontWeight: '800' },
  roomTitle: { color: C.text, fontWeight: '800', fontSize: 14, marginTop: 8 },
  roomSub: { color: C.muted, fontSize: 12, marginTop: 2 },
});

import { useCallback, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useFocusEffect, useRouter, type Href } from 'expo-router';

import {
  C,
  CATEGORIES,
  FeedRoom,
  apiBase,
  categoryMatches,
  colorFor,
  emojiFor,
  fetchFeed,
  money,
  sellerNameOf,
} from '../../lib/api';

export default function HomeScreen() {
  const router = useRouter();
  const [rooms, setRooms] = useState<FeedRoom[]>([]);
  const [category, setCategory] = useState('All');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async () => {
    try {
      setRooms(await fetchFeed());
      setError('');
    } catch {
      setError(`Cannot reach the backend at ${apiBase()}. Is the API running?`);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      load();
    }, [load]),
  );

  const visible = rooms.filter((r) =>
    categoryMatches(
      r.stream.category,
      category,
      r.products.map((p) => p.category),
      r.products.map((p) => p.title),
      r.stream.title,
    ),
  );

  if (loading) {
    return (
      <View style={styles.center}>
        <ActivityIndicator color={C.pink} size="large" />
      </View>
    );
  }

  return (
    <FlatList
      data={visible}
      keyExtractor={(r) => String(r.stream.id)}
      numColumns={2}
      columnWrapperStyle={styles.row}
      contentContainerStyle={styles.list}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => { setRefreshing(true); load(); }} tintColor={C.pink} />}
      ListHeaderComponent={
        <View>
          <View style={styles.banner}>
            <View style={{ flex: 1 }}>
              <Text style={styles.bannerTitle}>🔥 LIVE DROP EVENT</Text>
              <Text style={styles.bannerText}>
                Tap any stream — the seller pins a lot, then you have 30 seconds to bid.
              </Text>
            </View>
            <Pressable style={styles.goLive} onPress={() => router.push('/sell' as Href)}>
              <Text style={styles.goLiveText}>+ Go Live</Text>
            </Pressable>
          </View>
          <Pressable style={styles.msgRow} onPress={() => router.push('/inbox' as Href)}>
            <Text style={styles.msgRowText}>💬 Messages</Text>
            <Text style={{ color: C.muted, fontWeight: '800' }}>›</Text>
          </Pressable>
          <Text style={styles.h}>Live now <Text style={styles.count}>{rooms.length} shows</Text></Text>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chips}>
            {CATEGORIES.map((c) => (
              <Pressable
                key={c}
                onPress={() => setCategory(c)}
                style={[styles.chip, category === c && styles.chipActive]}
              >
                <Text style={[styles.chipText, category === c && styles.chipTextActive]}>{c}</Text>
              </Pressable>
            ))}
          </ScrollView>
          {error ? <Text style={styles.error}>{error}</Text> : null}
        </View>
      }
      ListEmptyComponent={
        error ? <View /> : <Text style={styles.empty}>No live shows right now. Sellers can go live from the Sell tab.</Text>
      }
      renderItem={({ item }) => {
        const lot = item.products[0];
        const ended = lot?.status === 'sold' || lot?.status === 'unsold';
        return (
          <Pressable
            style={styles.card}
            onPress={() => router.push(`/room/${item.stream.id}` as Href)}
          >
            <View style={[styles.thumb, { backgroundColor: colorFor(item.stream.id) }]}>
              <View style={styles.livePill}>
                <Text style={styles.livePillText}>{ended ? 'ENDED' : '● LIVE'}</Text>
              </View>
              <View style={styles.viewers}>
                <Text style={styles.viewersText}>👁 {item.stream.viewer_count || 128}</Text>
              </View>
              <Text style={styles.thumbEmoji}>{emojiFor(item.stream.category, lot?.title)}</Text>
              {lot ? (
                <View style={styles.overlay}>
                  <Text style={styles.lotTitle} numberOfLines={1}>
                    {emojiFor(lot.category, lot.title)} {lot.title}
                  </Text>
                  <View style={styles.overlayRow}>
                    <Text style={styles.price}>{lot.status === 'sold' ? 'Sold' : money(lot.current_price)}</Text>
                    <Text style={styles.bidPill}>{lot.status === 'sold' ? 'SOLD' : 'BID'}</Text>
                  </View>
                </View>
              ) : null}
            </View>
            <Text style={styles.cardTitle} numberOfLines={1}>{item.stream.title}</Text>
            <Text style={styles.seller} numberOfLines={1}>
              {sellerNameOf(item.stream)} · {item.stream.category || 'Collectibles'}
            </Text>
          </Pressable>
        );
      }}
    />
  );
}

const styles = StyleSheet.create({
  center: { flex: 1, backgroundColor: C.bg, alignItems: 'center', justifyContent: 'center' },
  list: { padding: 12, paddingBottom: 28, backgroundColor: C.bg },
  row: { gap: 12 },
  banner: {
    backgroundColor: '#ffe414',
    borderColor: '#111111',
    borderWidth: 1,
    borderRadius: 18,
    padding: 16,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    marginBottom: 18,
  },
  bannerTitle: { color: C.pink, fontWeight: '800', letterSpacing: 0.6, marginBottom: 4 },
  bannerText: { color: '#333333', lineHeight: 19 },
  goLive: { backgroundColor: C.pink, borderRadius: 999, paddingHorizontal: 16, paddingVertical: 10 },
  goLiveText: { color: '#fff', fontWeight: '800' },
  msgRow: {
    flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center',
    borderWidth: 1.5, borderColor: C.border, borderRadius: 14, paddingHorizontal: 16, paddingVertical: 12, marginBottom: 18,
  },
  msgRowText: { color: C.text, fontWeight: '800', fontSize: 15 },
  h: { color: C.text, fontSize: 20, fontWeight: '800', marginBottom: 10 },
  count: { color: C.muted, fontSize: 13, fontWeight: '600' },
  chips: { gap: 8, paddingBottom: 14 },
  chip: { backgroundColor: '#f1f1f1', borderRadius: 999, paddingHorizontal: 14, paddingVertical: 8 },
  chipActive: { backgroundColor: C.pink },
  chipText: { color: '#333333', fontWeight: '700', fontSize: 13 },
  chipTextActive: { color: '#fff' },
  error: { color: '#b91c1c', marginBottom: 12 },
  empty: { color: C.muted, marginTop: 24, textAlign: 'center' },
  card: { flex: 1, marginBottom: 18 },
  thumb: {
    aspectRatio: 4 / 4.3,
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
  },
  thumbEmoji: { fontSize: 52 },
  livePill: {
    position: 'absolute', top: 10, left: 10,
    backgroundColor: C.live, borderRadius: 999, paddingHorizontal: 9, paddingVertical: 3,
  },
  livePillText: { color: '#fff', fontSize: 10, fontWeight: '800' },
  viewers: {
    position: 'absolute', top: 10, right: 10,
    backgroundColor: 'rgba(0,0,0,0.55)', borderRadius: 999, paddingHorizontal: 8, paddingVertical: 3,
  },
  viewersText: { color: '#fff', fontSize: 11, fontWeight: '700' },
  overlay: {
    position: 'absolute', left: 8, right: 8, bottom: 8,
    backgroundColor: 'rgba(0,0,0,0.62)', borderRadius: 12, padding: 8,
  },
  lotTitle: { color: '#fff', fontSize: 12, fontWeight: '600' },
  overlayRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginTop: 4 },
  price: { color: '#ffffff', fontWeight: '800', fontSize: 15 },
  bidPill: {
    color: '#111111', backgroundColor: C.yellow,
    fontSize: 10, fontWeight: '800', borderRadius: 6, paddingHorizontal: 7, paddingVertical: 3, overflow: 'hidden',
  },
  cardTitle: { color: C.text, fontWeight: '800', fontSize: 14, marginTop: 8 },
  seller: { color: C.muted, fontSize: 12, marginTop: 2 },
});

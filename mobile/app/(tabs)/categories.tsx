import { useCallback, useState } from 'react';
import {
  ActivityIndicator,
  Image,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useFocusEffect, useRouter, type Href } from 'expo-router';
import AsyncStorage from '@react-native-async-storage/async-storage';

import {
  C,
  CATEGORIES,
  FeedRoom,
  categoryMatches,
  colorFor,
  emojiFor,
  fetchFeed,
  mediaSrc,
  money,
  sellerNameOf,
} from '../../lib/api';

export default function CategoriesScreen() {
  const router = useRouter();
  const [rooms, setRooms] = useState<FeedRoom[]>([]);
  const [category, setCategory] = useState('All');
  const [sortTab, setSortTab] = useState<'recommended' | 'popular' | 'az'>('recommended');
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    try {
      setRooms(await fetchFeed());
    } catch {
      setRooms([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      load();
    }, [load]),
  );

  const countFor = (c: string) =>
    rooms.filter((r) =>
      categoryMatches(r.stream.category, c, r.products.map((p) => p.category), r.products.map((p) => p.title), r.stream.title),
    ).length;
  const sortedCats = [...CATEGORIES.filter((c) => c !== 'All')].sort((a, b) => {
    if (sortTab === 'popular') return countFor(b) - countFor(a);
    if (sortTab === 'az') return a.localeCompare(b);
    return 0;
  });

  const visible = rooms.filter((r) =>
    categoryMatches(
      r.stream.category,
      category,
      r.products.map((p) => p.category),
      r.products.map((p) => p.title),
      r.stream.title,
    ),
  );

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

  const trending = [...rooms]
    .filter((r) => r.stream.status === 'live')
    .sort((a, b) => (b.stream.viewer_count || 0) - (a.stream.viewer_count || 0))
    .slice(0, 6);

  if (loading) {
    return (
      <View style={styles.center}>
        <ActivityIndicator color={C.pink} size="large" />
      </View>
    );
  }

  return (
    <ScrollView contentContainerStyle={styles.content}>
      <Text style={styles.h}>Categories</Text>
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

      {trending.length > 0 ? (
        <>
          <Text style={styles.h2}>🔥 Trending now</Text>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.trendRow}>
            {trending.map(({ stream, products }) => {
              const lot = products[0];
              return (
                <Pressable key={stream.id} style={styles.trendCard} onPress={() => router.push(`/room/${stream.id}` as Href)}>
                  <View style={[styles.trendCover, { backgroundColor: colorFor(stream.id) }]}>
                    {lot?.image_url ? (
                      <Image source={{ uri: mediaSrc(lot.image_url) }} style={styles.thumbImg} resizeMode="cover" />
                    ) : (
                      <Text style={styles.thumbEmoji}>{emojiFor(stream.category, lot?.title)}</Text>
                    )}
                    <View style={styles.livePill}>
                      <Text style={styles.livePillText}>● LIVE · {stream.viewer_count || 0}</Text>
                    </View>
                  </View>
                  <Text style={styles.roomTitle} numberOfLines={1}>{stream.title}</Text>
                  <Text style={styles.roomSub} numberOfLines={1}>{sellerNameOf(stream)}</Text>
                </Pressable>
              );
            })}
          </ScrollView>
        </>
      ) : null}

      <View style={styles.grid}>
        {sortedCats.map((c) => {
          const n = countFor(c);
          return (
            <Pressable
              key={c}
              style={[styles.tile, category === c && styles.tileActive]}
              onPress={() => void openCategory(c)}
            >
              <Text style={styles.tileEmoji}>{emojiFor(c)}</Text>
              <Text style={styles.tileLabel} numberOfLines={1}>{c}</Text>
              {n > 0 ? <Text style={styles.tileCount}>{n} live</Text> : null}
            </Pressable>
          );
        })}
      </View>
      <Text style={styles.h2}>{category === 'All' ? 'All live shows' : category} · {visible.length}</Text>
      {visible.length === 0 ? (
        <Text style={styles.muted}>No live shows in this category right now.</Text>
      ) : (
        <View style={styles.rooms}>
          {visible.map(({ stream, products }) => {
            const lot = products[0];
            const live = stream.status === 'live';
            return (
              <Pressable
                key={stream.id}
                style={styles.roomCard}
                onPress={() => router.push(`/room/${stream.id}` as Href)}
              >
                <View style={[styles.thumb, { backgroundColor: colorFor(stream.id) }]}>
                  {lot?.image_url ? (
                    <Image source={{ uri: mediaSrc(lot.image_url) }} style={styles.thumbImg} resizeMode="cover" />
                  ) : (
                    <Text style={styles.thumbEmoji}>{emojiFor(stream.category, lot?.title)}</Text>
                  )}
                  <View style={[styles.livePill, !live && styles.livePillOff]}>
                    <Text style={styles.livePillText}>{live ? '● LIVE' : stream.status.toUpperCase()}</Text>
                  </View>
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
  );
}

const styles = StyleSheet.create({
  center: { flex: 1, backgroundColor: C.bg, alignItems: 'center', justifyContent: 'center' },
  content: { padding: 16, backgroundColor: C.bg, flexGrow: 1 },
  h: { color: C.text, fontSize: 22, fontWeight: '800', marginBottom: 12 },
  h2: { color: C.text, fontSize: 17, fontWeight: '800', marginTop: 18, marginBottom: 10 },
  muted: { color: C.muted },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  tile: {
    width: '31%', backgroundColor: '#f1f1f1', borderRadius: 14, paddingVertical: 12, paddingHorizontal: 6,
    alignItems: 'center', gap: 4,
  },
  tileActive: { backgroundColor: C.yellow },
  tileEmoji: { fontSize: 22 },
  tileLabel: { color: C.text, fontWeight: '700', fontSize: 12, textAlign: 'center' },
  tileCount: { color: '#b91c1c', fontWeight: '800', fontSize: 10 },
  sortRow: { flexDirection: 'row', gap: 8, marginBottom: 12 },
  sortChip: { backgroundColor: '#f1f1f1', borderRadius: 999, paddingHorizontal: 14, paddingVertical: 8 },
  sortChipActive: { backgroundColor: '#111111' },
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
  livePillText: { color: '#fff', fontSize: 10, fontWeight: '800' },
  roomTitle: { color: C.text, fontWeight: '800', fontSize: 14, marginTop: 8 },
  roomSub: { color: C.muted, fontSize: 12, marginTop: 2 },
});

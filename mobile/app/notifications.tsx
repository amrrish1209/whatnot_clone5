import { useCallback, useState } from 'react';
import { ActivityIndicator, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useFocusEffect, useRouter, type Href } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { C, NotificationRaw, apiJson, loadSession } from '../lib/api';

const BUYER_TYPES = new Set(['auction_won', 'outbid', 'order_shipped', 'order_delivered']);
const IMPORTANT_TYPES = new Set(['auction_won', 'item_sold', 'seller_live']);

const ICONS: Record<string, string> = {
  seller_live: '🔴',
  auction_won: '🎉',
  item_sold: '🏷️',
  outbid: '🔥',
  order_paid: '💰',
  order_shipped: '📦',
  order_delivered: '✅',
};

function fmtDate(iso: string) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString('en-US', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
}

export default function NotificationsScreen() {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const [items, setItems] = useState<NotificationRaw[]>([]);
  const [filter, setFilter] = useState<'all' | 'buyer' | 'important'>('all');
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loggedIn, setLoggedIn] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    const { token } = await loadSession();
    setLoggedIn(!!token);
    if (!token) {
      setItems([]);
      setLoading(false);
      setRefreshing(false);
      return;
    }
    try {
      setItems(await apiJson<NotificationRaw[]>('/notifications?limit=80', { token }));
      setError('');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load notifications');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load]),
  );

  const visible = items.filter((n) => {
    if (filter === 'buyer') return BUYER_TYPES.has(n.type);
    if (filter === 'important') return IMPORTANT_TYPES.has(n.type);
    return true;
  });

  const openItem = async (n: NotificationRaw) => {
    if (!n.is_read) {
      setItems((prev) => prev.map((x) => (x.id === n.id ? { ...x, is_read: true } : x)));
      const { token } = await loadSession();
      if (token) {
        void apiJson(`/notifications/${n.id}/read`, { method: 'POST', token }).catch(() => {});
      }
    }
    const streamId = Number((n.data as any)?.stream_id || 0);
    const orderId = Number((n.data as any)?.order_id || 0);
    if (streamId) router.push(`/room/${streamId}` as Href);
    else if (orderId) router.push('/orders' as Href);
  };

  if (loading) {
    return (
      <View style={styles.center}>
        <ActivityIndicator color={C.pink} size="large" />
      </View>
    );
  }

  if (!loggedIn) {
    return (
      <View style={styles.center}>
        <Text style={styles.h}>Notifications</Text>
        <Text style={styles.muted}>Log in to see seller-live alerts, wins and order updates.</Text>
        <Pressable style={styles.primaryBtn} onPress={() => router.push('/account' as Href)}>
          <Text style={styles.primaryText}>Log in / Sign up</Text>
        </Pressable>
      </View>
    );
  }

  return (
    <ScrollView
      contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + 40 }]}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => { setRefreshing(true); void load(); }} tintColor={C.pink} />}
    >
      <View style={styles.chips}>
        {(
          [
            ['all', 'All'],
            ['buyer', 'Buyer'],
            ['important', 'Important'],
          ] as [typeof filter, string][]
        ).map(([k, label]) => (
          <Pressable key={k} style={[styles.chip, filter === k && styles.chipActive]} onPress={() => setFilter(k)}>
            <Text style={[styles.chipText, filter === k && styles.chipTextActive]}>{label}</Text>
          </Pressable>
        ))}
      </View>
      {error ? <Text style={styles.error}>{error}</Text> : null}
      {visible.length === 0 ? (
        <View style={styles.empty}>
          <Text style={styles.emptyIcon}>🔔</Text>
          <Text style={styles.emptyTitle}>Nothing to see here...</Text>
          <Text style={styles.mutedCenter}>All new notifications will appear in this tab. For now, you&apos;re all caught up!</Text>
        </View>
      ) : (
        visible.map((n) => (
          <Pressable key={n.id} style={styles.card} onPress={() => void openItem(n)}>
            <Text style={styles.cardIcon}>{ICONS[n.type] || '🔔'}</Text>
            <View style={{ flex: 1 }}>
              <Text style={[styles.title, !n.is_read && styles.titleUnread]}>{n.title}</Text>
              {n.body ? <Text style={styles.muted}>{n.body}</Text> : null}
              <Text style={styles.time}>{fmtDate(n.created_at)}</Text>
            </View>
            {!n.is_read ? <View style={styles.dot} /> : null}
          </Pressable>
        ))
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  center: { flex: 1, backgroundColor: C.bg, padding: 20, gap: 12, justifyContent: 'center' },
  content: { padding: 16, gap: 10, backgroundColor: C.bg, flexGrow: 1 },
  h: { color: C.text, fontSize: 22, fontWeight: '800' },
  muted: { color: C.muted, lineHeight: 20 },
  mutedCenter: { color: C.muted, lineHeight: 20, textAlign: 'center' },
  error: { color: '#b91c1c', backgroundColor: '#fef2f2', borderRadius: 10, padding: 9 },
  chips: { flexDirection: 'row', gap: 8, marginBottom: 6 },
  chip: { backgroundColor: C.input, borderRadius: 999, paddingHorizontal: 18, paddingVertical: 9 },
  chipActive: { backgroundColor: C.text },
  chipText: { color: '#333333', fontWeight: '700', fontSize: 14 },
  chipTextActive: { color: '#ffffff' },
  card: {
    flexDirection: 'row', alignItems: 'flex-start', gap: 12,
    backgroundColor: '#ffffff', borderColor: C.border, borderWidth: 1,
    borderRadius: 16, padding: 14,
  },
  cardIcon: { fontSize: 26 },
  title: { color: '#333333', fontWeight: '700', fontSize: 15 },
  titleUnread: { color: C.text, fontWeight: '900' },
  time: { color: C.muted, fontSize: 12, marginTop: 4 },
  dot: { width: 10, height: 10, borderRadius: 5, backgroundColor: C.pink, marginTop: 6 },
  empty: { alignItems: 'center', paddingTop: 90, gap: 10, paddingHorizontal: 24 },
  emptyIcon: { fontSize: 72, opacity: 0.35 },
  emptyTitle: { color: C.text, fontSize: 19, fontWeight: '800', textAlign: 'center' },
  primaryBtn: { backgroundColor: C.yellow, borderRadius: 999, paddingVertical: 13, alignItems: 'center' },
  primaryText: { color: C.onYellow, fontWeight: '800', fontSize: 16 },
});

import { useCallback, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useFocusEffect, useRouter, type Href } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { TAB_BAR_BASE_HEIGHT } from './_layout';

import PaymentMethods from '../../lib/PaymentMethods';
import { C, OrderRaw, User, apiJson, loadSession, money } from '../../lib/api';

const STATUS_LABEL: Record<string, string> = {
  pending_payment: 'Awaiting payment',
  paid: 'Paid',
  shipped: 'Shipped',
  delivered: 'Delivered',
  cancelled: 'Cancelled',
  refunded: 'Refunded',
};

export default function OrdersScreen() {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const [user, setUser] = useState<User | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [orders, setOrders] = useState<OrderRaw[]>([]);
  const [tab, setTab] = useState<'bought' | 'sold'>('bought');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const refresh = useCallback(async (tok: string | null) => {
    if (!tok) {
      setOrders([]);
      setLoading(false);
      return;
    }
    try {
      setOrders(await apiJson<OrderRaw[]>('/orders', { token: tok }));
      setError('');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load orders');
    } finally {
      setLoading(false);
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      loadSession().then(({ user: u, token: t }) => {
        setUser(u);
        setToken(t);
        if (u?.role === 'seller') setTab('sold');
        refresh(t);
      });
    }, [refresh]),
  );

  if (loading) {
    return (
      <View style={styles.center}>
        <ActivityIndicator color={C.pink} size="large" />
      </View>
    );
  }

  if (!user) {
    return (
      <View style={styles.center}>
        <Text style={styles.h}>My Orders</Text>
        <Text style={styles.muted}>Log in to see what you have bought or sold.</Text>
        <Pressable style={styles.primaryBtn} onPress={() => router.push('/account' as Href)}>
          <Text style={styles.primaryText}>Log in / Sign up</Text>
        </Pressable>
      </View>
    );
  }

  const purchases = orders.filter((o) => o.buyer_id === user.id);
  const sales = orders.filter((o) => o.seller_id === user.id);
  const visible = tab === 'bought' ? purchases : sales;

  const act = async (order: OrderRaw, status: string) => {
    if (!token) return;
    try {
      await apiJson(`/orders/${order.id}/status`, { method: 'PATCH', body: { status }, token });
      await refresh(token);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Action failed');
    }
  };

  return (
    <ScrollView contentContainerStyle={[styles.content, { paddingBottom: TAB_BAR_BASE_HEIGHT + insets.bottom + 40 }]}>
      <Text style={styles.h}>My Orders</Text>
      <Text style={styles.muted}>
        {user.role === 'seller'
          ? "What you've sold — buyers are charged automatically when they win."
          : 'Won orders are charged to your saved card automatically.'}
      </Text>
      <PaymentMethods token={token} />
      {error ? <Text style={styles.error}>{error}</Text> : null}
      <View style={styles.tabs}>
        <Pressable onPress={() => setTab('bought')} style={[styles.tab, tab === 'bought' && styles.tabActive]}>
          <Text style={[styles.tabText, tab === 'bought' && styles.tabTextActive]}>Bought ({purchases.length})</Text>
        </Pressable>
        <Pressable onPress={() => setTab('sold')} style={[styles.tab, tab === 'sold' && styles.tabActive]}>
          <Text style={[styles.tabText, tab === 'sold' && styles.tabTextActive]}>Sold ({sales.length})</Text>
        </Pressable>
      </View>
      {visible.length === 0 ? (
        <Text style={styles.muted}>
          {tab === 'sold'
            ? 'Nothing sold yet. Host a live show from the Sell tab and pin your lots to sell.'
            : 'Nothing bought yet. Win a lot in a live show and it will appear here.'}
        </Text>
      ) : (
        visible.map((o) => (
          <View key={o.id} style={styles.card}>
            <View style={{ flex: 1 }}>
              <Text style={styles.title}>
                {o.lot_number
                  ? `Lot ${o.lot_number}${o.product_title && !/^Lot \d+$/.test(o.product_title.trim()) ? ` — ${o.product_title}` : ''}`
                  : o.product_title || `Product #${o.product_id}`}
              </Text>
              <Text style={styles.muted}>
                {tab === 'bought' ? `from Seller #${o.seller_id}` : `to Buyer #${o.buyer_id}`} ·{' '}
                {STATUS_LABEL[o.status] ?? o.status}
              </Text>
              {o.shipping_address ? (
                <Text style={styles.muted}>
                  📦 {o.shipping_address.full_name ? `${o.shipping_address.full_name}, ` : ''}
                  {o.shipping_address.line}
                  {o.shipping_address.line2 ? `, ${o.shipping_address.line2}` : ''},{' '}
                  {o.shipping_address.city}, {o.shipping_address.state} — {o.shipping_address.postcode},{' '}
                  {o.shipping_address.country}
                  {o.shipping_address.phone ? ` · ${o.shipping_address.phone}` : ''}
                </Text>
              ) : null}
            </View>
            <Text style={styles.amount}>{money(o.amount)}</Text>
            {tab === 'bought' ? (
              o.status === 'pending_payment' ? (
                <Pressable style={styles.payBtn} onPress={() => act(o, 'paid')}>
                  <Text style={styles.payText}>Pay now</Text>
                </Pressable>
              ) : (
                <Text style={styles.paid}>✓ {STATUS_LABEL[o.status] ?? o.status}</Text>
              )
            ) : o.status === 'paid' ? (
              <Pressable style={styles.payBtn} onPress={() => act(o, 'shipped')}>
                <Text style={styles.payText}>Mark shipped</Text>
              </Pressable>
            ) : o.status === 'shipped' ? (
              <Pressable style={styles.shipBtn} onPress={() => act(o, 'delivered')}>
                <Text style={styles.shipText}>Mark delivered</Text>
              </Pressable>
            ) : (
              <Text style={styles.paid}>✓ {STATUS_LABEL[o.status] ?? o.status}</Text>
            )}
          </View>
        ))
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  center: { flex: 1, backgroundColor: C.bg, padding: 20, gap: 12, justifyContent: 'center' },
  content: { padding: 16, gap: 12, backgroundColor: C.bg, flexGrow: 1 },
  h: { color: C.text, fontSize: 22, fontWeight: '800' },
  muted: { color: C.muted, lineHeight: 20 },
  error: { color: '#b91c1c', backgroundColor: '#fef2f2', borderRadius: 10, padding: 9 },
  tabs: { flexDirection: 'row', borderBottomColor: C.border, borderBottomWidth: 1 },
  tab: { paddingVertical: 10, paddingHorizontal: 14, borderBottomWidth: 2.5, borderBottomColor: 'transparent' },
  tabActive: { borderBottomColor: C.pink },
  tabText: { color: C.muted, fontWeight: '700' },
  tabTextActive: { color: C.text },
  card: {
    flexDirection: 'row', alignItems: 'center', gap: 10,
    backgroundColor: '#ffffff', borderColor: C.border, borderWidth: 1,
    borderRadius: 16, padding: 14,
  },
  title: { color: C.text, fontWeight: '800' },
  amount: { color: C.text, fontWeight: '900', fontSize: 16 },
  paid: { color: C.green, fontWeight: '700' },
  payBtn: { backgroundColor: C.yellow, borderRadius: 999, paddingHorizontal: 14, paddingVertical: 9 },
  payText: { color: C.onYellow, fontWeight: '800', fontSize: 13 },
  shipBtn: { backgroundColor: C.yellow, borderRadius: 999, paddingHorizontal: 14, paddingVertical: 9 },
  shipText: { color: '#000', fontWeight: '800', fontSize: 13 },
  primaryBtn: { backgroundColor: C.yellow, borderRadius: 999, paddingVertical: 13, alignItems: 'center' },
  primaryText: { color: C.onYellow, fontWeight: '800', fontSize: 16 },
});

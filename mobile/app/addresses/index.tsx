import { useCallback, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useFocusEffect, useRouter, type Href } from 'expo-router';

import { AddressBookEntry, apiJson, loadSession } from '../../lib/api';

const D = {
  bg: '#121212',
  card: '#1c1c1c',
  border: '#2b2b2b',
  text: '#ffffff',
  muted: '#a3a3a3',
  greenBg: '#204d2e',
  greenText: '#5fd37a',
  chipBg: '#333333',
  chipText: '#e5e5e5',
};

function AddressCard({ item, onPress }: { item: AddressBookEntry; onPress: () => void }) {
  const cityPin = [item.city, item.postcode].filter(Boolean).join(' ');
  return (
    <Pressable style={({ pressed }) => [styles.card, pressed && { opacity: 0.75 }]} onPress={onPress}>
      <View style={styles.badges}>
        {item.is_default_shipping ? (
          <View style={[styles.badge, styles.badgeGreen]}>
            <Text style={styles.badgeGreenText}>Default Shipping</Text>
          </View>
        ) : null}
        {item.is_return_address ? (
          <View style={[styles.badge, styles.badgeGray]}>
            <Text style={styles.badgeGrayText}>Return Address</Text>
          </View>
        ) : null}
      </View>
      <Text style={styles.name}>{item.full_name || 'Address'}</Text>
      {item.line ? <Text style={styles.line}>{item.line}</Text> : null}
      {item.line2 ? <Text style={styles.line}>{item.line2}</Text> : null}
      {cityPin ? <Text style={styles.line}>{cityPin}</Text> : null}
      {item.state ? <Text style={styles.line}>{item.state}</Text> : null}
      {item.country ? <Text style={styles.country}>{item.country}</Text> : null}
      <View style={styles.hairline} />
    </Pressable>
  );
}

export default function AddressesScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const [items, setItems] = useState<AddressBookEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [loggedIn, setLoggedIn] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      const { token } = await loadSession();
      setLoggedIn(!!token);
      if (!token) {
        setItems([]);
        return;
      }
      const res = await apiJson<{ addresses: AddressBookEntry[] }>('/addresses', { token });
      setItems(Array.isArray(res?.addresses) ? res.addresses : []);
      setError('');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load addresses');
    } finally {
      setLoading(false);
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load]),
  );

  return (
    <View style={[styles.root, { paddingTop: insets.top }]}>
      <StatusBar style="light" />
      <View style={styles.header}>
        <Pressable style={styles.headerBtn} onPress={() => router.back()} hitSlop={12}>
          <Text style={styles.backGlyph}>‹</Text>
        </Pressable>
        <Text style={styles.title}>Addresses</Text>
        <Pressable
          style={styles.headerBtn}
          onPress={() => router.push('/addresses/edit' as Href)}
          hitSlop={12}
        >
          <Text style={styles.plusGlyph}>＋</Text>
        </Pressable>
      </View>

      {loading ? (
        <View style={styles.center}>
          <ActivityIndicator color="#ffffff" />
        </View>
      ) : !loggedIn ? (
        <View style={styles.center}>
          <Text style={styles.muted}>Log in to save and manage your addresses.</Text>
          <Pressable style={styles.primaryBtn} onPress={() => router.push('/account' as Href)}>
            <Text style={styles.primaryBtnText}>Log in / Sign up</Text>
          </Pressable>
        </View>
      ) : (
        <ScrollView
          contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + 30 }]}
          keyboardShouldPersistTaps="handled"
        >
          {error ? <Text style={styles.error}>{error}</Text> : null}
          {items.length === 0 ? (
            <View style={styles.empty}>
              <Text style={styles.emptyTitle}>No addresses yet</Text>
              <Text style={styles.muted}>Tap + to add a delivery or return address.</Text>
            </View>
          ) : (
            items.map((item) => (
              <AddressCard
                key={item.id}
                item={item}
                onPress={() =>
                  router.push({ pathname: '/addresses/edit', params: { id: String(item.id) } } as Href)
                }
              />
            ))
          )}
        </ScrollView>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: D.bg },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 10,
    height: 56,
  },
  headerBtn: { width: 48, height: 48, alignItems: 'center', justifyContent: 'center' },
  backGlyph: { color: D.text, fontSize: 38, lineHeight: 42, fontWeight: '300', marginTop: -4 },
  plusGlyph: { color: D.text, fontSize: 30, lineHeight: 34, fontWeight: '300' },
  title: { flex: 1, textAlign: 'center', color: D.text, fontSize: 20, fontWeight: '800' },
  content: { paddingHorizontal: 20, paddingTop: 4 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24, gap: 14 },
  card: { paddingTop: 10 },
  badges: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 8 },
  badge: { borderRadius: 5, paddingHorizontal: 8, paddingVertical: 4 },
  badgeGreen: { backgroundColor: D.greenBg },
  badgeGreenText: { color: D.greenText, fontWeight: '700', fontSize: 12.5 },
  badgeGray: { backgroundColor: D.chipBg },
  badgeGrayText: { color: D.chipText, fontWeight: '700', fontSize: 12.5 },
  name: { color: D.text, fontWeight: '800', fontSize: 15.5, lineHeight: 22 },
  line: { color: D.text, fontWeight: '800', fontSize: 15.5, lineHeight: 22 },
  country: { color: D.text, fontWeight: '600', fontSize: 15, lineHeight: 22, marginBottom: 14 },
  hairline: { height: 1, backgroundColor: D.border },
  empty: { alignItems: 'center', paddingTop: 90, gap: 8 },
  emptyTitle: { color: D.text, fontWeight: '800', fontSize: 17 },
  muted: { color: D.muted, fontSize: 14, textAlign: 'center', lineHeight: 20 },
  error: {
    color: '#fca5a5',
    backgroundColor: '#3b1717',
    borderRadius: 10,
    padding: 10,
    marginBottom: 12,
  },
  primaryBtn: {
    backgroundColor: '#d9c62f',
    borderRadius: 27,
    paddingVertical: 14,
    paddingHorizontal: 30,
  },
  primaryBtnText: { color: '#111111', fontWeight: '800', fontSize: 15 },
});

import { useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import { useRouter, type Href } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { C, loadSession } from '../lib/api';
import { ScheduledShow, loadStore, showBucket } from '../lib/store';

/**
 * Sell bottom sheet — the Expo mirror of the PWA's Sell menu: tapping
 * the Sell tab (seller accounts only) opens this sheet with Go Live
 * (next upcoming show), List an Item, Schedule a Show, and
 * Seller Hub / My Inventory.
 */
export default function SellMenuScreen() {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const [ready, setReady] = useState(false);
  const [isSeller, setIsSeller] = useState(false);
  const [loggedIn, setLoggedIn] = useState(false);
  const [nextShow, setNextShow] = useState<ScheduledShow | null>(null);

  useEffect(() => {
    (async () => {
      const { user } = await loadSession();
      setLoggedIn(!!user);
      setIsSeller(user?.role === 'seller');
      if (user?.role === 'seller') {
        const s = await loadStore();
        const upcoming = s.shows
          .filter((x) => showBucket(x) === 'upcoming')
          .sort((a, b) => a.dateTime.localeCompare(b.dateTime));
        setNextShow(upcoming[0] ?? null);
      }
      setReady(true);
    })();
  }, []);

  const close = () => router.back();
  const go = (href: Href) => {
    // Replace the modal with the target so back-navigation stays clean.
    router.replace(href);
  };

  return (
    <View style={styles.root}>
      <Pressable style={styles.overlay} onPress={close} accessibilityLabel="Close sell menu" />
      <View style={[styles.sheet, { paddingBottom: Math.max(22, insets.bottom + 16) }]}>
        <View style={styles.head}>
          <Text style={styles.title}>Sell</Text>
          <Pressable onPress={close} hitSlop={10} accessibilityLabel="Close sell menu">
            <Text style={styles.close}>✕</Text>
          </Pressable>
        </View>

        {!ready ? (
          <View style={styles.loading}>
            <ActivityIndicator color={C.pink} />
          </View>
        ) : !loggedIn || !isSeller ? (
          <View style={styles.gate}>
            <Text style={styles.gateText}>
              {!loggedIn
                ? 'Log in or sign up to start selling.'
                : 'Only seller accounts can create listings — log out and sign up as a seller to sell.'}
            </Text>
            <Pressable
              style={styles.gateBtn}
              onPress={() => {
                close();
                router.push('/(tabs)/account' as Href);
              }}
            >
              <Text style={styles.gateBtnText}>{loggedIn ? 'Go to Account' : 'Log in / Sign up'}</Text>
            </Pressable>
          </View>
        ) : (
          <>
            {nextShow ? (
              <Pressable
                style={styles.row}
                onPress={() => go({ pathname: '/seller/prelive', params: { showId: nextShow.id } } as Href)}
              >
                <Text style={styles.rowIcon}>🔴</Text>
                <View style={styles.rowText}>
                  <Text style={styles.rowTitle}>Go Live — {nextShow.title}</Text>
                  <Text style={styles.rowSub}>
                    {new Date(nextShow.dateTime).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}
                  </Text>
                </View>
                <Text style={styles.rowArrow}>›</Text>
              </Pressable>
            ) : null}
            <Pressable style={styles.row} onPress={() => go('/seller/create' as Href)}>
              <Text style={styles.rowIcon}>＋</Text>
              <View style={styles.rowText}>
                <Text style={styles.rowTitle}>List an Item</Text>
                <Text style={styles.rowSub}>Auction, Buy It Now, or Giveaway</Text>
              </View>
              <Text style={styles.rowArrow}>›</Text>
            </Pressable>
            <Pressable style={styles.row} onPress={() => go('/seller/schedule' as Href)}>
              <Text style={styles.rowIcon}>📅</Text>
              <View style={styles.rowText}>
                <Text style={styles.rowTitle}>Schedule a Show</Text>
                <Text style={styles.rowSub}>Plan your next live show</Text>
              </View>
              <Text style={styles.rowArrow}>›</Text>
            </Pressable>
            <Pressable style={styles.row} onPress={() => go('/sell' as Href)}>
              <Text style={styles.rowIcon}>🏪</Text>
              <View style={styles.rowText}>
                <Text style={styles.rowTitle}>Seller Hub / My Inventory</Text>
                <Text style={styles.rowSub}>Listings, orders, finances, analytics</Text>
              </View>
              <Text style={styles.rowArrow}>›</Text>
            </Pressable>
          </>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, justifyContent: 'flex-end' },
  overlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.45)' },
  sheet: {
    backgroundColor: '#ffffff', borderTopLeftRadius: 24, borderTopRightRadius: 24,
    paddingHorizontal: 18, paddingTop: 18, paddingBottom: 22,
  },
  head: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 },
  title: { color: C.text, fontSize: 19, fontWeight: '800' },
  close: { color: C.text, fontSize: 18, fontWeight: '800', padding: 6 },
  loading: { paddingVertical: 24, alignItems: 'center' },
  gate: { gap: 12, paddingVertical: 8 },
  gateText: { color: C.text, fontSize: 15, lineHeight: 21 },
  gateBtn: { backgroundColor: C.yellow, borderRadius: 999, paddingVertical: 12, alignItems: 'center' },
  gateBtnText: { color: C.text, fontWeight: '800' },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 15, borderBottomWidth: 1, borderBottomColor: C.border },
  rowIcon: { fontSize: 20, width: 30, textAlign: 'center' },
  rowText: { flex: 1, minWidth: 0 },
  rowTitle: { color: C.text, fontSize: 16, fontWeight: '800' },
  rowSub: { color: C.muted, fontSize: 13, marginTop: 1 },
  rowArrow: { color: C.muted, fontSize: 20, fontWeight: '800' },
});

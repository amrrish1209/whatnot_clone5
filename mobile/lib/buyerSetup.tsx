import { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Modal, Pressable, StyleSheet, Text, View } from 'react-native';
import { useRouter, type Href } from 'expo-router';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Check, CreditCard, MapPin, X } from 'lucide-react-native';

import { C, PaymentMethodRaw, apiJson, loadSession } from './api';

export type BuyerReadiness = {
  // null = not checked yet (or logged out); true/false once known.
  hasAddress: boolean | null;
  hasPayment: boolean | null;
};

export const READY_KEY = 'expo-buyer-ready-celebrated';

// Exact ready text shown once both items are done (also saved for tests).
export const READY_TEXT = "You're ready to bid";

function addressLooksValid(a: any): boolean {
  if (!a) return false;
  const line = String(a.line || '').trim();
  const city = String(a.city || '').trim();
  const state = String(a.state || '').trim();
  const pin = String(a.postcode || '').trim();
  if (!line || !city || !state || !pin) return false;
  const country = String(a.country || '').trim();
  return /india/i.test(country) || !country ? /^\d{6}$/.test(pin) : pin.length >= 3;
}

async function loadAddressOk(token: string | null): Promise<boolean> {
  if (token) {
    const saved = await apiJson<{ address: any }>('/auth/shipping-address', { token }).catch(() => null);
    if (saved?.address && addressLooksValid(saved.address)) return true;
  }
  try {
    const raw = await AsyncStorage.getItem('expo-shipping-address');
    if (raw) return addressLooksValid(JSON.parse(raw));
  } catch {
    // local fallback unavailable
  }
  return false;
}

/** One shared readiness check for Home + the live room (address + demo payment). */
export async function fetchBuyerReadiness(
  tokenOverride?: string | null,
): Promise<BuyerReadiness> {
  const { user, token } = await loadSession();
  const tok = tokenOverride !== undefined ? tokenOverride : token;
  if (!user || !tok) return { hasAddress: null, hasPayment: null };
  const [addr, methods] = await Promise.all([
    loadAddressOk(tok).catch(() => false),
    apiJson<PaymentMethodRaw[]>('/payments/methods', { token: tok })
      .then((m) => Array.isArray(m) && m.length > 0)
      .catch(() => false),
  ]);
  return { hasAddress: addr, hasPayment: methods };
}

export function useBuyerReadiness() {
  const [readiness, setReadiness] = useState<BuyerReadiness>({ hasAddress: null, hasPayment: null });
  const refresh = useCallback(async () => {
    setReadiness(await fetchBuyerReadiness());
  }, []);
  return { readiness, refresh };
}

/**
 * "Get ready to bid" checklist sheet. Watching is never blocked —
 * "Watch only for now" just dismisses it.
 */
export function BuyerSetupSheet({
  visible,
  readiness,
  highlight,
  onClose,
  onReady,
}: {
  visible: boolean;
  readiness: BuyerReadiness;
  /** Which missing item the backend complained about (surprise-block path). */
  highlight?: 'address' | 'payment' | null;
  onClose: () => void;
  onReady?: () => void;
}) {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const [celebrated, setCelebrated] = useState(false);

  useEffect(() => {
    if (!visible) return;
    let live = true;
    AsyncStorage.getItem(READY_KEY)
      .then((v) => {
        if (live) setCelebrated(v === '1');
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [visible]);

  const addrDone = readiness.hasAddress === true;
  const payDone = readiness.hasPayment === true;
  const bothDone = addrDone && payDone;

  useEffect(() => {
    if (!visible || !bothDone || celebrated) return;
    setCelebrated(true);
    AsyncStorage.setItem(READY_KEY, '1').catch(() => {});
    onReady?.();
  }, [visible, bothDone, celebrated, onReady]);

  const goAddress = () => {
    onClose();
    router.push('/addresses' as Href);
  };
  const goPayment = () => {
    onClose();
    router.push('/(tabs)/account' as Href);
  };

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <Pressable style={styles.overlay} onPress={onClose}>
        <View />
      </Pressable>
      <View style={styles.sheetWrap} pointerEvents="box-none">
        <View style={[styles.sheet, { paddingBottom: Math.max(22, insets.bottom + 16) }]}>
          <View style={styles.grabber} />
          <View style={styles.head}>
            <Text style={styles.title}>Get ready to bid</Text>
            <Pressable onPress={onClose} hitSlop={10} accessibilityLabel="Close">
              <X color={C.text} size={20} strokeWidth={2.4} />
            </Pressable>
          </View>
          <Text style={styles.sub}>
            Add a delivery address and a demo payment method so you can bid and buy without
            being blocked mid-auction.
          </Text>

          <View style={styles.rows}>
            <View style={[styles.row, highlight === 'address' && styles.rowHighlight]}>
              <View style={[styles.rowIcon, addrDone && styles.rowIconDone]}>
                {addrDone ? (
                  <Check color={C.green} size={18} strokeWidth={3} />
                ) : (
                  <MapPin color={C.text} size={18} strokeWidth={2.2} />
                )}
              </View>
              <View style={{ flex: 1 }}>
                <Text style={styles.rowTitle}>Delivery address</Text>
                <Text style={styles.rowSub}>{addrDone ? 'Saved' : 'Needed so won items can be shipped to you'}</Text>
              </View>
              {addrDone ? (
                <Text style={styles.done}>Done</Text>
              ) : (
                <Pressable style={styles.addBtn} onPress={goAddress}>
                  <Text style={styles.addBtnText}>Add</Text>
                </Pressable>
              )}
            </View>

            <View style={[styles.row, highlight === 'payment' && styles.rowHighlight]}>
              <View style={[styles.rowIcon, payDone && styles.rowIconDone]}>
                {payDone ? (
                  <Check color={C.green} size={18} strokeWidth={3} />
                ) : (
                  <CreditCard color={C.text} size={18} strokeWidth={2.2} />
                )}
              </View>
              <View style={{ flex: 1 }}>
                <Text style={styles.rowTitle}>Payment method</Text>
                <Text style={styles.rowSub}>{payDone ? 'Saved (demo)' : 'Demo/test card — no real charge yet'}</Text>
              </View>
              {payDone ? (
                <Text style={styles.done}>Done</Text>
              ) : (
                <Pressable style={styles.addBtn} onPress={goPayment}>
                  <Text style={styles.addBtnText}>Add</Text>
                </Pressable>
              )}
            </View>
          </View>

          {bothDone ? (
            <>
              <Text style={styles.readyText}>🎉 {READY_TEXT}</Text>
              <Pressable style={styles.primaryBtn} onPress={onClose}>
                <Text style={styles.primaryBtnText}>Start bidding</Text>
              </Pressable>
            </>
          ) : (
            <>
              <Pressable
                style={styles.primaryBtn}
                onPress={() => (addrDone ? goPayment() : goAddress())}
              >
                <Text style={styles.primaryBtnText}>Complete setup</Text>
              </Pressable>
              <Pressable style={styles.secondaryBtn} onPress={onClose}>
                <Text style={styles.secondaryBtnText}>Watch only for now</Text>
              </Pressable>
            </>
          )}
        </View>
      </View>
    </Modal>
  );
}

/** Small Home/Account banner for logged-in buyers who are not ready yet. */
export function BuyerSetupBanner({
  readiness,
  onPress,
}: {
  readiness: BuyerReadiness;
  onPress: () => void;
}) {
  const { hasAddress, hasPayment } = readiness;
  if (hasAddress === null || hasPayment === null) return null;
  if (hasAddress && hasPayment) return null;
  const missing: string[] = [];
  if (!hasAddress) missing.push('delivery address');
  if (!hasPayment) missing.push('demo payment method');
  return (
    <Pressable style={styles.banner} onPress={onPress}>
      <View style={{ flex: 1 }}>
        <Text style={styles.bannerTitle}>Get ready to bid</Text>
        <Text style={styles.bannerSub}>Add your {missing.join(' and ')} to bid without being blocked.</Text>
      </View>
      <Text style={styles.bannerCta}>Set up</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  overlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.45)' },
  sheetWrap: { position: 'absolute', left: 0, right: 0, bottom: 0 },
  sheet: {
    backgroundColor: C.card,
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    paddingHorizontal: 18,
    paddingTop: 10,
    paddingBottom: 22,
    shadowColor: '#282527',
    shadowOpacity: 0.14,
    shadowRadius: 24,
    shadowOffset: { width: 0, height: -8 },
    elevation: 14,
  },
  grabber: { alignSelf: 'center', width: 40, height: 4, borderRadius: 2, backgroundColor: C.border, marginBottom: 12 },
  head: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  title: { color: C.heading, fontSize: 20, fontWeight: '800' },
  sub: { color: C.muted, fontSize: 13, lineHeight: 19, marginTop: 6 },
  rows: { gap: 8, marginTop: 16 },
  row: {
    flexDirection: 'row', alignItems: 'center', gap: 12,
    borderWidth: 1, borderColor: C.border, borderRadius: 16, padding: 12,
  },
  rowHighlight: { borderColor: C.error, backgroundColor: '#FEF3F2' },
  rowIcon: { width: 40, height: 40, borderRadius: 20, backgroundColor: C.input, alignItems: 'center', justifyContent: 'center' },
  rowIconDone: { backgroundColor: '#E7F4EE' },
  rowTitle: { color: C.text, fontSize: 15, fontWeight: '800' },
  rowSub: { color: C.muted, fontSize: 12, marginTop: 2 },
  addBtn: { backgroundColor: C.yellow, borderRadius: 999, paddingHorizontal: 16, paddingVertical: 9 },
  addBtnText: { color: C.onYellow, fontWeight: '800', fontSize: 13 },
  done: { color: C.green, fontWeight: '800', fontSize: 13 },
  readyText: { color: C.green, fontWeight: '800', fontSize: 15, textAlign: 'center', marginTop: 14 },
  primaryBtn: {
    height: 52, borderRadius: 999, backgroundColor: C.yellow,
    alignItems: 'center', justifyContent: 'center', marginTop: 16,
  },
  primaryBtnText: { color: C.onYellow, fontWeight: '800', fontSize: 16 },
  secondaryBtn: {
    height: 48, borderRadius: 999, backgroundColor: C.input,
    alignItems: 'center', justifyContent: 'center', marginTop: 8,
  },
  secondaryBtnText: { color: C.text, fontWeight: '800', fontSize: 15 },
  banner: {
    flexDirection: 'row', alignItems: 'center', gap: 10,
    backgroundColor: C.card, borderWidth: 1, borderColor: C.border, borderRadius: 16,
    padding: 12, marginBottom: 10,
  },
  bannerTitle: { color: C.text, fontSize: 14, fontWeight: '800' },
  bannerSub: { color: C.muted, fontSize: 12, marginTop: 2 },
  bannerCta: { color: C.text, fontWeight: '800', backgroundColor: C.yellow, borderRadius: 999, paddingHorizontal: 14, paddingVertical: 8, overflow: 'hidden' },
});

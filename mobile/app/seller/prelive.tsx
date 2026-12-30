import { useCallback, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useFocusEffect, useLocalSearchParams, useRouter, type Href } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { C, loadSession } from '../../lib/api';
import { goLiveShow } from '../../lib/golive';
import { Listing, ScheduledShow, listingPrice, loadStore } from '../../lib/store';

export default function PreLiveScreen() {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const params = useLocalSearchParams<{ showId: string }>();
  const [show, setShow] = useState<ScheduledShow | null>(null);
  const [listings, setListings] = useState<Listing[]>([]);
  const [confirm, setConfirm] = useState(false);
  const [starting, setStarting] = useState(false);
  const [err, setErr] = useState('');

  const refresh = useCallback(async () => {
    const s = await loadStore();
    const found = s.shows.find((x) => x.id === params.showId) ?? null;
    setShow(found);
    setListings(found ? found.listingIds.map((id) => s.listings.find((l) => l.id === id)).filter((l): l is Listing => !!l) : []);
  }, [params.showId]);

  useFocusEffect(
    useCallback(() => {
      void refresh();
    }, [refresh]),
  );

  if (!show) {
    return (
      <View style={styles.center}>
        <Text style={styles.h}>Show not found</Text>
        <Text style={styles.muted}>It may have been deleted. Schedule it again from the Sell tab.</Text>
      </View>
    );
  }

  const plannedLots = show?.lotCount || show?.plannedLotCount || listings.length;
  const filledLots = listings.length;
  const isSequential = show?.sequential === true;
  const isGeneric = isSequential && listings.length === 0;

  const proceed = async (planned: number) => {
    if (starting) return;
    setStarting(true);
    setErr('');
    try {
      const { token } = await loadSession();
      if (!token) {
        router.push('/account' as Href);
        return;
      }
      const streamId = await goLiveShow(token, { ...show!, plannedLotCount: planned });
      router.replace(`/room/${streamId}` as Href);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not go live — backend unreachable.');
      setStarting(false);
    }
  };

  const start = () => {
    if (!confirm) {
      setConfirm(true);
      return;
    }
    if (starting) return;
    if (!isSequential && filledLots === 0) {
      setErr('Add at least one lot before going live.');
      return;
    }
    // Sequential (generic or listing lots): the count alone is enough —
    // no per-lot entry or empty-slot warning. Manual needs filled lots.
    void proceed(plannedLots);
  };

  return (
    <ScrollView contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + 40 }]}>
      <Text style={styles.h}>Pre-live check</Text>
      <Text style={styles.muted}>
        {show.title} Â· {show.category} Â· {show.visibility === 'public' ? 'Public' : 'Followers only'}
        {show.combinedShipping ? ' Â· Combined shipping' : ''}
      </Text>

      <View style={styles.card}>
        <Text style={styles.cardH}>ðŸ”´ LIVE when you start</Text>
        <Text style={styles.muted}>
          Your room opens as soon as the stream is live â€” listings are uploaded in the background and appear in the
          queue as they land. Camera publishing from the Expo app arrives with the LiveKit stage (next stage); product
          photos/videos already play for viewers.
        </Text>
        <Text style={styles.muted}>
          {show.sequential !== true
            ? 'Manual mode — you start each lot yourself.'
            : `Sequential ON — Lot 1${plannedLots > 1 ? ` to Lot ${plannedLots}` : ''} auto-start when the previous lot ends.`}
        </Text>
        {isGeneric ? (
          <Text style={styles.muted}>
            Lot 1 to Lot {plannedLots} — generic lots{show.commonTitle ? ` (“${show.commonTitle}”)` : ''}. You’ll explain each item live; no product entry needed.
          </Text>
        ) : (
          <Text style={styles.muted}>Products: {show.listingIds.length} in running order</Text>
        )}
        {listings.map((l, i) => (
          <Text key={l.id} style={styles.muted}>
            Lot {i + 1}. {l.format === 'auction' ? '🔨' : l.format === 'buy_now' ? '🛍️' : '🎁'} {l.title} — £{listingPrice(l) || 0}
            {l.format === 'auction' ? ` · ${l.auctionDuration || 10}s` : ''}
            {l.quantity > 1 ? ` · qty ${l.quantity}` : ''}
          </Text>
        ))}
        {show.listingIds.length === 0 ? (
          <Text style={styles.warn}>âš ï¸ This show has no products yet â€” you can go live and add lots from the room.</Text>
        ) : null}
      </View>

      {err ? <Text style={styles.error}>{err}</Text> : null}
      <Pressable style={styles.btn} onPress={start} disabled={starting}>
        {starting ? (
          <ActivityIndicator color={C.text} />
        ) : (
          <Text style={styles.btnText}>{confirm ? 'Confirm â€” Start Show ðŸ”´' : 'Start Show / Go Live'}</Text>
        )}
      </Pressable>
      <Pressable style={styles.ghostBtn} onPress={() => router.back()} disabled={starting}>
        <Text style={styles.ghostBtnText}>Back</Text>
      </Pressable>
      <Text style={styles.muted}>Tip: followers who turned on notifications get a â€œSeller is LIVEâ€ push when you start.</Text>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  center: { flex: 1, backgroundColor: C.bg, alignItems: 'center', justifyContent: 'center', padding: 20, gap: 8 },
  content: { padding: 16, backgroundColor: C.bg, flexGrow: 1 },
  h: { color: C.text, fontSize: 22, fontWeight: '800', marginBottom: 6 },
  muted: { color: C.muted, lineHeight: 20 },
  card: { backgroundColor: '#fffbe6', borderColor: C.border, borderWidth: 1.5, borderRadius: 18, padding: 16, marginTop: 16, gap: 8 },
  cardH: { color: C.text, fontWeight: '800', fontSize: 16 },
  warn: { color: '#b45309', fontWeight: '600' },
  error: { color: '#b91c1c', backgroundColor: '#fef2f2', borderRadius: 10, padding: 9, marginTop: 12 },
  btn: { backgroundColor: C.yellow, borderWidth: 1.5, borderColor: C.text, borderRadius: 999, paddingVertical: 15, alignItems: 'center', marginTop: 18 },
  btnText: { color: C.text, fontWeight: '900', fontSize: 16 },
  ghostBtn: { borderRadius: 999, paddingVertical: 13, alignItems: 'center', marginTop: 8 },
  ghostBtnText: { color: C.text, fontWeight: '700' },
});


import { useCallback, useState } from 'react';
import { Alert, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useFocusEffect, useLocalSearchParams, useRouter, type Href } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { C } from '../../lib/api';
import { Listing, ScheduledShow, listingPrice, loadStore, saveStore, uid } from '../../lib/store';

export default function ListingSuccessScreen() {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const params = useLocalSearchParams<{ listingId: string }>();
  const listingId = params.listingId as string;
  const [listing, setListing] = useState<Listing | null>(null);

  const refresh = useCallback(async () => {
    const s = await loadStore();
    setListing(s.listings.find((l) => l.id === listingId) ?? null);
  }, [listingId]);

  useFocusEffect(
    useCallback(() => {
      void refresh();
    }, [refresh]),
  );

  // Add to Show offers the two paths, both landing on Pre-live check:
  // Go live now (no date/time asked) or Schedule a show (date/time in
  // the Schedule form first). The listing's Sequential setting carries
  // into the show: ON shows the count field in Schedule / Pre-live.
  const onAddToShow = () => {
    Alert.alert('Add to show', 'Go live now, or schedule this show for a date and time?', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Schedule a show',
        onPress: () =>
          router.replace({
            pathname: '/seller/schedule',
            params: { preselectListingId: listingId, fromAddToShow: '1' },
          } as Href),
      },
      { text: 'Go live now', onPress: () => void goLiveNow() },
    ]);
  };

  const goLiveNow = async () => {
    const s = await loadStore();
    const l = s.listings.find((x) => x.id === listingId);
    if (!l) {
      Alert.alert('Listing not found', 'This listing may have been deleted. Create it again from List an item.');
      return;
    }
    const nowDate = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const sequential = l.sequentialLots === true;
    const show: ScheduledShow = {
      id: uid('show'),
      title: l.title || 'My live show',
      description: '',
      category: l.category || 'Collectibles',
      dateTime: `${nowDate.getFullYear()}-${pad(nowDate.getMonth() + 1)}-${pad(nowDate.getDate())}T${pad(nowDate.getHours())}:${pad(nowDate.getMinutes())}`,
      scheduledAt: nowDate.toISOString(),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Kolkata',
      visibility: 'public',
      combinedShipping: true,
      sequential,
      genericLots: sequential || undefined,
      commonTitle: sequential ? l.title || undefined : undefined,
      commonStartBid: sequential && l.format === 'auction' ? l.startingBid || undefined : undefined,
      commonDuration: sequential && l.format === 'auction' ? l.auctionDuration || 10 : undefined,
      listingIds: [l.id],
      status: 'scheduled',
      createdAt: nowDate.toISOString(),
      updatedAt: nowDate.toISOString(),
    };
    s.shows = [show, ...s.shows];
    for (const item of s.listings) {
      if (item.id === l.id && !item.showIds.includes(show.id)) item.showIds = [...item.showIds, show.id];
    }
    await saveStore(s);
    router.replace({ pathname: '/seller/prelive', params: { showId: show.id } } as Href);
  };

  const formatLabel = listing?.format === 'buy_now' ? 'Buy It Now' : listing?.format === 'giveaway' ? 'Giveaway' : 'Auction';
  const priceLabel = listing?.format === 'giveaway' ? 'Free entry' : `£${listingPrice(listing ?? ({} as Listing)) || 0}`;

  return (
    <ScrollView contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + 40 }]}>
      <View style={styles.checkCircle}>
        <Text style={styles.checkText}>✓</Text>
      </View>
      <Text style={styles.h}>Your item is now listed for sale</Text>
      <Text style={styles.sub}>
        {listing ? `${listing.category} · ${formatLabel} · ${priceLabel}` : 'Listing saved'}
      </Text>

      <Pressable
        style={styles.btnDark}
        onPress={() =>
          router.replace({ pathname: '/seller/create', params: { editId: listingId } } as Href)
        }
      >
        <Text style={styles.btnDarkText}>View Listing</Text>
      </Pressable>
      <Pressable style={styles.btnYellow} onPress={() => router.replace('/seller/create' as Href)}>
        <Text style={styles.btnYellowText}>Add Another Item</Text>
      </Pressable>
      <Pressable style={styles.btnOutline} onPress={() => router.replace('/sell' as Href)}>
        <Text style={styles.btnOutlineText}>Go to Inventory</Text>
      </Pressable>
      <Pressable style={styles.btnOutline} onPress={onAddToShow}>
        <Text style={styles.btnOutlineText}>Add to Show</Text>
      </Pressable>

    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: { padding: 20, backgroundColor: C.bg, flexGrow: 1, alignItems: 'stretch' },
  checkCircle: {
    width: 104, height: 104, borderRadius: 52, backgroundColor: C.yellow, borderWidth: 3, borderColor: C.text,
    alignSelf: 'center', alignItems: 'center', justifyContent: 'center', marginTop: 36, marginBottom: 22,
  },
  checkText: { color: C.text, fontSize: 56, fontWeight: '900', lineHeight: 60 },
  h: { color: C.text, fontSize: 21, fontWeight: '800', textAlign: 'center' },
  sub: { color: C.muted, fontSize: 15, textAlign: 'center', marginTop: 8, marginBottom: 34 },
  btnDark: { backgroundColor: C.yellow, borderRadius: 999, paddingVertical: 16, alignItems: 'center', marginBottom: 12 },
  btnDarkText: { color: C.onYellow, fontWeight: '800', fontSize: 16 },
  btnYellow: { backgroundColor: C.yellow, borderRadius: 999, paddingVertical: 16, alignItems: 'center', marginBottom: 12 },
  btnYellowText: { color: C.text, fontWeight: '800', fontSize: 16 },
  btnOutline: { borderWidth: 1.5, borderColor: '#d9d9d9', borderRadius: 999, paddingVertical: 15, alignItems: 'center', marginBottom: 12 },
  btnOutlineText: { color: C.text, fontWeight: '700', fontSize: 16 },
  picker: { marginTop: 10, borderWidth: 1.5, borderColor: C.border, borderRadius: 16, padding: 14, gap: 4 },
  pickerH: { color: C.text, fontWeight: '800', fontSize: 15, marginBottom: 8 },
  showRow: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 10, borderTopWidth: 1, borderTopColor: C.border },
  showTitle: { color: C.text, fontWeight: '700', fontSize: 14 },
  muted: { color: C.muted, fontSize: 13 },
  addBtn: { backgroundColor: C.yellow, borderRadius: 999, paddingHorizontal: 16, paddingVertical: 8 },
  addBtnDone: { backgroundColor: C.border },
  addBtnText: { color: C.text, fontWeight: '800', fontSize: 13 },
});

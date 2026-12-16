import { useCallback, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useFocusEffect, useLocalSearchParams, useRouter, type Href } from 'expo-router';

import { C } from '../../lib/api';
import { Listing, ScheduledShow, listingPrice, loadStore, saveStore } from '../../lib/store';

export default function ListingSuccessScreen() {
  const router = useRouter();
  const params = useLocalSearchParams<{ listingId: string }>();
  const listingId = params.listingId as string;
  const [listing, setListing] = useState<Listing | null>(null);
  const [shows, setShows] = useState<ScheduledShow[]>([]);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [addedTo, setAddedTo] = useState<string[]>([]);

  const refresh = useCallback(async () => {
    const s = await loadStore();
    setListing(s.listings.find((l) => l.id === listingId) ?? null);
    setShows(s.shows);
  }, [listingId]);

  useFocusEffect(
    useCallback(() => {
      void refresh();
    }, [refresh]),
  );

  const addToShow = async (show: ScheduledShow) => {
    const s = await loadStore();
    const target = s.shows.find((x) => x.id === show.id);
    const item = s.listings.find((l) => l.id === listingId);
    if (!target || !item) return;
    if (!target.listingIds.includes(listingId)) target.listingIds = [...target.listingIds, listingId];
    if (!item.showIds.includes(show.id)) item.showIds = [...item.showIds, show.id];
    target.updatedAt = new Date().toISOString();
    item.updatedAt = new Date().toISOString();
    await saveStore(s);
    setShows(s.shows);
    setAddedTo((prev) => [...prev, show.id]);
  };

  const formatLabel = listing?.format === 'buy_now' ? 'Buy It Now' : listing?.format === 'giveaway' ? 'Giveaway' : 'Auction';
  const priceLabel = listing?.format === 'giveaway' ? 'Free entry' : `£${listingPrice(listing ?? ({} as Listing)) || 0}`;

  return (
    <ScrollView contentContainerStyle={styles.content}>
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
      <Pressable
        style={styles.btnOutline}
        onPress={() => {
          if (shows.length === 0) {
            router.push('/seller/schedule' as Href);
          } else {
            setPickerOpen((v) => !v);
          }
        }}
      >
        <Text style={styles.btnOutlineText}>Add to Show</Text>
      </Pressable>

      {pickerOpen ? (
        <View style={styles.picker}>
          <Text style={styles.pickerH}>Add “{listing?.title}” to a show</Text>
          {shows.length === 0 ? (
            <Text style={styles.muted}>No shows yet — schedule one first.</Text>
          ) : (
            shows.map((s) => {
              const added = addedTo.includes(s.id) || s.listingIds.includes(listingId);
              return (
                <View key={s.id} style={styles.showRow}>
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text style={styles.showTitle} numberOfLines={1}>{s.title}</Text>
                    <Text style={styles.muted}>
                      {new Date(s.dateTime).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })} · {s.listingIds.length} listing{s.listingIds.length === 1 ? '' : 's'}
                    </Text>
                  </View>
                  <Pressable
                    style={[styles.addBtn, added && styles.addBtnDone]}
                    onPress={() => void addToShow(s)}
                    disabled={added}
                  >
                    <Text style={styles.addBtnText}>{added ? 'Added ✓' : '＋ Add'}</Text>
                  </Pressable>
                </View>
              );
            })
          )}
        </View>
      ) : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: { padding: 20, backgroundColor: C.bg, flexGrow: 1, alignItems: 'stretch' },
  checkCircle: {
    width: 104, height: 104, borderRadius: 52, backgroundColor: C.yellow, borderWidth: 3, borderColor: '#111111',
    alignSelf: 'center', alignItems: 'center', justifyContent: 'center', marginTop: 36, marginBottom: 22,
  },
  checkText: { color: '#111111', fontSize: 56, fontWeight: '900', lineHeight: 60 },
  h: { color: C.text, fontSize: 21, fontWeight: '800', textAlign: 'center' },
  sub: { color: C.muted, fontSize: 15, textAlign: 'center', marginTop: 8, marginBottom: 34 },
  btnDark: { backgroundColor: '#111111', borderRadius: 999, paddingVertical: 16, alignItems: 'center', marginBottom: 12 },
  btnDarkText: { color: '#ffffff', fontWeight: '800', fontSize: 16 },
  btnYellow: { backgroundColor: C.yellow, borderRadius: 999, paddingVertical: 16, alignItems: 'center', marginBottom: 12 },
  btnYellowText: { color: '#111111', fontWeight: '800', fontSize: 16 },
  btnOutline: { borderWidth: 1.5, borderColor: '#d9d9d9', borderRadius: 999, paddingVertical: 15, alignItems: 'center', marginBottom: 12 },
  btnOutlineText: { color: C.text, fontWeight: '700', fontSize: 16 },
  picker: { marginTop: 10, borderWidth: 1.5, borderColor: C.border, borderRadius: 16, padding: 14, gap: 4 },
  pickerH: { color: C.text, fontWeight: '800', fontSize: 15, marginBottom: 8 },
  showRow: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 10, borderTopWidth: 1, borderTopColor: C.border },
  showTitle: { color: C.text, fontWeight: '700', fontSize: 14 },
  muted: { color: C.muted, fontSize: 13 },
  addBtn: { backgroundColor: C.yellow, borderRadius: 999, paddingHorizontal: 16, paddingVertical: 8 },
  addBtnDone: { backgroundColor: '#e8e8e8' },
  addBtnText: { color: '#111111', fontWeight: '800', fontSize: 13 },
});

import { useCallback, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useFocusEffect, useLocalSearchParams, useRouter, type Href } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { C, money } from '../../lib/api';
import { Listing, ScheduledShow, listingPrice, loadStore, saveStore } from '../../lib/store';

export default function ShowSuccessScreen() {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const params = useLocalSearchParams<{ showId: string }>();
  const showId = params.showId as string;
  const [show, setShow] = useState<ScheduledShow | null>(null);
  const [candidates, setCandidates] = useState<Listing[]>([]);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [notice, setNotice] = useState('');

  const refresh = useCallback(async () => {
    const s = await loadStore();
    const found = s.shows.find((x) => x.id === showId) ?? null;
    setShow(found);
    setCandidates(found ? s.listings.filter((l) => !found.listingIds.includes(l.id)) : []);
  }, [showId]);

  useFocusEffect(
    useCallback(() => {
      void refresh();
    }, [refresh]),
  );

  const addProduct = async (listing: Listing) => {
    const s = await loadStore();
    const target = s.shows.find((x) => x.id === showId);
    const item = s.listings.find((l) => l.id === listing.id);
    if (!target || !item) return;
    if (!target.listingIds.includes(item.id)) target.listingIds = [...target.listingIds, item.id];
    if (!item.showIds.includes(target.id)) item.showIds = [...item.showIds, target.id];
    target.updatedAt = new Date().toISOString();
    item.updatedAt = new Date().toISOString();
    await saveStore(s);
    setNotice(`Added “${item.title}” to the show.`);
    await refresh();
  };

  const whenLabel = show
    ? new Date(show.dateTime).toLocaleString('en-US', {
        weekday: 'short',
        month: 'short',
        day: 'numeric',
        year: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
        timeZoneName: 'shortOffset',
      })
    : '';

  return (
    <ScrollView contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + 40 }]}>
      <View style={styles.checkCircle}>
        <Text style={styles.checkText}>✓</Text>
      </View>
      <Text style={styles.h}>Your show is scheduled</Text>
      <Text style={styles.sub}>
        {show ? `${show.category} · ${whenLabel} · ${show.listingIds.length} product(s)` : 'Show saved'}
      </Text>
      {notice ? <Text style={styles.notice}>{notice}</Text> : null}

      <Pressable
        style={styles.btnDark}
        onPress={() => router.replace({ pathname: '/seller/prelive', params: { showId } } as Href)}
      >
        <Text style={styles.btnDarkText}>View Show</Text>
      </Pressable>
      <Pressable style={styles.btnYellow} onPress={() => setPickerOpen((v) => !v)}>
        <Text style={styles.btnYellowText}>Add More Products</Text>
      </Pressable>
      {pickerOpen ? (
        <View style={styles.picker}>
          <Text style={styles.pickerH}>Tap to add to this show</Text>
          {candidates.length === 0 ? (
            <Text style={styles.muted}>Every listing you’ve created is already in this show. Create a new listing to add more.</Text>
          ) : (
            candidates.map((l) => (
              <View key={l.id} style={styles.showRow}>
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text style={styles.showTitle} numberOfLines={1}>{l.title}</Text>
                  <Text style={styles.muted}>
                    {l.format === 'auction' ? '🔨 Auction' : l.format === 'buy_now' ? '🛍️ Buy Now' : '🎁 Giveaway'} · {money(listingPrice(l) || 0)}
                  </Text>
                </View>
                <Pressable style={styles.addBtn} onPress={() => void addProduct(l)}>
                  <Text style={styles.addBtnText}>＋ Add</Text>
                </Pressable>
              </View>
            ))
          )}
          <Pressable style={styles.createLink} onPress={() => router.push('/seller/create' as Href)}>
            <Text style={styles.createLinkText}>＋ Create a new listing instead</Text>
          </Pressable>
        </View>
      ) : null}
      <Pressable style={styles.btnOutline} onPress={() => router.push('/seller/schedule' as Href)}>
        <Text style={styles.btnOutlineText}>Schedule Another Show</Text>
      </Pressable>
      <Pressable style={styles.btnOutline} onPress={() => router.replace('/sell' as Href)}>
        <Text style={styles.btnOutlineText}>Back to Seller Hub</Text>
      </Pressable>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: { padding: 20, backgroundColor: C.bg, flexGrow: 1 },
  checkCircle: {
    width: 104, height: 104, borderRadius: 52, backgroundColor: C.yellow, borderWidth: 3, borderColor: C.text,
    alignSelf: 'center', alignItems: 'center', justifyContent: 'center', marginTop: 36, marginBottom: 22,
  },
  checkText: { color: C.text, fontSize: 56, fontWeight: '900', lineHeight: 60 },
  h: { color: C.text, fontSize: 21, fontWeight: '800', textAlign: 'center' },
  sub: { color: C.muted, fontSize: 15, textAlign: 'center', marginTop: 8, marginBottom: 14, lineHeight: 21 },
  notice: { color: '#15803d', fontWeight: '700', textAlign: 'center', marginBottom: 14 },
  btnDark: { backgroundColor: C.text, borderRadius: 999, paddingVertical: 16, alignItems: 'center', marginBottom: 12 },
  btnDarkText: { color: '#ffffff', fontWeight: '800', fontSize: 16 },
  btnYellow: { backgroundColor: C.yellow, borderRadius: 999, paddingVertical: 16, alignItems: 'center', marginBottom: 12 },
  btnYellowText: { color: C.text, fontWeight: '800', fontSize: 16 },
  btnOutline: { borderWidth: 1.5, borderColor: '#d9d9d9', borderRadius: 999, paddingVertical: 15, alignItems: 'center', marginBottom: 12 },
  btnOutlineText: { color: C.text, fontWeight: '700', fontSize: 16 },
  picker: { marginBottom: 12, borderWidth: 1.5, borderColor: C.border, borderRadius: 16, padding: 14 },
  pickerH: { color: C.text, fontWeight: '800', fontSize: 15, marginBottom: 8 },
  showRow: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 10, borderTopWidth: 1, borderTopColor: C.border },
  showTitle: { color: C.text, fontWeight: '700', fontSize: 14 },
  muted: { color: C.muted, fontSize: 13, lineHeight: 18 },
  addBtn: { backgroundColor: C.yellow, borderRadius: 999, paddingHorizontal: 16, paddingVertical: 8 },
  addBtnText: { color: C.text, fontWeight: '800', fontSize: 13 },
  createLink: { paddingVertical: 12, alignItems: 'center' },
  createLinkText: { color: C.text, fontWeight: '800' },
});

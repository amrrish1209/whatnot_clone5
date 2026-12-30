import { useCallback, useMemo, useState } from 'react';
import {
  Alert,
  Animated,
  Image,
  Modal,
  PanResponder,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useFocusEffect, useLocalSearchParams, useRouter, type Href } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Calendar, Check, ChevronRight, Video, X } from 'lucide-react-native';

import { C, emojiFor, mediaSrc } from '../../lib/api';
import { categoryCover } from '../../lib/covers';
import { Listing, ScheduledShow, listingPrice, loadStore, saveStore, uid } from '../../lib/store';

/**
 * Listing saved screen: cover photo, green-check heading, listing card,
 * clean action rows, and a big yellow Add to Show button that opens a
 * bottom sheet — Go live now (no date/time, straight to Pre-live) or
 * Schedule a show (date/time form first, then Pre-live). The sheet
 * summary reflects the List-an-item Sequential setting (count itself is
 * entered in Schedule / Pre-live, as before).
 */
function OptionCard({
  title,
  subtitle,
  active,
  onSelect,
  children,
}: {
  kind: 'live' | 'schedule';
  title: string;
  subtitle: string;
  active: boolean;
  onSelect: () => void;
  children: React.ReactNode;
}) {
  return (
    <Pressable
      style={[styles.optionCard, active && styles.optionCardActive]}
      onPress={onSelect}
      accessibilityLabel={`${title}. ${subtitle}`}
      accessibilityState={{ selected: active }}
    >
      <View style={[styles.radioCircle, active && styles.radioCircleActive]}>
        {active ? <Check size={13} color={C.text} strokeWidth={3.2} /> : null}
      </View>
      <View style={styles.optionIcon}>{children}</View>
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text style={styles.optionTitle}>{title}</Text>
        <Text style={styles.optionSub}>{subtitle}</Text>
      </View>
    </Pressable>
  );
}

export default function ListingSuccessScreen() {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const params = useLocalSearchParams<{ listingId: string }>();
  const listingId = params.listingId as string;
  const [listing, setListing] = useState<Listing | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [choice, setChoice] = useState<'live' | 'schedule'>('live');
  const [dragY] = useState(() => new Animated.Value(0));

  const refresh = useCallback(async () => {
    const s = await loadStore();
    setListing(s.listings.find((l) => l.id === listingId) ?? null);
  }, [listingId]);

  useFocusEffect(
    useCallback(() => {
      void refresh();
    }, [refresh]),
  );

  const closeSheet = useCallback(() => {
    dragY.setValue(0);
    setSheetOpen(false);
  }, [dragY]);

  const panResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => true,
        onMoveShouldSetPanResponder: (_, g) => Math.abs(g.dy) > 4,
        onPanResponderMove: (_, g) => {
          if (g.dy > 0) dragY.setValue(g.dy);
        },
        onPanResponderRelease: (_, g) => {
          if (g.dy > 70) closeSheet();
          else Animated.spring(dragY, { toValue: 0, useNativeDriver: true }).start();
        },
        onPanResponderTerminate: () => {
          Animated.spring(dragY, { toValue: 0, useNativeDriver: true }).start();
        },
      }),
    [dragY, closeSheet],
  );

  const onAddToShow = () => {
    dragY.setValue(0);
    setSheetOpen(true);
  };

  const onContinue = () => {
    closeSheet();
    if (choice === 'live') {
      void goLiveNow();
    } else {
      router.replace({
        pathname: '/seller/schedule',
        params: { preselectListingId: listingId, fromAddToShow: '1' },
      } as Href);
    }
  };

  // Summary-row Edit: flips this listing's Sequential setting (count is
  // entered later in Schedule / Pre-live, as before).
  const toggleListingSequential = async () => {
    if (!listing) return;
    const next = !(listing.sequentialLots === true);
    setListing({ ...listing, sequentialLots: next });
    try {
      const s = await loadStore();
      const target = s.listings.find((x) => x.id === listing.id);
      if (target) {
        target.sequentialLots = target.format === 'auction' ? next : false;
        await saveStore(s);
      }
    } catch {
      // local optimistic switch already applied
    }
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

  const formatLabel =
    listing?.format === 'buy_now' ? 'Buy It Now' : listing?.format === 'giveaway' ? 'Giveaway' : 'Auction';
  const priceLabel =
    listing?.format === 'giveaway' ? 'Free entry' : `£${listingPrice(listing ?? ({} as Listing)) || 0}`;
  const photo = listing?.media.find((m) => m.kind === 'photo');
  const sequentialOn = listing?.sequentialLots === true;

  return (
    <View style={styles.root}>
      <ScrollView
        contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + 24 }]}
        keyboardShouldPersistTaps="handled"
      >
        <View style={styles.coverBox}>
          {photo ? (
            <Image source={{ uri: mediaSrc(photo.url) }} style={styles.coverImg} resizeMode="cover" />
          ) : listing ? (
            <Image source={categoryCover(listing.category)} style={styles.coverImg} resizeMode="cover" />
          ) : null}
        </View>

        <View style={styles.savedRow}>
          <View style={styles.checkCircle}>
            <Check size={18} color="#fff" strokeWidth={3} />
          </View>
          <Text style={styles.h}>Listing saved</Text>
        </View>

        {listing ? (
          <View style={styles.listingCard}>
            <View style={styles.listingThumb}>
              {photo ? (
                <Image source={{ uri: mediaSrc(photo.url) }} style={styles.listingThumbImg} resizeMode="cover" />
              ) : (
                <Text style={{ fontSize: 24 }}>{emojiFor(listing.category, listing.title)}</Text>
              )}
            </View>
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text style={styles.listingTitle} numberOfLines={2}>{listing.title}</Text>
              <Text style={styles.muted} numberOfLines={1}>
                {listing.category} · {formatLabel} · {priceLabel}
                {listing.format === 'auction' ? ` · ${listing.auctionDuration || 10}s` : ''}
              </Text>
            </View>
          </View>
        ) : (
          <Text style={styles.sub}>Listing saved</Text>
        )}

        <Pressable
          style={styles.navRow}
          onPress={() => router.replace({ pathname: '/seller/create', params: { editId: listingId } } as Href)}
        >
          <Text style={styles.navIcon}>👁</Text>
          <Text style={styles.navLabel}>View listing</Text>
          <ChevronRight size={18} color={C.muted} strokeWidth={2.4} />
        </Pressable>
        <Pressable style={styles.navRow} onPress={() => router.replace('/seller/create' as Href)}>
          <Text style={styles.navIcon}>＋</Text>
          <Text style={styles.navLabel}>Add another item</Text>
          <ChevronRight size={18} color={C.muted} strokeWidth={2.4} />
        </Pressable>
        <Pressable style={styles.navRow} onPress={() => router.replace('/sell' as Href)}>
          <Text style={styles.navIcon}>📦</Text>
          <Text style={styles.navLabel}>Go to inventory</Text>
          <ChevronRight size={18} color={C.muted} strokeWidth={2.4} />
        </Pressable>

        <Pressable style={styles.addToShowBtn} onPress={onAddToShow}>
          <Text style={styles.addToShowBtnText}>Add to Show</Text>
        </Pressable>
      </ScrollView>

      <Modal visible={sheetOpen} transparent animationType="slide" onRequestClose={closeSheet}>
        <View style={styles.backdrop}>
          <Pressable style={styles.fill} onPress={closeSheet} accessibilityLabel="Close" />
          <Animated.View
            style={[styles.sheet, { paddingBottom: insets.bottom + 16, transform: [{ translateY: dragY }] }]}
          >
            <View style={styles.grabArea} {...panResponder.panHandlers}>
              <View style={styles.handle} />
              <View style={styles.sheetHead}>
                <View style={{ flex: 1, paddingRight: 12 }}>
                  <Text style={styles.sheetTitle}>Add to show</Text>
                  <Text style={styles.sheetSub}>How do you want to sell this?</Text>
                </View>
                <Pressable style={styles.closeBtn} onPress={closeSheet} hitSlop={8} accessibilityLabel="Close">
                  <X size={16} color={C.text} strokeWidth={2.4} />
                </Pressable>
              </View>
            </View>

            <OptionCard
              active={choice === 'live'}
              onSelect={() => setChoice('live')}
              kind="live"
              title="Go live now"
              subtitle="Start immediately. No date or time needed."
            >
              <Video size={20} color={C.text} strokeWidth={2.2} />
            </OptionCard>
            <OptionCard
              active={choice === 'schedule'}
              onSelect={() => setChoice('schedule')}
              kind="schedule"
              title="Schedule a show"
              subtitle="After 30 min, 1 hour, or later. Pick date and time."
            >
              <Calendar size={20} color={C.text} strokeWidth={2.2} />
            </OptionCard>

            <View style={styles.summaryRow}>
              <Text style={styles.summaryText}>
                {sequentialOn ? 'Sequential lots: On' : 'Sequential lots: Off (manual)'}
              </Text>
              <Pressable onPress={() => void toggleListingSequential()} hitSlop={8} accessibilityLabel="Edit sequential lots setting">
                <Text style={styles.summaryEdit}>Edit</Text>
              </Pressable>
            </View>

            <Pressable style={styles.continueBtn} onPress={onContinue}>
              <Text style={styles.continueBtnText}>Continue</Text>
            </Pressable>
            <Pressable style={styles.cancelBtn} onPress={closeSheet}>
              <Text style={styles.cancelBtnText}>Cancel</Text>
            </Pressable>
          </Animated.View>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: C.bg },
  content: { padding: 16, backgroundColor: C.bg },
  coverBox: {
    height: 190, borderRadius: 16, overflow: 'hidden', marginBottom: 16,
    borderWidth: 1.5, borderColor: C.border, backgroundColor: C.input,
    alignItems: 'center', justifyContent: 'center',
  },
  coverImg: { width: '100%', height: '100%' },
  savedRow: { flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 14 },
  checkCircle: {
    width: 30, height: 30, borderRadius: 15, backgroundColor: '#16A34A',
    alignItems: 'center', justifyContent: 'center',
  },
  h: { color: C.text, fontSize: 21, fontWeight: '800' },
  sub: { color: C.muted, fontSize: 15, marginBottom: 14 },
  listingCard: {
    flexDirection: 'row', alignItems: 'center', gap: 12, padding: 12,
    borderWidth: 1.5, borderColor: C.border, borderRadius: 16,
    backgroundColor: C.card, marginBottom: 16,
  },
  listingThumb: {
    width: 52, height: 52, borderRadius: 12, backgroundColor: C.input,
    alignItems: 'center', justifyContent: 'center', overflow: 'hidden',
  },
  listingThumbImg: { width: '100%', height: '100%' },
  listingTitle: { color: C.text, fontWeight: '800', fontSize: 16 },
  muted: { color: C.muted, fontSize: 13, marginTop: 2 },
  navRow: {
    flexDirection: 'row', alignItems: 'center', minHeight: 56,
    paddingHorizontal: 16, paddingVertical: 12, marginBottom: 10,
    backgroundColor: C.card, borderWidth: 1.5, borderColor: C.border, borderRadius: 14,
  },
  navIcon: { fontSize: 18, width: 30, textAlign: 'center', color: C.text },
  navLabel: { color: C.text, fontSize: 16, fontWeight: '600', flex: 1 },
  addToShowBtn: {
    backgroundColor: C.yellow, borderRadius: 999, paddingVertical: 16,
    alignItems: 'center', marginTop: 10, minHeight: 56, justifyContent: 'center',
  },
  addToShowBtnText: { color: C.onYellow, fontWeight: '900', fontSize: 17 },
  backdrop: { flex: 1, backgroundColor: 'rgba(20,18,19,0.35)', justifyContent: 'flex-end' },
  fill: { flex: 1 },
  sheet: {
    backgroundColor: '#FFFFFF', borderTopLeftRadius: 24, borderTopRightRadius: 24,
    paddingHorizontal: 20, paddingTop: 10,
  },
  grabArea: { paddingBottom: 4 },
  handle: {
    alignSelf: 'center', width: 40, height: 4, borderRadius: 2,
    backgroundColor: '#D8D3CE', marginBottom: 12,
  },
  sheetHead: { flexDirection: 'row', alignItems: 'flex-start', marginBottom: 16 },
  sheetTitle: { color: C.text, fontSize: 20, fontWeight: '800' },
  sheetSub: { color: C.muted, fontSize: 14, marginTop: 4 },
  closeBtn: {
    width: 34, height: 34, borderRadius: 17, backgroundColor: C.input,
    alignItems: 'center', justifyContent: 'center',
  },
  optionCard: {
    flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 76,
    paddingHorizontal: 16, paddingVertical: 14, marginBottom: 12,
    backgroundColor: '#FFFFFF', borderWidth: 1.5, borderColor: '#E8E6E3', borderRadius: 16,
  },
  optionCardActive: { backgroundColor: '#FFF6BF', borderColor: C.yellow },
  radioCircle: {
    width: 24, height: 24, borderRadius: 12, borderWidth: 2, borderColor: '#D8D3CE',
    alignItems: 'center', justifyContent: 'center',
  },
  radioCircleActive: { backgroundColor: C.yellow, borderColor: C.yellow },
  optionIcon: { width: 40, height: 40, borderRadius: 20, backgroundColor: '#F4F3F2', alignItems: 'center', justifyContent: 'center' },
  optionTitle: { color: C.text, fontSize: 16, fontWeight: '800' },
  optionSub: { color: '#6B6769', fontSize: 14, marginTop: 3 },
  summaryRow: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    paddingVertical: 12, paddingHorizontal: 4, marginBottom: 6,
  },
  summaryText: { color: C.text, fontSize: 15, fontWeight: '600', flex: 1, paddingRight: 12 },
  summaryEdit: { color: C.text, fontSize: 15, fontWeight: '800', textDecorationLine: 'underline', padding: 6 },
  continueBtn: {
    backgroundColor: C.yellow, borderRadius: 999, paddingVertical: 15,
    alignItems: 'center', minHeight: 56, justifyContent: 'center', marginTop: 4,
  },
  continueBtnText: { color: C.onYellow, fontWeight: '900', fontSize: 16 },
  cancelBtn: { paddingVertical: 13, alignItems: 'center' },
  cancelBtnText: { color: C.muted, fontWeight: '700', fontSize: 15 },
});

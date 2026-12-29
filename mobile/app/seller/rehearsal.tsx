import { useCallback, useEffect, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useFocusEffect, useLocalSearchParams, useRouter, type Href } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { C, colorFor, emojiFor, money } from '../../lib/api';
import { Listing, ScheduledShow, effectiveQty, listingPrice, loadStore } from '../../lib/store';

const MOCK_VIEWERS = ['collector_k', 'maya.j', 'retro_fan88', 'grail_hunter', 'sneaker_mia', 'watchguy_uk'];
const incr = (price: number) => (price < 10 ? 1 : price < 50 ? 2 : price < 100 ? 5 : 10);

type Phase = 'idle' | 'pinned' | 'live' | 'ended';
type SimChat = { user: string; text: string; sys?: boolean };

export default function RehearsalScreen() {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const params = useLocalSearchParams<{ showId?: string }>();
  const showId = params.showId as string | undefined;

  const [show, setShow] = useState<ScheduledShow | null>(null);
  const [listings, setListings] = useState<Listing[]>([]);
  const [lotIndex, setLotIndex] = useState(0);
  const [phase, setPhase] = useState<Phase>('idle');
  const [remaining, setRemaining] = useState(0);
  const [currentBid, setCurrentBid] = useState(0);
  const [highBidder, setHighBidder] = useState('');
  const [chat, setChat] = useState<SimChat[]>([
    { user: 'System', text: 'Rehearsal started — simulated viewers joined. Nothing here is real.', sys: true },
  ]);
  const [checklist, setChecklist] = useState({ camera: false, pinned: false, started: false, sawBid: false, ended: false });

  const bidRef = useRef(0);
  bidRef.current = currentBid;
  const phaseRef = useRef<Phase>('idle');
  phaseRef.current = phase;

  const refresh = useCallback(async () => {
    const s = await loadStore();
    const found =
      s.shows.find((x) => x.id === showId) ||
      s.shows.find((x) => x.status === 'scheduled') ||
      s.shows[0] ||
      null;
    setShow(found);
    const ls = found
      ? found.listingIds.map((id) => s.listings.find((l) => l.id === id)).filter((l): l is Listing => !!l)
      : s.listings;
    setListings(ls);
    setLotIndex(0);
    setPhase('idle');
    if (ls[0]) setCurrentBid(listingPrice(ls[0]));
  }, [showId]);

  useFocusEffect(
    useCallback(() => {
      void refresh();
    }, [refresh]),
  );

  const lot = listings[lotIndex];
  const duration = lot?.auctionDuration || 30;

  const pushChat = (user: string, text: string, sys?: boolean) =>
    setChat((prev) => [...prev.slice(-60), { user, text, sys }]);

  // Countdown
  useEffect(() => {
    if (phase !== 'live') return;
    const iv = setInterval(() => {
      setRemaining((r) => {
        if (r <= 1) {
          setPhase('ended');
          setChecklist((c) => ({ ...c, ended: true }));
          pushChat(
            'System',
            bidRef.current > (lot ? listingPrice(lot) : 0)
              ? `Sold to ${highBidderRef.current} for ${money(bidRef.current)}! (practice)`
              : 'Auction ended — no winning bid. (practice)',
            true,
          );
          return 0;
        }
        return r - 1;
      });
    }, 1000);
    return () => clearInterval(iv);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, lotIndex]);

  const highBidderRef = useRef('');
  highBidderRef.current = highBidder;

  // Simulated bids while live
  useEffect(() => {
    if (phase !== 'live') return;
    const iv = setInterval(() => {
      if (phaseRef.current !== 'live') return;
      const name = MOCK_VIEWERS[Math.floor(Math.random() * MOCK_VIEWERS.length)];
      const next = bidRef.current + incr(bidRef.current);
      bidRef.current = next;
      setCurrentBid(next);
      setHighBidder(name);
      setChecklist((c) => ({ ...c, sawBid: true }));
      pushChat(name, `£${next}`);
      if (Math.random() < 0.35) {
        const lines = ['🔥', 'that is clean!', 'last one?', 'shipping to UK?'];
        pushChat(MOCK_VIEWERS[Math.floor(Math.random() * MOCK_VIEWERS.length)], lines[Math.floor(Math.random() * lines.length)]);
      }
    }, 3500);
    return () => clearInterval(iv);
  }, [phase]);

  const checkCamera = () => {
    setChecklist((c) => ({ ...c, camera: true }));
    pushChat('System', 'Camera/mic check done (mock if no device camera).', true);
  };

  const pinLot = () => {
    if (!lot) return;
    setPhase('pinned');
    setCurrentBid(listingPrice(lot));
    bidRef.current = listingPrice(lot);
    setHighBidder('');
    setRemaining(0);
    setChecklist((c) => ({ ...c, pinned: true }));
    pushChat('System', `Pinned for showcase: ${lot.title}${effectiveQty(lot) > 1 ? ` (Lot #${lotIndex + 1} of ${listings.length})` : ''}`, true);
  };

  const startAuction = () => {
    if (!lot) return;
    setPhase('live');
    setRemaining(duration);
    setChecklist((c) => ({ ...c, started: true }));
    pushChat('System', `Auction started — ${duration}s on the clock.`, true);
  };

  const endNow = () => {
    setPhase('ended');
    setRemaining(0);
    setChecklist((c) => ({ ...c, ended: true }));
    pushChat('System', highBidder ? `Sold to ${highBidder} for ${money(currentBid)}! (practice)` : 'Ended — no winning bid. (practice)', true);
  };

  const nextLot = () => {
    setLotIndex((i) => Math.min(i + 1, listings.length - 1));
    setPhase('idle');
    setHighBidder('');
    const nxt = listings[Math.min(lotIndex + 1, listings.length - 1)];
    if (nxt) setCurrentBid(listingPrice(nxt));
    pushChat('System', 'Next lot queued — pin it when ready.', true);
  };

  if (!show && listings.length === 0) {
    return (
      <View style={styles.center}>
        <Text style={styles.h}>Rehearsal</Text>
        <Text style={styles.muted}>Create a listing or schedule a show first, then rehearse it here with simulated viewers.</Text>
        <Pressable style={styles.btn} onPress={() => router.push('/seller/create' as Href)}>
          <Text style={styles.btnText}>＋ Create listing</Text>
        </Pressable>
      </View>
    );
  }

  const checks: [boolean, string][] = [
    [checklist.camera, 'Camera/mic checked'],
    [checklist.pinned, 'Lot pinned to the stage'],
    [checklist.started, 'Auction started'],
    [checklist.sawBid, 'Saw a simulated bid land'],
    [checklist.ended, 'Auction ended / winner shown'],
  ];

  return (
    <ScrollView contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + 40 }]}>
      <Text style={styles.h}>Rehearsal {show ? `· ${show.title}` : ''}</Text>
      <Text style={styles.muted}>Practice privately — simulated viewers join, nothing here is real or saved to the shop.</Text>

      {lot ? (
        <View style={[styles.stage, { backgroundColor: colorFor(lot.id) }]}>
          <View style={styles.livePill}>
            <Text style={styles.livePillText}>{phase === 'live' ? '● LIVE (practice)' : phase.toUpperCase()}</Text>
          </View>
          <Text style={styles.stageEmoji}>{emojiFor(lot.category, lot.title)}</Text>
          <Text style={styles.stageTitle}>{lot.title}</Text>
          <Text style={styles.stageDetail}>{lot.description || lot.condition}</Text>
        </View>
      ) : null}

      <View style={styles.card}>
        <View style={styles.bidHead}>
          <View>
            <Text style={styles.mutedSmall}>Current bid</Text>
            <Text style={styles.bidAmount}>{money(currentBid)}</Text>
            <Text style={styles.mutedSmall}>{highBidder ? `by ${highBidder}` : 'No bids yet'}</Text>
          </View>
          <Text style={[styles.timer, phase === 'live' && remaining <= 10 && styles.timerUrgent]}>
            {phase === 'live' ? `${remaining}s` : phase.toUpperCase()}
          </Text>
        </View>
        <View style={styles.btnRow}>
          <Pressable style={styles.ghostBtn} onPress={checkCamera}>
            <Text style={styles.ghostBtnText}>📷 Check camera/mic</Text>
          </Pressable>
          <Pressable style={styles.ghostBtn} onPress={pinLot} disabled={!lot}>
            <Text style={styles.ghostBtnText}>📌 Pin lot</Text>
          </Pressable>
        </View>
        <View style={styles.btnRow}>
          <Pressable style={styles.primaryBtn} onPress={startAuction} disabled={!lot || phase === 'live'}>
            <Text style={styles.primaryBtnText}>▶ Start auction · {duration}s</Text>
          </Pressable>
          {phase === 'live' ? (
            <Pressable style={styles.ghostBtn} onPress={endNow}>
              <Text style={styles.ghostBtnText}>End now</Text>
            </Pressable>
          ) : null}
          {phase === 'ended' && lotIndex < listings.length - 1 ? (
            <Pressable style={styles.ghostBtn} onPress={nextLot}>
              <Text style={styles.ghostBtnText}>Next lot ›</Text>
            </Pressable>
          ) : null}
        </View>
      </View>

      <View style={styles.card}>
        <Text style={styles.sectionH}>Practice checklist</Text>
        {checks.map(([done, label]) => (
          <Text key={label} style={[styles.checkLine, done && styles.checkDone]}>
            {done ? '✓' : '○'} {label}
          </Text>
        ))}
      </View>

      <View style={styles.card}>
        <Text style={styles.sectionH}>Simulated chat</Text>
        {chat.map((m, i) => (
          <Text key={i} style={[styles.chatLine, m.sys && styles.chatSys]}>
            <Text style={styles.chatUser}>{m.user} </Text>
            {m.text}
          </Text>
        ))}
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  center: { flex: 1, backgroundColor: C.bg, alignItems: 'center', justifyContent: 'center', padding: 20, gap: 10 },
  content: { padding: 16, backgroundColor: C.bg, flexGrow: 1, paddingBottom: 40 },
  h: { color: C.text, fontSize: 22, fontWeight: '800', marginBottom: 4 },
  muted: { color: C.muted, lineHeight: 20 },
  stage: { borderRadius: 20, minHeight: 240, padding: 18, justifyContent: 'flex-end', marginTop: 14, marginBottom: 12, overflow: 'hidden' },
  livePill: { position: 'absolute', top: 12, left: 12, backgroundColor: C.live, borderRadius: 999, paddingHorizontal: 10, paddingVertical: 4 },
  livePillText: { color: '#fff', fontSize: 10, fontWeight: '800' },
  stageEmoji: { fontSize: 64, marginBottom: 8 },
  stageTitle: { color: '#fff', fontSize: 19, fontWeight: '800' },
  stageDetail: { color: '#e5e7eb', marginTop: 4 },
  card: { backgroundColor: '#ffffff', borderColor: C.border, borderWidth: 1, borderRadius: 18, padding: 16, gap: 8, marginBottom: 12 },
  bidHead: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start' },
  mutedSmall: { color: C.muted, fontSize: 12 },
  bidAmount: { color: C.text, fontSize: 30, fontWeight: '900' },
  timer: { color: C.text, fontWeight: '900', fontSize: 16, backgroundColor: C.input, borderRadius: 12, paddingHorizontal: 12, paddingVertical: 7, overflow: 'hidden' },
  timerUrgent: { color: '#b91c1c' },
  btnRow: { flexDirection: 'row', gap: 8, flexWrap: 'wrap' },
  ghostBtn: { borderWidth: 1.5, borderColor: '#d9d9d9', borderRadius: 999, paddingHorizontal: 16, paddingVertical: 11, justifyContent: 'center' },
  ghostBtnText: { color: C.text, fontWeight: '700' },
  primaryBtn: { flex: 1, backgroundColor: C.yellow, borderWidth: 1.5, borderColor: C.text, borderRadius: 999, paddingVertical: 12, alignItems: 'center' },
  primaryBtnText: { color: C.text, fontWeight: '900' },
  btn: { backgroundColor: C.text, borderRadius: 999, paddingHorizontal: 20, paddingVertical: 12 },
  btnText: { color: '#fff', fontWeight: '800' },
  sectionH: { color: C.text, fontWeight: '800', fontSize: 15, marginBottom: 4 },
  checkLine: { color: C.muted, fontSize: 14 },
  checkDone: { color: C.text, fontWeight: '700' },
  chatLine: { color: '#333333', lineHeight: 19 },
  chatSys: { color: '#b45309', fontWeight: '600' },
  chatUser: { fontWeight: '800', color: C.text },
});

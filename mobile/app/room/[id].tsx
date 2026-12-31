import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Image,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useIsFocused, useLocalSearchParams, useRouter, type Href } from 'expo-router';
import { useVideoPlayer, VideoView } from 'expo-video';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import {
  AUCTION_SECONDS,
  ApiError,
  C,
  PHOENIX_URL,
  OfferRaw,
  ProductRaw,
  StreamRaw,
  User,
  apiJson,
  colorFor,
  emojiFor,
  fetchMyFollowSellerIds,
  followSeller,
  fmtTime,
  loadFollowingHandles,
  loadSession,
  mediaSrc,
  money,
  saveFollowingHandles,
  sellerNameOf,
  unfollowSeller,
  wsBase,
} from '../../lib/api';
import { readPushWanted, registerExpoPushToken, syncExpoPushToken } from '../../lib/push';
import { PhoenixLiveClient } from '../../lib/phoenix';
import { loadStore } from '../../lib/store';
import { categoryCover } from '../../lib/covers';
import { BuyerReadiness, BuyerSetupSheet, fetchBuyerReadiness } from '../../lib/buyerSetup';
import LiveCamera from '../../lib/LiveKitStage';
import { ShareOptionsSheet, showShareMessage, showShareUrl, trackShare } from '../../lib/share';
import {
  cancelGiveaway as cancelGiveawayApi,
  drawGiveaway as drawGiveawayApi,
  enterGiveaway as enterGiveawayApi,
  fetchGiveawayState,
  startGiveaway as startGiveawayApi,
} from '../../lib/giveaway';

type ChatMsg = { user: string; text: string; sys?: boolean };
type BidRow = { user: string; amount: string; userId?: number };

function addressLooksValid(a: any): boolean {
  if (!a || typeof a !== 'object') return false;
  const line = String(a.line || '').trim();
  const city = String(a.city || '').trim();
  const state = String(a.state || '').trim();
  const pin = String(a.postcode || '').trim();
  if (!line || !city || !state || !pin) return false;
  const country = String(a.country || '').trim();
  return /india/i.test(country) || !country ? /^\d{6}$/.test(pin) : pin.length >= 3;
}

/** Auto-playing product video, fullscreen. */
function LotVideo({ source }: { source: string }) {
  const player = useVideoPlayer(source, (p) => {
    p.loop = true;
    p.muted = true;
    p.play();
  });
  return <VideoView player={player} style={styles.stageVideoFill} contentFit="cover" nativeControls={false} />;
}

/** Lot visual fullscreen: product video → product image → emoji tile. */
function LotVisual({ product }: { product: ProductRaw }) {
  const video = mediaSrc(product.video_url);
  const image = mediaSrc(product.image_url);
  if (video) return <LotVideo source={video} />;
  if (image) return <Image source={{ uri: image }} style={styles.stageImageFill} resizeMode="cover" />;
  return (
    <View style={styles.stageEmojiWrap}>
      <Text style={styles.stageEmoji}>{emojiFor(product.category, product.title)}</Text>
    </View>
  );
}

/** Seconds into the recorded video everyone should be at right now. */
function recordedOffset(
  startedAt: string | null | undefined,
  duration: number | null | undefined,
  paused: boolean,
  totalPaused: number,
  pauseStartedAt: string | null | undefined,
): number {
  if (!startedAt) return 0;
  const startMs = Date.parse(startedAt);
  if (Number.isNaN(startMs)) return 0;
  let elapsed = (Date.now() - startMs) / 1000 - (totalPaused || 0);
  if (paused && pauseStartedAt) {
    const pm = Date.parse(pauseStartedAt);
    if (!Number.isNaN(pm)) elapsed -= (Date.now() - pm) / 1000;
  }
  if (elapsed < 0) elapsed = 0;
  return duration && duration > 0 ? elapsed % duration : elapsed;
}

/**
 * Recorded show video: loops from the server-synchronised position
 * (late joiners land at the live offset), muted for the seller's local
 * preview, audible for buyers. Pause state mirrors the server flag.
 */
function RecordedStageVideo({
  source,
  muted,
  startedAt,
  duration,
  paused,
  totalPaused,
  pauseStartedAt,
}: {
  source: string;
  muted: boolean;
  startedAt?: string | null;
  duration?: number | null;
  paused: boolean;
  totalPaused: number;
  pauseStartedAt?: string | null;
}) {
  const player = useVideoPlayer(source, (p) => {
    p.loop = true;
    p.muted = muted;
  });
  const seekedRef = useRef(false);
  useEffect(() => {
    const iv = setInterval(() => {
      if (seekedRef.current) return;
      const st = (player as unknown as { status?: string }).status;
      if (st === 'readyToPlay' || st === 'loaded') {
        seekedRef.current = true;
        clearInterval(iv);
        const off = recordedOffset(startedAt, duration, paused, totalPaused, pauseStartedAt);
        try {
          if (off > 0.5) player.currentTime = off;
        } catch {
          // seek is best-effort; loop playback still runs
        }
        if (paused) player.pause();
        else player.play();
      }
    }, 300);
    return () => clearInterval(iv);
  }, [player, startedAt, duration, paused, totalPaused, pauseStartedAt]);
  useEffect(() => {
    if (paused) player.pause();
    else if (seekedRef.current) player.play();
  }, [paused, player]);
  return <VideoView player={player} style={styles.stageVideoFill} contentFit="cover" nativeControls={false} />;
}

export default function RoomScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const streamId = Number(id);
  const router = useRouter();
  const insets = useSafeAreaInsets();

  const [stream, setStream] = useState<StreamRaw | null>(null);
  const [products, setProducts] = useState<ProductRaw[]>([]);
  const [lotIndex, setLotIndex] = useState(0);
  const [bids, setBids] = useState<BidRow[]>([]);
  // Transient winner announcement shown to BOTH sides when a lot ends:
  // seller sees the buyer name, the winning buyer sees "You won!".
  const [winBanner, setWinBanner] = useState<{
    productId: number;
    winnerId: number | null;
    winnerName: string | null;
    amount: string;
  } | null>(null);
  const [chat, setChat] = useState<ChatMsg[]>([]);
  const [chatText, setChatText] = useState('');
  const [customBid, setCustomBid] = useState('');
  const [wasTop, setWasTop] = useState(false);
  const bidInputRef = useRef<any>(null);
  const [user, setUser] = useState<User | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  // Seller-action toast (top-placed so it never covers Bid/Start/End Show
  // buttons or the chat input): success/error feedback that auto-dismisses.
  const [toast, setToast] = useState<{ id: number; text: string; tone: 'success' | 'error' } | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showToast = useCallback((text: string, tone: 'success' | 'error' = 'success') => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    setToast({ id: Date.now(), text, tone });
    toastTimerRef.current = setTimeout(() => setToast(null), tone === 'success' ? 3000 : 4000);
  }, []);
  const [addingLot, setAddingLot] = useState(false);
  const [addSlow, setAddSlow] = useState(false);
  const [showAddAnother, setShowAddAnother] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const lotTitleRef = useRef<any>(null);
  const [endsAtMs, setEndsAtMs] = useState<number | null>(null);
  const [remaining, setRemaining] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [followingSeller, setFollowingSeller] = useState(false);
  // Starts unset (no chip selected) until the lot's SAVED duration loads
  // — never flashes a wrong default like 30s then jumps to the real one.
  const [durationSel, setDurationSel] = useState<number | null>(null);
  const [autoPinId, setAutoPinId] = useState<number | null>(null);
  const [newLotTitle, setNewLotTitle] = useState('');
  const [newLotPrice, setNewLotPrice] = useState('10');
  const [sheetOpen, setSheetOpen] = useState(false);
  const [lotsOpen, setLotsOpen] = useState(false);
  const [bidsOpen, setBidsOpen] = useState(false);
  const [bidsTitle, setBidsTitle] = useState<'Bid history' | 'Top supporters'>('Bid history');
  const [notesOpen, setNotesOpen] = useState(false);
  const [noteText, setNoteText] = useState('');
  const [noteOverride, setNoteOverride] = useState('');
  const [reportOpen, setReportOpen] = useState(false);
  const [reportText, setReportText] = useState('');
  const [tips, setTips] = useState(0);
  const [boosts, setBoosts] = useState(0);
  const [blockedUsers, setBlockedUsers] = useState<string[]>([]);
  const blockedRef = useRef<string[]>([]);
  blockedRef.current = blockedUsers;
  const [nowTick, setNowTick] = useState(Date.now());
  const [simOn, setSimOn] = useState(false);
  const [simViewers, setSimViewers] = useState<number | null>(null);
  const [liveViewers, setLiveViewers] = useState<number | null>(null);
  const [addrOk, setAddrOk] = useState<boolean | null>(null);
  const [readiness, setReadiness] = useState<BuyerReadiness>({ hasAddress: null, hasPayment: null });
  const [setupOpen, setSetupOpen] = useState(false);
  const [setupHighlight, setSetupHighlight] = useState<'address' | 'payment' | null>(null);
  const setupCheckedRef = useRef(false);
  const [flashPriceInput, setFlashPriceInput] = useState('');
  const [flashDurSel, setFlashDurSel] = useState(300);
  const [offerAmt, setOfferAmt] = useState('');
  const [offers, setOffers] = useState<OfferRaw[]>([]);
  const [enteredGiveaways, setEnteredGiveaways] = useState<string[]>([]);
  // Live giveaway mirror (WS broadcasts + REST responses) layered over
  // the persisted fields on the lot itself (giveaway_state/ends_at/count).
  const [gwInfo, setGwInfo] = useState<
    Record<number, { state: string; endsAt: string | null; count: number }>
  >({});
  const [gwWinBanner, setGwWinBanner] = useState<{
    productId: number;
    winnerId: number | null;
    winnerName: string | null;
  } | null>(null);
  const [gwBusy, setGwBusy] = useState(false);
  const gwSyncRef = useRef('');

  const wsRef = useRef<WebSocket | null>(null);
  const userRef = useRef<User | null>(null);
  userRef.current = user;
  const phoenixClientRef = useRef<PhoenixLiveClient | null>(null);
  const chatJoinedRef = useRef(false);
  const liveJoinedRef = useRef(false);
  const [cameraOn, setCameraOn] = useState(false);
  const [remoteCamera, setRemoteCamera] = useState(true);
  // Only one screen may hold the camera at a time (Android): unmount the
  // LiveKit stage when this room is not the focused screen.
  const isScreenFocused = useIsFocused();

  const lot = products[lotIndex] ?? products[0];
  // "Lot 3 of 20": denominator is the biggest planned/known lot total.
  const lotTotalFor = (p: ProductRaw) =>
    Math.max(
      p.lot_total || 0,
      p.lot_number || 0,
      stream?.lot_count || 0,
      stream?.planned_lot_count || 0,
      ...products.map((x) => x.lot_number || 0),
    );
  const showBigLot = !!lot?.lot_number && !lot.image_url;
  const isRecorded = stream?.video_mode === 'recorded' && !!stream?.recorded_video_url;
  const recSrc = isRecorded ? mediaSrc(stream?.recorded_video_url) : undefined;
  const selSecs = durationSel ?? lot?.duration_seconds ?? 10;
  const lotLabel = (p: ProductRaw) =>
    p.lot_number ? `Lot ${p.lot_number} of ${lotTotalFor(p)} · ` : '';
  const nextLot =
    lotIndex >= 0
      ? products
          .slice(lotIndex + 1)
          .find((p) => p.status === 'queued' || p.status === 'pinned')
      : undefined;
  const isOwner = !!user && !!stream && user.role === 'seller' && stream.seller_id === user.id;

  // Auction length set on the listing (Create listing → Auction length)
  // follows its lots into the live room; the chips remain an override.
  const [lotDurations, setLotDurations] = useState<Record<number, number>>({});
  useEffect(() => {
    if (!isOwner) return;
    void (async () => {
      try {
        const s = await loadStore();
        const map: Record<number, number> = {};
        for (const l of s.listings) {
          const secs = Number(l.auctionDuration) || 0;
          if (!secs) continue;
          if (l.productId) map[l.productId] = secs;
          for (const pid of l.productIds || []) map[pid] = secs;
        }
        setLotDurations(map);
      } catch {
        // local store unavailable: the chips still control the timer
      }
    })();
  }, [isOwner]);
  useEffect(() => {
    // Server-saved duration wins; the device-local listing map and the
    // room chips are fallbacks/overrides only.
    const secs =
      (lot?.duration_seconds ? Number(lot.duration_seconds) : 0) ||
      (lot ? lotDurations[lot.id] : 0);
    if (secs) setDurationSel(secs);
  }, [lot, lotDurations]);

  // Buyer outbid state: remember once this user held the top bid for the
  // current lot (reset per lot). These hooks MUST stay above the loading
  // early-returns below, or React counts a different number of hooks once
  // the room finishes loading and crashes the screen.
  const topIsMeEarly =
    !!user &&
    !!bids[0] &&
    (bids[0].userId != null ? bids[0].userId === user.id : bids[0].user === (user.full_name || user.username));
  useEffect(() => {
    setWasTop(false);
  }, [lot?.id]);
  useEffect(() => {
    if (topIsMeEarly) setWasTop(true);
  }, [topIsMeEarly]);

  // Seller heartbeat: while this seller is live, ping every 25s so the
  // backend knows the show is alive. If the app is killed / network lost,
  // pings stop and the backend auto-ends the show after ~3 minutes.
  useEffect(() => {
    if (!isOwner || !token || stream?.status !== 'live') return;
    const ping = () => {
      void apiJson(`/streams/${streamId}/heartbeat`, { method: 'POST', token }).catch((e) =>
        console.warn('[heartbeat] ping failed', e),
      );
    };
    ping();
    const t = setInterval(ping, 25000);
    return () => clearInterval(t);
  }, [isOwner, token, streamId, stream?.status]);

  const loadBids = useCallback(async (productId: number, me: User | null) => {
    try {
      const rows = await apiJson<{ user_id: number; amount: string; username?: string | null }[]>(`/products/${productId}/bids`);
      setBids(
        rows.map((b) => ({
          user: me && b.user_id === me.id ? me.full_name || me.username : b.username || `user-${b.user_id}`,
          amount: b.amount,
          userId: b.user_id,
        })),
      );
    } catch {
      setBids([]);
    }
  }, []);

  const loadProductsOnly = useCallback(async () => {
    try {
      const ps = await apiJson<ProductRaw[]>(`/streams/${streamId}/products`);
      if (Array.isArray(ps) && ps.length) {
        setProducts(ps);
        // Derive the countdown from the server deadline when WS hasn't
        // provided a (clock-corrected) one yet.
        const liveP = ps.find((p) => p.status === 'live' && p.auction_ends_at);
        if (liveP?.auction_ends_at) {
          const ms = Date.parse(liveP.auction_ends_at);
          if (!Number.isNaN(ms)) setEndsAtMs((prev) => prev ?? ms);
        }
      }
      return ps;
    } catch {
      return [];
    }
  }, [streamId]);

  const loadRoom = useCallback(async () => {
    try {
      const { user: me, token: tok } = await loadSession();
      setUser(me);
      setToken(tok);
      // Buyer readiness (delivery address + demo payment) for the bid/buy
      // gate. Buyers only — sellers never see the checklist.
      try {
        const r = await fetchBuyerReadiness(tok);
        setReadiness(r);
        setAddrOk(r.hasAddress === true);
        if (me && me.role !== 'seller' && !setupCheckedRef.current) {
          setupCheckedRef.current = true;
          if (r.hasAddress === false || r.hasPayment === false) {
            setSetupHighlight(null);
            setSetupOpen(true);
          }
        }
      } catch {
        setAddrOk(false);
      }
      const s = await apiJson<StreamRaw>(`/streams/${streamId}`);
      const ps = await apiJson<ProductRaw[]>(`/streams/${streamId}/products`);
      setStream(s);
      setProducts(ps);
      const firstLive = ps.findIndex((p) => p.status === 'live');
      const firstPinned = ps.findIndex((p) => p.status === 'pinned');
      const idx = firstLive >= 0 ? firstLive : firstPinned >= 0 ? firstPinned : 0;
      setLotIndex(idx);
      if (ps[idx]) await loadBids(ps[idx].id, me);
    } catch {
      setNotice('Could not load this room — is the backend running?');
    } finally {
      setLoading(false);
    }
  }, [streamId, loadBids]);

  useEffect(() => {
    loadRoom();
  }, [loadRoom]);

  useEffect(() => {
    if (lot) loadBids(lot.id, user);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lotIndex]);

  // Returning from address/payment setup refreshes readiness (and won't
  // reopen the sheet automatically — only Bid/Buy taps do).
  useEffect(() => {
    if (!isScreenFocused || !user || !token) return;
    void fetchBuyerReadiness(token)
      .then((r) => {
        setReadiness(r);
        setAddrOk(r.hasAddress === true);
      })
      .catch(() => {});
  }, [isScreenFocused, user, token]);

  // Follow state from the backend (drives go-live push eligibility).
  useEffect(() => {
    if (!stream || !token || !user) return;
    let live = true;
    fetchMyFollowSellerIds(token).then((ids) => {
      if (live) setFollowingSeller(ids.includes(stream.seller_id));
    });
    return () => {
      live = false;
    };
  }, [stream?.seller_id, token, user?.id]);

  // Blocked usernames (device-local): their chat messages are hidden.
  useEffect(() => {
    (async () => {
      try {
        const AS = (await import('@react-native-async-storage/async-storage')).default;
        const raw = await AS.getItem('blocked-usernames');
        const parsed = raw ? JSON.parse(raw) : [];
        if (Array.isArray(parsed)) setBlockedUsers(parsed.filter((x) => typeof x === 'string'));
      } catch {
        // ignore
      }
    })();
  }, []);

  const persistBlocked = async (next: string[]) => {
    setBlockedUsers(next);
    try {
      const AS = (await import('@react-native-async-storage/async-storage')).default;
      await AS.setItem('blocked-usernames', JSON.stringify(next));
    } catch {
      // ignore
    }
  };

  // Poll products so lots created in the background (go-live uploads,
  // seller adds) appear in the queue without a reload.
  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    const poll = async () => {
      const ps = await loadProductsOnly();
      if (cancelled || !ps.length) return;
      setLotIndex((cur) => (ps[cur] ? cur : 0));
    };
    const iv = setInterval(poll, 5000);
    return () => {
      cancelled = true;
      clearInterval(iv);
    };
  }, [streamId, token, loadProductsOnly]);

  // Sync my entered state + live count for the current giveaway lot.
  useEffect(() => {
    if (!token || !lot || lot.listing_type !== 'giveaway') return;
    const key = `${lot.id}:${lot.giveaway_state || 'idle'}`;
    if (gwSyncRef.current === key) return;
    gwSyncRef.current = key;
    let cancelled = false;
    fetchGiveawayState(token, lot.id)
      .then((st) => {
        if (cancelled) return;
        setGwInfo((prev) => ({
          ...prev,
          [lot.id]: { state: st.state, endsAt: st.ends_at ?? prev[lot.id]?.endsAt ?? null, count: st.entrants_count },
        }));
        if (st.entered_by_me) {
          setEnteredGiveaways((prev) => (prev.includes(String(lot.id)) ? prev : [...prev, String(lot.id)]));
        }
      })
      .catch(() => {
        // next poll retries
      });
    return () => {
      cancelled = true;
    };
  }, [token, lot?.id, lot?.listing_type, lot?.giveaway_state]);

  // Always-on clock for flash-sale countdowns.
  useEffect(() => {
    const iv = setInterval(() => setNowTick(Date.now()), 500);
    return () => clearInterval(iv);
  }, []);

  // Owner: poll incoming offers so Accept/Decline stay current.
  useEffect(() => {
    if (!isOwner || !token) return;
    let cancelled = false;
    const poll = async () => {
      try {
        const os = await apiJson<OfferRaw[]>(`/streams/${streamId}/offers`, { token });
        if (!cancelled && Array.isArray(os)) setOffers(os);
      } catch {
        // next poll retries
      }
    };
    void poll();
    const iv = setInterval(poll, 8000);
    return () => {
      cancelled = true;
      clearInterval(iv);
    };
  }, [isOwner, token, streamId]);

  // Simulated viewers (local test mode): fake chat lines + viewer drift.
  useEffect(() => {
    if (!simOn) return;
    const names = ['collector_k', 'maya.j', 'retro_fan88', 'sneaker_mia', 'watchguy_uk'];
    const lines = ['this is clean 🔥', 'last one?', 'shipping to UK?', '£1 starts are wild', 'host this is my grail'];
    const iv = setInterval(() => {
      setSimViewers((v) => Math.max(1, (v ?? 0) + Math.floor(Math.random() * 21) - 8));
      const name = names[Math.floor(Math.random() * names.length)];
      setChat((prev) => [...prev.slice(-60), { user: name, text: lines[Math.floor(Math.random() * lines.length)] }]);
    }, 4000);
    return () => clearInterval(iv);
  }, [simOn]);

  // Winner banner auto-dismisses after a few seconds.
  useEffect(() => {
    if (!winBanner) return;
    const t = setTimeout(() => setWinBanner(null), 9000);
    return () => clearTimeout(t);
  }, [winBanner]);

  useEffect(() => {
    if (!gwWinBanner) return;
    const t = setTimeout(() => setGwWinBanner(null), 9000);
    return () => clearTimeout(t);
  }, [gwWinBanner]);

  // Countdown ticker driven by server remaining_seconds values.
  useEffect(() => {
    if (endsAtMs === null) return;
    const tick = () => setRemaining(Math.max(0, (endsAtMs - Date.now()) / 1000));
    tick();
    const iv = setInterval(tick, 200);
    return () => clearInterval(iv);
  }, [endsAtMs]);

  // Server-clock-corrected countdown: prefer the absolute server deadline
  // (ends_at offset by server_time) so seller and buyer phones count the
  // same seconds regardless of local clock skew; fall back to remaining.
  const applyServerEnds = useCallback(
    (m: { ends_at?: unknown; server_time?: unknown; remaining_seconds?: unknown }) => {
      if (typeof m.ends_at === 'string' && typeof m.server_time === 'number') {
        const endsMs = Date.parse(m.ends_at);
        if (!Number.isNaN(endsMs)) {
          setEndsAtMs(Date.now() + (endsMs - m.server_time));
          return;
        }
      }
      if (typeof m.remaining_seconds === 'number') {
        setEndsAtMs(Date.now() + m.remaining_seconds * 1000);
      }
    },
    [],
  );

  // Giveaway broadcasts (both transports): keep the local mirror +
  // entered/winner state current, then refresh lots from the server.
  const applyGiveawayWs = (msg: {
    type?: string;
    product_id?: number;
    ends_at?: string | null;
    entrants_count?: number;
    user_id?: number;
    winner_id?: number | null;
    winner_username?: string | null;
    entered_by_me?: boolean;
  }) => {
    const pid = msg.product_id;
    if (pid == null) return;
    if (msg.type === 'giveaway:started' || msg.type === 'giveaway:running') {
      setGwInfo((prev) => ({
        ...prev,
        [pid]: { state: 'running', endsAt: msg.ends_at ?? null, count: msg.entrants_count ?? prev[pid]?.count ?? 0 },
      }));
    } else if (msg.type === 'giveaway:entered') {
      setGwInfo((prev) => ({
        ...prev,
        [pid]: {
          state: prev[pid]?.state ?? 'running',
          endsAt: prev[pid]?.endsAt ?? null,
          count: msg.entrants_count ?? prev[pid]?.count ?? 0,
        },
      }));
      if (msg.user_id != null && msg.user_id === userRef.current?.id) {
        setEnteredGiveaways((prev) => (prev.includes(String(pid)) ? prev : [...prev, String(pid)]));
      }
    } else if (msg.type === 'giveaway:winner') {
      setGwInfo((prev) => ({
        ...prev,
        [pid]: { state: 'drawn', endsAt: prev[pid]?.endsAt ?? null, count: msg.entrants_count ?? prev[pid]?.count ?? 0 },
      }));
      setGwWinBanner({ productId: pid, winnerId: msg.winner_id ?? null, winnerName: msg.winner_username ?? null });
      if (msg.winner_id != null && msg.winner_id === userRef.current?.id) {
        setNotice('🎉 You won the giveaway! Check your orders to confirm delivery.');
      } else if (msg.winner_username) {
        setNotice(`🎁 Winner: @${msg.winner_username}`);
      }
    } else if (msg.type === 'giveaway:ended') {
      setGwInfo((prev) => ({
        ...prev,
        [pid]: { state: 'cancelled', endsAt: null, count: msg.entrants_count ?? prev[pid]?.count ?? 0 },
      }));
      setNotice('🎁 Giveaway ended — no entries, so no winner was drawn.');
    } else if (msg.type === 'giveaway:cancelled') {
      setGwInfo((prev) => ({ ...prev, [pid]: { state: 'cancelled', endsAt: null, count: prev[pid]?.count ?? 0 } }));
    }
    if (msg.entered_by_me) {
      setEnteredGiveaways((prev) => (prev.includes(String(pid)) ? prev : [...prev, String(pid)]));
    }
    void loadProductsOnly();
  };

  // Shared room-event handler for BOTH transports (direct FastAPI WS
  // below and the Phoenix relay): identical payloads, one code path.
  const handleWsPayload = useCallback((msg: {
    type?: string;
    product_id?: number;
    amount?: string;
    current_price?: string;
    remaining_seconds?: number;
    ends_at?: string;
    server_time?: number;
    next_product_id?: number | null;
    auction?: { ends_at?: string; server_time?: number; remaining_seconds?: number } | null;
    stream?: StreamRaw;
    username?: string;
    user_id?: number;
    text?: string;
    status?: string;
    winner_id?: number | null;
    winner_username?: string | null;
    viewer_count?: number;
    mode?: string;
    entrants_count?: number;
    giveaway?: {
      product_id?: number;
      ends_at?: string | null;
      entrants_count?: number;
      entered_by_me?: boolean;
    } | null;
    messages?: { username?: string; user?: string; text?: string }[];
    detail?: string;
  }) => {
    if ((msg.type === 'viewer:count' || msg.type === 'connected') && typeof msg.viewer_count === 'number') {
      setLiveViewers(msg.viewer_count);
      if (msg.type === 'viewer:count') return;
    }
    if (msg.type === 'connected' && msg.auction?.ends_at) {
      applyServerEnds(msg.auction);
    }
    if (msg.type === 'connected' && msg.giveaway?.product_id != null) {
      applyGiveawayWs({
        type: 'giveaway:running',
        product_id: msg.giveaway.product_id,
        ends_at: msg.giveaway.ends_at ?? null,
        entrants_count: msg.giveaway.entrants_count,
        entered_by_me: msg.giveaway.entered_by_me,
      });
    }
    if (typeof msg.type === 'string' && msg.type.startsWith('giveaway:')) {
      applyGiveawayWs(msg);
    }
    if (msg.type === 'stage:mode' || msg.type === 'stage_mode') {
      setRemoteCamera(msg.mode === 'camera');
      return;
    }
    if (msg.type === 'chat_history' && Array.isArray(msg.messages)) {
      setChat(
        msg.messages
          .map((m) => ({ user: m.username || m.user || 'anon', text: m.text || '' }))
          .filter((m) => m.text && !blockedRef.current.includes(m.user))
          .slice(-60),
      );
      return;
    }
    if (msg.type === 'chat') {
      if (msg.username && blockedRef.current.includes(msg.username)) return;
      setChat((prev) => [...prev.slice(-60), { user: msg.username || `user-${msg.user_id}`, text: msg.text ?? '' }]);
      return;
    }
    applyServerEnds(msg);
    if (msg.type === 'item:pinned' || msg.type === 'item_pinned') {
      const pid = msg.product_id;
      if (pid !== undefined) {
        setProducts((prev) => {
          const idx = prev.findIndex((p) => p.id === pid);
          if (idx >= 0) setLotIndex(idx);
          return prev;
        });
      }
      void loadProductsOnly();
    }
    if (msg.type === 'stream_updated' && msg.stream) {
      setStream((prev) => (prev ? { ...prev, ...msg.stream } : prev));
    }
    if (msg.type === 'store:updated') {
      void loadProductsOnly();
    }
    if (msg.type === 'auction_started' || msg.type === 'auction:started' || msg.type === 'bid_placed' || msg.type === 'bid:placed') {
      setProducts((prev) =>
        prev.map((p) =>
          p.id === msg.product_id
            ? { ...p, status: 'live', current_price: msg.current_price ?? msg.amount ?? p.current_price }
            : p,
        ),
      );
      if (msg.type === 'bid_placed' || msg.type === 'bid:placed') {
        setBids((prev) => [
          { user: msg.username || `user-${msg.user_id}`, amount: msg.amount ?? '0', userId: msg.user_id },
          ...prev,
        ]);
      }
    }
    if (msg.type === 'queue:finished' || msg.type === 'queue_finished') {
      setNotice('All items done');
    }
    if (msg.type === 'auction_ended' || msg.type === 'auction:ended') {
      setEndsAtMs(null);
      setRemaining(0);
      if (msg.product_id != null && (msg.winner_id != null || msg.status === 'sold')) {
        setWinBanner({
          productId: msg.product_id,
          winnerId: msg.winner_id ?? null,
          winnerName: msg.winner_username ?? null,
          amount: String(msg.amount ?? ''),
        });
      }
      setProducts((prev) => {
        const next = prev.map((p) =>
          p.id === msg.product_id
            ? { ...p, status: msg.status ?? p.status, current_price: msg.amount ?? p.current_price }
            : p,
        );
        const soldIdx = next.findIndex((p) => p.id === msg.product_id);
        const upcoming = next.findIndex((p, i) => i > soldIdx && p.status !== 'sold' && p.status !== 'unsold');
        const rolledId = (msg as { next_product_id?: number | null }).next_product_id;
        if (rolledId != null) {
          // Server sequential roll already started this item — move the
          // stage to it without any client-side pin.
          const rolledIdx = next.findIndex((p) => p.id === rolledId);
          if (rolledIdx >= 0) setLotIndex(rolledIdx);
        } else if (upcoming >= 0) {
          setLotIndex(upcoming);
          // Auto-advance for the seller: load the next lot on stage ~1.5s
          // after the winner banner (same as the PWA), ready for Start.
          if (isOwner && next[upcoming].listing_type === 'auction') setAutoPinId(next[upcoming].id);
        }
        return next;
      });
    }
  }, [loadProductsOnly, applyServerEnds]);

  // Live WebSocket: chat, bids, pin countdown, anti-sniping, settlement.
  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    let ws: WebSocket | null = null;
    let retry: ReturnType<typeof setTimeout> | null = null;
    const connect = () => {
      if (cancelled) return;
      ws = new WebSocket(`${wsBase()}/ws/stream/${streamId}?token=${token}`);
      wsRef.current = ws;
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data as string) as {
            type?: string;
            product_id?: number;
            amount?: string;
            current_price?: string;
            remaining_seconds?: number;
            ends_at?: string;
            server_time?: number;
            next_product_id?: number | null;
            auction?: { ends_at?: string; server_time?: number; remaining_seconds?: number } | null;
            stream?: StreamRaw;
            username?: string;
            user_id?: number;
            text?: string;
            status?: string;
            winner_id?: number | null;
            winner_username?: string | null;
            viewer_count?: number;
            entrants_count?: number;
            giveaway?: {
              product_id?: number;
              ends_at?: string | null;
              entrants_count?: number;
              entered_by_me?: boolean;
            } | null;
            detail?: string;
            messages?: { username?: string; user?: string; text?: string }[];
          };
          // Phoenix relay already delivered this frame — don't double-process.
          if (liveJoinedRef.current) return;
          if ((msg.type === 'viewer:count' || msg.type === 'connected') && typeof msg.viewer_count === 'number') {
            setLiveViewers(msg.viewer_count);
            if (msg.type === 'viewer:count') return;
          }
          if (msg.type === 'connected' && msg.auction?.ends_at) {
            applyServerEnds(msg.auction);
          }
          if (msg.type === 'connected' && msg.giveaway?.product_id != null) {
            applyGiveawayWs({
              type: 'giveaway:running',
              product_id: msg.giveaway.product_id,
              ends_at: msg.giveaway.ends_at ?? null,
              entrants_count: msg.giveaway.entrants_count,
              entered_by_me: msg.giveaway.entered_by_me,
            });
          }
          if (typeof msg.type === 'string' && msg.type.startsWith('giveaway:')) {
            applyGiveawayWs(msg);
          }
          if (msg.type === 'stage:mode' || msg.type === 'stage_mode') {
            setRemoteCamera((msg as { mode?: string }).mode === 'camera');
            return;
          }
          if (msg.type === 'error') {
            setNotice(msg.detail || 'Something went wrong');
            return;
          }
          if (msg.type === 'chat_history' && Array.isArray(msg.messages)) {
            setChat(
              msg.messages
                .map((m) => ({ user: m.username || m.user || 'anon', text: m.text || '' }))
                .filter((m) => m.text && !blockedRef.current.includes(m.user))
                .slice(-60),
            );
            return;
          }
          if (msg.type === 'chat') {
            if (msg.username && blockedRef.current.includes(msg.username)) return;
            setChat((prev) => [...prev.slice(-60), { user: msg.username || `user-${msg.user_id}`, text: msg.text ?? '' }]);
            return;
          }
          if (typeof msg.remaining_seconds === 'number') {
            setEndsAtMs(Date.now() + msg.remaining_seconds * 1000);
          }
          if (msg.type === 'item:pinned' || msg.type === 'item_pinned') {
            const pid = msg.product_id;
            if (pid !== undefined) {
              setProducts((prev) => {
                const idx = prev.findIndex((p) => p.id === pid);
                if (idx >= 0) setLotIndex(idx);
                return prev;
              });
            }
            void loadProductsOnly();
          }
          if (msg.type === 'stream_updated' && msg.stream) {
            setStream((prev) => (prev ? { ...prev, ...msg.stream } : prev));
          }
          if (msg.type === 'store:updated') {
            void loadProductsOnly();
          }
          if (msg.type === 'auction_started' || msg.type === 'auction:started' || msg.type === 'bid_placed' || msg.type === 'bid:placed') {
            setProducts((prev) =>
              prev.map((p) =>
                p.id === msg.product_id
                  ? { ...p, status: 'live', current_price: msg.current_price ?? msg.amount ?? p.current_price }
                  : p,
              ),
            );
            if (msg.type === 'bid_placed' || msg.type === 'bid:placed') {
              setBids((prev) => [
                { user: msg.username || `user-${msg.user_id}`, amount: msg.amount ?? '0', userId: msg.user_id },
                ...prev,
              ]);
            }
          }
          if (msg.type === 'queue:finished' || msg.type === 'queue_finished') {
            setNotice('All items done');
          }
          if (msg.type === 'auction_ended' || msg.type === 'auction:ended') {
            setEndsAtMs(null);
            setRemaining(0);
            if (msg.product_id != null && (msg.winner_id != null || msg.status === 'sold')) {
              setWinBanner({
                productId: msg.product_id,
                winnerId: msg.winner_id ?? null,
                winnerName: msg.winner_username ?? null,
                amount: String(msg.amount ?? ''),
              });
            }
            setProducts((prev) => {
              const next = prev.map((p) =>
                p.id === msg.product_id
                  ? { ...p, status: msg.status ?? p.status, current_price: msg.amount ?? p.current_price }
                  : p,
              );
              const soldIdx = next.findIndex((p) => p.id === msg.product_id);
              const upcoming = next.findIndex((p, i) => i > soldIdx && p.status !== 'sold' && p.status !== 'unsold');
              if (upcoming >= 0) {
                setLotIndex(upcoming);
                if (isOwner && next[upcoming].listing_type === 'auction') setAutoPinId(next[upcoming].id);
              }
              return next;
            });
          }
        } catch {
          // ignore non-JSON frames
        }
      };
      ws.onclose = () => {
        if (wsRef.current === ws) wsRef.current = null;
        if (!cancelled) retry = setTimeout(connect, 1500);
      };
    };
    connect();
    return () => {
      cancelled = true;
      if (retry) clearTimeout(retry);
      ws?.close();
    };
  }, [streamId, token, loadProductsOnly, applyServerEnds]);

  // Phoenix Live Service: one socket for chat (native Phoenix topic)
  // and the auction relay (live topic <-> FastAPI engine). When both
  // topics join, sends go via Phoenix first and direct-socket copies
  // are ignored above; otherwise everything falls back to the direct
  // FastAPI socket exactly as before.
  useEffect(() => {
    if (!token) return;
    const chatTopic = `chat:${streamId}`;
    const liveTopic = `live:${streamId}`;
    const client = new PhoenixLiveClient(PHOENIX_URL, token, {
      onEvent: (topic, event, payload) => {
        if (topic === chatTopic && event === 'new_msg') {
          const text = ((payload.body as string) || '').trim();
          if (!text) return;
          const from = (payload.username as string) || 'Guest';
          if (blockedRef.current.includes(from)) return;
          setChat((prev) => [...prev.slice(-60), { user: from, text }]);
        } else if (topic === liveTopic) {
          handleWsPayload({
            ...(payload as Record<string, unknown>),
            type: ((payload as { type?: string }).type as string) || event,
          } as never);
        }
      },
      onJoinStatus: (topic, joined) => {
        if (topic === chatTopic) chatJoinedRef.current = joined;
        else if (topic === liveTopic) liveJoinedRef.current = joined;
      },
      onError: (topic, reason) => {
        if (topic === chatTopic && reason === 'slow_down') {
          setNotice('Slow down — chat again in a second.');
        }
      },
    });
    client.join(chatTopic, { display_name: userRef.current?.full_name || userRef.current?.username || 'Guest' });
    client.join(liveTopic, {});
    phoenixClientRef.current = client;
    client.connect();
    return () => {
      chatJoinedRef.current = false;
      liveJoinedRef.current = false;
      if (phoenixClientRef.current === client) phoenixClientRef.current = null;
      client.close();
    };
  }, [streamId, token, handleWsPayload]);

  const sendWs = (payload: unknown): boolean => {
    // Phoenix live relay first when joined (same FastAPI message,
    // forwarded by Phoenix over its per-viewer FastAPI socket);
    // otherwise the direct FastAPI socket, exactly as before.
    if (
      liveJoinedRef.current &&
      phoenixClientRef.current?.sendTo(`live:${streamId}`, 'cmd', {
        payload: payload as Record<string, unknown>,
      })
    ) {
      return true;
    }
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify(payload));
      return true;
    }
    return false;
  };

  const toggleFollowSeller = async () => {
    if (!stream || isOwner) return;
    if (!user) {
      router.push('/account' as Href);
      return;
    }
    const was = followingSeller;
    setFollowingSeller(!was);
    const handle = `seller-${stream.seller_id}`;
    const handles = await loadFollowingHandles();
    await saveFollowingHandles(was ? handles.filter((h) => h !== handle) : [...handles, handle]);
    if (was) {
      await unfollowSeller(token, stream.seller_id);
    } else {
      await followSeller(token, stream.seller_id);
      // Only re-register if the user already turned push ON; asking for the
      // OS permission here would burn Android's one-time prompt before the
      // user taps "Turn on notifications" in Account.
      if (await readPushWanted()) {
        const expoTok = await registerExpoPushToken().catch(() => null);
        if (expoTok) await syncExpoPushToken(token).catch(() => false);
      }
    }
  };

  const blockSeller = async () => {
    if (!stream) return;
    const uname = stream.seller_username || sellerNameOf(stream);
    if (!blockedUsers.includes(uname)) await persistBlocked([...blockedUsers, uname]);
    setSheetOpen(false);
    setNotice(`Blocked ${uname} — you will not see their messages or show.`);
  };

  const sendReport = async () => {
    if (!reportText.trim()) return;
    try {
      const AS = (await import('@react-native-async-storage/async-storage')).default;
      const raw = await AS.getItem('user-reports');
      const arr = raw ? JSON.parse(raw) : [];
      arr.push({ text: reportText.trim(), seller: stream?.seller_username || '', at: new Date().toISOString() });
      await AS.setItem('user-reports', JSON.stringify(arr));
    } catch {
      // ignore
    }
    setReportText('');
    setReportOpen(false);
    setSheetOpen(false);
    setNotice('Report sent — thank you, our team will review it.');
  };

  const isBuyerReady = readiness.hasAddress === true && readiness.hasPayment === true;

  const openSetup = (highlight: 'address' | 'payment' | null) => {
    setSetupHighlight(highlight);
    setSetupOpen(true);
  };

  const handleSetupError = (e: unknown) => {
    const msg = e instanceof Error ? e.message : '';
    const low = msg.toLowerCase();
    if (low.includes('address') || low.includes('shipping') || low.includes('deliver')) {
      setReadiness((r) => ({ ...r, hasAddress: false }));
      openSetup('address');
      return true;
    }
    if (low.includes('payment') || low.includes('card') || low.includes('method')) {
      setReadiness((r) => ({ ...r, hasPayment: false }));
      openSetup('payment');
      return true;
    }
    return false;
  };

  const placeBid = async (amount: number) => {
    if (!lot || !user || !token) return;
    setNotice('');
    if (sendWs({ type: 'place_bid', product_id: lot.id, amount: String(amount) })) return;
    try {
      await apiJson(`/products/${lot.id}/bids`, { method: 'POST', body: { amount: String(amount) }, token });
      await loadRoom();
    } catch (e) {
      if (handleSetupError(e)) return;
      console.warn('[bid] failed', e);
      setNotice('Bid failed. Check your connection and try again.');
    }
  };

  const buyProduct = async (p: ProductRaw) => {
    if (!user || !token) {
      router.push('/account' as Href);
      return;
    }
    if (!isOwner && !isBuyerReady) {
      openSetup(readiness.hasAddress === false ? 'address' : readiness.hasPayment === false ? 'payment' : null);
      return;
    }
    try {
      await apiJson(`/products/${p.id}/buy-now`, { method: 'POST', token });
      setNotice('🎉 You bought this item — see Activity for your order.');
      await loadProductsOnly();
    } catch (e) {
      if (handleSetupError(e)) return;
      console.warn('[buy-now] failed', e);
      setNotice('Buy failed. Check your connection and try again.');
    }
  };

  const pinLot = (p: ProductRaw, seconds: number | null) => {
    const secs = lotDurations[p.id] || seconds || p.duration_seconds || 10;
    if (!sendWs({ type: 'pin_product', product_id: p.id, duration_seconds: secs })) {
      setNotice('Live connection closed — reconnecting…');
      showToast('Live connection closed — reconnecting…', 'error');
    } else {
      showToast(p.lot_number ? `Lot ${p.lot_number} started` : 'Lot started');
    }
  };

  // Sequential roll switch (seller): persisted server-side; pausing stops
  // auto-starting the next item after the current one closes.
  const toggleSequential = async (v: boolean) => {
    if (!token) return;
    setStream((prev) => (prev ? { ...prev, sequential: v } : prev));
    try {
      await apiJson(`/streams/${streamId}/sequential`, { method: 'POST', body: { sequential: v }, token });
      showToast(v ? 'Sequential on' : 'Sequential off');
    } catch {
      setStream((prev) => (prev ? { ...prev, sequential: !v } : prev));
      showToast('Could not change sequential roll — try again.', 'error');
    }
  };

  // Manual close early: sells to the high bidder (or unsold) right away;
  // with sequential roll ON the next item starts on the server.
  const closeLotNow = async () => {
    if (!token || !lot) return;
    try {
      const r = await apiJson<{ next_product?: { id: number } | null }>(`/products/${lot.id}/close`, {
        method: 'POST',
        token,
      });
      showToast(r.next_product ? 'Lot closed — next lot is ready' : 'Lot closed');
      await loadProductsOnly();
    } catch (e) {
      showToast(e instanceof Error && e.message ? e.message : 'Could not close this item.', 'error');
    }
  };

  // Skip the current item without selling it; rolls to the next item when
  // sequential roll is ON and this item was live.
  // Recorded mode: seller pause/resume syncs every viewer's playback.
  const toggleVideoPause = async () => {
    if (!token || !stream) return;
    const nextPaused = !stream.video_paused;
    try {
      const r = await apiJson<StreamRaw>(`/streams/${streamId}/video-pause`, {
        method: 'POST',
        body: { paused: nextPaused },
        token,
      });
      setStream(r);
      showToast(nextPaused ? 'Video paused' : 'Video resumed');
    } catch (e) {
      showToast(e instanceof Error && e.message ? e.message : 'Could not pause the video.', 'error');
    }
  };

  // Append 10 more generic lots mid-live (numbering continues, total updates).
  const appendLots = async () => {
    if (!token || !stream?.sequential) return;
    try {
      const cur = lot;
      const titleIsGeneric = !cur?.title || /^Lot \d+$/.test(cur.title.trim());
      const r = await apiJson<{ lot_count: number }>(`/streams/${streamId}/lots`, {
        method: 'POST',
        body: {
          count: 10,
          append: true,
          title: titleIsGeneric ? undefined : cur?.title,
          starting_price: cur?.starting_price,
          duration_seconds: durationSel ?? 10,
        },
        token,
      });
      setStream((prev) => (prev ? { ...prev, lot_count: r.lot_count, planned_lot_count: r.lot_count } : prev));
      showToast(`10 lots added — now ${r.lot_count} lots.`);
      await loadProductsOnly();
    } catch (e) {
      showToast(e instanceof Error && e.message ? e.message : 'Could not add lots.', 'error');
    }
  };

  const skipLot = async () => {
    if (!token || !lot) return;
    try {
      const r = await apiJson<{ next_product?: { id: number } | null }>(`/products/${lot.id}/skip`, {
        method: 'POST',
        token,
      });
      showToast(r.next_product ? 'Lot skipped — next lot is ready' : 'Lot skipped');
      await loadProductsOnly();
    } catch (e) {
      showToast(e instanceof Error && e.message ? e.message : 'Could not skip this item.', 'error');
    }
  };

  // Auto-advance: pin the next lot to the stage ~1.5s after it is selected
  // (seller only), mirroring the PWA. `pin_item` selects it without starting
  // the countdown, so the seller still taps Start when ready.
  useEffect(() => {
    if (!autoPinId) return;
    const t = setTimeout(() => {
      const p = products.find((x) => x.id === autoPinId);
      setAutoPinId(null);
      if (p && !sendWs({ type: 'pin_item', product_id: p.id })) {
        setNotice('Live connection closed — reconnecting…');
      }
    }, 1500);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoPinId]);

  const endShow = async () => {
    if (!token) return;
    // Retry a few times (backend may be waking): never silently leave the
    // show live. Only leave the room once the backend confirms "ended".
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await apiJson(`/streams/${streamId}/status`, { method: 'PATCH', body: { status: 'ended' }, token });
        router.replace('/' as Href);
        return;
      } catch (e) {
        console.warn(`[end-show] attempt ${attempt + 1} failed`, e);
        if (attempt < 2) await new Promise((r) => setTimeout(r, attempt === 0 ? 1000 : 2500));
      }
    }
    setNotice("Couldn't end the show. Check your connection and tap End Show again — your show is still live.");
  };

  const addLot = async () => {
    if (!token || !newLotTitle.trim() || addingLot) return;
    const title = newLotTitle.trim();
    setAddingLot(true);
    setAddSlow(false);
    setShowAddAnother(false);
    const slowTimer = setTimeout(() => setAddSlow(true), 3000);
    try {
      // Appended after the current queue: next lot number in line, so
      // "Lot 20 of 25" style numbering stays correct mid-show.
      const nextLotNumber = Math.max(0, ...products.map((p) => p.lot_number || 0)) + 1;
      await apiJson(`/streams/${streamId}/products`, {
        method: 'POST',
        body: {
          title,
          description: '',
          category: stream?.category || 'Collectibles',
          starting_price: String(Math.max(1, Number(newLotPrice) || 1)),
          duration_seconds: durationSel ?? 10,
          sudden_death: false,
          lot_number: nextLotNumber,
          lot_total: Math.max(stream?.planned_lot_count || 0, stream?.lot_count || 0, nextLotNumber),
        },
        token,
      });
      // Refresh first so the new lot is visible in the lineup, then tell
      // the seller it worked, and only then reset the form for the next.
      await loadProductsOnly();
      clearTimeout(slowTimer);
      showToast(`✓ Product added — ${title}`);
      setNotice(`Product added — ${title}`);
      setNewLotTitle('');
      setNewLotPrice('10');
      setShowAddAnother(true);
    } catch (e) {
      clearTimeout(slowTimer);
      const reason = e instanceof Error && e.message ? e.message : '';
      const msg = reason ? `Could not add product. Try again. ${reason}` : 'Could not add product. Try again.';
      showToast(msg, 'error');
      setNotice(msg);
      // Form content stays filled for retry (nothing silently disappears).
    } finally {
      setAddingLot(false);
      setAddSlow(false);
    }
  };

  const shareShow = () => setShareOpen(true);

  const boostRoom = () => {
    setBoosts((b) => b + 1);
    if (user) sendWs({ type: 'chat', text: '🚀 Boosting this show!' });
    setNotice('🚀 Boost sent!');
  };

  const flashActiveFor = (p?: ProductRaw | null) =>
    !!p?.flash_price && !!p.flash_ends_at && Date.parse(p.flash_ends_at) > nowTick;
  const buyPriceFor = (p: ProductRaw) =>
    flashActiveFor(p) ? Number(p.flash_price) : p.buy_now_price ? Number(p.buy_now_price) : Number(p.current_price);

  const startFlash = () => {
    if (!lot) return;
    const price = Number(flashPriceInput);
    if (!price || price <= 0 || price >= buyPriceFor(lot)) {
      setNotice('Enter a flash price below the Buy It Now price.');
      return;
    }
    if (!sendWs({ type: 'flash_sale', product_id: lot.id, price: String(price), duration_seconds: flashDurSel })) {
      setNotice('Live connection closed — reconnecting, try again in a moment.');
    }
  };

  const stopFlash = () => {
    if (!lot) return;
    if (!sendWs({ type: 'flash_sale_stop', product_id: lot.id })) {
      setNotice('Live connection closed — reconnecting, try again in a moment.');
    }
  };

  const makeOffer = () => {
    if (!lot) return;
    if (!user) {
      router.push('/account' as Href);
      return;
    }
    const amount = Number(offerAmt);
    if (!amount || amount <= 0) {
      setNotice('Enter an offer amount.');
      return;
    }
    if (!sendWs({ type: 'make_offer', product_id: lot.id, amount: String(amount) })) {
      setNotice('Live connection closed — reconnecting, try again in a moment.');
      return;
    }
    setOfferAmt('');
    setNotice(`Offer of ${money(amount)} sent — the seller accepts or declines here in the room.`);
  };

  const decideOffer = (offerId: number, accept: boolean) => {
    if (!sendWs({ type: accept ? 'accept_offer' : 'decline_offer', offer_id: offerId })) {
      setNotice('Live connection closed — reconnecting, try again in a moment.');
      return;
    }
    setOffers((prev) => prev.filter((o) => o.id !== offerId));
  };

  const startGiveaway = async (productId: number) => {
    if (!token || gwBusy) return;
    setGwBusy(true);
    try {
      const p = await startGiveawayApi(token, productId);
      setGwInfo((prev) => ({
        ...prev,
        [productId]: {
          state: 'running',
          endsAt: p.giveaway_ends_at ?? null,
          count: p.giveaway_entrants_count ?? prev[productId]?.count ?? 0,
        },
      }));
      setNotice('🎁 Giveaway started — buyers can enter free now.');
      void loadProductsOnly();
    } catch (e) {
      setNotice(e instanceof Error && e.message ? e.message : 'Could not start the giveaway.');
    } finally {
      setGwBusy(false);
    }
  };

  const drawGiveawayNow = async (productId: number) => {
    if (!token || gwBusy) return;
    setGwBusy(true);
    try {
      const r = await drawGiveawayApi(token, productId);
      setGwInfo((prev) => ({
        ...prev,
        [productId]: {
          state: 'drawn',
          endsAt: prev[productId]?.endsAt ?? null,
          count: r.entrants_count ?? prev[productId]?.count ?? 0,
        },
      }));
      setGwWinBanner({
        productId,
        winnerId: r.winner_user_id,
        winnerName: r.winner_username,
      });
      setNotice(
        r.winner_username ? `🎁 Winner: @${r.winner_username}` : '🎁 Winner drawn',
      );
      void loadProductsOnly();
    } catch (e) {
      setNotice(e instanceof Error && e.message ? e.message : 'Could not draw the winner.');
    } finally {
      setGwBusy(false);
    }
  };

  const cancelGiveaway = async (productId: number) => {
    if (!token || gwBusy) return;
    setGwBusy(true);
    try {
      await cancelGiveawayApi(token, productId);
      setGwInfo((prev) => ({
        ...prev,
        [productId]: { state: 'cancelled', endsAt: null, count: prev[productId]?.count ?? 0 },
      }));
      setNotice('Giveaway cancelled.');
      void loadProductsOnly();
    } catch (e) {
      setNotice(e instanceof Error && e.message ? e.message : 'Could not cancel the giveaway.');
    } finally {
      setGwBusy(false);
    }
  };

  const enterGiveaway = async (productId: number) => {
    if (!user) {
      router.push('/account' as Href);
      return;
    }
    if (!token || gwBusy) return;
    if (enteredGiveaways.includes(String(productId))) return;
    setGwBusy(true);
    try {
      const r = await enterGiveawayApi(token, productId);
      setEnteredGiveaways((prev) => (prev.includes(String(productId)) ? prev : [...prev, String(productId)]));
      setGwInfo((prev) => ({
        ...prev,
        [productId]: {
          state: 'running',
          endsAt: r.ends_at ?? prev[productId]?.endsAt ?? null,
          count: r.entrants_count ?? prev[productId]?.count ?? 0,
        },
      }));
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        if (e.message.includes('Already entered')) {
          setEnteredGiveaways((prev) =>
            prev.includes(String(productId)) ? prev : [...prev, String(productId)],
          );
          setNotice("You're already in! 🎁 Good luck.");
        } else {
          setNotice(e.message);
        }
        void loadProductsOnly();
      } else {
        setNotice(e instanceof Error && e.message ? e.message : 'Could not enter the giveaway.');
      }
    } finally {
      setGwBusy(false);
    }
  };

  const minBid = lot
    ? Number(lot.current_price) +
      (Number(lot.current_price) < 10 ? 1 : Number(lot.current_price) < 50 ? 2 : Number(lot.current_price) < 100 ? 5 : 10)
    : 0;

  const handleBid = () => {
    if (!user) {
      router.push('/account' as Href);
      return;
    }
    // Sellers can never bid on their own items (backend also rejects
    // with 403) — even while a buyer is leading.
    if (isOwner) {
      setNotice('Sellers cannot bid on their own items');
      return;
    }
    // Already leading: bidding again would only raise your own price.
    // (UI buttons are also disabled in this state — this is the backstop
    // for the custom-bid input submit.)
    const top = bids[0];
    const topIsMe =
      !!top &&
      (top.userId != null ? top.userId === user.id : top.user === (user.full_name || user.username));
    if (topIsMe) {
      setNotice("You're already the highest bidder");
      return;
    }
    // Buyer setup first: open the checklist instead of calling the bid API
    // and getting surprise-blocked by the backend.
    if (!isOwner && !isBuyerReady) {
      openSetup(readiness.hasAddress === false ? 'address' : readiness.hasPayment === false ? 'payment' : null);
      return;
    }
    const custom = Number(customBid);
    if (customBid && (!custom || custom < minBid)) {
      setNotice(`Minimum bid is ${money(minBid)}`);
      return;
    }
    placeBid(customBid ? custom : minBid);
  };

  const sendChat = () => {
    const text = chatText.trim();
    if (!text) return;
    if (!user) {
      router.push('/account' as Href);
      return;
    }
    if (
      chatJoinedRef.current &&
      phoenixClientRef.current?.sendTo(`chat:${streamId}`, 'new_msg', { body: text })
    ) {
      setChatText('');
      return;
    }
    if (!sendWs({ type: 'chat', text })) {
      setChat((prev) => [...prev.slice(-60), { user: user.full_name || user.username, text }]);
    }
    setChatText('');
  };

  const sendReaction = (emoji: string = '🔥') => {
    if (!user) {
      router.push('/account' as Href);
      return;
    }
    if (!sendWs({ type: 'chat', text: emoji })) {
      setChat((prev) => [...prev.slice(-60), { user: user.full_name || user.username, text: emoji }]);
    }
  };

  if (loading) {
    return (
      <View style={styles.center}>
        <ActivityIndicator color={C.yellow} size="large" />
        <Text style={styles.loadingText}>Joining live room…</Text>
      </View>
    );
  }
  if (!stream) {
    return (
      <View style={styles.center}>
        <Text style={styles.emptyText}>This room could not be loaded.</Text>
        {notice ? <Text style={styles.noticeDark}>{notice}</Text> : null}
        <Pressable style={styles.backBtn} onPress={() => router.back()}>
          <Text style={styles.backBtnText}>‹ Back</Text>
        </Pressable>
        <Pressable style={[styles.backBtn, { marginTop: 12 }]} onPress={() => router.replace('/' as Href)}>
          <Text style={styles.backBtnText}>Home</Text>
        </Pressable>
      </View>
    );
  }
  if (stream.status === 'ended' && !isOwner) {
    return (
      <View style={styles.center}>
        <Text style={styles.emptyText}>This show has ended</Text>
        <Text style={styles.loadingText}>{stream.title}</Text>
        <Pressable style={styles.backBtn} onPress={() => router.push(`/shop/${stream.seller_id}` as Href)}>
          <Text style={styles.backBtnText}>See their upcoming shows</Text>
        </Pressable>
        <Pressable style={[styles.backBtn, { marginTop: 12 }]} onPress={() => router.replace('/' as Href)}>
          <Text style={styles.backBtnText}>Home</Text>
        </Pressable>
      </View>
    );
  }

  const sold = lot ? lot.status === 'sold' || lot.status === 'unsold' : false;
  const lotIsLive = lot?.status === 'live';
  const topIsMe =
    !!user &&
    !!bids[0] &&
    (bids[0].userId != null ? bids[0].userId === user.id : bids[0].user === (user.full_name || user.username));
  const iWon = sold && lot?.status === 'sold' && topIsMe;
  const iAmWinning = !sold && !!lotIsLive && topIsMe;

  // Buyer states: once you held the top bid, losing it shows "Outbid" with
  // a quick "Bid again" action until you bid again. (wasTop tracking hooks
  // live above the early returns — see topIsMeEarly.)
  const showOutbid = !isOwner && wasTop && !topIsMe && !sold && !!lotIsLive && bids.length > 0;
  const winIsMe =
    !isOwner && !!user && !!winBanner && winBanner.winnerId != null && winBanner.winnerId === user.id;
  const winName = !winBanner ? '' : winIsMe ? 'You' : winBanner.winnerName ?? 'The high bidder';
  const winInitial = (
    !winBanner ? '?' : winIsMe ? user?.username || user?.full_name || 'Y' : winBanner.winnerName || '?'
  )
    .charAt(0)
    .toUpperCase();
  // Giveaway derivation: WS/REST mirror (gwInfo) over persisted lot fields.
  const gwLive = lot ? gwInfo[lot.id] : undefined;
  const gwState =
    lot?.listing_type === 'giveaway' ? gwLive?.state ?? lot.giveaway_state ?? 'idle' : undefined;
  const gwEndsAt = gwLive?.endsAt ?? lot?.giveaway_ends_at ?? null;
  const gwCount = gwLive?.count ?? lot?.giveaway_entrants_count ?? 0;
  const gwRemaining = gwEndsAt
    ? Math.max(0, Math.ceil((Date.parse(gwEndsAt) - nowTick) / 1000))
    : null;
  const gwEntered = !!lot && enteredGiveaways.includes(String(lot.id));
  const gwWinnerId =
    lot?.giveaway_winner_user_id ??
    (gwWinBanner && lot && gwWinBanner.productId === lot.id ? gwWinBanner.winnerId : null);
  const gwWinnerName =
    lot?.giveaway_winner_username ??
    (gwWinBanner && lot && gwWinBanner.productId === lot.id ? gwWinBanner.winnerName : null);
  const gwWinnerIsMe = !!user && gwWinnerId != null && gwWinnerId === user.id;
  const gwDuration = lot?.giveaway_duration_seconds || 60;
  const waitingHost = !lot || lot.status === 'queued';
  const sName = sellerNameOf(stream);
  const showStartLabel = stream.started_at
    ? new Date(stream.started_at).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
    : null;
  const topSupporters = (() => {
    const m = new Map<string, number>();
    for (const b of bids) {
      const a = Number(b.amount) || 0;
      m.set(b.user, Math.max(m.get(b.user) || 0, a));
    }
    return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);
  })();

  const openShopSelf = () =>
    router.push({
      pathname: '/shop/[sellerId]',
      params: { sellerId: String(stream.seller_id), name: sName, username: stream.seller_username || '' },
    } as Href);

  return (
    <View style={styles.flex}>
      {toast ? (
        <View style={[styles.toastWrap, { top: insets.top + 64 }]} pointerEvents="none">
          <View style={[styles.toast, toast.tone === 'error' ? styles.toastError : styles.toastSuccess]}>
            <Text style={styles.toastText} numberOfLines={2}>{toast.text}</Text>
          </View>
        </View>
      ) : null}
      <ShareOptionsSheet
        visible={shareOpen}
        onClose={() => setShareOpen(false)}
        message={showShareMessage(stream)}
        url={showShareUrl(stream)}
        onShared={() => void trackShare('stream', streamId, token)}
        onCopied={() => showToast('Link copied')}
      />
      {/* Fullscreen stage */}
      <View style={styles.stageFill}>
        {isRecorded && recSrc ? (
          <>
            <RecordedStageVideo
              source={recSrc}
              muted={isOwner}
              startedAt={stream?.started_at}
              duration={stream?.video_duration_seconds}
              paused={!!stream?.video_paused}
              totalPaused={stream?.video_total_paused_seconds || 0}
              pauseStartedAt={stream?.video_pause_started_at}
            />
            <View style={[styles.recordedPill, { top: insets.top + 64 }]} pointerEvents="none">
              <Text style={styles.recordedPillText}>
                {stream?.video_paused ? 'Paused by seller' : 'Recorded video'}
              </Text>
            </View>
          </>
        ) : (
          <LiveCamera
            streamId={streamId}
            apiToken={token}
            isPublisher={isOwner}
            enabled={(isOwner ? cameraOn : stream.status === 'live' && remoteCamera) && isScreenFocused}
          >
            {lot ? (
              <LotVisual key={lot.id} product={lot} />
            ) : (
              <Image
                source={stream.cover_url ? { uri: mediaSrc(stream.cover_url) } : categoryCover(stream.category)}
                style={styles.stageImageFill}
                resizeMode="cover"
              />
            )}
          </LiveCamera>
        )}
        <View style={styles.stageShade} pointerEvents="none" />
      </View>

      {/* Top bar */}
      <View style={[styles.topBar, { paddingTop: Math.max(44, insets.top + 12) }]}>
        <Pressable style={styles.circleBtn} onPress={() => router.back()} accessibilityLabel="Back">
          <Text style={styles.circleBtnText}>‹</Text>
        </Pressable>
        <Pressable
          style={styles.sellerPress}
          onPress={() => (isOwner ? openShopSelf() : setSheetOpen(true))}
        >
          <View style={[styles.sellerAvatar, { backgroundColor: colorFor(stream.seller_id) }]}>
            <Text style={styles.sellerAvatarText}>{sName.slice(0, 1)}</Text>
          </View>
          <View style={{ minWidth: 0 }}>
            <Text style={styles.sellerNameTop} numberOfLines={1}>{sName}</Text>
            <Text style={styles.sellerSubTop} numberOfLines={1}>
              {stream.seller_username ? `@${stream.seller_username}` : 'Seller'} · &lt;1d shipping
            </Text>
          </View>
        </Pressable>
        {!isOwner ? (
          <Pressable
            style={[styles.followPill, followingSeller && styles.followPillOn]}
            onPress={() => void toggleFollowSeller()}
          >
            <Text style={[styles.followPillText, followingSeller && { color: C.yellow }]}>
              {followingSeller ? 'Following' : 'Follow'}
            </Text>
          </Pressable>
        ) : null}
        <View style={{ flex: 1 }} />
        <View style={styles.viewersPill}>
          <Text style={styles.viewersText}>👁 {simOn && simViewers !== null ? simViewers : liveViewers ?? stream.viewer_count ?? 0}</Text>
        </View>
        <Pressable
          style={styles.circleBtn}
          onPress={() => {
            setBidsTitle('Top supporters');
            setBidsOpen(true);
          }}
          accessibilityLabel="Top supporters"
        >
          <Text style={{ fontSize: 16 }}>👑</Text>
        </Pressable>
        <Pressable style={styles.circleBtn} onPress={() => router.back()} accessibilityLabel="Close room">
          <Text style={styles.circleBtnText}>⌄</Text>
        </Pressable>
      </View>

      {/* Waiting-for-host card */}
      {waitingHost && stream.status !== 'ended' ? (
        <View style={styles.waitingCard}>
          <Text style={styles.waitingSmall}>{showStartLabel ? `Show starts at ${showStartLabel}` : 'Live shopping'}</Text>
          <Text style={styles.waitingTitle}>Waiting for Host…</Text>
          <Pressable style={styles.shareBtn} onPress={shareShow}>
            <Text style={styles.shareBtnText}>↗ Share Show</Text>
          </Pressable>
        </View>
      ) : null}

      {/* Winner announcement: seller sees buyer name, winning buyer sees "You won!" */}
      {winBanner ? (
        <View style={styles.winBanner} pointerEvents="none">
          <View style={styles.winAvatar}>
            <Text style={styles.winAvatarText}>{winInitial}</Text>
          </View>
          <Text style={styles.winName} numberOfLines={1}>{winName}</Text>
          <Text style={styles.winTitle}>Won the auction!</Text>
        </View>
      ) : null}

      {gwWinBanner ? (
        <View style={styles.winBanner} pointerEvents="none">
          <View style={styles.winAvatar}>
            <Text style={styles.winAvatarText}>🎁</Text>
          </View>
          <Text style={styles.winName} numberOfLines={1}>
            {user && gwWinBanner.winnerId != null && gwWinBanner.winnerId === user.id
              ? 'You won!'
              : gwWinBanner.winnerName
                ? `Winner: @${gwWinBanner.winnerName}`
                : 'Winner drawn'}
          </Text>
          <Text style={styles.winTitle}>Won the giveaway!</Text>
        </View>
      ) : null}

      {/* Right rail */}
      <View style={styles.rail}>
        <Pressable style={styles.railBtn} onPress={shareShow}>
          <Text style={styles.railIcon}>↗</Text>
          <Text style={styles.railLabel}>Share</Text>
        </Pressable>
        <Pressable
          style={styles.railBtn}
          onPress={() => {
            setNoteText(noteOverride || lot?.description || lot?.condition || '');
            setNotesOpen(true);
          }}
        >
          <Text style={styles.railIcon}>🗒️</Text>
          <Text style={styles.railLabel}>Notes</Text>
        </Pressable>
        <Pressable style={styles.railBtn} onPress={() => router.push('/orders' as Href)}>
          <Text style={styles.railIcon}>👛</Text>
          <Text style={styles.railLabel}>Wallet</Text>
        </Pressable>
        <Pressable style={styles.shopThumb} onPress={() => setLotsOpen(true)}>
          {lot?.image_url ? (
            <Image source={{ uri: mediaSrc(lot.image_url) }} style={styles.shopThumbImg} resizeMode="cover" />
          ) : (
            <Text style={{ fontSize: 24 }}>{emojiFor(lot?.category || stream.category, lot?.title)}</Text>
          )}
          <Text style={styles.railLabel}>Shop</Text>
        </Pressable>
      </View>

      {/* Bottom overlay: mini chat + dock + input */}
      <View style={[styles.bottomOverlay, { paddingBottom: Math.max(16, insets.bottom + 12) }]}>
        {notice ? <Text style={styles.noticeDark}>{notice}</Text> : null}

        <View style={styles.miniChat} pointerEvents="none">
          {chat.slice(-3).map((m, i) => {
            const isHost = !!sName && (m.user === sName || m.user === stream?.seller_username);
            const isBid = /\b(bid|bid |won|sold|outbid)\b/i.test(m.text) && /\d/.test(m.text);
            return (
              <Text
                key={i}
                style={[
                  styles.miniChatLine,
                  m.sys && styles.miniChatSys,
                  isBid && styles.miniChatBid,
                  isHost && styles.miniChatHost,
                ]}
                numberOfLines={1}
              >
                <Text style={[styles.miniChatUser, isHost && styles.miniChatHostUser]}>{m.user} </Text>
                {m.text}
              </Text>
            );
          })}
        </View>

        <View style={styles.reactionsRow}>
          {['🔥', '👏', '❤️', '😂', '👍'].map((e) => (
            <Pressable key={e} style={styles.reactionBtn} onPress={() => sendReaction(e)}>
              <Text style={{ fontSize: 17 }}>{e}</Text>
            </Pressable>
          ))}
        </View>

        {isOwner ? (
          <View style={styles.dock}>
            <View style={styles.durationRow}>
              {[10, 15, 30, 60].map((s) => (
                <Pressable
                  key={s}
                  style={[styles.durationChip, durationSel === s && styles.durationChipActive]}
                  onPress={() => setDurationSel(s)}
                >
                  <Text style={[styles.durationChipText, durationSel === s && styles.durationChipTextActive]}>{s}s</Text>
                </Pressable>
              ))}
              <View style={{ flex: 1 }} />
              <Text style={styles.dockTimer}>{lotIsLive && remaining !== null ? fmtTime(Math.ceil(remaining)) : (lot?.status || '').toUpperCase()}</Text>
            </View>
            <View style={styles.simRow}>
              <Text style={styles.simLabel}>Sequential roll (auto-start next item)</Text>
              <Switch
                value={!!stream?.sequential}
                onValueChange={(v) => void toggleSequential(v)}
                trackColor={{ true: C.yellow }}
              />
            </View>
            {products.length > 0 &&
            products.every((p) => p.status === 'sold' || p.status === 'unsold' || p.status === 'cancelled') ? (
              <Text style={styles.sellerSub}>All items done</Text>
            ) : null}
            <Pressable
              style={styles.camToggle}
              onPress={() => {
                const next = !cameraOn;
                setCameraOn(next);
                sendWs({ type: 'stage_mode', mode: next ? 'camera' : 'product' });
              }}
            >
              <Text style={styles.camToggleText}>{cameraOn ? '🎥 Camera ON — tap to show product' : '🎥 Camera OFF — tap to show yourself'}</Text>
            </Pressable>
            {lot ? (
              <Text style={styles.dockTitle} numberOfLines={1}>
                {showBigLot ? <Text style={styles.bigLot}>Lot {lot.lot_number}</Text> : null}
                {lotLabel(lot)}{lot.title} · {money(lot.current_price)}
              </Text>
            ) : null}
            {stream?.sequential && lot?.lot_number && !lotIsLive ? (
              <Text style={styles.nextLotLine}>Waiting for you to start this lot</Text>
            ) : null}
            {sold && lot?.status === 'sold' ? (
              <Text style={styles.dockSold}>
                🎉 Sold to {bids[0]?.user ?? 'the high bidder'} for {money(lot.current_price)}
              </Text>
            ) : null}
            <View style={styles.dockRow}>
              <Pressable
                style={styles.pinBtn}
                onPress={() => {
                  if (!lot) return;
                  if (lot.listing_type === 'giveaway') {
                    if (gwState !== 'running' && gwState !== 'drawn') void startGiveaway(lot.id);
                  } else {
                    pinLot(lot, durationSel);
                  }
                }}
              >
                <Text style={styles.pinBtnText}>
                  {lot?.listing_type === 'giveaway'
                    ? gwState === 'running'
                      ? `🎁 Giveaway running · ${gwCount} entered`
                      : gwState === 'drawn'
                        ? '🎁 Winner drawn'
                        : `🎁 Start giveaway · ${gwDuration}s`
                    : lotIsLive
                      ? `↻ Restart${lot.lot_number ? ` Lot ${lot.lot_number}` : ''} · ${selSecs}s`
                      : lot.lot_number
                        ? `▶ Start Lot ${lot.lot_number} auction · ${selSecs}s`
                        : `▶ Start · ${selSecs}s`}
                </Text>
              </Pressable>
              <Pressable style={styles.endBtn} onPress={endShow}>
                <Text style={styles.endBtnText}>⏹ End Show</Text>
              </Pressable>
            </View>
            {lot && lot.status !== 'sold' && lot.status !== 'unsold' && lot.status !== 'cancelled' ? (
              <View style={styles.dockRow}>
                {lotIsLive ? (
                  <Pressable style={styles.endBtn} onPress={() => void closeLotNow()}>
                    <Text style={styles.endBtnText}>Close now</Text>
                  </Pressable>
                ) : null}
                <Pressable style={styles.ghostBtnDark} onPress={() => void skipLot()}>
                  <Text style={styles.ghostBtnDarkText}>Skip item</Text>
                </Pressable>
                {isRecorded ? (
                  <Pressable style={styles.ghostBtnDark} onPress={() => void toggleVideoPause()}>
                    <Text style={styles.ghostBtnDarkText}>{stream?.video_paused ? '▶ Resume video' : '⏸ Pause video'}</Text>
                  </Pressable>
                ) : null}
                {stream?.sequential ? (
                  <Pressable style={styles.ghostBtnDark} onPress={() => void appendLots()}>
                    <Text style={styles.ghostBtnDarkText}>＋10 lots</Text>
                  </Pressable>
                ) : null}
              </View>
            ) : null}
            <View style={styles.customRow}>
              <TextInput
                ref={lotTitleRef}
                style={styles.dockInput}
                value={newLotTitle}
                onChangeText={setNewLotTitle}
                placeholder="New lot title"
                placeholderTextColor={C.muted}
                editable={!addingLot}
              />
              <TextInput
                style={[styles.dockInput, styles.dockInputSmall]}
                keyboardType="numeric"
                value={newLotPrice}
                onChangeText={setNewLotPrice}
                placeholder="£"
                placeholderTextColor={C.muted}
                editable={!addingLot}
              />
              <Pressable
                style={[styles.ghostBtnDark, addingLot && styles.bidBtnDisabled]}
                onPress={addLot}
                disabled={addingLot}
              >
                <Text style={styles.ghostBtnDarkText}>
                  {addingLot ? (addSlow ? 'Adding... please wait' : 'Adding...') : '＋ Add'}
                </Text>
              </Pressable>
            </View>
            {showAddAnother ? (
              <Pressable
                style={styles.addAnotherBtn}
                onPress={() => {
                  setShowAddAnother(false);
                  lotTitleRef.current?.focus();
                }}
              >
                <Text style={styles.addAnotherText}>＋ Add another</Text>
              </Pressable>
            ) : null}

            <View style={styles.simRow}>
              <Text style={styles.simLabel}>🎭 Simulate viewers/bids (local test mode)</Text>
              <Switch
                value={simOn}
                onValueChange={(v) => {
                  setSimOn(v);
                  if (v && simViewers === null) setSimViewers(liveViewers ?? stream.viewer_count ?? 0);
                }}
                trackColor={{ true: C.yellow }}
              />
            </View>

            {lot?.buy_now_price ? (
              flashActiveFor(lot) ? (
                <View style={styles.flashBox}>
                  <Text style={styles.flashText}>
                    ⚡ Flash {money(lot.flash_price!)} · ends in {Math.max(0, Math.ceil((Date.parse(lot.flash_ends_at!) - nowTick) / 1000))}s
                  </Text>
                  <Pressable style={styles.ghostBtnDark} onPress={stopFlash}>
                    <Text style={styles.ghostBtnDarkText}>Stop flash sale</Text>
                  </Pressable>
                </View>
              ) : (
                <View style={styles.flashBox}>
                  <TextInput
                    style={styles.dockInput}
                    keyboardType="numeric"
                    placeholder={`Flash £ (now ${money(lot.buy_now_price)})`}
                    placeholderTextColor={C.muted}
                    value={flashPriceInput}
                    onChangeText={setFlashPriceInput}
                  />
                  <View style={styles.durationRow}>
                    {[60, 300, 600].map((s) => (
                      <Pressable
                        key={s}
                        style={[styles.durationChip, flashDurSel === s && styles.durationChipActive]}
                        onPress={() => setFlashDurSel(s)}
                      >
                        <Text style={[styles.durationChipText, flashDurSel === s && styles.durationChipTextActive]}>{s / 60}m</Text>
                      </Pressable>
                    ))}
                    <Pressable style={styles.flashStartBtn} onPress={startFlash}>
                      <Text style={styles.flashStartText}>Start flash</Text>
                    </Pressable>
                  </View>
                </View>
              )
            ) : null}

            {lot?.listing_type === 'giveaway' ? (
              gwState === 'running' ? (
                <View>
                  <Text style={styles.nextLotLine}>
                    🎁 Giveaway running · {gwCount} entered
                    {gwRemaining != null ? ` · ${gwRemaining}s left` : ''}
                  </Text>
                  <View style={styles.dockRow}>
                    <Pressable
                      style={styles.flashStartBtn}
                      onPress={() => void drawGiveawayNow(lot.id)}
                      disabled={gwBusy || gwCount === 0}
                    >
                      <Text style={styles.flashStartText}>
                        {gwCount === 0 ? '🎁 Waiting for entries…' : '🎁 Draw winner'}
                      </Text>
                    </Pressable>
                    <Pressable
                      style={styles.endBtn}
                      onPress={() => void cancelGiveaway(lot.id)}
                      disabled={gwBusy}
                    >
                      <Text style={styles.endBtnText}>Cancel giveaway</Text>
                    </Pressable>
                  </View>
                </View>
              ) : gwState === 'drawn' ? (
                <Text style={styles.dockSold}>
                  🎁 Winner: {gwWinnerName ? `@${gwWinnerName}` : 'drawn'}
                </Text>
              ) : (
                <Pressable
                  style={styles.flashStartBtn}
                  onPress={() => void startGiveaway(lot.id)}
                  disabled={gwBusy}
                >
                  <Text style={styles.flashStartText}>🎁 Start giveaway · {gwDuration}s</Text>
                </Pressable>
              )
            ) : null}

            {offers.filter((o) => o.product_id === lot?.id && o.status === 'pending').map((o) => (
              <View key={o.id} style={styles.offerRow}>
                <Text style={styles.offerText} numberOfLines={1}>
                  💬 {o.buyer_username || o.username || `user-${o.buyer_id}`} offers {money(o.amount)}
                </Text>
                <Pressable style={styles.offerAccept} onPress={() => decideOffer(o.id, true)}>
                  <Text style={styles.offerAcceptText}>Accept</Text>
                </Pressable>
                <Pressable style={styles.offerDecline} onPress={() => decideOffer(o.id, false)}>
                  <Text style={styles.offerDeclineText}>Decline</Text>
                </Pressable>
              </View>
            ))}
          </View>
        ) : (
          <View style={styles.dock}>
            {!isOwner && !sold && lotIsLive ? (
              iAmWinning ? (
                <View style={[styles.stateBanner, styles.stateWin]}>
                  <Text style={styles.stateText}>🏆 You&apos;re winning</Text>
                </View>
              ) : showOutbid ? (
                <View style={[styles.stateBanner, styles.stateOut]}>
                  <Text style={styles.stateText}>⚠️ You&apos;ve been outbid</Text>
                  <Pressable
                    style={styles.stateBtn}
                    onPress={() => {
                      setCustomBid(String(minBid));
                      bidInputRef.current?.focus();
                    }}
                  >
                    <Text style={styles.stateBtnText}>Bid again</Text>
                  </Pressable>
                </View>
              ) : null
            ) : null}
            {lot ? (
              <>
                <View style={styles.dockHead}>
                  <View style={{ flex: 1, minWidth: 0 }}>
                    {showBigLot ? <Text style={styles.bigLot}>Lot {lot.lot_number}</Text> : null}
                    <Text style={styles.dockTitle} numberOfLines={1}>{lotLabel(lot)}{lot.title}</Text>
                    <Pressable
                      onPress={() => {
                        setBidsTitle('Bid history');
                        setBidsOpen(true);
                      }}
                    >
                      <Text style={styles.dockBid}>
                        {sold
                          ? lot.status === 'sold'
                            ? 'SOLD'
                            : 'ENDED'
                          : lot.listing_type === 'giveaway'
                            ? '🎁 Giveaway · Free entry'
                            : `Bid ${money(lot.current_price)}`}
                        {bids[0] ? ` · ${bids[0].user}` : ''} ▾
                      </Text>
                    </Pressable>
                    {flashActiveFor(lot) ? (
                      <Text style={styles.flashLine}>
                        ⚡ Flash {money(lot.flash_price!)} (was {money(lot.buy_now_price || lot.current_price)}) · {Math.max(0, Math.ceil((Date.parse(lot.flash_ends_at!) - nowTick) / 1000))}s left
                      </Text>
                    ) : null}
                  </View>
                  <Text style={[styles.dockTimer, !sold && remaining !== null && remaining <= 10 && styles.dockTimerUrgent]}>
                    {sold ? (lot.status === 'sold' ? 'SOLD' : 'ENDED') : remaining !== null ? fmtTime(Math.ceil(remaining)) : lot.status.toUpperCase()}
                  </Text>
                </View>
                {!sold && nextLot ? (
                  <Text style={styles.nextLotLine} numberOfLines={1}>
                    Next: {lotLabel(nextLot)}{nextLot.title}
                  </Text>
                ) : null}
                {!isOwner && !sold && !lotIsLive && stream?.sequential && lot?.lot_number ? (
                  <Text style={styles.nextLotLine}>Seller will start this lot soon</Text>
                ) : null}
                {lot.listing_type === 'giveaway' && gwState === 'drawn' ? (
                  <Text style={styles.dockSold}>
                    {gwWinnerIsMe
                      ? '🎉 You won this giveaway! Check your orders to confirm delivery.'
                      : `🎁 Winner: ${gwWinnerName ? `@${gwWinnerName}` : 'drawn'} — thanks for entering!`}
                  </Text>
                ) : !sold && lot.listing_type === 'giveaway' && gwState === 'running' ? (
                  gwEntered ? (
                    <Text style={styles.dockSold}>
                      🎁 You’re in! Good luck · {gwCount} entered
                      {gwRemaining != null ? ` · ${gwRemaining}s left` : ''}
                    </Text>
                  ) : (
                    <Pressable
                      style={styles.flashStartBtn}
                      onPress={() => void enterGiveaway(lot.id)}
                      disabled={gwBusy}
                    >
                      <Text style={styles.flashStartText}>
                        🎁 Giveaway — Enter free · {gwCount} entered
                        {gwRemaining != null ? ` · ${gwRemaining}s` : ''}
                      </Text>
                    </Pressable>
                  )
                ) : !sold && lot.listing_type === 'giveaway' ? (
                  <Text style={styles.nextLotLine}>
                    🎁 Giveaway starts soon — free entry when the seller starts it
                  </Text>
                ) : sold ? (
                  <Text style={styles.dockSold}>
                    {lot.status === 'sold'
                      ? iWon
                        ? `🎉 You won this item for ${money(lot.current_price)}!`
                        : `🎉 Sold to ${bids[0]?.user ?? 'the high bidder'} for ${money(lot.current_price)}`
                      : 'Auction ended — no winning bid.'}
                  </Text>
                ) : lotIsLive ? (
                  <>
                    <View style={styles.quickRow}>
                      {[1, 5, 10].map((d) => (
                        <Pressable
                          key={d}
                          style={[styles.quickChip, iAmWinning && styles.bidBtnDisabled]}
                          disabled={iAmWinning}
                          onPress={() => setCustomBid(String(minBid + d))}
                        >
                          <Text style={styles.quickChipText}>+£{d}</Text>
                        </Pressable>
                      ))}
                      <Text style={styles.quickHint}>Quick bid</Text>
                    </View>
                    <View style={styles.dockRow}>
                      <Pressable
                        style={[styles.bidBtn, iAmWinning && styles.bidBtnDisabled]}
                        disabled={iAmWinning}
                        onPress={handleBid}
                      >
                        <Text style={styles.bidBtnText}>{iAmWinning ? '🏆 Winning' : !isBuyerReady ? 'Set up to bid' : `Bid ${money(minBid)}`}</Text>
                      </Pressable>
                      <TextInput
                        ref={bidInputRef}
                        style={[styles.dockInput, iAmWinning && styles.bidBtnDisabled]}
                        editable={!iAmWinning}
                        keyboardType="numeric"
                        placeholder={`£${minBid}+`}
                        placeholderTextColor={C.muted}
                        value={customBid}
                        onChangeText={setCustomBid}
                        returnKeyType="go"
                        onSubmitEditing={handleBid}
                      />
                      <Pressable
                        style={[styles.ghostBtnDark, iAmWinning && styles.bidBtnDisabled]}
                        disabled={iAmWinning}
                        onPress={handleBid}
                      >
                        <Text style={styles.ghostBtnDarkText}>{!isBuyerReady ? 'Set up to bid' : 'Place bid'}</Text>
                      </Pressable>
                    </View>
                    {lot.buy_now_price ? (
                      <Pressable style={styles.buyBtn} onPress={() => void buyProduct(lot)}>
                        <Text style={styles.buyBtnText}>{!isBuyerReady ? 'Set up to bid' : `Buy Now · ${money(buyPriceFor(lot))}`}</Text>
                      </Pressable>
                    ) : null}
                    {lot.accept_offers && lot.buy_now_price ? (
                      <View style={styles.customRow}>
                        <TextInput
                          style={styles.dockInput}
                          keyboardType="numeric"
                          placeholder={`Offer under ${money(buyPriceFor(lot))}`}
                          placeholderTextColor={C.muted}
                          value={offerAmt}
                          onChangeText={setOfferAmt}
                          returnKeyType="go"
                          onSubmitEditing={makeOffer}
                        />
                        <Pressable style={styles.ghostBtnDark} onPress={makeOffer}>
                          <Text style={styles.ghostBtnDarkText}>Make Offer</Text>
                        </Pressable>
                      </View>
                    ) : null}
                  </>
                ) : (
                  <Text style={styles.dockWaiting}>Waiting for the seller to start this auction…</Text>
                )}
              </>
            ) : (
              <Text style={styles.dockWaiting}>Waiting for the seller to queue the first lot…</Text>
            )}
          </View>
        )}

        <View style={styles.chatRow}>
          <TextInput
            style={styles.chatInput}
            placeholder={user ? 'Say something...' : 'Log in to chat'}
            placeholderTextColor={C.muted}
            value={chatText}
            onChangeText={setChatText}
            onSubmitEditing={sendChat}
            returnKeyType="send"
          />
          <Pressable style={styles.reactBtn} onPress={() => sendReaction('🔥')}>
            <Text style={{ fontSize: 20 }}>🔥</Text>
          </Pressable>
        </View>
      </View>

      {/* Notes sheet (seller notes for the current lot) */}
      <Modal visible={notesOpen} transparent animationType="slide" onRequestClose={() => setNotesOpen(false)}>
        <Pressable style={styles.sheetOverlay} onPress={() => setNotesOpen(false)} />
        <View style={[styles.sheet, { paddingBottom: Math.max(28, insets.bottom + 22) }]}>
          <View style={styles.sheetHead}>
            <Text style={styles.sheetTitle}>🗒️ Seller notes</Text>
            <View style={{ flex: 1 }} />
            <Pressable onPress={() => setNotesOpen(false)} hitSlop={10}>
              <Text style={styles.sheetClose}>✕</Text>
            </Pressable>
          </View>
          <Text style={styles.sellerSub}>{lot?.title || stream.title}</Text>
          {isOwner ? (
            <>
              <TextInput
                style={styles.reportInput}
                value={noteText}
                onChangeText={setNoteText}
                placeholder="Note for buyers about this lot (condition, shipping, extras…)"
                placeholderTextColor={C.muted}
                multiline
              />
              <Pressable
                style={styles.sheetPrimary}
                onPress={() => {
                  setNoteOverride(noteText);
                  setNotesOpen(false);
                  setNotice('Seller note saved for this lot.');
                }}
              >
                <Text style={styles.sheetPrimaryText}>Save note</Text>
              </Pressable>
            </>
          ) : (
            <Text style={styles.notesBody}>{noteOverride || lot?.description || lot?.condition || 'No notes for this lot yet.'}</Text>
          )}
        </View>
      </Modal>

      {/* Seller sheet (buyer view of the seller) */}
      <Modal visible={sheetOpen} transparent animationType="slide" onRequestClose={() => setSheetOpen(false)}>
        <Pressable style={styles.sheetOverlay} onPress={() => setSheetOpen(false)} />
        <View style={[styles.sheet, { paddingBottom: Math.max(28, insets.bottom + 22) }]}>
          <View style={styles.sheetHead}>
            <View style={[styles.sellerAvatar, { backgroundColor: colorFor(stream.seller_id) }]}>
              <Text style={styles.sellerAvatarText}>{sName.slice(0, 1)}</Text>
            </View>
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text style={styles.sellerName} numberOfLines={1}>{sName}</Text>
              <Text style={styles.sellerSub} numberOfLines={1}>
                {stream.seller_username ? `@${stream.seller_username}` : 'Seller'}
                {tips > 0 ? ` · 💸 ${tips} tip${tips === 1 ? '' : 's'}` : ''}
              </Text>
            </View>
            <Pressable onPress={() => setSheetOpen(false)} hitSlop={10}>
              <Text style={styles.sheetClose}>✕</Text>
            </Pressable>
          </View>

          <Pressable
            style={[styles.sheetPrimary, followingSeller && styles.sheetPrimaryOn]}
            onPress={() => void toggleFollowSeller()}
          >
            <Text style={[styles.sheetPrimaryText, followingSeller && { color: C.yellow }]}>
              {followingSeller ? '✓ Following' : '＋ Follow'}
            </Text>
          </Pressable>

          <Pressable
            style={styles.sheetRow}
            onPress={() => {
              setTips((t) => t + 1);
              setNotice(`💸 You tipped ${sName} — thank you!`);
              setSheetOpen(false);
            }}
          >
            <Text style={styles.sheetRowText}>💵 Tip or Boost</Text>
            <Text style={styles.sheetRowArrow}>›</Text>
          </Pressable>
          <Pressable
            style={styles.sheetRow}
            onPress={() => {
              setSheetOpen(false);
              openShopSelf();
            }}
          >
            <Text style={styles.sheetRowText}>👤 View Profile</Text>
            <Text style={styles.sheetRowArrow}>›</Text>
          </Pressable>
          <Pressable
            style={styles.sheetRow}
            onPress={() => {
              setSheetOpen(false);
              if (!user) {
                router.push('/account' as Href);
                return;
              }
              router.push({
                pathname: '/chat/[userId]',
                params: { userId: String(stream.seller_id), username: stream.seller_username || '', name: sName },
              } as Href);
            }}
          >
            <Text style={styles.sheetRowText}>💬 Message</Text>
            <Text style={styles.sheetRowArrow}>›</Text>
          </Pressable>
          <Pressable
            style={styles.sheetRow}
            onPress={() => {
              setChatText(`@${stream.seller_username || sName} `);
              setSheetOpen(false);
            }}
          >
            <Text style={styles.sheetRowText}>💭 Mention in Chat</Text>
            <Text style={styles.sheetRowArrow}>›</Text>
          </Pressable>
          <Pressable style={styles.sheetRow} onPress={() => void blockSeller()}>
            <Text style={styles.sheetRowText}>🚫 Block</Text>
            <Text style={styles.sheetRowArrow}>›</Text>
          </Pressable>
          {reportOpen ? (
            <View style={styles.reportBox}>
              <TextInput
                style={styles.reportInput}
                value={reportText}
                onChangeText={setReportText}
                placeholder="What happened? (only our team sees this)"
                placeholderTextColor={C.muted}
                multiline
              />
              <View style={styles.customRow}>
                <Pressable style={styles.ghostBtn} onPress={() => setReportOpen(false)}>
                  <Text style={styles.ghostBtnText}>Cancel</Text>
                </Pressable>
                <Pressable style={styles.sendBtn} onPress={() => void sendReport()}>
                  <Text style={styles.sendText}>Send report</Text>
                </Pressable>
              </View>
            </View>
          ) : (
            <Pressable style={styles.sheetRow} onPress={() => setReportOpen(true)}>
              <Text style={styles.sheetRowText}>⚠️ Report</Text>
              <Text style={styles.sheetRowArrow}>›</Text>
            </Pressable>
          )}
        </View>
      </Modal>

      {/* Lots / Shop sheet */}
      <Modal visible={lotsOpen} transparent animationType="slide" onRequestClose={() => setLotsOpen(false)}>
        <Pressable style={styles.sheetOverlay} onPress={() => setLotsOpen(false)} />
        <View style={[styles.sheet, { paddingBottom: Math.max(28, insets.bottom + 22) }]}>
          <View style={styles.sheetHead}>
            <Text style={styles.sheetTitle}>🛍️ Shop · {products.length} lots</Text>
            <View style={{ flex: 1 }} />
            <Pressable onPress={() => setLotsOpen(false)} hitSlop={10}>
              <Text style={styles.sheetClose}>✕</Text>
            </Pressable>
          </View>
          <ScrollView style={styles.lotsList}>
            {products.map((p, i) => (
              <View key={p.id} style={styles.lotRow}>
                <View style={[styles.lotThumb, { backgroundColor: colorFor(p.id) }]}>
                  <Text style={{ fontSize: 22 }}>{emojiFor(p.category, p.title)}</Text>
                </View>
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text style={styles.lotRowTitle} numberOfLines={1}>{lotLabel(p)}{p.title}</Text>
                  <Text style={styles.sellerSub}>
                    {p.status.toUpperCase()} · {money(p.current_price)}
                    {p.buy_now_price ? ` · Buy ${money(p.buy_now_price)}` : ''}
                  </Text>
                </View>
                <Pressable
                  style={styles.lotJumpBtn}
                  onPress={() => {
                    setLotIndex(i);
                    setLotsOpen(false);
                  }}
                >
                  <Text style={styles.lotJumpText}>{i === lotIndex ? 'On stage' : 'View'}</Text>
                </Pressable>
                {isOwner ? (
                  <Pressable style={styles.lotPinBtn} onPress={() => pinLot(p, durationSel)}>
                    <Text style={styles.lotPinText}>▶ Pin</Text>
                  </Pressable>
                ) : p.buy_now_price && p.status !== 'sold' ? (
                  <Pressable style={styles.lotPinBtn} onPress={() => void buyProduct(p)}>
                    <Text style={styles.lotPinText}>Buy</Text>
                  </Pressable>
                ) : null}
              </View>
            ))}
            {products.length === 0 ? <Text style={styles.sellerSub}>No lots queued yet.</Text> : null}
          </ScrollView>
        </View>
      </Modal>

      {/* Bid history sheet */}
      <Modal visible={bidsOpen} transparent animationType="slide" onRequestClose={() => setBidsOpen(false)}>
        <Pressable style={styles.sheetOverlay} onPress={() => setBidsOpen(false)} />
        <View style={[styles.sheet, { paddingBottom: Math.max(28, insets.bottom + 22) }]}>
          <View style={styles.sheetHead}>
            <Text style={styles.sheetTitle}>{bidsTitle}</Text>
            <View style={{ flex: 1 }} />
            <Pressable onPress={() => setBidsOpen(false)} hitSlop={10}>
              <Text style={styles.sheetClose}>✕</Text>
            </Pressable>
          </View>
          {bidsTitle === 'Top supporters' ? (
            topSupporters.length ? (
              topSupporters.map(([user, amt], i) => (
                <View key={user} style={[styles.bidRow, i === 0 && styles.bidRowTop]}>
                  <Text style={styles.bidUser}>{i + 1}. {user}</Text>
                  <Text style={styles.bidAmt}>{money(amt)}</Text>
                </View>
              ))
            ) : (
              <Text style={styles.sellerSub}>No bids yet — top supporters appear here.</Text>
            )
          ) : bids.length ? (
            bids.map((b, i) => (
              <View key={i} style={[styles.bidRow, i === 0 && styles.bidRowTop]}>
                <Text style={styles.bidUser}>{b.user}</Text>
                <Text style={styles.bidAmt}>{money(b.amount)}</Text>
              </View>
            ))
          ) : (
            <Text style={styles.sellerSub}>No bids yet — be the first.</Text>
          )}
        </View>
      </Modal>

      <BuyerSetupSheet
        visible={setupOpen}
        readiness={readiness}
        highlight={setupHighlight}
        onClose={() => {
          setSetupOpen(false);
          setSetupHighlight(null);
        }}
        onReady={() => {
          setReadiness({ hasAddress: true, hasPayment: true });
          setAddrOk(true);
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, backgroundColor: '#000000' },
  center: { flex: 1, backgroundColor: '#000000', alignItems: 'center', justifyContent: 'center', padding: 20, gap: 10 },
  loadingText: { color: '#ffffff', fontWeight: '700' },
  emptyText: { color: '#ffffff', fontWeight: '800', fontSize: 17, textAlign: 'center' },
  stageFill: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: '#1a1a1a' },
  stageShade: { position: 'absolute', left: 0, right: 0, bottom: 0, height: '46%', backgroundColor: 'rgba(0,0,0,0.30)' },
  recordedPill: {
    position: 'absolute', left: 12, zIndex: 5,
    backgroundColor: C.yellow, borderRadius: 999, paddingHorizontal: 12, paddingVertical: 6,
  },
  recordedPillText: { color: C.text, fontSize: 12, fontWeight: '800' },
  stageVideoFill: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 },
  stageImageFill: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, width: '100%', height: '100%' },
  stageEmojiWrap: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, alignItems: 'center', justifyContent: 'center' },
  stageEmoji: { fontSize: 110 },
  topBar: { position: 'absolute', top: 0, left: 0, right: 0, flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 12, paddingTop: 44, paddingBottom: 10 },
  circleBtn: { width: 38, height: 38, borderRadius: 19, backgroundColor: 'rgba(255,255,255,0.92)', alignItems: 'center', justifyContent: 'center' },
  circleBtnText: { color: C.text, fontSize: 22, fontWeight: '800', lineHeight: 24 },
  sellerPress: { flexDirection: 'row', alignItems: 'center', gap: 9, flexShrink: 1, backgroundColor: 'rgba(255,255,255,0.92)', borderRadius: 999, paddingLeft: 4, paddingRight: 12, paddingVertical: 4 },
  sellerAvatar: { width: 42, height: 42, borderRadius: 21, alignItems: 'center', justifyContent: 'center' },
  sellerAvatarText: { color: '#fff', fontWeight: '900', fontSize: 17 },
  sellerNameTop: { color: C.text, fontWeight: '800', fontSize: 15 },
  sellerSubTop: { color: C.muted, fontSize: 12 },
  sellerName: { color: C.text, fontWeight: '800', fontSize: 16 },
  sellerSub: { color: C.muted, fontSize: 12 },
  followPill: { backgroundColor: C.yellow, borderRadius: 999, paddingHorizontal: 16, paddingVertical: 8 },
  followPillOn: { backgroundColor: 'rgba(0,0,0,0.55)', borderWidth: 1.5, borderColor: C.yellow },
  followPillText: { color: C.text, fontWeight: '800', fontSize: 13 },
  viewersPill: { backgroundColor: 'rgba(0,0,0,0.5)', borderRadius: 999, paddingHorizontal: 11, paddingVertical: 6 },
  viewersText: { color: '#ffffff', fontWeight: '800', fontSize: 12 },
  waitingCard: {
    position: 'absolute', top: 108, left: 16, right: 84, backgroundColor: 'rgba(20,20,20,0.92)',
    borderRadius: 22, padding: 18, alignItems: 'center', gap: 4,
  },
  waitingSmall: { color: '#bbbbbb', fontSize: 13 },
  waitingTitle: { color: '#ffffff', fontSize: 24, fontWeight: '900', marginBottom: 10 },
  shareBtn: { backgroundColor: C.yellow, borderRadius: 999, paddingVertical: 13, paddingHorizontal: 28, alignSelf: 'stretch', alignItems: 'center' },
  shareBtnText: { color: C.text, fontWeight: '900', fontSize: 15 },
  rail: { position: 'absolute', right: 10, bottom: 210, alignItems: 'center', gap: 14 },
  railBtn: { alignItems: 'center', gap: 2, width: 56 },
  railIcon: { color: '#ffffff', fontSize: 22, fontWeight: '900', textAlign: 'center' },
  railLabel: { color: '#ffffff', fontSize: 10, fontWeight: '700' },
  shopThumb: { alignItems: 'center', gap: 3, width: 58, height: 58, borderRadius: 14, backgroundColor: 'rgba(255,255,255,0.92)', justifyContent: 'center', overflow: 'hidden' },
  shopThumbImg: { width: '100%', height: 38 },
  bottomOverlay: { position: 'absolute', left: 0, right: 0, bottom: 0, backgroundColor: C.card, borderTopLeftRadius: 20, borderTopRightRadius: 20, paddingHorizontal: 14, paddingTop: 12, paddingBottom: 16, gap: 8, shadowColor: '#282527', shadowOpacity: 0.14, shadowRadius: 24, shadowOffset: { width: 0, height: -8 }, elevation: 14 },
  noticeDark: { color: C.text, backgroundColor: C.yellow, borderRadius: 10, padding: 9, fontWeight: '700', overflow: 'hidden' },
  toastWrap: { position: 'absolute', left: 0, right: 0, alignItems: 'center', zIndex: 50 },
  toast: { borderRadius: 999, paddingHorizontal: 16, paddingVertical: 10, maxWidth: '88%' },
  toastSuccess: { backgroundColor: '#15803D' },
  toastError: { backgroundColor: '#D92D20' },
  toastText: { color: '#fff', fontSize: 14, fontWeight: '700', textAlign: 'center' },
  addAnotherBtn: { alignSelf: 'flex-start', paddingVertical: 8, paddingHorizontal: 4, marginTop: 2 },
  addAnotherText: { color: C.yellow, fontWeight: '800', fontSize: 14 },
  miniChat: { gap: 2, maxWidth: '78%' },
  miniChatLine: { color: C.text, fontSize: 13, backgroundColor: C.input, borderRadius: 8, paddingHorizontal: 8, paddingVertical: 3, overflow: 'hidden' },
  miniChatSys: { color: C.muted, fontStyle: 'italic' },
  miniChatBid: { color: C.green, backgroundColor: '#E7F4EE', fontWeight: '700' },
  miniChatHost: { backgroundColor: '#FFF8CC', borderWidth: 1, borderColor: C.yellow },
  miniChatHostUser: { color: C.heading },
  miniChatUser: { color: C.text, fontWeight: '800' },
  dock: { backgroundColor: 'transparent', padding: 0, gap: 10 },
  stateBanner: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8, borderRadius: 12, paddingHorizontal: 12, paddingVertical: 8 },
  stateWin: { backgroundColor: '#E7F4EE' },
  stateOut: { backgroundColor: '#FDECEC' },
  stateText: { color: C.text, fontWeight: '800', fontSize: 13, flexShrink: 1 },
  stateBtn: { backgroundColor: C.yellow, borderRadius: 999, paddingHorizontal: 12, paddingVertical: 6 },
  stateBtnText: { color: C.onYellow, fontWeight: '800', fontSize: 12 },
  quickRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  quickChip: { backgroundColor: C.input, borderRadius: 999, paddingHorizontal: 12, paddingVertical: 6 },
  quickChipText: { color: C.text, fontWeight: '800', fontSize: 12 },
  quickHint: { color: C.muted, fontSize: 11, fontWeight: '600', marginLeft: 2 },
  dockHead: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start', gap: 10 },
  nextLotLine: { color: C.muted, fontSize: 12, fontWeight: '600', marginTop: 2 },
  bigLot: { color: C.text, fontSize: 26, fontWeight: '900', marginBottom: 2 },
  dockTitle: { color: C.text, fontWeight: '800', fontSize: 15 },
  dockBid: { color: C.text, fontWeight: '900', fontSize: 22, marginTop: 2 },
  dockTimer: { color: C.text, backgroundColor: C.input, borderRadius: 999, paddingHorizontal: 12, paddingVertical: 6, fontWeight: '900', fontSize: 14, overflow: 'hidden' },
  dockTimerUrgent: { color: C.urgent, backgroundColor: '#FDE7D6' },
  dockSold: { color: C.green, fontWeight: '800' },
  winBanner: { position: 'absolute', top: '28%', left: 0, right: 0, alignItems: 'center' },
  winAvatar: { width: 88, height: 88, borderRadius: 44, backgroundColor: 'rgba(20,20,20,0.92)', borderWidth: 2, borderColor: 'rgba(255,255,255,0.85)', alignItems: 'center', justifyContent: 'center', marginBottom: 14 },
  winAvatarText: { color: '#ffffff', fontSize: 44, fontWeight: '800' },
  winName: { color: C.yellow, fontSize: 30, fontWeight: '900', textAlign: 'center', paddingHorizontal: 16, textShadowColor: 'rgba(0,0,0,0.55)', textShadowOffset: { width: 0, height: 2 }, textShadowRadius: 6 },
  winTitle: { color: '#ffffff', fontSize: 22, fontWeight: '800', marginTop: 2, textAlign: 'center', textShadowColor: 'rgba(0,0,0,0.55)', textShadowOffset: { width: 0, height: 2 }, textShadowRadius: 6 },
  dockWaiting: { color: C.muted, fontWeight: '600' },
  dockRow: { flexDirection: 'row', gap: 8, alignItems: 'stretch' },
  bidBtn: { backgroundColor: C.yellow, borderRadius: 999, paddingHorizontal: 22, justifyContent: 'center', paddingVertical: 12 },
  bidBtnText: { color: C.text, fontWeight: '900', fontSize: 15 },
  bidBtnDisabled: { opacity: 0.45 },
  buyBtn: { backgroundColor: C.yellow, borderWidth: 1.5, borderColor: C.yellow, borderRadius: 999, paddingVertical: 11, alignItems: 'center' },
  buyBtnText: { color: C.onYellow, fontWeight: '800' },
  dockInput: { flex: 1, backgroundColor: C.input, borderRadius: 999, paddingHorizontal: 14, paddingVertical: 11, color: C.text },
  dockInputSmall: { flex: 0, width: 64 },
  ghostBtnDark: { borderWidth: 1.5, borderColor: C.border, borderRadius: 999, paddingHorizontal: 16, justifyContent: 'center' },
  ghostBtnDarkText: { color: C.text, fontWeight: '700' },
  durationRow: { flexDirection: 'row', gap: 8, alignItems: 'center' },
  durationChip: { backgroundColor: C.input, borderRadius: 999, paddingHorizontal: 14, paddingVertical: 7 },
  durationChipActive: { backgroundColor: C.yellow },
  durationChipText: { color: C.text, fontWeight: '700', fontSize: 13 },
  durationChipTextActive: { color: C.onYellow },
  pinBtn: { flex: 1, backgroundColor: C.yellow, borderRadius: 999, paddingVertical: 12, alignItems: 'center' },
  pinBtnText: { color: C.text, fontWeight: '900', fontSize: 14 },
  endBtn: { borderWidth: 1.5, borderColor: C.border, borderRadius: 999, paddingHorizontal: 16, justifyContent: 'center' },
  endBtnText: { color: C.error, fontWeight: '700' },
  chatRow: { flexDirection: 'row', gap: 8, alignItems: 'center', maxWidth: '82%' },
  chatInput: {
    flex: 1, backgroundColor: C.input, borderWidth: 1.5, borderColor: C.border,
    borderRadius: 999, paddingHorizontal: 16, paddingVertical: 11, color: C.text,
  },
  reactBtn: { width: 44, height: 44, borderRadius: 22, backgroundColor: C.card, borderWidth: 1.5, borderColor: C.border, alignItems: 'center', justifyContent: 'center' },
  reactionsRow: { flexDirection: 'row', gap: 2, maxWidth: '82%' },
  reactionBtn: { width: 36, height: 36, borderRadius: 18, backgroundColor: C.card, borderWidth: 1, borderColor: C.border, alignItems: 'center', justifyContent: 'center' },
  notesBody: { color: C.text, fontSize: 15, lineHeight: 21, marginTop: 8 },
  sheetOverlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.45)' },
  sheet: { backgroundColor: '#ffffff', borderTopLeftRadius: 24, borderTopRightRadius: 24, paddingHorizontal: 18, paddingTop: 18, paddingBottom: 28, maxHeight: '78%' },
  sheetHead: { flexDirection: 'row', alignItems: 'center', gap: 12, marginBottom: 16 },
  sheetTitle: { color: C.text, fontWeight: '800', fontSize: 17 },
  sheetClose: { color: C.text, fontSize: 18, fontWeight: '800', padding: 6 },
  sheetPrimary: { backgroundColor: C.yellow, borderRadius: 999, paddingVertical: 13, alignItems: 'center', marginBottom: 6 },
  sheetPrimaryOn: { backgroundColor: C.text },
  sheetPrimaryText: { color: C.text, fontWeight: '800', fontSize: 15 },
  sheetRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingVertical: 15, borderBottomWidth: 1, borderBottomColor: C.border },
  sheetRowText: { color: C.text, fontSize: 16, fontWeight: '600' },
  sheetRowArrow: { color: C.muted, fontSize: 18, fontWeight: '800' },
  reportBox: { paddingVertical: 10, gap: 8 },
  reportInput: { backgroundColor: C.input, borderColor: C.border, borderWidth: 1.5, borderRadius: 12, paddingHorizontal: 14, paddingVertical: 11, color: C.text, minHeight: 64, textAlignVertical: 'top' },
  customRow: { flexDirection: 'row', gap: 8, alignItems: 'stretch' },
  ghostBtn: { borderWidth: 1.5, borderColor: '#d9d9d9', borderRadius: 999, paddingHorizontal: 16, justifyContent: 'center' },
  ghostBtnText: { color: C.text, fontWeight: '700' },
  sendBtn: { backgroundColor: C.text, borderRadius: 999, paddingHorizontal: 18, justifyContent: 'center', paddingVertical: 10 },
  sendText: { color: '#fff', fontWeight: '800' },
  lotsList: { maxHeight: 420 },
  lotRow: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: C.border },
  lotThumb: { width: 48, height: 48, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  lotRowTitle: { color: C.text, fontWeight: '700', fontSize: 14 },
  lotJumpBtn: { backgroundColor: C.input, borderRadius: 999, paddingHorizontal: 12, paddingVertical: 8 },
  lotJumpText: { color: C.text, fontWeight: '800', fontSize: 12 },
  lotPinBtn: { backgroundColor: C.yellow, borderRadius: 999, paddingHorizontal: 12, paddingVertical: 8 },
  lotPinText: { color: C.text, fontWeight: '800', fontSize: 12 },
  bidRow: { flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 6, paddingHorizontal: 8, borderRadius: 8 },
  bidRowTop: { backgroundColor: C.yellow },
  bidUser: { color: C.text, fontWeight: '700' },
  bidAmt: { color: C.text, fontWeight: '800' },
  backBtn: { backgroundColor: C.yellow, borderRadius: 999, paddingHorizontal: 20, paddingVertical: 11 },
  backBtnText: { color: C.text, fontWeight: '800' },
  flashLine: { color: C.urgent, fontWeight: '800', fontSize: 13, marginTop: 3 },
  flashBox: { gap: 8 },
  flashText: { color: C.urgent, fontWeight: '800' },
  flashStartBtn: { backgroundColor: C.yellow, borderRadius: 999, paddingVertical: 11, paddingHorizontal: 18, alignItems: 'center', justifyContent: 'center' },
  flashStartText: { color: C.text, fontWeight: '900', fontSize: 14 },
  simRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 },
  simLabel: { color: C.text, fontWeight: '700', flex: 1 },
  camToggle: { borderWidth: 1.5, borderColor: C.border, borderRadius: 999, paddingVertical: 10, alignItems: 'center' },
  camToggleText: { color: C.text, fontWeight: '700', fontSize: 13 },
  offerRow: { flexDirection: 'row', alignItems: 'center', gap: 8, backgroundColor: C.input, borderRadius: 12, padding: 10 },
  offerText: { color: C.text, fontWeight: '700', flex: 1 },
  offerAccept: { backgroundColor: C.yellow, borderRadius: 999, paddingHorizontal: 14, paddingVertical: 8 },
  offerAcceptText: { color: C.onYellow, fontWeight: '800', fontSize: 12 },
  offerDecline: { borderWidth: 1.5, borderColor: C.border, borderRadius: 999, paddingHorizontal: 14, paddingVertical: 8 },
  offerDeclineText: { color: C.text, fontWeight: '700', fontSize: 12 },
});

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Image,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useLocalSearchParams, useRouter, type Href } from 'expo-router';
import { useVideoPlayer, VideoView } from 'expo-video';

import {
  AUCTION_SECONDS,
  C,
  ProductRaw,
  StreamRaw,
  User,
  apiJson,
  colorFor,
  emojiFor,
  fmtTime,
  loadSession,
  mediaSrc,
  money,
  wsBase,
} from '../../lib/api';

type ChatMsg = { user: string; text: string; sys?: boolean };
type BidRow = { user: string; amount: string };

/** Auto-playing product video for the current lot (expo-video, SDK 58). */
function LotVideo({ source }: { source: string }) {
  const player = useVideoPlayer(source, (p) => {
    p.loop = true;
    p.muted = true;
    p.play();
  });
  return <VideoView player={player} style={styles.stageVideo} contentFit="cover" nativeControls={false} />;
}

/** Lot visual: product video → product image → emoji tile. */
function LotVisual({ product }: { product: ProductRaw }) {
  const video = mediaSrc(product.video_url);
  const image = mediaSrc(product.image_url);
  if (video) return <LotVideo source={video} />;
  if (image) return <Image source={{ uri: image }} style={styles.stageImage} resizeMode="cover" />;
  return <Text style={styles.stageEmoji}>{emojiFor(product.category, product.title)}</Text>;
}

export default function RoomScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const streamId = Number(id);
  const router = useRouter();

  const [stream, setStream] = useState<StreamRaw | null>(null);
  const [products, setProducts] = useState<ProductRaw[]>([]);
  const [lotIndex, setLotIndex] = useState(0);
  const [bids, setBids] = useState<BidRow[]>([]);
  const [chat, setChat] = useState<ChatMsg[]>([
    { user: 'System', text: 'Connected to the live room.', sys: true },
  ]);
  const [chatText, setChatText] = useState('');
  const [customBid, setCustomBid] = useState('');
  const [user, setUser] = useState<User | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const [endsAtMs, setEndsAtMs] = useState<number | null>(null);
  const [remaining, setRemaining] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);

  const wsRef = useRef<WebSocket | null>(null);
  const userRef = useRef<User | null>(null);
  userRef.current = user;

  const lot = products[lotIndex];

  const loadBids = useCallback(
    async (productId: number, me: User | null) => {
      try {
        const rows = await apiJson<{ user_id: number; amount: string }[]>(
          `/products/${productId}/bids`,
        );
        setBids(
          rows.map((b) => ({
            user: me && b.user_id === me.id ? me.full_name || me.username : `user-${b.user_id}`,
            amount: b.amount,
          })),
        );
      } catch {
        setBids([]);
      }
    },
    [],
  );

  const loadRoom = useCallback(async () => {
    try {
      const { user: me, token: tok } = await loadSession();
      setUser(me);
      setToken(tok);
      const s = await apiJson<StreamRaw>(`/streams/${streamId}`);
      const ps = await apiJson<ProductRaw[]>(`/streams/${streamId}/products`);
      setStream(s);
      setProducts(ps);
      const firstLive = ps.findIndex((p) => p.status === 'live');
      const idx = firstLive >= 0 ? firstLive : 0;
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

  // Countdown ticker driven by server remaining_seconds values.
  useEffect(() => {
    if (endsAtMs === null) return;
    const tick = () => setRemaining(Math.max(0, (endsAtMs - Date.now()) / 1000));
    tick();
    const iv = setInterval(tick, 200);
    return () => clearInterval(iv);
  }, [endsAtMs]);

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
            username?: string;
            user_id?: number;
            text?: string;
            status?: string;
            winner_id?: number | null;
            detail?: string;
          };
          if (msg.type === 'error') {
            setNotice(msg.detail || 'Something went wrong');
            return;
          }
          if (msg.type === 'chat') {
            setChat((prev) => [...prev.slice(-60), { user: msg.username || `user-${msg.user_id}`, text: msg.text ?? '' }]);
            return;
          }
          if (typeof msg.remaining_seconds === 'number') {
            setEndsAtMs(Date.now() + msg.remaining_seconds * 1000);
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
                { user: msg.username || `user-${msg.user_id}`, amount: msg.amount ?? '0' },
                ...prev,
              ]);
            }
          }
          if (msg.type === 'auction_ended' || msg.type === 'auction:ended') {
            setEndsAtMs(null);
            setRemaining(0);
            setProducts((prev) => {
              const next = prev.map((p) =>
                p.id === msg.product_id
                  ? { ...p, status: msg.status ?? p.status, current_price: msg.amount ?? p.current_price }
                  : p,
              );
              const soldIdx = next.findIndex((p) => p.id === msg.product_id);
              const upcoming = next.findIndex((p, i) => i > soldIdx && p.status !== 'sold' && p.status !== 'unsold');
              if (upcoming >= 0) setLotIndex(upcoming);
              return next;
            });
            setChat((prev) => [
              ...prev.slice(-60),
              {
                user: 'System',
                text: msg.status === 'sold' ? `Sold for ${money(msg.amount ?? '0')}!` : 'Auction ended — no winning bid.',
                sys: true,
              },
            ]);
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
  }, [streamId, token]);

  const sendWs = (payload: unknown): boolean => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify(payload));
      return true;
    }
    return false;
  };

  const isOwner = !!user && !!stream && user.role === 'seller' && stream.seller_id === user.id;

  const placeBid = async (amount: number) => {
    if (!lot || !user || !token) return;
    setNotice('');
    if (sendWs({ type: 'place_bid', product_id: lot.id, amount: String(amount) })) return;
    try {
      await apiJson(`/products/${lot.id}/bids`, {
        method: 'POST',
        body: { amount: String(amount) },
        token,
      });
      await loadRoom();
    } catch (e) {
      setNotice(e instanceof Error ? e.message : 'Bid failed');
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
    if (!sendWs({ type: 'chat', text })) {
      setChat((prev) => [...prev.slice(-60), { user: user.full_name || user.username, text }]);
    }
    setChatText('');
  };

  if (loading) {
    return (
      <View style={styles.center}>
        <ActivityIndicator color={C.pink} size="large" />
      </View>
    );
  }
  if (!stream || !lot) {
    return (
      <View style={styles.center}>
        <Text style={styles.muted}>This room has no lots yet.</Text>
        {notice ? <Text style={styles.notice}>{notice}</Text> : null}
      </View>
    );
  }

  const sold = lot.status === 'sold' || lot.status === 'unsold';

  return (
    <View style={styles.flex}>
      <ScrollView contentContainerStyle={styles.content}>
        <View style={[styles.stage, { backgroundColor: colorFor(stream.id) }]}>
          <View style={styles.livePill}>
            <Text style={styles.livePillText}>{lot.status === 'live' ? '● LIVE' : lot.status.toUpperCase()}</Text>
          </View>
          <LotVisual key={lot.id} product={lot} />
          <Text style={styles.stageTitle}>{lot.title}</Text>
          <Text style={styles.stageDetail}>{lot.description || lot.condition}</Text>
        </View>

        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.lotChips}>
          {products.map((p, i) => (
            <Pressable
              key={p.id}
              onPress={() => setLotIndex(i)}
              style={[styles.lotChip, i === lotIndex && styles.lotChipActive]}
            >
              <Text style={styles.lotChipText}>
                {emojiFor(p.category, p.title)} {p.status === 'sold' ? 'Sold' : money(p.current_price)}
              </Text>
            </Pressable>
          ))}
        </ScrollView>

        <View style={styles.card}>
          <View style={styles.bidHead}>
            <View>
              <Text style={styles.mutedSmall}>Current bid</Text>
              <Text style={styles.bidAmount}>{money(lot.current_price)}</Text>
              <Text style={styles.mutedSmall}>
                {bids[0] ? `by ${bids[0].user}` : 'No bids yet — seller sets the starting price'}
              </Text>
            </View>
            <Text style={[styles.countdown, remaining !== null && remaining <= 10 && !sold && styles.countdownUrgent]}>
              {sold ? 'SOLD' : remaining !== null ? fmtTime(Math.ceil(remaining)) : lot.status.toUpperCase()}
            </Text>
          </View>

          {notice ? <Text style={styles.notice}>{notice}</Text> : null}
          {bids[0] && user && bids[0].user === (user.full_name || user.username) && !sold ? (
            <Text style={styles.winning}>🏆 You&apos;re the high bidder!</Text>
          ) : null}
          {sold ? (
            <Text style={styles.winning}>
              {lot.status === 'sold' ? `🎉 Sold to ${bids[0]?.user ?? 'the high bidder'} for ${money(lot.current_price)}` : 'Auction ended — no winning bid.'}
            </Text>
          ) : null}

          {isOwner && (
            <Pressable
              style={styles.pinBtn}
              onPress={() => {
                if (!sendWs({ type: 'pin_product', product_id: lot.id, duration_seconds: AUCTION_SECONDS })) {
                  setNotice('Live connection closed — reconnecting…');
                }
              }}
            >
              <Text style={styles.pinBtnText}>
                {lot.status === 'live' ? `↻ Restart countdown · ${AUCTION_SECONDS}s` : `▶ Start auction · ${AUCTION_SECONDS}s`}
              </Text>
            </Pressable>
          )}

          {!sold && lot.status !== 'live' ? (
            <Text style={styles.waiting}>
              {isOwner ? `Pin this lot to start the ${AUCTION_SECONDS}-second auction.` : 'Waiting for the seller to start this auction…'}
            </Text>
          ) : !sold ? (
            <>
              <Pressable style={styles.bidBtn} onPress={handleBid}>
                <Text style={styles.bidBtnText}>Bid {money(minBid)}</Text>
              </Pressable>
              <View style={styles.customRow}>
                <TextInput
                  style={styles.customInput}
                  keyboardType="numeric"
                  placeholder={`£${minBid}+`}
                  placeholderTextColor={C.muted}
                  value={customBid}
                  onChangeText={setCustomBid}
                />
                <Pressable style={styles.ghostBtn} onPress={handleBid}>
                  <Text style={styles.ghostBtnText}>Place bid</Text>
                </Pressable>
              </View>
              {lot.buy_now_price ? (
                <Pressable style={styles.buyBtn} onPress={() => placeBid(Number(lot.buy_now_price))}>
                  <Text style={styles.buyBtnText}>Buy Now · {money(lot.buy_now_price)}</Text>
                </Pressable>
              ) : null}
              <Text style={styles.mutedSmall}>
                Bids in the final 5 seconds extend the timer by 5s. The winner is charged to their saved card automatically.
              </Text>
            </>
          ) : null}

          <Text style={styles.sectionH}>Bid history</Text>
          {bids.length ? (
            bids.map((b, i) => (
              <View key={i} style={[styles.bidRow, i === 0 && styles.bidRowTop]}>
                <Text style={styles.bidUser}>{b.user}</Text>
                <Text style={styles.bidAmt}>{money(b.amount)}</Text>
              </View>
            ))
          ) : (
            <Text style={styles.mutedSmall}>No bids yet — be the first.</Text>
          )}
        </View>

        <View style={styles.card}>
          <Text style={styles.sectionH}>Chat</Text>
          {chat.map((m, i) => (
            <Text key={i} style={m.sys ? styles.sysMsg : styles.chatMsg}>
              <Text style={styles.chatUser}>{m.user} </Text>
              {m.text}
            </Text>
          ))}
        </View>
      </ScrollView>

      <View style={styles.chatBar}>
        <TextInput
          style={styles.chatInput}
          placeholder={user ? 'Say something nice…' : 'Log in to chat'}
          placeholderTextColor={C.muted}
          value={chatText}
          onChangeText={setChatText}
          onSubmitEditing={sendChat}
        />
        <Pressable style={styles.sendBtn} onPress={sendChat}>
          <Text style={styles.sendText}>Send</Text>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, backgroundColor: C.bg },
  center: { flex: 1, backgroundColor: C.bg, alignItems: 'center', justifyContent: 'center', padding: 20 },
  content: { padding: 12, paddingBottom: 24, gap: 14 },
  stage: {
    borderRadius: 20,
    minHeight: 300,
    padding: 18,
    justifyContent: 'flex-end',
    overflow: 'hidden',
  },
  livePill: {
    position: 'absolute', top: 14, left: 14,
    backgroundColor: C.live, borderRadius: 999, paddingHorizontal: 10, paddingVertical: 4,
  },
  livePillText: { color: '#fff', fontSize: 11, fontWeight: '800' },
  stageEmoji: { fontSize: 76, marginBottom: 10 },
  stageVideo: { width: '100%', aspectRatio: 16 / 9, borderRadius: 14, marginBottom: 10, backgroundColor: '#111111' },
  stageImage: { width: '100%', aspectRatio: 16 / 9, borderRadius: 14, marginBottom: 10, backgroundColor: '#111111' },
  stageTitle: { color: '#fff', fontSize: 20, fontWeight: '800' },
  stageDetail: { color: '#e5e7eb', marginTop: 4 },
  lotChips: { gap: 8, paddingVertical: 2 },
  lotChip: { backgroundColor: '#f1f1f1', borderRadius: 999, paddingHorizontal: 12, paddingVertical: 8 },
  lotChipActive: { backgroundColor: C.yellow },
  lotChipText: { color: '#111111', fontWeight: '700', fontSize: 12 },
  card: {
    backgroundColor: '#ffffff',
    borderColor: C.border,
    borderWidth: 1,
    borderRadius: 18,
    padding: 16,
    gap: 8,
  },
  bidHead: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start' },
  muted: { color: C.muted },
  mutedSmall: { color: C.muted, fontSize: 12 },
  bidAmount: { color: '#111111', fontSize: 30, fontWeight: '900' },
  countdown: {
    color: '#111111', fontWeight: '900', fontSize: 17,
    backgroundColor: C.bg, borderColor: '#d9d9d9', borderWidth: 1.5,
    borderRadius: 12, paddingHorizontal: 12, paddingVertical: 7, overflow: 'hidden',
  },
  countdownUrgent: { color: C.pinkLight, borderColor: C.pink },
  notice: { color: '#b91c1c', backgroundColor: '#fef2f2', borderRadius: 10, padding: 9, fontWeight: '600' },
  winning: { backgroundColor: C.yellow, color: '#000', fontWeight: '800', borderRadius: 10, padding: 9 },
  waiting: { backgroundColor: C.yellow, color: '#000', fontWeight: '800', borderRadius: 10, padding: 9 },
  pinBtn: { backgroundColor: C.yellow, borderRadius: 999, paddingVertical: 12, alignItems: 'center' },
  pinBtnText: { color: '#000', fontWeight: '800' },
  bidBtn: { backgroundColor: C.pink, borderRadius: 999, paddingVertical: 13, alignItems: 'center' },
  bidBtnText: { color: '#fff', fontWeight: '800', fontSize: 16 },
  customRow: { flexDirection: 'row', gap: 8 },
  customInput: {
    flex: 1, backgroundColor: '#f1f1f1', borderColor: C.border, borderWidth: 1.5,
    borderRadius: 999, paddingHorizontal: 14, paddingVertical: 10, color: '#111111',
  },
  ghostBtn: { borderColor: '#d9d9d9', borderWidth: 1.5, borderRadius: 999, paddingHorizontal: 16, justifyContent: 'center' },
  ghostBtnText: { color: '#111111', fontWeight: '800' },
  buyBtn: { backgroundColor: C.yellow, borderRadius: 999, paddingVertical: 12, alignItems: 'center' },
  buyBtnText: { color: '#000', fontWeight: '800' },
  sectionH: { color: '#111111', fontWeight: '800', fontSize: 15, marginTop: 6 },
  bidRow: { flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 6, paddingHorizontal: 8, borderRadius: 8 },
  bidRowTop: { backgroundColor: C.yellow },
  bidUser: { color: '#111111', fontWeight: '700' },
  bidAmt: { color: '#111111', fontWeight: '800' },
  chatMsg: { color: '#333333', lineHeight: 19 },
  sysMsg: { color: '#b45309', fontWeight: '600', lineHeight: 19 },
  chatUser: { fontWeight: '800', color: '#111111' },
  chatBar: {
    flexDirection: 'row', gap: 8, padding: 10,
    backgroundColor: '#ffffff', borderTopColor: C.border, borderTopWidth: 1,
  },
  chatInput: {
    flex: 1, backgroundColor: '#f1f1f1', borderColor: C.border, borderWidth: 1.5,
    borderRadius: 999, paddingHorizontal: 16, paddingVertical: 10, color: '#111111',
  },
  sendBtn: { backgroundColor: C.pink, borderRadius: 999, paddingHorizontal: 18, justifyContent: 'center' },
  sendText: { color: '#fff', fontWeight: '800' },
});

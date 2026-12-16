import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Image,
  Modal,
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
import { registerExpoPushToken, syncExpoPushToken } from '../../lib/push';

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
  const [chat, setChat] = useState<ChatMsg[]>([]);
  const [chatText, setChatText] = useState('');
  const [customBid, setCustomBid] = useState('');
  const [user, setUser] = useState<User | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const [endsAtMs, setEndsAtMs] = useState<number | null>(null);
  const [remaining, setRemaining] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [followingSeller, setFollowingSeller] = useState(false);
  const [durationSel, setDurationSel] = useState(30);
  const [newLotTitle, setNewLotTitle] = useState('');
  const [newLotPrice, setNewLotPrice] = useState('10');
  const [sheetOpen, setSheetOpen] = useState(false);
  const [reportOpen, setReportOpen] = useState(false);
  const [reportText, setReportText] = useState('');
  const [tips, setTips] = useState(0);
  const [blockedUsers, setBlockedUsers] = useState<string[]>([]);
  const blockedRef = useRef<string[]>([]);
  blockedRef.current = blockedUsers;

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
        const raw = await (await import('@react-native-async-storage/async-storage')).default.getItem('blocked-usernames');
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

  // Poll products so lots created in the background (go-live uploads,
  // seller adds) appear in the queue without a reload.
  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    const poll = async () => {
      try {
        const ps = await apiJson<ProductRaw[]>(`/streams/${streamId}/products`, { token });
        if (!cancelled && Array.isArray(ps) && ps.length) setProducts(ps);
      } catch {
        // next poll retries
      }
    };
    const iv = setInterval(poll, 5000);
    return () => {
      cancelled = true;
      clearInterval(iv);
    };
  }, [streamId, token]);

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
    await saveFollowingHandles(
      was ? handles.filter((h) => h !== handle) : [...handles, handle],
    );
    if (was) {
      await unfollowSeller(token, stream.seller_id);
    } else {
      await followSeller(token, stream.seller_id);
      // Following is the natural moment to ask for push permission.
      const expoTok = await registerExpoPushToken().catch(() => null);
      if (expoTok) await syncExpoPushToken(token).catch(() => false);
    }
  };

  const buyNowLot = async () => {
    if (!lot || !user || !token) return;
    try {
      await apiJson(`/products/${lot.id}/buy-now`, { method: 'POST', token });
      setNotice('🎉 You bought this item — see Activity for your order.');
      await loadRoom();
    } catch (e) {
      setNotice(e instanceof Error ? e.message : 'Buy Now failed');
    }
  };

  const endShow = async () => {
    if (!token) return;
    try {
      await apiJson(`/streams/${streamId}/status`, { method: 'PATCH', body: { status: 'ended' }, token });
      router.replace('/' as Href);
    } catch (e) {
      setNotice(e instanceof Error ? e.message : 'Could not end show');
    }
  };

  const addLot = async () => {
    if (!token || !newLotTitle.trim()) return;
    try {
      await apiJson(`/streams/${streamId}/products`, {
        method: 'POST',
        body: {
          title: newLotTitle.trim(),
          description: '',
          category: stream?.category || 'Collectibles',
          starting_price: String(Math.max(1, Number(newLotPrice) || 1)),
        },
        token,
      });
      setNewLotTitle('');
      await loadRoom();
    } catch (e) {
      setNotice(e instanceof Error ? e.message : 'Could not add lot');
    }
  };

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
            if (msg.username && blockedRef.current.includes(msg.username)) return;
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
        <View style={styles.sellerRow}>
          <Pressable
            style={[styles.sellerAvatar, { backgroundColor: colorFor(stream.seller_id) }]}
            onPress={() => {
              if (isOwner) {
                router.push({
                  pathname: '/shop/[sellerId]',
                  params: { sellerId: String(stream.seller_id), name: sellerNameOf(stream), username: stream.seller_username || '' },
                } as Href);
              } else {
                setSheetOpen(true);
              }
            }}
          >
            <Text style={styles.sellerAvatarText}>{sellerNameOf(stream).slice(0, 1)}</Text>
          </Pressable>
          <Pressable
            style={{ flex: 1, minWidth: 0 }}
            onPress={() => {
              if (isOwner) {
                router.push({
                  pathname: '/shop/[sellerId]',
                  params: { sellerId: String(stream.seller_id), name: sellerNameOf(stream), username: stream.seller_username || '' },
                } as Href);
              } else {
                setSheetOpen(true);
              }
            }}
          >
            <Text style={styles.sellerName} numberOfLines={1}>{sellerNameOf(stream)}</Text>
            <Text style={styles.sellerSub} numberOfLines={1}>
              {stream.seller_username ? `@${stream.seller_username}` : 'Seller'} · {stream.category || 'Collectibles'}
            </Text>
          </Pressable>
          {!isOwner ? (
            <>
              <Pressable
                style={[styles.followBtn, followingSeller && styles.followBtnActive]}
                onPress={toggleFollowSeller}
              >
                <Text style={[styles.followBtnText, followingSeller && { color: '#ffe414' }]}>{followingSeller ? 'Following' : 'Follow'}</Text>
              </Pressable>
              <Pressable
                style={styles.msgBtn}
                onPress={() =>
                  router.push({
                    pathname: '/chat/[userId]',
                    params: {
                      userId: String(stream.seller_id),
                      username: stream.seller_username || '',
                      name: sellerNameOf(stream),
                    },
                  } as Href)
                }
              >
                <Text style={styles.msgBtnText}>💬</Text>
              </Pressable>
            </>
          ) : null}
        </View>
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
            <>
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
              </View>
              <Pressable
                style={styles.pinBtn}
                onPress={() => {
                  if (!sendWs({ type: 'pin_product', product_id: lot.id, duration_seconds: durationSel })) {
                    setNotice('Live connection closed — reconnecting…');
                  }
                }}
              >
                <Text style={styles.pinBtnText}>
                  {lot.status === 'live' ? `↻ Restart countdown · ${durationSel}s` : `▶ Start auction · ${durationSel}s`}
                </Text>
              </Pressable>
              <Pressable style={styles.endBtn} onPress={endShow}>
                <Text style={styles.endBtnText}>⏹ End Show</Text>
              </Pressable>
            </>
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
                <Pressable style={styles.buyBtn} onPress={buyNowLot}>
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

        {isOwner ? (
          <View style={styles.card}>
            <Text style={styles.sectionH}>Add a lot</Text>
            <TextInput
              style={styles.addLotInput}
              value={newLotTitle}
              onChangeText={setNewLotTitle}
              placeholder="Lot title"
              placeholderTextColor={C.muted}
            />
            <View style={styles.customRow}>
              <TextInput
                style={styles.customInput}
                keyboardType="numeric"
                value={newLotPrice}
                onChangeText={setNewLotPrice}
                placeholder="£ starting price"
                placeholderTextColor={C.muted}
              />
              <Pressable style={styles.ghostBtn} onPress={addLot}>
                <Text style={styles.ghostBtnText}>＋ Add</Text>
              </Pressable>
            </View>
          </View>
        ) : null}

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

      <Modal visible={sheetOpen} transparent animationType="slide" onRequestClose={() => setSheetOpen(false)}>
        <Pressable style={styles.sheetOverlay} onPress={() => setSheetOpen(false)} />
        <View style={styles.sheet}>
          <View style={styles.sheetHead}>
            <View style={[styles.sellerAvatar, { backgroundColor: colorFor(stream.seller_id) }]}>
              <Text style={styles.sellerAvatarText}>{sellerNameOf(stream).slice(0, 1)}</Text>
            </View>
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text style={styles.sellerName} numberOfLines={1}>{sellerNameOf(stream)}</Text>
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
            <Text style={[styles.sheetPrimaryText, followingSeller && { color: '#ffe414' }]}>
              {followingSeller ? '✓ Following' : '＋ Follow'}
            </Text>
          </Pressable>

          <Pressable
            style={styles.sheetRow}
            onPress={() => {
              setTips((t) => t + 1);
              setNotice(`💸 You tipped ${sellerNameOf(stream)} — thank you!`);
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
              router.push({
                pathname: '/shop/[sellerId]',
                params: { sellerId: String(stream.seller_id), name: sellerNameOf(stream), username: stream.seller_username || '' },
              } as Href);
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
                params: { userId: String(stream.seller_id), username: stream.seller_username || '', name: sellerNameOf(stream) },
              } as Href);
            }}
          >
            <Text style={styles.sheetRowText}>💬 Message</Text>
            <Text style={styles.sheetRowArrow}>›</Text>
          </Pressable>
          <Pressable
            style={styles.sheetRow}
            onPress={() => {
              setChatText(`@${stream.seller_username || sellerNameOf(stream)} `);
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
  sellerRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  sellerAvatar: { width: 42, height: 42, borderRadius: 21, alignItems: 'center', justifyContent: 'center' },
  sellerAvatarText: { color: '#fff', fontWeight: '900', fontSize: 17 },
  sellerName: { color: C.text, fontWeight: '800', fontSize: 16 },
  sellerSub: { color: C.muted, fontSize: 12 },
  followBtn: { backgroundColor: C.yellow, borderRadius: 999, paddingHorizontal: 16, paddingVertical: 8 },
  followBtnActive: { backgroundColor: '#111111' },
  followBtnText: { color: '#111111', fontWeight: '800', fontSize: 13 },
  msgBtn: { borderWidth: 1.5, borderColor: C.border, borderRadius: 999, paddingHorizontal: 12, paddingVertical: 7 },
  msgBtnText: { fontSize: 15 },
  durationRow: { flexDirection: 'row', gap: 8, marginBottom: 10 },
  durationChip: { backgroundColor: '#f1f1f1', borderRadius: 999, paddingHorizontal: 14, paddingVertical: 7 },
  durationChipActive: { backgroundColor: '#111111' },
  durationChipText: { color: C.text, fontWeight: '700', fontSize: 13 },
  durationChipTextActive: { color: '#fff' },
  endBtn: { borderWidth: 1.5, borderColor: '#d9d9d9', borderRadius: 999, paddingVertical: 10, alignItems: 'center', marginTop: 8 },
  endBtnText: { color: C.text, fontWeight: '700' },
  addLotInput: {
    backgroundColor: '#f1f1f1', borderColor: C.border, borderWidth: 1.5,
    borderRadius: 12, paddingHorizontal: 14, paddingVertical: 11, color: '#111111', marginBottom: 8,
  },
  sheetOverlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.45)' },
  sheet: {
    backgroundColor: '#ffffff', borderTopLeftRadius: 24, borderTopRightRadius: 24,
    paddingHorizontal: 18, paddingTop: 18, paddingBottom: 28,
  },
  sheetHead: { flexDirection: 'row', alignItems: 'center', gap: 12, marginBottom: 16 },
  sheetClose: { color: C.text, fontSize: 18, fontWeight: '800', padding: 6 },
  sheetPrimary: { backgroundColor: C.yellow, borderRadius: 999, paddingVertical: 13, alignItems: 'center', marginBottom: 6 },
  sheetPrimaryOn: { backgroundColor: '#111111' },
  sheetPrimaryText: { color: '#111111', fontWeight: '800', fontSize: 15 },
  sheetRow: {
    flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center',
    paddingVertical: 15, borderBottomWidth: 1, borderBottomColor: C.border,
  },
  sheetRowText: { color: C.text, fontSize: 16, fontWeight: '600' },
  sheetRowArrow: { color: C.muted, fontSize: 18, fontWeight: '800' },
  reportBox: { paddingVertical: 10, gap: 8 },
  reportInput: {
    backgroundColor: '#f1f1f1', borderColor: C.border, borderWidth: 1.5, borderRadius: 12,
    paddingHorizontal: 14, paddingVertical: 11, color: '#111111', minHeight: 64, textAlignVertical: 'top',
  },
});

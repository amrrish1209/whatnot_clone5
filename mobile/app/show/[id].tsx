import { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Image,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useFocusEffect, useLocalSearchParams, useRouter, type Href } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import {
  C,
  ProductRaw,
  StreamRaw,
  apiJson,
  colorFor,
  emojiFor,
  fetchMyFollowSellerIds,
  followSeller,
  loadSession,
  mediaSrc,
  money,
  sellerNameOf,
  unfollowSeller,
} from '../../lib/api';
import { comingLabel, isBuyerVisibleStream, startsInLabel } from '../../lib/buyerFeed';
import { ShareOptionsSheet, showShareMessage, showShareUrl, trackShare } from '../../lib/share';
import { goLiveShow } from '../../lib/golive';
import { loadStore } from '../../lib/store';

/**
 * Coming-show preview: lineup, Follow, Remind me, and a live countdown.
 * No joining/bidding until the seller actually goes live (then this
 * attentively reloads on focus and offers Join live). Sellers viewing
 * their own upcoming show can start it early right from here.
 */
export default function ShowPreviewScreen() {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const params = useLocalSearchParams<{ id: string }>();
  const streamId = Number(params.id);

  const [stream, setStream] = useState<StreamRaw | null>(null);
  const [products, setProducts] = useState<ProductRaw[]>([]);
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState('');
  const [meId, setMeId] = useState<number | undefined>(undefined);
  const [token, setToken] = useState<string | null>(null);
  const [following, setFollowing] = useState(false);
  const [remind, setRemind] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [starting, setStarting] = useState(false);

  const load = useCallback(async () => {
    const { user: me, token: tok } = await loadSession();
    setMeId(me?.id);
    setToken(tok);
    try {
      const s = await apiJson<StreamRaw>(`/streams/${streamId}`);
      setStream(s);
      const ps = await apiJson<ProductRaw[]>(`/streams/${streamId}/products`).catch(
        () => [] as ProductRaw[],
      );
      setProducts(ps);
      if (tok) {
        const ids = await fetchMyFollowSellerIds(tok).catch(() => [] as number[]);
        setFollowing(ids.includes(s.seller_id));
        const rem = await apiJson<{ remind: boolean }>(`/streams/${streamId}/remind`, {
          token: tok,
        }).catch(() => null);
        if (rem) setRemind(rem.remind);
      }
    } catch {
      setNotice('Could not load this show — try again.');
    } finally {
      setLoading(false);
    }
  }, [streamId]);

  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load]),
  );

  // Countdown tick (label granularity is minutes/hours, 30s is plenty).
  useEffect(() => {
    const iv = setInterval(() => setNowMs(Date.now()), 30000);
    return () => clearInterval(iv);
  }, []);

  const isOwner = !!stream && meId !== undefined && stream.seller_id === meId;
  const isLive = stream?.status === 'live';
  const visible = stream ? isBuyerVisibleStream(stream, nowMs) : false;

  const toggleFollow = async () => {
    if (!stream) return;
    if (!token) {
      router.push('/account' as Href);
      return;
    }
    const was = following;
    setFollowing(!was);
    if (was) await unfollowSeller(token, stream.seller_id);
    else await followSeller(token, stream.seller_id);
  };

  const toggleRemind = async () => {
    if (!token) {
      router.push('/account' as Href);
      return;
    }
    const was = remind;
    setRemind(!was);
    try {
      if (was) {
        await apiJson(`/streams/${streamId}/remind`, { method: 'DELETE', token });
      } else {
        await apiJson(`/streams/${streamId}/remind`, { method: 'POST', token });
        setNotice('🔔 Reminder on — we’ll push you when this show goes live. (For the push alert, keep ShopOn notifications ON in Account.)');
      }
    } catch (e) {
      setRemind(was);
      setNotice(e instanceof Error ? e.message : 'Could not update your reminder.');
    }
  };

  const startNow = async () => {
    if (!token || starting) return;
    setStarting(true);
    try {
      const s = await loadStore();
      const local = s.shows.find((x) => x.streamId === streamId);
      if (local) {
        const roomId = await goLiveShow(token, local);
        router.replace(`/room/${roomId}` as Href);
      } else {
        await apiJson(`/streams/${streamId}/status`, {
          method: 'PATCH',
          body: { status: 'live' },
          token,
        });
        router.replace(`/room/${streamId}` as Href);
      }
    } catch (e) {
      setNotice(e instanceof Error ? e.message : 'Could not start the show.');
      setStarting(false);
    }
  };

  if (loading) {
    return (
      <View style={styles.center}>
        <ActivityIndicator color={C.pink} size="large" />
      </View>
    );
  }

  if (!stream) {
    return (
      <View style={styles.center}>
        <Text style={styles.muted}>{notice || 'Show not found.'}</Text>
      </View>
    );
  }

  const sName = sellerNameOf(stream);

  return (
    <>
    <ScrollView contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + 40 }]}>
      <View style={[styles.cover, { backgroundColor: colorFor(stream.id) }]}>
        {stream.cover_url ? (
          <Image source={{ uri: mediaSrc(stream.cover_url) }} style={styles.coverImg} resizeMode="cover" />
        ) : products[0]?.image_url ? (
          <Image source={{ uri: mediaSrc(products[0].image_url) }} style={styles.coverImg} resizeMode="cover" />
        ) : (
          <Text style={styles.coverEmoji}>{emojiFor(stream.category)}</Text>
        )}
        {isLive ? (
          <View style={styles.livePill}>
            <Text style={styles.livePillText}>● LIVE{stream.video_mode === 'recorded' ? ' · Recorded' : ''}</Text>
          </View>
        ) : (
          <View style={styles.comingPill}>
            <Text style={styles.comingPillText}>{comingLabel(stream, nowMs)}{stream.video_mode === 'recorded' ? ' · Recorded video' : ''}</Text>
          </View>
        )}
      </View>

      <Text style={styles.title}>{stream.title}</Text>
      <Text style={styles.sub}>
        {sName} · {stream.category || 'Collectibles'}
      </Text>

      {!isLive && visible ? (
        <View style={styles.countdownBox}>
          <Text style={styles.countdownText}>{startsInLabel(stream, nowMs)}</Text>
          <Text style={styles.countdownSub}>{comingLabel(stream, nowMs)} · shown in your timezone</Text>
        </View>
      ) : null}
      {!isLive && !visible ? (
        <Text style={styles.notice}>This show has ended or expired.</Text>
      ) : null}
      {notice ? <Text style={styles.notice}>{notice}</Text> : null}

      {isOwner ? (
        <Pressable style={styles.primaryBtn} onPress={() => void startNow()} disabled={starting}>
          <Text style={styles.primaryBtnText}>{starting ? 'Starting…' : isLive ? 'Open live room' : '🔴 Start now'}</Text>
        </Pressable>
      ) : isLive ? (
        <Pressable style={styles.primaryBtn} onPress={() => router.replace(`/room/${streamId}` as Href)}>
          <Text style={styles.primaryBtnText}>🔴 Join live show</Text>
        </Pressable>
      ) : (
        <View style={styles.actionRow}>
          <Pressable
            style={[styles.actionBtn, following && styles.actionBtnOn]}
            onPress={() => void toggleFollow()}
          >
            <Text style={[styles.actionBtnText, following && styles.actionBtnTextOn]}>
              {following ? 'Following' : '＋ Follow'}
            </Text>
          </Pressable>
          <Pressable
            style={[styles.actionBtn, remind && styles.actionBtnOn]}
            onPress={() => void toggleRemind()}
            accessibilityLabel={remind ? 'Reminder on. Tap to turn off.' : 'Remind me when this show goes live'}
          >
            <Text style={[styles.actionBtnText, remind && styles.actionBtnTextOn]}>
              {remind ? '🔔 Reminder on' : '🔕 Remind me'}
            </Text>
          </Pressable>
          <Pressable style={styles.actionBtn} onPress={() => setShareOpen(true)}>
            <Text style={styles.actionBtnText}>Share</Text>
          </Pressable>
        </View>
      )}
      {isOwner || isLive ? (
        <Pressable style={[styles.actionBtn, { marginTop: 10 }]} onPress={() => setShareOpen(true)}>
          <Text style={styles.actionBtnText}>Share</Text>
        </Pressable>
      ) : null}

      <Text style={styles.h2}>Lineup · {products.length} item{products.length === 1 ? '' : 's'}</Text>
      {products.length === 0 ? (
        <Text style={styles.muted}>The seller hasn’t added items yet — check back closer to showtime.</Text>
      ) : (
        products.map((p, i) => (
          <View key={p.id} style={styles.row}>
            <View style={[styles.thumb, { backgroundColor: colorFor(p.id) }]}>
              {p.image_url ? (
                <Image source={{ uri: mediaSrc(p.image_url) }} style={styles.thumbImg} resizeMode="cover" />
              ) : (
                <Text style={{ fontSize: 24 }}>{emojiFor(p.category, p.title)}</Text>
              )}
            </View>
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text style={styles.rowTitle} numberOfLines={1}>
                {i + 1}. {p.title}
              </Text>
              <Text style={styles.muted}>
                {p.listing_type === 'buy_now'
                  ? `Buy Now · ${money(p.buy_now_price || p.current_price)}`
                  : p.listing_type === 'giveaway'
                    ? '🎁 Giveaway'
                    : `Auction · from ${money(p.current_price)}${p.duration_seconds ? ` · ${p.duration_seconds}s` : ''}`}
                {p.status !== 'queued' ? ` · ${p.status}` : ''}
              </Text>
            </View>
          </View>
        ))
      )}

      {!isOwner && !isLive ? (
        <Text style={styles.muted}>
          Bidding opens when the seller goes live — Follow or Remind me and we’ll let you know.
        </Text>
      ) : null}
    </ScrollView>
    <ShareOptionsSheet
      visible={shareOpen}
      onClose={() => setShareOpen(false)}
      message={showShareMessage(stream)}
      url={showShareUrl(stream)}
      onShared={() => void trackShare('stream', stream.id, token)}
      onCopied={() => setNotice('Link copied')}
    />
    </>
  );
}

const styles = StyleSheet.create({
  center: { flex: 1, backgroundColor: C.bg, alignItems: 'center', justifyContent: 'center', padding: 24 },
  content: { padding: 16, backgroundColor: C.bg, flexGrow: 1 },
  cover: {
    height: 190,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
    marginBottom: 14,
  },
  coverImg: { position: 'absolute', width: '100%', height: '100%' },
  coverEmoji: { fontSize: 64 },
  livePill: {
    position: 'absolute', top: 10, left: 10,
    backgroundColor: C.live, borderRadius: 999, paddingHorizontal: 10, paddingVertical: 3,
  },
  livePillText: { color: '#fff', fontSize: 11, fontWeight: '800' },
  comingPill: {
    position: 'absolute', top: 10, left: 10,
    backgroundColor: 'rgba(255,255,255,0.92)', borderRadius: 999, paddingHorizontal: 10, paddingVertical: 3,
  },
  comingPillText: { color: C.text, fontSize: 11, fontWeight: '800' },
  title: { color: C.text, fontSize: 22, fontWeight: '800' },
  sub: { color: C.muted, marginTop: 4 },
  countdownBox: {
    backgroundColor: C.input, borderWidth: 1.5, borderColor: C.border,
    borderRadius: 16, padding: 14, marginTop: 14, alignItems: 'center',
  },
  countdownText: { color: C.text, fontSize: 20, fontWeight: '800' },
  countdownSub: { color: C.muted, marginTop: 4, fontSize: 13 },
  notice: { color: '#b45309', backgroundColor: '#fffbe6', borderRadius: 10, padding: 9, marginTop: 12, fontWeight: '600' },
  actionRow: { flexDirection: 'row', gap: 10, marginTop: 16 },
  actionBtn: {
    flex: 1, backgroundColor: C.yellow, borderRadius: 999,
    paddingVertical: 12, alignItems: 'center',
  },
  actionBtnOn: { backgroundColor: C.text },
  actionBtnText: { color: C.text, fontWeight: '800', fontSize: 14 },
  actionBtnTextOn: { color: C.yellow },
  primaryBtn: {
    backgroundColor: C.live, borderRadius: 999, paddingVertical: 13,
    alignItems: 'center', marginTop: 16,
  },
  primaryBtnText: { color: '#fff', fontWeight: '800', fontSize: 15 },
  h2: { color: C.text, fontSize: 17, fontWeight: '800', marginTop: 22, marginBottom: 10 },
  row: {
    flexDirection: 'row', alignItems: 'center', gap: 12, padding: 12,
    borderWidth: 1.5, borderColor: C.border, borderRadius: 16, marginBottom: 10,
  },
  thumb: { width: 56, height: 56, borderRadius: 12, alignItems: 'center', justifyContent: 'center', overflow: 'hidden', backgroundColor: C.input },
  thumbImg: { width: '100%', height: '100%' },
  rowTitle: { color: C.text, fontWeight: '700', fontSize: 15 },
  muted: { color: C.muted, marginTop: 2 },
});

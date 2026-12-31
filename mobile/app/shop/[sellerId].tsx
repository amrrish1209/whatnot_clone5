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
  unfollowSeller,
} from '../../lib/api';
import { readPushWanted, registerExpoPushToken, syncExpoPushToken } from '../../lib/push';
import { comingLabel, isBuyerVisibleStream } from '../../lib/buyerFeed';
import { ShareOptionsSheet, sellerShareMessage, shopShareUrl } from '../../lib/share';
import { Share2 } from 'lucide-react-native';

export default function ShopScreen() {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const params = useLocalSearchParams<{ sellerId: string; name?: string; username?: string }>();
  const sellerId = Number(params.sellerId);
  const name = (params.name || 'Seller') as string;

  const [streams, setStreams] = useState<StreamRaw[]>([]);
  const [buyNow, setBuyNowItems] = useState<ProductRaw[]>([]);
  const [loading, setLoading] = useState(true);
  const [following, setFollowing] = useState(false);
  const [notice, setNotice] = useState('');
  const [shareOpen, setShareOpen] = useState(false);
  const [token, setToken] = useState<string | null>(null);
  const [meId, setMeId] = useState<number | undefined>(undefined);

  const load = useCallback(async () => {
    const { user: me, token: tok } = await loadSession();
    setToken(tok);
    setMeId(me?.id);
    try {
      if (tok) {
        const ids = await fetchMyFollowSellerIds(tok);
        setFollowing(ids.includes(sellerId));
      }
      const all = await apiJson<StreamRaw[]>(
        me && me.id === sellerId
          ? '/streams?include_ended=true&limit=200'
          : '/streams?status=live,scheduled&limit=100',
      );
      // Seller's own shop keeps their full history; buyers see only
      // live + scheduled/coming shows (never ended ones).
      const mine = all.filter((s) => s.seller_id === sellerId);
      setStreams(me && me.id === sellerId ? mine : mine.filter((s) => isBuyerVisibleStream(s)));
      const perStream = await Promise.all(
        mine.map((s) =>
          apiJson<ProductRaw[]>(`/streams/${s.id}/products`).catch(() => [] as ProductRaw[]),
        ),
      );
      setBuyNowItems(perStream.flat().filter((p) => p.buy_now_price !== null && p.status !== 'sold'));
    } catch {
      setNotice('Could not load this shop — try again.');
    } finally {
      setLoading(false);
    }
  }, [sellerId]);

  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load]),
  );

  useEffect(() => {
    // no-op mount marker for lint parity with other screens
  }, []);

  const toggleFollow = async () => {
    const { user, token: tok } = await loadSession();
    if (!user) {
      router.push('/account' as Href);
      return;
    }
    const was = following;
    setFollowing(!was);
    if (was) {
      await unfollowSeller(tok, sellerId);
    } else {
      await followSeller(tok, sellerId);
      // Only re-register if the user already turned push ON (never request
      // the OS permission here — see the Account toggle).
      if (await readPushWanted()) {
        const t = await registerExpoPushToken().catch(() => null);
        if (t) await syncExpoPushToken(tok).catch(() => false);
      }
    }
  };

  const buy = async (p: ProductRaw) => {
    if (!token) {
      router.push('/account' as Href);
      return;
    }
    try {
      await apiJson(`/products/${p.id}/buy-now`, { method: 'POST', token });
      setNotice(`🎉 You bought “${p.title}” — see Activity for your order.`);
      void load();
    } catch (e) {
      setNotice(e instanceof Error ? e.message : 'BuyNow failed');
    }
  };

  if (loading) {
    return (
      <View style={styles.center}>
        <ActivityIndicator color={C.pink} size="large" />
      </View>
    );
  }

  const isSelf = meId !== undefined && meId === sellerId;

  return (
    <>
    <ScrollView contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + 40 }]}>
      <View style={styles.head}>
        <View style={[styles.avatar, { backgroundColor: colorFor(sellerId) }]}>
          <Text style={styles.avatarText}>{name.slice(0, 1)}</Text>
        </View>
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={styles.name} numberOfLines={1}>{name}</Text>
          <Text style={styles.muted}>{params.username ? `@${params.username}` : 'Seller'} · {streams.length} show{streams.length === 1 ? '' : 's'}</Text>
        </View>
        {!isSelf ? (
          <Pressable style={[styles.followBtn, following && styles.followBtnOn]} onPress={toggleFollow}>
            <Text style={[styles.followBtnText, following && { color: C.yellow }]}>
              {following ? 'Following' : '＋ Follow'}
            </Text>
          </Pressable>
        ) : null}
        <Pressable
          style={styles.shareBtn}
          onPress={() => setShareOpen(true)}
          accessibilityLabel={`Share ${name}`}
          hitSlop={6}
        >
          <Share2 size={17} color={C.text} strokeWidth={2.2} />
        </Pressable>
      </View>

      {notice ? <Text style={styles.notice}>{notice}</Text> : null}

      <Text style={styles.h2}>Live & upcoming shows</Text>
      {streams.length === 0 ? (
        <Text style={styles.muted}>No shows yet.</Text>
      ) : (
        streams.map((s) => {
          const live = s.status === 'live';
          const coming = s.status === 'scheduled';
          // Buyers never get ended cards here (filtered in load); the
          // seller's own view may still list them with a muted badge.
          return (
            <Pressable
              key={s.id}
              style={styles.card}
              onPress={() => {
                if (live) router.push(`/room/${s.id}` as Href);
                else if (coming) router.push(`/show/${s.id}` as Href);
              }}
            >
              <View style={[styles.thumb, { backgroundColor: colorFor(s.id) }]}>
                <Text style={styles.thumbEmoji}>{emojiFor(s.category)}</Text>
                {live ? (
                  <View style={styles.pill}>
                    <Text style={styles.pillText}>● LIVE{s.video_mode === 'recorded' ? ' · Recorded' : ''}</Text>
                  </View>
                ) : coming ? (
                  <View style={styles.comingPill}>
                    <Text style={styles.comingPillText}>{comingLabel(s)}</Text>
                  </View>
                ) : (
                  <View style={[styles.pill, styles.pillOff]}>
                    <Text style={styles.pillText}>{s.status.toUpperCase()}</Text>
                  </View>
                )}
              </View>
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text style={styles.cardTitle} numberOfLines={2}>{s.title}</Text>
              <Text style={styles.muted}>{s.category || 'Collectibles'} · 👁 {s.viewer_count || 0}</Text>
            </View>
            </Pressable>
          );
        })
      )}

      <Text style={styles.h2}>Buy It Now</Text>
      {buyNow.length === 0 ? (
        <Text style={styles.muted}>Nothing for sale right now — check back during their next show.</Text>
      ) : (
        buyNow.map((p) => (
          <Pressable
            key={p.id}
            style={styles.card}
            onPress={() => router.push(`/product/${p.id}` as Href)}
          >
            {p.image_url ? (
              <Image source={{ uri: mediaSrc(p.image_url) }} style={styles.prodThumb} resizeMode="cover" />
            ) : (
              <View style={[styles.prodThumb, styles.prodThumbEmoji]}>
                <Text style={{ fontSize: 30 }}>{emojiFor(p.category, p.title)}</Text>
              </View>
            )}
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text style={styles.cardTitle} numberOfLines={2}>{p.title}</Text>
              <Text style={styles.muted}>{money(p.buy_now_price || p.current_price)} · {p.status}</Text>
            </View>
            {!isSelf ? (
              <Pressable style={styles.buyBtn} onPress={() => void buy(p)}>
                <Text style={styles.buyBtnText}>Buy Now</Text>
              </Pressable>
            ) : null}
          </Pressable>
        ))
      )}
    </ScrollView>
    <ShareOptionsSheet
      visible={shareOpen}
      onClose={() => setShareOpen(false)}
      message={sellerShareMessage(name, String(params.username || ''), sellerId)}
      url={shopShareUrl(sellerId)}
      onCopied={() => setNotice('Link copied')}
    />
    </>
  );
}

const styles = StyleSheet.create({
  shareBtn: {
    width: 40, height: 40, borderRadius: 20, backgroundColor: C.yellow,
    alignItems: 'center', justifyContent: 'center',
  },
  center: { flex: 1, backgroundColor: C.bg, alignItems: 'center', justifyContent: 'center' },
  content: { padding: 16, backgroundColor: C.bg, flexGrow: 1, paddingBottom: 40 },
  head: { flexDirection: 'row', alignItems: 'center', gap: 12, marginBottom: 8 },
  avatar: { width: 58, height: 58, borderRadius: 29, alignItems: 'center', justifyContent: 'center' },
  avatarText: { color: '#fff', fontWeight: '900', fontSize: 22 },
  name: { color: C.text, fontSize: 20, fontWeight: '800' },
  muted: { color: C.muted },
  followBtn: { backgroundColor: C.yellow, borderRadius: 999, paddingHorizontal: 16, paddingVertical: 9 },
  followBtnOn: { backgroundColor: C.text },
  followBtnText: { color: C.text, fontWeight: '800', fontSize: 13 },
  notice: { color: '#b45309', backgroundColor: '#fffbe6', borderRadius: 10, padding: 9, marginVertical: 8, fontWeight: '600' },
  h2: { color: C.text, fontSize: 17, fontWeight: '800', marginTop: 20, marginBottom: 10 },
  card: { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 12, borderWidth: 1.5, borderColor: C.border, borderRadius: 16, marginBottom: 10 },
  thumb: { width: 72, height: 72, borderRadius: 14, alignItems: 'center', justifyContent: 'center', overflow: 'hidden' },
  thumbEmoji: { fontSize: 34 },
  pill: { position: 'absolute', top: 6, left: 6, backgroundColor: C.live, borderRadius: 999, paddingHorizontal: 8, paddingVertical: 2 },
  pillOff: { backgroundColor: '#555555' },
  comingPill: { position: 'absolute', top: 6, left: 6, backgroundColor: 'rgba(255,255,255,0.92)', borderRadius: 999, paddingHorizontal: 8, paddingVertical: 2 },
  comingPillText: { color: C.text, fontSize: 9, fontWeight: '800' },
  pillText: { color: '#fff', fontSize: 9, fontWeight: '800' },
  cardTitle: { color: C.text, fontWeight: '700', fontSize: 15 },
  prodThumb: { width: 64, height: 64, borderRadius: 12, backgroundColor: C.input },
  prodThumbEmoji: { alignItems: 'center', justifyContent: 'center' },
  buyBtn: { backgroundColor: C.yellow, borderRadius: 999, paddingHorizontal: 16, paddingVertical: 10 },
  buyBtnText: { color: C.text, fontWeight: '800', fontSize: 13 },
});

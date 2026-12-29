import { useCallback, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { useFocusEffect, useRouter, type Href } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { TAB_BAR_BASE_HEIGHT } from './_layout';

import { AUCTION_SECONDS, C, CATEGORIES, OrderRaw, StreamRaw, User, apiJson, clearSession, loadSession, money } from '../../lib/api';
import { SellerStore, listingPrice, loadStore, saveStore, showBucket, uid } from '../../lib/store';

export default function SellScreen() {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const [user, setUser] = useState<User | null>(null);
  const [title, setTitle] = useState('');
  const [category, setCategory] = useState('Collectibles');
  const [lotTitle, setLotTitle] = useState('');
  const [startPrice, setStartPrice] = useState('10');
  const [buyNow, setBuyNow] = useState('');
  const [videoUrl, setVideoUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [token, setToken] = useState<string | null>(null);
  const [myShows, setMyShows] = useState<StreamRaw[]>([]);
  const [selectedShowId, setSelectedShowId] = useState<number | null>(null);
  const [prodTitle, setProdTitle] = useState('');
  const [prodPrice, setProdPrice] = useState('10');
  const [prodBuyNow, setProdBuyNow] = useState('');
  const [prodBusy, setProdBusy] = useState(false);
  const [prodMsg, setProdMsg] = useState('');
  const [sellerStore, setSellerStore] = useState<SellerStore | null>(null);
  const [hubStats, setHubStats] = useState<{ sales: number; orders: number; payoutPending: number; itemsSold: number } | null>(null);

  // Seller Hub stats from real orders (same definitions as the backend
  // admin summary): Sales = paid/shipped/delivered gross, Payout pending =
  // pending_payment total awaiting buyer payment.
  const loadHubStats = useCallback(async (tok: string | null, uid?: number) => {
    if (!tok || !uid) {
      setHubStats(null);
      return;
    }
    try {
      const rows = await apiJson<OrderRaw[]>('/orders', { token: tok });
      const mine = rows.filter((o) => o.seller_id === uid);
      const paid = mine.filter((o) => o.status === 'paid' || o.status === 'shipped' || o.status === 'delivered');
      const pending = mine.filter((o) => o.status === 'pending_payment');
      setHubStats({
        sales: paid.reduce((s, o) => s + (Number(o.amount) || 0), 0),
        orders: mine.filter((o) => o.status !== 'cancelled' && o.status !== 'refunded').length,
        payoutPending: pending.reduce((s, o) => s + (Number(o.amount) || 0), 0),
        itemsSold: paid.length,
      });
    } catch {
      setHubStats(null);
    }
  }, []);

  const loadMyShows = useCallback(async (tok: string | null, uid?: number) => {
    try {
      const all = await apiJson<StreamRaw[]>('/streams', { token: tok });
      const mine = all.filter((s) => s.seller_id === (uid ?? user?.id));
      setMyShows(mine);
      setSelectedShowId((prev) => prev ?? mine[0]?.id ?? null);
    } catch {
      setMyShows([]);
    }
  }, [user?.id]);

  useFocusEffect(
    useCallback(() => {
      loadSession().then(({ user: u, token: t }) => {
        setUser(u);
        setToken(t);
        if (u?.role === 'seller') {
          void loadMyShows(t, u.id);
          void loadHubStats(t, u.id);
          void loadStore().then(setSellerStore);
        }
      });
    }, [loadMyShows, loadHubStats]),
  );

  const setShowStatus = async (showId: number, status: string) => {
    if (!token) return;
    try {
      await apiJson(`/streams/${showId}/status`, { method: 'PATCH', body: { status }, token });
      await loadMyShows(token);
    } catch {
      // status refresh is best-effort; the room shows the true state
    }
  };

  const addProduct = async () => {
    if (!token || !selectedShowId || !prodTitle.trim()) return;
    setProdBusy(true);
    setProdMsg('');
    try {
      const show = myShows.find((s) => s.id === selectedShowId);
      await apiJson(`/streams/${selectedShowId}/products`, {
        method: 'POST',
        body: {
          title: prodTitle.trim(),
          description: '',
          category: show?.category || category,
          starting_price: String(Math.max(1, Number(prodPrice) || 1)),
          buy_now_price: prodBuyNow ? String(Number(prodBuyNow)) : null,
        },
        token,
      });
      setProdTitle('');
      setProdMsg('Lot added — open the show to pin it when you are live.');
    } catch (e) {
      setProdMsg(e instanceof Error ? e.message : 'Could not add lot');
    } finally {
      setProdBusy(false);
    }
  };

  const deleteListing = async (id: string) => {
    const s = await loadStore();
    s.listings = s.listings.filter((l) => l.id !== id);
    for (const sh of s.shows) sh.listingIds = sh.listingIds.filter((x) => x !== id);
    await saveStore(s);
    setSellerStore(s);
  };

  const deleteStoreShow = async (id: string) => {
    const s = await loadStore();
    s.shows = s.shows.filter((x) => x.id !== id);
    for (const l of s.listings) l.showIds = l.showIds.filter((x) => x !== id);
    await saveStore(s);
    setSellerStore(s);
  };

  if (!user) {
    return (
      <View style={styles.center}>
        <Text style={styles.h}>Sell live on ShopOn</Text>
        <Text style={styles.muted}>Log in with a seller account to host shows and pin lots for {AUCTION_SECONDS}-second auctions.</Text>
        <Pressable style={styles.btn} onPress={() => router.push('/account' as Href)}>
          <Text style={styles.btnText}>Log in / Sign up</Text>
        </Pressable>
      </View>
    );
  }

  if (user.role !== 'seller') {
    return (
      <View style={styles.center}>
        <Text style={styles.h}>Become a seller</Text>
        <Text style={styles.muted}>
          This account ({user.email}) is a buyer account. Log out and sign up again choosing
          “Seller” as the account type to host live shows.
        </Text>
        <Pressable
          style={styles.btn}
          onPress={async () => {
            await clearSession();
            setUser(null);
            setToken(null);
          }}
        >
          <Text style={styles.btnText}>Log out</Text>
        </Pressable>
      </View>
    );
  }

  const goLive = async () => {
    if (!token) return;
    setBusy(true);
    setError('');
    try {
      const stream = await apiJson<StreamRaw>('/streams', {
        method: 'POST',
        body: { title: title.trim() || 'My live show', category },
        token,
      });
      const prod = await apiJson<{ id: number }>(`/streams/${stream.id}/products`, {
        method: 'POST',
        body: {
          title: lotTitle.trim() || 'Opening lot',
          description: 'Listed from the mobile app.',
          category,
          video_url: videoUrl.trim(),
          starting_price: String(Math.max(1, Number(startPrice) || 1)),
          buy_now_price: buyNow ? String(Number(buyNow)) : null,
        },
        token,
      });
      // Persist the lot as a store listing too, so it stays available in
      // My Listings and inside Schedule Show afterwards (previously the
      // quick form created only a backend product and the lot vanished
      // from the scheduling flow).
      try {
        const s = await loadStore();
        const now = new Date().toISOString();
        s.listings = [
          {
            id: uid('listing'),
            title: lotTitle.trim() || 'Opening lot',
            description: '',
            category,
            condition: 'As described',
            format: buyNow ? 'buy_now' : 'auction',
            startingBid: startPrice,
            fixedPrice: buyNow || '',
            quantity: 1,
            sequentialLots: false,
            suddenDeath: false,
            allowPreBids: true,
            acceptOffers: false,
            media: videoUrl.trim() ? [{ kind: 'video', url: videoUrl.trim(), name: 'Product video' }] : [],
            showIds: [],
            productId: prod.id,
            streamId: stream.id,
            createdAt: now,
            updatedAt: now,
          },
          ...s.listings,
        ];
        await saveStore(s);
        setSellerStore(s);
      } catch {
        // store persistence is best-effort; the live product already exists
      }
      await apiJson(`/streams/${stream.id}/status`, {
        method: 'PATCH',
        body: { status: 'live' },
        token,
      }).catch(() => {});
      router.push(`/room/${stream.id}` as Href);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not go live');
    } finally {
      setBusy(false);
    }
  };

  return (
    <ScrollView contentContainerStyle={[styles.content, { paddingBottom: TAB_BAR_BASE_HEIGHT + insets.bottom + 40 }]}>
      <Text style={styles.h}>Seller Hub</Text>
      <Text style={styles.muted}>
        Create a show, then pin each lot in the room to start its {AUCTION_SECONDS}-second auction.
      </Text>

      <View style={styles.card}>
        <Text style={styles.label}>Seller Hub</Text>

        {hubStats ? (
          <>
            <View style={styles.statGrid}>
              {[
                { label: 'Sales', value: money(hubStats.sales) },
                { label: 'Orders', value: String(hubStats.orders) },
                { label: 'Payout pending', value: money(hubStats.payoutPending) },
                { label: 'Items sold', value: String(hubStats.itemsSold) },
              ].map((t) => (
                <View key={t.label} style={styles.statTile}>
                  <Text style={styles.statValue} numberOfLines={1}>{t.value}</Text>
                  <Text style={styles.statLabel}>{t.label}</Text>
                </View>
              ))}
            </View>
            <Text style={styles.statNote}>Payout pending = sales still awaiting buyer payment.</Text>
          </>
        ) : (
          <View style={styles.statLoading}>
            <ActivityIndicator color={C.yellow} />
            <Text style={styles.muted}>Loading your stats…</Text>
          </View>
        )}

        <View style={styles.hubRow}>
          <Pressable style={styles.hubBtn} onPress={() => router.push('/seller/create' as Href)}>
            <Text style={styles.hubBtnText}>＋ Create Listing</Text>
          </Pressable>
          <Pressable style={styles.hubBtn} onPress={() => router.push('/seller/schedule' as Href)}>
            <Text style={styles.hubBtnText}>📅 Schedule Show</Text>
          </Pressable>
        </View>
        <View style={styles.hubRow}>
          <Pressable style={styles.hubBtn} onPress={() => router.push('/seller/shipping' as Href)}>
            <Text style={styles.hubBtnText}>🚚 Shipping profiles</Text>
          </Pressable>
          <Pressable style={styles.hubBtn} onPress={() => router.push('/(tabs)/orders' as Href)}>
            <Text style={styles.hubBtnText}>📦 Orders</Text>
          </Pressable>
        </View>

        <Text style={styles.label}>My listings ({sellerStore?.listings.length ?? 0})</Text>
        {(sellerStore?.listings ?? []).length === 0 ? (
          <Text style={styles.muted}>None yet — create your first listing above.</Text>
        ) : (
          (sellerStore?.listings ?? []).map((l) => (
            <View key={l.id} style={styles.hubItem}>
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text style={styles.showTitle} numberOfLines={1}>{l.title}</Text>
                <Text style={styles.muted}>
                  {l.format === 'auction' ? '🔨 Auction' : l.format === 'buy_now' ? '🛍️ Buy Now' : '🎁 Giveaway'} · £{listingPrice(l) || 0}
                  {l.quantity > 1 ? ` · qty ${l.quantity}` : ''}{l.productId ? ' · published' : ''}
                </Text>
              </View>
              <Pressable
                style={styles.smallBtn}
                onPress={() => router.push({ pathname: '/seller/create', params: { editId: l.id } } as Href)}
              >
                <Text style={styles.smallBtnText}>Edit</Text>
              </Pressable>
              <Pressable style={styles.smallBtn} onPress={() => void deleteListing(l.id)}>
                <Text style={styles.smallBtnText}>Delete</Text>
              </Pressable>
            </View>
          ))
        )}

        <Text style={styles.label}>Scheduled shows ({sellerStore?.shows.length ?? 0})</Text>
        {(sellerStore?.shows ?? []).length === 0 ? (
          <Text style={styles.muted}>Nothing scheduled — tap Schedule Show above.</Text>
        ) : (
          (sellerStore?.shows ?? []).map((s) => {
            const bucket = showBucket(s);
            return (
              <View key={s.id} style={styles.hubItem}>
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text style={styles.showTitle} numberOfLines={1}>{s.title}</Text>
                  <Text style={styles.muted}>
                    {new Date(s.dateTime).toLocaleString('en-GB')} · {s.listingIds.length} listing{s.listingIds.length === 1 ? '' : 's'} · {bucket}
                  </Text>
                </View>
                {bucket === 'live' && s.streamId ? (
                  <Pressable style={styles.smallBtn} onPress={() => router.push(`/room/${s.streamId}` as Href)}>
                    <Text style={styles.smallBtnText}>Open</Text>
                  </Pressable>
                ) : bucket !== 'live' ? (
                  <Pressable
                    style={[styles.smallBtn, styles.smallBtnYellow]}
                    onPress={() => router.push({ pathname: '/seller/prelive', params: { showId: s.id } } as Href)}
                  >
                    <Text style={styles.smallBtnText}>Go Live</Text>
                  </Pressable>
                ) : null}
                <Pressable style={styles.smallBtn} onPress={() => void deleteStoreShow(s.id)}>
                  <Text style={styles.smallBtnText}>Delete</Text>
                </Pressable>
              </View>
            );
          })
        )}
      </View>

      <View style={styles.card}>
        <Text style={styles.label}>Show title</Text>
        <TextInput style={styles.input} value={title} onChangeText={setTitle} placeholder="Friday night grails" placeholderTextColor={C.muted} />
        <Text style={styles.label}>Category</Text>
        <View style={styles.chips}>
          {CATEGORIES.filter((c) => c !== 'All').map((c) => (
            <Pressable key={c} onPress={() => setCategory(c)} style={[styles.chip, category === c && styles.chipActive]}>
              <Text style={[styles.chipText, category === c && styles.chipTextActive]}>{c}</Text>
            </Pressable>
          ))}
        </View>
        <Text style={styles.label}>First lot title</Text>
        <TextInput style={styles.input} value={lotTitle} onChangeText={setLotTitle} placeholder="What are you selling first?" placeholderTextColor={C.muted} />
        <Text style={styles.label}>Starting price (£)</Text>
        <TextInput style={styles.input} keyboardType="numeric" value={startPrice} onChangeText={setStartPrice} />
        <Text style={styles.label}>Buy Now price (£, optional)</Text>
        <TextInput style={styles.input} keyboardType="numeric" value={buyNow} onChangeText={setBuyNow} placeholder="Leave blank for auction only" placeholderTextColor={C.muted} />
        <Text style={styles.label}>Product video link (MP4/WebM, optional)</Text>
        <TextInput style={styles.input} autoCapitalize="none" autoCorrect={false} value={videoUrl} onChangeText={setVideoUrl} placeholder="https://…/product-video.mp4" placeholderTextColor={C.muted} />
        <Text style={styles.muted}>🎥 The video plays for viewers in the room while this lot is being auctioned.</Text>
        {error ? <Text style={styles.error}>{error}</Text> : null}
        <Pressable style={styles.btn} onPress={goLive} disabled={busy}>
          {busy ? <ActivityIndicator color="#fff" /> : <Text style={styles.btnText}>🔴 Go live</Text>}
        </Pressable>
      </View>

      <View style={styles.card}>
        <Text style={styles.label}>My shows</Text>
        {myShows.length === 0 ? (
          <Text style={styles.muted}>No shows yet — create your first one above.</Text>
        ) : (
          myShows.map((s) => (
            <View key={s.id} style={styles.showRow}>
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text style={styles.showTitle} numberOfLines={1}>{s.title}</Text>
                <Text style={styles.muted}>{s.status} · {s.category || 'Collectibles'}</Text>
              </View>
              <Pressable style={styles.smallBtn} onPress={() => router.push(`/room/${s.id}` as Href)}>
                <Text style={styles.smallBtnText}>Open</Text>
              </Pressable>
              {s.status === 'live' ? (
                <Pressable style={[styles.smallBtn, styles.smallBtnDark]} onPress={() => void setShowStatus(s.id, 'ended')}>
                  <Text style={styles.smallBtnTextDark}>End</Text>
                </Pressable>
              ) : (
                <Pressable style={[styles.smallBtn, styles.smallBtnYellow]} onPress={() => void setShowStatus(s.id, 'live')}>
                  <Text style={styles.smallBtnText}>Go Live</Text>
                </Pressable>
              )}
            </View>
          ))
        )}
      </View>

      <View style={styles.card}>
        <Text style={styles.label}>Add a lot to a show</Text>
        {myShows.length === 0 ? (
          <Text style={styles.muted}>Create a show first, then add lots to it here.</Text>
        ) : (
          <>
            <View style={styles.chips}>
              {myShows.map((s) => (
                <Pressable
                  key={s.id}
                  onPress={() => setSelectedShowId(s.id)}
                  style={[styles.chip, selectedShowId === s.id && styles.chipActive]}
                >
                  <Text style={[styles.chipText, selectedShowId === s.id && styles.chipTextActive]} numberOfLines={1}>
                    {s.title}
                  </Text>
                </Pressable>
              ))}
            </View>
            <Text style={styles.label}>Lot title</Text>
            <TextInput style={styles.input} value={prodTitle} onChangeText={setProdTitle} placeholder="What are you selling?" placeholderTextColor={C.muted} />
            <Text style={styles.label}>Starting price (£)</Text>
            <TextInput style={styles.input} keyboardType="numeric" value={prodPrice} onChangeText={setProdPrice} />
            <Text style={styles.label}>Buy Now price (£, optional)</Text>
            <TextInput style={styles.input} keyboardType="numeric" value={prodBuyNow} onChangeText={setProdBuyNow} placeholder="Leave blank for auction only" placeholderTextColor={C.muted} />
            {prodMsg ? <Text style={styles.muted}>{prodMsg}</Text> : null}
            <Pressable style={styles.btn} onPress={addProduct} disabled={prodBusy || !selectedShowId}>
              {prodBusy ? <ActivityIndicator color="#fff" /> : <Text style={styles.btnText}>＋ Add lot</Text>}
            </Pressable>
          </>
        )}
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  center: { flex: 1, backgroundColor: C.bg, padding: 20, gap: 12, justifyContent: 'center' },
  content: { padding: 16, gap: 12, backgroundColor: C.bg, flexGrow: 1 },
  h: { color: C.text, fontSize: 28, fontWeight: '800' },
  statGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 4 },
  statTile: { width: '48.5%', backgroundColor: C.input, borderRadius: 14, paddingHorizontal: 14, paddingVertical: 12 },
  statValue: { color: C.text, fontSize: 20, fontWeight: '800' },
  statLabel: { color: C.muted, fontSize: 12, fontWeight: '700', textTransform: 'uppercase', letterSpacing: 0.4, marginTop: 3 },
  statNote: { color: C.muted, fontSize: 12, marginTop: 2 },
  statLoading: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 10 },
  muted: { color: C.muted, lineHeight: 20 },
  card: {
    backgroundColor: '#ffffff', borderColor: C.border, borderWidth: 1,
    borderRadius: 18, padding: 16, gap: 8,
  },
  label: { color: C.text, fontWeight: '700', marginTop: 6 },
  input: {
    backgroundColor: C.input, borderColor: C.border, borderWidth: 1.5,
    borderRadius: 12, paddingHorizontal: 14, paddingVertical: 11, color: C.text,
  },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: { backgroundColor: C.input, borderRadius: 999, paddingHorizontal: 12, paddingVertical: 8 },
  chipActive: { backgroundColor: C.pink },
  chipText: { color: '#333333', fontWeight: '700', fontSize: 12 },
  chipTextActive: { color: '#fff' },
  error: { color: '#b91c1c', backgroundColor: '#fef2f2', borderRadius: 10, padding: 9 },
  btn: { backgroundColor: C.yellow, borderRadius: 999, paddingVertical: 13, alignItems: 'center', marginTop: 8 },
  btnText: { color: C.onYellow, fontWeight: '800', fontSize: 16 },
  hubRow: { flexDirection: 'row', gap: 10, marginBottom: 6 },
  hubBtn: { flex: 1, backgroundColor: C.yellow, borderWidth: 1.5, borderColor: C.text, borderRadius: 14, paddingVertical: 13, alignItems: 'center' },
  hubBtnText: { color: C.text, fontWeight: '800', fontSize: 14 },
  hubItem: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: C.border },
  showRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: C.border },
  showTitle: { color: C.text, fontWeight: '800', fontSize: 15 },
  smallBtn: { borderWidth: 1.5, borderColor: '#d9d9d9', borderRadius: 999, paddingHorizontal: 14, paddingVertical: 8 },
  smallBtnYellow: { backgroundColor: C.yellow, borderColor: C.text },
  smallBtnDark: { backgroundColor: C.text, borderColor: C.text },
  smallBtnText: { color: C.text, fontWeight: '800', fontSize: 13 },
  smallBtnTextDark: { color: C.yellow, fontWeight: '800', fontSize: 13 },
});

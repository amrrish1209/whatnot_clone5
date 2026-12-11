import { useCallback, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { useFocusEffect, useRouter, type Href } from 'expo-router';

import { AUCTION_SECONDS, C, CATEGORIES, StreamRaw, User, apiJson, clearSession, loadSession } from '../../lib/api';

export default function SellScreen() {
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

  useFocusEffect(
    useCallback(() => {
      loadSession().then(({ user: u, token: t }) => {
        setUser(u);
        setToken(t);
      });
    }, []),
  );

  if (!user) {
    return (
      <View style={styles.center}>
        <Text style={styles.h}>Sell live on Whatnot</Text>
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
      await apiJson(`/streams/${stream.id}/products`, {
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
    <ScrollView contentContainerStyle={styles.content}>
      <Text style={styles.h}>Seller Studio</Text>
      <Text style={styles.muted}>
        Create a show, then pin each lot in the room to start its {AUCTION_SECONDS}-second auction.
      </Text>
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
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  center: { flex: 1, backgroundColor: C.bg, padding: 20, gap: 12, justifyContent: 'center' },
  content: { padding: 16, gap: 12, backgroundColor: C.bg, flexGrow: 1 },
  h: { color: '#111111', fontSize: 22, fontWeight: '800' },
  muted: { color: C.muted, lineHeight: 20 },
  card: {
    backgroundColor: '#ffffff', borderColor: C.border, borderWidth: 1,
    borderRadius: 18, padding: 16, gap: 8,
  },
  label: { color: '#111111', fontWeight: '700', marginTop: 6 },
  input: {
    backgroundColor: '#f1f1f1', borderColor: C.border, borderWidth: 1.5,
    borderRadius: 12, paddingHorizontal: 14, paddingVertical: 11, color: '#111111',
  },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: { backgroundColor: '#f1f1f1', borderRadius: 999, paddingHorizontal: 12, paddingVertical: 8 },
  chipActive: { backgroundColor: C.pink },
  chipText: { color: '#333333', fontWeight: '700', fontSize: 12 },
  chipTextActive: { color: '#fff' },
  error: { color: '#b91c1c', backgroundColor: '#fef2f2', borderRadius: 10, padding: 9 },
  btn: { backgroundColor: C.pink, borderRadius: 999, paddingVertical: 13, alignItems: 'center', marginTop: 8 },
  btnText: { color: '#fff', fontWeight: '800', fontSize: 16 },
});

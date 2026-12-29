import { useCallback, useState } from 'react';
import {
  ActivityIndicator,
  Image,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useFocusEffect, useLocalSearchParams, useRouter, type Href } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as ImagePicker from 'expo-image-picker';

import { C, CATEGORIES, loadSession, mediaSrc, uploadMediaImage } from '../../lib/api';
import {
  Listing,
  ScheduledShow,
  SellerStore,
  listingPrice,
  loadStore,
  saveStore,
  showBucket,
  uid,
} from '../../lib/store';

function fmtDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** Typing-free date picker options: today through the next 30 days. */
function nextDays(count: number): { iso: string; label: string }[] {
  const out: { iso: string; label: string }[] = [];
  for (let i = 0; i < count; i++) {
    const d = new Date();
    d.setDate(d.getDate() + i);
    out.push({
      iso: `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`,
      label:
        i === 0
          ? 'Today'
          : i === 1
            ? 'Tomorrow'
            : d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' }),
    });
  }
  return out;
}

export default function ScheduleShowScreen() {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const params = useLocalSearchParams<{ preselectListingId?: string; fromAddToShow?: string }>();
  const preselectListingId = params.preselectListingId as string | undefined;
  const fromAddToShow = params.fromAddToShow === '1';
  const [store, setStore] = useState<SellerStore | null>(null);
  const [title, setTitle] = useState('');
  const [category, setCategory] = useState('Collectibles');
  const [date, setDate] = useState(() => {
    const t = new Date(Date.now() + 24 * 3600 * 1000);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}`;
  });
  const [hour, setHour] = useState(19);
  const [minute, setMinute] = useState(0);
  const [doneMsg, setDoneMsg] = useState('');
  const [visibility, setVisibility] = useState<'public' | 'followers'>('public');
  const [combined, setCombined] = useState(true);
  const [coverUrl, setCoverUrl] = useState('');
  const [picked, setPicked] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const refresh = useCallback(async () => {
    const s = await loadStore();
    setStore(s);
    // Arriving via "Add to Show" on the listing-success screen: keep
    // going — that listing stays picked in the running order.
    if (preselectListingId && s.listings.some((l) => l.id === preselectListingId)) {
      setPicked((prev) => (prev.includes(preselectListingId) ? prev : [preselectListingId]));
    }
  }, [preselectListingId]);

  useFocusEffect(
    useCallback(() => {
      void refresh();
    }, [refresh]),
  );

  const togglePick = (id: string) =>
    setPicked((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));

  // Show cover: pick from the gallery and upload it (same media endpoint as
  // listing photos). Optional — cards fall back to bundled category art.
  const pickCover = async () => {
    setErr('');
    try {
      const { user, token } = await loadSession();
      if (!user || !token) return setErr('Log in as a seller first (Account tab).');
      try {
        await ImagePicker.requestMediaLibraryPermissionsAsync();
      } catch {
        // the system picker can still open without the broad permission
      }
      const picked = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        allowsEditing: true,
        aspect: [3, 4],
        quality: 0.85,
      });
      if (picked.canceled || !picked.assets?.length) return;
      const a = picked.assets[0];
      setBusy(true);
      const url = await uploadMediaImage(token, a.uri, a.fileName || 'cover.jpg', a.mimeType || 'image/jpeg');
      setCoverUrl(url);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not upload the cover image');
    } finally {
      setBusy(false);
    }
  };

  const create = async () => {
    if (!title.trim()) return setErr('Give your show a title.');
    const rawDate = date.trim();
    let isoDate = '';
    const m1 = rawDate.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    const m2 = rawDate.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
    if (m1) isoDate = rawDate;
    else if (m2) isoDate = `${m2[3]}-${m2[2].padStart(2, '0')}-${m2[1].padStart(2, '0')}`;
    if (!isoDate) return setErr('Date could not be read — use 2026-12-20 or 20-12-2026.');
    const hhmm = `${pad2(hour)}:${pad2(minute)}`;
    setBusy(true);
    setErr('');
    try {
      const s = await loadStore();
      const now = new Date().toISOString();
      const show: ScheduledShow = {
        id: uid('show'),
        title: title.trim(),
        description: '',
        category,
        dateTime: `${isoDate}T${hhmm}`,
        coverUrl: coverUrl || undefined,
        visibility,
        combinedShipping: combined,
        listingIds: picked,
        status: 'scheduled',
        createdAt: now,
        updatedAt: now,
      };
      s.shows = [show, ...s.shows];
      for (const l of s.listings) {
        if (picked.includes(l.id) && !l.showIds.includes(show.id)) l.showIds = [...l.showIds, show.id];
      }
      await saveStore(s);
      setStore(s);
      setTitle('');
      setPicked([]);
      setDoneMsg(`✓ "${show.title}" scheduled — find it in My shows below.`);
      if (fromAddToShow) {
        // Continuous flow from Add to Show: straight to the live
        // (pre-live) page instead of dropping back down.
        router.replace({ pathname: '/seller/prelive', params: { showId: show.id } } as Href);
      } else {
        router.replace({ pathname: '/seller/show-success', params: { showId: show.id } } as Href);
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not schedule show');
    } finally {
      setBusy(false);
    }
  };

  const toggleBookmark = async (showId: string) => {
    const s = await loadStore();
    const has = s.bookmarks.includes(showId);
    s.bookmarks = has ? s.bookmarks.filter((b) => b !== showId) : [...s.bookmarks, showId];
    await saveStore(s);
    setStore(s);
  };

  const removeShow = async (showId: string) => {
    const s = await loadStore();
    s.shows = s.shows.filter((x) => x.id !== showId);
    for (const l of s.listings) l.showIds = l.showIds.filter((x) => x !== showId);
    await saveStore(s);
    setStore(s);
  };

  const listings: Listing[] = store?.listings ?? [];
  const shows = [...(store?.shows ?? [])].sort((a, b) => a.dateTime.localeCompare(b.dateTime));

  return (
    <ScrollView contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + 40 }]}>
      <Text style={styles.h}>Schedule a show</Text>

      <Text style={styles.label}>Show title</Text>
      <TextInput style={styles.input} value={title} onChangeText={setTitle} placeholder="Weekend Grails Live" placeholderTextColor={C.muted} />

      <Text style={styles.label}>Show cover (optional)</Text>
      <View style={styles.coverRow}>
        {coverUrl ? (
          <Image source={{ uri: mediaSrc(coverUrl) }} style={styles.coverPreview} resizeMode="cover" />
        ) : (
          <View style={styles.coverEmpty}>
            <Text style={styles.coverEmptyText}>3:4</Text>
          </View>
        )}
        <Pressable style={styles.coverBtn} onPress={pickCover} disabled={busy}>
          <Text style={styles.coverBtnText}>{coverUrl ? 'Change cover' : '＋ Upload cover'}</Text>
        </Pressable>
        {coverUrl ? (
          <Pressable onPress={() => setCoverUrl('')} hitSlop={8}>
            <Text style={styles.coverRemove}>Remove</Text>
          </Pressable>
        ) : null}
      </View>
      <Text style={styles.label}>Category</Text>
      <View style={styles.chips}>
        {CATEGORIES.filter((c) => c !== 'All').map((c) => (
          <Pressable key={c} onPress={() => setCategory(c)} style={[styles.chip, category === c && styles.chipActive]}>
            <Text style={[styles.chipText, category === c && styles.chipTextActive]}>{c}</Text>
          </Pressable>
        ))}
      </View>

      <Text style={styles.label}>Date</Text>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chipRow}>
        {nextDays(30).map((o) => (
          <Pressable key={o.iso} onPress={() => setDate(o.iso)} style={[styles.chip, date === o.iso && styles.chipActive]}>
            <Text style={[styles.chipText, date === o.iso && styles.chipTextActive]}>{o.label}</Text>
          </Pressable>
        ))}
      </ScrollView>

      <Text style={styles.label}>Start time</Text>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chipRow}>
        {Array.from({ length: 12 }, (_, k) => 10 + k).map((h) => (
          <Pressable key={h} onPress={() => setHour(h)} style={[styles.chip, hour === h && styles.chipActive]}>
            <Text style={[styles.chipText, hour === h && styles.chipTextActive]}>
              {h > 12 ? h - 12 : h} {h >= 12 ? 'PM' : 'AM'}
            </Text>
          </Pressable>
        ))}
      </ScrollView>
      <View style={styles.chips}>
        {[0, 15, 30, 45].map((m) => (
          <Pressable key={m} onPress={() => setMinute(m)} style={[styles.chip, minute === m && styles.chipActive]}>
            <Text style={[styles.chipText, minute === m && styles.chipTextActive]}>:{pad2(m)}</Text>
          </Pressable>
        ))}
      </View>

      <Text style={styles.label}>Visibility</Text>
      <View style={styles.chips}>
        <Pressable onPress={() => setVisibility('public')} style={[styles.chip, visibility === 'public' && styles.chipActive]}>
          <Text style={[styles.chipText, visibility === 'public' && styles.chipTextActive]}>Public</Text>
        </Pressable>
        <Pressable onPress={() => setVisibility('followers')} style={[styles.chip, visibility === 'followers' && styles.chipActive]}>
          <Text style={[styles.chipText, visibility === 'followers' && styles.chipTextActive]}>Followers only</Text>
        </Pressable>
      </View>

      <View style={styles.switchRow}>
        <Text style={styles.switchLabel}>Combined shipping for buyers</Text>
        <Switch value={combined} onValueChange={setCombined} trackColor={{ true: C.text }} />
      </View>

      <Text style={styles.label}>Listings in this show (tap to include, in order)</Text>
      {listings.length === 0 ? (
        <Text style={styles.muted}>No listings yet — create one first, then schedule it here or go live straight away.</Text>
      ) : (
        listings.map((l) => {
          const on = picked.includes(l.id);
          return (
            <Pressable key={l.id} style={[styles.pickRow, on && styles.pickRowOn]} onPress={() => togglePick(l.id)}>
              <Text style={styles.pickCheck}>{on ? '☑' : '☐'}</Text>
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text style={styles.pickTitle} numberOfLines={1}>{l.title}</Text>
                <Text style={styles.muted}>
                  {l.format === 'auction' ? '🔨 Auction' : l.format === 'buy_now' ? '🛍️ Buy Now' : '🎁 Giveaway'} · £{listingPrice(l) || 0}
                  {l.quantity > 1 ? ` · qty ${l.quantity}` : ''}
                </Text>
              </View>
            </Pressable>
          );
        })
      )}

      {err ? <Text style={styles.error}>{err}</Text> : null}
      {doneMsg ? <Text style={styles.ok}>{doneMsg}</Text> : null}
      <Pressable style={styles.btn} onPress={create} disabled={busy}>
        {busy ? <ActivityIndicator color="#fff" /> : <Text style={styles.btnText}>Schedule show</Text>}
      </Pressable>

      <Text style={styles.h2}>My shows</Text>
      {!store ? (
        <ActivityIndicator color={C.pink} />
      ) : shows.length === 0 ? (
        <Text style={styles.muted}>No scheduled shows yet.</Text>
      ) : (
        shows.map((s) => {
          const bucket = showBucket(s);
          return (
            <View key={s.id} style={styles.showCard}>
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text style={styles.showTitle} numberOfLines={1}>{s.title}</Text>
                <Text style={styles.muted}>
                  {fmtDate(s.dateTime)} · {s.listingIds.length} listing{s.listingIds.length === 1 ? '' : 's'} · {s.visibility === 'public' ? 'Public' : 'Followers only'}
                </Text>
              </View>
              <Pressable onPress={() => void toggleBookmark(s.id)} hitSlop={8} accessibilityLabel="Bookmark show">
                <Text style={{ fontSize: 18 }}>{(store?.bookmarks ?? []).includes(s.id) ? '🔖' : '☆'}</Text>
              </Pressable>
              <View style={[styles.bucketPill, bucket === 'live' && styles.bucketLive]}>
                <Text style={styles.bucketText}>{bucket.toUpperCase()}</Text>
              </View>
              {bucket !== 'live' ? (
                <Pressable
                  style={styles.goBtn}
                  onPress={() => router.push({ pathname: '/seller/rehearsal', params: { showId: s.id } } as Href)}
                >
                  <Text style={styles.goBtnText}>🎭 Rehearse</Text>
                </Pressable>
              ) : null}
              {bucket !== 'live' ? (
                <Pressable
                  style={styles.goBtn}
                  onPress={() => router.push({ pathname: '/seller/prelive', params: { showId: s.id } } as Href)}
                >
                  <Text style={styles.goBtnText}>Go Live</Text>
                </Pressable>
              ) : s.streamId ? (
                <Pressable style={styles.goBtn} onPress={() => router.push(`/room/${s.streamId}` as Href)}>
                  <Text style={styles.goBtnText}>Open</Text>
                </Pressable>
              ) : null}
              <Pressable style={styles.delBtn} onPress={() => void removeShow(s.id)}>
                <Text style={styles.delBtnText}>Delete</Text>
              </Pressable>
            </View>
          );
        })
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: { padding: 16, backgroundColor: C.bg, flexGrow: 1, paddingBottom: 40 },
  h: { color: C.text, fontSize: 22, fontWeight: '800', marginBottom: 4 },
  h2: { color: C.text, fontSize: 18, fontWeight: '800', marginTop: 26, marginBottom: 10 },
  label: { color: C.text, fontWeight: '700', marginTop: 14, marginBottom: 6 },
  input: { backgroundColor: C.input, borderColor: C.border, borderWidth: 1.5, borderRadius: 12, paddingHorizontal: 14, paddingVertical: 11, color: C.text },
  row2: { flexDirection: 'row', gap: 10 },
  chipRow: { flexDirection: 'row', gap: 8, paddingRight: 8 },
  coverRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  coverPreview: { width: 72, height: 96, borderRadius: 12, backgroundColor: C.input },
  coverEmpty: { width: 72, height: 96, borderRadius: 12, backgroundColor: C.input, alignItems: 'center', justifyContent: 'center' },
  coverEmptyText: { color: C.muted, fontWeight: '800' },
  coverBtn: { backgroundColor: C.yellow, borderRadius: 999, paddingHorizontal: 16, paddingVertical: 10 },
  coverBtnText: { color: C.onYellow, fontWeight: '800', fontSize: 13 },
  coverRemove: { color: C.error, fontWeight: '700', fontSize: 13 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: { backgroundColor: C.input, borderRadius: 999, paddingHorizontal: 14, paddingVertical: 8 },
  chipActive: { backgroundColor: C.text },
  chipText: { color: '#333333', fontWeight: '700', fontSize: 13 },
  chipTextActive: { color: '#fff' },
  switchRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingVertical: 12, marginTop: 8, borderBottomWidth: 1, borderBottomColor: C.border },
  switchLabel: { color: C.text, fontWeight: '600', flex: 1, paddingRight: 12 },
  pickRow: { flexDirection: 'row', alignItems: 'center', gap: 10, padding: 12, borderRadius: 14, borderWidth: 1.5, borderColor: C.border, marginBottom: 8 },
  pickRowOn: { borderColor: C.text, backgroundColor: '#fffbe6' },
  pickCheck: { fontSize: 20, color: C.text },
  pickTitle: { color: C.text, fontWeight: '700', fontSize: 15 },
  muted: { color: C.muted, fontSize: 13 },
  error: { color: '#b91c1c', backgroundColor: '#fef2f2', borderRadius: 10, padding: 9, marginTop: 12 },
  ok: { color: '#15803d', fontWeight: '700', marginTop: 10 },
  btn: { backgroundColor: C.text, borderRadius: 999, paddingVertical: 14, alignItems: 'center', marginTop: 16 },
  btnText: { color: '#fff', fontWeight: '800', fontSize: 16 },
  showCard: { flexDirection: 'row', alignItems: 'center', gap: 10, padding: 12, borderRadius: 14, borderWidth: 1.5, borderColor: C.border, marginBottom: 8 },
  showTitle: { color: C.text, fontWeight: '800', fontSize: 15 },
  bucketPill: { backgroundColor: C.input, borderRadius: 999, paddingHorizontal: 10, paddingVertical: 4 },
  bucketLive: { backgroundColor: C.live },
  bucketText: { color: C.text, fontWeight: '800', fontSize: 10 },
  goBtn: { backgroundColor: C.yellow, borderRadius: 999, paddingHorizontal: 14, paddingVertical: 8 },
  goBtnText: { color: C.text, fontWeight: '800', fontSize: 13 },
  delBtn: { paddingHorizontal: 6, paddingVertical: 8 },
  delBtnText: { color: '#b91c1c', fontWeight: '700', fontSize: 13 },
});

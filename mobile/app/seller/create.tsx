import { useEffect, useState } from 'react';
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
import * as ImagePicker from 'expo-image-picker';
import { useLocalSearchParams, useRouter } from 'expo-router';

import { C, CATEGORIES, apiBase, loadSession, mediaSrc } from '../../lib/api';
import { Listing, ListingFormat, MediaItem, ShippingProfile, loadStore, saveStore, uid } from '../../lib/store';

const CONDITIONS = ['New', 'Used — like new', 'Used — good', 'As described'];
const DURATIONS = [10, 15, 30, 60];

export default function CreateListingScreen() {
  const router = useRouter();
  const params = useLocalSearchParams<{ editId?: string }>();
  const editId = params.editId as string | undefined;
  const [profiles, setProfiles] = useState<ShippingProfile[]>([]);
  const [shippingId, setShippingId] = useState('');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [category, setCategory] = useState('Collectibles');
  const [condition, setCondition] = useState('Used — like new');
  const [format, setFormat] = useState<ListingFormat>('auction');
  const [price, setPrice] = useState('10');
  const [quantity, setQuantity] = useState('1');
  const [duration, setDuration] = useState(30);
  const [sequential, setSequential] = useState(true);
  const [preBids, setPreBids] = useState(true);
  const [offers, setOffers] = useState(false);
  const [suddenDeath, setSuddenDeath] = useState(false);
  const [videoUrl, setVideoUrl] = useState('');
  const [media, setMedia] = useState<MediaItem[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  // Load shipping profiles + prefill when editing an existing listing.
  useEffect(() => {
    (async () => {
      const s = await loadStore();
      setProfiles(s.shippingProfiles);
      if (!editId) return;
      const l = s.listings.find((x) => x.id === editId);
      if (!l) return;
      setTitle(l.title);
      setDescription(l.description || '');
      setCategory(l.category || 'Collectibles');
      setCondition(l.condition || 'Used — like new');
      setFormat(l.format);
      setPrice(l.format === 'buy_now' ? l.fixedPrice : l.startingBid);
      setQuantity(String(l.quantity || 1));
      setDuration(l.auctionDuration || 30);
      setSequential(l.sequentialLots !== false);
      setPreBids(!!l.allowPreBids);
      setOffers(!!l.acceptOffers);
      setSuddenDeath(!!l.suddenDeath);
      setShippingId(l.shippingProfileId || '');
      setMedia(l.media.filter((m) => m.kind === 'photo'));
      const vid = l.media.find((m) => m.kind === 'video');
      if (vid) setVideoUrl(vid.url);
    })();
  }, [editId]);

  const addPhoto = async () => {
    setErr('');
    try {
      const { user, token } = await loadSession();
      if (!user || !token) {
        setErr('Log in as a seller first (Account tab).');
        return;
      }
      // Don't hard-block on the pre-request: on modern Android the system
      // photo picker opens without the broad media permission, and the
      // request itself can report denied when the permission isn't
      // declared. Launch directly and let the picker prompt decide.
      try {
        await ImagePicker.requestMediaLibraryPermissionsAsync();
      } catch {
        // fall through to the picker
      }
      const picked = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        allowsEditing: true,
        quality: 0.8,
      });
      if (picked.canceled || !picked.assets?.length) return;
      const asset = picked.assets[0];
      setBusy(true);
      const form = new FormData();
      form.append(
        'file',
        { uri: asset.uri, name: asset.fileName || 'photo.jpg', type: asset.mimeType || 'image/jpeg' } as never,
      );
      const res = await fetch(`${apiBase()}/media/image`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: form,
      });
      const data = (await res.json().catch(() => null)) as { url?: string; detail?: string } | null;
      if (!res.ok || !data?.url) {
        throw new Error(typeof data?.detail === 'string' ? data.detail : `Upload failed (${res.status})`);
      }
      setMedia((prev) => [...prev, { kind: 'photo', url: data.url as string, name: asset.fileName || 'photo' }]);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not add photo');
    } finally {
      setBusy(false);
    }
  };

  const save = async () => {
    if (!title.trim()) {
      setErr('Give your listing a title.');
      return;
    }
    setBusy(true);
    setErr('');
    try {
      const store = await loadStore();
      const now = new Date().toISOString();
      const allMedia = [...media];
      if (videoUrl.trim()) allMedia.push({ kind: 'video', url: videoUrl.trim(), name: 'Product video' });
      const listing: Listing = {
        id: uid('listing'),
        title: title.trim(),
        description: description.trim(),
        category,
        condition,
        format,
        startingBid: format === 'buy_now' ? '' : price || '10',
        fixedPrice: format === 'buy_now' ? price || '10' : '',
        quantity: Math.max(1, Number(quantity) || 1),
        sequentialLots: format === 'auction' ? sequential : false,
        auctionDuration: format === 'auction' ? duration : undefined,
        suddenDeath,
        allowPreBids: format === 'auction' ? preBids : false,
        acceptOffers: offers,
        media: allMedia,
        shippingProfileId: shippingId || undefined,
        showIds: [],
        createdAt: now,
        updatedAt: now,
      };
      if (editId) {
        store.listings = store.listings.map((x) =>
          x.id === editId
            ? { ...x, ...listing, id: x.id, productId: x.productId, productIds: x.productIds, streamId: x.streamId, showIds: x.showIds, createdAt: x.createdAt }
            : x,
        );
      } else {
        store.listings = [listing, ...store.listings];
      }
      await saveStore(store);
      router.back();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not save listing');
    } finally {
      setBusy(false);
    }
  };

  return (
    <ScrollView contentContainerStyle={styles.content}>
      <Text style={styles.h}>{editId ? 'Edit listing' : 'Create listing'}</Text>

      <Text style={styles.label}>Photos</Text>
      <View style={styles.mediaRow}>
        {media.map((m, i) => (
          <Image key={i} source={{ uri: mediaSrc(m.url) }} style={styles.thumb} resizeMode="cover" />
        ))}
        <Pressable style={styles.addPhoto} onPress={addPhoto} disabled={busy}>
          <Text style={styles.addPhotoText}>＋ Photo</Text>
        </Pressable>
      </View>

      <Text style={styles.label}>Title</Text>
      <TextInput style={styles.input} value={title} onChangeText={setTitle} placeholder="Charizard Pokemon Card — Near Mint" placeholderTextColor={C.muted} />
      <Text style={styles.label}>Description</Text>
      <TextInput style={[styles.input, styles.multiline]} value={description} onChangeText={setDescription} placeholder="Condition, extras, shipping notes…" placeholderTextColor={C.muted} multiline />

      <Text style={styles.label}>Category</Text>
      <View style={styles.chips}>
        {CATEGORIES.filter((c) => c !== 'All').map((c) => (
          <Pressable key={c} onPress={() => setCategory(c)} style={[styles.chip, category === c && styles.chipActive]}>
            <Text style={[styles.chipText, category === c && styles.chipTextActive]}>{c}</Text>
          </Pressable>
        ))}
      </View>

      <Text style={styles.label}>Condition</Text>
      <View style={styles.chips}>
        {CONDITIONS.map((c) => (
          <Pressable key={c} onPress={() => setCondition(c)} style={[styles.chip, condition === c && styles.chipActive]}>
            <Text style={[styles.chipText, condition === c && styles.chipTextActive]}>{c}</Text>
          </Pressable>
        ))}
      </View>

      <Text style={styles.label}>Selling format</Text>
      <View style={styles.chips}>
        {(
          [
            ['auction', '🔨 Auction'],
            ['buy_now', '🛍️ Buy It Now'],
            ['giveaway', '🎁 Giveaway'],
          ] as [ListingFormat, string][]
        ).map(([f, label]) => (
          <Pressable key={f} onPress={() => setFormat(f)} style={[styles.chip, format === f && styles.chipActive]}>
            <Text style={[styles.chipText, format === f && styles.chipTextActive]}>{label}</Text>
          </Pressable>
        ))}
      </View>

      {format !== 'giveaway' ? (
        <>
          <Text style={styles.label}>{format === 'buy_now' ? 'Fixed price (£)' : 'Starting bid (£)'}</Text>
          <TextInput style={styles.input} keyboardType="numeric" value={price} onChangeText={setPrice} />
        </>
      ) : (
        <Text style={styles.muted}>Giveaways are free to enter — the winner is picked from entrants in your show.</Text>
      )}

      <Text style={styles.label}>Quantity</Text>
      <TextInput style={styles.input} keyboardType="numeric" value={quantity} onChangeText={setQuantity} />

      {format === 'auction' ? (
        <>
          <View style={styles.switchRow}>
            <Text style={styles.switchLabel}>Sequential lots (sell one by one as #1, #2…)</Text>
            <Switch value={sequential} onValueChange={setSequential} trackColor={{ true: '#111111' }} />
          </View>
          <Text style={styles.label}>Auction length</Text>
          <View style={styles.chips}>
            {DURATIONS.map((s) => (
              <Pressable key={s} onPress={() => setDuration(s)} style={[styles.chip, duration === s && styles.chipActive]}>
                <Text style={[styles.chipText, duration === s && styles.chipTextActive]}>{s}s</Text>
              </Pressable>
            ))}
          </View>
          <View style={styles.switchRow}>
            <Text style={styles.switchLabel}>Allow pre-bids before the show</Text>
            <Switch value={preBids} onValueChange={setPreBids} trackColor={{ true: '#111111' }} />
          </View>
        </>
      ) : null}

      <View style={styles.switchRow}>
        <Text style={styles.switchLabel}>Accept offers</Text>
        <Switch value={offers} onValueChange={setOffers} trackColor={{ true: '#111111' }} />
      </View>
      <View style={styles.switchRow}>
        <Text style={styles.switchLabel}>Sudden Death (timer never extends)</Text>
        <Switch value={suddenDeath} onValueChange={setSuddenDeath} trackColor={{ true: '#111111' }} />
      </View>

      <Text style={styles.label}>Shipping profile</Text>
      <View style={styles.chips}>
        <Pressable onPress={() => setShippingId('')} style={[styles.chip, shippingId === '' && styles.chipActive]}>
          <Text style={[styles.chipText, shippingId === '' && styles.chipTextActive]}>Default profile</Text>
        </Pressable>
        {profiles.map((p) => (
          <Pressable key={p.id} onPress={() => setShippingId(p.id)} style={[styles.chip, shippingId === p.id && styles.chipActive]}>
            <Text style={[styles.chipText, shippingId === p.id && styles.chipTextActive]}>
              {p.name}{p.costType === 'flat' && p.cost ? ` · £${p.cost}` : p.costType === 'free' ? ' · Free' : ''}
            </Text>
          </Pressable>
        ))}
      </View>

      <Text style={styles.label}>Product video link (optional)</Text>
      <TextInput style={styles.input} value={videoUrl} onChangeText={setVideoUrl} placeholder="https://…/product-video.mp4" placeholderTextColor={C.muted} autoCapitalize="none" autoCorrect={false} />

      {err ? <Text style={styles.error}>{err}</Text> : null}
      <Pressable style={styles.btn} onPress={save} disabled={busy}>
        {busy ? <ActivityIndicator color="#fff" /> : <Text style={styles.btnText}>{editId ? 'Save changes' : 'Save listing'}</Text>}
      </Pressable>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: { padding: 16, backgroundColor: C.bg, flexGrow: 1, paddingBottom: 40 },
  h: { color: C.text, fontSize: 22, fontWeight: '800', marginBottom: 8 },
  label: { color: C.text, fontWeight: '700', marginTop: 14, marginBottom: 6 },
  input: { backgroundColor: '#f1f1f1', borderColor: C.border, borderWidth: 1.5, borderRadius: 12, paddingHorizontal: 14, paddingVertical: 11, color: '#111111' },
  multiline: { minHeight: 70, textAlignVertical: 'top' },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: { backgroundColor: '#f1f1f1', borderRadius: 999, paddingHorizontal: 14, paddingVertical: 8 },
  chipActive: { backgroundColor: '#111111' },
  chipText: { color: '#333333', fontWeight: '700', fontSize: 13 },
  chipTextActive: { color: '#fff' },
  switchRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: C.border },
  switchLabel: { color: C.text, fontWeight: '600', flex: 1, paddingRight: 12 },
  mediaRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, alignItems: 'center' },
  thumb: { width: 72, height: 72, borderRadius: 12, backgroundColor: '#f1f1f1' },
  addPhoto: { width: 72, height: 72, borderRadius: 12, borderWidth: 1.5, borderColor: C.border, borderStyle: 'dashed', alignItems: 'center', justifyContent: 'center', backgroundColor: '#fafafa' },
  addPhotoText: { color: C.text, fontWeight: '800', fontSize: 13 },
  muted: { color: C.muted },
  error: { color: '#b91c1c', backgroundColor: '#fef2f2', borderRadius: 10, padding: 9, marginTop: 12 },
  btn: { backgroundColor: '#111111', borderRadius: 999, paddingVertical: 14, alignItems: 'center', marginTop: 18 },
  btnText: { color: '#fff', fontWeight: '800', fontSize: 16 },
});

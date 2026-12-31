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
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { C, CATEGORIES, apiJson, loadSession, mediaSrc, uploadMediaImage } from '../../lib/api';
import { DropdownField } from '../../lib/DropdownField';
import { Listing, ListingFormat, MediaItem, ShippingProfile, loadStore, saveStore, subcategoriesFor, uid } from '../../lib/store';

const CONDITIONS = ['New', 'Used — like new', 'Used — good', 'As described'];
const DURATIONS = [10, 15, 30, 60];
const GIVEAWAY_DURATIONS = [30, 60, 120, 300];

export default function CreateListingScreen() {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const params = useLocalSearchParams<{ editId?: string }>();
  const editId = params.editId as string | undefined;
  const [profiles, setProfiles] = useState<ShippingProfile[]>([]);
  const [shippingId, setShippingId] = useState('');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [category, setCategory] = useState('Collectibles');
  const [subcategory, setSubcategory] = useState('');
  const [condition, setCondition] = useState('Used — like new');
  const [format, setFormat] = useState<ListingFormat>('auction');
  const [price, setPrice] = useState('10');
  const [quantity, setQuantity] = useState('1');
  const [duration, setDuration] = useState(10);
  const [giveawayDuration, setGiveawayDuration] = useState(60);
  const [sequential, setSequential] = useState(false); // seller choice, OFF by default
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
      setSubcategory(l.subcategory || '');
      setCondition(l.condition || 'Used — like new');
      setFormat(l.format);
      setPrice(l.format === 'buy_now' ? l.fixedPrice : l.startingBid);
      setQuantity(String(l.quantity || 1));
      setDuration(l.auctionDuration || 10);
      setGiveawayDuration(l.giveawayDuration || 60);
      setSequential(l.sequentialLots === true);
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
      const url = await uploadMediaImage(
        token,
        asset.uri,
        asset.fileName || 'photo.jpg',
        asset.mimeType || 'image/jpeg',
      );
      setMedia((prev) => [...prev, { kind: 'photo', url, name: asset.fileName || 'photo' }]);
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
        subcategory: subcategory || undefined,
        condition,
        format,
        startingBid: format === 'buy_now' ? '' : price || '10',
        fixedPrice: format === 'buy_now' ? price || '10' : '',
        quantity: Math.max(1, Number(quantity) || 1),
        sequentialLots: format === 'auction' ? sequential : false,
        auctionDuration: format === 'auction' ? duration : undefined,
        giveawayDuration: format === 'giveaway' ? giveawayDuration : undefined,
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
      if (editId) {
        // If this listing already became backend product(s), push the
        // edited duration/sudden-death to them too (best-effort).
        try {
          const { token: tok } = await loadSession();
          const updated = store.listings.find((x) => x.id === editId);
          const ids = updated?.productIds?.length
            ? updated.productIds
            : updated?.productId
              ? [updated.productId]
              : [];
          if (tok) {
            for (const pid of ids) {
              void apiJson(`/products/${pid}`, {
                method: 'PATCH',
                body: {
                  duration_seconds: format === 'auction' ? duration : null,
                  giveaway_duration_seconds: format === 'giveaway' ? giveawayDuration : null,
                  sudden_death: format === 'auction' ? suddenDeath : false,
                },
                token: tok,
              }).catch(() => {});
            }
          }
        } catch {
          // backend sync is best-effort; local listing is saved
        }
        router.back();
      } else {
        router.replace({ pathname: '/seller/listing-success', params: { listingId: listing.id } } as never);
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not save listing');
    } finally {
      setBusy(false);
    }
  };

  return (
    <ScrollView
      contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + 24 }]}
      keyboardShouldPersistTaps="handled"
    >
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

      <DropdownField
        label="Category"
        value={category}
        options={CATEGORIES.filter((c) => c !== 'All')}
        onChange={(c) => {
          setCategory(c);
          setSubcategory(''); // dependent field resets on category change
        }}
        placeholder="Select category"
      />

      <DropdownField
        label="Subcategory"
        value={subcategory}
        options={subcategoriesFor(category)}
        onChange={setSubcategory}
        placeholder="Select subcategory"
        disabled={subcategoriesFor(category).length === 0}
        disabledHint={
          CATEGORIES.includes(category)
            ? 'No subcategories for this category'
            : 'Select category first'
        }
      />

      <DropdownField
        label="Condition"
        value={condition}
        options={CONDITIONS}
        onChange={setCondition}
      />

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
        <>
          <Text style={styles.label}>Entry time</Text>
          <View style={styles.chips}>
            {GIVEAWAY_DURATIONS.map((s) => (
              <Pressable key={s} onPress={() => setGiveawayDuration(s)} style={[styles.chip, giveawayDuration === s && styles.chipActive]}>
                <Text style={[styles.chipText, giveawayDuration === s && styles.chipTextActive]}>{s}s</Text>
              </Pressable>
            ))}
          </View>
          <Text style={styles.muted}>
            Free entry — buyers tap Enter in your live show, then you draw the winner (or it draws when time runs out).
            Shipping follows the profile below (Free or buyer pays) and is shown to buyers.
          </Text>
        </>
      )}

      <Text style={styles.label}>Quantity</Text>
      <TextInput style={styles.input} keyboardType="numeric" value={quantity} onChangeText={setQuantity} />

      {format === 'auction' ? (
        <>
          <View style={styles.switchRow}>
            <Text style={styles.switchLabel}>Sequential lots</Text>
            <Switch value={sequential} onValueChange={setSequential} trackColor={{ true: C.text }} />
          </View>
          <Text style={styles.helper}>
            {sequential
              ? 'Lots will auto-start one after another. Set how many in Schedule a show.'
              : 'Manual: you start each lot yourself.'}
          </Text>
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
            <Switch value={preBids} onValueChange={setPreBids} trackColor={{ true: C.text }} />
          </View>
        </>
      ) : null}

      {format !== 'giveaway' ? (
        <>
          <View style={styles.switchRow}>
            <Text style={styles.switchLabel}>Accept offers</Text>
            <Switch value={offers} onValueChange={setOffers} trackColor={{ true: C.text }} />
          </View>
          <View style={styles.switchRow}>
            <Text style={styles.switchLabel}>Sudden Death (timer never extends)</Text>
            <Switch value={suddenDeath} onValueChange={setSuddenDeath} trackColor={{ true: C.text }} />
          </View>
        </>
      ) : null}

      <DropdownField
        label="Shipping profile"
        value={shippingId}
        options={[
          { label: 'Default profile', value: '' },
          ...profiles.map((p) => ({
            label: `${p.name}${p.costType === 'flat' && p.cost ? ` · £${p.cost}` : p.costType === 'free' ? ' · Free' : ''}`,
            value: p.id,
          })),
        ]}
        onChange={setShippingId}
      />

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
  content: { padding: 16, backgroundColor: C.bg, paddingBottom: 24 },
  h: { color: C.text, fontSize: 22, fontWeight: '800', marginBottom: 8 },
  label: { color: C.text, fontWeight: '700', marginTop: 14, marginBottom: 6 },
  input: { backgroundColor: C.input, borderColor: C.border, borderWidth: 1.5, borderRadius: 12, paddingHorizontal: 14, paddingVertical: 11, color: C.text },
  multiline: { minHeight: 70, textAlignVertical: 'top' },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: { backgroundColor: C.input, borderRadius: 999, paddingHorizontal: 14, paddingVertical: 8 },
  chipActive: { backgroundColor: C.text },
  chipText: { color: '#333333', fontWeight: '700', fontSize: 13 },
  chipTextActive: { color: '#fff' },
  switchRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: C.border },
  switchLabel: { color: C.text, fontWeight: '600', flex: 1, paddingRight: 12 },
  helper: { color: C.muted, fontSize: 13, marginTop: -4, marginBottom: 4 },
  mediaRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, alignItems: 'center' },
  thumb: { width: 72, height: 72, borderRadius: 12, backgroundColor: C.input },
  addPhoto: { width: 72, height: 72, borderRadius: 12, borderWidth: 1.5, borderColor: C.border, borderStyle: 'dashed', alignItems: 'center', justifyContent: 'center', backgroundColor: '#fafafa' },
  addPhotoText: { color: C.text, fontWeight: '800', fontSize: 13 },
  muted: { color: C.muted },
  error: { color: '#b91c1c', backgroundColor: '#fef2f2', borderRadius: 10, padding: 9, marginTop: 12 },
  btn: { backgroundColor: C.yellow, borderRadius: 999, paddingVertical: 14, alignItems: 'center', marginTop: 18 },
  btnText: { color: C.onYellow, fontWeight: '800', fontSize: 16 },
});

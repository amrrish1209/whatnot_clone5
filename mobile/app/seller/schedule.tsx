import { useCallback, useState } from 'react';
import {
  ActivityIndicator,
  Image,
  Modal,
  Platform,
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
import DateTimePicker, { type DateTimePickerEvent } from '@react-native-community/datetimepicker';

import { C, CATEGORIES, apiJson, loadSession, mediaSrc, uploadMediaImage } from '../../lib/api';
import { DropdownField } from '../../lib/DropdownField';
import {
  DEFAULT_SHOW_TIMEZONE,
  SHOW_TIMEZONES,
  friendlyDateLabel,
  friendlyTimeLabel,
  partsFromDate,
  startOfToday,
  wallDateFromParts,
  wallPartsInZone,
  zonedWallTimeToUtc,
} from '../../lib/scheduleTime';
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

/** Wall-clock parts currently shown in one of the two picker fields. */
type PickerKind = 'date' | 'time';

export default function ScheduleShowScreen() {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const params = useLocalSearchParams<{ preselectListingId?: string; fromAddToShow?: string; editShowId?: string }>();
  const preselectListingId = params.preselectListingId as string | undefined;
  const fromAddToShow = params.fromAddToShow === '1';
  const editShowId = params.editShowId as string | undefined;
  const [store, setStore] = useState<SellerStore | null>(null);
  const [title, setTitle] = useState('');
  const [category, setCategory] = useState('Collectibles');
  // Tappable picker fields (no typing): wall-clock Date carrying the
  // picked components in the chosen timezone (default Asia/Kolkata).
  const [pickedDate, setPickedDate] = useState<Date | null>(null);
  const [pickedTime, setPickedTime] = useState<Date | null>(null);
  const [timeZone, setTimeZone] = useState(DEFAULT_SHOW_TIMEZONE);
  const [androidPicker, setAndroidPicker] = useState<PickerKind | null>(null);
  const [iosSheet, setIosSheet] = useState<PickerKind | null>(null);
  const [iosTemp, setIosTemp] = useState<Date>(() => new Date());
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
    // Edit mode: pre-fill every field from the saved show.
    if (editShowId) {
      const existing = s.shows.find((x) => x.id === editShowId);
      if (existing) {
        setTitle(existing.title);
        setCategory(existing.category || 'Collectibles');
        setCoverUrl(existing.coverUrl || '');
        setVisibility(existing.visibility || 'public');
        setCombined(existing.combinedShipping !== false);
        setPicked(existing.listingIds || []);
        const tz = existing.timeZone || DEFAULT_SHOW_TIMEZONE;
        setTimeZone(tz);
        const instant = new Date(existing.scheduledAt || existing.dateTime);
        if (!Number.isNaN(instant.getTime())) {
          const wall = wallDateFromParts(wallPartsInZone(instant, tz));
          setPickedDate(wall);
          setPickedTime(wall);
        }
      }
    }
  }, [preselectListingId, editShowId]);

  useFocusEffect(
    useCallback(() => {
      void refresh();
    }, [refresh]),
  );

  const togglePick = (id: string) =>
    setPicked((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));

  // --- native pickers ---------------------------------------------------
  // Android: dialog calendar / clock (Confirm/Cancel built in; past dates
  // disabled via minimumDate). iOS: spinner sheet with Cancel/Done.
  // Cancel/dismiss always keeps the previously picked value.
  const applyPickedDate = (d: Date) => {
    const t = pickedTime ?? d;
    const next = new Date(d.getFullYear(), d.getMonth(), d.getDate(), t.getHours(), t.getMinutes(), 0, 0);
    setPickedDate(next);
    if (pickedTime) setPickedTime(next);
  };

  const applyPickedTime = (d: Date) => {
    const base = pickedDate ?? d;
    const next = new Date(base.getFullYear(), base.getMonth(), base.getDate(), d.getHours(), d.getMinutes(), 0, 0);
    setPickedTime(next);
    if (pickedDate) setPickedDate(next);
  };

  const openPicker = (kind: PickerKind) => {
    setErr('');
    if (Platform.OS === 'ios') {
      const current =
        kind === 'date'
          ? (pickedDate ?? new Date())
          : (pickedTime ?? new Date(new Date().setHours(19, 0, 0, 0)));
      setIosTemp(current);
      setIosSheet(kind);
    } else {
      setAndroidPicker(kind);
    }
  };

  const onAndroidPickerChange = (kind: PickerKind) => (event: DateTimePickerEvent, selected?: Date) => {
    setAndroidPicker(null);
    if (event.type !== 'set' || !selected) return; // cancelled/dismissed: keep previous
    if (kind === 'date') applyPickedDate(selected);
    else applyPickedTime(selected);
  };

  const confirmIosPicker = () => {
    if (iosSheet === 'date') applyPickedDate(iosTemp);
    else if (iosSheet === 'time') applyPickedTime(iosTemp);
    setIosSheet(null);
  };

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

  const saveShow = async () => {
    if (!title.trim()) return setErr('Give your show a title.');
    if (!pickedDate || !pickedTime) return setErr('Select a date and time.');
    const dateParts = partsFromDate(pickedDate);
    const timeParts = partsFromDate(pickedTime);
    const utc = zonedWallTimeToUtc(
      { year: dateParts.year, month: dateParts.month, day: dateParts.day, hour: timeParts.hour, minute: timeParts.minute },
      timeZone,
    );
    if (utc.getTime() <= Date.now()) return setErr('Choose a future time');
    const isoDate = `${dateParts.year}-${pad2(dateParts.month)}-${pad2(dateParts.day)}`;
    const hhmm = `${pad2(timeParts.hour)}:${pad2(timeParts.minute)}`;
    setBusy(true);
    setErr('');
    try {
      const s = await loadStore();
      const now = new Date().toISOString();
      const { token } = await loadSession().catch(() => ({ token: null as string | null }));

      if (editShowId) {
        const existing = s.shows.find((x) => x.id === editShowId);
        if (!existing) return setErr('This show no longer exists.');
        existing.title = title.trim();
        existing.category = category;
        existing.dateTime = `${isoDate}T${hhmm}`;
        existing.scheduledAt = utc.toISOString();
        existing.timeZone = timeZone;
        existing.coverUrl = coverUrl || undefined;
        existing.visibility = visibility;
        existing.combinedShipping = combined;
        existing.listingIds = picked;
        existing.updatedAt = now;
        for (const l of s.listings) {
          l.showIds = l.showIds.filter((x) => x !== editShowId);
          if (picked.includes(l.id)) l.showIds = [...l.showIds, editShowId];
        }
        await saveStore(s);
        setStore(s);
        // Sync the backend stream (scheduled_at) when it exists.
        if (existing.streamId && token) {
          await apiJson(`/streams/${existing.streamId}`, {
            method: 'PATCH',
            body: { title: title.trim(), category, cover_url: coverUrl || '', scheduled_at: utc.toISOString() },
            token,
          }).catch(() => {});
        }
        setDoneMsg(`✓ "${existing.title}" updated.`);
        router.back();
        return;
      }

      // Create the backend scheduled stream too, so the show appears in
      // buyers' Home/Categories as Coming up (best-effort: local-only
      // scheduling still works offline and go-live creates it later).
      let backendStreamId: number | undefined;
      if (token) {
        try {
          const sequential = picked.some((lid) => {
            const l = s.listings.find((x) => x.id === lid);
            return !!l && l.format === 'auction' && l.sequentialLots !== false;
          });
          const st = await apiJson<{ id: number }>('/streams', {
            method: 'POST',
            body: {
              title: title.trim(),
              category,
              cover_url: coverUrl || '',
              sequential,
              scheduled_at: utc.toISOString(),
            },
            token,
          });
          backendStreamId = st.id;
        } catch {
          backendStreamId = undefined;
        }
      }

      const show: ScheduledShow = {
        id: uid('show'),
        title: title.trim(),
        description: '',
        category,
        dateTime: `${isoDate}T${hhmm}`,
        scheduledAt: utc.toISOString(),
        timeZone,
        coverUrl: coverUrl || undefined,
        visibility,
        combinedShipping: combined,
        listingIds: picked,
        status: 'scheduled',
        streamId: backendStreamId,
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
    const target = s.shows.find((x) => x.id === showId);
    s.shows = s.shows.filter((x) => x.id !== showId);
    for (const l of s.listings) l.showIds = l.showIds.filter((x) => x !== showId);
    await saveStore(s);
    setStore(s);
    // Cancel on the backend too so it disappears from buyer browsing.
    if (target?.streamId) {
      const { token } = await loadSession().catch(() => ({ token: null as string | null }));
      if (token) {
        await apiJson(`/streams/${target.streamId}`, { method: 'DELETE', token }).catch(() => {});
      }
    }
  };

  const listings: Listing[] = store?.listings ?? [];
  const shows = [...(store?.shows ?? [])].sort((a, b) => a.dateTime.localeCompare(b.dateTime));

  return (
    <ScrollView contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + 40 }]}>
      <Text style={styles.h}>{editShowId ? 'Edit show' : 'Schedule a show'}</Text>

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
      <DropdownField
        label="Category"
        value={category}
        options={CATEGORIES.filter((c) => c !== 'All')}
        onChange={setCategory}
      />

      <Text style={styles.label}>Date</Text>
      <Pressable style={styles.pickerField} onPress={() => openPicker('date')} accessibilityLabel={pickedDate ? `Date ${friendlyDateLabel(pickedDate)}. Tap to change.` : 'Select date'}>
        <Text style={styles.pickerIcon}>📅</Text>
        <Text style={[styles.pickerText, !pickedDate && styles.pickerPlaceholder]} numberOfLines={1}>
          {pickedDate ? friendlyDateLabel(pickedDate) : 'Select date'}
        </Text>
        <Text style={styles.pickerCaret}>▾</Text>
      </Pressable>

      <Text style={styles.label}>Start time</Text>
      <Pressable style={styles.pickerField} onPress={() => openPicker('time')} accessibilityLabel={pickedTime ? `Start time ${friendlyTimeLabel(pickedTime)}. Tap to change.` : 'Select time'}>
        <Text style={styles.pickerIcon}>🕐</Text>
        <Text style={[styles.pickerText, !pickedTime && styles.pickerPlaceholder]} numberOfLines={1}>
          {pickedTime ? friendlyTimeLabel(pickedTime) : 'Select time'}
        </Text>
        <Text style={styles.pickerCaret}>▾</Text>
      </Pressable>

      <DropdownField
        label="Timezone"
        value={timeZone}
        options={SHOW_TIMEZONES}
        onChange={setTimeZone}
      />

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
      <Pressable style={styles.btn} onPress={saveShow} disabled={busy}>
        {busy ? <ActivityIndicator color="#fff" /> : <Text style={styles.btnText}>{editShowId ? 'Save changes' : 'Schedule show'}</Text>}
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
                  {fmtDate(s.scheduledAt || s.dateTime)} · {s.listingIds.length} listing{s.listingIds.length === 1 ? '' : 's'} · {s.visibility === 'public' ? 'Public' : 'Followers only'}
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
              {bucket !== 'live' ? (
                <Pressable
                  style={styles.goBtn}
                  onPress={() => router.push({ pathname: '/seller/schedule', params: { editShowId: s.id } } as Href)}
                >
                  <Text style={styles.goBtnText}>Edit</Text>
                </Pressable>
              ) : null}
              <Pressable style={styles.delBtn} onPress={() => void removeShow(s.id)}>
                <Text style={styles.delBtnText}>Delete</Text>
              </Pressable>
            </View>
          );
        })
      )}

      {/* Native pickers: Android shows its calendar/clock dialogs; iOS gets
          a spinner sheet with Cancel/Done above the safe area (gesture bar
          included via insets.bottom padding). */}
      {Platform.OS !== 'ios' && androidPicker === 'date' && (
        <DateTimePicker
          mode="date"
          value={pickedDate ?? new Date()}
          minimumDate={startOfToday()}
          onChange={onAndroidPickerChange('date')}
        />
      )}
      {Platform.OS !== 'ios' && androidPicker === 'time' && (
        <DateTimePicker
          mode="time"
          value={
            pickedTime ??
            (() => {
              const d = new Date();
              d.setHours(19, 0, 0, 0);
              return d;
            })()
          }
          onChange={onAndroidPickerChange('time')}
        />
      )}
      <Modal visible={Platform.OS === 'ios' && iosSheet !== null} transparent animationType="slide" onRequestClose={() => setIosSheet(null)}>
        <Pressable style={styles.fill} onPress={() => setIosSheet(null)} accessibilityLabel="Cancel" />
        <View style={[styles.pickerSheet, { paddingBottom: insets.bottom + 16 }]}>
          {iosSheet ? (
            <DateTimePicker
              mode={iosSheet}
              display="spinner"
              value={iosTemp}
              minimumDate={iosSheet === 'date' ? startOfToday() : undefined}
              onChange={(_e, d) => {
                if (d) setIosTemp(d);
              }}
            />
          ) : null}
          <View style={styles.pickerActions}>
            <Pressable style={styles.pickerCancel} onPress={() => setIosSheet(null)}>
              <Text style={styles.pickerCancelText}>Cancel</Text>
            </Pressable>
            <Pressable style={styles.pickerDone} onPress={confirmIosPicker}>
              <Text style={styles.pickerDoneText}>Done</Text>
            </Pressable>
          </View>
        </View>
      </Modal>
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
  pickerField: {
    backgroundColor: C.input,
    borderColor: C.border,
    borderWidth: 1.5,
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 11,
    flexDirection: 'row',
    alignItems: 'center',
  },
  pickerIcon: { fontSize: 16, marginRight: 10 },
  pickerText: { color: C.text, fontSize: 15, flex: 1 },
  pickerPlaceholder: { color: C.muted },
  pickerCaret: { color: C.muted, fontSize: 16, fontWeight: '800' },
  fill: { flex: 1 },
  pickerSheet: {
    backgroundColor: C.card,
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    paddingHorizontal: 20,
    paddingTop: 8,
  },
  pickerActions: { flexDirection: 'row', gap: 10, marginTop: 4 },
  pickerCancel: { flex: 1, borderWidth: 1.5, borderColor: C.border, borderRadius: 999, paddingVertical: 12, alignItems: 'center' },
  pickerCancelText: { color: C.text, fontWeight: '700', fontSize: 15 },
  pickerDone: { flex: 1, backgroundColor: C.yellow, borderRadius: 999, paddingVertical: 12, alignItems: 'center' },
  pickerDoneText: { color: C.onYellow, fontWeight: '800', fontSize: 15 },
});

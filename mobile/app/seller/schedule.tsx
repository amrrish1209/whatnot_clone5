import { useCallback, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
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
import { RecordedVideoPicker, type RecordedVideoValue } from '../../lib/RecordedVideoPicker';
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
  // Sequential lots are the seller's CHOICE: default OFF (manual lot
  // starts). Turning it ON reveals the typed count field; lots then
  // ready-wait one by one for the seller's Start tap.
  const [sequentialOn, setSequentialOn] = useState(false);
  const [videoMode, setVideoMode] = useState<'camera' | 'recorded'>('camera');
  const [recVideo, setRecVideo] = useState<RecordedVideoValue | null>(null);
  const [seqTouched, setSeqTouched] = useState(false);
  const [lotCountText, setLotCountText] = useState('');
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [commonTitle, setCommonTitle] = useState('');
  const [commonStartBid, setCommonStartBid] = useState('10');
  const [commonDuration, setCommonDuration] = useState('10');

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
        setSequentialOn(existing.sequential === true);
        setVideoMode(existing.videoMode === 'recorded' ? 'recorded' : 'camera');
        setRecVideo(
          existing.recordedVideoUrl
            ? {
                url: existing.recordedVideoUrl,
                name: existing.recordedVideoName || 'Recorded video',
                size: existing.recordedVideoSize ?? null,
                duration: existing.recordedVideoDuration ?? null,
              }
            : null,
        );
        setSeqTouched(true);
        setLotCountText(
          String(existing.lotCount || existing.plannedLotCount || (existing.listingIds || []).length || ''),
        );
        setCommonTitle(existing.commonTitle || '');
        setCommonStartBid(existing.commonStartBid || '10');
        setCommonDuration(String(existing.commonDuration || 10));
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

  const listings: Listing[] = store?.listings ?? [];

  // Carry the List-an-item Sequential setting into Schedule: if any
  // picked listing was saved with Sequential ON, this show starts ON
  // (until the seller toggles it here). Edit mode keeps the saved show
  // value (seqTouched prefill). Derived during render, no effect sync.
  const derivedSeqOn = picked.some((id) => listings.find((l) => l.id === id)?.sequentialLots === true);
  const effSeqOn = seqTouched || editShowId ? sequentialOn : derivedSeqOn;

  // Lots to run: generic numbered lots when Sequential is ON, otherwise
  // the manual picked listings in order.
  const parsedLotCount = /^\d+$/.test(lotCountText.trim()) ? parseInt(lotCountText.trim(), 10) : NaN;
  const slotCount = effSeqOn ? parsedLotCount : picked.length;
  // The sequential section is hidden entirely when the seller came from
  // List an item with Sequential OFF (no listing picked is sequential):
  // direct scheduling (nothing picked yet) and edit mode always show the
  // toggle; once the seller touches it here it stays visible.
  const showSeqSection = effSeqOn || seqTouched || picked.length === 0 || !!editShowId;

  const onSequentialToggle = (v: boolean) => {
    setSeqTouched(true);
    if (!v) {
      Alert.alert(
        'Turn off sequential lots?',
        'Lots will not auto-start. You must start each lot manually.',
        [
          { text: 'Keep sequential on', style: 'cancel' },
          { text: 'Turn off', style: 'destructive', onPress: () => setSequentialOn(false) },
        ],
      );
      return;
    }
    // Turning ON reveals the typed count field below.
    setSequentialOn(true);
  };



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
          : (pickedTime ?? new Date()); // real current local time at tap moment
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
    if (effSeqOn && (!Number.isFinite(parsedLotCount) || parsedLotCount < 1 || parsedLotCount > 100)) {
      return setErr('Enter 1 to 100 lots');
    }
    if (videoMode === 'recorded' && !recVideo?.url) {
      return setErr('Add a recorded video to continue');
    }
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
        existing.sequential = effSeqOn;
        existing.videoMode = videoMode;
        existing.recordedVideoUrl = videoMode === 'recorded' ? recVideo?.url : undefined;
        existing.recordedVideoDuration = videoMode === 'recorded' ? recVideo?.duration ?? null : undefined;
        existing.recordedVideoName = videoMode === 'recorded' ? recVideo?.name : undefined;
        existing.recordedVideoSize = videoMode === 'recorded' ? recVideo?.size ?? null : undefined;
        existing.plannedLotCount = slotCount;
        existing.lotCount = effSeqOn ? slotCount : undefined;
        existing.genericLots = effSeqOn;
        existing.commonTitle = effSeqOn ? commonTitle.trim() || undefined : undefined;
        existing.commonStartBid = effSeqOn ? commonStartBid : undefined;
        existing.commonDuration = effSeqOn ? Math.min(3600, Math.max(1, Number(commonDuration) || 10)) : undefined;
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
            body: { title: title.trim(), category, cover_url: coverUrl || '', scheduled_at: utc.toISOString(), sequential: effSeqOn, planned_lot_count: slotCount, lot_count: effSeqOn ? slotCount : undefined, video_mode: videoMode, recorded_video_url: videoMode === 'recorded' ? recVideo?.url : undefined, video_duration_seconds: videoMode === 'recorded' ? recVideo?.duration ?? undefined : undefined },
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
          const st = await apiJson<{ id: number }>('/streams', {
            method: 'POST',
            body: {
              title: title.trim(),
              category,
              cover_url: coverUrl || '',
              sequential: effSeqOn,
              planned_lot_count: slotCount,
              lot_count: effSeqOn ? slotCount : undefined,
              scheduled_at: utc.toISOString(),
              video_mode: videoMode,
              recorded_video_url: videoMode === 'recorded' ? recVideo?.url : undefined,
              video_duration_seconds: videoMode === 'recorded' ? recVideo?.duration ?? undefined : undefined,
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
        sequential: effSeqOn,
        plannedLotCount: slotCount,
        lotCount: effSeqOn ? slotCount : undefined,
        genericLots: effSeqOn || undefined,
        commonTitle: effSeqOn ? commonTitle.trim() || undefined : undefined,
        commonStartBid: effSeqOn ? commonStartBid : undefined,
        commonDuration: effSeqOn ? Math.min(3600, Math.max(1, Number(commonDuration) || 10)) : undefined,
        videoMode,
        recordedVideoUrl: videoMode === 'recorded' ? recVideo?.url : undefined,
        recordedVideoDuration: videoMode === 'recorded' ? recVideo?.duration ?? null : undefined,
        recordedVideoName: videoMode === 'recorded' ? recVideo?.name : undefined,
        recordedVideoSize: videoMode === 'recorded' ? recVideo?.size ?? null : undefined,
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
      setLotCountText('');
      setSeqTouched(false);
      setSequentialOn(false); // next new show defaults to manual again
      setVideoMode('camera');
      setRecVideo(null);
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

  const shows = [...(store?.shows ?? [])].sort((a, b) => a.dateTime.localeCompare(b.dateTime));

  return (
    <View style={styles.root}>
    <ScrollView
      contentContainerStyle={[styles.content, { paddingBottom: 24 }]}
      keyboardShouldPersistTaps="handled"
    >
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
          <Text style={styles.coverBtnText}>{coverUrl ? 'Change cover' : 'ï¼‹ Upload cover'}</Text>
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

      {showSeqSection ? (
        <View>
          <Text style={styles.label}>Sequential lots</Text>
          <View style={styles.seqCard}>
            <View style={{ flex: 1, paddingRight: 10 }}>
              <Text style={styles.seqTitle}>
                {effSeqOn
                  ? `Sequential ON${lotCountText ? ` · ${lotCountText} lot${lotCountText === '1' ? '' : 's'}` : ''}`
                  : 'Manual mode'}
              </Text>
              <Text style={styles.seqSub}>
                {effSeqOn
                  ? 'Each lot waits ready — you tap Start for it.'
                  : 'Manual: you start each lot yourself.'}
              </Text>
            </View>
            <Switch value={effSeqOn} onValueChange={onSequentialToggle} trackColor={{ true: C.text }} />
          </View>
          {effSeqOn ? (
            <View>
              <Text style={styles.label}>How many lots are you going to sell?</Text>
              <TextInput
                style={styles.input}
                keyboardType="number-pad"
                value={lotCountText}
                onChangeText={(v) => setLotCountText(v.replace(/[^0-9]/g, ''))}
                placeholder="e.g. 100"
                placeholderTextColor={C.muted}
              />
            </View>
          ) : null}
        </View>
      ) : null}

      <Text style={styles.label}>Show video</Text>
      <Pressable
        style={[styles.modeCard, videoMode === 'camera' && styles.modeCardActive]}
        onPress={() => setVideoMode('camera')}
        accessibilityState={{ selected: videoMode === 'camera' }}
      >
        <View style={[styles.radioCircle, videoMode === 'camera' && styles.radioCircleActive]}>
          {videoMode === 'camera' ? <View style={styles.radioDot} /> : null}
        </View>
        <Text style={styles.modeIcon}>🎥</Text>
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={styles.modeTitle}>Live camera</Text>
          <Text style={styles.modeSub}>Open your camera and sell live.</Text>
        </View>
      </Pressable>
      <Pressable
        style={[styles.modeCard, videoMode === 'recorded' && styles.modeCardActive]}
        onPress={() => setVideoMode('recorded')}
        accessibilityState={{ selected: videoMode === 'recorded' }}
      >
        <View style={[styles.radioCircle, videoMode === 'recorded' && styles.radioCircleActive]}>
          {videoMode === 'recorded' ? <View style={styles.radioDot} /> : null}
        </View>
        <Text style={styles.modeIcon}>🎬</Text>
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={styles.modeTitle}>Recorded video</Text>
          <Text style={styles.modeSub}>Play your recorded video while you sell. Camera stays off.</Text>
        </View>
      </Pressable>
      {videoMode === 'recorded' ? (
        <View style={{ marginBottom: 12 }}>
          <RecordedVideoPicker value={recVideo} onChange={setRecVideo} />
        </View>
      ) : null}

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

      {effSeqOn ? (
        <View>
          <Pressable style={styles.detailsToggle} onPress={() => setDetailsOpen((v) => !v)}>
            <Text style={styles.detailsToggleText}>Add details (optional)</Text>
            <Text style={styles.detailsCaret}>{detailsOpen ? '▾' : '▸'}</Text>
          </Pressable>
          {detailsOpen ? (
            <View>
              <Text style={styles.label}>Common title</Text>
              <TextInput
                style={styles.input}
                value={commonTitle}
                onChangeText={setCommonTitle}
                placeholder="e.g. Pokemon cards"
                placeholderTextColor={C.muted}
              />
              <View style={styles.applyRow}>
                <View style={{ flex: 1 }}>
                  <DropdownField
                    label="Duration for all lots"
                    value={commonDuration}
                    options={['10', '15', '30', '60']}
                    onChange={setCommonDuration}
                  />
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={styles.label}>Starting bid (Â£)</Text>
                  <TextInput style={styles.input} keyboardType="numeric" value={commonStartBid} onChangeText={setCommonStartBid} />
                </View>
              </View>
              <Text style={styles.muted}>
                Applied to every lot (Lot 1 to Lot {Number.isFinite(slotCount) ? slotCount : 'N'}). No photo or per-lot entry needed — explain each item live.
              </Text>
            </View>
          ) : null}
        </View>
      ) : null}

      {!effSeqOn ? (
        <>
      <Text style={styles.label}>Your listings (tap to include, in order)</Text>
      {listings.length === 0 ? (
        <Text style={styles.muted}>No listings yet — create one first, then schedule it here or go live straight away.</Text>
      ) : (
        listings.map((l) => {
          const on = picked.includes(l.id);
          return (
            <Pressable key={l.id} style={[styles.pickRow, on && styles.pickRowOn]} onPress={() => togglePick(l.id)}>
              <Text style={styles.pickCheck}>{on ? 'â˜‘' : 'â˜'}</Text>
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
        </>
      ) : null}

      {doneMsg ? <Text style={styles.ok}>{doneMsg}</Text> : null}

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
          locale="en"
          value={pickedDate ?? new Date()}
          minimumDate={startOfToday()}
          onChange={onAndroidPickerChange('date')}
        />
      )}
      {Platform.OS !== 'ios' && androidPicker === 'time' && (
        <DateTimePicker
          mode="time"
          locale="en"
          value={pickedTime ?? new Date()}
          onChange={onAndroidPickerChange('time')}
        />
      )}
      <Modal visible={Platform.OS === 'ios' && iosSheet !== null} transparent animationType="slide" onRequestClose={() => setIosSheet(null)}>
        <Pressable style={styles.fill} onPress={() => setIosSheet(null)} accessibilityLabel="Cancel" />
        <View style={[styles.pickerSheet, { paddingBottom: insets.bottom + 16 }]}>
          {iosSheet ? (
            <DateTimePicker
              mode={iosSheet}
              locale="en"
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

      <View style={[styles.bottomBar, { paddingBottom: insets.bottom + 12 }]}>
        {err ? <Text style={styles.barError}>{err}</Text> : null}
        <Pressable style={styles.btnBar} onPress={saveShow} disabled={busy}>
          {busy ? <ActivityIndicator color="#fff" /> : <Text style={styles.btnText}>{editShowId ? 'Save changes' : 'Schedule show'}</Text>}
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: C.bg },
  content: { padding: 16, backgroundColor: C.bg, paddingBottom: 24 },
  bottomBar: {
    backgroundColor: '#FFFFFF', borderTopWidth: 1, borderTopColor: C.border,
    paddingHorizontal: 16, paddingTop: 12,
  },
  barError: { color: '#b91c1c', backgroundColor: '#fef2f2', borderRadius: 10, padding: 9, marginBottom: 10, fontSize: 13 },
  btnBar: { backgroundColor: C.text, borderRadius: 999, paddingVertical: 14, alignItems: 'center', minHeight: 52, justifyContent: 'center' },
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
  seqCard: {
    flexDirection: 'row', alignItems: 'center', backgroundColor: C.input,
    borderWidth: 1.5, borderColor: C.border, borderRadius: 14, paddingHorizontal: 16, paddingVertical: 12,
  },
  seqTitle: { color: C.text, fontSize: 16, fontWeight: '800' },
  modeCard: {
    flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 68,
    paddingHorizontal: 16, paddingVertical: 12, marginBottom: 10,
    backgroundColor: '#FFFFFF', borderWidth: 1.5, borderColor: '#E8E6E3', borderRadius: 16,
  },
  modeCardActive: { backgroundColor: '#FFF6BF', borderColor: C.yellow },
  radioCircle: {
    width: 24, height: 24, borderRadius: 12, borderWidth: 2, borderColor: '#D8D3CE',
    alignItems: 'center', justifyContent: 'center',
  },
  radioCircleActive: { borderColor: C.text },
  radioDot: { width: 12, height: 12, borderRadius: 6, backgroundColor: C.yellow },
  modeIcon: { fontSize: 22 },
  modeTitle: { color: C.text, fontSize: 16, fontWeight: '800' },
  modeSub: { color: C.muted, fontSize: 13, marginTop: 3 },
  seqSub: { color: C.muted, fontSize: 13, marginTop: 3 },
  detailsToggle: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    paddingVertical: 14, marginTop: 4,
  },
  detailsToggleText: { color: C.text, fontWeight: '800', fontSize: 15 },
  detailsCaret: { color: C.muted, fontSize: 16, fontWeight: '800' },
  slotRow: {
    flexDirection: 'row', alignItems: 'center', gap: 10, padding: 12, borderRadius: 14,
    borderWidth: 1.5, borderColor: C.border, marginBottom: 8, backgroundColor: '#fff',
  },
  slotRowEmpty: { borderStyle: 'dashed', backgroundColor: C.input },
  slotThumb: {
    width: 44, height: 44, borderRadius: 10, backgroundColor: C.input,
    alignItems: 'center', justifyContent: 'center', overflow: 'hidden',
  },
  slotThumbImg: { width: '100%', height: '100%' },
  slotBtn: { width: 36, height: 44, alignItems: 'center', justifyContent: 'center' },
  slotBtnText: { color: C.text, fontSize: 17, fontWeight: '800' },
  slotBtnDisabled: { color: C.border },
  addItemBtn: { backgroundColor: C.text, borderRadius: 999, paddingHorizontal: 14, paddingVertical: 9 },
  addItemBtnText: { color: '#fff', fontWeight: '800', fontSize: 13 },
  applyCard: { borderWidth: 1.5, borderColor: C.border, borderRadius: 16, padding: 14, marginTop: 6, marginBottom: 8, backgroundColor: '#fffbe6' },
  applyTitle: { color: C.text, fontWeight: '800', fontSize: 15 },
  applyRow: { flexDirection: 'row', gap: 12 },
  applyBtn: { backgroundColor: C.yellow, borderRadius: 999, paddingVertical: 12, alignItems: 'center', marginTop: 10, marginBottom: 8 },
  applyBtnText: { color: C.onYellow, fontWeight: '800', fontSize: 15 },
  lotSheet: {
    backgroundColor: C.card, borderTopLeftRadius: 24, borderTopRightRadius: 24,
    paddingHorizontal: 20, paddingTop: 12, maxHeight: '80%',
  },
  handle: { alignSelf: 'center', width: 40, height: 4, borderRadius: 2, backgroundColor: '#D8D3CE', marginBottom: 12 },
  lotSheetHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 14 },
  lotSheetTitle: { color: C.text, fontSize: 18, fontWeight: '800', flex: 1, paddingRight: 12 },
  lotCloseBtn: { width: 34, height: 34, borderRadius: 17, backgroundColor: C.input, alignItems: 'center', justifyContent: 'center' },
  lotCloseText: { color: C.text, fontSize: 15, fontWeight: '800' },
  quickRow: { flexDirection: 'row', gap: 8, flexWrap: 'wrap', marginBottom: 14 },
  quickChip: { backgroundColor: C.input, borderRadius: 999, paddingHorizontal: 20, paddingVertical: 10 },
  quickChipActive: { backgroundColor: C.text },
  quickChipText: { color: C.text, fontWeight: '800', fontSize: 15 },
  quickChipTextActive: { color: '#fff' },
  stepperRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 22, marginBottom: 14 },
  stepBtn: { width: 52, height: 52, borderRadius: 26, backgroundColor: C.input, alignItems: 'center', justifyContent: 'center' },
  stepBtnText: { color: C.text, fontSize: 24, fontWeight: '800' },
  stepValue: { color: C.text, fontSize: 34, fontWeight: '900', minWidth: 64, textAlign: 'center' },
  gridScroll: { flexGrow: 0, marginBottom: 14 },
  gridWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  gridNum: {
    width: 52, height: 52, borderRadius: 14, backgroundColor: C.input,
    alignItems: 'center', justifyContent: 'center',
  },
  gridNumActive: { backgroundColor: C.yellow },
  gridNumText: { color: C.text, fontWeight: '800', fontSize: 16 },
  gridNumTextActive: { color: C.onYellow },
  setLotsBtn: { backgroundColor: C.yellow, borderRadius: 999, paddingVertical: 15, alignItems: 'center' },
  setLotsBtnText: { color: C.onYellow, fontWeight: '900', fontSize: 16 },
  fillRow: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10,
    minHeight: 52, paddingVertical: 12, paddingHorizontal: 12, borderRadius: 12,
    borderBottomWidth: 1, borderBottomColor: C.border, marginBottom: 6, backgroundColor: '#fff',
  },
  fillRowText: { color: C.text, fontSize: 15, fontWeight: '600', flex: 1 },
});

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Image,
  Linking,
  Modal,
  PermissionsAndroid,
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

import { C, CATEGORIES, User, apiJson, loadSession, mediaSrc, uploadMediaImage } from '../../lib/api';
import { DropdownField } from '../../lib/DropdownField';
import { RecordedVideoPicker, type RecordedVideoValue } from '../../lib/RecordedVideoPicker';
import { comingLabel } from '../../lib/buyerFeed';
import { categoryCover } from '../../lib/covers';
import { goLiveShow } from '../../lib/golive';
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
import { Listing, ScheduledShow, SellerStore, listingPrice, loadStore, saveStore } from '../../lib/store';

type EditorRow = 'title' | 'category' | 'datetime' | 'video' | 'sequential' | 'duration' | 'bid' | 'shipping';
type PickerKind = 'date' | 'time';
type PermState = 'granted' | 'denied' | 'unknown';

/**
 * Pre-live check = show preview + edit page. Big cover on top, clean
 * detail rows below (tap a row to edit inline with the same fields and
 * sheets as List an item / Schedule), a small camera/mic check, then a
 * sticky Go Live bar. Edits save to the local show (and the backend
 * scheduled stream when one exists) immediately; Cancel discards.
 */
function DetailRow({
  label,
  value,
  missing,
  onPress,
}: {
  label: string;
  value: string;
  missing: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      style={[styles.detailRow, missing && styles.detailRowError]}
      onPress={onPress}
      accessibilityLabel={`${label}: ${value || 'Required'}. Tap to edit.`}
    >
      <Text style={styles.detailLabel}>{label}</Text>
      <Text style={[styles.detailValue, missing && styles.detailValueError]} numberOfLines={1}>
        {missing ? 'Required — tap to fix' : value || 'Tap to add'}
      </Text>
      <Text style={styles.detailChevron}>›</Text>
    </Pressable>
  );
}

function EditorButtons({ onCancel, onSave }: { onCancel: () => void; onSave: () => void }) {
  return (
    <View style={styles.editorBtns}>
      <Pressable style={styles.editorCancel} onPress={onCancel}>
        <Text style={styles.editorCancelText}>Cancel</Text>
      </Pressable>
      <Pressable style={styles.editorSave} onPress={onSave}>
        <Text style={styles.editorSaveText}>Save</Text>
      </Pressable>
    </View>
  );
}

export default function PreLiveScreen() {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const params = useLocalSearchParams<{ showId: string }>();
  const [show, setShow] = useState<ScheduledShow | null>(null);
  const [listings, setListings] = useState<Listing[]>([]);
  const [me, setMe] = useState<User | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [starting, setStarting] = useState(false);
  const [startStep, setStartStep] = useState('');
  const [err, setErr] = useState('');
  const [notice, setNotice] = useState('');
  const [buyerPreview, setBuyerPreview] = useState(false);
  const [coverBusy, setCoverBusy] = useState(false);

  const [openRow, setOpenRow] = useState<EditorRow | null>(null);
  const [tTitle, setTTitle] = useState('');
  const [tCategory, setTCategory] = useState('');
  const [tDate, setTDate] = useState<Date | null>(null);
  const [tTime, setTTime] = useState<Date | null>(null);
  const [tTz, setTTz] = useState(DEFAULT_SHOW_TIMEZONE);
  const [tSeqOn, setTSeqOn] = useState(false);
  const [tLotCountText, setTLotCountText] = useState('');
  const [tDuration, setTDuration] = useState(10);
  const [tBid, setTBid] = useState('');
  const [tCombined, setTCombined] = useState(true);
  const [tVideoMode, setTVideoMode] = useState<'camera' | 'recorded'>('camera');
  const [tRecVideo, setTRecVideo] = useState<RecordedVideoValue | null>(null);
  const [androidPicker, setAndroidPicker] = useState<PickerKind | null>(null);
  const [iosPick, setIosPick] = useState<PickerKind | null>(null);
  const [iosTemp, setIosTemp] = useState<Date>(() => new Date());

  const videoSeedRef = useRef('');
  const [camPerm, setCamPerm] = useState<PermState>('unknown');
  const [micPerm, setMicPerm] = useState<PermState>('unknown');

  const refresh = useCallback(async () => {
    const s = await loadStore();
    const { user } = await loadSession();
    setMe(user);
    const found = s.shows.find((x) => x.id === params.showId) ?? null;
    setShow(found);
    // Seed the always-visible Show video editor from the saved show
    // (once per show, so focus refreshes never clobber in-progress edits).
    if (found && videoSeedRef.current !== found.id) {
      videoSeedRef.current = found.id;
      setTVideoMode(found.videoMode === 'recorded' ? 'recorded' : 'camera');
      setTRecVideo(
        found.recordedVideoUrl
          ? {
              url: found.recordedVideoUrl,
              name: found.recordedVideoName || 'Recorded video',
              size: found.recordedVideoSize ?? null,
              duration: found.recordedVideoDuration ?? null,
            }
          : null,
      );
    }
    setListings(found ? found.listingIds.map((id) => s.listings.find((l) => l.id === id)).filter((l): l is Listing => !!l) : []);
  }, [params.showId]);

  useFocusEffect(
    useCallback(() => {
      void refresh();
    }, [refresh]),
  );

  useEffect(() => {
    if (Platform.OS !== 'android') return;
    let alive = true;
    (async () => {
      const cam = await PermissionsAndroid.check(PermissionsAndroid.PERMISSIONS.CAMERA).catch(() => false);
      const mic = await PermissionsAndroid.check(PermissionsAndroid.PERMISSIONS.RECORD_AUDIO).catch(() => false);
      if (!alive) return;
      setCamPerm(cam ? 'granted' : 'denied');
      setMicPerm(mic ? 'granted' : 'denied');
    })();
    return () => {
      alive = false;
    };
  }, []);

  const requestPerm = async (kind: 'camera' | 'mic') => {
    if (Platform.OS !== 'android') return;
    const perm = kind === 'camera' ? PermissionsAndroid.PERMISSIONS.CAMERA : PermissionsAndroid.PERMISSIONS.RECORD_AUDIO;
    const r = await PermissionsAndroid.request(perm).catch(() => 'denied' as const);
    const state: PermState = r === 'granted' ? 'granted' : 'denied';
    if (kind === 'camera') setCamPerm(state);
    else setMicPerm(state);
    if (r === 'never_ask_again') {
      Alert.alert(
        kind === 'camera' ? 'Camera permission blocked' : 'Microphone permission blocked',
        'Turn it on in Settings, then come back.',
        [
          { text: 'Not now', style: 'cancel' },
          { text: 'Open settings', onPress: () => void Linking.openSettings() },
        ],
      );
    }
  };

  // Prefetch the LiveKit publisher token for scheduled shows while the
  // seller is still in Pre-live, so joining video in the room is faster.
  useEffect(() => {
    const sid = show?.streamId;
    if (!sid) return;
    let alive = true;
    (async () => {
      const { token } = await loadSession();
      if (!alive || !token) return;
      await apiJson(`/streams/${sid}/livekit-token`, { method: 'POST', token }).catch(() => {});
    })();
    return () => {
      alive = false;
    };
  }, [show?.streamId]);

  if (!show) {
    return (
      <View style={styles.center}>
        <Text style={styles.h}>Show not found</Text>
        <Text style={styles.muted}>It may have been deleted. Schedule it again from the Sell tab.</Text>
      </View>
    );
  }

  const plannedLots = show.lotCount || show.plannedLotCount || listings.length;
  const filledLots = listings.length;
  const isSequential = show.sequential === true;
  const isGeneric = isSequential && listings.length === 0;
  const firstAuction = listings.find((l) => l.format === 'auction');
  const durationValue = show.commonDuration || firstAuction?.auctionDuration || 10;
  const bidValue = show.commonStartBid || (firstAuction ? String(listingPrice(firstAuction) || '') : '');

  const titleMissing = !show.title.trim();
  const categoryMissing = !show.category.trim();
  const seqCount = show.lotCount || 0;
  const seqMissing = isSequential && !(seqCount >= 1 && seqCount <= 100);
  const recordedMissing = show.videoMode === 'recorded' && !show.recordedVideoUrl;
  const goLiveReason = titleMissing
    ? 'Add a show title to go live'
    : categoryMissing
      ? 'Pick a category to go live'
      : seqMissing
        ? 'Enter 1 to 100 lots'
        : recordedMissing
          ? 'Add a recorded video to go live'
          : !isSequential && filledLots === 0
            ? 'Add at least one lot to go live'
            : '';
  const goLiveDisabled = !!goLiveReason || starting;

  const persistShow = async (
    patch: Partial<ScheduledShow>,
    mutateListings?: (s: SellerStore) => void,
  ) => {
    const next = { ...show, ...patch, updatedAt: new Date().toISOString() };
    setShow(next);
    try {
      const s = await loadStore();
      const target = s.shows.find((x) => x.id === show.id);
      if (target) Object.assign(target, patch, { updatedAt: next.updatedAt });
      mutateListings?.(s);
      await saveStore(s);
      setListings(
        next.listingIds
          .map((id) => s.listings.find((l) => l.id === id))
          .filter((l): l is Listing => !!l),
      );
      if (next.streamId) {
        const { token } = await loadSession();
        if (token) {
          await apiJson(`/streams/${next.streamId}`, {
            method: 'PATCH',
            body: {
              title: next.title,
              category: next.category,
              cover_url: next.coverUrl || '',
              scheduled_at: next.scheduledAt || undefined,
              sequential: next.sequential === true,
              planned_lot_count: next.plannedLotCount ?? undefined,
              lot_count: next.lotCount ?? undefined,
              video_mode: next.videoMode || 'camera',
              recorded_video_url: next.recordedVideoUrl || '',
              video_duration_seconds: next.recordedVideoDuration ?? undefined,
            },
            token,
          }).catch(() => {});
        }
      }
    } catch {
      // local state already updated; backend sync is best-effort
    }
    return next;
  };

  const openEditor = (row: EditorRow) => {
    setErr('');
    if (openRow === row) {
      setOpenRow(null);
      return;
    }
    if (row === 'title') setTTitle(show.title);
    if (row === 'category') setTCategory(show.category);
    if (row === 'datetime') {
      const tz = show.timeZone || DEFAULT_SHOW_TIMEZONE;
      setTTz(tz);
      const instant = new Date(show.scheduledAt || show.dateTime);
      if (!Number.isNaN(instant.getTime())) {
        const wall = wallDateFromParts(wallPartsInZone(instant, tz));
        setTDate(wall);
        setTTime(wall);
      }
    }
    if (row === 'sequential') {
      setTSeqOn(show.sequential === true);
      setTLotCountText(String(show.lotCount || show.plannedLotCount || ''));
    }
    if (row === 'video') {
      setTVideoMode(show.videoMode === 'recorded' ? 'recorded' : 'camera');
      setTRecVideo(
        show.recordedVideoUrl
          ? {
              url: show.recordedVideoUrl,
              name: show.recordedVideoName || 'Recorded video',
              size: show.recordedVideoSize ?? null,
              duration: show.recordedVideoDuration ?? null,
            }
          : null,
      );
    }
    if (row === 'duration') setTDuration(durationValue);
    if (row === 'bid') setTBid(bidValue);
    if (row === 'shipping') setTCombined(show.combinedShipping !== false);
    setOpenRow(row);
  };

  // Show-video save (editor is always visible, so this does not depend
  // on openRow): Recorded requires an uploaded video ("Video ready").
  const saveVideoEditor = async () => {
    setErr('');
    if (tVideoMode === 'recorded' && !tRecVideo?.url) return setErr('Add a recorded video first');
    await persistShow({
      videoMode: tVideoMode,
      recordedVideoUrl: tVideoMode === 'recorded' ? tRecVideo?.url : undefined,
      recordedVideoDuration: tVideoMode === 'recorded' ? tRecVideo?.duration ?? null : undefined,
      recordedVideoName: tVideoMode === 'recorded' ? tRecVideo?.name : undefined,
      recordedVideoSize: tVideoMode === 'recorded' ? tRecVideo?.size ?? null : undefined,
    });
    setNotice('✓ Saved.');
  };

  const saveEditor = async () => {
    setErr('');
    if (openRow === 'title') {
      if (!tTitle.trim()) return setErr('Add a show title');
      await persistShow({ title: tTitle.trim() });
    } else if (openRow === 'category') {
      if (!tCategory.trim()) return setErr('Pick a category');
      await persistShow({ category: tCategory });
    } else if (openRow === 'datetime') {
      if (!tDate || !tTime) return setErr('Select a date and time');
      const dp = partsFromDate(tDate);
      const tp = partsFromDate(tTime);
      const utc = zonedWallTimeToUtc(
        { year: dp.year, month: dp.month, day: dp.day, hour: tp.hour, minute: tp.minute },
        tTz,
      );
      if (utc.getTime() <= Date.now()) return setErr('Choose a future time');
      const pad = (n: number) => String(n).padStart(2, '0');
      await persistShow({
        scheduledAt: utc.toISOString(),
        timeZone: tTz,
        dateTime: `${dp.year}-${pad(dp.month)}-${pad(dp.day)}T${pad(tp.hour)}:${pad(tp.minute)}`,
      });
    } else if (openRow === 'sequential') {
      if (tSeqOn) {
        const n = /^\d+$/.test(tLotCountText.trim()) ? parseInt(tLotCountText.trim(), 10) : NaN;
        if (!Number.isFinite(n) || n < 1 || n > 100) return setErr('Enter 1 to 100 lots');
        await persistShow({
          sequential: true,
          lotCount: n,
          plannedLotCount: n,
          genericLots: listings.length === 0 ? true : show.genericLots,
        });
      } else {
        await persistShow({ sequential: false });
      }
    } else if (openRow === 'video') {
      await saveVideoEditor();
      return;
    } else if (openRow === 'duration') {
      await persistShow({ commonDuration: tDuration }, (s) => {
        for (const l of s.listings) if (show.listingIds.includes(l.id)) l.auctionDuration = tDuration;
      });
    } else if (openRow === 'bid') {
      const bid = String(Math.max(1, Number(tBid) || 1));
      await persistShow({ commonStartBid: bid }, (s) => {
        for (const l of s.listings) {
          if (show.listingIds.includes(l.id) && l.format === 'auction') l.startingBid = bid;
        }
      });
    } else if (openRow === 'shipping') {
      await persistShow({ combinedShipping: tCombined });
    }
    setOpenRow(null);
    setNotice('✓ Saved.');
  };

  const pickCover = async () => {
    setErr('');
    try {
      const { user, token } = await loadSession();
      if (!user || !token) return setErr('Log in as a seller first (Account tab).');
      try {
        await ImagePicker.requestMediaLibraryPermissionsAsync();
      } catch {
        // system picker can still open without the broad permission
      }
      const picked = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        allowsEditing: true,
        aspect: [3, 4],
        quality: 0.85,
      });
      if (picked.canceled || !picked.assets?.length) return;
      setCoverBusy(true);
      const url = await uploadMediaImage(token, picked.assets[0].uri, picked.assets[0].fileName || 'cover.jpg', picked.assets[0].mimeType || 'image/jpeg');
      await persistShow({ coverUrl: url });
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not upload the cover image');
    } finally {
      setCoverBusy(false);
    }
  };

  const proceed = async () => {
    if (starting) return;
    setStarting(true);
    setErr('');
    try {
      const { token } = await loadSession();
      if (!token) {
        router.push('/account' as Href);
        return;
      }
      setStartStep('Starting show…');
      const streamId = await goLiveShow(token, { ...show, plannedLotCount: plannedLots, lotCount: show.lotCount || plannedLots });
      setStartStep(show.videoMode === 'recorded' ? 'Preparing your video…' : 'Connecting video…');
      router.replace(`/room/${streamId}` as Href);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not go live — backend unreachable.');
      setStarting(false);
      setStartStep('');
    }
  };

  const start = () => {
    if (goLiveDisabled) return;
    if (!confirm) {
      setConfirm(true);
      return;
    }
    void proceed();
  };

  const saveDraft = async () => {
    await persistShow({});
    setNotice('✓ Draft saved.');
  };

  const onAndroidPickerChange = (kind: PickerKind) => (event: DateTimePickerEvent, selected?: Date) => {
    setAndroidPicker(null);
    if (event.type !== 'set' || !selected) return;
    if (kind === 'date') {
      const t = tTime ?? selected;
      const next = new Date(selected.getFullYear(), selected.getMonth(), selected.getDate(), t.getHours(), t.getMinutes(), 0, 0);
      setTDate(next);
      if (tTime) setTTime(next);
    } else {
      const base = tDate ?? selected;
      const next = new Date(base.getFullYear(), base.getMonth(), base.getDate(), selected.getHours(), selected.getMinutes(), 0, 0);
      setTTime(next);
      if (tDate) setTDate(next);
    }
  };

  const openPicker = (kind: PickerKind) => {
    if (Platform.OS === 'ios') {
      setIosTemp(kind === 'date' ? (tDate ?? new Date()) : (tTime ?? new Date()));
      setIosPick(kind);
    } else {
      setAndroidPicker(kind);
    }
  };

  const confirmIosPick = () => {
    if (iosPick === 'date') {
      const t = tTime ?? iosTemp;
      const next = new Date(iosTemp.getFullYear(), iosTemp.getMonth(), iosTemp.getDate(), t.getHours(), t.getMinutes(), 0, 0);
      setTDate(next);
      if (tTime) setTTime(next);
    } else if (iosPick === 'time') {
      const base = tDate ?? iosTemp;
      const next = new Date(base.getFullYear(), base.getMonth(), base.getDate(), iosTemp.getHours(), iosTemp.getMinutes(), 0, 0);
      setTTime(next);
      if (tDate) setTDate(next);
    }
    setIosPick(null);
  };

  const rowValue = (row: EditorRow): string => {
    if (row === 'title') return show.title || '';
    if (row === 'category') return show.category || '';
    if (row === 'datetime') {
      const d = new Date(show.scheduledAt || show.dateTime);
      return Number.isNaN(d.getTime())
        ? ''
        : `${d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })} · ${d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}`;
    }
    if (row === 'video') return show.videoMode === 'recorded' ? 'Recorded video' : 'Live camera';
    if (row === 'sequential') return isSequential ? `ON · ${plannedLots} lots` : 'Off (manual)';
    if (row === 'duration') return `${durationValue}s`;
    if (row === 'bid') return bidValue ? `£${bidValue}` : 'Not set';
    return show.combinedShipping === false ? 'Separate' : 'Combined';
  };

  const rowMissing = (row: EditorRow): boolean => {
    if (row === 'title') return titleMissing;
    if (row === 'category') return categoryMissing;
    if (row === 'sequential') return seqMissing;
    if (row === 'video') return recordedMissing;
    return false;
  };

  return (
    <View style={styles.root}>
      <ScrollView contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + 170 }]}>
        <View style={styles.topRow}>
          <Pressable style={styles.backBtn} onPress={() => router.back()} hitSlop={8} accessibilityLabel="Back">
            <Text style={styles.backGlyph}>‹</Text>
          </Pressable>
          <Text style={styles.h}>Pre-live check</Text>
          <Pressable
            style={[styles.previewToggle, buyerPreview && styles.previewToggleOn]}
            onPress={() => setBuyerPreview((v) => !v)}
          >
            <Text style={[styles.previewToggleText, buyerPreview && styles.previewToggleTextOn]}>
              {buyerPreview ? 'Editing' : 'Preview as buyer'}
            </Text>
          </Pressable>
        </View>

        {buyerPreview ? (
          <View style={styles.buyerCard}>
            <View style={styles.buyerCover}>
              {show.coverUrl ? (
                <Image source={{ uri: mediaSrc(show.coverUrl) }} style={styles.buyerCoverImg} resizeMode="cover" />
              ) : (
                <Image source={categoryCover(show.category)} style={styles.buyerCoverImg} resizeMode="cover" />
              )}
              <View style={styles.buyerPill}>
                <Text style={styles.buyerPillText} numberOfLines={1}>
                  {comingLabel({ scheduled_at: show.scheduledAt, started_at: show.dateTime, created_at: show.createdAt })}
                  {show.videoMode === 'recorded' ? ' · Recorded video' : ''}
                </Text>
              </View>
            </View>
            <Text style={styles.buyerTitle} numberOfLines={2}>{show.title}</Text>
            <Text style={styles.buyerSub}>
              {me ? me.full_name || me.username : 'Seller'} · {show.category || 'Collectibles'}
            </Text>
            <Text style={styles.muted}>This is how buyers see your show on Home and in the live header.</Text>
          </View>
        ) : (
          <>
            <Pressable style={styles.coverBox} onPress={() => void pickCover()} disabled={coverBusy}>
              {show.coverUrl ? (
                <>
                  <Image source={{ uri: mediaSrc(show.coverUrl) }} style={styles.coverImg} resizeMode="cover" />
                  <View style={styles.coverChangeChip}>
                    <Text style={styles.coverChangeText}>{coverBusy ? 'Uploading…' : 'Change image'}</Text>
                  </View>
                </>
              ) : (
                <View style={styles.coverPlaceholder}>
                  <Text style={styles.coverPlaceholderIcon}>🖼️</Text>
                  <Text style={styles.coverPlaceholderText}>{coverBusy ? 'Uploading…' : 'Add cover image'}</Text>
                  <Text style={styles.muted}>Tap to choose from your photos</Text>
                </View>
              )}
            </Pressable>

            <View style={styles.card}>
              <DetailRow label="Title" value={rowValue("title")} missing={rowMissing("title")} onPress={() => openEditor("title")} />
              {openRow === 'title' ? (
                <View style={styles.editor}>
                  <TextInput
                    style={styles.input}
                    value={tTitle}
                    onChangeText={setTTitle}
                    placeholder="Show title"
                    placeholderTextColor={C.muted}
                  />
                  <EditorButtons onCancel={() => setOpenRow(null)} onSave={() => void saveEditor()} />
                </View>
              ) : null}

              <DetailRow label="Category" value={rowValue("category")} missing={rowMissing("category")} onPress={() => openEditor("category")} />
              {openRow === 'category' ? (
                <View style={styles.editor}>
                  <DropdownField
                    label="Category"
                    value={tCategory}
                    options={CATEGORIES.filter((c) => c !== 'All')}
                    onChange={setTCategory}
                    placeholder="Select category"
                  />
                  <EditorButtons onCancel={() => setOpenRow(null)} onSave={() => void saveEditor()} />
                </View>
              ) : null}

              <DetailRow label="Date & time" value={rowValue("datetime")} missing={rowMissing("datetime")} onPress={() => openEditor("datetime")} />
              {openRow === 'datetime' ? (
                <View style={styles.editor}>
                  <Text style={styles.label}>Date</Text>
                  <Pressable style={styles.pickerField} onPress={() => openPicker('date')}>
                    <Text style={styles.pickerIcon}>📅</Text>
                    <Text style={[styles.pickerText, !tDate && styles.pickerPlaceholder]} numberOfLines={1}>
                      {tDate ? friendlyDateLabel(tDate) : 'Select date'}
                    </Text>
                    <Text style={styles.pickerCaret}>▾</Text>
                  </Pressable>
                  <Text style={styles.label}>Start time</Text>
                  <Pressable style={styles.pickerField} onPress={() => openPicker('time')}>
                    <Text style={styles.pickerIcon}>🕐</Text>
                    <Text style={[styles.pickerText, !tTime && styles.pickerPlaceholder]} numberOfLines={1}>
                      {tTime ? friendlyTimeLabel(tTime) : 'Select time'}
                    </Text>
                    <Text style={styles.pickerCaret}>▾</Text>
                  </Pressable>
                  <DropdownField
                    label="Timezone"
                    value={tTz}
                    options={SHOW_TIMEZONES}
                    onChange={setTTz}
                  />
                  <EditorButtons onCancel={() => setOpenRow(null)} onSave={() => void saveEditor()} />
                </View>
              ) : null}

              <DetailRow label="Show video" value={rowValue("video")} missing={rowMissing("video")} onPress={() => openEditor("video")} />
              {/* Always visible (not tap-to-open): Go live now AND Schedule
                  both land on Pre-live, and both must offer Live camera /
                  Recorded video here, like the Schedule form does. */}
              {(
                <View style={styles.editor}>
                  <Pressable
                    style={[styles.modeCard, tVideoMode === 'camera' && styles.modeCardActive]}
                    onPress={() => setTVideoMode('camera')}
                    accessibilityState={{ selected: tVideoMode === 'camera' }}
                  >
                    <View style={[styles.radioCircle, tVideoMode === 'camera' && styles.radioCircleActive]}>
                      {tVideoMode === 'camera' ? <View style={styles.radioDot} /> : null}
                    </View>
                    <Text style={styles.modeIcon}>🎥</Text>
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <Text style={styles.modeTitle}>Live camera</Text>
                      <Text style={styles.modeSub}>Open your camera and sell live.</Text>
                    </View>
                  </Pressable>
                  <Pressable
                    style={[styles.modeCard, tVideoMode === 'recorded' && styles.modeCardActive]}
                    onPress={() => setTVideoMode('recorded')}
                    accessibilityState={{ selected: tVideoMode === 'recorded' }}
                  >
                    <View style={[styles.radioCircle, tVideoMode === 'recorded' && styles.radioCircleActive]}>
                      {tVideoMode === 'recorded' ? <View style={styles.radioDot} /> : null}
                    </View>
                    <Text style={styles.modeIcon}>🎬</Text>
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <Text style={styles.modeTitle}>Recorded video</Text>
                      <Text style={styles.modeSub}>Play your recorded video while you sell. Camera stays off.</Text>
                    </View>
                  </Pressable>
                  {tVideoMode === 'recorded' ? (
                    <View style={{ marginTop: 4, marginBottom: 10 }}>
                      <RecordedVideoPicker value={tRecVideo} onChange={setTRecVideo} />
                    </View>
                  ) : null}
                  <EditorButtons
                    onCancel={() => {
                      // Editor stays visible; Cancel just discards edits.
                      setTVideoMode(show.videoMode === 'recorded' ? 'recorded' : 'camera');
                      setTRecVideo(
                        show.recordedVideoUrl
                          ? {
                              url: show.recordedVideoUrl,
                              name: show.recordedVideoName || 'Recorded video',
                              size: show.recordedVideoSize ?? null,
                              duration: show.recordedVideoDuration ?? null,
                            }
                          : null,
                      );
                      setErr('');
                    }}
                    onSave={() => void saveVideoEditor()}
                  />
                </View>
              )}

              <DetailRow label="Sequential lots" value={rowValue("sequential")} missing={rowMissing("sequential")} onPress={() => openEditor("sequential")} />
              {openRow === 'sequential' ? (
                <View style={styles.editor}>
                  <View style={styles.switchInlineRow}>
                    <Text style={styles.switchInlineLabel}>Sequential lots auto-start</Text>
                    <Switch
                      value={tSeqOn}
                      onValueChange={(v) => {
                        if (!v) {
                          Alert.alert(
                            'Turn off sequential lots?',
                            'Lots will not auto-start. You must start each lot manually.',
                            [
                              { text: 'Keep sequential on', style: 'cancel' },
                              { text: 'Turn off', style: 'destructive', onPress: () => setTSeqOn(false) },
                            ],
                          );
                        } else {
                          setTSeqOn(true);
                        }
                      }}
                      trackColor={{ true: C.text }}
                    />
                  </View>
                  <Text style={styles.helper}>
                    {tSeqOn
                      ? 'Lots will auto-start one after another.'
                      : 'Manual: you start each lot yourself.'}
                  </Text>
                  {tSeqOn ? (
                    <View>
                      <Text style={styles.label}>How many lots are you going to sell?</Text>
                      <TextInput
                        style={styles.input}
                        keyboardType="number-pad"
                        value={tLotCountText}
                        onChangeText={(v) => setTLotCountText(v.replace(/[^0-9]/g, ''))}
                        placeholder="e.g. 100"
                        placeholderTextColor={C.muted}
                      />
                    </View>
                  ) : null}
                  <EditorButtons onCancel={() => setOpenRow(null)} onSave={() => void saveEditor()} />
                </View>
              ) : null}

              <DetailRow label="Auction duration" value={rowValue("duration")} missing={rowMissing("duration")} onPress={() => openEditor("duration")} />
              {openRow === 'duration' ? (
                <View style={styles.editor}>
                  <View style={styles.chips}>
                    {[10, 15, 30, 60].map((s) => (
                      <Pressable
                        key={s}
                        style={[styles.chip, tDuration === s && styles.chipActive]}
                        onPress={() => setTDuration(s)}
                      >
                        <Text style={[styles.chipText, tDuration === s && styles.chipTextActive]}>{s}s</Text>
                      </Pressable>
                    ))}
                  </View>
                  <Text style={styles.helper}>Applies to all lots in this show. Per-lot override: edit that listing.</Text>
                  <EditorButtons onCancel={() => setOpenRow(null)} onSave={() => void saveEditor()} />
                </View>
              ) : null}

              <DetailRow label="Starting bid" value={rowValue("bid")} missing={rowMissing("bid")} onPress={() => openEditor("bid")} />
              {openRow === 'bid' ? (
                <View style={styles.editor}>
                  <Text style={styles.label}>Starting bid (£)</Text>
                  <TextInput
                    style={styles.input}
                    keyboardType="numeric"
                    value={tBid}
                    onChangeText={setTBid}
                    placeholder="10"
                    placeholderTextColor={C.muted}
                  />
                  <EditorButtons onCancel={() => setOpenRow(null)} onSave={() => void saveEditor()} />
                </View>
              ) : null}

              <DetailRow label="Shipping" value={rowValue("shipping")} missing={rowMissing("shipping")} onPress={() => openEditor("shipping")} />
              {openRow === 'shipping' ? (
                <View style={styles.editor}>
                  <View style={styles.switchInlineRow}>
                    <Text style={styles.switchInlineLabel}>Combined shipping for buyers</Text>
                    <Switch value={tCombined} onValueChange={setTCombined} trackColor={{ true: C.text }} />
                  </View>
                  <EditorButtons onCancel={() => setOpenRow(null)} onSave={() => void saveEditor()} />
                </View>
              ) : null}
            </View>

            {show.videoMode === 'recorded' ? (
              <View style={styles.card}>
                <Text style={styles.cardH}>Recorded video</Text>
                <Text style={styles.muted}>
                  Camera stays off for recorded video. You control lots, bidding and chat from the live screen.
                </Text>
                <Text style={styles.muted}>
                  {show.recordedVideoName ? `${show.recordedVideoName} · ` : ''}Video ready — it plays when the show starts.
                </Text>
              </View>
            ) : (
            <View style={styles.card}>
              <Text style={styles.cardH}>Camera & mic check</Text>
              <View style={styles.camThumb}>
                <Text style={styles.camThumbIcon}>🎥</Text>
                <Text style={styles.camThumbText}>
                  {camPerm === 'granted' ? 'Camera ready — tap Test camera for a live preview' : 'Camera preview unavailable'}
                </Text>
              </View>
              <View style={styles.permRow}>
                <Text style={styles.permLabel}>Camera</Text>
                <Text style={styles.permValue}>{camPerm === 'granted' ? 'Allowed' : camPerm === 'denied' ? 'Not allowed' : '—'}</Text>
                {Platform.OS === 'android' && camPerm !== 'granted' ? (
                  <Pressable style={styles.allowBtn} onPress={() => void requestPerm('camera')}>
                    <Text style={styles.allowBtnText}>Allow</Text>
                  </Pressable>
                ) : null}
              </View>
              <View style={styles.permRow}>
                <Text style={styles.permLabel}>Microphone</Text>
                <Text style={styles.permValue}>{micPerm === 'granted' ? 'Allowed' : micPerm === 'denied' ? 'Not allowed' : '—'}</Text>
                {Platform.OS === 'android' && micPerm !== 'granted' ? (
                  <Pressable style={styles.allowBtn} onPress={() => void requestPerm('mic')}>
                    <Text style={styles.allowBtnText}>Allow</Text>
                  </Pressable>
                ) : null}
              </View>
              <Pressable
                style={styles.testCamBtn}
                onPress={() => router.push({ pathname: '/seller/rehearsal', params: { showId: show.id } } as Href)}
              >
                <Text style={styles.testCamBtnText}>Test camera</Text>
              </Pressable>
            </View>
            )}

            <View style={styles.card}>
              <Text style={styles.cardH}>Lineup</Text>
              <Text style={styles.muted}>
                {isSequential
                  ? `Sequential ON — Lot 1${plannedLots > 1 ? ` to Lot ${plannedLots}` : ''} auto-start when you tap Start for each lot.`
                  : 'Manual mode — you start each lot yourself.'}
              </Text>
              {isGeneric ? (
                <Text style={styles.muted}>
                  Generic lots 1 to {plannedLots}{show.commonTitle ? ` (“${show.commonTitle}”)` : ''} — no product entry needed; explain each item live.
                </Text>
              ) : (
                <Text style={styles.muted}>Products: {show.listingIds.length} in running order</Text>
              )}
              {listings.map((l, i) => (
                <Text key={l.id} style={styles.muted}>
                  Lot {i + 1}. {l.format === 'auction' ? '🔨' : l.format === 'buy_now' ? '🛍️' : '🎁'} {l.title} — £{listingPrice(l) || 0}
                  {l.format === 'auction' ? ` · ${l.auctionDuration || 10}s` : ''}
                  {l.quantity > 1 ? ` · qty ${l.quantity}` : ''}
                </Text>
              ))}
              {!isGeneric && show.listingIds.length === 0 ? (
                <Text style={styles.warn}>⚠️ This show has no products yet — you can go live and add lots from the room.</Text>
              ) : null}
            </View>
          </>
        )}

        {err ? <Text style={styles.error}>{err}</Text> : null}
        {notice ? <Text style={styles.ok}>{notice}</Text> : null}
      </ScrollView>

      <View style={[styles.bottomBar, { paddingBottom: insets.bottom + 12 }]}>
        {goLiveReason ? <Text style={styles.goLiveReason}>{goLiveReason}</Text> : null}
        <Pressable
          style={[styles.goLiveBtn, goLiveDisabled && styles.goLiveBtnDisabled]}
          onPress={start}
          disabled={goLiveDisabled}
        >
          {starting ? (
            <>
              <ActivityIndicator color={C.text} />
              <Text style={styles.goLiveBtnText}>{startStep || 'Starting show…'}</Text>
            </>
          ) : (
            <Text style={styles.goLiveBtnText}>{confirm ? 'Confirm — Start Show 🔴' : 'Go Live'}</Text>
          )}
        </Pressable>
        <View style={styles.bottomSecondary}>
          <Pressable style={styles.draftBtn} onPress={() => void saveDraft()}>
            <Text style={styles.draftBtnText}>Save draft</Text>
          </Pressable>
          <Pressable
            style={styles.draftBtn}
            onPress={() => router.push({ pathname: '/seller/rehearsal', params: { showId: show.id } } as Href)}
          >
            <Text style={styles.draftBtnText}>Rehearse</Text>
          </Pressable>
        </View>
      </View>

      {Platform.OS !== 'ios' && androidPicker === 'date' ? (
        <DateTimePicker
          mode="date"
          locale="en"
          value={tDate ?? new Date()}
          minimumDate={startOfToday()}
          onChange={onAndroidPickerChange('date')}
        />
      ) : null}
      {Platform.OS !== 'ios' && androidPicker === 'time' ? (
        <DateTimePicker
          mode="time"
          locale="en"
          value={tTime ?? new Date()}
          onChange={onAndroidPickerChange('time')}
        />
      ) : null}
      <Modal visible={Platform.OS === 'ios' && iosPick !== null} transparent animationType="slide" onRequestClose={() => setIosPick(null)}>
        <Pressable style={styles.fill} onPress={() => setIosPick(null)} accessibilityLabel="Cancel" />
        <View style={[styles.pickerSheet, { paddingBottom: insets.bottom + 16 }]}>
          {iosPick ? (
            <DateTimePicker
              mode={iosPick}
              locale="en"
              display="spinner"
              value={iosTemp}
              minimumDate={iosPick === 'date' ? startOfToday() : undefined}
              onChange={(_e, d) => {
                if (d) setIosTemp(d);
              }}
            />
          ) : null}
          <View style={styles.pickerActions}>
            <Pressable style={styles.pickerCancel} onPress={() => setIosPick(null)}>
              <Text style={styles.pickerCancelText}>Cancel</Text>
            </Pressable>
            <Pressable style={styles.pickerDone} onPress={confirmIosPick}>
              <Text style={styles.pickerDoneText}>Done</Text>
            </Pressable>
          </View>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: C.bg },
  center: { flex: 1, backgroundColor: C.bg, alignItems: 'center', justifyContent: 'center', padding: 20, gap: 8 },
  content: { padding: 16, backgroundColor: C.bg, flexGrow: 1 },
  topRow: { flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 12 },
  backBtn: { width: 40, height: 40, borderRadius: 20, borderWidth: 1.5, borderColor: C.border, backgroundColor: C.card, alignItems: 'center', justifyContent: 'center' },
  backGlyph: { color: C.text, fontSize: 24, fontWeight: '800', lineHeight: 26 },
  h: { color: C.text, fontSize: 20, fontWeight: '800', flex: 1 },
  previewToggle: { backgroundColor: C.input, borderRadius: 999, paddingHorizontal: 14, paddingVertical: 9 },
  previewToggleOn: { backgroundColor: C.text },
  previewToggleText: { color: C.text, fontWeight: '800', fontSize: 13 },
  previewToggleTextOn: { color: C.yellow },
  coverBox: {
    height: 210, borderRadius: 16, overflow: 'hidden', marginBottom: 16,
    borderWidth: 1.5, borderColor: C.border, backgroundColor: C.card,
    alignItems: 'center', justifyContent: 'center',
  },
  coverImg: { width: '100%', height: '100%' },
  coverChangeChip: {
    position: 'absolute', right: 12, bottom: 12,
    backgroundColor: C.text, borderRadius: 999, paddingHorizontal: 14, paddingVertical: 8,
  },
  coverChangeText: { color: '#fff', fontWeight: '800', fontSize: 13 },
  coverPlaceholder: { alignItems: 'center', gap: 6 },
  coverPlaceholderIcon: { fontSize: 34 },
  coverPlaceholderText: { color: C.text, fontWeight: '800', fontSize: 16 },
  card: {
    backgroundColor: C.card, borderWidth: 1.5, borderColor: C.border,
    borderRadius: 16, padding: 16, marginBottom: 14, gap: 4,
  },
  cardH: { color: C.text, fontSize: 16, fontWeight: '800', marginBottom: 8 },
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
  detailRow: {
    flexDirection: 'row', alignItems: 'center', gap: 10,
    minHeight: 52, paddingVertical: 10, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: C.border,
  },
  detailRowError: { backgroundColor: '#FEF3F2', borderRadius: 10, paddingHorizontal: 8 },
  detailLabel: { color: C.muted, fontSize: 13, fontWeight: '600', width: 104 },
  detailValue: { color: C.text, fontSize: 15, fontWeight: '600', flex: 1 },
  detailValueError: { color: '#D92D20', fontWeight: '800' },
  detailChevron: { color: C.muted, fontSize: 20, fontWeight: '800' },
  editor: { paddingVertical: 10, paddingBottom: 14, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: C.border },
  label: { color: C.muted, fontSize: 13, fontWeight: '600', marginTop: 10, marginBottom: 6 },
  input: {
    backgroundColor: '#FFFFFF', borderColor: C.border, borderWidth: 1.5, borderRadius: 14,
    height: 56, paddingHorizontal: 16, color: C.text, fontSize: 16,
  },
  helper: { color: C.muted, fontSize: 13, marginTop: 8 },
  editorBtns: { flexDirection: 'row', gap: 10, marginTop: 12 },
  editorCancel: {
    flex: 1, borderWidth: 1.5, borderColor: C.border, borderRadius: 999,
    paddingVertical: 11, alignItems: 'center', backgroundColor: '#fff',
  },
  editorCancelText: { color: C.text, fontWeight: '700', fontSize: 14 },
  editorSave: { flex: 1, backgroundColor: C.yellow, borderRadius: 999, paddingVertical: 11, alignItems: 'center' },
  editorSaveText: { color: C.onYellow, fontWeight: '800', fontSize: 14 },
  switchInlineRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 8 },
  switchInlineLabel: { color: C.text, fontWeight: '600', flex: 1, paddingRight: 12 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 6 },
  chip: { backgroundColor: C.input, borderRadius: 999, paddingHorizontal: 18, paddingVertical: 10 },
  chipActive: { backgroundColor: C.text },
  chipText: { color: '#333333', fontWeight: '700', fontSize: 14 },
  chipTextActive: { color: '#fff' },
  pickerField: {
    backgroundColor: '#FFFFFF', borderColor: C.border, borderWidth: 1.5, borderRadius: 14,
    height: 56, paddingHorizontal: 16, flexDirection: 'row', alignItems: 'center',
  },
  pickerIcon: { fontSize: 16, marginRight: 10 },
  pickerText: { color: C.text, fontSize: 16, flex: 1 },
  pickerPlaceholder: { color: C.muted },
  pickerCaret: { color: C.muted, fontSize: 16, fontWeight: '800' },
  fill: { flex: 1 },
  pickerSheet: {
    backgroundColor: C.card, borderTopLeftRadius: 24, borderTopRightRadius: 24,
    paddingHorizontal: 20, paddingTop: 12,
  },
  pickerActions: { flexDirection: 'row', gap: 10, marginTop: 6 },
  pickerCancel: { flex: 1, borderWidth: 1.5, borderColor: C.border, borderRadius: 999, paddingVertical: 12, alignItems: 'center' },
  pickerCancelText: { color: C.text, fontWeight: '700', fontSize: 15 },
  pickerDone: { flex: 1, backgroundColor: C.yellow, borderRadius: 999, paddingVertical: 12, alignItems: 'center' },
  pickerDoneText: { color: C.onYellow, fontWeight: '800', fontSize: 15 },
  camThumb: {
    height: 110, borderRadius: 12, backgroundColor: C.input, borderWidth: 1.5, borderColor: C.border,
    alignItems: 'center', justifyContent: 'center', gap: 6, marginBottom: 10,
  },
  camThumbIcon: { fontSize: 30 },
  camThumbText: { color: C.muted, fontSize: 13, paddingHorizontal: 16, textAlign: 'center' },
  permRow: { flexDirection: 'row', alignItems: 'center', minHeight: 48, paddingVertical: 8, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: C.border },
  permLabel: { color: C.text, fontWeight: '600', fontSize: 15, width: 110 },
  permValue: { color: C.muted, flex: 1 },
  allowBtn: { backgroundColor: C.yellow, borderRadius: 999, paddingHorizontal: 16, paddingVertical: 8 },
  allowBtnText: { color: C.onYellow, fontWeight: '800', fontSize: 13 },
  testCamBtn: {
    borderWidth: 1.5, borderColor: C.text, borderRadius: 999, paddingVertical: 11,
    alignItems: 'center', marginTop: 10, backgroundColor: '#fff',
  },
  testCamBtnText: { color: C.text, fontWeight: '800', fontSize: 14 },
  buyerCard: {
    backgroundColor: C.card, borderWidth: 1.5, borderColor: C.border,
    borderRadius: 16, padding: 14, gap: 6, marginBottom: 14,
  },
  buyerCover: { height: 180, borderRadius: 12, overflow: 'hidden', backgroundColor: C.input, marginBottom: 10 },
  buyerCoverImg: { width: '100%', height: '100%' },
  buyerPill: {
    position: 'absolute', top: 10, left: 10, maxWidth: '92%', backgroundColor: 'rgba(255,255,255,0.92)',
    borderRadius: 999, paddingHorizontal: 10, paddingVertical: 4,
  },
  buyerPillText: { color: C.text, fontSize: 11, fontWeight: '800' },
  buyerTitle: { color: C.text, fontSize: 19, fontWeight: '800' },
  buyerSub: { color: C.muted, fontSize: 14 },
  muted: { color: C.muted, lineHeight: 20 },
  warn: { color: '#b45309', fontWeight: '600', marginTop: 6 },
  error: { color: '#b91c1c', backgroundColor: '#fef2f2', borderRadius: 10, padding: 9, marginTop: 12 },
  ok: { color: '#15803d', fontWeight: '700', marginTop: 10 },
  bottomBar: {
    position: 'absolute', left: 0, right: 0, bottom: 0,
    backgroundColor: '#FFFFFF', borderTopWidth: 1, borderTopColor: C.border,
    paddingHorizontal: 16, paddingTop: 12,
  },
  goLiveReason: { color: '#D92D20', fontSize: 13, fontWeight: '700', textAlign: 'center', marginBottom: 8 },
  goLiveBtn: {
    backgroundColor: C.yellow, borderRadius: 999, paddingVertical: 16,
    alignItems: 'center', justifyContent: 'center', minHeight: 56,
  },
  goLiveBtnDisabled: { opacity: 0.45 },
  goLiveBtnText: { color: C.onYellow, fontWeight: '900', fontSize: 17 },
  bottomSecondary: { flexDirection: 'row', gap: 10, marginTop: 10 },
  draftBtn: {
    flex: 1, borderWidth: 1.5, borderColor: C.border, borderRadius: 999,
    paddingVertical: 12, alignItems: 'center', backgroundColor: '#fff',
  },
  draftBtnText: { color: C.text, fontWeight: '700', fontSize: 14 },
});

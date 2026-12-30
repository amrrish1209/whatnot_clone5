import { useEffect, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import * as ImagePicker from 'expo-image-picker';
import { useVideoPlayer, VideoView } from 'expo-video';
import { Check, X } from 'lucide-react-native';

import { C, loadSession, mediaSrc, uploadMediaVideo } from './api';

export interface RecordedVideoValue {
  url: string;
  name: string;
  size: number | null;
  duration: number | null; // seconds
}

/** Shown in the UI next to the picker (edit text + validation mirror it). */
export const RECORDED_VIDEO_LIMITS_TEXT = 'MP4, WebM or MOV · up to 100 MB · up to 30 min';
const MAX_BYTES = 100 * 1024 * 1024;
const MAX_DURATION_MS = 30 * 60 * 1000;
const ALLOWED_EXTS = ['.mp4', '.webm', '.mov', '.m4v'];

interface PickedAsset {
  uri: string;
  name: string;
  mimeType: string;
  size: number | null;
  durationMs: number | null;
}

function fmtSize(bytes: number | null): string {
  if (!bytes) return '';
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function fmtDuration(sec: number | null): string {
  if (!sec || !Number.isFinite(sec) || sec <= 0) return '';
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return m > 0 ? `${m}:${String(s).padStart(2, '0')}` : `${s}s`;
}

/** Paused first-frame preview; reports the real duration once loaded. */
function PreviewPlayer({ source, onDuration }: { source: string; onDuration: (sec: number) => void }) {
  const player = useVideoPlayer(source, (p) => {
    p.loop = false;
    p.muted = true;
    p.pause();
  });
  const reportedRef = useRef(false);
  useEffect(() => {
    const iv = setInterval(() => {
      if (reportedRef.current) return;
      const st = (player as unknown as { status?: string; duration?: number }).status;
      const dur = (player as unknown as { duration?: number }).duration;
      if ((st === 'readyToPlay' || st === 'loaded') && typeof dur === 'number' && dur > 0) {
        reportedRef.current = true;
        onDuration(Math.round(dur));
        clearInterval(iv);
      }
    }, 400);
    return () => clearInterval(iv);
  }, [player, onDuration]);
  return <VideoView player={player} style={styles.preview} contentFit="cover" nativeControls={false} />;
}

/**
 * Pick + upload a recorded show video (reuses POST /media/video).
 * Validates format/size/duration up front with friendly errors, shows
 * upload progress, keeps the asset for one-tap Retry on failure, and
 * reports the real duration from the preview player once uploaded.
 */
export function RecordedVideoPicker({
  value,
  onChange,
}: {
  value: RecordedVideoValue | null;
  onChange: (v: RecordedVideoValue | null) => void;
}) {
  const [uploading, setUploading] = useState(false);
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState('');
  const [lastAsset, setLastAsset] = useState<PickedAsset | null>(null);

  const upload = async (asset: PickedAsset) => {
    setError('');
    setUploading(true);
    setProgress(0);
    try {
      const { token } = await loadSession();
      if (!token) {
        setError('Log in as a seller first (Account tab).');
        return;
      }
      const url = await uploadMediaVideo(token, asset.uri, asset.name, asset.mimeType, setProgress);
      onChange({
        url,
        name: asset.name,
        size: asset.size,
        duration: asset.durationMs ? Math.round(asset.durationMs / 1000) : null,
      });
    } catch (e) {
      setError(e instanceof Error && e.message ? e.message : 'Upload failed — try again.');
    } finally {
      setUploading(false);
    }
  };

  const pick = async () => {
    setError('');
    try {
      await ImagePicker.requestMediaLibraryPermissionsAsync();
    } catch {
      // system picker can still open without the broad permission
    }
    const picked = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['videos'],
      quality: 1,
    });
    if (picked.canceled || !picked.assets?.length) return;
    const a = picked.assets[0];
    const name = a.fileName || 'recorded-video.mp4';
    const dot = name.lastIndexOf('.');
    const ext = dot >= 0 ? name.slice(dot).toLowerCase() : '';
    const uriExt = a.uri.split(/[?#]/)[0].slice(a.uri.lastIndexOf('.')).toLowerCase();
    const asset: PickedAsset = {
      uri: a.uri,
      name,
      mimeType: a.mimeType || 'video/mp4',
      size: a.fileSize ?? null,
      durationMs: a.duration ?? null,
    };
    if (!ALLOWED_EXTS.includes(ext) && !ALLOWED_EXTS.includes(uriExt)) {
      setError('Choose an MP4, WebM or MOV video.');
      return;
    }
    if (asset.size && asset.size > MAX_BYTES) {
      setError('Video is too large (max 100 MB).');
      return;
    }
    if (asset.durationMs && asset.durationMs > MAX_DURATION_MS) {
      setError('Video is too long (max 30 minutes).');
      return;
    }
    setLastAsset(asset);
    void upload(asset);
  };

  const remove = () => {
    onChange(null);
    setLastAsset(null);
    setError('');
  };

  return (
    <View>
      {uploading ? (
        <View style={styles.uploadBox}>
          <Text style={styles.uploadTitle}>Uploading… {progress}%</Text>
          <View style={styles.progressTrack}>
            <View style={[styles.progressFill, { width: `${Math.min(100, progress)}%` }]} />
          </View>
          <Text style={styles.hint}>Please wait — don’t close the app.</Text>
        </View>
      ) : value ? (
        <View>
          <PreviewPlayer
            source={mediaSrc(value.url) ?? value.url}
            onDuration={(sec) => {
              if (value.duration !== sec) onChange({ ...value, duration: sec });
            }}
          />
          <View style={styles.metaRow}>
            <Text style={styles.metaText} numberOfLines={1}>
              {value.name}
              {value.size ? ` · ${fmtSize(value.size)}` : ''}
              {value.duration ? ` · ${fmtDuration(value.duration)}` : ''}
            </Text>
          </View>
          <View style={styles.readyRow}>
            <View style={styles.checkCircle}>
              <Check size={12} color="#fff" strokeWidth={3.2} />
            </View>
            <Text style={styles.readyText}>Video ready</Text>
          </View>
          <View style={styles.actionsRow}>
            <Pressable style={styles.changeBtn} onPress={() => void pick()}>
              <Text style={styles.changeBtnText}>Change</Text>
            </Pressable>
            <Pressable style={styles.removeBtn} onPress={remove}>
              <X size={14} color={C.text} strokeWidth={2.4} />
              <Text style={styles.removeBtnText}>Remove</Text>
            </Pressable>
          </View>
        </View>
      ) : (
        <Pressable style={styles.pickBox} onPress={() => void pick()}>
          <Text style={styles.pickIcon}>🎬</Text>
          <Text style={styles.pickTitle}>Pick a recorded video</Text>
          <Text style={styles.hint}>{RECORDED_VIDEO_LIMITS_TEXT}</Text>
        </Pressable>
      )}

      {error ? (
        <View style={styles.errorRow}>
          <Text style={styles.errorText}>{error}</Text>
          {lastAsset && !uploading ? (
            <Pressable style={styles.retryBtn} onPress={() => void upload(lastAsset)}>
              <Text style={styles.retryBtnText}>Retry</Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  pickBox: {
    borderWidth: 1.5, borderColor: C.border, borderRadius: 14, backgroundColor: '#FFFFFF',
    paddingVertical: 20, paddingHorizontal: 16, alignItems: 'center', gap: 4,
  },
  pickIcon: { fontSize: 28 },
  pickTitle: { color: C.text, fontSize: 16, fontWeight: '800' },
  hint: { color: C.muted, fontSize: 13, marginTop: 6, textAlign: 'center' },
  uploadBox: {
    borderWidth: 1.5, borderColor: C.border, borderRadius: 14, backgroundColor: '#FFFFFF',
    padding: 18, alignItems: 'stretch',
  },
  uploadTitle: { color: C.text, fontSize: 16, fontWeight: '800', textAlign: 'center' },
  progressTrack: { height: 8, borderRadius: 4, backgroundColor: '#E8E6E3', overflow: 'hidden', marginTop: 12 },
  progressFill: { height: '100%', backgroundColor: C.yellow, borderRadius: 4 },
  preview: { width: '100%', height: 170, borderRadius: 14, backgroundColor: '#000', marginBottom: 10 },
  metaRow: { marginBottom: 6 },
  metaText: { color: C.text, fontSize: 14, fontWeight: '600' },
  readyRow: { flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 10 },
  checkCircle: {
    width: 20, height: 20, borderRadius: 10, backgroundColor: '#16A34A',
    alignItems: 'center', justifyContent: 'center',
  },
  readyText: { color: '#15803D', fontWeight: '800', fontSize: 14 },
  actionsRow: { flexDirection: 'row', gap: 10 },
  changeBtn: {
    flex: 1, borderWidth: 1.5, borderColor: C.text, borderRadius: 999,
    paddingVertical: 11, alignItems: 'center', backgroundColor: '#fff',
  },
  changeBtnText: { color: C.text, fontWeight: '800', fontSize: 14 },
  removeBtn: {
    flex: 1, flexDirection: 'row', gap: 6, borderWidth: 1.5, borderColor: C.border, borderRadius: 999,
    paddingVertical: 11, alignItems: 'center', justifyContent: 'center', backgroundColor: '#fff',
  },
  removeBtnText: { color: C.text, fontWeight: '700', fontSize: 14 },
  errorRow: { marginTop: 10, gap: 8 },
  errorText: { color: '#b91c1c', fontSize: 13, fontWeight: '600' },
  retryBtn: { alignSelf: 'flex-start', backgroundColor: C.text, borderRadius: 999, paddingHorizontal: 18, paddingVertical: 9 },
  retryBtnText: { color: '#fff', fontWeight: '800', fontSize: 13 },
});

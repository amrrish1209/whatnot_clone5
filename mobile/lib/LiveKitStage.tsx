import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { PermissionsAndroid, Platform, Pressable, StyleSheet, Text, View } from 'react-native';

import { ApiError, apiJson } from './api';

type TokenData = { token: string; ws_url: string };

/** Renders the first camera track inside a LiveKitRoom (native only). */
function CameraTrackView({
  lk,
  isPublisher,
  onReady,
  onCameraError,
}: {
  lk: any;
  isPublisher: boolean;
  onReady?: () => void;
  onCameraError?: (msg: string) => void;
}) {
  // onlySubscribed:false so the local preview track is included even
  // before it is fully published/subscribed.
  const tracks = lk.useTracks(undefined, { onlySubscribed: false });
  const { localParticipant } = lk.useLocalParticipant();
  const connState = lk.useConnectionState();

  // Stable refs so the enable effect never churns on re-renders
  // (the room re-renders constantly for the countdown/chat — tearing
  // the camera down and re-enabling it on each render made the
  // picture flicker in and out).
  const onErrorRef = useRef(onCameraError);
  onErrorRef.current = onCameraError;
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;
  const participantRef = useRef(localParticipant);
  participantRef.current = localParticipant;
  const enabledRef = useRef(false);
  const firstRef = useRef<any>(null);
  const facingInitRef = useRef(false);
  // Which lens is publishing: front ('user') by default, switchable to the
  // back camera (best for showing products) and back.
  const [facing, setFacing] = useState<'user' | 'environment'>('user');

  const switchCamera = useCallback(async (next: 'user' | 'environment') => {
    if (next === facing) return;
    const track = firstRef.current?.publication?.track;
    const lensOf = () => {
      try {
        return String(track?.mediaStreamTrack?.getSettings?.().facingMode || '');
      } catch {
        return '';
      }
    };
    try {
      if (track && typeof track.restartTrack === 'function') {
        // Recreate the capture track with the other lens. applyConstraints
        // cannot change facingMode on Android ("constraint violation"), and
        // setCameraEnabled(false/true) only mutes/unmutes the same track.
        await track.restartTrack({ facingMode: next });
      }
      if (lensOf() !== next && track && typeof track.replaceTrack === 'function') {
        // restartTrack did not change the capture device: open the other
        // lens directly and swap it into the existing sender.
        const nav: any = (globalThis as any).navigator;
        const gum = nav?.mediaDevices?.getUserMedia;
        if (gum) {
          const stream = await gum.call(nav.mediaDevices, { video: { facingMode: next }, audio: false });
          const ms = stream.getVideoTracks()[0];
          await track.replaceTrack(ms, true);
        }
      }
      if (lensOf() !== next && !track) {
        // Last-resort fallback: republish from the other lens.
        await participantRef.current.setCameraEnabled(false);
        await participantRef.current.setCameraEnabled(true, { facingMode: next } as never);
      }
      setFacing(next);
    } catch {
      // Switching failed (e.g. no back camera) — keep the current lens.
    }
  }, [facing]);

  // Enable once, after the room is connected (enabling earlier silently
  // fails in livekit-client) and Android camera/mic permissions are
  // granted (rendering/requesting before permission = black preview).
  useEffect(() => {
    if (!isPublisher || connState !== 'connected' || enabledRef.current) return;
    enabledRef.current = true;
    let cancelled = false;
    (async () => {
      try {
        if (Platform.OS === 'android') {
          const res = await PermissionsAndroid.requestMultiple([
            PermissionsAndroid.PERMISSIONS.CAMERA,
            PermissionsAndroid.PERMISSIONS.RECORD_AUDIO,
          ]);
          const camOk =
            res[PermissionsAndroid.PERMISSIONS.CAMERA] === PermissionsAndroid.RESULTS.GRANTED;
          if (!camOk) {
            if (!cancelled) {
              enabledRef.current = false;
              onErrorRef.current?.(
                'Camera permission denied — allow Camera in system settings, then tap Camera again.',
              );
            }
            return;
          }
        }
        if (cancelled) return;
        const ok = await participantRef.current.setCameraEnabled(true);
        if (!cancelled && !ok) {
          enabledRef.current = false;
          onErrorRef.current?.('Camera permission denied — allow Camera in system settings, then tap Camera again.');
        }
      } catch {
        if (!cancelled) {
          enabledRef.current = false;
          onErrorRef.current?.('Could not start the camera — check Camera permission in system settings.');
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isPublisher, connState]);

  // Disable only on unmount.
  useEffect(() => {
    return () => {
      participantRef.current.setCameraEnabled(false).catch(() => {});
    };
  }, []);

  // Prefer the local camera track for the publisher preview; otherwise
  // the first remote video track. Require the underlying MediaStreamTrack.
  const first =
    (tracks || []).find(
      (t: any) => t.participant?.isLocal && t.publication?.track && t.publication?.kind === 'video',
    ) ||
    (tracks || []).find(
      (t: any) => t.publication?.track && (t.publication?.kind === 'video' || t.source === 'camera'),
    );

  useEffect(() => {
    if (first) onReadyRef.current?.();
  }, [first]);

  // Reflect the lens that is actually capturing (once), so the Front/Back
  // chips never claim the wrong one.
  useEffect(() => {
    if (facingInitRef.current || !first) return;
    facingInitRef.current = true;
    try {
      const fm = first?.publication?.track?.mediaStreamTrack?.getSettings?.().facingMode;
      if (fm === 'user' || fm === 'environment') setFacing(fm);
    } catch {
      // keep the default
    }
  }, [first]);

  firstRef.current = first;

  if (!first) return null;
  // Explicit fullscreen sizing (absolute + 100%): a flex-only chain through
  // the LiveKitRoom fragment can collapse the native surface to 0 height.
  // zOrder keeps the RTC surface above the product-video surface on Android.
  return (
    <View style={styles.fillAbs}>
      <lk.VideoTrack
        key={`${first.participant?.identity || 'p'}-${first.publication?.sid || 't'}`}
        trackRef={first}
        style={styles.fillAbs}
        objectFit="cover"
        zOrder={1}
        mirror={isPublisher && first.participant?.isLocal && facing === 'user'}
      />
      {isPublisher ? (
        <View style={styles.lensRow}>
          <Pressable
            style={[styles.lensBtn, facing === 'user' && styles.lensBtnOn]}
            onPress={() => void switchCamera('user')}
            accessibilityLabel="Front camera"
          >
            <Text style={[styles.lensText, facing === 'user' && styles.lensTextOn]}>🤳 Front</Text>
          </Pressable>
          <Pressable
            style={[styles.lensBtn, facing === 'environment' && styles.lensBtnOn]}
            onPress={() => void switchCamera('environment')}
            accessibilityLabel="Back camera"
          >
            <Text style={[styles.lensText, facing === 'environment' && styles.lensTextOn]}>📷 Back</Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}

/**
 * Native live-camera layer (Expo mirror of the web LiveKitStage).
 * Renders `children` (product video/image) always; on iOS/Android,
 * overlays the LiveKit camera track when enabled and a token can be
 * fetched. Mirrors the web behaviour: 503 (no LiveKit keys) / 409
 * (not live) quietly fall back to the product-media stage.
 * On web this is a pass-through (the PWA has its own LiveKit stage).
 */
export default function LiveCamera(props: {
  streamId: number;
  apiToken: string | null;
  isPublisher: boolean;
  enabled: boolean;
  children: ReactNode;
}) {
  const [lk, setLk] = useState<any>(null);
  const [tokenData, setTokenData] = useState<TokenData | null>(null);
  const [camStatus, setCamStatus] = useState<string | null>(null);

  useEffect(() => {
    if (Platform.OS === 'web') return;
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const m = require('@livekit/react-native');
      try {
        m.registerGlobals?.();
      } catch {
        // globals already registered
      }
      setLk(m);
    } catch {
      setLk(null);
    }
  }, []);

  useEffect(() => {
    if (!props.enabled || !lk || !props.apiToken) {
      setTokenData(null);
      setCamStatus(null);
      return;
    }
    let live = true;
    setCamStatus('Connecting camera…');
    apiJson<TokenData>(`/streams/${props.streamId}/livekit-token`, {
      method: 'POST',
      token: props.apiToken,
    })
      .then((d) => {
        if (live) setTokenData(d);
      })
      .catch((e) => {
        if (!live) return;
        setTokenData(null);
        const status = e instanceof ApiError ? e.status : 0;
        setCamStatus(
          status === 503
            ? 'Camera unavailable — live video is not configured on the server.'
            : status === 409
              ? 'Camera unavailable — this stream is not live yet.'
              : status === 401
                ? 'Camera unavailable — please log in again.'
                : 'Camera connection failed — tap Camera OFF, then ON again.',
        );
      });
    return () => {
      live = false;
    };
  }, [props.enabled, lk, props.streamId, props.apiToken]);

  // Hooks must run before the early return below — calling them after it
  // changed the hook count between renders when the camera toggled,
  // crashing the room screen ("camera opens then comes out").
  const handleReady = useCallback(() => setCamStatus(null), []);
  const handleCamError = useCallback((msg: string) => setCamStatus(msg), []);

  if (Platform.OS === 'web' || !lk || !tokenData || !props.enabled) {
    return <>{props.children}</>;
  }

  const Room = lk.LiveKitRoom;
  return (
    <View style={styles.fill}>
      {props.children}
      <View style={styles.fill} pointerEvents="box-none">
        <Room
          serverUrl={tokenData.ws_url}
          token={tokenData.token}
          audio={props.isPublisher}
          video={false}
          connect
          options={{ adaptiveStream: false, dynacast: false }}
          onConnected={() => setCamStatus('Camera on — waiting for video…')}
          onError={() => setCamStatus('Camera connection failed — tap Camera OFF, then ON again.')}
        >
          <CameraTrackView
            lk={lk}
            isPublisher={props.isPublisher}
            onReady={handleReady}
            onCameraError={handleCamError}
          />
        </Room>
      </View>
      {props.enabled && camStatus ? (
        <View style={styles.statusPill} pointerEvents="none">
          <Text style={styles.statusText}>{camStatus}</Text>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 },
  fillAbs: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, width: '100%', height: '100%' },
  lensRow: {
    position: 'absolute',
    top: 110,
    right: 14,
    flexDirection: 'row',
    gap: 6,
  },
  lensBtn: {
    height: 38,
    paddingHorizontal: 12,
    borderRadius: 19,
    backgroundColor: 'rgba(12,12,12,0.75)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  lensBtnOn: { backgroundColor: '#ffe414' },
  lensText: { color: '#ffffff', fontWeight: '700', fontSize: 13 },
  lensTextOn: { color: '#111111' },
  statusPill: {
    position: 'absolute', left: 12, bottom: 230, maxWidth: '75%',
    backgroundColor: 'rgba(12,12,12,0.88)', borderRadius: 999,
    paddingHorizontal: 14, paddingVertical: 9,
  },
  statusText: { color: '#ffe414', fontWeight: '700', fontSize: 13 },
});

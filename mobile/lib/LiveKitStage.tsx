import { useEffect, useState, type ReactNode } from 'react';
import { Platform, StyleSheet, Text, View } from 'react-native';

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

  useEffect(() => {
    if (!isPublisher) return;
    // Enabling before the room is connected silently fails in
    // livekit-client — wait for the connected state (like the web
    // stage does), then publish and report permission failures.
    if (connState !== 'connected') return;
    let cancelled = false;
    localParticipant
      .setCameraEnabled(true)
      .then((ok: boolean) => {
        if (!cancelled && !ok) {
          onCameraError?.('Camera permission denied — allow Camera in system settings, then tap Camera again.');
        }
      })
      .catch(() => {
        if (!cancelled) onCameraError?.('Could not start the camera — check Camera permission in system settings.');
      });
    return () => {
      cancelled = true;
      localParticipant.setCameraEnabled(false).catch(() => {});
    };
  }, [isPublisher, localParticipant, connState, onCameraError]);

  const first = (tracks || []).find(
    (t: any) => t.publication?.track && (t.publication?.kind === 'video' || t.source === 'camera'),
  );

  useEffect(() => {
    if (first) onReady?.();
  }, [first, onReady]);

  if (!first) return null;
  return (
    <View style={styles.flex}>
      <lk.VideoTrack
        trackRef={first}
        style={styles.flex}
        objectFit="cover"
        mirror={isPublisher}
      />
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

  if (Platform.OS === 'web' || !lk || !tokenData || !props.enabled) {
    return <>{props.children}</>;
  }

  const Room = lk.LiveKitRoom;
  return (
    <View style={styles.fill}>
      {props.children}
      <View style={styles.fill} pointerEvents="none">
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
            onReady={() => setCamStatus(null)}
            onCameraError={(msg) => setCamStatus(msg)}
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
  flex: { flex: 1 },
  statusPill: {
    position: 'absolute', left: 12, bottom: 230, maxWidth: '75%',
    backgroundColor: 'rgba(12,12,12,0.88)', borderRadius: 999,
    paddingHorizontal: 14, paddingVertical: 9,
  },
  statusText: { color: '#ffe414', fontWeight: '700', fontSize: 13 },
});

import { useEffect, useState, type ReactNode } from 'react';
import { Platform, StyleSheet, View } from 'react-native';

import { apiJson } from './api';

type TokenData = { token: string; ws_url: string };

/** Renders the first camera track inside a LiveKitRoom (native only). */
function CameraTrackView({ lk, isPublisher }: { lk: any; isPublisher: boolean }) {
  const tracks = lk.useTracks();
  const { localParticipant } = lk.useLocalParticipant();

  useEffect(() => {
    if (!isPublisher) return;
    localParticipant.setCameraEnabled(true).catch(() => {});
    return () => {
      localParticipant.setCameraEnabled(false).catch(() => {});
    };
  }, [isPublisher, localParticipant]);

  const first = (tracks || []).find(
    (t: any) => t.publication?.kind === 'video' || t.source === 'camera',
  );
  if (!first) return null;
  return (
    <lk.VideoTrack
      trackRef={first}
      style={styles.fill}
      objectFit="cover"
      mirror={isPublisher}
    />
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
      return;
    }
    let live = true;
    apiJson<TokenData>(`/streams/${props.streamId}/livekit-token`, {
      method: 'POST',
      token: props.apiToken,
    })
      .then((d) => {
        if (live) setTokenData(d);
      })
      .catch(() => {
        if (live) setTokenData(null);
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
        >
          <CameraTrackView lk={lk} isPublisher={props.isPublisher} />
        </Room>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 },
});

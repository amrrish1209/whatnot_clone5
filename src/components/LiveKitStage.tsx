import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Room, RoomEvent, Track } from 'livekit-client';

type LiveKitToken = {
  token: string;
  ws_url: string;
  room_name: string;
  identity: string;
  participant_role: 'publisher' | 'viewer';
  can_publish: boolean;
  can_subscribe: boolean;
};

type Status = 'idle' | 'connecting' | 'live' | 'unavailable';

/**
 * Live WebRTC stage for a room (LiveKit).
 *
 * - The owning seller ("publisher") must click "Start camera & go live"
 *   (camera/mic permission needs a user gesture), then publishes their
 *   camera + microphone and sees a local preview with mute toggles.
 * - Buyers ("viewers") connect automatically, subscribe-only, and see
 *   the seller's video as soon as a video track arrives.
 * - If LiveKit is not configured on the backend (token endpoint 503),
 *   the stream has ended, or anything fails, the caller's `fallback`
 *   (product video / image / emoji stage) is rendered instead, so the
 *   existing auction room keeps working with no keys set.
 */
export default function LiveKitStage(props: {
  /** Backend stream id; undefined for local/demo rooms. */
  streamId?: number;
  /** App JWT used to request the LiveKit token. */
  authToken: string | null;
  /** True only for the seller who owns this room. */
  isPublisher: boolean;
  /**
   * Seller chose "camera" before going live: start publishing right away
   * so they can preview/check their camera before starting the auction.
   */
  cameraFirst?: boolean;
  /** Preferred camera lens: 'user' = front (selfie), 'environment' = back. */
  facingMode?: 'user' | 'environment';
  enabled: boolean;
  apiUrl: string;
  title: string;
  fallback: ReactNode;
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const roomRef = useRef<Room | null>(null);
  const [status, setStatus] = useState<Status>('idle');
  const [hasVideo, setHasVideo] = useState(false);
  const [camOn, setCamOn] = useState(true);
  const [micOn, setMicOn] = useState(true);
  const [error, setError] = useState('');
  // Viewers connect on mount; publishers wait for the explicit click so
  // the browser's camera/mic prompt is tied to a user gesture.
  const [started, setStarted] = useState(!props.isPublisher);
  const [facing, setFacing] = useState<'user' | 'environment'>(props.facingMode === 'environment' ? 'environment' : 'user');
  const facingRef = useRef(facing);
  facingRef.current = facing;

  useEffect(() => {
    if (!props.isPublisher) setStarted(true);
    // Pre-live camera choice: preview/publish before the auction starts.
    if (props.isPublisher && props.cameraFirst) setStarted(true);
  }, [props.isPublisher, props.cameraFirst]);

  useEffect(() => {
    if (!props.enabled || !props.streamId || !props.authToken || !started) {
      setStatus('idle');
      return;
    }
    let cancelled = false;
    let room: Room | null = null;

    const connect = async () => {
      setStatus('connecting');
      setError('');
      try {
        const res = await fetch(`${props.apiUrl}/streams/${props.streamId}/livekit-token`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${props.authToken}` },
        });
        const data = (await res.json().catch(() => null)) as LiveKitToken | { detail?: string } | null;
        // 503 = no LiveKit keys on the server; 409 = not live / ended.
        // Both quietly fall back to the product-video stage.
        if (res.status === 503 || res.status === 409) {
          if (!cancelled) setStatus('unavailable');
          return;
        }
        if (!res.ok) {
          throw new Error(
            data && 'detail' in data && typeof data.detail === 'string'
              ? data.detail
              : `Live video unavailable (${res.status})`,
          );
        }
        if (cancelled) return;
        const tokenData = data as LiveKitToken;

        // NOTE: dynacast/adaptiveStream stay OFF. With dynacast on, the
        // server pauses the publisher's layers until subscribers signal
        // visible dimensions — with our PiP/overlay stage layout that
        // signalling can stall, leaving buyers with no video frames
        // while the seller's local preview looks fine. Demo bandwidth
        // is fine without it; viewers always receive the track.
        room = new Room({ adaptiveStream: false, dynacast: false });
        roomRef.current = room;

        room.on(RoomEvent.TrackSubscribed, (track) => {
          if (track.kind === Track.Kind.Video) {
            const attach = (attempts: number) => {
              if (videoRef.current) {
                track.attach(videoRef.current);
                setHasVideo(true);
              } else if (attempts > 0) {
                // Video element not mounted yet — retry briefly.
                window.setTimeout(() => attach(attempts - 1), 250);
              }
            };
            attach(4);
            setHasVideo(true);
          } else if (audioRef.current) {
            track.attach(audioRef.current);
          }
        });
        room.on(RoomEvent.TrackUnsubscribed, (track) => {
          if (track.kind === Track.Kind.Video) {
            if (videoRef.current) track.detach(videoRef.current);
            setHasVideo(false);
          }
        });
        if (props.isPublisher) {
          room.on(RoomEvent.LocalTrackPublished, (publication) => {
            if (publication.source === Track.Source.Camera && publication.track && videoRef.current) {
              publication.track.attach(videoRef.current);
              setHasVideo(true);
              setCamOn(true);
            }
            if (publication.source === Track.Source.Microphone) setMicOn(true);
          });
          room.on(RoomEvent.LocalTrackUnpublished, (publication) => {
            if (publication.source === Track.Source.Camera) {
              setHasVideo(false);
              setCamOn(false);
            }
            if (publication.source === Track.Source.Microphone) setMicOn(false);
          });
        }

        await room.connect(tokenData.ws_url, tokenData.token);
        if (cancelled) {
          await room.disconnect();
          return;
        }
        if (props.isPublisher) {
          await room.localParticipant.setCameraEnabled(true, { facingMode: facingRef.current } as never);
          await room.localParticipant.setMicrophoneEnabled(true);
          setCamOn(true);
          setMicOn(true);
        }
        if (!cancelled) setStatus('live');
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Could not connect live video');
          setStatus('unavailable');
        }
      }
    };

    void connect();
    return () => {
      cancelled = true;
      if (roomRef.current === room) roomRef.current = null;
      void room?.disconnect().catch(() => {});
      setHasVideo(false);
    };
  }, [props.enabled, props.streamId, props.authToken, props.isPublisher, props.apiUrl, started]);

  const toggleCamera = async () => {
    const room = roomRef.current;
    if (!room) return;
    const next = !camOn;
    await room.localParticipant.setCameraEnabled(next);
    setCamOn(next);
  };
  // Switch front/back camera in place: stop the current video track and
  // publish a new one from the other lens — no room reconnect.
  const flipCamera = async () => {
    const room = roomRef.current;
    if (!room) return;
    const next = facingRef.current === 'user' ? 'environment' : 'user';
    facingRef.current = next;
    setFacing(next);
    try { sessionStorage.setItem('bidlive-camera-facing', next); } catch { /* ignore */ }
    try {
      await room.localParticipant.setCameraEnabled(false);
      await room.localParticipant.setCameraEnabled(true, { facingMode: next } as never);
      setCamOn(true);
    } catch { /* flip failed (e.g. no back camera) — keep current track */ }
  };

  const toggleMic = async () => {
    const room = roomRef.current;
    if (!room) return;
    const next = !micOn;
    await room.localParticipant.setMicrophoneEnabled(next);
    setMicOn(next);
  };

  if (!props.enabled || !props.streamId || !props.authToken) {
    return <>{props.fallback}</>;
  }

  // Publisher gate: show the product stage plus a Start button until
  // the seller explicitly asks to turn their camera on.
  if (props.isPublisher && !started) {
    return (
      <div className="stage-video-wrap lk-stage-wrap">
        {props.fallback}
        <div className="lk-overlay">
          <button className="btn yellow lk-start" onClick={() => setStarted(true)}>
            🎥 Start camera &amp; go live
          </button>
          <span className="lk-overlay-note">Buyers in this room will see your camera here.</span>
        </div>
      </div>
    );
  }

  if (status === 'unavailable') {
    return (
      <>
        {props.fallback}
        {error && (
          <p className="lk-error-inline">
            Live camera unavailable: {error}. Showing the product video instead.
          </p>
        )}
      </>
    );
  }

  return (
    <div className="stage-video-wrap lk-stage-wrap">
      {/* Until a camera track arrives, buyers/sellers keep seeing the
          product stage (image/video) underneath the empty video element. */}
      {!hasVideo && props.fallback}
      <video
        ref={videoRef}
        className={
          'stage-video lk-video' +
          (props.isPublisher ? ' lk-local' : '') +
          (hasVideo ? '' : ' lk-video-empty')
        }
        autoPlay
        playsInline
        muted={props.isPublisher}
        aria-label={props.title}
      />
      <audio ref={audioRef} className="lk-audio" autoPlay />
      <span className="live-video-badge">
        {status === 'live'
          ? props.isPublisher
            ? '● YOU ARE LIVE'
            : hasVideo
              ? '● LIVE · WEBRTC'
              : '● LIVE'
          : 'Connecting…'}
      </span>
      {status === 'live' && !hasVideo && props.isPublisher && (
        <div className="lk-waiting">Camera starting…</div>
      )}
      {status !== 'live' && <div className="lk-waiting">Connecting live video…</div>}
      {props.isPublisher && status === 'live' && (
        <div className="lk-controls">
          <button type="button" onClick={() => void toggleMic()}>
            🎤 Mic {micOn ? 'on' : 'off'}
          </button>
          <button type="button" onClick={() => void toggleCamera()}>
            🎥 Camera {camOn ? 'on' : 'off'}
          </button>
          <button type="button" onClick={() => void flipCamera()}>
            🔄 {facing === 'user' ? 'Back camera' : 'Front camera'}
          </button>
        </div>
      )}
    </div>
  );
}

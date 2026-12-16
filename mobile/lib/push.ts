import * as Device from 'expo-device';
import * as Notifications from 'expo-notifications';
import Constants from 'expo-constants';

import { apiJson } from './api';

// Foreground pushes show nothing by default in Expo; opt into an alert
// banner (the go-live handler in the root layout also surfaces them).
try {
  Notifications.setNotificationHandler({
    handleNotification: async () => ({
      shouldShowAlert: true,
      shouldPlaySound: false,
      shouldSetBadge: false,
      shouldShowBanner: true,
      shouldShowList: true,
    }),
  });
} catch {
  // Not supported in this runtime (e.g. Expo Go / web) — non-fatal.
}

/** Current OS notification permission on this device. */
export async function pushPermissionStatus(): Promise<'granted' | 'denied' | 'undetermined' | 'unsupported'> {
  try {
    if (!Device.isDevice) return 'unsupported';
    const { status } = await Notifications.getPermissionsAsync();
    if (status === 'granted') return 'granted';
    if (status === 'denied') return 'denied';
    return 'undetermined';
  } catch {
    return 'unsupported';
  }
}

/**
 * Ask for notification permission (call from a user tap) and return this
 * device's Expo push token, or null when unavailable/denied. Works in
 * development builds; in Expo Go, push tokens are unavailable on
 * SDK 53+ — the same code path runs unchanged in EAS builds.
 */
export async function registerExpoPushToken(): Promise<string | null> {
  try {
    if (!Device.isDevice) return null;
    const existing = await Notifications.getPermissionsAsync();
    let status = existing.status;
    if (status !== 'granted') {
      const req = await Notifications.requestPermissionsAsync();
      status = req.status;
    }
    if (status !== 'granted') return null;
    const projectId =
      Constants.expoConfig?.extra?.eas?.projectId || (Constants as any)?.easConfig?.projectId;
    const tokenResp = await Notifications.getExpoPushTokenAsync(
      projectId ? { projectId } : undefined,
    );
    return tokenResp.data;
  } catch {
    return null;
  }
}

/** Register (or re-register) this device's Expo token with the backend. */
export async function syncExpoPushToken(apiToken: string | null): Promise<boolean> {
  if (!apiToken || !Device.isDevice) return false;
  try {
    const perm = await Notifications.getPermissionsAsync();
    if (perm.status !== 'granted') return false;
    const t = await registerExpoPushToken();
    if (!t) return false;
    await apiJson('/push/tokens', { method: 'POST', body: { token: t, platform: 'expo' }, token: apiToken });
    return true;
  } catch {
    return false;
  }
}

/** Foreground listener (app open) + tap listener (opens the live room). */
export function addPushListeners(handlers: {
  onForeground?: (title: string, body: string, data: Record<string, unknown>) => void;
  onTapRoom?: (streamId: number) => void;
}): () => void {
  const subs: { remove: () => void }[] = [];
  try {
    subs.push(
      Notifications.addNotificationReceivedListener((n) => {
        const c = n.request.content;
        handlers.onForeground?.(c.title || 'Seller is LIVE', c.body || '', (c.data || {}) as Record<string, unknown>);
      }),
    );
    subs.push(
      Notifications.addNotificationResponseReceivedListener((resp) => {
        const data = (resp.notification.request.content.data || {}) as Record<string, unknown>;
        const streamId = Number(data.stream_id);
        if (streamId) handlers.onTapRoom?.(streamId);
      }),
    );
  } catch {
    // Notifications unavailable in this runtime.
  }
  return () => subs.forEach((s) => {
    try { s.remove(); } catch { /* ignore */ }
  });
}

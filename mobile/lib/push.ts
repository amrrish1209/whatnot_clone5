import * as Device from 'expo-device';
import * as Notifications from 'expo-notifications';
import Constants from 'expo-constants';
import { Platform } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';

import { apiJson } from './api';

// ONE push path: Expo Notifications (which internally uses FCM on Android).
// The app must not also run @react-native-firebase/messaging — two
// MESSAGING_EVENT services compete and swallow remote pushes.
export const PUSH_CHANNEL_ID = 'live';
export const PUSH_CHANNEL_NAME = 'Live shows';

/** Registered device count for the signed-in account (Account debug line). */
export async function fetchPushDeviceCount(token: string | null): Promise<number | null> {
  if (!token) return null;
  try {
    const res = await apiJson<{ registered_devices?: number }>('/push/status', { token });
    return typeof res?.registered_devices === 'number' ? res.registered_devices : null;
  } catch {
    return null;
  }
}

// Foreground pushes show nothing by default in Expo; opt into an alert
// banner (the go-live handler in the root layout also surfaces them).
try {
  Notifications.setNotificationHandler({
    handleNotification: async () => ({
      shouldShowAlert: true,
      shouldPlaySound: true,
      shouldSetBadge: false,
      shouldShowBanner: true,
      shouldShowList: true,
    }),
  });
} catch {
  // Not supported in this runtime (e.g. Expo Go / web) — non-fatal.
}

// High-importance "live" channel matching the backend payload's channelId,
// so go-live alerts appear (heads-up) even when the app is closed. Created
// at module load (app start) on Android, and again before every token
// registration so a cold start can never race channel creation.
// NOTE: Android never changes a channel the user has modified in system
// settings — if alerts seem muted, check Settings > Apps > ShopOn >
// Notifications > Live shows on the phone itself.
export async function ensurePushChannel(): Promise<boolean> {
  if (Platform.OS !== 'android') return false;
  try {
    await Notifications.setNotificationChannelAsync(PUSH_CHANNEL_ID, {
      name: PUSH_CHANNEL_NAME,
      description: 'Seller-you-follow-is-live alerts',
      // eslint-disable-next-line import/namespace -- runtime export exists; SDK types don't surface it to the namespace checker
      importance: Notifications.AndroidImportance.HIGH,
      sound: 'default',
      vibrationPattern: [0, 250, 250, 250],
      lightColor: '#FFE406',
    });
    return true;
  } catch {
    return false;
  }
}
void ensurePushChannel();

const OPT_OUT_KEY = 'expo-push-optout';
const INTENT_KEY = 'expo-push-enabled';
const TOKEN_KEY = 'expo-push-token';
const TOKEN_USER_KEY = 'expo-push-token-user';

/**
 * Whether the user has turned push ON on this device. Persisted across
 * app restarts: ON stays ON when the app is closed/reopened. Users who
 * enabled push before the intent flag existed have a saved token instead.
 */
export async function readPushWanted(): Promise<boolean> {
  try {
    if ((await AsyncStorage.getItem(OPT_OUT_KEY).catch(() => null)) === '1') return false;
    if ((await AsyncStorage.getItem(INTENT_KEY).catch(() => null)) === '1') return true;
    return !!(await AsyncStorage.getItem(TOKEN_KEY).catch(() => null));
  } catch {
    return false;
  }
}

/** Persist the user's push choice (survives app close/reopen). */
export async function writePushWanted(on: boolean): Promise<void> {
  try {
    if (on) {
      await AsyncStorage.removeItem(OPT_OUT_KEY);
      await AsyncStorage.setItem(INTENT_KEY, '1');
    } else {
      await AsyncStorage.removeItem(INTENT_KEY);
      await AsyncStorage.setItem(OPT_OUT_KEY, '1');
    }
  } catch {
    // storage unavailable — in-memory state still applies this session
  }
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
 * Ask the OS for notification permission. Call ONLY from a user tap (the
 * system prompt is a one-time opportunity on Android 13+); when it has
 * already been denied the caller should open system settings instead.
 */
export async function requestPushPermission(): Promise<'granted' | 'denied' | 'undetermined' | 'unsupported'> {
  try {
    if (!Device.isDevice) return 'unsupported';
    const { status } = await Notifications.requestPermissionsAsync();
    if (status === 'granted') return 'granted';
    if (status === 'denied') return 'denied';
    return 'undetermined';
  } catch {
    return 'unsupported';
  }
}

/**
 * Expo push token via the Expo Push service (single push path).
 * Needs a build with production credentials: EAS must have an FCM V1
 * service-account key uploaded for Android (see eas credentials), or
 * getExpoPushTokenAsync fails — google-services.json alone is NOT enough.
 */
export async function registerExpoTokenInternal(): Promise<string | null> {
  try {
    if (!Device.isDevice) return null;
    await ensurePushChannel();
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

/** Single push path: Expo token (backend relays via Expo Push / FCM V1). */
export async function registerPushToken(): Promise<{ token: string; platform: 'expo' } | null> {
  const expo = await registerExpoTokenInternal().catch(() => null);
  return expo ? { token: expo, platform: 'expo' } : null;
}

export async function registerExpoPushToken(): Promise<string | null> {
  const r = await registerPushToken();
  return r?.token ?? null;
}

/**
 * Register (or re-register) this device's Expo push token with the backend
 * for the CURRENTLY logged-in account.
 *
 * Runs on every login, app start, and foreground — and whenever the OS
 * permission is granted — so no logout/login is needed after turning
 * permission ON in system settings. The token is stored with the account
 * id it was registered for: on an account switch the backend reassigns the
 * device token to the new account (its /push/tokens upserts by token), so
 * a seller token can never keep stealing a buyer's notifications.
 *
 * Never registers silently for users who turned push OFF or never on.
 * Returns true when a token was registered with the backend.
 */
export async function syncExpoPushToken(apiToken: string | null): Promise<boolean> {
  if (!apiToken || !Device.isDevice) return false;
  try {
    if (!(await readPushWanted())) return false;
    const perm = await Notifications.getPermissionsAsync();
    if (perm.status !== 'granted') return false;
    const r = await registerPushToken();
    if (!r) return false;
    await apiJson('/push/tokens', { method: 'POST', body: { token: r.token, platform: r.platform }, token: apiToken });
    try {
      const { user } = await (async () => {
        const { loadSession } = await import('./api');
        return loadSession();
      })();
      await AsyncStorage.setItem(TOKEN_KEY, r.token);
      await AsyncStorage.setItem(TOKEN_USER_KEY, user ? String(user.id) : '');
    } catch { /* ignore */ }
    console.warn(`[push] registered (${r.platform}) for current account`);
    return true;
  } catch (e) {
    console.warn('[push] token registration failed', e);
    return false;
  }
}

/**
 * Unregister THIS device's token from the backend (called on sign-out,
 * BEFORE the session is cleared, while the auth token still works).
 * Deliberately keeps the persisted push ON/OFF choice: signing back in
 * re-registers the same device via syncExpoPushToken. Never throws.
 */
export async function unregisterPushDevice(apiToken: string | null): Promise<boolean> {
  try {
    const t = await AsyncStorage.getItem(TOKEN_KEY).catch(() => null);
    if (t && apiToken) {
      await apiJson('/push/tokens', { method: 'DELETE', body: { token: t }, token: apiToken }).catch(() => {});
    }
    await AsyncStorage.removeItem(TOKEN_KEY).catch(() => {});
    await AsyncStorage.removeItem(TOKEN_USER_KEY).catch(() => {});
    return !!t;
  } catch {
    return false;
  }
}

export interface PushTestResult {
  sent: number;
  devices: number;
  configured: boolean;
  message?: string;
}

/** Ask the backend to push a test notification to this account's devices. */
export async function sendTestPush(apiToken: string): Promise<PushTestResult> {
  return apiJson<PushTestResult>('/push/test', { method: 'POST', token: apiToken });
}

/** Friendly permission prompt state after following a seller (in-app only). */
export async function pushPromptState(): Promise<'granted' | 'denied' | 'undetermined' | 'unsupported'> {
  return pushPermissionStatus();
}

/** Foreground listener (app open) + tap listener (opens the live room). */
export function addPushListeners(handlers: {
  onForeground?: (title: string, body: string, data: Record<string, unknown>) => void;
  onTapRoom?: (streamId: number) => void;
  onTokenRefresh?: (token: string) => void;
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
  // Expo token rotation: re-register the fresh token with the backend.
  try {
    subs.push(
      Notifications.addPushTokenListener(async (token: any) => {
        try { await AsyncStorage.setItem(TOKEN_KEY, String(token?.data ?? token ?? '')); } catch { /* ignore */ }
        handlers.onTokenRefresh?.(String(token?.data ?? token ?? ''));
      }),
    );
  } catch {
    // token listener unavailable in this runtime — startup sync covers it
  }
  return () => subs.forEach((s) => {
    try { s.remove(); } catch { /* ignore */ }
  });
}

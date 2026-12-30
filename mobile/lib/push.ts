import * as Device from 'expo-device';
import * as Notifications from 'expo-notifications';
import Constants from 'expo-constants';
import { Linking, Platform } from 'react-native';
import * as ExpoLinking from 'expo-linking';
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
      // Show alert content on the lockscreen (new installs; Android keeps
      // existing channel settings on upgrades).
      // eslint-disable-next-line import/namespace -- runtime export exists; SDK types don't surface it to the namespace checker
      lockscreenVisibility: Notifications.AndroidNotificationVisibility.PUBLIC,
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
const PROMPT_LAST_KEY = 'expo-push-prompt-last-at';
const SETTINGS_PENDING_KEY = 'expo-push-settings-pending';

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
      // Turning push off also cancels any "returning from Settings" intent.
      await AsyncStorage.removeItem(SETTINGS_PENDING_KEY);
    }
  } catch {
    // storage unavailable — in-memory state still applies this session
  }
}

export type PushPermissionStatus = 'granted' | 'denied' | 'undetermined' | 'unsupported';

export interface PushPermissionInfo {
  status: PushPermissionStatus;
  /**
   * True when Android will still show the in-app Allow/Don't allow popup
   * (never asked, or denied once without "don't ask again"). False only
   * when permanently denied — then requestPermissionsAsync silently
   * returns denied and the user must be deep-linked to Settings.
   */
  canAskAgain: boolean;
}

function toPermissionStatus(status: string): PushPermissionStatus {
  if (status === 'granted') return 'granted';
  if (status === 'denied') return 'denied';
  if (status === 'undetermined') return 'undetermined';
  return 'unsupported';
}

async function fetchPermissionInfo(request: boolean): Promise<PushPermissionInfo> {
  try {
    if (!Device.isDevice) return { status: 'unsupported', canAskAgain: false };
    const r = request
      ? await Notifications.requestPermissionsAsync()
      : await Notifications.getPermissionsAsync();
    return { status: toPermissionStatus(r.status), canAskAgain: !!r.canAskAgain };
  } catch {
    return { status: 'unsupported', canAskAgain: false };
  }
}

/** Current OS notification permission (+ canAskAgain) on this device. */
export async function getPushPermissionInfo(): Promise<PushPermissionInfo> {
  return fetchPermissionInfo(false);
}

/** Current OS notification permission on this device. */
export async function pushPermissionStatus(): Promise<PushPermissionStatus> {
  return (await fetchPermissionInfo(false)).status;
}

/**
 * Ask the OS for notification permission (shows the system popup when
 * Android allows it). Call ONLY from a user tap / accepted pre-prompt;
 * when permanently denied (canAskAgain=false) use
 * openAppNotificationSettings() instead — the popup will not appear.
 */
export async function requestPushPermission(): Promise<PushPermissionStatus> {
  return (await fetchPermissionInfo(true)).status;
}

// ---------------------------------------------------------------------------
// Permission prompt flow
//
// Rule: NEVER jump to Settings as the first step. Flow is:
//   1. friendly in-app pre-sheet ("Turn on notifications?" [Turn on][Not now])
//   2. system Allow/Don't allow popup (requestPermissionsAsync)
//   3. only when permanently denied (canAskAgain=false): deep-link straight
//      to ShopOn's notification settings, then auto-register on return.
// Moment-based asks (e.g. right after following a seller) are suppressed
// for 7 days after a "Not now"/deny so the user is never nagged on every
// screen; the explicit Account toggle always re-asks (force).
// ---------------------------------------------------------------------------

type PushPromptHostHandler = () => Promise<boolean>;

let pushPromptHost: PushPromptHostHandler | null = null;

/** Registered by <PushPermissionPromptHost/> in the root layout. */
export function setPushPromptHost(handler: PushPromptHostHandler | null): void {
  pushPromptHost = handler;
}

async function showPushPromptSheet(): Promise<boolean> {
  // No host mounted (web/tests): fall back to asking the system directly.
  if (!pushPromptHost) return true;
  try {
    return await pushPromptHost();
  } catch {
    return true;
  }
}

const PROMPT_SUPPRESS_MS = 7 * 24 * 60 * 60 * 1000;

async function promptRecentlyDismissedOrDenied(): Promise<boolean> {
  try {
    const v = await AsyncStorage.getItem(PROMPT_LAST_KEY).catch(() => null);
    if (!v) return false;
    const at = Number(v);
    return Number.isFinite(at) && Date.now() - at < PROMPT_SUPPRESS_MS;
  } catch {
    return false;
  }
}

async function markPromptAttempt(): Promise<void> {
  try {
    await AsyncStorage.setItem(PROMPT_LAST_KEY, String(Date.now()));
  } catch {
    // suppression is best-effort
  }
}

async function clearPromptSuppression(): Promise<void> {
  try {
    await AsyncStorage.removeItem(PROMPT_LAST_KEY);
  } catch {
    // best-effort
  }
}

export interface PushPermissionRequestResult extends PushPermissionInfo {
  /** True when the system popup was actually shown. */
  askedSystem: boolean;
  /** False when the user tapped "Not now" on the pre-sheet. */
  sheetAccepted: boolean;
}

/**
 * Show the friendly pre-sheet, then (only if accepted) the system popup.
 * Pass { force: true } from the explicit Account toggle to bypass the
 * 7-day moment-prompt suppression. When permanently denied the popup
 * cannot appear, so this returns canAskAgain=false without asking —
 * the caller should offer Settings (openAppNotificationSettings).
 */
export async function requestPushPermissionWithPrompt(
  opts?: { force?: boolean },
): Promise<PushPermissionRequestResult> {
  const info = await getPushPermissionInfo();
  if (info.status === 'granted' || info.status === 'unsupported') {
    return { ...info, askedSystem: false, sheetAccepted: true };
  }
  if (info.status === 'denied' && !info.canAskAgain) {
    return { ...info, askedSystem: false, sheetAccepted: false };
  }
  if (!opts?.force && (await promptRecentlyDismissedOrDenied())) {
    return { ...info, askedSystem: false, sheetAccepted: false };
  }
  const accepted = await showPushPromptSheet();
  await markPromptAttempt();
  if (!accepted) {
    return { ...info, askedSystem: false, sheetAccepted: false };
  }
  const after = await fetchPermissionInfo(true);
  if (after.status === 'granted') await clearPromptSuppression();
  return { ...after, askedSystem: true, sheetAccepted: true };
}

/**
 * Ask at a good moment only (called after following a seller — never on
 * cold first open, never repeatedly). Respects an explicit app-level
 * opt-out and the 7-day suppression. On grant, marks push wanted and
 * registers this device for the signed-in account.
 */
export async function promptPushPermissionAtGoodMoment(apiToken: string | null): Promise<void> {
  if (!apiToken || !Device.isDevice) return;
  try {
    if ((await AsyncStorage.getItem(OPT_OUT_KEY).catch(() => null)) === '1') return;
    const info = await getPushPermissionInfo();
    if (info.status === 'granted') {
      await writePushWanted(true);
      await syncExpoPushToken(apiToken);
      return;
    }
    if (info.status === 'unsupported') return;
    if (info.status === 'denied' && !info.canAskAgain) return;
    const res = await requestPushPermissionWithPrompt();
    if (res.status === 'granted') {
      await writePushWanted(true);
      await syncExpoPushToken(apiToken);
    }
  } catch {
    // prompt failures are non-fatal; Account toggle remains available
  }
}

/** Remember the user chose "Open settings" so returning can auto-enable. */
export async function markPushSettingsPending(): Promise<void> {
  try {
    await AsyncStorage.setItem(SETTINGS_PENDING_KEY, '1');
  } catch {
    // best-effort
  }
}

/**
 * On returning to the app: if the user went to Settings to enable
 * notifications and permission is now granted, mark push wanted and
 * register this device immediately (no logout/login, no restart).
 * Returns true when that happened.
 */
export async function consumePushSettingsPending(apiToken: string | null): Promise<boolean> {
  try {
    if ((await AsyncStorage.getItem(SETTINGS_PENDING_KEY).catch(() => null)) !== '1') return false;
    const info = await getPushPermissionInfo();
    if (info.status !== 'granted') return false;
    await AsyncStorage.removeItem(SETTINGS_PENDING_KEY).catch(() => {});
    await writePushWanted(true);
    if (apiToken) await syncExpoPushToken(apiToken);
    return true;
  } catch {
    return false;
  }
}

/**
 * Deep-link straight to ShopOn's own notification settings page
 * (Android APP_NOTIFICATION_SETTINGS for com.shoponliv) — never the
 * generic Settings > Apps > Permissions hunt. Falls back to the app-info
 * page via Linking.openSettings() where the intent is unavailable.
 */
export async function openAppNotificationSettings(): Promise<boolean> {
  try {
    if (Platform.OS === 'android') {
      try {
        // Keep the package in sync with app.json android.package.
        await ExpoLinking.sendIntent('android.settings.APP_NOTIFICATION_SETTINGS', [
          { key: 'android.provider.extra.APP_PACKAGE', value: 'com.shoponliv' },
        ]);
        return true;
      } catch {
        // fall through to openSettings()
      }
    }
    await Linking.openSettings();
    return true;
  } catch {
    return false;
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
  ticket_id?: string | null;
  ticket_status?: string | null;
  ticket_error?: string | null;
  receipt_status?: string | null;
  receipt_error?: string | null;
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

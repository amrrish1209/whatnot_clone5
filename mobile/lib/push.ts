import * as Device from 'expo-device';
import * as Notifications from 'expo-notifications';
import Constants from 'expo-constants';
import { Platform } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';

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

// High-importance channel matching the backend FCM payload's channel_id,
// so go-live alerts appear (heads-up) even when the app is closed.
if (Platform.OS === 'android') {
  try {
    Notifications.setNotificationChannelAsync('default', {
      name: 'Live alerts',
      description: 'Seller-you-follow-is-live alerts',
      importance: Notifications.AndroidImportance.HIGH,
      sound: 'default',
    }).catch(() => {});
  } catch {
    // channel API unavailable in this runtime — non-fatal
  }
}

const OPT_OUT_KEY = 'expo-push-optout';
const INTENT_KEY = 'expo-push-enabled';
const TOKEN_KEY = 'expo-push-token';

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
 * Ask for notification permission (call from a user tap) and return this
 * device's Expo push token, or null when unavailable/denied. Works in
 * development builds; in Expo Go, push tokens are unavailable on
 * SDK 53+ — the same code path runs unchanged in EAS builds.
 */
async function registerExpoTokenInternal(): Promise<string | null> {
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

/* eslint-disable @typescript-eslint/no-explicit-any */
// @react-native-firebase/messaging v27 uses the modular API
// (getMessaging()/getToken(messaging)/...); older versions used a legacy
// default-function API (messaging().getToken()). Support both shapes.
function loadMessagingModule(): any | null {
  if (Platform.OS === 'web') return null;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require('@react-native-firebase/messaging');
  } catch {
    return null;
  }
}

function messagingInstance(mod: any): any | null {
  try {
    if (mod && typeof mod.getMessaging === 'function') return mod.getMessaging();
    const fn = mod?.default || mod;
    return typeof fn === 'function' ? fn() : null;
  } catch {
    return null;
  }
}

function isModularMessaging(mod: any): boolean {
  return !!(mod && typeof mod.getMessaging === 'function');
}

/**
 * Direct Firebase (FCM) token via @react-native-firebase/messaging.
 * This is the Studio/Android path: no Expo Push service or EAS
 * credentials involved — the backend sends via FCM HTTP v1.
 */
async function registerFcmToken(): Promise<string | null> {
  const mod = loadMessagingModule();
  const inst = mod ? messagingInstance(mod) : null;
  if (!mod || !inst || !Device.isDevice) {
    try { await AsyncStorage.setItem('expo-fcm-error', 'messaging module unavailable'); } catch { /* ignore */ }
    return null;
  }
  const modular = isModularMessaging(mod);
  try {
    const status = modular ? await mod.requestPermission(inst) : await inst.requestPermission();
    // AuthorizationStatus: DENIED=0, AUTHORIZED=1, PROVISIONAL=2, EPHEMERAL=3
    if (status !== 1 && status !== 2 && status !== 3) {
      try { await AsyncStorage.setItem('expo-fcm-error', `permission status=${status}`); } catch { /* ignore */ }
      return null;
    }
    const token = modular ? await mod.getToken(inst) : await inst.getToken();
    try { await AsyncStorage.removeItem('expo-fcm-error'); } catch { /* ignore */ }
    return token;
  } catch (e) {
    try {
      await AsyncStorage.setItem('expo-fcm-error', e instanceof Error ? e.message : String(e));
    } catch { /* ignore */ }
    return null;
  }
}

/** Preferred registration: FCM token first, Expo token as fallback. */
export async function registerPushToken(): Promise<{ token: string; platform: 'fcm' | 'expo' } | null> {
  const fcm = await registerFcmToken().catch(() => null);
  if (fcm) return { token: fcm, platform: 'fcm' };
  const expo = await registerExpoTokenInternal().catch(() => null);
  return expo ? { token: expo, platform: 'expo' } : null;
}

export async function registerExpoPushToken(): Promise<string | null> {
  const r = await registerPushToken();
  return r?.token ?? null;
}

/** Register (or re-register) this device's push token with the backend. */
export async function syncExpoPushToken(apiToken: string | null): Promise<boolean> {
  if (!apiToken || !Device.isDevice) return false;
  try {
    // Only (re-)register when the user has turned push ON on this device
    // (persisted intent — see readPushWanted). Never register silently for
    // users who turned it off or never turned it on.
    if (!(await readPushWanted())) return false;
    const perm = await Notifications.getPermissionsAsync();
    if (perm.status !== 'granted') return false;
    const r = await registerPushToken();
    if (!r) return false;
    await apiJson('/push/tokens', { method: 'POST', body: { token: r.token, platform: r.platform }, token: apiToken });
    try { await AsyncStorage.setItem(TOKEN_KEY, r.token); } catch { /* ignore */ }
    return true;
  } catch {
    return false;
  }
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
    // Direct-FCM listeners (native builds using @react-native-firebase,
    // modular v27 API with legacy fallback).
    try {
      const mod = loadMessagingModule();
      const inst = mod ? messagingInstance(mod) : null;
      if (mod && inst) {
        const modular = isModularMessaging(mod);
        const onMsg = async (remoteMessage: any) => {
          handlers.onForeground?.(
            remoteMessage?.notification?.title || 'Seller is LIVE',
            remoteMessage?.notification?.body || '',
            (remoteMessage?.data || {}) as Record<string, unknown>,
          );
        };
        const onOpen = (remoteMessage: any) => {
          const streamId = Number(remoteMessage?.data?.stream_id);
          if (streamId) handlers.onTapRoom?.(streamId);
        };
        const unsubMsg = modular ? mod.onMessage(inst, onMsg) : inst.onMessage(onMsg);
        subs.push({ remove: () => unsubMsg() } as never);
        const unsubOpen = modular
          ? mod.onNotificationOpenedApp(inst, onOpen)
          : inst.onNotificationOpenedApp(onOpen);
        subs.push({ remove: () => unsubOpen() } as never);
        // FCM token rotation: re-register the fresh token with the backend.
        const onRefresh = (newToken: string) => handlers.onTokenRefresh?.(newToken);
        const unsubRefresh = modular
          ? mod.onTokenRefresh(inst, onRefresh)
          : (typeof inst.onTokenRefresh === 'function' ? inst.onTokenRefresh(onRefresh) : null);
        if (unsubRefresh) subs.push({ remove: () => unsubRefresh() } as never);
        const initialP = modular ? mod.getInitialNotification(inst) : inst.getInitialNotification();
        Promise.resolve(initialP)
          .then((remoteMessage: any) => {
            const streamId = Number(remoteMessage?.data?.stream_id);
            if (streamId) handlers.onTapRoom?.(streamId);
          })
          .catch(() => {});
      }
    } catch {
      // messaging unavailable — Expo listeners above still cover Expo tokens
    }
  } catch {
    // Notifications unavailable in this runtime.
  }
  return () => subs.forEach((s) => {
    try { s.remove(); } catch { /* ignore */ }
  });
}

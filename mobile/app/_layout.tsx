import { useEffect, useState } from 'react';
import { AppState, StyleSheet, Text, View } from 'react-native';
import { Stack, useRouter } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import * as Notifications from 'expo-notifications';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { C, loadSession, warmUpFeed } from '../lib/api';
import { addPushListeners, consumePushSettingsPending, syncExpoPushToken } from '../lib/push';
import { PushPermissionPromptHost } from '../lib/PushPermissionPrompt';

// Scattered "products" + doodles for the launch screen (our own emoji set).
const LAUNCH_EMOJI: { e: string; top: string; left?: string; right?: string; size: number; rot: string }[] = [
  { e: '🎧', top: '6%', left: '16%', size: 64, rot: '-12deg' },
  { e: '🧥', top: '5%', right: '2%', size: 72, rot: '10deg' },
  { e: '👜', top: '20%', left: '-4%', size: 66, rot: '8deg' },
  { e: '📷', top: '23%', left: '42%', size: 44, rot: '-6deg' },
  { e: '💍', top: '31%', left: '20%', size: 30, rot: '0deg' },
  { e: '🧢', top: '40%', left: '-6%', size: 56, rot: '-14deg' },
  { e: '🃏', top: '38%', right: '4%', size: 44, rot: '10deg' },
  { e: '💄', top: '48%', right: '16%', size: 44, rot: '-8deg' },
  { e: '🎮', top: '56%', left: '8%', size: 60, rot: '12deg' },
  { e: '👟', top: '64%', right: '0%', size: 76, rot: '-10deg' },
  { e: '🌱', top: '72%', right: '-4%', size: 58, rot: '6deg' },
  { e: '📚', top: '76%', left: '6%', size: 44, rot: '-8deg' },
];
const LAUNCH_DOODLES: { g: string; top: string; left?: string; right?: string; size: number; rot: string }[] = [
  { g: '♡', top: '26%', left: '8%', size: 26, rot: '-10deg' },
  { g: '✧', top: '34%', right: '26%', size: 24, rot: '0deg' },
  { g: '⌂', top: '14%', right: '22%', size: 24, rot: '8deg' },
  { g: '◎', top: '78%', left: '40%', size: 24, rot: '0deg' },
  { g: '⚡', top: '48%', left: '18%', size: 26, rot: '6deg' },
];

/** Branded launch screen shown briefly on cold start: yellow canvas, scattered
 *  products/doodles, our ShopOn S mark and a "Bid Now!" pill (own assets, no copies). */
function LaunchSplash() {
  return (
    <View style={styles.launch}>
      {LAUNCH_EMOJI.map((it, i) => (
        <Text
          key={`e${i}`}
          style={[
            styles.launchEmoji,
            { top: it.top, left: it.left, right: it.right, fontSize: it.size, transform: [{ rotate: it.rot }] },
          ]}
        >
          {it.e}
        </Text>
      ))}
      {LAUNCH_DOODLES.map((it, i) => (
        <Text
          key={`d${i}`}
          style={[
            styles.launchDoodle,
            { top: it.top, left: it.left, right: it.right, fontSize: it.size, transform: [{ rotate: it.rot }] },
          ]}
        >
          {it.g}
        </Text>
      ))}
      <View style={styles.launchCenter}>
        <View style={styles.launchLogo}>
          <Text style={styles.launchLogoText}>S</Text>
        </View>
        <View style={styles.launchPill}>
          <Text style={styles.launchPillText}>Bid Now!</Text>
          <Text style={styles.launchPillArrow}>››</Text>
        </View>
      </View>
    </View>
  );
}

export default function RootLayout() {
  const router = useRouter();
  // Brief branded launch screen on cold start (native splash hands over here).
  const [booting, setBooting] = useState(true);
  useEffect(() => {
    const t = setTimeout(() => setBooting(false), 1500);
    return () => clearTimeout(t);
  }, []);

  // Wake the backend + prime the shared feed cache immediately on launch
  // (Render free tier cold-starts ~24s; fetching during the splash means
  // Home/Categories often render from cache instead of waiting).
  useEffect(() => {
    warmUpFeed();
  }, []);

  // Keep this device's push token registered for the CURRENTLY logged-in
  // account on every app launch and foreground (syncExpoPushToken checks
  // persisted intent + OS permission itself), so turning permission ON in
  // system settings takes effect on next open — no logout/login needed.
  // Token is reassigned to the current account on switch (backend upsert).
  useEffect(() => {
    const autoSync = () => {
      loadSession()
        .then(async ({ token }) => {
          if (!token) return;
          // Returning from Settings with permission now granted: consume
          // the pending intent (marks wanted + registers) instead of the
          // plain sync, so no logout/login or restart is needed.
          const consumed = await consumePushSettingsPending(token).catch(() => false);
          if (!consumed) void syncExpoPushToken(token);
        })
        .catch(() => {});
    };
    autoSync();
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') autoSync();
    });

    // Push taps (foreground response + cold start from killed app) open the
    // live room directly. Navigation may not be ready on cold start, so
    // retry briefly; the room shows a friendly ended state if needed.
    let navTimer: ReturnType<typeof setTimeout> | null = null;
    const openRoom = (streamId: number) => {
      try {
        router.push(`/room/${streamId}` as never);
      } catch {
        if (navTimer) clearTimeout(navTimer);
        navTimer = setTimeout(() => {
          try {
            router.push(`/room/${streamId}` as never);
          } catch {
            // navigation still not ready — ignore
          }
        }, 1200);
      }
    };
    const unsub = addPushListeners({
      onTapRoom: openRoom,
      onTokenRefresh: () => autoSync(),
    });
    // Cold start: user tapped a push while the app was killed.
    let lastRespHandled = false;
    try {
      const last = Notifications.getLastNotificationResponse();
      if (last) {
        lastRespHandled = true;
        const data = (last.notification.request.content.data || {}) as Record<string, unknown>;
        const streamId = Number(data.stream_id);
        if (streamId) {
          navTimer = setTimeout(() => openRoom(streamId), 1600);
        }
      }
    } catch {
      // last-response API unavailable in this runtime
    }
    void lastRespHandled;
    return () => {
      sub.remove();
      unsub();
      if (navTimer) clearTimeout(navTimer);
    };
  }, [router]);

  if (booting) {
    return (
      <SafeAreaProvider>
        <LaunchSplash />
      </SafeAreaProvider>
    );
  }

  return (
    <SafeAreaProvider>
      <StatusBar style="dark" />
      <PushPermissionPromptHost />
      <Stack
        screenOptions={{
          headerStyle: { backgroundColor: C.card },
          headerTintColor: C.text,
          headerTitleStyle: { fontWeight: '700' },
          contentStyle: { backgroundColor: C.card },
        }}
      >
        <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
        <Stack.Screen name="room/[id]" options={{ title: 'Live room', headerShown: false }} />
        <Stack.Screen name="inbox" options={{ title: 'Inbox' }} />
        <Stack.Screen name="chat/[userId]" options={{ title: 'Messages' }} />
        <Stack.Screen name="seller/create" options={{ title: 'Create listing' }} />
        <Stack.Screen name="seller/schedule" options={{ title: 'Schedule a show' }} />
        <Stack.Screen name="seller/prelive" options={{ title: 'Pre-live check' }} />
        <Stack.Screen name="seller/shipping" options={{ title: 'Shipping profiles' }} />
        <Stack.Screen name="seller/rehearsal" options={{ title: 'Rehearsal' }} />
        <Stack.Screen name="seller/listing-success" options={{ title: 'Listing created' }} />
        <Stack.Screen name="seller/show-success" options={{ title: 'Show scheduled' }} />
        <Stack.Screen name="product/[id]" options={{ headerShown: false }} />
        <Stack.Screen name="shop/[sellerId]" options={{ title: 'Seller shop' }} />
        <Stack.Screen name="show/[id]" options={{ title: 'Show preview' }} />
        <Stack.Screen name="admin" options={{ title: 'Admin Console' }} />
        <Stack.Screen name="notifications" options={{ title: 'Notifications' }} />
        <Stack.Screen name="referrals" options={{ title: 'Referrals & Rewards' }} />
        <Stack.Screen name="addresses/index" options={{ headerShown: false }} />
        <Stack.Screen name="addresses/edit" options={{ headerShown: false }} />
        <Stack.Screen name="sell-menu" options={{ presentation: 'modal', headerShown: false, animation: 'slide_from_bottom' }} />
      </Stack>
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  launch: { flex: 1, backgroundColor: C.yellow, overflow: 'hidden' },
  launchEmoji: { position: 'absolute' },
  launchDoodle: { position: 'absolute', color: C.text, fontWeight: '900' },
  launchCenter: { position: 'absolute', top: '38%', left: 0, right: 0, alignItems: 'center', gap: 22 },
  launchLogo: {
    width: 86,
    height: 86,
    borderRadius: 22,
    backgroundColor: C.text,
    alignItems: 'center',
    justifyContent: 'center',
  },
  launchLogoText: { color: C.yellow, fontSize: 54, fontWeight: '900', marginTop: -6 },
  launchPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: 'rgba(255,255,255,0.88)',
    borderWidth: 2,
    borderColor: 'rgba(40,37,39,0.25)',
    borderRadius: 999,
    paddingHorizontal: 18,
    paddingVertical: 10,
    transform: [{ rotate: '-6deg' }],
  },
  launchPillText: { color: C.text, fontWeight: '900', fontStyle: 'italic', fontSize: 15 },
  launchPillArrow: { color: C.text, fontWeight: '900', fontSize: 15 },
});

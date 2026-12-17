import { useEffect } from 'react';
import { Stack, useRouter } from 'expo-router';
import { StatusBar } from 'expo-status-bar';

import { addPushListeners } from '../lib/push';

export default function RootLayout() {
  const router = useRouter();

  // Live-push taps deep-link straight into the seller's live room.
  useEffect(() => {
    const unsub = addPushListeners({
      onTapRoom: (streamId) => {
        try {
          router.push(`/room/${streamId}` as never);
        } catch {
          // navigation not ready yet — ignore
        }
      },
    });
    return unsub;
  }, [router]);

  return (
    <>
      <StatusBar style="dark" />
      <Stack
        screenOptions={{
          headerStyle: { backgroundColor: '#ffffff' },
          headerTintColor: '#111111',
          headerTitleStyle: { fontWeight: '700' },
          contentStyle: { backgroundColor: '#ffffff' },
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
        <Stack.Screen name="shop/[sellerId]" options={{ title: 'Seller shop' }} />
        <Stack.Screen name="admin" options={{ title: 'Admin Console' }} />
        <Stack.Screen name="notifications" options={{ title: 'Notifications' }} />
        <Stack.Screen name="referrals" options={{ title: 'Referrals & Rewards' }} />
        <Stack.Screen name="sell-menu" options={{ presentation: 'modal', headerShown: false, animation: 'slide_from_bottom' }} />
      </Stack>
    </>
  );
}

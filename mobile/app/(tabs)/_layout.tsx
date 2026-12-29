import { Tabs, useRouter } from 'expo-router';
import { Alert, Text, View } from 'react-native';
import { Bell, House, LayoutGrid, Plus, User } from 'lucide-react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { C, loadSession } from '../../lib/api';

/** Base tab-bar content height (icons + labels); bottom inset is added on top. */
export const TAB_BAR_BASE_HEIGHT = 58;

function icon(Icon: typeof House) {
  return function TabIcon({ color, size, focused }: any) {
    // The active tab stays charcoal (never yellow); a small yellow dot
    // marks it (active tab indicator).
    return (
      <View style={{ alignItems: 'center' }}>
        <Icon color={color} size={size} strokeWidth={2.2} />
        {focused ? (
          <View style={{ width: 5, height: 5, borderRadius: 3, backgroundColor: C.yellow, marginTop: 2 }} />
        ) : null}
      </View>
    );
  };
}

// Sell = yellow circle with a charcoal +, the create button.
function sellIcon({ size }: any) {
  return (
    <View
      style={{
        width: size + 6,
        height: size + 6,
        borderRadius: (size + 6) / 2,
        backgroundColor: C.yellow,
        alignItems: 'center',
        justifyContent: 'center',
      }}
    >
      <Plus color={C.onYellow} size={size} strokeWidth={3} />
    </View>
  );
}

export default function TabsLayout() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  return (
    <Tabs
      screenOptions={{
        tabBarStyle: {
          backgroundColor: C.card,
          borderTopColor: C.border,
          // Edge-to-edge: sit fully above the phone button bar in 3-button
          // mode, with no fixed guess. Height grows by the real inset.
          height: TAB_BAR_BASE_HEIGHT + insets.bottom,
          paddingBottom: insets.bottom,
        },
        tabBarActiveTintColor: C.text,
        tabBarInactiveTintColor: C.muted,
        headerStyle: { backgroundColor: C.card },
        headerTintColor: C.text,
        headerTitleStyle: { fontWeight: '800' },
      }}
    >
      {/* No wordmark/title header on Home/Categories — those pages start
          directly with their search + chat row, like the real app. */}
      <Tabs.Screen name="index" options={{ title: 'Home', headerShown: false, tabBarIcon: icon(House) }} />
      <Tabs.Screen name="categories" options={{ title: 'Categories', headerShown: false, tabBarIcon: icon(LayoutGrid) }} />
      <Tabs.Screen
        name="sell"
        options={{ title: 'Sell', tabBarIcon: sellIcon }}
        listeners={{
          // Like the PWA: tapping Sell opens the sell sheet for sellers,
          // sends buyers to sign up as a seller, and logged-out users to
          // the Account/auth screen — it never just switches tabs.
          tabPress: (e) => {
            e.preventDefault();
            void (async () => {
              const { user } = await loadSession();
              if (!user) {
                router.push('/(tabs)/account' as never);
                return;
              }
              if (user.role !== 'seller') {
                Alert.alert('Seller accounts only', 'Only seller accounts can create listings — log out and sign up as a seller to sell.');
                return;
              }
              router.push('/sell-menu' as never);
            })();
          },
        }}
      />
      <Tabs.Screen name="orders" options={{ title: 'Activity', headerTitle: 'Activity', tabBarIcon: icon(Bell) }} />
      <Tabs.Screen name="account" options={{ title: 'Account', tabBarIcon: icon(User) }} />
    </Tabs>
  );
}

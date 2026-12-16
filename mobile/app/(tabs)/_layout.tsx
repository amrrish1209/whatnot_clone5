import { Tabs, useRouter } from 'expo-router';
import { Alert, Text, View } from 'react-native';

import { loadSession } from '../../lib/api';

function icon(emoji: string) {
  return function TabIcon({ color, size }: any) {
    // No yellow highlight on the active tab — tapping a tab just opens
    // its page (active state is shown by the normal tint colour only).
    return <Text style={{ fontSize: size, color }}>{emoji}</Text>;
  };
}

// Sell = yellow circle with a black +, like the Whatnot app's create button.
function sellIcon({ size }: any) {
  return (
    <View
      style={{
        width: size + 6,
        height: size + 6,
        borderRadius: (size + 6) / 2,
        backgroundColor: '#ffe414',
        borderWidth: 1.5,
        borderColor: '#111111',
        alignItems: 'center',
        justifyContent: 'center',
      }}
    >
      <Text style={{ fontSize: size, fontWeight: '900', color: '#111111', lineHeight: size + 2 }}>+</Text>
    </View>
  );
}

export default function TabsLayout() {
  const router = useRouter();
  return (
    <Tabs
      screenOptions={{
        tabBarStyle: { backgroundColor: '#ffffff', borderTopColor: '#e8e8e8' },
        tabBarActiveTintColor: '#111111',
        tabBarInactiveTintColor: '#757575',
        headerStyle: { backgroundColor: '#ffffff' },
        headerTintColor: '#111111',
        headerTitleStyle: { fontWeight: '800' },
      }}
    >
      {/* No wordmark/title header on Home/Categories — those pages start
          directly with their search + chat row, like the real app. */}
      <Tabs.Screen name="index" options={{ title: 'Home', headerShown: false, tabBarIcon: icon('🏠') }} />
      <Tabs.Screen name="categories" options={{ title: 'Categories', headerShown: false, tabBarIcon: icon('🔍') }} />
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
      <Tabs.Screen name="orders" options={{ title: 'Activity', headerTitle: 'Activity', tabBarIcon: icon('♥') }} />
      <Tabs.Screen name="account" options={{ title: 'Account', tabBarIcon: icon('👤') }} />
    </Tabs>
  );
}

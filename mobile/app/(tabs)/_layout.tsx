import { Tabs } from 'expo-router';
import { Text } from 'react-native';

function icon(emoji: string) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return ({ color, size }: any) => <Text style={{ fontSize: size, color }}>{emoji}</Text>;
}

export default function TabsLayout() {
  return (
    <Tabs
      screenOptions={{
        tabBarStyle: { backgroundColor: '#0b0b0f', borderTopColor: '#26262e' },
        tabBarActiveTintColor: '#ffe414',
        tabBarInactiveTintColor: '#9aa0aa',
        headerStyle: { backgroundColor: '#0b0b0f' },
        headerTintColor: '#fff',
        headerTitleStyle: { fontWeight: '800' },
      }}
    >
      <Tabs.Screen name="index" options={{ title: 'Home', headerTitle: 'whatnot', tabBarIcon: icon('🏠') }} />
      <Tabs.Screen name="sell" options={{ title: 'Sell', tabBarIcon: icon('▶') }} />
      <Tabs.Screen name="orders" options={{ title: 'Orders', tabBarIcon: icon('🧾') }} />
      <Tabs.Screen name="account" options={{ title: 'Account', tabBarIcon: icon('👤') }} />
    </Tabs>
  );
}

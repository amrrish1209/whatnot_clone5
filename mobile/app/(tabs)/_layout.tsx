import { Tabs } from 'expo-router';
import { Text, View } from 'react-native';

function icon(emoji: string) {
  return function TabIcon({ color, size, focused }: any) {
    // Active tab turns yellow (yellow circle behind the icon), like the
    // selected state in the real app.
    return (
      <View
        style={{
          backgroundColor: focused ? '#ffe414' : 'transparent',
          borderRadius: (size + 10) / 2,
          paddingHorizontal: focused ? 10 : 2,
          paddingVertical: focused ? 3 : 1,
        }}
      >
        <Text style={{ fontSize: size, color }}>{emoji}</Text>
      </View>
    );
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
      <Tabs.Screen name="index" options={{ title: 'Home', headerTitle: 'whatnot', tabBarIcon: icon('🏠') }} />
      <Tabs.Screen name="categories" options={{ title: 'Categories', headerTitle: 'Categories', tabBarIcon: icon('🔍') }} />
      <Tabs.Screen name="sell" options={{ title: 'Sell', tabBarIcon: sellIcon }} />
      <Tabs.Screen name="orders" options={{ title: 'Activity', headerTitle: 'Activity', tabBarIcon: icon('♥') }} />
      <Tabs.Screen name="account" options={{ title: 'Account', tabBarIcon: icon('👤') }} />
    </Tabs>
  );
}

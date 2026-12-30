import { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useRouter, type Href } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { C, Conversation, apiJson, loadSession } from '../lib/api';

function fmtWhen(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  if (d.toDateString() === now.toDateString()) {
    return d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  }
  const y = new Date(now);
  y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return 'Yesterday';
  return d.toLocaleDateString('en-US', { month: 'numeric', day: 'numeric' });
}

export default function InboxScreen() {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const [convos, setConvos] = useState<Conversation[]>([]);
  const [loading, setLoading] = useState(true);
  const [loggedIn, setLoggedIn] = useState(false);

  const load = useCallback(async () => {
    const { token } = await loadSession();
    setLoggedIn(!!token);
    if (!token) {
      setLoading(false);
      return;
    }
    try {
      const list = await apiJson<Conversation[]>('/messages/conversations', { token });
      setConvos(Array.isArray(list) ? list : []);
    } catch {
      // keep last list; next poll retries
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
    const iv = setInterval(load, 5000);
    return () => clearInterval(iv);
  }, [load]);

  if (loading) {
    return (
      <View style={styles.center}>
        <ActivityIndicator color={C.pink} size="large" />
      </View>
    );
  }

  if (!loggedIn) {
    return (
      <View style={styles.center}>
        <Text style={styles.h}>Inbox</Text>
        <Text style={styles.muted}>Log in to see your messages.</Text>
        <Pressable style={styles.btn} onPress={() => router.push('/account' as Href)}>
          <Text style={styles.btnText}>Log in / Sign up</Text>
        </Pressable>
      </View>
    );
  }

  return (
    <ScrollView contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + 40 }]}>
      <Text style={styles.banner}>Messages from us, employees, or outside partners like postal carriers will never be sent here.</Text>
      {convos.length === 0 ? (
        <View style={styles.empty}>
          <View style={styles.emptyLogo}>
            <Text style={styles.emptyLogoText}>W</Text>
          </View>
          <Text style={styles.emptyTitle}>No messages</Text>
          <Text style={styles.muted}>When you have messages, they’ll appear here.</Text>
          <Text style={styles.muted}>Message a seller from their live room to start one.</Text>
        </View>
      ) : (
        convos.map((c) => (
          <Pressable
            key={c.user_id}
            style={styles.row}
            onPress={() =>
              router.push({
                pathname: '/chat/[userId]',
                params: {
                  userId: String(c.user_id),
                  username: c.username,
                  name: c.full_name || c.username,
                },
              } as Href)
            }
          >
            <View style={styles.avatar}>
              <Text style={styles.avatarText}>{(c.full_name || c.username || '?').slice(0, 1)}</Text>
            </View>
            <View style={styles.meta}>
              <View style={styles.rowTop}>
                <Text style={styles.name} numberOfLines={1}>{c.username}</Text>
                <Text style={styles.when}>{fmtWhen(c.last_at)}</Text>
              </View>
              <Text
                style={[styles.preview, (c.unread_count || 0) > 0 && styles.previewUnread]}
                numberOfLines={1}
              >
                {c.last_body.startsWith('/media/') ? '📷 Photo' : c.last_body}
              </Text>
            </View>
            {(c.unread_count || 0) > 0 ? (
              <View style={styles.badge}>
                <Text style={styles.badgeText}>{c.unread_count}</Text>
              </View>
            ) : null}
          </Pressable>
        ))
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  center: { flex: 1, backgroundColor: C.bg, alignItems: 'center', justifyContent: 'center', padding: 20, gap: 10 },
  content: { padding: 16, backgroundColor: C.bg, flexGrow: 1 },
  banner: { backgroundColor: C.input, color: '#555555', borderRadius: 12, padding: 12, fontSize: 13, lineHeight: 18, marginBottom: 12 },
  h: { color: C.text, fontSize: 22, fontWeight: '800' },
  muted: { color: C.muted, lineHeight: 20, textAlign: 'center' },
  btn: { backgroundColor: C.yellow, borderRadius: 999, paddingHorizontal: 20, paddingVertical: 12 },
  btnText: { color: C.onYellow, fontWeight: '800' },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 12, borderBottomWidth: 1, borderBottomColor: C.border },
  avatar: { width: 46, height: 46, borderRadius: 23, backgroundColor: C.text, alignItems: 'center', justifyContent: 'center' },
  avatarText: { color: C.yellow, fontWeight: '800', fontSize: 17 },
  meta: { flex: 1, minWidth: 0 },
  rowTop: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'baseline', gap: 10 },
  name: { color: C.text, fontWeight: '800', fontSize: 15, flexShrink: 1 },
  when: { color: C.muted, fontSize: 12 },
  preview: { color: C.muted, fontSize: 13, marginTop: 2 },
  previewUnread: { color: C.text, fontWeight: '700' },
  badge: { minWidth: 24, height: 24, borderRadius: 12, backgroundColor: C.yellow, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 7 },
  badgeText: { color: C.text, fontWeight: '800', fontSize: 12 },
  empty: { alignItems: 'center', paddingTop: 56, gap: 8 },
  emptyLogo: { width: 96, height: 96, borderRadius: 26, backgroundColor: C.border, alignItems: 'center', justifyContent: 'center', marginBottom: 10 },
  emptyLogoText: { color: C.text, fontSize: 44, fontWeight: '900', fontStyle: 'italic' },
  emptyTitle: { color: C.text, fontSize: 19, fontWeight: '800' },
});

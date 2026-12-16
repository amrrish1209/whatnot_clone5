import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Image,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useLocalSearchParams, useNavigation } from 'expo-router';
import * as ImagePicker from 'expo-image-picker';

import { C, DmMsg, apiBase, apiJson, loadSession, mediaSrc } from '../../lib/api';

export default function ChatScreen() {
  const params = useLocalSearchParams<{ userId: string; username?: string; name?: string }>();
  const otherId = Number(params.userId);
  const otherName = (params.name || params.username || 'Messages') as string;
  const navigation = useNavigation();

  const [messages, setMessages] = useState<DmMsg[]>([]);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [meId, setMeId] = useState<number | undefined>(undefined);
  const tokenRef = useRef<string | null>(null);
  const scrollRef = useRef<any>(null);

  useEffect(() => {
    navigation.setOptions({ title: otherName });
  }, [navigation, otherName]);

  const load = useCallback(async () => {
    const { user: me, token } = await loadSession();
    tokenRef.current = token;
    setMeId(me?.id);
    if (!token) return;
    try {
      const rows = await apiJson<DmMsg[]>(`/messages/thread/${otherId}`, { token });
      if (Array.isArray(rows)) {
        setMessages(rows);
        // Viewing the thread marks incoming messages read (Inbox badges).
        if (me && rows.some((m) => m.sender_id !== me.id && !m.read_at)) {
          apiJson(`/messages/read/${otherId}`, { method: 'POST', token }).catch(() => {});
        }
      }
    } catch {
      // next poll retries
    }
  }, [otherId]);

  useEffect(() => {
    load();
    const iv = setInterval(load, 3000);
    return () => clearInterval(iv);
  }, [load]);

  const sendBody = async (body: string) => {
    const token = tokenRef.current;
    if (!token || busy) return;
    setBusy(true);
    setErr('');
    try {
      const msg = await apiJson<DmMsg>('/messages', {
        method: 'POST',
        body: { recipient_id: otherId, body },
        token,
      });
      setMessages((prev) => [...prev, msg]);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not send — try again.');
    } finally {
      setBusy(false);
    }
  };

  const send = async () => {
    const body = text.trim();
    if (!body) return;
    setText('');
    await sendBody(body);
  };

  const sendPhoto = async () => {
    const token = tokenRef.current;
    if (!token || busy) return;
    setErr('');
    try {
      // Don't hard-block on the pre-request (see listing photo flow):
      // launch the system picker directly and let it prompt.
      try {
        await ImagePicker.requestMediaLibraryPermissionsAsync();
      } catch {
        // fall through to the picker
      }
      const picked = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        allowsEditing: true,
        quality: 0.8,
      });
      if (picked.canceled || !picked.assets?.length) return;
      const asset = picked.assets[0];
      setBusy(true);
      const form = new FormData();
      form.append(
        'file',
        { uri: asset.uri, name: asset.fileName || 'photo.jpg', type: asset.mimeType || 'image/jpeg' } as never,
      );
      const res = await fetch(`${apiBase()}/media/image`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: form,
      });
      const data = (await res.json().catch(() => null)) as { url?: string; detail?: string } | null;
      if (!res.ok || !data?.url) {
        throw new Error(typeof data?.detail === 'string' ? data.detail : `Photo upload failed (${res.status})`);
      }
      setBusy(false);
      await sendBody(data.url);
    } catch (e) {
      setBusy(false);
      setErr(e instanceof Error ? e.message : 'Could not send photo');
    }
  };

  return (
    <KeyboardAvoidingView style={styles.flex} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <ScrollView
        ref={scrollRef}
        contentContainerStyle={styles.list}
        onContentSizeChange={() => scrollRef.current?.scrollToEnd({ animated: true })}
      >
        <View style={styles.head}>
          <View style={styles.avatar}>
            <Text style={styles.avatarText}>{otherName.slice(0, 1)}</Text>
          </View>
          <Text style={styles.headName}>{params.username || otherName}</Text>
          <Text style={styles.headSub}>{otherName}</Text>
        </View>
        {messages.length === 0 ? (
          <Text style={styles.empty}>No messages yet — say hi to {otherName}!</Text>
        ) : (
          messages.map((m) => (
            <View key={m.id} style={[styles.bubbleRow, m.sender_id === meId && styles.bubbleRowMe]}>
              <View style={[styles.bubble, m.sender_id === meId && styles.bubbleMe]}>
                {m.body.startsWith('/media/') ? (
                  <Image source={{ uri: mediaSrc(m.body) }} style={styles.photo} resizeMode="cover" />
                ) : (
                  <Text style={[styles.bubbleText, m.sender_id === meId && styles.bubbleTextMe]}>{m.body}</Text>
                )}
              </View>
            </View>
          ))
        )}
        {err ? <Text style={styles.err}>{err}</Text> : null}
      </ScrollView>
      <View style={styles.inputBar}>
        <Pressable style={styles.camBtn} onPress={sendPhoto} disabled={busy} hitSlop={6}>
          <Text style={styles.camBtnText}>📷</Text>
        </Pressable>
        <TextInput
          style={styles.input}
          value={text}
          onChangeText={setText}
          placeholder="Send Message..."
          placeholderTextColor={C.muted}
          returnKeyType="send"
          onSubmitEditing={send}
          editable={!!tokenRef.current}
        />
        <Pressable style={[styles.sendBtn, (!text.trim() || busy) && styles.sendBtnDisabled]} onPress={send} disabled={!text.trim() || busy}>
          {busy ? <ActivityIndicator size="small" color="#111111" /> : <Text style={styles.sendText}>Send</Text>}
        </Pressable>
      </View>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, backgroundColor: C.bg },
  list: { padding: 16, paddingBottom: 24 },
  head: { alignItems: 'center', paddingVertical: 16, gap: 2 },
  avatar: { width: 72, height: 72, borderRadius: 36, backgroundColor: '#111111', borderWidth: 3, borderColor: '#f5b301', alignItems: 'center', justifyContent: 'center', marginBottom: 8 },
  avatarText: { color: '#fff', fontSize: 28, fontWeight: '800' },
  headName: { color: C.text, fontSize: 19, fontWeight: '800' },
  headSub: { color: C.muted, fontSize: 13 },
  empty: { color: C.muted, textAlign: 'center', marginTop: 16 },
  bubbleRow: { flexDirection: 'row', marginBottom: 8 },
  bubbleRowMe: { justifyContent: 'flex-end' },
  bubble: { maxWidth: '80%', backgroundColor: '#f1f1f1', borderRadius: 18, paddingHorizontal: 13, paddingVertical: 9 },
  bubbleMe: { backgroundColor: C.yellow },
  bubbleText: { color: C.text, fontSize: 15 },
  bubbleTextMe: { color: '#111111', fontWeight: '600' },
  photo: { width: 200, height: 200, borderRadius: 12 },
  err: { color: '#b91c1c', textAlign: 'center', marginTop: 8 },
  inputBar: { flexDirection: 'row', gap: 8, padding: 10, borderTopWidth: 1, borderTopColor: C.border, backgroundColor: '#ffffff', alignItems: 'center' },
  camBtn: { width: 42, height: 42, borderRadius: 21, backgroundColor: '#111111', alignItems: 'center', justifyContent: 'center' },
  camBtnText: { fontSize: 18 },
  input: { flex: 1, backgroundColor: '#f1f1f1', borderColor: C.border, borderWidth: 1.5, borderRadius: 999, paddingHorizontal: 16, paddingVertical: 10, color: '#111111' },
  sendBtn: { backgroundColor: C.yellow, borderRadius: 999, paddingHorizontal: 18, justifyContent: 'center' },
  sendBtnDisabled: { opacity: 0.45 },
  sendText: { color: '#111111', fontWeight: '800' },
});

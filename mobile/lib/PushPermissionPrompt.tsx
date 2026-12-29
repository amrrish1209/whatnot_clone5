import { useEffect, useRef, useState } from 'react';
import { Modal, Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { C } from './api';
import { setPushPromptHost } from './push';

/**
 * Friendly pre-prompt sheet shown BEFORE the Android system permission
 * popup ("Turn on notifications?" [Turn on] [Not now]). Explains why we
 * ask first, so the system Allow/Don't allow dialog is never a surprise
 * and a stray tap can't burn the one-shot Android prompt.
 *
 * Mounted once in the root layout; lib/push.ts calls the registered
 * handler via requestPushPermissionWithPrompt(). Tapping outside the
 * sheet counts as "Not now".
 */
export function PushPermissionPromptHost() {
  const insets = useSafeAreaInsets();
  const [open, setOpen] = useState(false);
  const resolverRef = useRef<((accepted: boolean) => void) | null>(null);
  const pendingRef = useRef<Promise<boolean> | null>(null);

  useEffect(() => {
    setPushPromptHost(() => {
      if (pendingRef.current) return pendingRef.current;
      pendingRef.current = new Promise<boolean>((resolve) => {
        resolverRef.current = resolve;
      });
      setOpen(true);
      return pendingRef.current;
    });
    return () => setPushPromptHost(null);
  }, []);

  const close = (accepted: boolean) => {
    const resolve = resolverRef.current;
    resolverRef.current = null;
    pendingRef.current = null;
    setOpen(false);
    resolve?.(accepted);
  };

  if (!open) return null;

  return (
    <Modal visible transparent animationType="fade" onRequestClose={() => close(false)}>
      <View style={styles.backdrop}>
        <Pressable style={styles.fill} onPress={() => close(false)} accessibilityLabel="Not now" />
        <View style={[styles.sheet, { paddingBottom: insets.bottom + 20 }]}>
          <Text style={styles.title}>Turn on notifications?</Text>
          <Text style={styles.body}>Get an alert when a seller you follow goes live.</Text>
          <Pressable style={styles.primaryBtn} onPress={() => close(true)}>
            <Text style={styles.primaryText}>Turn on</Text>
          </Pressable>
          <Pressable style={styles.ghostBtn} onPress={() => close(false)}>
            <Text style={styles.ghostText}>Not now</Text>
          </Pressable>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.35)', justifyContent: 'flex-end' },
  fill: { flex: 1 },
  sheet: {
    backgroundColor: C.card,
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    paddingHorizontal: 24,
    paddingTop: 24,
  },
  title: { color: C.text, fontSize: 20, fontWeight: '800' },
  body: { color: C.muted, fontSize: 15, lineHeight: 21, marginTop: 8 },
  primaryBtn: {
    backgroundColor: C.yellow,
    borderRadius: 999,
    paddingVertical: 13,
    alignItems: 'center',
    marginTop: 18,
  },
  primaryText: { color: C.onYellow, fontWeight: '800', fontSize: 16 },
  ghostBtn: { borderRadius: 999, paddingVertical: 13, alignItems: 'center', marginTop: 6 },
  ghostText: { color: C.muted, fontWeight: '700', fontSize: 15 },
});

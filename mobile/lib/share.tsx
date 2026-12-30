import { useCallback, useMemo, useState } from 'react';
import {
  Animated,
  Modal,
  PanResponder,
  Pressable,
  Share,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as Clipboard from 'expo-clipboard';
import { Link2, Share2, X } from 'lucide-react-native';

import { C, StreamRaw, apiJson, loadSession, sellerNameOf } from './api';
import { comingLabel } from './buyerFeed';

/**
 * One share behaviour everywhere (live room, product, Home/Categories
 * cards, shop, scheduled preview): tapping Share opens our bottom
 * sheet with the Android native share sheet ("Share via…") and an
 * explicit Copy link. Links use the app scheme (shopon://room/…,
 * shopon://product/…, shopon://show/…, shopon://shop/…) which opens
 * the installed app directly; there is no https landing page yet.
 * Referral/invite sharing stays separate (referrals screen).
 */

export function showShareUrl(stream: { id: number; status?: string }): string {
  return stream.status === 'scheduled' ? `shopon://show/${stream.id}` : `shopon://room/${stream.id}`;
}

export function showShareMessage(stream: StreamRaw): string {
  const name = sellerNameOf(stream) || 'a seller';
  if (stream.status === 'live') {
    return `${stream.title} with ${name}\nWatch live on ShopOn: ${showShareUrl(stream)}`;
  }
  if (stream.status === 'scheduled') {
    return `${stream.title} with ${name}\nStarts ${comingLabel(stream)} on ShopOn: ${showShareUrl(stream)}`;
  }
  return `${stream.title} with ${name} has ended on ShopOn.\nSee their upcoming shows: shopon://shop/${stream.seller_id}`;
}

export function productShareMessage(p: {
  id: number;
  title: string;
  current_price?: string | null;
  starting_price?: string | null;
}): string {
  const price = Number(p.current_price || p.starting_price || 0);
  const priceText = price > 0 ? ` — £${price}` : '';
  return `${p.title}${priceText} on ShopOn\nWatch and bid: shopon://product/${p.id}`;
}

export function sellerShareMessage(name: string, username: string, sellerId: number): string {
  const who = username ? `${name} (@${username})` : name;
  return `${who} on ShopOn\nSee their live and upcoming shows: shopon://shop/${sellerId}`;
}

/** Best-effort share counter increment — never blocks or errors the share. */
export async function trackShare(
  kind: 'stream' | 'product',
  id: number,
  token?: string | null,
): Promise<void> {
  try {
    const tok = token ?? (await loadSession()).token;
    if (!tok) return;
    await apiJson(`/${kind === 'stream' ? 'streams' : 'products'}/${id}/share`, {
      method: 'POST',
      token: tok,
    });
  } catch {
    // tracking is best-effort only
  }
}

export function ShareOptionsSheet({
  visible,
  onClose,
  message,
  url,
  onShared,
  onCopied,
}: {
  visible: boolean;
  onClose: () => void;
  message: string;
  url: string;
  onShared?: () => void;
  onCopied?: () => void;
}) {
  const insets = useSafeAreaInsets();
  const [dragY] = useState(() => new Animated.Value(0));

  const close = useCallback(() => {
    dragY.setValue(0);
    onClose();
  }, [dragY, onClose]);

  const panResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => true,
        onMoveShouldSetPanResponder: (_, g) => Math.abs(g.dy) > 4,
        onPanResponderMove: (_, g) => {
          if (g.dy > 0) dragY.setValue(g.dy);
        },
        onPanResponderRelease: (_, g) => {
          if (g.dy > 70) close();
          else Animated.spring(dragY, { toValue: 0, useNativeDriver: true }).start();
        },
        onPanResponderTerminate: () => {
          Animated.spring(dragY, { toValue: 0, useNativeDriver: true }).start();
        },
      }),
    [dragY, close],
  );

  const nativeShare = async () => {
    try {
      const res = await Share.share({
        message,
        title: message.split('\n')[0],
      });
      if (res.action !== 'dismissedAction') onShared?.();
    } catch {
      // user dismissed the system sheet — no error, no tracking
    }
    close();
  };

  const copyLink = async () => {
    try {
      await Clipboard.setStringAsync(url);
      onCopied?.();
    } catch {
      // clipboard unavailable — closing quietly is better than an error
    }
    close();
  };

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={close}>
      <View style={styles.backdrop}>
        <Pressable style={styles.fill} onPress={close} accessibilityLabel="Close" />
        <Animated.View
          style={[styles.sheet, { paddingBottom: insets.bottom + 16, transform: [{ translateY: dragY }] }]}
        >
          <View style={styles.grabArea} {...panResponder.panHandlers}>
            <View style={styles.handle} />
            <View style={styles.head}>
              <Text style={styles.title}>Share</Text>
              <Pressable style={styles.closeBtn} onPress={close} hitSlop={8} accessibilityLabel="Close">
                <X size={16} color={C.text} strokeWidth={2.4} />
              </Pressable>
            </View>
          </View>

          <Pressable style={styles.row} onPress={() => void nativeShare()}>
            <View style={styles.rowIcon}>
              <Share2 size={19} color={C.text} strokeWidth={2.2} />
            </View>
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text style={styles.rowTitle}>Share via…</Text>
              <Text style={styles.rowSub}>WhatsApp, Instagram, Telegram and more</Text>
            </View>
          </Pressable>

          <Pressable style={styles.row} onPress={() => void copyLink()}>
            <View style={styles.rowIcon}>
              <Link2 size={19} color={C.text} strokeWidth={2.2} />
            </View>
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text style={styles.rowTitle}>Copy link</Text>
              <Text style={styles.rowSub} numberOfLines={1}>{url}</Text>
            </View>
          </Pressable>
        </Animated.View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: 'rgba(20,18,19,0.35)', justifyContent: 'flex-end' },
  fill: { flex: 1 },
  sheet: {
    backgroundColor: '#FFFFFF', borderTopLeftRadius: 24, borderTopRightRadius: 24,
    paddingHorizontal: 20, paddingTop: 10,
  },
  grabArea: { paddingBottom: 4 },
  handle: {
    alignSelf: 'center', width: 40, height: 4, borderRadius: 2,
    backgroundColor: '#D8D3CE', marginBottom: 12,
  },
  head: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 },
  title: { color: C.text, fontSize: 19, fontWeight: '800' },
  closeBtn: {
    width: 34, height: 34, borderRadius: 17, backgroundColor: '#F4F3F2',
    alignItems: 'center', justifyContent: 'center',
  },
  row: {
    flexDirection: 'row', alignItems: 'center', gap: 14, minHeight: 60,
    paddingHorizontal: 12, paddingVertical: 12, borderRadius: 14,
    borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: '#E8E6E3',
  },
  rowIcon: {
    width: 42, height: 42, borderRadius: 21, backgroundColor: '#F4F3F2',
    alignItems: 'center', justifyContent: 'center',
  },
  rowTitle: { color: C.text, fontSize: 16, fontWeight: '800' },
  rowSub: { color: '#6B6769', fontSize: 13, marginTop: 2 },
});

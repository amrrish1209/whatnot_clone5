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
 * explicit Copy link (https URL only). Visible share text always uses
 * real https links on the backend public host — WhatsApp & co. make
 * those clickable, and Android App Links (assetlinks.json served by
 * the backend + verified intent filters) open the installed app
 * directly to the room/product; without the app the https landing
 * page shows a preview. shopon:// stays an internal fallback only
 * (landing-page buttons, notification taps).
 * Referral/invite sharing stays separate (referrals screen).
 */

export const SHARE_BASE_URL = 'https://whatnot-clone5.onrender.com';

export function showShareUrl(stream: { id: number; status?: string }): string {
  return stream.status === 'scheduled'
    ? `${SHARE_BASE_URL}/show/${stream.id}`
    : `${SHARE_BASE_URL}/room/${stream.id}`;
}

export function productShareUrl(productId: number): string {
  return `${SHARE_BASE_URL}/product/${productId}`;
}

export function shopShareUrl(sellerId: number | string): string {
  return `${SHARE_BASE_URL}/shop/${sellerId}`;
}

export function showShareMessage(stream: StreamRaw): string {
  const name = sellerNameOf(stream) || 'a seller';
  if (stream.status === 'live') {
    return `Watch live on ShopOn: ${stream.title} by ${name}\n${showShareUrl(stream)}`;
  }
  if (stream.status === 'scheduled') {
    return `Starts ${comingLabel(stream)} on ShopOn: ${stream.title} by ${name}\n${showShareUrl(stream)}`;
  }
  return `${stream.title} by ${name} has ended on ShopOn.\nSee their upcoming shows:\n${shopShareUrl(stream.seller_id)}`;
}

export function productShareMessage(p: {
  id: number;
  title: string;
  current_price?: string | null;
  starting_price?: string | null;
}): string {
  const price = Number(p.current_price || p.starting_price || 0);
  const priceText = price > 0 ? ` — £${price}` : '';
  return `${p.title}${priceText} on ShopOn\nWatch and bid:\n${productShareUrl(p.id)}`;
}

export function sellerShareMessage(name: string, username: string, sellerId: number): string {
  const who = username ? `${name} (@${username})` : name;
  return `${who} on ShopOn\nSee their live and upcoming shows:\n${shopShareUrl(sellerId)}`;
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

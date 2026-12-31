import { useCallback, useState } from 'react';
import { ActivityIndicator, Pressable, RefreshControl, ScrollView, Share, StyleSheet, Text, TextInput, View } from 'react-native';
import { useFocusEffect, useRouter, type Href } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { apiJson, loadSession } from '../lib/api';

type ReferralEntry = { username: string; full_name: string; created_at: string | null; rewarded: boolean };
type ReferralMe = {
  code: string;
  invite_url: string;
  legacy_invite_url?: string | null;
  deep_link?: string;
  legacy_deep_link?: string;
  invited_count: number;
  rewarded_count: number;
  credits_earned: number;
  credit_per_referral: number;
  referrals: ReferralEntry[];
};

const TABS = ['Referrals', 'Challenges', 'Points Shop', 'Coupons'] as const;

async function copyText(text: string): Promise<boolean> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const Clipboard = require('expo-clipboard');
    await Clipboard.setStringAsync(text);
    return true;
  } catch {
    return false;
  }
}

export default function ReferralsScreen() {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const [tab, setTab] = useState<(typeof TABS)[number]>('Referrals');
  const [data, setData] = useState<ReferralMe | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loggedIn, setLoggedIn] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const [showTerms, setShowTerms] = useState(false);

  const load = useCallback(async () => {
    const { token } = await loadSession();
    setLoggedIn(!!token);
    if (!token) {
      setLoading(false);
      setRefreshing(false);
      return;
    }
    try {
      setData(await apiJson<ReferralMe>('/referrals/me', { token }));
      setError('');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load referrals');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load]),
  );

  if (loading) {
    return (
      <View style={[styles.root, styles.center]}>
        <ActivityIndicator color="#ffe414" size="large" />
      </View>
    );
  }

  if (!loggedIn) {
    return (
      <View style={[styles.root, styles.center]}>
        <Text style={styles.pageTitle}>Earn Rewards &amp; Unlock Perks</Text>
        <Text style={styles.muted}>Log in to get your invite link and earn credits.</Text>
        <Pressable style={styles.primaryBtn} onPress={() => router.push('/account' as Href)}>
          <Text style={styles.primaryTextDark}>Log in / Sign up</Text>
        </Pressable>
      </View>
    );
  }

  const onCopy = async () => {
    if (!data) return;
    if (await copyText(data.invite_url)) {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } else {
      await Share.share({ message: `Join me on ShopOn!\n${data.invite_url}` }).catch(() => {});
    }
  };

  const onShare = async () => {
    if (!data) return;
    await Share.share({ message: `Join me on ShopOn!\n${data.invite_url}`, url: data.invite_url }).catch(() => {});
  };

  return (
    <ScrollView
      style={styles.root}
      contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + 40 }]}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => { setRefreshing(true); void load(); }} tintColor="#ffe414" />}
    >
      <Text style={styles.pageTitle}>Earn Rewards &amp; Unlock Perks</Text>
      <View style={styles.tabs}>
        {TABS.map((t) => (
          <Pressable key={t} onPress={() => setTab(t)} style={[styles.tabItem, tab === t && styles.tabItemActive]}>
            <Text style={[styles.tabText, tab === t && styles.tabTextActive]}>{t}</Text>
          </Pressable>
        ))}
      </View>

      {tab !== 'Referrals' ? (
        <View style={styles.comingSoon}>
          <Text style={styles.comingEmoji}>🚧</Text>
          <Text style={styles.comingTitle}>{tab} — coming soon</Text>
          <Text style={styles.mutedCenter}>We&apos;re building this section. Referrals are live below in the Referrals tab.</Text>
        </View>
      ) : error ? (
        <Text style={styles.error}>{error}</Text>
      ) : data ? (
        <>
          <View style={styles.hero}>
            <Text style={styles.heroEmojis}>🎁 🎁 🎁</Text>
            <Text style={styles.heroTitle}>Referrals</Text>
            <Text style={styles.heroSub}>Invite friends, earn credits to shop</Text>
          </View>

          <Text style={styles.h2}>Bring a friend, earn up to ₹500</Text>

          <View style={styles.stepRow}>
            <View style={styles.stepIcon}><Text style={styles.stepIconText}>👥</Text></View>
            <Text style={styles.stepBody}>
              <Text style={styles.stepStrong}>Make Referrals:</Text> Your friend receives a ₹500 credit when they make their first purchase
            </Text>
          </View>
          <View style={styles.stepRow}>
            <View style={styles.stepIcon}><Text style={styles.stepIconText}>💰</Text></View>
            <Text style={styles.stepBody}>
              <Text style={styles.stepStrong}>Get Paid:</Text> You get a matching ₹500 credit when your friend makes their first purchase
            </Text>
          </View>
          <View style={styles.stepRow}>
            <View style={styles.stepIcon}><Text style={styles.stepIconText}>📈</Text></View>
            <Text style={styles.stepBody}>
              <Text style={styles.stepStrong}>No Limit:</Text> The more friends you invite, the more you earn
            </Text>
          </View>

          <View style={styles.statsRow}>
            <View style={styles.statBox}>
              <Text style={styles.statNum}>{data.invited_count}</Text>
              <Text style={styles.statLabel}>Invited</Text>
            </View>
            <View style={styles.statBox}>
              <Text style={styles.statNum}>{data.rewarded_count}</Text>
              <Text style={styles.statLabel}>Rewarded</Text>
            </View>
            <View style={styles.statBox}>
              <Text style={styles.statNum}>₹{data.credits_earned}</Text>
              <Text style={styles.statLabel}>Credits earned</Text>
            </View>
          </View>

          <View style={styles.linkRow}>
            <TextInput style={styles.linkInput} value={data.invite_url} editable={false} numberOfLines={1} />
            <Pressable style={styles.copyBtn} onPress={() => void onCopy()}>
              <Text style={styles.copyText}>{copied ? 'Copied ✓' : 'Copy'}</Text>
            </Pressable>
          </View>
          <Pressable style={styles.shareBtn} onPress={() => void onShare()}>
            <Text style={styles.shareText}>Share Invite</Text>
          </Pressable>

          <Text style={styles.h3}>Invite History</Text>
          {data.referrals.length === 0 ? (
            <Text style={styles.muted}>No invites yet — share your link to get started.</Text>
          ) : (
            data.referrals.map((r, i) => (
              <View key={`${r.username}-${i}`} style={styles.histRow}>
                <Text style={styles.histName}>@{r.username}</Text>
                <Text style={styles.histDate}>{r.created_at ? new Date(r.created_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : ''}</Text>
                <Text style={[styles.histBadge, r.rewarded ? styles.histBadgeOk : styles.histBadgePending]}>
                  {r.rewarded ? `Rewarded ₹${data.credit_per_referral}` : 'Pending first purchase'}
                </Text>
              </View>
            ))
          )}

          <View style={styles.footerRow}>
            <Text style={styles.footerLink}>Invite History</Text>
            <Pressable onPress={() => setShowTerms((v) => !v)}>
              <Text style={styles.footerLink}>See Terms</Text>
            </Pressable>
          </View>
          {showTerms ? (
            <Text style={styles.muted}>
              Mock promotional credits: a referred friend and the referring user each earn ₹{data.credit_per_referral} credit when the friend completes their first
              purchase. Credits are tracked in your account history and have no cash value.
            </Text>
          ) : null}
        </>
      ) : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#121212' },
  center: { alignItems: 'center', justifyContent: 'center', padding: 24, gap: 14 },
  content: { padding: 18, paddingBottom: 36, gap: 14 },
  pageTitle: { color: '#ffffff', fontSize: 21, fontWeight: '800' },
  muted: { color: '#a3a3a3', lineHeight: 20 },
  mutedCenter: { color: '#a3a3a3', lineHeight: 20, textAlign: 'center' },
  error: { color: '#fca5a5', backgroundColor: '#2a1515', borderRadius: 10, padding: 9 },
  primaryBtn: { backgroundColor: '#ffe414', borderRadius: 999, paddingVertical: 13, paddingHorizontal: 28, alignItems: 'center' },
  primaryTextDark: { color: '#111111', fontWeight: '800', fontSize: 16 },
  tabs: { flexDirection: 'row', gap: 18, borderBottomWidth: 1, borderBottomColor: '#2a2a2a', paddingBottom: 10 },
  tabItem: { paddingBottom: 6 },
  tabItemActive: { borderBottomWidth: 2.5, borderBottomColor: '#ffffff' },
  tabText: { color: '#8a8a8a', fontWeight: '700', fontSize: 15 },
  tabTextActive: { color: '#ffffff' },
  comingSoon: { alignItems: 'center', gap: 10, paddingTop: 60, paddingHorizontal: 16 },
  comingEmoji: { fontSize: 44 },
  comingTitle: { color: '#ffffff', fontSize: 18, fontWeight: '800', textAlign: 'center' },
  hero: { backgroundColor: '#f97316', borderRadius: 20, padding: 22, gap: 4 },
  heroEmojis: { fontSize: 26, letterSpacing: 4 },
  heroTitle: { color: '#ffffff', fontSize: 34, fontWeight: '900' },
  heroSub: { color: '#ffffff', fontSize: 15, fontWeight: '600' },
  h2: { color: '#ffffff', fontSize: 22, fontWeight: '800' },
  h3: { color: '#ffffff', fontSize: 17, fontWeight: '800', marginTop: 8 },
  stepRow: { flexDirection: 'row', gap: 12, alignItems: 'flex-start' },
  stepIcon: { width: 48, height: 48, borderRadius: 24, backgroundColor: '#262626', alignItems: 'center', justifyContent: 'center' },
  stepIconText: { fontSize: 22 },
  stepBody: { flex: 1, color: '#d4d4d4', fontSize: 15, lineHeight: 21, paddingTop: 4 },
  stepStrong: { color: '#ffffff', fontWeight: '800' },
  statsRow: { flexDirection: 'row', gap: 10 },
  statBox: { flex: 1, backgroundColor: '#1e1e1e', borderColor: '#2e2e2e', borderWidth: 1, borderRadius: 14, paddingVertical: 12, alignItems: 'center', gap: 2 },
  statNum: { color: '#ffffff', fontWeight: '900', fontSize: 18 },
  statLabel: { color: '#8a8a8a', fontSize: 12, fontWeight: '700' },
  linkRow: { flexDirection: 'row', gap: 0, backgroundColor: '#1e1e1e', borderColor: '#333333', borderWidth: 1, borderRadius: 14, overflow: 'hidden', alignItems: 'stretch' },
  linkInput: { flex: 1, color: '#e5e5e5', fontSize: 14, paddingHorizontal: 14, paddingVertical: 13 },
  copyBtn: { backgroundColor: '#ffffff', paddingHorizontal: 22, justifyContent: 'center' },
  copyText: { color: '#111111', fontWeight: '800', fontSize: 15 },
  shareBtn: { backgroundColor: '#ffe414', borderRadius: 999, paddingVertical: 15, alignItems: 'center' },
  shareText: { color: '#111111', fontWeight: '900', fontSize: 16 },
  histRow: { flexDirection: 'row', alignItems: 'center', gap: 10, backgroundColor: '#1e1e1e', borderColor: '#2e2e2e', borderWidth: 1, borderRadius: 12, padding: 12 },
  histName: { color: '#ffffff', fontWeight: '800' },
  histDate: { color: '#8a8a8a', fontSize: 12 },
  histBadge: { marginLeft: 'auto', fontSize: 12, fontWeight: '800', borderRadius: 999, paddingHorizontal: 10, paddingVertical: 4, overflow: 'hidden' },
  histBadgeOk: { color: '#052e16', backgroundColor: '#4ade80' },
  histBadgePending: { color: '#d4d4d4', backgroundColor: '#333333' },
  footerRow: { flexDirection: 'row', justifyContent: 'space-between', marginTop: 6 },
  footerLink: { color: '#8a8a8a', fontSize: 13, fontWeight: '700' },
});

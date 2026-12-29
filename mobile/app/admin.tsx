import { useCallback, useState } from 'react';
import {
  ActivityIndicator,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useFocusEffect, useRouter, type Href } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { C, User, apiJson, clearSession, loadSession } from '../lib/api';

type AdminUser = {
  id: number;
  email: string;
  username: string;
  full_name?: string;
  role: string;
  is_active?: boolean;
  is_admin?: boolean;
  kyc_status?: string;
  country?: string;
  phone?: string;
  created_at?: string;
  [k: string]: unknown;
};

export default function AdminScreen() {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const [me, setMe] = useState<User | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [stats, setStats] = useState<Record<string, number> | null>(null);
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [q, setQ] = useState('');
  const [roleFilter, setRoleFilter] = useState<'' | 'buyer' | 'seller'>('');
  const [loading, setLoading] = useState(true);
  const [detail, setDetail] = useState<AdminUser | null>(null);
  const [detailBusy, setDetailBusy] = useState(false);
  const [err, setErr] = useState('');

  const loadUsers = useCallback(async (tok: string, query: string, role: string) => {
    try {
      const res = await apiJson<AdminUser[] | { users: AdminUser[] }>(
        `/admin/users?q=${encodeURIComponent(query)}&role=${encodeURIComponent(role)}`,
        { token: tok },
      );
      setUsers(Array.isArray(res) ? res : res.users || []);
    } catch {
      setUsers([]);
    }
  }, []);

  const loadAll = useCallback(async () => {
    const { user, token: tok } = await loadSession();
    setMe(user);
    setToken(tok);
    if (!tok || !user?.is_admin) {
      setLoading(false);
      return;
    }
    try {
      const s = await apiJson<Record<string, number>>('/admin/stats', { token: tok }).catch(() => null);
      setStats(s);
      await loadUsers(tok, q, roleFilter);
    } catch {
      setErr('Could not load admin data.');
    } finally {
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadUsers]);

  useFocusEffect(
    useCallback(() => {
      void loadAll();
    }, [loadAll]),
  );

  const openDetail = async (id: number) => {
    if (!token) return;
    setErr('');
    try {
      setDetail(await apiJson<AdminUser>(`/admin/users/${id}`, { token }));
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not load user');
    }
  };

  const actSuspend = async () => {
    if (!token || !detail) return;
    setDetailBusy(true);
    try {
      const updated = await apiJson<AdminUser>(`/admin/users/${detail.id}/suspend`, {
        method: 'POST',
        body: { suspended: !!detail.is_active },
        token,
      });
      setDetail(updated);
      await loadUsers(token, q, roleFilter);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Action failed');
    } finally {
      setDetailBusy(false);
    }
  };

  const actKyc = async () => {
    if (!token || !detail) return;
    setDetailBusy(true);
    try {
      const updated = await apiJson<AdminUser>(`/admin/users/${detail.id}/kyc`, {
        method: 'POST',
        body: { status_value: 'verified' },
        token,
      });
      setDetail(updated);
      await loadUsers(token, q, roleFilter);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Action failed');
    } finally {
      setDetailBusy(false);
    }
  };

  if (loading) {
    return (
      <View style={styles.center}>
        <ActivityIndicator color={C.pink} size="large" />
      </View>
    );
  }

  if (!me?.is_admin) {
    return (
      <View style={styles.center}>
        <Text style={styles.h}>Admin access only</Text>
        <Text style={styles.muted}>This console is restricted to the admin account.</Text>
        <Pressable style={styles.btn} onPress={() => router.replace('/account' as Href)}>
          <Text style={styles.btnText}>Go to Account</Text>
        </Pressable>
      </View>
    );
  }

  const statRows: [string, number | undefined][] = [
    ['Total users', stats?.total_users],
    ['Buyers', stats?.total_buyers],
    ['Sellers', stats?.total_sellers],
    ['Live now', stats?.streams_live],
    ['Pending KYC', stats?.pending_kyc],
  ];

  return (
    <ScrollView contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + 40 }]}>
      <Text style={styles.h}>Admin Console</Text>
      {err ? <Text style={styles.error}>{err}</Text> : null}

      <View style={styles.statGrid}>
        {statRows.filter(([, v]) => v !== undefined).map(([label, v]) => (
          <View key={label} style={styles.statCard}>
            <Text style={styles.statNum}>{v}</Text>
            <Text style={styles.statLabel}>{label}</Text>
          </View>
        ))}
      </View>

      <TextInput
        style={styles.input}
        value={q}
        onChangeText={setQ}
        placeholder="Search name, username or email"
        placeholderTextColor={C.muted}
        autoCapitalize="none"
        autoCorrect={false}
        returnKeyType="search"
        onSubmitEditing={() => token && void loadUsers(token, q, roleFilter)}
      />
      <View style={styles.chips}>
        {(
          [
            ['', 'All'],
            ['buyer', 'Buyers'],
            ['seller', 'Sellers'],
          ] as ['' | 'buyer' | 'seller', string][]
        ).map(([r, label]) => (
          <Pressable
            key={label}
            style={[styles.chip, roleFilter === r && styles.chipActive]}
            onPress={() => {
              setRoleFilter(r);
              if (token) void loadUsers(token, q, r);
            }}
          >
            <Text style={[styles.chipText, roleFilter === r && styles.chipTextActive]}>{label}</Text>
          </Pressable>
        ))}
        <Pressable style={styles.chip} onPress={() => token && void loadUsers(token, q, roleFilter)}>
          <Text style={styles.chipText}>Search</Text>
        </Pressable>
      </View>

      {users.length === 0 ? (
        <Text style={styles.muted}>No users match.</Text>
      ) : (
        users.map((u) => (
          <Pressable key={u.id} style={styles.userRow} onPress={() => void openDetail(u.id)}>
            <View style={[styles.avatar, { backgroundColor: u.role === 'seller' ? C.text : '#888888' }]}>
              <Text style={styles.avatarText}>{(u.full_name || u.username || '?').slice(0, 1)}</Text>
            </View>
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text style={styles.userName} numberOfLines={1}>
                {u.full_name || u.username}
                {u.is_admin ? ' · Admin' : ''}
              </Text>
              <Text style={styles.muted} numberOfLines={1}>
                @{u.username} · {u.email} · {u.role}
                {u.is_active === false ? ' · Suspended' : ''}
                {u.role === 'seller' ? ` · KYC ${u.kyc_status || 'pending'}` : ''}
              </Text>
            </View>
            <Text style={styles.chev}>›</Text>
          </Pressable>
        ))
      )}

      <Pressable
        style={styles.signOut}
        onPress={async () => {
          await clearSession();
          router.replace('/account' as Href);
        }}
      >
        <Text style={styles.signOutText}>↩ Sign out</Text>
      </Pressable>

      <Modal visible={!!detail} transparent animationType="slide" onRequestClose={() => setDetail(null)}>
        <Pressable style={styles.overlay} onPress={() => setDetail(null)} />
        {detail ? (
          <View style={[styles.sheet, { paddingBottom: Math.max(22, insets.bottom + 16) }]}>
            <View style={styles.sheetHead}>
              <View style={[styles.avatar, { backgroundColor: C.text }]}>
                <Text style={styles.avatarText}>{(detail.full_name || detail.username || '?').slice(0, 1)}</Text>
              </View>
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text style={styles.userName} numberOfLines={1}>{detail.full_name || detail.username}</Text>
                <Text style={styles.muted} numberOfLines={1}>
                  @{detail.username} · {detail.role}
                  {detail.country ? ` · ${detail.country}` : ''}
                </Text>
              </View>
              <Pressable onPress={() => setDetail(null)} hitSlop={10}>
                <Text style={styles.sheetClose}>Close</Text>
              </Pressable>
            </View>

            <View style={styles.detailGrid}>
              <Text style={styles.detailLine}>Email: {detail.email}</Text>
              <Text style={styles.detailLine}>ID: {detail.role === 'seller' ? 'SEL' : detail.is_admin ? 'ADM' : 'BUY'}-{detail.id}</Text>
              <Text style={styles.detailLine}>Status: {detail.is_active === false ? 'Suspended' : 'Active'}</Text>
              {detail.role === 'seller' ? <Text style={styles.detailLine}>KYC: {detail.kyc_status || 'pending'}</Text> : null}
              {detail.phone ? <Text style={styles.detailLine}>Phone: {detail.phone}</Text> : null}
              {typeof detail.pending_payout !== 'undefined' ? (
                <Text style={styles.detailLine}>Pending payout: £{String(detail.pending_payout)}</Text>
              ) : null}
              {detail.payout_account ? <Text style={styles.detailLine}>Payout: {String(detail.payout_account)}</Text> : null}
              {detail.created_at ? (
                <Text style={styles.detailLine}>Joined: {new Date(detail.created_at).toLocaleDateString('en-GB')}</Text>
              ) : null}
            </View>

            <View style={styles.actionRow}>
              <Pressable style={[styles.actionBtn, detail.is_active === false ? styles.actionYellow : styles.actionDark]} onPress={actSuspend} disabled={detailBusy}>
                <Text style={[styles.actionText, detail.is_active === false ? styles.actionTextDark : styles.actionTextLight]}>
                  {detailBusy ? '…' : detail.is_active === false ? 'Activate account' : 'Suspend account'}
                </Text>
              </Pressable>
              {detail.role === 'seller' && detail.kyc_status !== 'verified' ? (
                <Pressable style={styles.actionBtn} onPress={actKyc} disabled={detailBusy}>
                  <Text style={styles.actionTextDark}>{detailBusy ? '…' : '✓ Approve KYC'}</Text>
                </Pressable>
              ) : null}
            </View>
          </View>
        ) : null}
      </Modal>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  center: { flex: 1, backgroundColor: C.bg, alignItems: 'center', justifyContent: 'center', padding: 20, gap: 10, paddingBottom: 40 },
  content: { padding: 16, backgroundColor: C.bg, flexGrow: 1, paddingBottom: 40 },
  h: { color: C.text, fontSize: 22, fontWeight: '800', marginBottom: 10 },
  muted: { color: C.muted, fontSize: 13 },
  error: { color: '#b91c1c', backgroundColor: '#fef2f2', borderRadius: 10, padding: 9, marginBottom: 10 },
  btn: { backgroundColor: C.yellow, borderRadius: 999, paddingHorizontal: 20, paddingVertical: 12 },
  btnText: { color: C.text, fontWeight: '800' },
  statGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 10, marginBottom: 16 },
  statCard: { width: '31%', backgroundColor: C.text, borderRadius: 16, padding: 14 },
  statNum: { color: C.yellow, fontWeight: '900', fontSize: 22 },
  statLabel: { color: '#ffffff', fontWeight: '700', fontSize: 12, marginTop: 2 },
  input: { backgroundColor: C.input, borderColor: C.border, borderWidth: 1.5, borderRadius: 12, paddingHorizontal: 14, paddingVertical: 11, color: C.text, marginBottom: 10 },
  chips: { flexDirection: 'row', gap: 8, marginBottom: 12, flexWrap: 'wrap' },
  chip: { backgroundColor: C.input, borderRadius: 999, paddingHorizontal: 14, paddingVertical: 8 },
  chipActive: { backgroundColor: C.text },
  chipText: { color: '#333333', fontWeight: '700', fontSize: 13 },
  chipTextActive: { color: '#fff' },
  userRow: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 12, borderBottomWidth: 1, borderBottomColor: C.border },
  avatar: { width: 44, height: 44, borderRadius: 22, alignItems: 'center', justifyContent: 'center' },
  avatarText: { color: '#fff', fontWeight: '900', fontSize: 17 },
  userName: { color: C.text, fontWeight: '800', fontSize: 15 },
  chev: { color: C.muted, fontSize: 20, fontWeight: '800' },
  signOut: { marginTop: 24, alignItems: 'center', paddingVertical: 12 },
  signOutText: { color: '#b91c1c', fontWeight: '800' },
  overlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.45)' },
  sheet: { backgroundColor: '#ffffff', borderTopLeftRadius: 24, borderTopRightRadius: 24, paddingHorizontal: 18, paddingTop: 18, paddingBottom: 22, maxHeight: '80%' },
  sheetHead: { flexDirection: 'row', alignItems: 'center', gap: 12, marginBottom: 14 },
  sheetClose: { color: C.text, fontWeight: '800', fontSize: 14, backgroundColor: C.input, borderRadius: 999, paddingHorizontal: 14, paddingVertical: 8, overflow: 'hidden' },
  detailGrid: { gap: 6, marginBottom: 16 },
  detailLine: { color: '#333333', fontSize: 14 },
  actionRow: { flexDirection: 'row', gap: 10, flexWrap: 'wrap' },
  actionBtn: { flex: 1, minWidth: 140, borderRadius: 999, paddingVertical: 13, alignItems: 'center', borderWidth: 1.5, borderColor: C.text, backgroundColor: '#ffffff' },
  actionDark: { backgroundColor: C.text },
  actionYellow: { backgroundColor: C.yellow },
  actionText: { fontWeight: '800', fontSize: 14 },
  actionTextLight: { color: C.yellow },
  actionTextDark: { color: C.text },
});

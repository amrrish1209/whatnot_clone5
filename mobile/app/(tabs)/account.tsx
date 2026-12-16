import { useCallback, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useFocusEffect, useRouter, type Href } from 'expo-router';

import AsyncStorage from '@react-native-async-storage/async-storage';

import PaymentMethods from '../../lib/PaymentMethods';
import { C, User, apiJson, clearSession, loadSession, saveSession } from '../../lib/api';
import { pushPermissionStatus, registerExpoPushToken, syncExpoPushToken } from '../../lib/push';
import {
  FIREBASE_CONFIGURED,
  GOOGLE_WEB_CLIENT_ID,
  exchangeFirebaseToken,
  firebaseEmailLogin,
  firebaseEmailSignup,
  firebaseErrorMessage,
  firebaseSignOut,
  googleIdToken,
} from '../../lib/firebase';

export default function AccountScreen() {
  const router = useRouter();
  const [user, setUser] = useState<User | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  // auth form
  const [mode, setMode] = useState<'login' | 'signup'>('signup');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState<'buyer' | 'seller'>('buyer');
  const [ageOk, setAgeOk] = useState(false);
  const [authError, setAuthError] = useState('');
  const [authNotice, setAuthNotice] = useState('');
  const [busy, setBusy] = useState(false);

  // profile form
  const [fullName, setFullName] = useState('');
  const [country, setCountry] = useState('United Kingdom');
  const [profileMsg, setProfileMsg] = useState('');
  const [profileErr, setProfileErr] = useState('');

  // password form
  const [curPw, setCurPw] = useState('');
  const [newPw, setNewPw] = useState('');
  const [confirmPw, setConfirmPw] = useState('');
  const [pwMsg, setPwMsg] = useState('');
  const [pwErr, setPwErr] = useState('');

  // Expo push opt-in ("seller you follow is LIVE")
  const [pushState, setPushState] = useState<string>('');
  const [pushMsg, setPushMsg] = useState('');
  const [pushBusy, setPushBusy] = useState(false);

  const enablePush = async () => {
    if (!token) return;
    setPushBusy(true);
    setPushMsg('');
    try {
      const t = await registerExpoPushToken();
      if (t) {
        try { await AsyncStorage.setItem('expo-push-token', t); } catch { /* ignore */ }
        await apiJson('/push/tokens', { method: 'POST', body: { token: t, platform: 'expo' }, token }).catch(() => {});
        setPushState('granted');
        setPushMsg('🔴 On — you will get a notification when a seller you follow goes live.');
      } else {
        const s = await pushPermissionStatus();
        setPushState(s);
        setPushMsg(s === 'denied'
          ? 'Notifications are blocked in your device settings — allow them for this app to turn alerts on.'
          : 'Push needs the installed app build (EAS development/preview/production) on a real device.');
      }
    } finally {
      setPushBusy(false);
    }
  };

  const disablePush = async () => {
    setPushBusy(true);
    try {
      const t = await AsyncStorage.getItem('expo-push-token').catch(() => null);
      if (t && token) {
        await apiJson('/push/tokens', { method: 'DELETE', body: { token: t }, token }).catch(() => {});
      }
      await AsyncStorage.removeItem('expo-push-token').catch(() => {});
      setPushState(await pushPermissionStatus());
      setPushMsg('Push notifications turned off on this device.');
    } finally {
      setPushBusy(false);
    }
  };

  useFocusEffect(
    useCallback(() => {
      loadSession().then(async ({ user: u, token: t }) => {
        setUser(u);
        setToken(t);
        setLoading(false);
        if (u && t) {
          try {
            const me = await apiJson<User>('/auth/me', { token: t });
            setUser(me);
            setFullName(me.full_name || me.username);
            setCountry(me.country || 'United Kingdom');
            setPushState(await pushPermissionStatus());
            void syncExpoPushToken(t);
          } catch {
            // keep cached session user
          }
        }
      });
    }, []),
  );

  const applySession = async (data: { access_token: string; user: User }) => {
    await saveSession(data.user, data.access_token);
    setUser(data.user);
    setToken(data.access_token);
    setFullName(data.user.full_name || data.user.username);
    setCountry(data.user.country || 'United Kingdom');
  };

  const submitAuth = async () => {
    setAuthError('');
    setAuthNotice('');
    if (mode === 'signup') {
      if (!name.trim()) return setAuthError('Please enter your full name.');
      if (!ageOk) return setAuthError('Please confirm you are at least 18 years old.');
      if (password.length < 8) return setAuthError('Password must be at least 8 characters.');
    }
    if (!email.trim() || !password) return setAuthError('Please enter your email and password.');
    setBusy(true);

    // Firebase first when configured (mirrors the web app), with the
    // transitional backend fallback for pre-Firebase accounts.
    if (FIREBASE_CONFIGURED) {
      try {
        if (mode === 'signup') {
          const idToken = await firebaseEmailSignup(email, password);
          await exchangeFirebaseToken(idToken, { role, full_name: name.trim(), country: 'United Kingdom' });
          await firebaseSignOut();
          setMode('login');
          setAuthNotice('Account created — now log in.');
          setBusy(false);
          return;
        }
        const idToken = await firebaseEmailLogin(email, password);
        const data = await exchangeFirebaseToken(idToken);
        await applySession(data);
        setBusy(false);
        return;
      } catch (e) {
        const code = (e as { code?: string })?.code || '';
        const invalidCred = ['auth/invalid-credential', 'auth/wrong-password', 'auth/user-not-found'].includes(code);
        if (mode !== 'login' || !invalidCred) {
          setAuthError(firebaseErrorMessage(e));
          setBusy(false);
          return;
        }
        // fall through to backend login below
      }
    }

    try {
      const username =
        email.split('@')[0].toLowerCase().replace(/[^a-z0-9_]/g, '_').slice(0, 80) || 'user';
      const data = await apiJson<{ access_token: string; user: User }>(
        mode === 'signup' ? '/auth/register' : '/auth/login',
        {
          method: 'POST',
          body:
            mode === 'signup'
              ? { email, username, full_name: name.trim(), password, role, country: 'United Kingdom' }
              : { email, password },
        },
      );
      await applySession(data);
    } catch (e) {
      setAuthError(e instanceof Error ? e.message : 'Could not sign in');
    } finally {
      setBusy(false);
    }
  };

  const googleLogin = async () => {
    setAuthError('');
    setAuthNotice('');
    setBusy(true);
    try {
      const idToken = await googleIdToken();
      const data = await exchangeFirebaseToken(idToken, {
        role: mode === 'signup' ? role : 'buyer',
        full_name: mode === 'signup' ? name.trim() : '',
      });
      await applySession(data);
    } catch (e) {
      setAuthError(firebaseErrorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const saveProfile = async () => {
    if (!token) return;
    setProfileErr('');
    setProfileMsg('');
    try {
      const me = await apiJson<User>('/auth/me', {
        method: 'PATCH',
        body: { full_name: fullName.trim(), country },
        token,
      });
      setUser(me);
      await saveSession(me, token);
      setProfileMsg('Profile saved.');
    } catch (e) {
      setProfileErr(e instanceof Error ? e.message : 'Could not save profile');
    }
  };

  const changePassword = async () => {
    if (!token) return;
    setPwErr('');
    setPwMsg('');
    if (newPw.length < 8) return setPwErr('New password must be at least 8 characters.');
    if (newPw !== confirmPw) return setPwErr('New passwords do not match.');
    try {
      await apiJson('/auth/change-password', {
        method: 'POST',
        body: { current_password: curPw, new_password: newPw },
        token,
      });
      setPwMsg('Password changed.');
      setCurPw('');
      setNewPw('');
      setConfirmPw('');
    } catch (e) {
      setPwErr(e instanceof Error ? e.message : 'Could not change password');
    }
  };

  const logout = async () => {
    await firebaseSignOut().catch(() => {});
    await clearSession();
    setUser(null);
    setToken(null);
  };

  if (loading) {
    return (
      <View style={styles.center}>
        <ActivityIndicator color={C.pink} size="large" />
      </View>
    );
  }

  if (!user) {
    return (
      <ScrollView contentContainerStyle={styles.content}>
        <Text style={styles.h}>Join Whatnot!</Text>
        <View style={styles.tabs}>
          <Pressable onPress={() => { setMode('signup'); setAuthError(''); }} style={[styles.tab, mode === 'signup' && styles.tabActive]}>
            <Text style={[styles.tabText, mode === 'signup' && styles.tabTextActive]}>Sign up</Text>
          </Pressable>
          <Pressable onPress={() => { setMode('login'); setAuthError(''); }} style={[styles.tab, mode === 'login' && styles.tabActive]}>
            <Text style={[styles.tabText, mode === 'login' && styles.tabTextActive]}>Log in</Text>
          </Pressable>
        </View>
        {mode === 'signup' && (
          <>
            <Text style={styles.label}>Full name</Text>
            <TextInput style={styles.input} value={name} onChangeText={setName} placeholder="Alex Rivera" placeholderTextColor={C.muted} autoComplete="name" />
            <Text style={styles.label}>Account type</Text>
            <View style={styles.chips}>
              <Pressable onPress={() => setRole('buyer')} style={[styles.chip, role === 'buyer' && styles.chipActive]}>
                <Text style={[styles.chipText, role === 'buyer' && styles.chipTextActive]}>Buyer — shop &amp; bid</Text>
              </Pressable>
              <Pressable onPress={() => setRole('seller')} style={[styles.chip, role === 'seller' && styles.chipActive]}>
                <Text style={[styles.chipText, role === 'seller' && styles.chipTextActive]}>Seller — host live shows</Text>
              </Pressable>
            </View>
          </>
        )}
        <Text style={styles.label}>{mode === 'signup' ? 'Email' : 'Email'}</Text>
        <TextInput style={styles.input} value={email} onChangeText={setEmail} placeholder="you@example.com" placeholderTextColor={C.muted} autoCapitalize="none" keyboardType="email-address" autoComplete="email" />
        <Text style={styles.label}>Password</Text>
        <TextInput style={styles.input} value={password} onChangeText={setPassword} placeholder="••••••••" placeholderTextColor={C.muted} secureTextEntry autoComplete={mode === 'signup' ? 'new-password' : 'current-password'} />
        {mode === 'signup' && (
          <Pressable style={styles.checkRow} onPress={() => setAgeOk(!ageOk)}>
            <Text style={styles.checkbox}>{ageOk ? '☑' : '☐'}</Text>
            <Text style={styles.checkText}>I am at least 18 years old</Text>
          </Pressable>
        )}
        {GOOGLE_WEB_CLIENT_ID ? (
          <Pressable style={styles.googleBtn} onPress={googleLogin} disabled={busy}>
            <Text style={styles.googleBtnText}>G  Continue with Google</Text>
          </Pressable>
        ) : null}
        {authError ? <Text style={styles.error}>{authError}</Text> : null}
        {authNotice ? <Text style={styles.ok}>{authNotice}</Text> : null}
        <Pressable style={styles.primaryBtn} onPress={submitAuth} disabled={busy}>
          {busy ? <ActivityIndicator color="#fff" /> : <Text style={styles.primaryText}>{mode === 'signup' ? 'Sign up' : 'Log in'}</Text>}
        </Pressable>
        <Text style={styles.muted}>Accounts run on the backend API with JWT auth. Each install/tab keeps its own login.</Text>
      </ScrollView>
    );
  }

  return (
    <ScrollView contentContainerStyle={styles.content}>
      <Text style={styles.h}>Account settings</Text>
      <View style={styles.card}>
        <View style={styles.profileHead}>
          <View style={styles.avatarLg}>
            <Text style={styles.avatarText}>{(fullName || user.full_name || '?').slice(0, 1).toUpperCase()}</Text>
          </View>
          <View>
            <Text style={styles.name}>{fullName || user.full_name || user.username}</Text>
            <Text style={styles.muted}>{user.email}</Text>
            <Text style={styles.muted}>
              @{user.username}
              {user.created_at ? ` · Member since ${new Date(user.created_at).toLocaleDateString('en-GB')}` : ''}
            </Text>
            <Text style={styles.rolePill}>{user.role === 'seller' ? 'Seller' : 'Buyer'}</Text>
          </View>
        </View>
        <Text style={styles.label}>Full name</Text>
        <TextInput style={styles.input} value={fullName} onChangeText={setFullName} />
        <Text style={styles.label}>Country</Text>
        <TextInput style={styles.input} value={country} onChangeText={setCountry} />
        <Text style={styles.label}>Email</Text>
        <TextInput style={[styles.input, styles.disabled]} value={user.email} editable={false} />
        {profileErr ? <Text style={styles.error}>{profileErr}</Text> : null}
        {profileMsg ? <Text style={styles.ok}>{profileMsg}</Text> : null}
        <Pressable style={styles.primaryBtn} onPress={saveProfile}>
          <Text style={styles.primaryText}>Save changes</Text>
        </Pressable>
      </View>

      {user.is_admin ? (
        <Pressable style={styles.adminBtn} onPress={() => router.push('/admin' as Href)}>
          <Text style={styles.adminBtnText}>🛡️ Admin Console</Text>
        </Pressable>
      ) : null}

      <PaymentMethods token={token} />

      <View style={styles.card}>
        <Text style={styles.cardH}>🔴 Live notifications</Text>
        <Text style={styles.muted}>Get a push notification when a seller you follow goes live — even with the app closed.</Text>
        {pushState === 'unsupported' ? (
          <Text style={styles.muted}>Push works in the installed app build (EAS development/preview/production) on a real device — not in Expo Go or a simulator.</Text>
        ) : null}
        {pushState === 'denied' ? (
          <Text style={styles.muted}>Notifications are blocked in your device settings — allow them for this app to turn alerts on.</Text>
        ) : null}
        {pushState === 'granted' ? (
          <Pressable style={styles.primaryBtn} onPress={disablePush} disabled={pushBusy}>
            <Text style={styles.primaryText}>{pushBusy ? 'Turning off…' : 'Turn off on this device'}</Text>
          </Pressable>
        ) : pushState !== 'unsupported' ? (
          <Pressable style={styles.primaryBtn} onPress={enablePush} disabled={pushBusy}>
            <Text style={styles.primaryText}>{pushBusy ? 'Turning on…' : 'Turn on notifications'}</Text>
          </Pressable>
        ) : null}
        {pushMsg ? <Text style={styles.ok}>{pushMsg}</Text> : null}
      </View>

      <View style={styles.card}>
        <Text style={styles.cardH}>Change password</Text>
        <Text style={styles.label}>Current password</Text>
        <TextInput style={styles.input} value={curPw} onChangeText={setCurPw} secureTextEntry autoComplete="current-password" />
        <Text style={styles.label}>New password</Text>
        <TextInput style={styles.input} value={newPw} onChangeText={setNewPw} secureTextEntry autoComplete="new-password" />
        <Text style={styles.label}>Confirm new password</Text>
        <TextInput style={styles.input} value={confirmPw} onChangeText={setConfirmPw} secureTextEntry autoComplete="new-password" />
        {pwErr ? <Text style={styles.error}>{pwErr}</Text> : null}
        {pwMsg ? <Text style={styles.ok}>{pwMsg}</Text> : null}
        <Pressable style={styles.primaryBtn} onPress={changePassword}>
          <Text style={styles.primaryText}>Change password</Text>
        </Pressable>
      </View>

      <Pressable style={styles.logoutBtn} onPress={logout}>
        <Text style={styles.logoutText}>Log out</Text>
      </Pressable>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  center: { flex: 1, backgroundColor: C.bg, alignItems: 'center', justifyContent: 'center' },
  content: { padding: 16, gap: 14, backgroundColor: C.bg, flexGrow: 1 },
  h: { color: '#111111', fontSize: 22, fontWeight: '800' },
  muted: { color: C.muted, lineHeight: 20 },
  tabs: { flexDirection: 'row', borderBottomColor: C.border, borderBottomWidth: 1 },
  tab: { paddingVertical: 10, paddingHorizontal: 14, borderBottomWidth: 2.5, borderBottomColor: 'transparent' },
  tabActive: { borderBottomColor: C.pink },
  tabText: { color: C.muted, fontWeight: '700' },
  tabTextActive: { color: '#111111' },
  label: { color: '#111111', fontWeight: '700', marginTop: 8 },
  input: {
    backgroundColor: '#f1f1f1', borderColor: C.border, borderWidth: 1.5,
    borderRadius: 12, paddingHorizontal: 14, paddingVertical: 11, color: '#111111', marginTop: 4,
  },
  disabled: { opacity: 0.55 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 4 },
  chip: { backgroundColor: '#f1f1f1', borderRadius: 999, paddingHorizontal: 14, paddingVertical: 9 },
  chipActive: { backgroundColor: C.pink },
  chipText: { color: '#333333', fontWeight: '700', fontSize: 13 },
  chipTextActive: { color: '#fff' },
  checkRow: { flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 10 },
  checkbox: { color: '#111111', fontSize: 20 },
  checkText: { color: '#111111', fontWeight: '600' },
  error: { color: '#b91c1c', backgroundColor: '#fef2f2', borderRadius: 10, padding: 9 },
  ok: { color: C.green, fontWeight: '700' },
  primaryBtn: { backgroundColor: C.pink, borderRadius: 999, paddingVertical: 13, alignItems: 'center', marginTop: 10 },
  primaryText: { color: '#fff', fontWeight: '800', fontSize: 16 },
  card: {
    backgroundColor: '#ffffff', borderColor: C.border, borderWidth: 1,
    borderRadius: 18, padding: 16, gap: 6,
  },
  cardH: { color: '#111111', fontSize: 17, fontWeight: '800', marginBottom: 4 },
  profileHead: { flexDirection: 'row', gap: 14, alignItems: 'center', marginBottom: 10 },
  avatarLg: {
    width: 58, height: 58, borderRadius: 29,
    backgroundColor: C.pink, alignItems: 'center', justifyContent: 'center',
  },
  avatarText: { color: '#fff', fontSize: 22, fontWeight: '900' },
  name: { color: '#111111', fontSize: 17, fontWeight: '800' },
  rolePill: {
    alignSelf: 'flex-start', marginTop: 4,
    backgroundColor: C.yellow, color: '#000', fontSize: 11, fontWeight: '800',
    borderRadius: 999, paddingHorizontal: 9, paddingVertical: 2, overflow: 'hidden',
  },
  logoutBtn: {
    borderColor: '#d9d9d9', borderWidth: 1.5, borderRadius: 999,
    paddingVertical: 12, alignItems: 'center',
  },
  logoutText: { color: '#111111', fontWeight: '800' },
  googleBtn: { borderWidth: 1.5, borderColor: '#111111', borderRadius: 999, paddingVertical: 13, alignItems: 'center', marginTop: 12, backgroundColor: '#ffffff' },
  googleBtnText: { color: '#111111', fontWeight: '800', fontSize: 15 },
  adminBtn: { backgroundColor: '#111111', borderRadius: 16, paddingVertical: 16, alignItems: 'center', marginBottom: 14 },
  adminBtnText: { color: '#ffe414', fontWeight: '900', fontSize: 16 },
});

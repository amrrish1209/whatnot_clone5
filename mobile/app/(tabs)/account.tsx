import { useCallback, useEffect, useState, type ReactNode } from 'react';
import {
  ActivityIndicator,
  Alert,
  AppState,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useFocusEffect, useRouter, type Href } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { TAB_BAR_BASE_HEIGHT } from './_layout';
import AsyncStorage from '@react-native-async-storage/async-storage';

import PaymentMethods from '../../lib/PaymentMethods';
import { BuyerSetupBanner, BuyerSetupSheet, fetchBuyerReadiness, type BuyerReadiness } from '../../lib/buyerSetup';
import { C, OrderRaw, User, apiJson, clearSession, loadSession, saveSession } from '../../lib/api';
import { consumePushSettingsPending, fetchPushDeviceCount, getPushPermissionInfo, markPushSettingsPending, openAppNotificationSettings, pushPermissionStatus, readPushWanted, registerPushToken, requestPushPermissionWithPrompt, sendTestPush, syncExpoPushToken, unregisterPushDevice, writePushWanted } from '../../lib/push';
import { COUNTRIES } from '../../lib/countries';
import { DropdownField } from '../../lib/DropdownField';
import {
  FIREBASE_CONFIGURED,
  backendAccountExists,
  exchangeFirebaseToken,
  firebaseEmailLogin,
  firebaseEmailSignup,
  firebaseErrorMessage,
  firebaseSignOut,
  googleIdToken,
  googleSignOutAll,
} from '../../lib/firebase';

type NotifPrefs = { win: boolean; outbid: boolean; giveaway: boolean; reminders: boolean };

function Row({
  k,
  icon,
  title,
  sub,
  onNav,
  open,
  onToggle,
  children,
}: {
  k: string;
  icon: string;
  title: string;
  sub?: string;
  onNav?: () => void;
  open: boolean;
  onToggle: () => void;
  children?: ReactNode;
}) {
  return (
    <View style={styles.rowWrap}>
      <Pressable style={styles.row} onPress={() => (onNav ? onNav() : onToggle())}>
        <Text style={styles.rowIcon}>{icon}</Text>
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={styles.rowTitle}>{title}</Text>
          {sub ? <Text style={styles.rowSub}>{sub}</Text> : null}
        </View>
        <Text style={styles.rowChev}>{onNav ? '›' : open ? '⌄' : '›'}</Text>
      </Pressable>
      {!onNav && open ? <View style={styles.panel}>{children}</View> : null}
    </View>
  );
}

export default function AccountScreen() {
  const insets = useSafeAreaInsets();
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
  const [referralCode, setReferralCode] = useState('');
  const [authError, setAuthError] = useState('');
  const [authNotice, setAuthNotice] = useState('');
  const [busy, setBusy] = useState(false);

  // profile form
  const [profileMsg, setProfileMsg] = useState('');
  const [fullName, setFullName] = useState('');
  const [country, setCountry] = useState('United Kingdom');

  // password form
  const [curPw, setCurPw] = useState('');
  const [newPw, setNewPw] = useState('');
  const [confirmPw, setConfirmPw] = useState('');
  const [pwMsg, setPwMsg] = useState('');
  const [pwErr, setPwErr] = useState('');

  // rows state
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [notif, setNotif] = useState<NotifPrefs>({ win: true, outbid: true, giveaway: true, reminders: false });
  const [boughtCount, setBoughtCount] = useState(0);
  const [soldCount, setSoldCount] = useState(0);
  const [contactText, setContactText] = useState('');
  const [contactMsg, setContactMsg] = useState('');

  // Expo push opt-in ("seller you follow is LIVE")
  const [pushState, setPushState] = useState<string>('');
  const [pushMsg, setPushMsg] = useState('');
  const [pushBusy, setPushBusy] = useState(false);
  const [pushTestBusy, setPushTestBusy] = useState(false);
  const [pushOptOut, setPushOptOut] = useState(false);
  // Persisted ON/OFF choice (survives closing/reopening the app).
  const [pushWanted, setPushWanted] = useState(false);
  const [readiness, setReadiness] = useState<BuyerReadiness>({ hasAddress: null, hasPayment: null });
  const [setupOpen, setSetupOpen] = useState(false);
  const [pushDevices, setPushDevices] = useState<number | null>(null);

  const enablePush = async () => {
    if (!token) return;
    setPushBusy(true);
    setPushMsg('');
    try {
      // 1) Friendly in-app pre-sheet -> 2) Android Allow / Don't allow
      // popup right here in the app. Settings is ONLY the last resort,
      // when Android reports we can never ask again (canAskAgain=false) —
      // never as the first step, and never via a generic Settings hunt:
      // the button deep-links to ShopOn's own notification settings.
      const blockedMsg =
        'Notifications are blocked for ShopOn. Tap Open settings, turn on Notifications, then come back.';
      const offerSettings = () => {
        setPushState('denied');
        setPushMsg(blockedMsg);
        Alert.alert('Notifications are off', blockedMsg, [
          { text: 'Not now', style: 'cancel' },
          {
            text: 'Open settings',
            onPress: () => {
              void markPushSettingsPending().then(() => openAppNotificationSettings());
            },
          },
        ]);
      };
      let info = await getPushPermissionInfo();
      if (info.status === 'unsupported') {
        setPushState('unsupported');
        return;
      }
      if (info.status === 'denied' && !info.canAskAgain) {
        offerSettings();
        return;
      }
      if (info.status !== 'granted') {
        const res = await requestPushPermissionWithPrompt({ force: true });
        info = { status: res.status, canAskAgain: res.canAskAgain };
        if (!res.sheetAccepted) {
          // "Not now" on the pre-sheet: stay off, no system popup shown.
          setPushState(res.status);
          setPushMsg('Notifications stay off for now — you can turn them on any time from here.');
          return;
        }
        if (info.status === 'denied') {
          if (!info.canAskAgain) {
            offerSettings();
          } else {
            // Denied once: Android can ask again later — keep it simple.
            setPushState('denied');
            setPushMsg('Notifications are off — tap Turn on notifications again any time.');
          }
          return;
        }
        if (info.status !== 'granted') {
          setPushState(info.status);
          setPushMsg('Notifications are still off — you can turn them on any time from here.');
          return;
        }
      }
      // Granted (already, or just allowed): register the token below.
      const r = await registerPushToken();
      if (r) {
        await writePushWanted(true);
        setPushOptOut(false);
        setPushWanted(true);
        try { await AsyncStorage.setItem('expo-push-token', r.token); } catch { /* ignore */ }
        await apiJson('/push/tokens', { method: 'POST', body: { token: r.token, platform: r.platform }, token }).catch(() => {});
        setPushState('granted');
        setPushMsg('🔴 On — you will get a notification when a seller you follow goes live.');
        void fetchPushDeviceCount(token).then((n) => { if (n !== null) setPushDevices(n); });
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
      // App-level opt-out: Android cannot revoke the OS permission from
      // code, so remember the choice and stop re-registering the token.
      await writePushWanted(false);
      setPushOptOut(true);
      setPushWanted(false);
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

  // Test push: proves the full outside-app path (phone token -> backend ->
  // Expo/FCM -> this device) without needing a seller to go live.
  const sendPushTest = async () => {
    if (!token || pushTestBusy) return;
    setPushTestBusy(true);
    setPushMsg('');
    try {
      // Re-register the CURRENT device token first (freshness + dedupe),
      // so the test always targets this phone's latest token.
      await syncExpoPushToken(token).catch(() => false);
      const r = await sendTestPush(token);
      if (r.sent > 0) {
        setPushMsg(
          `Test sent to ${r.sent} device${r.sent === 1 ? '' : 's'} — close the app and check it arrives outside ShopOn.`,
        );
      } else if (r.devices > 0) {
        const code = r.receipt_error || r.ticket_error || '';
        if (code === 'DeviceNotRegistered') {
          setPushMsg('Your device registration is stale (DeviceNotRegistered). Turn notifications off and on again on this device, then tap Send test again.');
        } else if (code === 'InvalidCredentials' || code === 'MismatchSenderId') {
          setPushMsg(`Push was rejected (${code}). The FCM key in Expo/EAS needs fixing — see the setup steps shared with you.`);
        } else if (code) {
          setPushMsg(`Your device is registered, but the test was not accepted (${code}). Try turning notifications off and on again on this device.`);
        } else {
          setPushMsg('Your device is registered, but the test was not accepted — try turning notifications off and on again on this device.');
        }
      } else {
        setPushMsg('No device is registered for push yet — tap “Turn on notifications” on this device first.');
      }
      void fetchPushDeviceCount(token).then((n) => { if (n !== null) setPushDevices(n); });
    } catch {
      setPushMsg('Could not send a test right now — check your connection and try again.');
    } finally {
      setPushTestBusy(false);
    }
  };

  useEffect(() => {
    (async () => {
      try {
        const n = await AsyncStorage.getItem('expo-notif-prefs');
        if (n) setNotif({ win: true, outbid: true, giveaway: true, reminders: false, ...(JSON.parse(n) as Partial<NotifPrefs>) });
      } catch {
        // defaults stand
      }
      // Restore the persisted push ON/OFF choice immediately (device-local,
      // no network) so reopening the app never flips it back to off.
      try {
        setPushOptOut((await AsyncStorage.getItem('expo-push-optout').catch(() => null)) === '1');
        setPushWanted(await readPushWanted());
        setPushState(await pushPermissionStatus());
      } catch {
        // defaults stand
      }
    })();
  }, []);

  // Returning from Settings (or background) while on this screen:
  // re-check permission, consume any pending-settings intent (which
  // registers the token), and refresh the device-count line — the
  // "Push notifications: On (1 device)" line updates with no
  // logout/login or app restart.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      if (state !== 'active') return;
      void (async () => {
        const t = await loadSession().then(({ token: tok }) => tok).catch(() => null);
        if (t) await consumePushSettingsPending(t).catch(() => false);
        setPushOptOut((await AsyncStorage.getItem('expo-push-optout').catch(() => null)) === '1');
        setPushWanted(await readPushWanted());
        setPushState(await pushPermissionStatus());
        if (t) void fetchPushDeviceCount(t).then((n) => { if (n !== null) setPushDevices(n); });
      })();
    });
    return () => sub.remove();
  }, []);

  useFocusEffect(
    useCallback(() => {
      loadSession().then(async ({ user: u, token: t }) => {
        setUser(u);
        setToken(t);
        setLoading(false);
        if (u && t) {
          // Push state comes from device-local storage only — never gated
          // on the /auth/me network call (a slow backend must not flip
          // the toggle off after the app is reopened).
          // Returned from Settings with permission granted? Consume the
          // pending intent first (marks wanted + registers), then refresh
          // the Account line below — no logout/login or restart needed.
          await consumePushSettingsPending(t).catch(() => false);
          setPushOptOut((await AsyncStorage.getItem('expo-push-optout').catch(() => null)) === '1');
          setPushWanted(await readPushWanted());
          setPushState(await pushPermissionStatus());
          void syncExpoPushToken(t);
          void fetchPushDeviceCount(t).then(setPushDevices);
          if (u.role !== 'seller') {
            void fetchBuyerReadiness(t).then(setReadiness).catch(() => {});
          } else {
            setReadiness({ hasAddress: null, hasPayment: null });
          }
          try {
            const me = await apiJson<User>('/auth/me', { token: t });
            setUser(me);
            setFullName(me.full_name || me.username);
            setCountry(me.country || 'United Kingdom');
            try {
              const orders = await apiJson<OrderRaw[]>('/orders', { token: t });
              setBoughtCount(orders.filter((o) => o.buyer_id === me.id).length);
              setSoldCount(orders.filter((o) => o.seller_id === me.id).length);
            } catch {
              // counts are best-effort
            }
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
          // Create-only sign-up: check our own account book first (covers
          // accounts created through Google or before Firebase), then create
          // the Firebase account and sign straight back out.
          if (await backendAccountExists(email)) {
            setAuthError('An account with this email already exists — please log in instead.');
            setBusy(false);
            return;
          }
          const idToken = await firebaseEmailSignup(email, password);
          await exchangeFirebaseToken(idToken, {
            role,
            full_name: name.trim(),
            country: 'United Kingdom',
            referral_code: referralCode.trim(),
            create_only: true,
          });
          await firebaseSignOut();
          setMode('login');
          setPassword('');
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
              ? { email, username, full_name: name.trim(), password, role, country: 'United Kingdom', referral_code: referralCode.trim() }
              : { email, password },
        },
      );
      if (mode === 'signup') {
        // Create-only signup: account exists now, but do not log in here —
        // send the user to Log in to type their credentials.
        setMode('login');
        setPassword('');
        setAuthNotice('Account created — now log in.');
        return;
      }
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
      if (mode === 'signup') {
        // Create-only sign-up: the backend links/creates the account with
        // create_only so an existing account returns 409 ("already exists").
        // Always sign back out of Google/Firebase afterwards.
        try {
          await exchangeFirebaseToken(idToken, {
            role,
            full_name: name.trim(),
            referral_code: referralCode.trim(),
            create_only: true,
          });
        } finally {
          await googleSignOutAll();
        }
        // Create-only signup (same as email): account created, then send
        // the user to Log in — they can log in by typing email/password
        // or by tapping Continue with Google again there.
        try {
          const payload = JSON.parse(
            (globalThis as { atob?: (s: string) => string }).atob?.(
              idToken.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'),
            ) || '{}',
          ) as { email?: string; name?: string };
          if (payload.email) setEmail(payload.email);
          if (payload.name && !name.trim()) setName(payload.name);
        } catch {
          // prefill is best-effort only
        }
        setMode('login');
        setPassword('');
        setAuthNotice('Account created — now log in with Google or email.');
        return;
      }
      const data = await exchangeFirebaseToken(idToken, { role: 'buyer', full_name: '', referral_code: '' });
      await applySession(data);
    } catch (e) {
      setAuthError(firebaseErrorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const saveProfile = async () => {
    if (!token) return;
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
      setProfileMsg(e instanceof Error ? e.message : 'Could not save profile');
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

  const toggleNotif = async (k: keyof NotifPrefs) => {
    const next = { ...notif, [k]: !notif[k] };
    setNotif(next);
    try {
      await AsyncStorage.setItem('expo-notif-prefs', JSON.stringify(next));
    } catch {
      // ignore
    }
  };

  const sendContact = async () => {
    if (!contactText.trim()) return;
    try {
      const raw = await AsyncStorage.getItem('expo-contacts');
      const arr = raw ? JSON.parse(raw) : [];
      arr.push({ text: contactText.trim(), at: new Date().toISOString() });
      await AsyncStorage.setItem('expo-contacts', JSON.stringify(arr));
      setContactText('');
      setContactMsg('Message sent — our team will review it.');
    } catch {
      setContactMsg('Could not send — try again.');
    }
  };

  const logout = async () => {
    // Unregister this device's push token FIRST (needs the live auth token)
    // so the signed-out account stops sending go-live pushes to this phone.
    // The user's push ON/OFF choice stays saved for their next sign-in.
    await unregisterPushDevice(token).catch(() => {});
    await googleSignOutAll().catch(() => {});
    await clearSession();
    setPushDevices(null);
    setPushMsg('');
    setUser(null);
    setToken(null);
    setOpenKey(null);
    // Clear the login/signup form so typed credentials never linger for the
    // next person on this device.
    setEmail('');
    setPassword('');
    setName('');
    setRole('buyer');
    setAgeOk(false);
    setReferralCode('');
    setMode('signup');
    setAuthError('');
    setAuthNotice('');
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
      <ScrollView contentContainerStyle={[styles.content, { paddingBottom: TAB_BAR_BASE_HEIGHT + insets.bottom + 40 }]} keyboardShouldPersistTaps="handled" keyboardDismissMode="none">
        <Text style={styles.h}>Join ShopOn!</Text>
        <View style={styles.tabs}>
          <Pressable onPress={() => { setMode('signup'); setAuthError(''); setAuthNotice(''); }} style={[styles.tab, mode === 'signup' && styles.tabActive]}>
            <Text style={[styles.tabText, mode === 'signup' && styles.tabTextActive]}>Sign up</Text>
          </Pressable>
          <Pressable onPress={() => { setMode('login'); setAuthError(''); setAuthNotice(''); }} style={[styles.tab, mode === 'login' && styles.tabActive]}>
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
        {mode === 'signup' ? (
          <TextInput style={styles.input} value={referralCode} onChangeText={setReferralCode} placeholder="Referral code (optional)" placeholderTextColor={C.muted} autoCapitalize="none" autoCorrect={false} />
        ) : null}
        {/* Shown on both Sign up and Log in tabs. If the Google client ID
            env is not set yet, tapping shows a clear setup message. */}
        <Pressable style={styles.googleBtn} onPress={googleLogin} disabled={busy}>
          <Text style={styles.googleBtnText}>G  Continue with Google</Text>
        </Pressable>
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
    <ScrollView contentContainerStyle={[styles.content, { paddingBottom: TAB_BAR_BASE_HEIGHT + insets.bottom + 40 }]} keyboardShouldPersistTaps="handled" keyboardDismissMode="none">
      <View style={styles.acctHead}>
        <View style={styles.avatarLg}>
          <Text style={styles.avatarText}>{(fullName || user.full_name || 'U').slice(0, 1).toLowerCase()}</Text>
        </View>
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={styles.name}>{fullName || user.full_name || user.username}</Text>
          <Text style={styles.muted}>
            @{user.username}
            {user.created_at ? ` · Member since ${new Date(user.created_at).toLocaleDateString('en-GB')}` : ''}
          </Text>
          <Text style={styles.rolePill}>{user.is_admin ? 'Admin' : user.role === 'seller' ? 'Seller' : 'Buyer'}</Text>
        </View>
        <Pressable
          style={styles.viewProfileBtn}
          onPress={() =>
            router.push({
              pathname: '/shop/[sellerId]',
              params: { sellerId: String(user.id), name: fullName || user.full_name || user.username, username: user.username },
            } as Href)
          }
        >
          <Text style={styles.viewProfileText}>View Profile</Text>
        </Pressable>
      </View>

      {user.is_admin ? (
        <Pressable style={styles.adminBtn} onPress={() => router.push('/admin' as Href)}>
          <Text style={styles.adminBtnText}>🛡️ Admin Console</Text>
        </Pressable>
      ) : null}

      {user.role !== 'seller' ? (
        <BuyerSetupBanner readiness={readiness} onPress={() => setSetupOpen(true)} />
      ) : null}

      <BuyerSetupSheet
        visible={setupOpen}
        readiness={readiness}
        onClose={() => setSetupOpen(false)}
        onReady={() => setReadiness({ hasAddress: true, hasPayment: true })}
      />

      <Text style={styles.sectionH}>Account</Text>

      <Row k="health" open={openKey === 'health'} onToggle={() => setOpenKey(openKey === 'health' ? null : 'health')} icon="🛡️" title="Account Health" sub={`${boughtCount} bought · ${soldCount} sold`}>
        <Text style={styles.muted}>
          {boughtCount > 0 || soldCount > 0
            ? `You have bought ${boughtCount} item${boughtCount === 1 ? '' : 's'} and sold ${soldCount}. Keep it up — orders you win are charged to your saved card automatically.`
            : 'No orders yet. Win a lot in a live show (or host one) and your activity will show up here.'}
        </Text>
      </Row>

      <Row k="addresses" open={openKey === 'addresses'} onToggle={() => setOpenKey(openKey === 'addresses' ? null : 'addresses')} icon="📍" title="Addresses" sub="Delivery & return addresses" onNav={() => router.push('/addresses' as Href)} />

      <Row k="payship" open={openKey === 'payship'} onToggle={() => setOpenKey(openKey === 'payship' ? null : 'payship')} icon="💳" title="Payments & Shipping">
        <PaymentMethods token={token} />
      </Row>

      <Row k="messages" open={openKey === 'messages'} onToggle={() => setOpenKey(openKey === 'messages' ? null : 'messages')} icon="💬" title="Messages" sub="Conversations with sellers and buyers" onNav={() => router.push('/inbox' as Href)} />

      <Row k="push" open={openKey === 'push'} onToggle={() => setOpenKey(openKey === 'push' ? null : 'push')} icon="🔴" title="Live notifications" sub="Seller-you-follow-is-live push alerts">
        <Text style={styles.muted}>Get a push notification when a seller you follow goes live — even with the app closed.</Text>
        {pushState === 'unsupported' ? (
          <Text style={styles.muted}>Push works in the installed app build (EAS development/preview/production) on a real device — not in Expo Go or a simulator.</Text>
        ) : null}
        {pushState === 'denied' ? (
          <Text style={styles.muted}>Notifications are blocked in your device settings — allow them for this app to turn alerts on.</Text>
        ) : null}
        {pushState === 'granted' && !pushOptOut && pushWanted ? (
          <>
            <Pressable style={styles.googleBtn} onPress={sendPushTest} disabled={pushTestBusy || pushBusy}>
              <Text style={styles.googleBtnText}>{pushTestBusy ? 'Sending test…' : 'Send test notification'}</Text>
            </Pressable>
            <Pressable style={styles.primaryBtn} onPress={disablePush} disabled={pushBusy}>
              <Text style={styles.primaryText}>{pushBusy ? 'Turning off…' : 'Turn off on this device'}</Text>
            </Pressable>
          </>
        ) : pushState !== 'unsupported' ? (
          <Pressable style={styles.primaryBtn} onPress={enablePush} disabled={pushBusy}>
            <Text style={styles.primaryText}>{pushBusy ? 'Turning on…' : 'Turn on notifications'}</Text>
          </Pressable>
        ) : null}
        {pushMsg ? <Text style={styles.ok}>{pushMsg}</Text> : null}
        {pushState === 'granted' && pushDevices !== null ? (
          <Text style={styles.muted}>
            Push notifications: On ({pushDevices} device{pushDevices === 1 ? '' : 's'} registered)
          </Text>
        ) : null}
      </Row>

      <Row k="notifications" open={openKey === 'notifications'} onToggle={() => setOpenKey(openKey === 'notifications' ? null : 'notifications')} icon="🔔" title="Notifications">
        {(
          [
            ['win', 'When I win an auction'],
            ['outbid', 'When I am outbid'],
            ['giveaway', 'Giveaway results'],
            ['reminders', 'Show reminders & bookmarks'],
          ] as [keyof NotifPrefs, string][]
        ).map(([k, label]) => (
          <View key={k} style={styles.toggleRow}>
            <Text style={styles.toggleLabel}>{label}</Text>
            <Switch value={notif[k]} onValueChange={() => void toggleNotif(k)} trackColor={{ true: C.text }} />
          </View>
        ))}
        <Text style={styles.muted}>Preferences are saved on this device.</Text>
      </Row>

      <Row k="referrals" open={openKey === 'referrals'} onToggle={() => setOpenKey(openKey === 'referrals' ? null : 'referrals')} icon="🎁" title="Referrals & Rewards" sub="Invite friends, earn credits" onNav={() => router.push('/referrals' as Href)} />

      <Row k="controls" open={openKey === 'controls'} onToggle={() => setOpenKey(openKey === 'controls' ? null : 'controls')} icon="👤⚙️" title="Account Controls">
        <Text style={styles.label}>Full name</Text>
        <TextInput style={styles.input} value={fullName} onChangeText={setFullName} />
        <DropdownField label="Country" value={country} options={COUNTRIES} onChange={setCountry} placeholder="Select country" />
        <Text style={styles.label}>Email</Text>
        <TextInput style={[styles.input, styles.disabled]} value={user.email} editable={false} />
        <Pressable style={styles.primaryBtn} onPress={saveProfile}>
          <Text style={styles.primaryText}>Save changes</Text>
        </Pressable>
        {profileMsg ? <Text style={styles.ok}>{profileMsg}</Text> : null}
      </Row>

      <Row k="password" open={openKey === 'password'} onToggle={() => setOpenKey(openKey === 'password' ? null : 'password')} icon="🔑" title="Change password">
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
      </Row>

      <Text style={styles.sectionH}>Help &amp; Legal</Text>

      <Row k="contact" open={openKey === 'contact'} onToggle={() => setOpenKey(openKey === 'contact' ? null : 'contact')} icon="💬" title="Contact Us">
        <TextInput
          style={[styles.input, styles.multiline]}
          value={contactText}
          onChangeText={setContactText}
          placeholder="How can we help?"
          placeholderTextColor={C.muted}
          multiline
        />
        {contactMsg ? <Text style={styles.ok}>{contactMsg}</Text> : null}
        <Pressable style={styles.primaryBtn} onPress={sendContact} disabled={!contactText.trim()}>
          <Text style={styles.primaryText}>Send message</Text>
        </Pressable>
      </Row>

      <Row k="privacy" open={openKey === 'privacy'} onToggle={() => setOpenKey(openKey === 'privacy' ? null : 'privacy')} icon="🔒" title="Privacy Policy">
        <Text style={styles.muted}>
          We collect your account details, listings, bids, orders, messages and device push tokens only to run the marketplace. We never sell your personal data. You can request a copy or deletion of your data by contacting us from this page in the web app. Push tokens are stored only to send “seller is LIVE” alerts for sellers you follow.
        </Text>
      </Row>

      <Pressable style={styles.logoutBtn} onPress={logout}>
        <Text style={styles.logoutText}>↩ Sign out</Text>
      </Pressable>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  center: { flex: 1, backgroundColor: C.bg, alignItems: 'center', justifyContent: 'center' },
  content: { padding: 16, backgroundColor: C.bg, flexGrow: 1, paddingBottom: 40 },
  h: { color: C.text, fontSize: 22, fontWeight: '800' },
  sectionH: { color: C.text, fontSize: 17, fontWeight: '800', marginTop: 20, marginBottom: 6 },
  tabs: { flexDirection: 'row', borderBottomColor: C.border, borderBottomWidth: 1 },
  tab: { paddingVertical: 10, paddingHorizontal: 14, borderBottomWidth: 2.5, borderBottomColor: 'transparent' },
  tabActive: { borderBottomColor: C.text },
  tabText: { color: C.muted, fontWeight: '700' },
  tabTextActive: { color: C.text },
  label: { color: C.text, fontWeight: '700', marginTop: 8 },
  input: {
    backgroundColor: C.input, borderColor: C.border, borderWidth: 1.5,
    borderRadius: 12, paddingHorizontal: 14, paddingVertical: 11, color: C.text, marginTop: 4,
  },
  multiline: { minHeight: 76, textAlignVertical: 'top' },
  disabled: { opacity: 0.55 },
  row2: { flexDirection: 'row', gap: 10, marginTop: 10 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 4 },
  chip: { backgroundColor: C.input, borderRadius: 999, paddingHorizontal: 14, paddingVertical: 9 },
  chipActive: { backgroundColor: C.text },
  chipText: { color: '#333333', fontWeight: '700', fontSize: 13 },
  chipTextActive: { color: '#fff' },
  checkRow: { flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 10 },
  checkbox: { color: C.text, fontSize: 20 },
  checkText: { color: C.text, fontWeight: '600' },
  error: { color: '#b91c1c', backgroundColor: '#fef2f2', borderRadius: 10, padding: 9 },
  ok: { color: C.green, fontWeight: '700', marginTop: 8 },
  addrSugWrap: { borderWidth: 1, borderColor: C.border, borderRadius: 12, overflow: 'hidden', marginBottom: 8 },
  addrSugItem: { paddingHorizontal: 12, paddingVertical: 10, backgroundColor: '#ffffff', borderBottomWidth: 1, borderBottomColor: C.border },
  addrSugText: { color: C.text, fontSize: 14 },
  primaryBtn: { backgroundColor: C.yellow, borderRadius: 999, paddingVertical: 13, alignItems: 'center', marginTop: 10 },
  primaryText: { color: C.onYellow, fontWeight: '800', fontSize: 16 },
  muted: { color: C.muted, lineHeight: 20 },
  googleBtn: { borderWidth: 1.5, borderColor: C.text, borderRadius: 999, paddingVertical: 13, alignItems: 'center', marginTop: 12, backgroundColor: '#ffffff' },
  googleBtnText: { color: C.text, fontWeight: '800', fontSize: 15 },
  adminBtn: { backgroundColor: C.yellow, borderRadius: 16, paddingVertical: 16, alignItems: 'center', marginTop: 14 },
  adminBtnText: { color: C.onYellow, fontWeight: '900', fontSize: 16 },
  acctHead: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  avatarLg: {
    width: 58, height: 58, borderRadius: 29,
    backgroundColor: C.text, alignItems: 'center', justifyContent: 'center',
  },
  avatarText: { color: C.yellow, fontWeight: '900', fontSize: 22 },
  name: { color: C.text, fontSize: 17, fontWeight: '800' },
  rolePill: {
    alignSelf: 'flex-start', marginTop: 4,
    backgroundColor: C.yellow, color: '#000', fontSize: 11, fontWeight: '800',
    borderRadius: 999, paddingHorizontal: 9, paddingVertical: 2, overflow: 'hidden',
  },
  viewProfileBtn: { borderWidth: 1.5, borderColor: '#d9d9d9', borderRadius: 999, paddingHorizontal: 14, paddingVertical: 8 },
  viewProfileText: { color: C.text, fontWeight: '700', fontSize: 13 },
  rowWrap: { borderBottomWidth: 1, borderBottomColor: C.border },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 14 },
  rowIcon: { fontSize: 20, width: 30, textAlign: 'center' },
  rowTitle: { color: C.text, fontWeight: '700', fontSize: 16 },
  rowSub: { color: C.muted, fontSize: 12, marginTop: 1 },
  rowChev: { color: C.muted, fontSize: 20, fontWeight: '800' },
  panel: { paddingBottom: 16, paddingLeft: 42, gap: 8 },
  toggleRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingVertical: 9 },
  toggleLabel: { color: C.text, fontWeight: '600', flex: 1, paddingRight: 12 },
  logoutBtn: { marginTop: 26, alignItems: 'center', paddingVertical: 12 },
  logoutText: { color: '#b91c1c', fontWeight: '800' },
});

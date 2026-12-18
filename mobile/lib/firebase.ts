import AsyncStorage from '@react-native-async-storage/async-storage';
import { getApps, initializeApp, type FirebaseApp } from 'firebase/app';
import {
  GoogleAuthProvider,
  createUserWithEmailAndPassword,
  getAuth,
  initializeAuth,
  signInWithEmailAndPassword,
  signInWithCredential,
  signInWithPopup,
  signOut,
  type Auth,
} from 'firebase/auth';
import * as AuthSession from 'expo-auth-session';
import { Platform } from 'react-native';

import { User, apiJson } from './api';

/**
 * Firebase Auth for the Expo app (email/password + Google), mirroring
 * the web app: Firebase checks the credential, the backend verifies
 * the ID token at POST /auth/firebase and issues our session JWT, so
 * roles/admin/suspend stay authoritative in our database.
 *
 * Config comes from EXPO_PUBLIC_FIREBASE_* (set in eas.json build
 * profiles; the values are the project's public web config). When not
 * configured, FIREBASE_CONFIGURED is false and the app uses the
 * backend email login exactly as before.
 */
const config = {
  apiKey: (process.env.EXPO_PUBLIC_FIREBASE_API_KEY || '').trim(),
  authDomain: (process.env.EXPO_PUBLIC_FIREBASE_AUTH_DOMAIN || '').trim(),
  projectId: (process.env.EXPO_PUBLIC_FIREBASE_PROJECT_ID || '').trim(),
  appId: (process.env.EXPO_PUBLIC_FIREBASE_APP_ID || '').trim(),
};

export const FIREBASE_CONFIGURED = Boolean(config.apiKey && config.projectId && config.appId);

/** Google Web OAuth client ID (EXPO_PUBLIC_GOOGLE_CLIENT_ID). The
 *  Google button only appears when this is set (EAS env). */
export const GOOGLE_WEB_CLIENT_ID = (process.env.EXPO_PUBLIC_GOOGLE_CLIENT_ID || '').trim();

let app: FirebaseApp | null = null;
let auth: Auth | null = null;

function ensureAuth(): Auth {
  if (!FIREBASE_CONFIGURED) throw new Error('Firebase is not configured');
  if (!app) app = getApps()[0] ?? initializeApp(config);
  if (!auth) {
    if (Platform.OS === 'web') {
      // Web must use the standard web auth (default persistence) —
      // RN persistence breaks popup sign-in (auth/argument-error).
      auth = getAuth(app);
    } else {
      try {
        // The RN entry of firebase/auth exports getReactNativePersistence
        // at runtime (the web types used by tsc don't declare it).
        let persistence: unknown;
        try {
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          const rnAuth = require('firebase/auth') as { getReactNativePersistence?: (s: typeof AsyncStorage) => unknown };
          persistence = rnAuth.getReactNativePersistence?.(AsyncStorage);
        } catch {
          persistence = undefined;
        }
        auth = initializeAuth(app, persistence ? { persistence: persistence as never } : undefined);
      } catch {
        auth = getAuth(app);
      }
    }
  }
  return auth;
}

export async function firebaseEmailLogin(email: string, password: string): Promise<string> {
  const cred = await signInWithEmailAndPassword(ensureAuth(), email.trim().toLowerCase(), password);
  return cred.user.getIdToken();
}

export async function firebaseEmailSignup(email: string, password: string): Promise<string> {
  const cred = await createUserWithEmailAndPassword(ensureAuth(), email.trim().toLowerCase(), password);
  return cred.user.getIdToken();
}

export async function firebaseSignOut(): Promise<void> {
  if (!FIREBASE_CONFIGURED || !auth) return;
  await signOut(auth).catch(() => {});
}

/** Exchange a verified Firebase ID token for our backend session JWT. */
export async function exchangeFirebaseToken(
  idToken: string,
  profile?: { role?: 'buyer' | 'seller'; full_name?: string; country?: string; referral_code?: string; create_only?: boolean },
): Promise<{ access_token: string; user: User }> {
  return apiJson<{ access_token: string; user: User }>('/auth/firebase', {
    method: 'POST',
    body: {
      id_token: idToken,
      role: profile?.role || 'buyer',
      full_name: profile?.full_name || '',
      country: profile?.country || '',
      referral_code: profile?.referral_code || '',
      create_only: !!profile?.create_only,
    },
  });
}

/** Whether an account already exists for this email (sign-up check). */
export async function backendAccountExists(email: string): Promise<boolean> {
  const res = await apiJson<{ exists: boolean }>('/auth/check-email', {
    method: 'POST',
    body: { email: email.trim().toLowerCase() },
  });
  return !!res.exists;
}

/**
 * Google sign-in via the OAuth implicit flow: returns a Google ID
 * token to exchange at /auth/firebase (which links by uid/email).
 * Requires EXPO_PUBLIC_GOOGLE_CLIENT_ID (Web OAuth client).
 */
const GOOGLE_FALLBACK_WEB_CLIENT_ID =
  '34789583983-v2uns2u5hq1n3vh875839buplk9l9f4m.apps.googleusercontent.com';

type GoogleSigninModule = {
  configure: (o: { webClientId: string }) => void;
  hasPlayServices: (o?: { showPlayServicesUpdateDialog?: boolean }) => Promise<boolean>;
  signIn: () => Promise<{ data?: { idToken?: string | null } | null } & Record<string, unknown>>;
  signOut: () => Promise<unknown>;
};

let googleConfigured = false;

function loadGoogleSignin(): GoogleSigninModule | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return (require('@react-native-google-signin/google-signin') as { GoogleSignin: GoogleSigninModule }).GoogleSignin;
  } catch {
    return null;
  }
}

/** Sign out of both the native Google session and Firebase Auth. */
export async function googleSignOutAll(): Promise<void> {
  try {
    await loadGoogleSignin()?.signOut();
  } catch {
    // native module unavailable (web) — Firebase sign-out below covers it
  }
  await firebaseSignOut();
}

export async function googleIdToken(): Promise<string> {
  // Web: Firebase popup (no OAuth client ID needed — Firebase handles it).
  if (Platform.OS === 'web' && FIREBASE_CONFIGURED) {
    const cred = await signInWithPopup(ensureAuth(), new GoogleAuthProvider());
    return cred.user.getIdToken();
  }
  // Native (Android/iOS): GoogleSignin SDK -> Firebase credential.
  const gs = loadGoogleSignin();
  if (gs) {
    if (!googleConfigured) {
      gs.configure({ webClientId: GOOGLE_WEB_CLIENT_ID || GOOGLE_FALLBACK_WEB_CLIENT_ID });
      googleConfigured = true;
    }
    await gs.hasPlayServices({ showPlayServicesUpdateDialog: true });
    const resp = (await gs.signIn()) as { data?: { idToken?: string | null } | null; idToken?: string };
    const googleToken = resp.data?.idToken || resp.idToken;
    if (!googleToken) throw new Error('Google sign-in was cancelled.');
    if (FIREBASE_CONFIGURED) {
      const cred = await signInWithCredential(ensureAuth(), GoogleAuthProvider.credential(googleToken));
      return cred.user.getIdToken();
    }
    return googleToken;
  }
  if (!GOOGLE_WEB_CLIENT_ID) throw new Error('Google sign-in is not configured yet.');
  const redirectUri = AuthSession.makeRedirectUri({ scheme: 'whatnotclone' });
  const nonce = Math.random().toString(36).slice(2) + Date.now().toString(36);
  const request = new AuthSession.AuthRequest({
    clientId: GOOGLE_WEB_CLIENT_ID,
    redirectUri,
    responseType: AuthSession.ResponseType.IdToken,
    scopes: ['openid', 'email', 'profile'],
    extraParams: { prompt: 'select_account', nonce },
  });
  const result = await request.promptAsync({
    authorizationEndpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
  });
  if (result.type !== 'success') throw new Error('Google sign-in was cancelled.');
  const idToken = (result.params as Record<string, string> | undefined)?.id_token;
  if (!idToken) throw new Error('Google did not return an ID token — try again.');
  return idToken;
}

/** Friendly message for Firebase auth errors (mirrors the web app). */
export function firebaseErrorMessage(err: unknown): string {
  const code = (err as { code?: string })?.code || '';
  switch (code) {
    case 'auth/invalid-email': return 'Please enter a valid email address.';
    case 'auth/wrong-password':
    case 'auth/invalid-credential':
    case 'auth/user-not-found':
      return 'Invalid email or password.';
    case 'auth/email-already-in-use': return 'An account with this email already exists — please log in instead.';
    case 'auth/account-exists-with-different-credential':
      return 'An account with this email already exists — please log in using your original sign-in method.';
    case 'auth/weak-password': return 'Password should be at least 8 characters.';
    case 'auth/network-request-failed': return 'Network problem reaching Firebase — check your connection and try again.';
    case 'auth/too-many-requests': return 'Too many attempts — please wait a minute and try again.';
    case 'auth/operation-not-allowed': return 'This sign-in method is not enabled yet (enable it in Firebase Authentication).';
    default:
      if (err instanceof Error && err.message) return err.message;
      return 'Sign-in failed — please try again.';
  }
}

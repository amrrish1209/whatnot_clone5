import { getApps, initializeApp, type FirebaseApp } from 'firebase/app';
import {
  createUserWithEmailAndPassword,
  EmailAuthProvider,
  getAuth,
  getRedirectResult,
  GoogleAuthProvider,
  linkWithCredential,
  reauthenticateWithCredential,
  sendEmailVerification,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  signInWithPopup,
  signInWithRedirect,
  signOut,
  updatePassword,
  type Auth,
} from 'firebase/auth';

/**
 * Firebase Auth (email/password + Google provider).
 *
 * Config comes from VITE_FIREBASE_* at build time. These values are the
 * public web config of the Firebase project (not secrets) — the backend
 * still verifies every ID token server-side (see POST /auth/firebase)
 * and issues our own session JWT, so roles/admin/suspend stay ours.
 *
 * When the config is absent, FIREBASE_CONFIGURED is false and the app
 * falls back to the built-in backend email login / Google GIS button,
 * so the demo never breaks before the Firebase project is connected.
 */
const config = {
  apiKey: (import.meta.env.VITE_FIREBASE_API_KEY || '').trim(),
  authDomain: (import.meta.env.VITE_FIREBASE_AUTH_DOMAIN || '').trim(),
  projectId: (import.meta.env.VITE_FIREBASE_PROJECT_ID || '').trim(),
  appId: (import.meta.env.VITE_FIREBASE_APP_ID || '').trim(),
};

export const FIREBASE_CONFIGURED = Boolean(config.apiKey && config.projectId && config.appId);

let app: FirebaseApp | null = null;
let auth: Auth | null = null;

function ensureAuth(): Auth {
  if (!FIREBASE_CONFIGURED) throw new Error('Firebase is not configured');
  if (!app) app = getApps()[0] ?? initializeApp(config);
  if (!auth) auth = getAuth(app);
  return auth;
}

/** Email + password sign-in. Returns the Firebase ID token to exchange. */
export async function firebaseEmailLogin(email: string, password: string): Promise<string> {
  const cred = await signInWithEmailAndPassword(ensureAuth(), email, password);
  return cred.user.getIdToken();
}

/** Email + password sign-up. Sends a verification email (non-blocking). */
export async function firebaseEmailSignup(email: string, password: string): Promise<string> {
  const cred = await createUserWithEmailAndPassword(ensureAuth(), email, password);
  void sendEmailVerification(cred.user).catch(() => { /* verification is optional in the demo */ });
  return cred.user.getIdToken();
}

/**
 * Google sign-in via Firebase. Popup first; if the popup is blocked we
 * fall back to a full-page redirect (handled on return by
 * firebaseRedirectIdToken). Throws Error('__redirecting__') in that case.
 */
export async function firebaseGoogleLogin(): Promise<string> {
  const a = ensureAuth();
  const provider = new GoogleAuthProvider();
  try {
    const cred = await signInWithPopup(a, provider);
    return cred.user.getIdToken();
  } catch (err) {
    const code = (err as { code?: string })?.code || '';
    if (code === 'auth/popup-blocked' || code === 'auth/cancelled-popup-request' || code === 'auth/operation-not-supported-in-this-environment') {
      await signInWithRedirect(a, provider);
      throw new Error('__redirecting__');
    }
    throw err;
  }
}

/** After a redirect sign-in, resolve the pending result to an ID token. */
export async function firebaseRedirectIdToken(): Promise<string | null> {
  if (!FIREBASE_CONFIGURED) return null;
  try {
    const result = await getRedirectResult(ensureAuth());
    return result?.user ? result.user.getIdToken() : null;
  } catch {
    return null;
  }
}

/**
 * Provider ids of the current Firebase user (e.g. ["google.com"],
 * ["password"]), or null when Firebase is not configured / nobody is
 * signed in through Firebase (backend-fallback sessions).
 */
export async function firebaseProviders(): Promise<string[] | null> {
  if (!FIREBASE_CONFIGURED) return null;
  const user = ensureAuth().currentUser;
  if (!user) return null;
  return user.providerData.map((p) => p.providerId);
}

/**
 * Link an email+password credential to the current (e.g. Google-only)
 * Firebase account, so email/password sign-in works afterwards.
 */
export async function firebaseLinkPassword(password: string): Promise<void> {
  const user = ensureAuth().currentUser;
  if (!user?.email) throw new Error('No Firebase session to link a password to — sign in with Google first.');
  const credential = EmailAuthProvider.credential(user.email, password);
  await linkWithCredential(user, credential);
}

/** Change the password of a Firebase email/password account (reauth first). */
export async function firebaseChangePassword(currentPassword: string, newPassword: string): Promise<void> {
  const user = ensureAuth().currentUser;
  if (!user?.email) throw new Error('No Firebase session — sign in with your email and password first.');
  await reauthenticateWithCredential(user, EmailAuthProvider.credential(user.email, currentPassword));
  await updatePassword(user, newPassword);
}

/** Send the Firebase password-reset email. */
export async function firebaseResetPassword(email: string): Promise<void> {
  await sendPasswordResetEmail(ensureAuth(), email);
}

/** Current Firebase ID token if a Firebase session exists (for restore). */
export async function firebaseCurrentIdToken(): Promise<string | null> {
  if (!FIREBASE_CONFIGURED) return null;
  const user = ensureAuth().currentUser;
  if (!user) return null;
  try {
    return await user.getIdToken();
  } catch {
    return null;
  }
}

/** Sign out of Firebase (call alongside clearing our own session). */
export async function firebaseSignOutUser(): Promise<void> {
  if (!FIREBASE_CONFIGURED || !auth) return;
  await signOut(auth);
}

/* ------------------------------ Web Push (FCM) ------------------------------ */
/** VAPID public key (Firebase Console -> Project settings -> Cloud
 *  Messaging -> Web Push certificates). Public value, safe to commit in
 *  .env.production. Empty until generated -> push UI shows "unconfigured". */
export const FIREBASE_VAPID_KEY = (import.meta.env.VITE_FIREBASE_VAPID_KEY || '').trim();
export const PUSH_WEB_CONFIGURED = FIREBASE_CONFIGURED && Boolean(FIREBASE_VAPID_KEY);

export type PushState = 'granted' | 'denied' | 'default' | 'unsupported' | 'unconfigured';

export function pushPermissionState(): PushState {
  if (!PUSH_WEB_CONFIGURED) return 'unconfigured';
  if (!('serviceWorker' in navigator) || typeof Notification === 'undefined') return 'unsupported';
  return Notification.permission;
}

/**
 * Ask for notification permission (must be called from a user gesture the
 * first time) and return this device's FCM registration token, or null
 * when push is unconfigured/unsupported/denied.
 */
export async function firebasePushToken(): Promise<string | null> {
  if (!PUSH_WEB_CONFIGURED) return null;
  if (!('serviceWorker' in navigator) || typeof Notification === 'undefined') return null;
  if (Notification.permission === 'denied') return null;
  if (Notification.permission === 'default') {
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') return null;
  }
  const { getMessaging, getToken } = await import('firebase/messaging');
  const messaging = getMessaging(ensureAuth().app);
  return getToken(messaging, { vapidKey: FIREBASE_VAPID_KEY });
}

export type ForegroundPush = { title: string; body: string; link?: string };

/** Foreground FCM messages (app open) — background ones are handled by
 *  public/firebase-messaging-sw.js. Returns an unsubscribe function. */
export async function onForegroundPush(cb: (p: ForegroundPush) => void): Promise<(() => void) | null> {
  if (!PUSH_WEB_CONFIGURED || typeof Notification === 'undefined' || Notification.permission !== 'granted') return null;
  const { getMessaging, onMessage } = await import('firebase/messaging');
  const messaging = getMessaging(ensureAuth().app);
  return onMessage(messaging, (payload) => {
    const n = payload.notification || {};
    cb({ title: n.title || 'Seller is LIVE', body: n.body || '', link: payload.data?.link });
  });
}

/** Turn Firebase auth errors into friendly messages for the login modal. */
export function firebaseErrorMessage(err: unknown): string {
  const code = (err as { code?: string })?.code || '';
  switch (code) {
    case 'auth/invalid-email': return 'Please enter a valid email address.';
    case 'auth/user-not-found':
    case 'auth/wrong-password':
    case 'auth/invalid-credential':
      return 'Invalid email or password.';
    case 'auth/email-already-in-use': return 'An account with this email already exists — please log in instead.';
    case 'auth/weak-password': return 'Password should be at least 6 characters.';
    case 'auth/too-many-requests': return 'Too many attempts — please wait a minute and try again.';
    case 'auth/popup-closed-by-user': return 'Google sign-in was cancelled.';
    case 'auth/account-exists-with-different-credential':
      return 'An account with this email already exists — please log in using your original sign-in method.';
    case 'auth/network-request-failed': return 'Network problem reaching Firebase — check your connection and try again.';
    case 'auth/operation-not-allowed':
      return 'This sign-in method is not enabled yet (enable it in Firebase Authentication).';
    default:
      if (err instanceof Error && err.message && err.message !== '__redirecting__') return err.message;
      return 'Sign-in failed — please try again.';
  }
}

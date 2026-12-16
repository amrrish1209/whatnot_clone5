/* Firebase Cloud Messaging background handler (Web Push).
 *
 * The Firebase SDK registers this file at the
 * /firebase-cloud-messaging-push-scope/ scope for background messages,
 * alongside (not instead of) the Workbox PWA service worker. The config
 * below is the project's PUBLIC web config — the same values as
 * .env.production (VITE_FIREBASE_*). Keep them in sync if the Firebase
 * project's web config ever changes.
 */
/* eslint-disable no-undef */
importScripts('https://www.gstatic.com/firebasejs/13.0.0/firebase-app-compat.js');
importScripts('https://www.gstatic.com/firebasejs/13.0.0/firebase-messaging-compat.js');

firebase.initializeApp({
  apiKey: 'AIzaSyCJoZC393LOoN3TRfwuciiX0GqpKf5SxMA',
  authDomain: 'whatnot-clone5.firebaseapp.com',
  projectId: 'whatnot-clone5',
  appId: '1:34789583983:web:472b883ceba829fe06b19a',
});

const messaging = firebase.messaging();

messaging.onBackgroundMessage((payload) => {
  const n = payload.notification || {};
  const link = (payload.data && payload.data.link) || '/?app=1';
  self.registration.showNotification(n.title || 'Seller is LIVE 🔴', {
    body: n.body || '',
    icon: '/pwa-512.png',
    badge: '/pwa-192.png',
    data: { link },
  });
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const link = (event.notification.data && event.notification.data.link) || '/?app=1';
  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      for (const c of list) {
        if ('focus' in c) {
          c.focus();
          if ('navigate' in c) c.navigate(link);
          return undefined;
        }
      }
      return clients.openWindow(link);
    }),
  );
});

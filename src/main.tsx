import React from 'react';
import ReactDOM from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import App from './App';
import './styles.css';
import './whatnot-mobile-theme.css';

// Keep the service worker fresh: check for a new deployment every minute
// and whenever the tab becomes visible again, so returning visitors get
// the latest bundle instead of a stale cached app shell.
registerSW({
  immediate: true,
  onRegisteredSW(_swUrl, registration) {
    if (!registration) return;
    const checkForUpdate = () => {
      registration.update().catch(() => {});
    };
    setInterval(checkForUpdate, 60_000);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') checkForUpdate();
    });
  },
});

// When a new service worker takes control (skipWaiting), reload once so
// this tab switches to the fresh HTML/assets instead of the old shell.
let swRefreshing = false;
navigator.serviceWorker?.addEventListener('controllerchange', () => {
  if (!swRefreshing) {
    swRefreshing = true;
    window.location.reload();
  }
});

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);

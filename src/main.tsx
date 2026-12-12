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

// Deliberately no reload on controllerchange: force-reloading the tab
// when a new service worker takes over made the UI flash (details
// appear -> vanish -> reappear) on every post-deploy open, and could
// interrupt a live room mid-show. The new bundle simply applies on the
// next natural app open; the running session keeps its current shell.

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);

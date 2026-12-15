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
  // Never reload the running page for an update: with registerType
  // 'prompt' the plugin would otherwise fall back to location.reload()
  // when a new SW starts controlling. Provide a no-op so updates simply
  // apply on the next natural app open (see vite.config.ts).
  onNeedRefresh() { /* next open picks up the new bundle */ },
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

/**
 * Last-resort recovery screen: if anything throws during render (e.g. a
 * stale cached bundle after back-to-back deploys), show a restart action
 * that clears service-worker caches instead of a silent blank page.
 */
class AppErrorBoundary extends React.Component<{ children: React.ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override componentDidCatch(error: unknown) {
    // eslint-disable-next-line no-console
    console.error('[app] render failed, showing recovery screen', error);
  }

  override render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div style={{ minHeight: '100dvh', display: 'grid', placeItems: 'center', padding: 24, background: '#fff', color: '#111', fontFamily: 'system-ui, sans-serif' }}>
        <div style={{ maxWidth: 340, textAlign: 'center', display: 'grid', gap: 14 }}>
          <strong style={{ fontSize: '1.15rem' }}>Something went wrong opening the app</strong>
          <p style={{ margin: 0, color: '#555', fontSize: '0.92rem' }}>
            This is usually a stale cached version after an update. Tap below to clear it and restart fresh — your account stays saved.
          </p>
          <button
            type="button"
            style={{ background: '#ffe414', color: '#111', border: '2px solid #111', borderRadius: 999, padding: '12px 20px', fontWeight: 800, fontSize: '0.95rem', cursor: 'pointer' }}
            onClick={async () => {
              try {
                const regs = await navigator.serviceWorker?.getRegistrations();
                await Promise.all((regs || []).map((r) => r.unregister()));
                const keys = await caches.keys();
                await Promise.all(keys.map((k) => caches.delete(k)));
              } catch { /* ignore — reload anyway */ }
              window.location.reload();
            }}
          >
            Clear cache &amp; restart app
          </button>
        </div>
      </div>
    );
  }
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <AppErrorBoundary>
      <App />
    </AppErrorBoundary>
  </React.StrictMode>,
);

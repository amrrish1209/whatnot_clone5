import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';

export default defineConfig({
  plugins: [
    react(),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['favicon.ico', 'apple-touch-icon.png', 'pwa-192.png', 'pwa-512.png'],
      manifest: {
        name: 'Whatnot Clone',
        short_name: 'Whatnot',
        description: 'Live shopping marketplace — real backend auctions, 30-second countdowns, automatic winner charging.',
        id: '/?app=1',
        start_url: '/?app=1',
        scope: '/',
        display: 'standalone',
        orientation: 'portrait',
        background_color: '#ffffff',
        theme_color: '#111111',
        icons: [
          { src: 'pwa-192.png', sizes: '192x192', type: 'image/png' },
          { src: 'pwa-512.png', sizes: '512x512', type: 'image/png' },
          { src: 'pwa-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      workbox: {
        // Never precache index.html: a stale cached page references hashed
        // JS/CSS files that no longer exist after a deploy, leaving the
        // app unstyled. HTML always comes from the network (must-revalidate);
        // only content-hashed assets are precached. New service workers
        // activate and claim clients immediately (see main.tsx reload).
        globPatterns: ['**/*.{js,css,svg,png,ico}'],
        navigateFallback: null,
        skipWaiting: true,
        clientsClaim: true,
        cleanupOutdatedCaches: true,
      },
    }),
  ],
});

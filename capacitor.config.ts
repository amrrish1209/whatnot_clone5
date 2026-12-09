import type { CapacitorConfig } from '@capacitor/cli';

/**
 * Native shell config (Android/iOS). The web app in dist/ runs inside a
 * WebView; the backend API URL must be reachable from the device
 * (set VITE_API_URL to your LAN IP or deployed backend before building —
 * see MOBILE_APP.md).
 */
const config: CapacitorConfig = {
  appId: 'com.whatnotclone.app',
  appName: 'Whatnot Clone',
  webDir: 'dist',
  server: {
    androidScheme: 'https',
  },
};

export default config;

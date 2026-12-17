import { useCallback, useEffect, useRef } from 'react';
import { AppState } from 'react-native';
import { useFocusEffect } from 'expo-router';

import { wsBase } from './api';

// Feed events published by the backend on /ws/feed whenever a show or
// product changes (seller goes live, ends, new lot, viewer count...).
const RELEVANT = new Set([
  'stream_created',
  'stream_updated',
  'product_created',
  'product_updated',
  'store:updated',
  'viewer:count',
]);

/**
 * Keeps a feed screen fresh while focused, without manual reload:
 * - subscribes to the backend /ws/feed socket (auto-reconnects), and
 * - polls every 15s as a fallback if the socket drops.
 * `onRefresh` is called (debounced) on relevant events.
 */
export function useLiveFeedRefresh(onRefresh: () => void) {
  const cbRef = useRef(onRefresh);
  useEffect(() => {
    cbRef.current = onRefresh;
  }, [onRefresh]);

  useFocusEffect(
    useCallback(() => {
      let mounted = true;
      let ws: WebSocket | null = null;
      let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
      let pingTimer: ReturnType<typeof setInterval> | null = null;
      let pollTimer: ReturnType<typeof setInterval> | null = null;
      let debounceTimer: ReturnType<typeof setTimeout> | null = null;
      let backoff = 1000;
      let lastRefresh = 0;

      const scheduleRefresh = () => {
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          if (!mounted) return;
          const now = Date.now();
          if (now - lastRefresh < 1500) return;
          lastRefresh = now;
          cbRef.current();
        }, 700);
      };

      const scheduleReconnect = () => {
        if (!mounted || reconnectTimer) return;
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          connect();
        }, backoff);
        backoff = Math.min(backoff * 2, 15000);
      };

      const connect = () => {
        if (!mounted) return;
        try {
          ws = new WebSocket(`${wsBase()}/ws/feed`);
        } catch {
          scheduleReconnect();
          return;
        }
        ws.onopen = () => {
          backoff = 1000;
        };
        ws.onmessage = (ev) => {
          try {
            const m = JSON.parse(String((ev as { data?: unknown }).data ?? ''));
            if (m && RELEVANT.has(m.type)) scheduleRefresh();
          } catch {
            // ignore non-JSON frames
          }
        };
        ws.onerror = () => {
          try {
            ws?.close();
          } catch {
            // already closing
          }
        };
        ws.onclose = () => {
          if (mounted) scheduleReconnect();
        };
      };

      connect();
      pingTimer = setInterval(() => {
        try {
          if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'ping' }));
        } catch {
          // socket will reconnect via onclose
        }
      }, 45000);
      pollTimer = setInterval(() => {
        if (mounted && AppState.currentState === 'active') cbRef.current();
      }, 15000);
      const appSub = AppState.addEventListener('change', (state) => {
        if (state === 'active' && mounted) cbRef.current();
      });

      return () => {
        mounted = false;
        if (reconnectTimer) clearTimeout(reconnectTimer);
        if (pingTimer) clearInterval(pingTimer);
        if (pollTimer) clearInterval(pollTimer);
        if (debounceTimer) clearTimeout(debounceTimer);
        appSub.remove();
        try {
          ws?.close();
        } catch {
          // ignore
        }
        ws = null;
      };
    }, []),
  );
}

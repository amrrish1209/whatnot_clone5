import { FeedRoom } from './api';

/**
 * Buyer browsing rules (shared by Home, Categories, search and shop):
 * - Live shows first (LIVE badge), then Coming up soonest first.
 * - Coming shows use their real planned start (`scheduled_at`, stored
 *   UTC, displayed in the viewer's own timezone).
 * - A missed show stays buyer-visible only within a 2-hour grace after
 *   its planned start (seller may start late), then disappears from
 *   buyer browsing. It never shows as LIVE, and sellers keep it in
 *   their own history views.
 * - Ended shows never appear in buyer lists.
 */
export interface BuyerStreamLike {
  status?: string | null;
  scheduled_at?: string | null;
  started_at?: string | null;
  created_at?: string | null;
}

export const MISSED_GRACE_MS = 2 * 3600 * 1000;

export function scheduledTimeMs(s: BuyerStreamLike): number | null {
  const raw = s.scheduled_at || s.started_at || s.created_at || '';
  const t = raw ? Date.parse(raw) : NaN;
  return Number.isNaN(t) ? null : t;
}

export function isBuyerVisibleStream(s: BuyerStreamLike, nowMs: number = Date.now()): boolean {
  if (s.status === 'live') return true;
  if (s.status !== 'scheduled') return false;
  const t = scheduledTimeMs(s);
  return t === null || t > nowMs - MISSED_GRACE_MS;
}

/** Legacy status-only check (no grace window). Prefer isBuyerVisibleStream. */
export function isBuyerVisibleStatus(status: string | null | undefined): boolean {
  return status === 'live' || status === 'scheduled';
}

export function buyerVisibleRooms(rooms: FeedRoom[]): FeedRoom[] {
  return rooms.filter((r) => isBuyerVisibleStream(r.stream));
}

/** Live first, then soonest upcoming first (undated last). Stable. */
export function sortBuyerRooms<T extends { stream: BuyerStreamLike }>(rooms: T[]): T[] {
  const rank = (s: BuyerStreamLike) => (s.status === 'live' ? 0 : s.status === 'scheduled' ? 1 : 2);
  return [...rooms].sort((a, b) => {
    const dr = rank(a.stream) - rank(b.stream);
    if (dr !== 0) return dr;
    if (a.stream.status === 'scheduled') {
      const ta = scheduledTimeMs(a.stream);
      const tb = scheduledTimeMs(b.stream);
      if (ta !== null && tb !== null) return ta - tb;
      if (ta !== null) return -1;
      if (tb !== null) return 1;
    }
    return 0;
  });
}

function relativeSuffix(deltaMs: number, showForTomorrow: boolean): string | null {
  if (deltaMs <= 0) return null;
  const mins = Math.floor(deltaMs / 60000);
  if (deltaMs < 3600 * 1000) return `in ${Math.max(1, mins)} min`;
  if (deltaMs < 86400 * 1000) {
    const h = Math.floor(deltaMs / 3600000);
    return h === 1 ? 'in 1 hour' : `in ${h} hours`;
  }
  const days = Math.floor(deltaMs / 86400000);
  if (!showForTomorrow && days >= 1 && days <= 3) {
    return days === 1 ? 'in 1 day' : `in ${days} days`;
  }
  return null;
}

/** "Starts in 2 hours" / "Starts in 45 min" / "Starts in 2 days". */
export function startsInLabel(s: BuyerStreamLike, nowMs: number = Date.now()): string {
  const t = scheduledTimeMs(s);
  if (t === null) return 'Coming soon';
  const delta = t - nowMs;
  if (delta <= 0) return 'Starting now';
  const mins = Math.floor(delta / 60000);
  if (delta < 3600 * 1000) return `Starts in ${Math.max(1, mins)} min`;
  if (delta < 86400 * 1000) {
    const h = Math.floor(delta / 3600000);
    return h === 1 ? 'Starts in 1 hour' : `Starts in ${h} hours`;
  }
  const days = Math.floor(delta / 86400000);
  return days === 1 ? 'Starts in 1 day' : `Starts in ${days} days`;
}

/**
 * Coming-card label, e.g. "Today 11:30 PM • in 2 hours",
 * "Tomorrow 7:00 PM", "1 Jan, 7:00 PM • in 2 days".
 * Times render in the viewer's own timezone.
 */
export function comingLabel(stream: BuyerStreamLike, nowMs: number = Date.now()): string {
  const t = scheduledTimeMs(stream);
  if (t === null) return 'Coming soon';
  const d = new Date(t);
  const now = new Date(nowMs);
  const sameDay =
    d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  const tomorrow = new Date(now);
  tomorrow.setDate(now.getDate() + 1);
  const isTomorrow =
    d.getFullYear() === tomorrow.getFullYear() &&
    d.getMonth() === tomorrow.getMonth() &&
    d.getDate() === tomorrow.getDate();
  const time = d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  const base = sameDay
    ? `Today ${time}`
    : isTomorrow
      ? `Tomorrow ${time}`
      : `${d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}, ${time}`;
  const rel = relativeSuffix(t - nowMs, isTomorrow);
  return rel ? `${base} • ${rel}` : base;
}

import { FeedRoom } from './api';

/**
 * Buyer browsing rule (shared by Home, Categories, and the seller shop):
 * ended shows never appear in buyer lists. Only truly-live shows and
 * coming (scheduled) shows are shown. Seller-side lists keep using the
 * raw feed so past/ended shows stay visible there.
 */
export function isBuyerVisibleStatus(status: string | null | undefined): boolean {
  return status === 'live' || status === 'scheduled';
}

export function buyerVisibleRooms(rooms: FeedRoom[]): FeedRoom[] {
  return rooms.filter((r) => isBuyerVisibleStatus(r.stream.status));
}

/** Short date/time label for a scheduled ("Coming") show card. */
export function comingLabel(stream: { started_at?: string | null; created_at?: string | null }): string {
  const raw = stream.started_at || stream.created_at || '';
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return 'Coming soon';
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  const tomorrow = new Date(now);
  tomorrow.setDate(now.getDate() + 1);
  const isTomorrow =
    d.getFullYear() === tomorrow.getFullYear() &&
    d.getMonth() === tomorrow.getMonth() &&
    d.getDate() === tomorrow.getDate();
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (sameDay) return `Today ${time}`;
  if (isTomorrow) return `Tomorrow ${time}`;
  return `${d.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })} ${time}`;
}

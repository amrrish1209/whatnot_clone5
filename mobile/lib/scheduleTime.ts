/**
 * Schedule-a-show time helpers.
 *
 * The seller picks a wall-clock date + time in a chosen timezone
 * (default Asia/Kolkata IST); the backend stores the instant as UTC
 * (`scheduled_at`) and every viewer's phone displays it in their own
 * timezone. Conversion uses Intl (available in Hermes) — no library.
 */

export interface ShowTimezoneOption {
  label: string;
  value: string;
}

export const SHOW_TIMEZONES: ShowTimezoneOption[] = [
  { label: 'India (IST)', value: 'Asia/Kolkata' },
  { label: 'Dubai (GST)', value: 'Asia/Dubai' },
  { label: 'Singapore (SGT)', value: 'Asia/Singapore' },
  { label: 'London (UK)', value: 'Europe/London' },
  { label: 'New York (ET)', value: 'America/New_York' },
  { label: 'Los Angeles (PT)', value: 'America/Los_Angeles' },
  { label: 'UTC', value: 'UTC' },
];

export const DEFAULT_SHOW_TIMEZONE = 'Asia/Kolkata';

export interface WallParts {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number; // 0-23
  minute: number;
}

function tzOffsetMs(date: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(date);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value || 0);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second'));
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

/** Convert a wall-clock time in `timeZone` to the UTC instant. */
export function zonedWallTimeToUtc(parts: WallParts, timeZone: string): Date {
  const guess = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, 0);
  // Two passes so DST boundaries land on the offset in effect at the
  // corrected instant, not just at the guess.
  const utc1 = guess - tzOffsetMs(new Date(guess), timeZone);
  const utc2 = guess - tzOffsetMs(new Date(utc1), timeZone);
  return new Date(utc2);
}

/** Wall-clock parts of an instant as seen in `timeZone`. */
export function wallPartsInZone(instant: Date, timeZone: string): WallParts {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
  const parts = fmt.formatToParts(instant);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value || 0);
  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    hour: get('hour') % 24,
    minute: get('minute'),
  };
}

/** A device-local Date carrying the given wall-clock components (so the
 *  native pickers display exactly the chosen wall time). */
export function wallDateFromParts(parts: WallParts): Date {
  return new Date(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, 0, 0);
}

export function partsFromDate(d: Date): WallParts {
  return {
    year: d.getFullYear(),
    month: d.getMonth() + 1,
    day: d.getDate(),
    hour: d.getHours(),
    minute: d.getMinutes(),
  };
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "Thu, 1 Jan 2026" from a wall-clock Date's components. */
export function friendlyDateLabel(d: Date): string {
  return `${WEEKDAYS[d.getDay()]}, ${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
}

/** "7:30 PM" from a wall-clock Date's components. */
export function friendlyTimeLabel(d: Date): string {
  const h24 = d.getHours();
  const suffix = h24 >= 12 ? 'PM' : 'AM';
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h12}:${String(d.getMinutes()).padStart(2, '0')} ${suffix}`;
}

export function startOfToday(): Date {
  const n = new Date();
  return new Date(n.getFullYear(), n.getMonth(), n.getDate());
}

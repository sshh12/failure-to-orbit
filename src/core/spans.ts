/** Lengths of time in plain words, as the HUD, the pilot list and the server's prompts say them. */
import { TICKS_PER_SECOND } from './contracts/net';

const MINUTE = 60;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const YEAR = 365.25 * DAY;

const plural = (n: number, unit: string): string => `${n} ${unit}${n === 1 ? '' : 's'}`;

/** "40 s", "12 min", "3 h 20 min", "2 days 4 h", "3 years": two units at most, never "60 s" or "24 h". */
export function spanText(seconds: number): string {
  const s = Math.abs(seconds);
  if (Math.round(s) < MINUTE) return s > 0 && s < 1 ? 'less than 1 s' : `${Math.round(s)} s`;
  if (Math.round(s / MINUTE) < 60) return `${Math.round(s / MINUTE)} min`;
  if (Math.round(s / MINUTE) < 24 * 60) {
    const min = Math.round(s / MINUTE);
    return min % 60 === 0 || min >= 10 * 60 ? `${Math.round(min / 60)} h` : `${Math.floor(min / 60)} h ${min % 60} min`;
  }
  if (Math.round(s / HOUR) < 365 * 24) {
    const h = Math.round(s / HOUR);
    return h % 24 === 0 || h >= 10 * 24 ? plural(Math.round(h / 24), 'day') : `${plural(Math.floor(h / 24), 'day')} ${h % 24} h`;
  }
  const years = Math.max(1, Math.round((s / YEAR) * 10) / 10);
  return years === 1 ? '1 year' : `${years} years`;
}

/** Where another clock stands against one's own: "now" (the same clock), "12 min ahead", "33 min behind". */
export function whenText(sameClock: boolean, offsetTicks: number): string {
  if (sameClock) return 'now';
  return `${spanText(offsetTicks / TICKS_PER_SECOND)} ${offsetTicks < 0 ? 'behind' : 'ahead'}`;
}

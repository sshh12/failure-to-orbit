/** WHAT EACH KIND OF DEVICE ASKS FOR: so many bytes a second, and how often it is told of what moves. The server takes the smaller of this and its rules. */
import type { SessionRates } from '@/core/contracts/view';

/** What a computer plays at. Of the bytes it asks for all the rules allow, so the burst a break-up needs is its too. */
export const COMPUTER_RATES: SessionRates = { kind: 'play', budget: 60_000, islandHz: 30, nearHz: 10, peopleHz: 20 };

/** What a phone plays at: its line costs money and its frames come half as often. */
export const PHONE_RATES: SessionRates = { kind: 'play', budget: 30_000, islandHz: 15, nearHz: 10, peopleHz: 10 };

/** What a device that only watches asks for: nothing is stepped for it, and what it sees comes twice as often. */
export const WATCH_RATES: SessionRates = { kind: 'watch', budget: 30_000, islandHz: 10, nearHz: 20, peopleHz: 10 };

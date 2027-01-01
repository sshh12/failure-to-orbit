/** Numbers of a plan in words, the same on the card, in a refusal and in a message to somebody who is away. SI units. */
import type { Odds } from '@/core/contracts/plan';
import { spanText } from '@/core/spans';

/** Whole number with its thousands apart: "1,300". */
export const count = (n: number): string => Math.round(n).toString().replace(/\B(?=(\d{3})+$)/g, ',');

/** Two figures below ten, whole above: "4.2", "140". */
const plain = (n: number): string => (Math.abs(n) < 10 ? String(Math.round(n * 10) / 10) : count(n));

export const metres = (m: number): string => (Math.abs(m) < 1000 ? `${plain(m)} m` : `${plain(m / 1000)} km`);

export const speed = (v: number): string => `${plain(v)} m/s`;

/** Rounded up to what is worth loading: nobody fetches 1,287.3 kg. */
export function kilograms(kg: number): string {
  const step = kg < 10 ? 1 : 10 ** (Math.floor(Math.log10(kg)) - 1);
  return `${count(Math.ceil(kg / step) * step)} kg`;
}

export const span = spanText;

const NUMBERS = ['no', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
/** "no starts", "one start", "12 starts". */
export const some = (n: number, thing: string): string => `${NUMBERS[n] ?? count(n)} ${thing}${n === 1 ? '' : 's'}`;

/** "a, b and c". */
export const list = (words: readonly string[]): string => (words.length < 2 ? (words[0] ?? '') : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`);

/** Odds as people say them, never better than the number: from the bound on. */
const CHANCES: readonly (readonly [from: number, words: string])[] = [
  [0.95, 'about 19 in 20 to get there'],
  [0.9, 'about 9 in 10 to get there'],
  [0.8, 'about 4 in 5 to get there'],
  [0.75, 'about 3 in 4 to get there'],
  [2 / 3, 'about 2 in 3 to get there'],
  [0.5, 'about 1 in 2 to get there'],
  [0.05, 'more likely to fail than not'],
  [0, 'almost certain to fail'],
];

export const chance = (p: number): string => CHANCES.find(([from]) => p >= from)?.[1] ?? 'almost certain to fail';

/** Flights of a leg before its record says anything. */
export const FEW_FLIGHTS = 5;

/** The odds in two short sentences: how likely it is, and the part that is most likely to go wrong, with how often that went well before. */
export function oddsText({ p, flown, succeeded, weakest }: Odds): string {
  const words = chance(p);
  const known = flown >= FEW_FLIGHTS;
  const part = weakest === null ? '' : ` Riskiest part: ${weakest.why}${known ? `, ${count(succeeded)} of ${count(flown)} went well` : ''}.`;
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}${known ? '' : ', by estimate'}.${part}`;
}

/** Why nothing came of what was asked, though nothing speaks against the way itself: whoever still wants it may ask again. */
export const GIVEN_UP = {
  newer: 'Something else was asked for since.',
  calledOff: 'It was called off.',
  yours: 'You have the ship. Auto takes it back from here.',
  over: 'That goal is over.',
  crowded: 'Too many ask for a way at once: ask again in a moment.',
} as const;
export const isGivenUp = (reason: string): boolean => (Object.values(GIVEN_UP) as readonly string[]).includes(reason);

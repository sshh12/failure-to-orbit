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
  [0.985, 'nearly certain'],
  [0.94, 'about 19 in 20'],
  [0.87, 'about 9 in 10'],
  [0.78, 'about 4 in 5'],
  [0.7, 'about 3 in 4'],
  [0.6, 'about 2 in 3'],
  [0.4, 'about even'],
  [0.05, 'more likely to fail than not'],
  [0, 'almost certain to fail'],
];

export const chance = (p: number): string => CHANCES.find(([from]) => p >= from)?.[1] ?? 'almost certain to fail';

/** Flights of a leg before its record says anything. */
export const FEW_FLIGHTS = 5;

/** The line under the odds: how they are known, and what is most likely to go wrong. */
export function oddsText(odds: Odds): string {
  const known = odds.flown < FEW_FLIGHTS ? 'no flight like this yet' : `${count(odds.succeeded)} of ${count(odds.flown)} went well`;
  return odds.weakest ? `${chance(odds.p)}, ${known}; most likely to fail: ${odds.weakest.why}` : `${chance(odds.p)}, ${known}`;
}

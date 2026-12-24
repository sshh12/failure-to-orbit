/** The samples that are made on the device: six seconds of each noise for all machines together, and what a machine makes for itself. */
import { generateNoise } from '../noise';
import type { NoiseName, Samples } from './patch';

/** Long enough that nobody hears the return, with every voice at its own place and rate. */
const NOISE_SECONDS = 6;
const NOISE = { white: 'white', pink: 'pink', brown: 'brown', grains: 'crackle-220' } as const satisfies Record<NoiseName, string>;
const SEEDS: Record<NoiseName, number> = { white: 0x51ed, pink: 0x3c6f, brown: 0x9e37, grains: 0x2545 };

export type Made = Exclude<Samples, { from: 'asset' }>;

export const madeKey = (s: Made): string => (s.from === 'noise' ? s.name : s.key);

export function makeSamples(s: Made, sampleRate: number): Float32Array {
  if (s.from === 'made') return s.make(sampleRate);
  const out = new Float32Array(NOISE_SECONDS * sampleRate);
  generateNoise(NOISE[s.name], out, sampleRate, SEEDS[s.name]);
  return out;
}

/** Where a voice begins in a loop, 0..1: two voices of one source never play in step. */
export const startOf = (start: number, seed: number): number => (start + ((seed >>> 0) % 9973) / 9973) % 1;

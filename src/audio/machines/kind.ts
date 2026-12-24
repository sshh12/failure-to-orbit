/** What every machine is: channels in, moving values of its patch out. */
import type { SurfaceSoundDef } from '@/core/contracts/sound';
import type { Field } from '../config';
import type { PatchBuilder } from './patch';

/** How the machine is heard now: `doppler` multiplies every pitch, `aft` is 0 for a listener ahead of its axis and 1 behind. */
export interface Sense {
  doppler: number;
  aft: number;
}

/** The machine's channels by name. */
export type Channels = Readonly<Record<string, number>>;

/** Writes the moving values of the patch into `set`, by node. Without memory: the same channels give the same values. */
export type Drive = (c: Channels, sense: Sense, set: Float64Array) => void;

/** What a machine may ask of the definitions beside its own numbers. */
export interface MachineWorld {
  /** Sounds of the surface classes, in the order of data/defs/surfaces.json: channel `surface` counts in it. */
  surfaces: readonly SurfaceSoundDef[];
  /** That of the class nothing says more about. */
  ground: SurfaceSoundDef;
  /** The loop of a source that plays a file. */
  asset: { id: string; start: number; seconds: number } | null;
}

export interface MachineKind<P extends object> {
  /** Its channels, and what each is while nothing is bound to it. */
  readonly channels: Channels;
  /** Its numbers, checked. Every member of a source's `params` must come back under its own name. */
  read(params: Field): P;
  /** The channels at which the source's `level` holds. */
  full(p: P): Record<string, number>;
  build(p: P, b: PatchBuilder, world: MachineWorld): Drive;
}

export const clamp01 = (x: number): number => (x > 0 ? (x < 1 ? x : 1) : 0);
export const gainOf = (dB: number): number => 10 ** (dB / 20);
/** dB of a ratio, held at `floor`. */
export const dbOf = (ratio: number, floor = 1e-4): number => 20 * Math.log10(Math.max(floor, ratio));

/** Strengths by multiple from [multiple, strength] pairs. */
export function orders(pairs: readonly (readonly number[])[]): number[] {
  const out = new Array<number>(Math.max(...pairs.map((p) => p[0]!)) + 1).fill(0);
  for (const [n, a] of pairs) out[n!] = a!;
  return out;
}

/** Reads [multiple, strength] pairs. */
export const readOrders = (n: Field): number[][] => n.arr(1).map((row) => row.tuple([{ min: 1, max: 512, int: true }, { min: 0, max: 1 }]));

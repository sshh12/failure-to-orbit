/**
 * A HAND IN NUMBERS: the integers both ends keep of a channel, the value each stands for, and what a module gets of it.
 * Hands, laws, modules and the drawn levers all go through here, so a lever stands where the machine takes it to stand.
 */
import type { ChannelDef, ControlProfile } from '../contracts/control';
import type { ModuleDefBase } from '../contracts/modules';
import type { Vec3 } from '../math/vec3';

type Scale = Pick<ChannelDef, 'range' | 'bits'>;
export type ModuleBinding = NonNullable<ModuleDefBase['bind']>[string];

const TURN = 65536;

/** The greatest integer of a channel: full throw, every flag, the last step of a turn. */
export function fullSteps(c: Scale): number {
  const bits = c.range === 'signed' ? c.bits - 1 : c.bits;
  // (Asked for every lever at every tick: a shift, as far as one goes.)
  return bits < 31 ? (1 << bits) - 1 : 2 ** bits - 1;
}

/** What an integer of the channel stands for: -1..1, 0..1, rad, or the flags themselves. A direction has `directionOf`. */
export function valueOf(c: Scale, steps: number): number {
  if (c.range === 'angle') return (steps * 2 * Math.PI) / TURN;
  return c.range === 'flags' ? steps : steps / fullSteps(c);
}

/** The integer nearest to a value. Beyond its range it is the end of the range, an angle goes round, and what is no number is neutral. */
export function stepsOf(c: Scale, value: number): number {
  if (c.range === 'angle') {
    const n = Math.round((value * TURN) / (2 * Math.PI)) % TURN;
    return (n < 0 ? n + TURN : n) || 0;
  }
  const full = fullSteps(c);
  const n = c.range === 'flags' ? Math.trunc(value) : Math.round(value * full);
  return Math.min(full, Math.max(c.range === 'signed' ? -full : 0, n)) || 0;
}

// A direction is the point where its line meets an octahedron, laid flat: 16 bits across, 16 up, from 1, so that 0 stays free for "none".
const HALF = 32767;
const MIDDLE = 32768;

/** A direction as the integer of a `dir` channel; 0 when the vector has none. Good to 0.005 degrees. */
export function directionSteps(v: Vec3): number {
  const sum = Math.abs(v.x) + Math.abs(v.y) + Math.abs(v.z);
  if (!(sum > 0 && sum < Infinity)) return 0;
  let a = v.x / sum;
  let b = v.y / sum;
  if (v.z < 0) [a, b] = [(1 - Math.abs(b)) * (a < 0 ? -1 : 1), (1 - Math.abs(a)) * (b < 0 ? -1 : 1)];
  return (Math.round(a * HALF) + MIDDLE) * TURN + Math.round(b * HALF) + MIDDLE;
}

/** The unit vector of a `dir` channel's integer, written into `out`; false when it holds none. */
export function directionOf(steps: number, out: Vec3): boolean {
  if (steps === 0) return false;
  let a = Math.floor(steps / TURN) - MIDDLE;
  let b = (steps % TURN) - MIDDLE;
  const c = HALF - Math.abs(a) - Math.abs(b);
  if (c < 0) [a, b] = [(HALF - Math.abs(b)) * (a < 0 ? -1 : 1), (HALF - Math.abs(a)) * (b < 0 ? -1 : 1)];
  const length = Math.sqrt(a * a + b * b + c * c);
  out.x = a / length;
  out.y = b / length;
  out.z = c / length;
  return true;
}

/** A channel of a profile, or one flag of it. */
export interface ChannelRef {
  /** Place in the profile's channels, and so in every list of its values. */
  index: number;
  /** Bit of the flag; 0 = the whole channel. */
  mask: number;
}

/** What `channel` or `channel.flag` names in a profile; null when it has none of that name. */
export function channelRef(profile: Pick<ControlProfile, 'channels'>, name: string): ChannelRef | null {
  const [id, flag] = name.split('.');
  const index = profile.channels.findIndex((c) => c.id === id);
  if (index < 0) return null;
  if (flag === undefined) return { index, mask: 0 };
  const bit = profile.channels[index]!.flags?.indexOf(flag) ?? -1;
  return bit < 0 ? null : { index, mask: 2 ** bit };
}

/** The value of a channel in a hand's integers; a flag is 0 or 1. */
export function channelValue(profile: Pick<ControlProfile, 'channels'>, ref: ChannelRef, steps: readonly number[]): number {
  const n = steps[ref.index]!;
  return ref.mask === 0 ? valueOf(profile.channels[ref.index]!, n) : Math.floor(n / ref.mask) % 2;
}

/** What an input of a module gets of its channel's value. */
export function boundInput(b: ModuleBinding, value: number): number {
  return value * (b.gain ?? 1) + (b.offset ?? 0);
}

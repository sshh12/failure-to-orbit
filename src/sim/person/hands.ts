/** What the hands of somebody on foot ask, read from the integers of their control profile: the same on both sides. */
import type { ChannelDef, ControlProfile } from '@/core/contracts/control';
import type { Person } from '@/core/contracts/person';
import { fullSteps, stepsOf } from '@/core/controls/bind';
import { v3 } from '@/core/math/vec3';
import { facing } from './heading';
import type { BodyInput, Stride } from './stride';

export const newHands = (): BodyInput => ({ moveX: 0, moveY: 0, moveZ: 0, roll: 0, turn: 0, tilt: 0, jump: false, run: false, duck: false, grip: false, stop: false });

/** One thing a body does by a profile: the integer that says it, and what that is divided by; `flag`: a bit of it. */
interface Reading {
  name: string;
  at: number;
  by: number;
  flag: boolean;
}

const BODY = newHands();
const HEAD: readonly string[] = ['turn', 'tilt'];
const readings = new WeakMap<readonly ChannelDef[], { all: readonly Reading[]; head: readonly Reading[] }>();
function readingsOf(channels: readonly ChannelDef[]): { all: readonly Reading[]; head: readonly Reading[] } {
  let of = readings.get(channels);
  if (of === undefined) {
    const all = channels.flatMap((c, at): Reading[] => {
      if (c.range === 'flags') return (c.flags ?? []).map((name, bit) => ({ name, at, by: 2 ** bit, flag: true }));
      // (A look counts in its own steps, everything else in shares.)
      return [{ name: c.id, at, by: c.range === 'angle' ? 1 : fullSteps(c), flag: false }];
    }).filter(({ name }) => name in BODY);
    readings.set(channels, (of = { all, head: all.filter(({ name }) => HEAD.includes(name)) }));
  }
  return of;
}

function read<T extends object>(list: readonly Reading[], values: readonly number[], out: T): T {
  const to = out as Record<string, number | boolean>;
  for (const { name, at, by, flag } of list) {
    const n = values[at] ?? 0;
    to[name] = flag ? Math.floor(n / by) % 2 === 1 : n / by;
  }
  return out;
}

/** Into `out`. */
export const handsOf = (profile: Pick<ControlProfile, 'channels'>, values: readonly number[], out: BodyInput): BodyInput => read(readingsOf(profile.channels).all, values, out);

/** How far they have turned the head, for whoever asks nothing else of them. Into `out`. */
export const headOf = (profile: Pick<ControlProfile, 'channels'>, values: readonly number[], out: Head): Head => read(readingsOf(profile.channels).head, values, out);
export type Head = Pick<BodyInput, 'turn' | 'tilt'>;

/** A sample as the channels can hold it. */
export function heldTo(profile: Pick<ControlProfile, 'channels'>, values: readonly number[]): number[] {
  return profile.channels.map((c, i) => {
    const full = fullSteps(c);
    const n = values[i];
    return n === undefined || !Number.isFinite(n) ? 0 : Math.min(full, Math.max(c.range === 'signed' ? -full : 0, Math.round(n))) || 0;
  });
}

/** Nobody's hands: what springs back is at rest, the head stays where it was turned. */
export const letGoOf = (profile: Pick<ControlProfile, 'channels'>, values: readonly number[]): number[] => profile.channels.map((c, i) => (c.rest === 'latched' ? (values[i] ?? 0) : 0));

/** Slower than this nobody walks, m/s: it is what the floor or others do to them. */
const STROLL = 0.1;
/** Keys are pressed or not: a share this near to what they give is what they give. */
const KEYS = [0, Math.SQRT1_2, 1] as const;
const KEYED = 0.05;

const ofKeys = (share: number): number => {
  const key = KEYS.find((k) => Math.abs(Math.abs(share) - k) <= KEYED);
  return key === undefined ? Math.max(-1, Math.min(1, share)) : Math.sign(share) * key;
};

/** What somebody holds who is seen to go at their `v`, looking their way: the hands that take them on so. */
export function handsOfWalker(profile: Pick<ControlProfile, 'channels'>, p: Person, { walk, run }: Pick<Stride['pace'], 'walk' | 'run'>): number[] {
  const north = facing(p);
  const [ahead, aside] = [v3.dot(p.v, north), v3.dot(p.v, v3.cross(north, p.up))];
  const fast = Math.sqrt(ahead * ahead + aside * aside);
  const runs = fast > (1 + KEYED) * walk;
  const share = (v: number): number => (fast < STROLL ? 0 : ofKeys(v / (runs ? run : walk)));
  const asked: Partial<Record<string, number>> = { moveX: share(aside), moveY: share(ahead) };
  return profile.channels.map((c) => {
    if (c.range === 'flags') return runs ? 2 ** c.flags!.indexOf('run') : 0;
    return c.id === 'turn' ? p.seenTurn : c.id === 'tilt' ? p.seenTilt : stepsOf(c, asked[c.id] ?? 0);
  });
}

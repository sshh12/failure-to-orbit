/** What the hands of somebody on foot ask, read from the integers of their control profile: the same on both sides. */
import type { ControlProfile } from '@/core/contracts/control';
import type { Person } from '@/core/contracts/person';
import { fullSteps, stepsOf, valueOf } from '@/core/controls/bind';
import { v3 } from '@/core/math/vec3';
import { facing } from './heading';
import type { BodyInput, Stride } from './stride';

export const newHands = (): BodyInput => ({ moveX: 0, moveY: 0, moveZ: 0, roll: 0, turn: 0, tilt: 0, jump: false, run: false, duck: false, grip: false, stop: false });

/** Into `out`. A look counts in its own steps, everything else in shares. */
export function handsOf(profile: Pick<ControlProfile, 'channels'>, values: readonly number[], out: BodyInput): BodyInput {
  const to = out as unknown as Record<string, number | boolean>;
  profile.channels.forEach((c, i) => {
    const n = values[i] ?? 0;
    if (c.range === 'flags') c.flags?.forEach((name, bit) => name in to && (to[name] = Math.floor(n / 2 ** bit) % 2 === 1));
    else if (c.id in to) to[c.id] = c.range === 'angle' ? n : valueOf(c, n);
  });
  return out;
}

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

/** Somebody is seen to go at their `v` and to look their way, and what they hold is not: they get the hands that take them on so. */
export function goOn(profile: Pick<ControlProfile, 'channels'>, p: Person, { walk, run }: Pick<Stride['pace'], 'walk' | 'run'>): void {
  const north = facing(p);
  const [ahead, aside] = [v3.dot(p.v, north), v3.dot(p.v, v3.cross(north, p.up))];
  const fast = Math.sqrt(ahead * ahead + aside * aside);
  const runs = fast > (1 + KEYED) * walk;
  const share = (v: number): number => (fast < STROLL ? 0 : ofKeys(v / (runs ? run : walk)));
  const asked: Partial<Record<string, number>> = { moveX: share(aside), moveY: share(ahead) };
  p.values = profile.channels.map((c) => {
    if (c.range === 'flags') return runs ? 2 ** c.flags!.indexOf('run') : 0;
    return c.id === 'turn' ? p.seenTurn : c.id === 'tilt' ? p.seenTilt : stepsOf(c, asked[c.id] ?? 0);
  });
}

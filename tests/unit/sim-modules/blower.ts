/** A kind of module no build of the game has: a fan that burns a part's fuel, turned up by a lever, whose wheel runs down slowly. */
import type { ModuleDefBase } from '@/core/contracts/modules';
import type { Vec3Tuple } from '@/core/math/vec3';
import { fast, inner, slow, type ModuleKind } from '@/sim/modules/kind';
import { partDir, partPoint } from '@/sim/vessel/geometry';
import type { Vec3 } from '@/core/math/vec3';

export interface BlowerDef extends ModuleDefBase {
  type: 'blower';
  at: Vec3Tuple;
  /** N, kg/s, s. */
  push: number;
  burn: number;
  lag: number;
  resource: string;
}

export interface BlowerState {
  type: 'blower';
  speed: number;
  jammed: boolean;
  flaps: boolean[];
  turned: number;
  gear: 'low' | 'high';
}

const positive = (x: unknown): string | null => (typeof x === 'number' && x > 0 ? null : 'a positive number');
const given = (x: unknown): string | null => (x === undefined ? 'given' : null);

export const blower: ModuleKind<BlowerDef, BlowerState, { at: Vec3; dir: Vec3 }, { type: 'blower'; heat: number }> = {
  type: 'blower',
  describes: { fields: { at: given, push: positive, burn: positive, lag: positive, resource: given } },
  create: () => ({ type: 'blower', speed: 0, jammed: false, flaps: [false, false, false], turned: 0, gear: 'low' }),
  createRuntime: () => ({ type: 'blower', heat: 0 }),
  fields: () => [
    fast('speed', 'f64', { quantum: 1e-3 }),
    fast('jammed', 'bool', { save: true }),
    fast('flaps', 'bool', { length: 3, save: true }),
    slow('turned', 'f64', { quantum: 0.1, save: true }),
    fast('gear', 'text', { words: ['low', 'high'], save: true }),
    inner('heat', 'f64'),
  ],
  channels: () => [{ name: 'blades', min: 0, max: 1, near: true }, { name: 'gear', min: 0, max: 1 }],
  publish(_def, s, out, at) {
    out[at] = s.speed;
    out[at + 1] = s.gear === 'high' ? 1 : 0;
  },
  fit: (_s, { p, def }) => ({ at: partPoint(p, def.at), dir: partDir(p, [0, 1, 0]) }),
  update(c, def, s) {
    const asked = s.jammed || c.amount(def.resource) <= 0 ? 0 : Math.min(1, Math.max(0, c.input('lever')));
    s.speed += ((asked - s.speed) * c.dt) / def.lag;
    if (s.speed < 1e-3 && asked === 0) s.speed = 0;
    s.turned += s.speed * c.dt;
  },
  phases: ['control'],
  forces({ fit }, def, s, _phase, out) {
    if (s.speed === 0) return;
    out.force(fit.at, { x: fit.dir.x * def.push * s.speed, y: fit.dir.y * def.push * s.speed, z: fit.dir.z * def.push * s.speed });
    out.drain(def.resource, def.burn * s.speed);
  },
  effect(_v, fit, def, _s, _input, out) {
    out.force = { x: fit.dir.x * def.push, y: fit.dir.y * def.push, z: fit.dir.z * def.push };
    out.lag = def.lag;
  },
  busy: { words: 'has a fan running', now: (_def, s) => s.speed > 0 },
  work: () => 0.25,
};

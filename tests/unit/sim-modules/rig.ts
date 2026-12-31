/**
 * What an aircraft needs to come to a deck and go off it, as kinds of module no build of the game has: wheels that roll freely and
 * hold sideways, and wings that carry it from one speed on. The tests of hooks and catapults go by these, whatever its own do.
 */
import type { ModuleDefBase } from '@/core/contracts/modules';
import { quat } from '@/core/math/quat';
import { v3, type Vec3, type Vec3Tuple } from '@/core/math/vec3';
import { type AnyKind, registerKinds } from '@/sim/modules';
import type { ModuleKind } from '@/sim/modules/kind';
import { deckBelow, into, outOf, pointOf } from '@/sim/modules/tackle';
import { partPoint } from '@/sim/vessel/geometry';

export interface CastorsDef extends ModuleDefBase {
  type: 'castors';
  /** Where each touches when its strut is out. */
  at: Vec3Tuple[];
  stroke: number;
  /** Of each: N/m and N s/m. */
  spring: number;
  damping: number;
}

const given = (x: unknown): string | null => (x === undefined ? 'given' : null);

/** Of the load on a wheel, sideways: as the tyres of the game's own jet. */
const HOLDS = 0.35;

const castors: ModuleKind<CastorsDef, { type: 'castors' }> = {
  type: 'castors',
  describes: { fields: { at: given, stroke: given, spring: given, damping: given } },
  create: () => ({ type: 'castors' }),
  fields: () => [],
  fit: (_s, { p, def }) => def.at.map((x) => partPoint(p, x)),
  phases: ['contact'],
  forces(c, def, _s, _phase, out) {
    const { support, body } = c;
    if (support === null || body === null) return;
    for (const foot of c.fit as Vec3[]) {
      const up = outOf(body, { x: 0, y: 0, z: 1 });
      const p = pointOf(c, body, foot);
      const deck = deckBelow(support, v3.addScaled(p.at, up, def.stroke), v3.neg(up), def.stroke, c.sub);
      if (deck === null) continue;
      const v = v3.sub(p.v, deck.v);
      const load = Math.max(0, def.spring * (def.stroke - deck.gap) - def.damping * v3.dot(v, deck.n));
      const side = outOf(body, { x: 1, y: 0, z: 0 });
      const slip = v3.dot(v, side);
      const hold = Math.max(-HOLDS * load, Math.min(HOLDS * load, -def.damping * slip));
      out.force(foot, into(body, v3.addScaled(v3.scale(deck.n, load), side, hold)));
    }
  },
};

export interface WingsDef extends ModuleDefBase {
  type: 'wings';
  /** From this airspeed on they carry its whole weight, m/s, while it sinks through the air; N it is pushed on with. */
  from: number;
  push: number;
}

/** Of the speed so much down is an angle at which the wings carry all. */
const SINKS = 0.025;

const wings: ModuleKind<WingsDef, { type: 'wings' }> = {
  type: 'wings',
  describes: { fields: { from: given, push: given } },
  create: () => ({ type: 'wings' }),
  fields: () => [],
  phases: ['medium'],
  forces(c, def, _s, _phase, out) {
    const { vessel, env } = c;
    const { mass, com, i } = vessel.mp;
    const up = quat.rotateInv(vessel.q, v3.normalize(vessel.r));
    const share = Math.min(1, (c.step.speed / def.from) ** 2);
    // (On its wheels it meets the air level, and its weight is on them.)
    const sinks = Math.min(1, Math.max(0, -c.step.hz / SINKS));
    out.force(com, v3.add(v3.scale(up, (sinks * share * mass * env.mu) / v3.lenSq(vessel.r)), { x: 0, y: def.push, z: 0 }));
    // It keeps its nose where it is.
    out.damping({ x: 3 * share * i[0]!, y: 3 * share * i[1]!, z: 3 * share * i[2]! });
  },
};

export interface TowDef extends ModuleDefBase {
  type: 'tow';
  /** Through the water, m/s. */
  speed: number;
}

/** What a ship is driven by: it keeps its speed over the ground whatever the water does. */
const tow: ModuleKind<TowDef, { type: 'tow' }> = {
  type: 'tow',
  describes: { fields: { speed: given } },
  create: () => ({ type: 'tow' }),
  fields: () => [],
  phases: ['medium'],
  forces(c, def, _s, _phase, out) {
    const { vessel: v, env } = c;
    const ahead = quat.rotate(v.q, v3.unitY());
    const over = v3.sub(v.v, v3.cross(env.spin, v.r));
    out.force(v.mp.com, { x: 0, y: 5 * v.mp.mass * (def.speed - v3.dot(over, ahead)), z: 0 });
  },
};

export const registerRig = (): void => registerKinds([castors, wings, tow] as AnyKind[]);

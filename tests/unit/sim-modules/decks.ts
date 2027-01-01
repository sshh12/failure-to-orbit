/** Craft that stand on four sprung legs, and are set down on another. */
import type { PartDef } from '@/core/contracts/defs';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { Vessel } from '@/sim/vessel';
import { box, type BoxKind } from '../docking/stacks';
import type { Setup } from '../sim-island/helpers';

export type At = [number, number, number];
export const corners = (x: number, y: number, z: number): At[] => [-1, 1].flatMap((sx) => [-1, 1].map((sy): At => [sx * x, sy * y, z]));

/** A craft on four sprung legs, their feet at the level of its underside. */
export function onLegs(mass: number, size: At): BoxKind {
  const at = corners(0.3 * size[0], 0.35 * size[1], -size[2]);
  const k = (mass * 9.81) / 4 / 0.1;
  const legs = at.map((f) => ({ hinge: [f[0], f[1], 0], footStowed: f, footDeployed: f, k, c: 0.8 * Math.sqrt((k * mass) / 4), stroke: 0.3, preload: 0 }));
  return { mass, size, part: { contactPoints: at.map((pos) => ({ pos, radius: 0.2, crashTolerance: 10 })), modules: [{ type: 'legs', deployTime: 1, legs }] as unknown as PartDef['modules'] } };
}

/** One of them over a place of a ship, in the axes of that, going as it goes. */
export function onDeck(s: Setup, kind: string, id: string, ship: Vessel, x: Vec3): Vessel {
  const v = box(s, 'earth', kind, id, 0, ship);
  const at = quat.rotate(ship.q, x);
  v.r = v3.add(ship.r, at);
  v.v = v3.add(ship.v, v3.cross(quat.rotate(ship.q, ship.w), at));
  for (const p of v.parts) for (const [i, m] of p.modules.entries()) if (m.type === 'legs') [m.deploy, (p.rt[i] as { target: number }).target] = [1, 1];
  return v;
}

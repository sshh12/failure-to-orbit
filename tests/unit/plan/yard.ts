/** Crafts on the ground of a body, as the server has them: the planner's own world over them, and pilots who see what stands about. */
import type { DefLibrary } from '@/core/contracts/defs';
import { DEFAULT_UNIVERSE_RULES, TICKS_PER_SECOND } from '@/core/contracts/net';
import type { TerrainProvider } from '@/core/contracts/terrain';
import { tangentFrame } from '@/core/geo/tangentPlane';
import { quat } from '@/core/math/quat';
import { G0 } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { thingAt } from '@/plan/universe';
import { createBodySystem } from '@/sim/bodies/bodySystem';
import { utOfTick } from '@/sim/clock';
import type { Vessel } from '@/sim/vessel';
import { structureOf } from '@/sim/vessel';
import { RosterHomes } from '@/sim/world/homes';
import { WorldRoster } from '@/sim/world/roster';
import { onWheels } from '../../../tools/plan/ground';
import { PILOT, type Setup, TICK0 } from '../sim-island/helpers';
import { worldIn } from './country';
import { Sky } from './sky';

/** A place of a body, in the axes that turn with it, and a heading there. */
export interface Stand {
  p: Vec3;
  /** From north, rad. */
  heading: number;
}

export const along = (p: Vec3, heading: number): Vec3 => {
  const { east, north } = tangentFrame(v3.normalize(p));
  return v3.addScaled(v3.scale(east, Math.sin(heading)), north, Math.cos(heading));
};

/** One set down on its wheels at a place of a body. */
export function standing(defs: DefLibrary, terrain: TerrainProvider, body: string, vehicle: string, { p, heading }: Stand, id = 'car'): Vessel {
  const system = createBodySystem(defs);
  const { radius, mu } = defs.bodies[body]!;
  const { v, lowest } = onWheels(defs, vehicle, TICK0, id, PILOT, mu / radius ** 2 / G0);
  const dir = v3.normalize(p);
  const up = terrain.normalAt(body, dir, 3);
  const nose = v3.normalize(v3.reject(along(p, heading), up));
  const turn = system.orientation(body, utOfTick(TICK0));
  v.r = quat.rotate(turn, v3.addScaled(v3.scale(dir, Math.max(v3.len(p), radius + terrain.heightAt(body, dir))), up, 0.02 - lowest));
  v.q = quat.normalize(quat.mul(turn, quat.fromBasis(v3.cross(nose, up), nose, up)));
  const spin = system.spin(body);
  v.v = v3.cross(spin, v.r);
  v.w = quat.rotateInv(v.q, spin);
  return v;
}

/** Its up against the vertical, rad. */
const leanOf = ({ q, r }: Vessel): number => Math.acos(Math.min(1, v3.dot(quat.rotate(q, v3.unitZ()), v3.normalize(r))));

export class Yard {
  readonly sky: Sky;
  /** The most any of them has leant over, rad. */
  lean = 0;

  constructor(
    readonly defs: DefLibrary,
    readonly terrain: TerrainProvider,
    readonly body: string,
    vessels: readonly Vessel[],
  ) {
    const system = createBodySystem(defs);
    const roster = new WorldRoster(defs, { slot: () => null, ground: (id, dir) => (id === body ? terrain.heightAt(id, dir) : 0), settlement: () => null });
    const s: Setup = { defs, system, deps: { defs, system, terrain, rules: DEFAULT_UNIVERSE_RULES, homes: new RosterHomes(defs, roster) } };
    const around = (r: Vec3, reach: number, but: string): Vessel[] =>
      this.sky.island.members.map((m) => m.vessel).filter((v) => !v.crafts.some((c) => c.craftId === but) && v3.dist(v.r, r) <= reach + structureOf(v).boundingRadius);
    const world = worldIn(defs, {
      terrain, system, roster,
      liveTick: () => this.sky.island.tick,
      craftAt: (id) => {
        const vessel = this.sky.vessel(id);
        return vessel ? { vessel, craft: vessel.crafts.findIndex((c) => c.craftId === id), body, r: vessel.r, v: vessel.v, q: vessel.q, tick: this.sky.island.tick } : null;
      },
      about: (id, r, _tick, reach, but) => (id === body ? around(r, reach, but).map((v) => v.crafts[0]!.craftId) : []),
    });
    this.sky = new Sky(s, vessels, body, { ground: world.ground, resolve: world.resolve, route: world.route, craft: world.craft });
    this.sky.about = (craft, reach) => around(this.sky.state(craft).r, reach, craft).map((vessel) => thingAt({ vessel, r: vessel.r, v: vessel.v, q: vessel.q }));
  }

  /** So many seconds in which nobody does anything. */
  rest(seconds: number): this {
    for (let i = seconds * TICKS_PER_SECOND; i > 0; i--) this.sky.island.step();
    return this;
  }

  /** For so many seconds, or until everybody is through. */
  run(seconds: number, each?: () => void): this {
    const { island } = this.sky;
    this.sky.run(seconds, () => {
      for (const { vessel } of island.members) this.lean = Math.max(this.lean, leanOf(vessel));
      each?.();
    });
    return this;
  }

  /** Where one is and how it stands. */
  at(craft: string): Stand & { speed: number; leans: number } {
    const { island, s } = this.sky;
    const vessel = this.sky.vessel(craft)!;
    const { r, v, q } = vessel;
    const turned = s.system.orientation(this.body, island.ut);
    const p = quat.rotateInv(turned, r);
    const nose = quat.rotateInv(turned, quat.rotate(q, v3.unitY()));
    const { east, north } = tangentFrame(v3.normalize(p));
    return { p, heading: Math.atan2(v3.dot(nose, east), v3.dot(nose, north)), speed: v3.len(v3.sub(v, v3.cross(s.system.spin(this.body), r))), leans: leanOf(vessel) };
  }
}

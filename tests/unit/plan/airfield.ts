/** Aircraft over ground with the game's own runways on it, or over a sea with a ship under way: each flown by the pilot of its goal through the planner's own world. */
import type { DefLibrary } from '@/core/contracts/defs';
import type { Goal, PlaceRef, PlanWorld } from '@/core/contracts/plan';
import type { TerrainProvider } from '@/core/contracts/terrain';
import { fullSteps } from '@/core/controls/bind';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { overGround, turnsOf, type Over } from '@/plan/laws/air';
import { lieOn, strips, wayTo, type Lie } from '@/plan/laws/funnel';
import { controlProfiles } from '@/sim/control/stations';
import { utOfTick } from '@/sim/clock';
import { structureOf, type Vessel } from '@/sim/vessel';
import { stripsOfSite } from '@/sim/world/strips';
import { WorldRoster } from '@/sim/world/roster';
import { onWheels } from '../../../tools/plan/ground';
import { flatTerrain } from '../session/fixtures';
import { PILOT, setup, TICK0, type Setup } from '../sim-island/helpers';
import { worldIn } from './country';
import { type Pilot, Sky } from './sky';

export const BODY = 'earth';
/** The country lies so high round its runways, m. */
const LAND = 5;

/** Level country, and the runways of the game in it as they are paved. */
export function plain(defs: DefLibrary, hills: (dir: Vec3) => number = () => LAND): TerrainProvider {
  const body = defs.bodies[BODY]!;
  const paved = Object.values(defs.sites).filter((s) => s.bodyId === BODY).flatMap((s) => stripsOfSite(body, s)).filter((s) => s.way === 'runway');
  const height = (_: string, dir: Vec3): number => {
    const p = v3.scale(v3.normalize(dir), body.radius);
    for (const { axis, width } of paved) {
      const [a, b] = [axis[0]!, axis[axis.length - 1]!];
      const along = v3.sub(b, a);
      const t = v3.dot(v3.sub(p, a), along) / v3.lenSq(along);
      if (t < -0.1 || t > 1.1 || v3.len(v3.reject(v3.reject(v3.sub(p, a), v3.normalize(along)), v3.normalize(a))) > width) continue;
      return v3.len(a) + Math.min(1, Math.max(0, t)) * (v3.len(b) - v3.len(a)) - body.radius;
    }
    return hills(dir);
  };
  return { ...flatTerrain(defs), heightAt: height, stableHeightAt: height };
}

/** Where an aircraft begins: seen from a strip, m before where its glide path meets it, right of its middle and over the path; or standing so far along it. */
export interface Begins {
  out: number;
  off?: number;
  over?: number;
  /** m/s through the air, and rad its nose is to the right of the strip. */
  speed?: number;
  askew?: number;
  stands?: boolean;
  /** Share of a full load. */
  fuel?: number;
}

export class Airfield {
  readonly sky: Sky;
  readonly world: PlanWorld;

  constructor(
    readonly defs: DefLibrary,
    s: Setup = setup(defs),
    vessels: readonly Vessel[] = [],
  ) {
    const { terrain } = s.deps;
    const around = (r: Vec3, reach: number, but: string): string[] =>
      this.sky.island.members.map((m) => m.vessel).filter((v) => !v.crafts.some((c) => c.craftId === but) && v3.dist(v.r, r) <= reach + structureOf(v).boundingRadius).map((v) => v.crafts[0]!.craftId);
    this.world = worldIn(defs, {
      terrain, system: s.system,
      roster: new WorldRoster(defs, { slot: () => null, ground: (id, dir) => terrain.heightAt(id, dir), settlement: () => null }),
      liveTick: () => this.sky.island.tick,
      craftAt: (id) => {
        const vessel = this.sky.vessel(id);
        return vessel ? { vessel, craft: vessel.crafts.findIndex((c) => c.craftId === id), body: BODY, r: vessel.r, v: vessel.v, q: vessel.q, tick: this.sky.island.tick } : null;
      },
      about: (_body, r, _tick, reach, but) => around(r, reach, but),
    });
    const { ground, resolve, route, craft, near } = this.world;
    this.sky = new Sky(s, vessels, BODY, { ground, resolve, route, craft, near });
  }

  /** One over the ground. */
  over(id: string): Over {
    const { island } = this.sky;
    return overGround(turnsOf(this.world, BODY, island.tick), this.sky.state(id));
  }

  /** How one lies to a strip now. */
  lie(id: string, at: PlaceRef): Lie {
    const way = wayTo(at, this.sky.island.tick, this.world)!;
    return lieOn(way, this.over(id), strips(way, this.sky.island.tick));
  }

  /** An aircraft with nobody in it joins the island. */
  put(vehicle: string, id: string, at: PlaceRef, { out, off = 0, over = 0, speed = 80, askew = 0, stands = false, fuel = 1 }: Begins): Vessel {
    const { island, s } = this.sky;
    const way = wayTo(at, island.tick, this.world)!;
    const frame = strips(way, island.tick);
    const lie = lieOn(way, { p: v3.zero(), v: v3.zero() }, frame);
    const { v, lowest } = onWheels(s.defs, vehicle, TICK0, id, PILOT, 1);
    if (fuel !== 1) for (const p of v.parts) for (let i = 0; i < p.resources.length; i++) p.resources[i]! *= fuel;
    const { radius } = way.turns;
    const flat = v3.addScaled(v3.addScaled(lie.aim, lie.along, -out), lie.side, off);
    const up = v3.normalize(flat);
    const ground = stands ? (way.frame.kind === 'body' ? radius + s.deps.terrain.heightAt(BODY, up) : v3.len(lie.aim)) : v3.len(lie.aim);
    const height = stands ? ground - lowest + 0.02 : ground + out * Math.tan(way.glide) + over;
    const level = v3.normalize(v3.reject(v3.addScaled(v3.scale(lie.along, Math.cos(askew)), lie.side, Math.sin(askew)), up));
    const nose = stands ? level : v3.addScaled(v3.scale(level, Math.cos(0.06)), up, Math.sin(0.06));
    const right = v3.normalize(v3.cross(nose, up));
    const axes = s.system.orientation(BODY, utOfTick(island.tick));
    const spin = s.system.spin(BODY);
    v.r = quat.rotate(axes, v3.scale(up, height));
    v.q = quat.normalize(quat.mul(axes, quat.fromBasis(right, nose, v3.cross(right, nose))));
    v.v = v3.add(v3.cross(spin, v.r), quat.rotate(axes, v3.add(v3.scale(level, stands ? 0 : speed), stands ? frame.v : v3.zero())));
    v.w = quat.rotateInv(v.q, spin);
    island.add(v);
    // (Put down, it sinks on to its wheels.)
    if (stands) for (let i = 0; i < 120; i++) island.step();
    return v;
  }

  /** A goal is given to one; in the air its engine runs when the pilot takes it over. */
  auto(id: string, goal: Goal): Pilot {
    const pilot = this.sky.auto(id, goal);
    const v = this.sky.vessel(id)!;
    if (this.sky.state(id).landed) return pilot;
    const station = v.parts.flatMap((p) => p.stations ?? []).find((x) => x.goal === pilot.record.id)!;
    const { channels } = [...controlProfiles(this.defs).values()].find((p) => p.number === station.controls.profile)!.def;
    const i = channels.findIndex((c) => c.id === 'engine');
    station.controls.values[i] = station.applied[i] = fullSteps(channels[i]!);
    for (const p of v.parts) for (const m of p.modules) if (m.type === 'airEngine') Object.assign(m, { lit: true, n1: 0.4 });
    return pilot;
  }
}

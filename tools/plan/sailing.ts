/**
 * A SHIP SAILED BY HAND IN THE SIMULATION, for her trials: alone on a deep, flat sea without end, somebody at her helm who says what a
 * page would say, and how she moves.
 */
import type { DefLibrary, SurfaceDef } from '@/core/contracts/defs';
import type { HullModuleDef } from '@/core/contracts/machines';
import { DEFAULT_UNIVERSE_RULES } from '@/core/contracts/net';
import type { TerrainProvider } from '@/core/contracts/terrain';
import { fullSteps } from '@/core/controls/bind';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { createBodySystem } from '@/sim/bodies/bodySystem';
import { utOfTick } from '@/sim/clock';
import { controlProfiles, type Profile } from '@/sim/control/stations';
import { loadOf } from '@/sim/hull/afloat';
import { assistPull, HARBOUR_ASSIST } from '@/sim/hull/assist';
import { buildHull, type Hull } from '@/sim/hull/build';
import { createIsland, type Island, type IslandInput } from '@/sim/island';
import { assembleVessel, computeMassProps, type Vessel } from '@/sim/vessel';
import type { Handling } from './trials';

const TICKS = 120;
const TICK0 = 112_588_900_005;
const CAPTAIN = 'captain';
const SHIP = 'ship';
/** The bottom of the sea, m. */
const DEPTH = -4000;

function seabed(defs: DefLibrary): TerrainProvider {
  const there = { residentLevel: 0, availableLevel: 0, effectiveLevel: 0, complete: true };
  const ok = Promise.resolve({ ok: true as const });
  const surface = defs.surfaces.classes[defs.surfaces.default] as SurfaceDef;
  return {
    heightAt: () => DEPTH,
    stableHeightAt: () => DEPTH,
    normalAt: (_body, dir) => v3.normalize(dir),
    surfaceKind: () => 'water',
    surfaceAt: () => surface,
    bodyLoaded: () => true,
    loadBody: () => ok,
    loadDisc: () => ok,
    ensureLoaded: () => Promise.resolve(),
    release: () => undefined,
    prewarmCollision: () => 0,
    residency: () => there,
    elevationRange: () => ({ min: DEPTH, max: 0 }),
    stableSurfaceBound: () => 0,
    stableSurfaceBoundAt: () => 0,
  } as TerrainProvider;
}

export class Sailing {
  readonly #island: Island;
  readonly #vessel: Vessel;
  readonly #profile: Profile;
  readonly #spin: Vec3;
  #seq = 0;
  /** She and the water she takes along; her own inertia. */
  readonly hull: Hull;
  readonly inertia: Vec3;
  /** m ahead since the start. */
  gone = 0;

  constructor(defs: DefLibrary, vehicle: string) {
    const sea = Object.values(defs.bodies).find((b) => b.ocean);
    if (sea === undefined) throw new Error('there is no sea to sail on');
    const calm: DefLibrary = { ...defs, bodies: { ...defs.bodies, [sea.id]: { ...sea, ocean: { ...sea.ocean!, swell: [] } } } };
    const system = createBodySystem(calm);
    this.#spin = system.spin(sea.id);
    this.#island = createIsland({ defs: calm, system, terrain: seabed(calm), rules: DEFAULT_UNIVERSE_RULES }, { id: 'trial', tick: TICK0, bodyId: sea.id, mode: 'authoritative' });
    const v = assembleVessel(calm, vehicle, { stagesAlreadyFired: 0, craft: { craftId: SHIP, ownerId: CAPTAIN, joinedTick: TICK0 } });
    computeMassProps(v);
    v.surface = 'none';
    v.hold = null;
    // On the equator, level at her waterline, her bow to the north.
    v.r = { x: system.body(sea.id).radius + sea.ocean!.seaLevel, y: 0, z: 0 };
    v.q = quat.fromBasis({ x: 0, y: 1, z: 0 }, { x: 0, y: 0, z: 1 }, { x: 1, y: 0, z: 0 });
    v.v = v3.cross(this.#spin, v.r);
    v.w = quat.rotateInv(v.q, this.#spin);
    const turned = system.orientation(sea.id, utOfTick(TICK0));
    [v.r, v.q, v.v] = [quat.rotate(turned, v.r), quat.mul(turned, v.q), quat.rotate(turned, v.v)];
    this.#vessel = v;
    const def = v.parts.flatMap((p) => p.def.modules).find((m): m is HullModuleDef => m.type === 'hull');
    if (def === undefined) throw new Error(`"${vehicle}" does not float`);
    const { mu, radius } = system.body(sea.id);
    const load = loadOf(v.parts, 0);
    this.inertia = load.inertia;
    this.hull = buildHull(def, load, { density: sea.ocean!.density, gravity: mu / (radius * radius) });
    this.#island.add(v);
    const id = v.parts.flatMap((p) => p.def.form?.stations ?? []).find((s) => s.helm)?.profile;
    const profile = id === undefined || id === null ? undefined : controlProfiles(calm).get(id);
    if (profile === undefined) throw new Error(`nobody can steer "${vehicle}"`);
    this.#profile = profile;
    this.#say({ kind: 'station', account: CAPTAIN, vesselId: v.id, craftId: null, key: null, item: null, number: 1 });
    // (By hand alone: her laws are written with these numbers.)
    this.#say({ kind: 'act', station: 1, action: profile.def.actions.findIndex((a) => a.does === 'assist'), arg: { kind: 'number', value: 0 } });
    this.levers({});
  }

  #say(what: object): void {
    const got = this.#island.applyInput({ ...what, tick: this.#island.tick, accountId: CAPTAIN, seq: ++this.#seq } as IslandInput);
    if (!got.accepted) throw new Error(`the helm is refused: ${got.reason}`);
  }

  /** The levers by name, -1..1; the others at rest. */
  levers(at: Readonly<Record<string, number>>): void {
    this.#say({ kind: 'controls', station: 1, controls: { profile: this.#profile.number, values: this.#profile.def.channels.map((c) => Math.round((at[c.id] ?? 0) * fullSteps(c))) } });
  }

  /** Speed ahead and to starboard, m/s, and turning to starboard, rad/s, over the ground. */
  read(): { ahead: number; aside: number; turning: number } {
    const { r, v, q, w } = this.#vessel;
    const over = quat.rotateInv(q, v3.sub(v, v3.cross(this.#spin, r)));
    return { ahead: over.y, aside: over.x, turning: -(w.z - quat.rotateInv(q, this.#spin).z) };
  }

  /** Steps until `done`; the seconds it took. */
  until(done: () => boolean, most: number): number {
    for (let k = 0; k < most * TICKS; k++) {
      if (done()) return k / TICKS;
      this.#step();
    }
    throw new Error(`a trial does not end in ${most} s`);
  }

  run(seconds: number): void {
    for (let k = 0; k < seconds * TICKS; k++) this.#step();
  }

  #step(): void {
    this.#island.step();
    this.gone += this.read().ahead / TICKS;
  }

}

/** Nobody waits longer for a ship to come to her speed or to come round, s. */
const LONGEST = 1800;

/** Every number a plan and a law at sea need (`HANDLING.sea` of src/plan/state.ts; src/sim/control/laws/sail.ts). */
export function seaTrials(defs: DefLibrary, vehicle: string): Handling {
  const s = new Sailing(defs, vehicle);
  const { length, beam } = s.hull.def.waterline;

  s.levers({ bells: 1 });
  let before = -1;
  s.until(() => {
    const { ahead } = s.read();
    s.run(5);
    const gained = s.read().ahead - ahead;
    const done = gained < 0.002 && before >= 0;
    before = gained;
    return done;
  }, LONGEST);
  const topSpeed = s.read().ahead;
  const from = s.gone;
  s.levers({ bells: -1 });
  s.until(() => s.read().ahead < 0.05, LONGEST);
  const stoppingDistance = s.gone - from;

  // Hard over at full speed: how far to the side she is when she comes back the other way.
  const t = new Sailing(defs, vehicle);
  t.levers({ bells: 1 });
  t.until(() => t.read().ahead > 0.98 * topSpeed, LONGEST);
  t.levers({ bells: 1, rudder: 1 });
  let turned = 0;
  let turnDiameter = 0;
  t.until(() => {
    const { ahead, aside, turning } = t.read();
    turned += turning / TICKS;
    turnDiameter += (ahead * Math.sin(turned) + aside * Math.cos(turned)) / TICKS;
    return turned >= Math.PI;
  }, LONGEST);

  // What the harbour's tugs give her and the water she takes along: they are a rule and no part of her.
  const { hull, inertia } = s;
  const sideForce = assistPull(hull, HARBOUR_ASSIST);
  const sideAccel = sideForce / (hull.mass + hull.added.linear.x);
  const turnAccel = (sideForce * HARBOUR_ASSIST.arm * length) / (inertia.z + hull.added.angular.z);
  return { length, beam, topSpeed, stoppingDistance, turnDiameter, sideForce, sideAccel, turnAccel };
}

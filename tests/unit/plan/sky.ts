/** Crafts in one island above a body, each flown by the pilot of its goal with nobody at its controls: what a server does, without one. */
import type { DefLibrary, VehicleDef } from '@/core/contracts/defs';
import type { CraftId } from '@/core/contracts/ids';
import type { Capabilities, Goal, GoalRecord, LegOutput, PlanAnswer, PlanState, PlanWorld, SeenCraft, SeenThing } from '@/core/contracts/plan';
import type { SimEvent } from '@/core/contracts/sim';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { Flyer, type FlyerWish, handsFor, seen, stateOf } from '@/plan/flyer';
import { LEGS } from '@/plan/legs';
import { plan } from '@/plan/plan';
import { capabilitiesOf, isWith, portsSeen } from '@/plan/state';
import { controlProfiles, placesOf, type Profile } from '@/sim/control/stations';
import type { Island } from '@/sim/island';
import { makeOrbit, propagate } from '@/sim/orbit';
import { structureOf, type Vessel } from '@/sim/vessel';
import type { StationRuntime } from '@/sim/vessel/types';
import { nameOfPart } from '@/sim/vessel/ids';
import { fakePlanWorld } from '@/core/fakes/planWorld';
import { dockMerge, snapPose } from '@/sim/vessel/dock';
import { portOf } from '../docking/dockScenes';
import { craft, type Orbit } from '../docking/scenes';
import { islandAt, type Setup, TICK0 } from '../sim-island/helpers';

const NEAR = 1000;

export interface Pilot {
  craft: CraftId;
  flyer: Flyer;
  record: GoalRecord;
  end: Extract<FlyerWish, { kind: 'held' | 'done' | 'failed' }> | null;
  /** Every plan it was given. */
  plans: PlanAnswer[];
  /** Kinds of leg in the order in which they were flown. */
  legs: string[];
  asked: NonNullable<LegOutput['ask']>[];
  caps: Capabilities;
}

export class Sky {
  readonly island: Island;
  readonly world: PlanWorld;
  readonly pilots: Pilot[] = [];
  /** What the books of a place say to a craft that asks to be entered: null is yes. */
  books: (ask: NonNullable<LegOutput['ask']>) => string | null = () => null;
  /** What else a pilot sees within so many metres of itself: what it could run into. */
  about: ((craft: CraftId, reach: number) => Iterable<SeenThing>) | undefined;
  /** What happened in the island while it ran. */
  readonly events: SimEvent[] = [];
  /** Ticks its clock is before everybody's, until a pilot goes back to that. */
  ahead = 0;
  /** Ticks after which a craft hears what its pilot says, as over a slow line. */
  late = 0;
  private readonly said: { at: number; hear: () => void }[] = [];
  private seq = 0;

  constructor(
    readonly s: Setup,
    vessels: readonly Vessel[],
    readonly body = 'earth',
    about: Partial<PlanWorld> = {},
  ) {
    this.island = islandAt(s, body);
    for (const v of vessels) this.island.add(v);
    const { island } = this;
    this.world = fakePlanWorld({
      system: s.system,
      craft: (id, tick) => this.craft(id, tick),
      near: (at) => {
        const others = this.island.members.flatMap(({ vessel }) => {
          const joined = vessel.crafts.some((c) => c.craftId === at.craft);
          return vessel.crafts.map((c) => c.craftId).filter((id) => !joined || !isWith(at, id));
        });
        const by = others.map((id) => ({ id, away: v3.dist(this.craft(id, at.tick)!.r, at.r) })).sort((a, b) => a.away - b.away)[0];
        return by !== undefined && by.away < NEAR ? by.id : null;
      },
      around: (id, tick, reach) =>
        this.island.members.flatMap(({ vessel: { crafts } }) => {
          const { craftId } = crafts[0]!;
          if (crafts.some((c) => c.craftId === id) || v3.dist(this.craft(craftId, tick)!.r, this.craft(id, tick)!.r) >= reach) return [];
          const pilot = this.pilots.find((p) => p.end === null && crafts.some((c) => c.craftId === p.craft));
          return [{ craft: craftId, errand: pilot?.flyer.errand ?? null }];
        }),
      ...about,
    });
    Object.defineProperty(this.world, 'liveTick', { get: () => island.tick - this.ahead });
  }

  vessel(id: CraftId): Vessel | undefined {
    return this.island.members.find((m) => m.vessel.crafts.some((c) => c.craftId === id))?.vessel;
  }

  craft(id: CraftId, tick = this.island.tick): SeenCraft | null {
    const vessel = this.vessel(id);
    const env = vessel && this.island.environmentOf(vessel.id);
    if (!vessel || !env) return null;
    const { origin } = env;
    const { com } = vessel.mp;
    const r = v3.add(origin ? v3.add(vessel.r, origin.r) : vessel.r, quat.rotate(vessel.q, com));
    const v = v3.add(origin ? v3.add(vessel.v, origin.v) : vessel.v, quat.rotate(vessel.q, v3.cross(vessel.w, com)));
    const dt = (tick - this.island.tick) / TICKS_PER_SECOND;
    const at = dt === 0 ? { r, v } : propagate(makeOrbit(this.body, this.s.system.body(this.body).mu, r, v, 0), dt);
    const turned = v3.scale(quat.rotate(vessel.q, vessel.w), dt);
    return { ...at, q: dt === 0 ? { ...vessel.q } : quat.normalize(quat.mul(quat.fromRotVec(turned), vessel.q)), w: { ...vessel.w }, body: this.body, radius: structureOf(vessel).boundingRadius, ports: portsSeen(vessel, vessel.crafts.findIndex((c) => c.craftId === id)) };
  }

  state(id: CraftId): PlanState {
    const vessel = this.vessel(id)!;
    return stateOf(vessel, this.island.environmentOf(vessel.id)!, this.island.tick, vessel.crafts.findIndex((c) => c.craftId === id));
  }

  caps(id: CraftId): Capabilities {
    const vessel = this.vessel(id)!;
    return capabilitiesOf(this.s.defs, vessel, vessel.crafts.findIndex((c) => c.craftId === id));
  }

  plan(id: CraftId, goal: Goal): PlanAnswer {
    return plan(this.state(id), this.caps(id), this.world, goal, this.island.tick);
  }

  /** The goal has the station the craft is flown from, and a pilot flies it. */
  auto(craft: CraftId, goal: Goal): Pilot {
    const vessel = this.vessel(craft)!;
    const { island } = this;
    const id = `goal-${this.pilots.length + 1}`;
    const part = vessel.parts.findIndex((p) => vessel.crafts[p.craft]!.craftId === craft && placesOf(p.def).some((x) => x.helm));
    const item = placesOf(vessel.parts[part]!.def).find((x) => x.helm)!.item;
    const was = this.pilots.findIndex((p) => p.craft === craft);
    if (was >= 0) this.pilots.splice(was, 1);
    const done = island.applyInput({ kind: 'engage', key: nameOfPart(vessel, part), item, goal: id, groups: 0xff, confirm: false, tick: island.tick, accountId: id, seq: ++this.seq });
    if (!done.accepted) throw new Error(done.reason);
    const record: GoalRecord = {
      format: 1, id, owner: 'owner', enter: null, craft, tasks: [{ craft, goal }], task: 0, after: [], at: 0, state: 'flying', heldBy: null, dueUpMs: null, reason: null,
      leg: null, coast: 'live', learned: {}, failures: 0, endsUpMs: 0, version: 1,
    };
    const pilot: Pilot = { craft, flyer: new Flyer(LEGS, record), record, end: null, plans: [], legs: [], asked: [], caps: this.caps(craft) };
    this.pilots.push(pilot);
    return pilot;
  }

  /** Until every pilot is through, or for so many seconds. */
  run(seconds: number, each?: () => void): void {
    const end = this.island.tick + seconds * TICKS_PER_SECOND;
    for (; this.island.tick < end && this.pilots.some((p) => p.end === null); this.events.push(...this.island.step().events)) {
      if (this.island.tick % 4 !== 0) continue;
      for (const pilot of this.pilots) if (pilot.end === null) this.fly(pilot);
      while (this.said.length > 0 && this.said[0]!.at <= this.island.tick) this.said.shift()!.hear();
      each?.();
    }
  }

  private station(vessel: Vessel, goal: string): StationRuntime | null {
    for (const part of vessel.parts) for (const at of part.stations ?? []) if (at.goal === goal) return at;
    return null;
  }

  private fly(pilot: Pilot): void {
    const { craft, flyer, record } = pilot;
    const vessel = this.vessel(craft);
    const station = vessel && this.station(vessel, record.id);
    if (!vessel || !station) {
      pilot.end = { kind: 'failed', why: 'The ship is lost.' };
      return;
    }
    const profile = [...controlProfiles(this.s.defs).values()].find((p) => p.number === station.controls.profile)!;
    const state = this.state(craft);
    const wishes = flyer.step(seen({ vessel, state, caps: pilot.caps, body: this.s.system.body(this.body), station, profile, ahead: this.ahead / TICKS_PER_SECOND, craft: vessel.crafts.findIndex((c) => c.craftId === craft), others: (id) => this.craft(id), ...(this.about && { about: (reach) => this.about!(craft, reach) }) }));
    for (const wish of wishes) {
      if (wish.kind === 'fly') this.said.push({ at: this.island.tick + this.late, hear: () => this.press(vessel, station, profile, record.id, craft, wish.out) });
      else if (wish.kind === 'ask') {
        pilot.asked.push(wish.ask);
        flyer.told(this.books(wish.ask));
      } else if (wish.kind === 'plan') {
        pilot.caps = this.caps(craft);
        const answer = plan(this.state(craft), pilot.caps, this.world, flyer.goal, this.island.tick);
        pilot.plans.push(answer);
        flyer.take(answer);
      } else if (wish.kind === 'time') {
        if (wish.ask.kind === 'home') this.ahead = 0;
      } else pilot.end = wish;
    }
    const kind = record.leg?.kind;
    if (kind !== undefined && pilot.legs.at(-1) !== kind) pilot.legs.push(kind);
  }

  private press(vessel: Vessel, station: StationRuntime, profile: Profile, goal: string, craft: CraftId, wants: LegOutput): void {
    const { island } = this;
    const by = { station: 0, tick: island.tick, accountId: goal } as const;
    const { values, presses } = handsFor(wants, vessel, craft, station, profile);
    if (values !== null) island.applyInput({ ...by, kind: 'controls', controls: { profile: profile.number, values }, seq: ++this.seq });
    for (const { action, arg } of presses) {
      const done = island.applyInput({ ...by, kind: 'act', action, arg, seq: ++this.seq });
      if (done.outcome?.ok === false || !done.accepted) this.refused.push(`${profile.def.actions[action]!.id}: ${done.reason ?? JSON.stringify(done.outcome)}`);
    }
  }
  readonly refused: string[] = [];
}

// ------------------------------------------------------------------------------------------------ a tug

export const TUG = 'test-tug';
const ROOM = 'test-room';
const QUADS = [[1, 225, 1], [1, 315, -1], [-1, 45, -1], [-1, 135, 1]] as const;

/** The library with a short tug that nobody can sit in, its port on its nose, and a room of a base that weighs `kg`. */
export function withTug(defs: DefLibrary, kg = 13_000): DefLibrary {
  const base = defs.vehicles['module-hab']!;
  const [hull, ...rest] = base.parts;
  const fittings = rest.reduce((sum, p) => sum + defs.parts[p.def]!.dryMass, 0);
  const stageGroup = 'tug';
  const quads = QUADS.map(([x, , z], i) => ({
    id: `quad-${i}`, def: 'rcs-quad-440', parent: 'body', position: [x * 1.414214, 1.5, z * 1.414214] as [number, number, number], rotationDeg: [-90, QUADS[i]![1], 0] as [number, number, number], stageGroup,
  }));
  const tug: VehicleDef = {
    id: TUG, name: 'Tug', kind: 'launcher',
    parts: [
      { id: 'body', def: 'plover-sm', parent: null, stageGroup },
      { id: 'ring', def: 'avionics-ring-4', parent: 'body', parentNode: 'top', node: 'bottom', stageGroup },
      { id: 'port', def: 'dock-port-h', parent: 'ring', parentNode: 'top', node: 'bottom', stageGroup },
      { id: 'engine', def: 'lyra-a', parent: 'body', parentNode: 'engine', node: 'top', stageGroup },
      ...quads,
    ],
    stageGroups: [{ id: stageGroup, label: 'Tug' }],
    stages: [
      { label: 'Thrusters', icon: 'decoupler', actions: [{ kind: 'enableRcs', parts: quads.map((q) => q.id), delay: 0 }] },
      { label: 'Engine', icon: 'engine', actions: [{ kind: 'igniteEngines', parts: ['engine'], delay: 0 }] },
    ],
    abort: [], actionGroups: {}, crew: [], cockpit: null, cameras: { chase: { defaultDistance: 20, minDistance: 5, maxDistance: 400 } },
  };
  const room: VehicleDef = { ...base, id: ROOM, parts: [{ ...hull!, def: ROOM }, ...rest] };
  return { ...defs, parts: { ...defs.parts, [ROOM]: { ...defs.parts[hull!.def]!, id: ROOM, dryMass: kg - fittings } }, vehicles: { ...defs.vehicles, [TUG]: tug, [ROOM]: room } };
}

/** A tug in orbit; `load`: with the room of that id on its port. */
export function tug(defs: DefLibrary, id: CraftId, orbit: Orbit, load: CraftId | null = null): Vessel {
  const v = craft(defs, TUG, id, orbit, v3.zero(), v3.zero(), quat.identity(), 1);
  if (load === null) return v;
  const room = craft(defs, ROOM, load, orbit, v3.zero(), v3.zero(), quat.identity(), 0);
  for (const c of room.crafts) c.ownerId = v.crafts[0]!.ownerId;
  const [a, b] = [portOf(v, 'port'), portOf(room, 'a')];
  dockMerge(v, room, a.part, b.part, TICK0, snapPose(v, room, a.part, b.part), 'stowed');
  v.v = v3.clone(orbit.v);
  v.w = v3.zero();
  return v;
}

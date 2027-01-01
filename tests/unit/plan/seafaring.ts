/** A ship of the game in a harbour with a pier, flown by the planner and the pilot of the goals, and somebody at her helm who may take her. */
import { expect } from 'vitest';
import type { CraftId } from '@/core/contracts/ids';
import type { Goal, GoalRecord, PlaceRef, PlanAnswer, PlanState, PlanWorld } from '@/core/contracts/plan';
import { clamp } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { Flyer, type FlyerWish, handsFor, seen as seenBy, stateOf } from '@/plan/flyer';
import { LEGS } from '@/plan/legs';
import { plan } from '@/plan/plan';
import { capabilitiesOf } from '@/plan/state';
import type { CraftAt } from '@/plan/universe';
import { controlProfiles, type Profile } from '@/sim/control/stations';
import type { Island } from '@/sim/island';
import type { Vessel } from '@/sim/vessel';
import type { StationRuntime } from '@/sim/vessel/types';
import { board, FACE, type Harbour, hands, holdOf, type Lie, MIDDLE, pier, say, SEA, seaAt, seen, ship, way } from '../sim-modules/harbour';
import { worldIn } from './country';

export const HAND = 'pilot';
const GOAL = 'goal-1';
/** A berth is asked for by the fenders of its span. */
export const berthAt = (span: number): Goal => ({ kind: 'reach', at: { kind: 'craft', craft: `span-${span}`, drive: 'fender' }, arrive: 'stop' });

/** m along the pier from the middle of a span to hers. */
export const berthOff = (voyage: Voyage, span: number): number => voyage.place.y - 33 * (span - 4.5);

/** The pier at the water, with the pontoon its fenders are on, m from its middle. */
const PIER = { west: -10.1, east: FACE - 0.48, y: 5 * 33 };
/** So near she is as good as touching, m: fenders give, and she rolls. */
const TOUCHES = 0.1;

/** From a point to a box about the origin, m; inside it less than nothing. */
function outside(x: number, a: number, y: number, b: number): number {
  const [u, v] = [Math.abs(x) - a, Math.abs(y) - b];
  return u <= 0 && v <= 0 ? Math.max(u, v) : Math.hypot(Math.max(u, 0), Math.max(v, 0));
}

export class Voyage {
  readonly island: Island;
  readonly world: PlanWorld;
  /** Its step card, line by line. */
  readonly said: string[] = [];
  /** The fastest that her bow or her stern came to the fenders, m/s. */
  touch = 0;
  /** The least there ever was between her and the pier behind them, m. */
  nearest = Infinity;
  private was: [number, number] = [Infinity, Infinity];
  /** How the goal ended. */
  end: Extract<FlyerWish, { kind: 'held' | 'done' | 'failed' }> | null = null;
  private flyer: Flyer | null = null;
  private record: GoalRecord | null = null;
  private readonly profile: Profile;
  readonly length: number;
  private readonly beam: number;

  constructor(
    readonly h: Harbour,
    readonly vehicle: string,
    lie: Lie,
    /** Those that lie still from the beginning. */
    ...others: { vehicle: string; lie: Lie }[]
  ) {
    this.island = seaAt(h);
    for (const other of others) this.island.add(ship(h, other.vehicle, other.vehicle, other.lie));
    this.island.add(ship(h, vehicle, vehicle, lie));
    this.profile = controlProfiles(h.defs).get('ship')!;
    ({ length: this.length, beam: this.beam } = h.defs.vehicles[vehicle]!.handling! as { length: number; beam: number });
    const town = { ...pier(h.radius), site: { id: null, ...MIDDLE, heading: 0 } };
    this.world = worldIn(h.defs, { terrain: h.deps.terrain, system: h.system, liveTick: () => this.island.tick, craftAt: (id) => this.at(id), about: (_body, _r, _tick, _reach, but) => this.island.members.map((m) => m.vessel.id).filter((id) => id !== but), town: (id) => (id === town.id ? town : null), towns: () => [town] });
    this.run(1);
    board(this.island, vehicle, HAND);
  }

  get vessel(): Vessel {
    return this.island.member(this.vehicle)!.vessel;
  }

  get station(): StationRuntime {
    return this.vessel.parts.flatMap((p) => p.stations ?? [])[0]!;
  }

  get state(): PlanState {
    return stateOf(this.vessel, this.island.environmentOf(this.vehicle)!, this.island.tick);
  }

  /** m between her side and the fenders at her bow and at her stern, or as near to these as the pier goes; less than nothing: pressed in; Infinity: no part of her is before it. */
  private get ends(): [number, number] {
    const { x, y, heading } = this.place;
    const [sin, cos] = [Math.sin(heading), Math.cos(heading)];
    const at = (end: number): number => {
      const far = (end * this.length) / 2;
      const beside = (clamp(y + far * cos, -PIER.y, PIER.y) - y) / cos;
      if (Math.abs(beside) > this.length / 2) return Infinity;
      return x + beside * sin - (this.beam / 2) * Math.abs(cos) - FACE;
    };
    return [at(1), at(-1)];
  }

  /** m from her side at the water to the pier and what floats before it; less than nothing: into it. */
  get clear(): number {
    const { x, y, heading } = this.place;
    const [sin, cos] = [Math.sin(heading), Math.cos(heading)];
    const [half, long] = [this.beam / 2, this.length / 2];
    const toPier = (px: number, py: number): number => outside(px - (PIER.east + PIER.west) / 2, (PIER.east - PIER.west) / 2, py, PIER.y);
    const toShip = (px: number, py: number): number => outside((px - x) * cos - (py - y) * sin, half, (px - x) * sin + (py - y) * cos, long);
    let least = Infinity;
    for (let k = -20; k <= 20; k++) for (const side of [-half, half]) least = Math.min(least, toPier(x + side * cos + (k / 20) * long * sin, y - side * sin + (k / 20) * long * cos));
    for (let k = -20; k <= 20; k++) for (const px of [PIER.west, PIER.east]) least = Math.min(least, toShip(px, (k / 20) * PIER.y));
    return least;
  }

  private watch(): void {
    const { x, y } = this.place;
    if (Math.hypot(x, y) > PIER.y + this.length + 50) return;
    const now = this.ends;
    now.forEach((m, i) => {
      if (m < TOUCHES && this.was[i]! >= TOUCHES && this.was[i]! < Infinity && x > 0) this.touch = Math.max(this.touch, (this.was[i]! - m) * 120);
    });
    this.was = now;
    if (this.island.tick % 30 === 0) this.nearest = Math.min(this.nearest, this.clear);
  }

  get held(): string | undefined {
    return holdOf(this.island, this.vehicle);
  }
  get way(): Vec3 {
    return way(this.h, this.island, this.vehicle);
  }
  get place(): { x: number; y: number; heading: number } {
    const { p, heading } = seen(this.h, this.island, this.vehicle);
    return { x: p.x, y: p.y, heading };
  }

  /** So many metres east and north of the middle of the pier, as a place to send her to. */
  placeAt(x: number, y: number): PlaceRef {
    const { lat, lon } = MIDDLE;
    return { kind: 'point', body: SEA, lat: lat + y / this.h.radius, lon: lon + x / (this.h.radius * Math.cos(lat)) };
  }

  private at(id: CraftId): CraftAt | null {
    const vessel = this.island.member(id)?.vessel;
    return vessel ? { vessel, craft: 0, body: SEA, r: v3.clone(vessel.r), v: v3.clone(vessel.v), q: { ...vessel.q }, tick: this.island.tick } : null;
  }

  private planned(goal: Goal): PlanAnswer {
    return plan(this.state, capabilitiesOf(this.h.defs, this.vessel), this.world, goal, this.island.tick);
  }

  private engage(goal: string | null): void {
    const { key, station } = this.station;
    say(this.island, { kind: 'engage', key, item: station, goal, groups: goal === null ? 0 : 2 ** this.profile.groups.length - 1, confirm: false }, GOAL);
  }

  /** Auto is pressed: a plan from here, and the goal has her. */
  auto(goal: Goal): PlanAnswer {
    this.end = null;
    const answer = this.planned(goal);
    if (!answer.ok) return answer;
    this.record = { format: 1, id: GOAL, tasks: [{ craft: this.vehicle, goal }], task: 0, coast: 'live', leg: null, reason: null } as unknown as GoalRecord;
    this.engage(GOAL);
    this.flyer = new Flyer(LEGS, this.record);
    this.flyer.take(answer);
    return answer;
  }

  /** The levers of whoever sits at the helm. */
  hand(levers: Readonly<Record<string, number>>): void {
    hands(this.h, this.island, HAND, levers);
  }

  private fly(flyer: Flyer): void {
    const { vessel, state, station, profile, island } = this;
    const wishes = flyer.step(seenBy({ vessel, state, caps: capabilitiesOf(this.h.defs, vessel), body: this.h.system.body(SEA), station, profile, ahead: 0, others: (id) => this.world.craft(id, state.tick) }));
    for (const wish of wishes) {
      if (wish.kind === 'plan') flyer.take(this.planned(flyer.goal));
      else if (wish.kind === 'fly') {
        const { values, presses } = handsFor(wish.out, vessel, this.vehicle, station, profile);
        if (values !== null) expect(say(island, { kind: 'controls', station: 0, controls: { profile: profile.number, values } }, GOAL)).toMatchObject({ accepted: true });
        for (const { action, arg } of presses) expect(say(island, { kind: 'act', station: 0, action, arg }, GOAL)).toMatchObject({ accepted: true });
      } else if (wish.kind === 'done' || wish.kind === 'failed' || wish.kind === 'held') {
        this.end = wish;
        this.flyer = null;
        this.engage(null);
      }
    }
    const line = this.record?.leg?.say;
    if (line !== undefined && this.said.at(-1) !== line) this.said.push(line);
  }

  /** So many seconds, or until the goal is over. */
  run(seconds: number): void {
    const flies = this.flyer !== null;
    for (let k = 0; k < Math.round(seconds * 120) && (this.flyer !== null || !flies); k++) {
      if (this.flyer !== null && k % 4 === 0) this.fly(this.flyer);
      this.island.step();
      this.watch();
    }
  }
}

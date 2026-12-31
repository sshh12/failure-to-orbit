/**
 * AN AIRCRAFT FLOWN BY HAND IN THE SIMULATION, for its trials and for tests: one craft in an island of its own over ground without
 * end, somebody at its stick who says what a page would say, and how it moves.
 */
import type { ActionArg } from '@/core/contracts/control';
import type { DefLibrary } from '@/core/contracts/defs';
import { DEFAULT_UNIVERSE_RULES } from '@/core/contracts/net';
import type { SimEvent } from '@/core/contracts/sim';
import { stepsOf, valueOf } from '@/core/controls/bind';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { createBodySystem } from '@/sim/bodies/bodySystem';
import { controlProfiles, type Profile } from '@/sim/control/stations';
import { createIsland, type AppliedOp, type Island, type IslandDeps, type IslandInput } from '@/sim/island';
import { utOfTick } from '@/sim/clock';
import { assembleVessel, computeMassProps, seededCraftIds, type Vessel } from '@/sim/vessel';
import type { TerrainProvider } from '@/core/contracts/terrain';

const TICKS = 120;
const TICK0 = 112_588_900_005;
const PILOT = 'pilot';
export const CRAFT = 'craft';

export interface Start {
  body?: string;
  /** Of the point the parts are placed from over the reference sphere, m, and speed through the air, m/s. */
  height: number;
  speed: number;
  /** Nose over the horizon, rad. */
  pitch?: number;
  /** Of a full load, 0..1. */
  fuel?: number;
  /** Channels as they stand, by name. */
  levers?: Readonly<Record<string, number>>;
}

export interface Flown {
  /** s since the start, m over the reference sphere, m/s through the air and upward. */
  time: number;
  height: number;
  speed: number;
  climb: number;
  /** rad: nose over the horizon, right side down, nose from north to east. */
  pitch: number;
  bank: number;
  heading: number;
  /** Over the ground since the start, m, and speed there. */
  gone: number;
  pace: number;
  fuel: number;
  g: number;
  stands: boolean;
}

/** Everything of the ground a craft over it asks for, and it is level. */
export type LevelGround = (defs: DefLibrary, heights?: Record<string, number>) => TerrainProvider;

export class Flight {
  readonly deps: IslandDeps;
  readonly island: Island;
  readonly profile: Profile;
  readonly events: SimEvent[] = [];
  /** Everything that was asked, for a second island that is to be asked the same. */
  readonly asked: IslandInput[] = [];
  readonly #levers: Record<string, number> = {};
  readonly #start: Vec3;
  readonly #body: { radius: number; spin: Vec3 };
  readonly #from: number;
  #seq = 0;
  #last: Vec3;
  #gone = 0;

  constructor(
    readonly defs: DefLibrary,
    vehicle: string,
    start: Start,
    ground: LevelGround,
  ) {
    const system = createBodySystem(defs);
    const body = start.body ?? 'earth';
    this.deps = { defs, system, terrain: ground(defs), rules: DEFAULT_UNIVERSE_RULES };
    this.island = createIsland(this.deps, { id: 'trial', tick: TICK0, bodyId: body, mode: 'authoritative' });
    this.#from = TICK0;
    const v = assembleVessel(defs, vehicle, { craft: { craftId: CRAFT, joinedTick: TICK0, ids: seededCraftIds() } });
    v.id = CRAFT;
    if (start.fuel !== undefined) for (const p of v.parts) for (let i = 0; i < p.resources.length; i++) p.resources[i]! *= start.fuel;
    computeMassProps(v);
    const spin = system.spin(body);
    const { radius } = system.body(body);
    this.#body = { radius, spin };
    // (A quarter of the way from the equator to the pole, nose north.)
    const turned = system.orientation(body, utOfTick(TICK0));
    const up = quat.rotate(turned, v3.normalize({ x: 1, y: 0, z: 0.4 }));
    const north = v3.normalize(v3.reject(quat.rotate(turned, { x: 0, y: 0, z: 1 }), up));
    const pitch = start.pitch ?? 0;
    const nose = v3.addScaled(v3.scale(north, Math.cos(pitch)), up, Math.sin(pitch));
    const starboard = v3.cross(north, up);
    v.q = quat.fromBasis(starboard, nose, v3.cross(starboard, nose));
    v.r = v3.scale(up, radius + start.height);
    v.v = v3.addScaled(v3.cross(spin, v.r), north, start.speed);
    v.w = quat.rotateInv(v.q, spin);
    v.hold = null;
    v.surface = 'none';
    this.island.add(v);
    this.#start = this.#last = this.#fixed();

    const profile = [...controlProfiles(defs).values()].find((p) => p.def.id === 'aircraft');
    if (profile === undefined) throw new Error('nobody has said how an aircraft is flown');
    this.profile = profile;
    this.say({ kind: 'station', account: PILOT, vesselId: CRAFT, craftId: null, key: null, item: null, number: 1 });
    this.island.step();
    const { station } = this;
    if (station === null) throw new Error(`nobody can sit down in "${vehicle}"`);
    for (const [name, value] of Object.entries(start.levers ?? {})) {
      const i = this.channel(name);
      station.controls.values[i] = station.applied[i] = stepsOf(profile.def.channels[i]!, value);
      this.#levers[name] = value;
    }
  }

  get vessel(): Vessel {
    return this.island.member(CRAFT)!.vessel;
  }
  get station() {
    return this.island.seatOf(PILOT)?.station ?? null;
  }
  channel(name: string): number {
    const i = this.profile.def.channels.findIndex((c) => c.id === name);
    if (i < 0) throw new Error(`an aircraft has no "${name}"`);
    return i;
  }
  /** What a channel gives the machine now. */
  given(name: string): number {
    const i = this.channel(name);
    return valueOf(this.profile.def.channels[i]!, this.station!.applied[i]!);
  }

  say(what: { kind: IslandInput['kind'] } & Record<string, unknown>): ReturnType<Island['applyInput']> {
    const input = { ...what, tick: this.island.tick, accountId: PILOT, seq: this.#seq++ } as unknown as IslandInput;
    this.asked.push(input);
    return this.island.applyInput(input);
  }
  /** Hands on these from now on, -1..1 or 0..1: a stick that is not named is let go, a lever stays where it is. */
  hands(levers: Readonly<Record<string, number>>): void {
    for (const c of this.profile.def.channels) if (c.rest === 'spring') delete this.#levers[c.id];
    Object.assign(this.#levers, levers);
    const values = this.profile.def.channels.map((c) => (c.by === undefined ? stepsOf(c, this.#levers[c.id] ?? 0) : 0));
    const got = this.say({ kind: 'controls', station: 1, controls: { profile: this.profile.number, values } });
    if (!got.accepted) throw new Error(`the hands were not heard: ${got.reason ?? ''}`);
  }
  /** A button; null when it was done, else why not. */
  press(id: string, arg: ActionArg = { kind: 'none' }): string | null {
    const action = this.profile.def.actions.findIndex((a) => a.id === id);
    const got = this.say({ kind: 'act', station: 1, action, arg });
    return got.accepted && got.outcome?.ok !== false ? null : (got.outcome?.reason ?? got.reason ?? 'refused');
  }
  keep(id: string, value: number): string | null {
    return this.press(id, { kind: 'number', value });
  }

  /** The ground of another body than the home one comes when it is asked for. */
  async landed(): Promise<this> {
    while (this.island.step().held) await Promise.resolve();
    return this;
  }

  /** Steps until `done` says so; false when the time is up first. */
  fly(seconds: number, done?: (s: Flown) => boolean, ops?: (made: readonly AppliedOp[]) => void): boolean {
    for (let i = 0; i < Math.round(seconds * TICKS); i++) {
      const report = this.island.step();
      if (report.held) throw new Error('it waits for its ground');
      this.events.push(...report.events);
      ops?.(report.ops);
      if (this.island.member(CRAFT) === null || this.island.member(CRAFT) === undefined) return false;
      const at = this.#fixed();
      this.#gone += v3.len(v3.reject(v3.sub(at, this.#last), v3.normalize(at)));
      this.#last = at;
      if (done?.(this.read()) === true) return true;
    }
    return done === undefined;
  }

  /** Where it is, on the turning body. */
  #fixed(): Vec3 {
    const { r } = this.vessel;
    const angle = -v3.len(this.#body.spin) * ((this.island.tick - this.#from) / TICKS);
    return quat.rotate(quat.fromAxisAngle(v3.normalize(this.#body.spin), angle), r);
  }

  read(): Flown {
    const { r, v, q, parts, contact, gLoad } = this.vessel;
    const up = v3.normalize(r);
    const through = v3.sub(v, v3.cross(this.#body.spin, r));
    const nose = quat.rotate(q, { x: 0, y: 1, z: 0 });
    const right = quat.rotate(q, { x: 1, y: 0, z: 0 });
    const east = v3.normalize(v3.cross(this.#body.spin, up));
    const climb = v3.dot(through, up);
    return {
      time: (this.island.tick - this.#from) / TICKS,
      height: v3.len(r) - this.#body.radius,
      speed: v3.len(through),
      climb,
      pitch: Math.asin(v3.dot(nose, up)),
      bank: Math.asin(-v3.dot(right, up) / Math.max(1e-6, Math.sqrt(1 - v3.dot(nose, up) ** 2))),
      heading: Math.atan2(v3.dot(nose, east), v3.dot(nose, v3.cross(up, east))),
      gone: this.#gone,
      pace: Math.sqrt(Math.max(0, v3.dot(through, through) - climb * climb)),
      fuel: parts.reduce((sum, p) => sum + p.resources.reduce((a, kg) => a + kg, 0), 0),
      g: gLoad,
      stands: contact.anyContact,
    };
  }
  /** As the crow flies from the start, m. */
  get away(): number {
    return v3.dist(this.#fixed(), this.#start);
  }
}

/** Cars on made ground and on decks, and hands at the wheel. */
import type { ActionArg, ControlProfile, SetPoint } from '@/core/contracts/control';
import type { DefLibrary } from '@/core/contracts/defs';
import type { WheelsModuleState } from '@/core/contracts/machines';
import { DEFAULT_UNIVERSE_RULES } from '@/core/contracts/net';
import { stepsOf } from '@/core/controls/bind';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { controlProfiles } from '@/sim/control/stations';
import type { Island } from '@/sim/island';
import type { Vessel } from '@/sim/vessel';
import { type Country, countryOf, onWheels, parkedIn, type Spot } from '../../../tools/plan/ground';
import { input, islandAt, PILOT, type Setup, TICK0, type Unstamped } from '../sim-island/helpers';

export type { Country, Spot };

export function countrySetup(defs: DefLibrary, bodyId: string, country?: Country): Setup {
  const ground = countryOf(defs, bodyId, country);
  return { defs, system: ground.system, deps: { defs, ...ground, rules: DEFAULT_UNIVERSE_RULES } };
}

/** A car set down on the country at a place, its nose `heading` from north, its lowest wheel `over` the ground. */
export const parked = (s: Setup, bodyId: string, vehicle: string, at: Spot = {}, id = 'car'): Vessel => parkedIn(s.deps, s.defs, bodyId, TICK0, vehicle, at, id, PILOT);

/** A car set down on the deck of another vessel, `x` across and `y` along it, its nose `heading` to starboard of the deck's. */
export function onDeck(s: Setup, carrier: Vessel, top: number, vehicle: string, x: number, y: number, heading = 0, id = 'car'): Vessel {
  const { v, lowest } = onWheels(s.defs, vehicle, TICK0, id, PILOT);
  const at = quat.rotate(carrier.q, { x, y, z: top - lowest });
  const spin = quat.rotate(carrier.q, carrier.w);
  v.q = quat.normalize(quat.mul(carrier.q, quat.fromAxisAngle({ x: 0, y: 0, z: 1 }, -heading)));
  v.w = quat.rotateInv(v.q, spin);
  v.r = v3.add(carrier.r, at);
  v.v = v3.add(carrier.v, v3.cross(spin, at));
  return v;
}

interface Hands {
  steer?: number;
  drive?: number;
  brake?: number;
  crab?: number;
}

/** Somebody at the wheel of a car, or at the yoke of an aircraft, on an island of its own or one put on another's. */
export class Driver {
  constructor(
    readonly s: Setup,
    readonly island: Island,
    readonly id = 'car',
    readonly account = PILOT,
  ) {}

  get vessel(): Vessel {
    return this.island.member(this.id)!.vessel;
  }
  get wheels(): WheelsModuleState {
    return this.vessel.parts[0]!.modules.find((m) => m.type === 'wheels')!;
  }
  private say(i: Unstamped): this {
    const got = this.island.applyInput(input(this.island.tick, i, this.account));
    if (!got.accepted) throw new Error(got.reason);
    return this;
  }
  /** The first place it is driven or flown from. */
  private get seat(): { part: string; item: string; profile: { number: number; def: ControlProfile } } {
    for (const { def, instanceId } of this.vessel.parts) {
      const at = def.form?.stations?.find((s) => s.helm);
      if (at?.profile) return { part: instanceId, item: at.id, profile: controlProfiles(this.s.defs).get(at.profile)! };
    }
    throw new Error('nobody can drive it');
  }
  sit(): this {
    const { part, item } = this.seat;
    return this.say({ kind: 'station', account: this.account, vesselId: this.id, craftId: null, key: { craft: this.id, part }, item, number: 1 });
  }
  leave(): this {
    return this.say({ kind: 'exit', account: this.account });
  }
  hands(h: Hands): this {
    const { number, def } = this.seat.profile;
    return this.say({ kind: 'controls', station: 1, controls: { profile: number, values: def.channels.map((c) => (c.by === undefined ? stepsOf(c, h[c.id as keyof Hands] ?? 0) : 0)) } });
  }
  act(action: string, arg: ActionArg = { kind: 'none' }): this {
    return this.say({ kind: 'act', station: 1, action: this.seat.profile.def.actions.findIndex((a) => a.id === action), arg });
  }
  /** A road laid before them, as a plan would. */
  follow(road: SetPoint): this {
    this.vessel.parts[0]!.stations![0]!.setPoints = [road];
    return this;
  }
  run(seconds: number, each?: (d: this) => void): this {
    for (let i = Math.round(seconds * 120); i > 0; i--) {
      this.island.step();
      each?.(this);
    }
    return this;
  }

  /** In the axes of the body, m. */
  get place(): Vec3 {
    const q = this.s.system.orientation(this.island.bodyId, this.island.ut);
    return quat.rotateInv(q, this.vessel.r);
  }
  get east(): number {
    return this.place.y;
  }
  get north(): number {
    return this.place.z;
  }
  /** Over the ground, in the car's axes, m/s. */
  get over(): Vec3 {
    const { r, v, q } = this.vessel;
    return quat.rotateInv(q, v3.sub(v, v3.cross(this.s.system.spin(this.island.bodyId), r)));
  }
  /** Of its up against the vertical, rad. */
  get lean(): number {
    const { r, q } = this.vessel;
    return Math.acos(Math.min(1, v3.dot(quat.rotate(q, { x: 0, y: 0, z: 1 }), v3.normalize(r))));
  }
}

export function carOn(defs: DefLibrary, bodyId: string, vehicle: string, country?: Country, at?: Spot): Driver {
  const s = countrySetup(defs, bodyId, country);
  const island = islandAt(s, bodyId);
  island.add(parked(s, bodyId, vehicle, at));
  return new Driver(s, island);
}

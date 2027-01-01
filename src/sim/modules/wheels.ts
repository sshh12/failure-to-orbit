/**
 * Wheels on struts: what drives, steers and brakes over the ground, and an aircraft's gear.
 *
 * ONCE A STEP the steering turns, the brakes are felt and each wheel's lowest point is put where its strut has it. AT EACH SUB-STEP near a
 * surface every wheel looks down its strut for what is under it, the ground or a deck, and strut, tread and spin go on together
 * (../ground/wheel.ts). Whether it is concrete or a ship's lift makes no difference to anything here.
 */
import type { SurfaceDef } from '@/core/contracts/defs';
import type { PartChannels } from '@/core/contracts/form';
import type { WheelsModuleDef, WheelsModuleState } from '@/core/contracts/machines';
import type { SupportHit, SupportQuery } from '@/core/contracts/support';
import { channelValue, jointPosition } from '@/core/form/pose';
import { clamp, DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { nearestTick } from '../clock';
import type { BodyState } from '../dynamics/contact';
import { type Ground, groundOf } from '../ground/tyre';
import { type Footing, newWheelForce, stepWheel, type WheelAsk, type WheelMotion, type WheelPlace } from '../ground/wheel';
import { newProbe, partDir, partPoint, STRUCTURAL_CRASH_TOLERANCE } from '../vessel/geometry';
import { eventPartId } from '../vessel/ids';
import type { Probe } from '../vessel/structure';
import type { PartRuntime } from '../vessel/types';
import { fast, type ForceSink, inner, type KindOf, type ModuleContext } from './kind';
import { channelsOf } from './registry';

type Drive = NonNullable<WheelsModuleDef['drive']>;

export interface WheelsRef {
  p: PartRuntime;
  def: WheelsModuleDef;
  state: WheelsModuleState;
  /** Every set of wheels of the vessel: they share its weight. */
  all: readonly WheelsRef[];
  /** Per wheel, VES: the hub at full droop, up along the strut, the heading without steering and starboard of it. */
  hub: Vec3[];
  up: Vec3[];
  fore: Vec3[];
  side: Vec3[];
  /** The other wheel of its axle; -1 = none. */
  pair: number[];
  /** The lowest point of each wheel, of `Structure.feet`; and whether the leg it hangs on is where the wheel can stand. */
  probes: Probe[];
  down: boolean[];
  /** How many of them the motor drives. */
  driven: number;
  /** In this sub-step: the way each wheel points, VES, what is under it, and how far down its strut from the hub at full droop, m; Infinity: out of reach. */
  ways: Vec3[];
  met: SupportHit[];
  gaps: number[];
  /** N all their brakes hold together; and of its own what each is given in this sub-step. */
  brakes: number;
  eased: number[];
  /** What lifts it over an edge of itself when it is rolled over, and when it is stood up from its nose or its tail, m. */
  lever: { roll: number; pitch: number };
  // What the hands ask in this step.
  /** Of the motor, -1..1; 0 while it cannot run. */
  throttle: number;
  brake: number;
  park: number;
  /** Motor and brakes are eased so that no wheel slips more than its best. */
  aid: boolean;
}

declare module '../vessel/structure' {
  interface ModuleRefs {
    wheels: WheelsRef;
  }
}

/** Pa of oxygen under which a motor that breathes dies. */
const BREATH = 1e4;
/** The motor gives less over the last of its speed, and a tread that slides slower than this is not heard to, m/s. */
const FADE = 0.5;
/** Torque between wheels that are to turn as one, over the inertia of a wheel and the difference of their speeds, 1/s; and the most of it, of the motor's. */
const LOCK = 60;
const LOCK_MOST = 0.5;
/** Two more looks along the wheel for an edge, of its radius ahead and behind: there it reaches less deep by the second. */
const EDGE = 0.6;
const EDGE_LIFT = 1 - Math.sqrt(1 - EDGE * EDGE);
/** A lever off its rest by more than this asks for something. */
const ASKED = 0.01;
/** Brakes let go by this share wake who sleeps on them. */
const LET_GO = 0.01;
/** A leg is down when it is this near to where the form rests, degrees or m; and a wheel has turned to where it is asked, rad. */
const DOWN = 1e-3;
/** Seconds after which the motor has come to other revolutions; idle and full ones, 1/min; the share of its top speed each gear reaches, and how it is changed. */
const REV_TIME = 0.2;
const IDLE = 800;
const REVS = 5500;
const GEARS = [0.22, 0.4, 0.63, 1];
const CHANGE_UP = 3000;
/** Who was off the ground longer than this lands, s. */
const LANDED_AFTER = 0.5;
/**
 * Turned over by hands, rad/s, and the most they do it for, s. They push with so much of what holds its weight over its edge, and the
 * less the nearer it comes to that speed. (Straight on end by more than this it is stood up, else it is rolled.) From where it falls
 * onto its wheels by itself, the cosine of the lean, they only hold it back, and once it stands they steady it until it turns no faster than STEADY.
 */
const RIGHTED = 40 * DEG;
const RIGHTED_FOR = 8;
const RIGHTED_WITH = 1.5;
const RIGHTED_BAND = 0.3;
const ON_END = 0.8;
const FALLS = 0.87;
const STEADY = 2 * DEG;
/** The cosine of the lean from which on a vehicle has fallen over, 60 degrees. */
export const OVER_AT = 0.5;
/** A wheel in a step of its vessel: one that rolls, and one with nothing under it. */
const WORK = 2.7;
const WORK_ALOFT = 0.2;

const grounds = new WeakMap<SurfaceDef, Ground>();
function groundOn(s: SurfaceDef): Ground {
  let g = grounds.get(s);
  if (g === undefined) grounds.set(s, (g = groundOf(s)));
  return g;
}

const under: SupportQuery = { probe: 'wheel', from: v3.zero(), dir: v3.zero(), reach: 0, sub: 0, baseline: 0, self: -1 };
const beside: SupportQuery = { ...under, built: true };
const newHit = (): SupportHit => ({ frame: { kind: 'orbit', body: '' }, gap: 0, at: v3.zero(), n: v3.zero(), v: v3.zero(), surface: -1, wet: false, carrier: -1 });
let other = newHit();

const place: WheelPlace = { hub: v3.zero(), up: v3.zero(), heading: v3.zero() };
const motion: WheelMotion = { v: v3.zero(), w: v3.zero() };
const footing: Footing = { distance: 0, n: v3.zero(), v: v3.zero(), ground: null as never, wet: false };
const ask: WheelAsk = { drive: 0, brake: 0, limit: true, mass: 0, pairTravel: 0 };
const force = newWheelForce();
const at = v3.zero();
const laid = v3.zero();
const before: number[] = [];

/** The leg a wheel hangs on is as the form rests, which stands on it. */
function isDown({ def: { form } }: PartRuntime, on: string, channels: PartChannels | null): boolean {
  const joint = form?.joints.find((j) => j.id === on);
  if (!form || joint === undefined) return true;
  const { channel } = joint;
  const now = jointPosition(joint, channelValue(form, channels, channel));
  return Math.abs(now - jointPosition(joint, form.rest[channel] ?? 0)) <= DOWN;
}

/** Each wheel's lowest point by leg and strut as they are at a tick: one expression of the vessel's bytes. */
function setDown({ p, hub, up, probes, down, state, def }: WheelsRef, tick: number): void {
  const channels = def.wheels.some((w) => w.on !== undefined) ? channelsOf(p, tick) : null;
  for (let i = 0; i < probes.length; i++) {
    const { on } = def.wheels[i]!;
    down[i] = !state.broken[i] && (on === undefined || isDown(p, on, channels));
    const by = state.travel[i]! - def.tread.radius;
    const pr = probes[i]!;
    pr.x = hub[i]!.x + by * up[i]!.x;
    pr.y = hub[i]!.y + by * up[i]!.y;
    pr.z = hub[i]!.z + by * up[i]!.z;
  }
}

const canRun = (c: ModuleContext, d: Drive): boolean => (d.needs !== 'oxygen' || c.step.oxygen >= BREATH) && (d.fuel === undefined || c.amount(d.fuel) > 0);

/** What of a motor's torque, N m, wheels of radius `r` that turn at `w` get. */
const torqueAt = (d: Drive, r: number, throttle: number, w: number): number =>
  throttle * Math.min(d.force * r, (d.power * d.eta) / Math.abs(w)) * clamp((d.topSpeed - Math.sign(throttle) * w * r) / FADE, 0, 1);

/** The mean spin of the wheels the motor drives. */
function meanSpin({ def, state, driven }: WheelsRef): number {
  let sum = 0;
  for (let i = 0; i < def.wheels.length; i++) if (def.wheels[i]!.drive) sum += state.spin[i]!;
  return driven > 0 ? sum / driven : 0;
}

/** The revolutions a motor has at a speed: of gears, the lowest that it does not have to leave at this load. */
function revsAt(d: Drive, r: number, spin: number, load: number): number {
  if (d.needs === 'charge') return (Math.abs(spin) * 60) / (2 * Math.PI);
  const x = (Math.abs(spin) * r) / d.topSpeed;
  const most = CHANGE_UP + (REVS - CHANGE_UP) * load;
  for (const g of GEARS) if ((x / g) * REVS <= most) return Math.max(IDLE, (x / g) * REVS);
  return Math.min(REVS, x * REVS);
}

/** The most a wheel can be braked with, N m. */
const brakeOf = (f: WheelsRef, i: number): number => {
  const w = f.def.wheels[i]!;
  return Math.max(f.brake * f.eased[i]!, w.park ? f.park : 0) * w.brake * f.def.tread.radius;
};

/**
 * What the brake pedal asks is shared out by what each wheel carries, as its strut stands. Else the axle that is let up would slide
 * before the other one holds, and the vehicle turn its tail to the front: a touch of the pedal does that where it weighs little.
 * (A strut with a preload does not move before it carries that much: until then only its tyre tells.)
 */
function shareBrakes(f: WheelsRef): void {
  const { wheels: list, tread } = f.def;
  const { travel } = f.state;
  let all = 0;
  for (let i = 0; i < list.length; i++) {
    const { spring, preload = 0, antiRoll = 0, brake } = list[i]!;
    const lean = f.pair[i]! < 0 ? 0 : travel[i]! - travel[f.pair[i]!]!;
    const held = preload > 0 ? clamp(tread.stiffness * (tread.radius - f.gaps[i]!), 0, preload) : 0;
    f.eased[i] = brake > 0 && f.aid ? Math.max(0, held + spring * travel[i]! + antiRoll * lean) : 0;
    all += f.eased[i]!;
  }
  for (let i = 0; i < list.length; i++) f.eased[i] = all > 0 && list[i]!.brake > 0 ? Math.min(1, ((f.eased[i]! / all) * f.brakes) / list[i]!.brake) : 1;
}

/** Which way each wheel points, and what it finds down its strut. `under` and `beside` are of this sub-step. */
function lookDown(f: WheelsRef, { rx, ry, rz, m }: BodyState, com: Vec3, support: ModuleContext['support']): void {
  const { def, state: s } = f;
  const r = def.tread.radius;
  const { from, dir } = under;
  beside.dir = dir;
  for (let i = 0; i < f.hub.length; i++) {
    f.gaps[i] = Infinity;
    if (s.broken[i]) continue;
    const heading = f.ways[i]!;
    const a = s.steer * def.wheels[i]!.steer + s.crab;
    const [ahead, right] = a === 0 ? [1, 0] : [Math.cos(a), Math.sin(a)];
    heading.x = ahead * f.fore[i]!.x + right * f.side[i]!.x;
    heading.y = ahead * f.fore[i]!.y + right * f.side[i]!.y;
    heading.z = ahead * f.fore[i]!.z + right * f.side[i]!.z;
    if (support === null || !f.down[i]) continue;

    const hub = f.hub[i]!;
    const up = f.up[i]!;
    const x = hub.x - com.x;
    const y = hub.y - com.y;
    const z = hub.z - com.z;
    from.x = rx + m[0]! * x + m[1]! * y + m[2]! * z;
    from.y = ry + m[3]! * x + m[4]! * y + m[5]! * z;
    from.z = rz + m[6]! * x + m[7]! * y + m[8]! * z;
    dir.x = -(m[0]! * up.x + m[1]! * up.y + m[2]! * up.z);
    dir.y = -(m[3]! * up.x + m[4]! * up.y + m[5]! * up.z);
    dir.z = -(m[6]! * up.x + m[7]! * up.y + m[8]! * up.z);
    if (support.cast(under, f.met[i]!)) f.gaps[i] = f.met[i]!.gap;
    // An edge of what was built meets a wheel before it is under its hub.
    for (let k = -1; k < 2; k += 2) {
      const by = k * EDGE * r;
      beside.from.x = from.x + by * (m[0]! * heading.x + m[1]! * heading.y + m[2]! * heading.z);
      beside.from.y = from.y + by * (m[3]! * heading.x + m[4]! * heading.y + m[5]! * heading.z);
      beside.from.z = from.z + by * (m[6]! * heading.x + m[7]! * heading.y + m[8]! * heading.z);
      if (!support.cast(beside, other) || other.gap + EDGE_LIFT * r >= f.gaps[i]!) continue;
      f.gaps[i] = other.gap + EDGE_LIFT * r;
      [f.met[i], other] = [other, f.met[i]!];
    }
  }
}

/** N m the motor gives wheel `i`; `mean`: the spin of all that it drives. */
function driveOf(f: WheelsRef, i: number, mean: number): number {
  const d = f.def.drive;
  if (d === undefined || !f.def.wheels[i]!.drive) return 0;
  const r = f.def.tread.radius;
  const spin = f.state.spin[i]!;
  const given = f.throttle === 0 ? 0 : torqueAt(d, r, f.throttle, d.mode === 'hub' ? spin : mean) / f.driven;
  if (d.mode !== 'locked') return given;
  const most = LOCK_MOST * d.force * r;
  return given + clamp(LOCK * f.def.tread.inertia * (mean - spin), -most, most);
}

/** The motor burns what it does at its shaft. */
function burns(f: WheelsRef, mean: number, out: { drain(resource: string, rate: number): void }): void {
  const d = f.def.drive;
  if (d?.fuel === undefined || f.throttle === 0) return;
  const work = torqueAt(d, f.def.tread.radius, f.throttle, mean) * mean;
  if (work > 0) out.drain(d.fuel, (d.burn * work) / d.eta);
}

/** The state holds float32 values, on this side as on the one that is sent them. */
function round(s: WheelsModuleState): void {
  const { travel, travelRate, spin, turn, ux, uy } = s;
  for (let i = 0; i < travel.length; i++) {
    travel[i] = Math.fround(travel[i]!);
    travelRate[i] = Math.fround(travelRate[i]!);
    spin[i] = Math.fround(spin[i]!);
    turn[i] = Math.fround(turn[i]!);
    ux[i] = Math.fround(ux[i]!);
    uy[i] = Math.fround(uy[i]!);
  }
}

/** `value` on its way to `to`, no faster than `rate`. */
const toward = (value: number, to: number, rate: number, dt: number): number => Math.fround(Math.abs(to - value) <= rate * dt ? to : value + Math.sign(to - value) * rate * dt);

const TURN = 2 * Math.PI;
/** Wheel `i` is so much farther round after `h` s. */
function roll(s: WheelsModuleState, i: number, h: number): void {
  const at = s.turn[i]! + s.spin[i]! * h;
  s.turn[i] = at - TURN * Math.floor(at / TURN);
}

/** Clear of everything, wheel `i` for `h` s. */
function hang(f: WheelsRef, i: number, pairTravel: number, mean: number, h: number): void {
  place.hub = f.hub[i]!;
  place.up = f.up[i]!;
  ask.drive = driveOf(f, i, mean);
  ask.brake = brakeOf(f, i);
  ask.limit = f.aid;
  ask.pairTravel = pairTravel;
  stepWheel(f.def.tread, f.def.wheels[i]!, place, motion, null, ask, f.state, i, h, force);
  roll(f.state, i, h);
}

function leverOf({ def: { form, bounds } }: PartRuntime): WheelsRef['lever'] {
  if (!form) return { roll: bounds.radius, pitch: bounds.radius };
  const [x, y, z] = form.envelope.max.map((most, i) => (most - form.envelope.min[i]!) / 2) as [number, number, number];
  return { roll: Math.hypot(x, z), pitch: Math.hypot(y, z) };
}

/** Its vehicle is what drives on these wheels. */
export const drives = ({ def }: WheelsRef): boolean => def.drive !== undefined;

/** From now on it is turned onto its wheels. The server's to say. */
export function turnOver({ state }: WheelsRef): void {
  state.righted = RIGHTED_FOR;
}

const axis = v3.zero();
const push = v3.zero();
/** Hands on a vehicle that lies on its side, its roof or an end: over its lowest edge and, held back once it falls, onto its wheels. */
function turnUp({ state: s, lever }: WheelsRef, b: BodyState, mu: number, mass: number, stands: boolean, out: ForceSink): void {
  const { m } = b;
  const r = Math.hypot(b.rx, b.ry, b.rz);
  // The way up, in the vessel's axes.
  const x = (m[0]! * b.rx + m[3]! * b.ry + m[6]! * b.rz) / r;
  const y = (m[1]! * b.rx + m[4]! * b.ry + m[7]! * b.rz) / r;
  const z = (m[2]! * b.rx + m[5]! * b.ry + m[8]! * b.rz) / r;
  const steadied = stands && z > OVER_AT;
  if (steadied && Math.hypot(b.wx, b.wy, b.wz) < STEADY) {
    s.righted = 0;
    return;
  }
  const side = Math.hypot(x, y);
  const onEnd = Math.abs(y) > ON_END;
  const level = z > 0 || onEnd;
  axis.x = level && side > 0 ? -y / side : 0;
  axis.y = level && side > 0 ? x / side : x < 0 ? -1 : 1;
  if (!steadied && z > FALLS && b.wx * axis.x + b.wy * axis.y < RIGHTED) return;
  const rate = steadied ? 0 : RIGHTED;
  push.x = rate * axis.x - b.wx;
  push.y = rate * axis.y - b.wy;
  push.z = -b.wz;
  const wanting = v3.len(push);
  if (wanting === 0) return;
  const most = ((RIGHTED_WITH * mass * mu) / (r * r)) * (onEnd ? lever.pitch : lever.roll);
  const by = (most * Math.min(1, wanting / (RIGHTED_BAND * RIGHTED))) / wanting;
  push.x *= by;
  push.y *= by;
  push.z *= by;
  out.torque(push);
}

const wheelCount = (all: readonly WheelsRef[]): number => {
  let n = 0;
  for (let k = 0; k < all.length; k++) n += all[k]!.hub.length;
  return n;
};

export const wheels: KindOf<'wheels', WheelsRef> = {
  type: 'wheels',
  create: ({ wheels: { length } }) => {
    const zeros = (): number[] => new Array<number>(length).fill(0);
    return {
      type: 'wheels',
      travel: zeros(),
      travelRate: zeros(),
      spin: zeros(),
      turn: zeros(),
      ux: zeros(),
      uy: zeros(),
      steer: 0,
      crab: 0,
      broken: new Array<boolean>(length).fill(false),
      surface: 0,
      wet: false,
      grip: 0,
      ahead: 0,
      aside: 0,
      slip: 0,
      load: 0,
      rpm: 0,
      held: 0,
      busy: false,
      righted: 0,
    };
  },
  fields: () => [
    fast('travel', 'f32', { length: -1, quantum: 1e-3, save: true }),
    inner('travelRate', 'f32', { length: -1 }),
    fast('spin', 'f32', { length: -1, quantum: 0.05 }),
    inner('turn', 'f32', { length: -1 }),
    inner('ux', 'f32', { length: -1 }),
    inner('uy', 'f32', { length: -1 }),
    fast('steer', 'f32', { quantum: 1e-3, save: true }),
    fast('crab', 'f32', { quantum: 1e-3, save: true }),
    fast('broken', 'bool', { length: -1, save: true }),
    fast('surface', 'u8'),
    fast('wet', 'bool'),
    inner('grip', 'f32'),
    fast('ahead', 'f32', { quantum: 0.05 }),
    inner('aside', 'f32'),
    fast('slip', 'f32', { quantum: 0.02 }),
    fast('load', 'f32', { quantum: 0.02 }),
    fast('rpm', 'f32', { quantum: 50 }),
    inner('held', 'f32'),
    inner('busy', 'bool'),
    inner('righted', 'f32'),
  ],
  channels: (def) => {
    const name = def.id ?? def.type;
    const most = (Math.max(0, ...def.wheels.map((w) => Math.abs(w.steer))) * (def.steer?.max ?? 0)) / DEG + (def.steer?.crab ? 180 : 0);
    return [
      ...def.wheels.flatMap((w) => [
        { name: `${w.id}.travel`, min: 0, max: 1.1 * w.stroke, near: true },
        { name: `${w.id}.steer`, min: -most, max: most, near: true },
        { name: `${w.id}.spin`, min: 0, max: 360, near: true },
      ]),
      { name: `${name}.speed`, min: 0, max: def.drive?.topSpeed ?? 100 },
      { name: `${name}.rpm`, min: 0, max: REVS },
      { name: `${name}.load`, min: 0, max: 1 },
      { name: `${name}.slip`, min: 0, max: 1 },
    ];
  },
  publish(def, s, out, from) {
    let k = from;
    for (let i = 0; i < def.wheels.length; i++) {
      out[k++] = s.travel[i]!;
      out[k++] = (s.steer * def.wheels[i]!.steer + s.crab) / DEG;
      out[k++] = s.turn[i]! / DEG;
    }
    out[k++] = Math.abs(s.ahead);
    out[k++] = s.rpm;
    out[k++] = s.load;
    out[k] = Math.min(1, s.slip);
  },

  // (Set down as its form rests: it need not fall into its springs.)
  place({ p, def, state }) {
    def.wheels.forEach((w, i) => void (state.travel[i] = Math.fround(p.def.form?.rest[`${w.id}.travel`] ?? 0)));
  },

  fit(s, { p, part, def, state }) {
    const { wheels: list } = def;
    const up = list.map((w) => partDir(p, w.up));
    const nose = partDir(p, [0, 1, 0]);
    const fore = up.map((u) => v3.normalize(v3.reject(nose, u)));
    const ref: WheelsRef = {
      p,
      def,
      state,
      all: s.fitted.wheels,
      hub: list.map((w) => partPoint(p, w.at)),
      up,
      fore,
      side: fore.map((f, i) => v3.cross(f, up[i]!)),
      pair: list.map((w) => (w.pair === undefined ? -1 : list.findIndex((o) => o.id === w.pair))),
      probes: list.map(() => newProbe(part, v3.zero(), 0, NaN, NaN, NaN, STRUCTURAL_CRASH_TOLERANCE, STRUCTURAL_CRASH_TOLERANCE)),
      down: [],
      ways: list.map(() => v3.zero()),
      met: list.map(newHit),
      gaps: list.map(() => Infinity),
      driven: list.filter((w) => w.drive).length,
      brakes: list.reduce((sum, w) => sum + w.brake, 0),
      eased: list.map(() => 1),
      lever: leverOf(p),
      throttle: 0,
      brake: 0,
      park: 0,
      aid: true,
    };
    // (Where a leg is sent: the first step of the vessel has it where it is.)
    setDown(ref, Infinity);
    s.feet.push(...ref.probes);
    s.fitted.wheels.push(ref);
    return ref;
  },

  update(c, def, s) {
    const { fit: f, vessel, dt } = c;
    const { drive, steer } = def;
    const asked = drive === undefined ? 0 : clamp(c.input('throttle'), -1, 1);
    f.throttle = drive !== undefined && Math.abs(asked) > ASKED && canRun(c, drive) ? asked : 0;
    f.brake = clamp(c.input('brake'), 0, 1);
    // (A switch that is on stands at one step of its channel, and at all of them where nobody is.)
    f.park = c.input('park') > 0 ? 1 : 0;
    f.aid = def.bind?.['aid'] === undefined || c.input('aid') > 0;

    let turning = false;
    if (steer !== undefined) {
      const to = Math.fround(clamp(c.input('steer'), -1, 1) * steer.max);
      s.steer = toward(s.steer, to, steer.rate, dt);
      turning = s.steer !== to;
      if (steer.crab) {
        // (An angle: the short way round.)
        const crab = Math.fround(s.crab + Math.atan2(Math.sin(c.input('crab') - s.crab), Math.cos(c.input('crab') - s.crab)));
        s.crab = toward(s.crab, crab, steer.rate, dt);
        turning ||= Math.abs(s.crab - crab) > DOWN;
      }
    }

    // Who sleeps on its brakes wakes when they are let go: if nothing pulls at it, it is asleep again in a moment.
    let held = 0;
    f.eased.fill(1);
    for (let i = 0; i < f.hub.length; i++) held += brakeOf(f, i);
    const asleep = vessel.hold !== null;
    s.righted = Math.fround(Math.max(0, s.righted - dt));
    s.busy = f.throttle !== 0 || turning || s.righted > 0 || (asleep && held < s.held * (1 - LET_GO));
    s.held = asleep ? Math.max(s.held, Math.fround(held)) : Math.fround(held);

    // Left to itself it has both brakes on, and nobody leaves the motor running.
    const runs = drive !== undefined && f.brake + f.park < 2 && canRun(c, drive);
    s.load = Math.fround(Math.abs(f.throttle));
    s.rpm = drive === undefined ? 0 : Math.fround(s.rpm + ((runs ? revsAt(drive, def.tread.radius, meanSpin(f), s.load) : 0) - s.rpm) * Math.min(1, dt / REV_TIME));
    setDown(f, nearestTick(c.step.ut));
  },

  feet(f, visit) {
    for (let i = 0; i < f.probes.length; i++) if (f.down[i]) visit(f.probes[i]!, -1);
  },

  phases: ['contact'],
  forces(c, def, s, _phase, out) {
    const { fit: f, body: b, support, surfaces, vessel, dt: h } = c;
    if (b === null) return;
    const { m } = b;
    const { com, mass } = vessel.mp;
    const { tread } = def;
    const r = tread.radius;
    const mean = meanSpin(f);
    motion.v.x = m[0]! * b.vx + m[3]! * b.vy + m[6]! * b.vz;
    motion.v.y = m[1]! * b.vx + m[4]! * b.vy + m[7]! * b.vz;
    motion.v.z = m[2]! * b.vx + m[5]! * b.vy + m[8]! * b.vz;
    motion.w.x = b.wx;
    motion.w.y = b.wy;
    motion.w.z = b.wz;
    ask.mass = mass / wheelCount(f.all);
    ask.limit = f.aid;
    under.sub = beside.sub = c.sub;
    under.baseline = beside.baseline = r;
    under.reach = r;
    beside.reach = r * (1 - EDGE_LIFT);
    // (The axle's other wheel is taken as the sub-step found it.)
    for (let i = 0; i < f.hub.length; i++) before[i] = s.travel[i]!;
    lookDown(f, b, com, surfaces === null ? null : support);
    shareBrakes(f);

    let most = 0;
    let loaded = 0;
    s.surface = 0;
    s.slip = 0;
    for (let i = 0; i < f.hub.length; i++) {
      const { s: touch } = f.probes[i]!;
      const pairTravel = f.pair[i]! < 0 ? 0 : before[f.pair[i]!]!;
      if (s.broken[i]) {
        touch.inContact = false;
        s.spin[i] = 0;
        continue;
      }
      const distance = f.gaps[i]!;
      if (!(distance < r)) {
        hang(f, i, pairTravel, mean, h);
        touch.inContact = false;
        continue;
      }

      const hit = f.met[i]!;
      const { n, v } = hit;
      footing.distance = distance;
      footing.n.x = m[0]! * n.x + m[3]! * n.y + m[6]! * n.z;
      footing.n.y = m[1]! * n.x + m[4]! * n.y + m[7]! * n.z;
      footing.n.z = m[2]! * n.x + m[5]! * n.y + m[8]! * n.z;
      footing.v.x = m[0]! * v.x + m[3]! * v.y + m[6]! * v.z;
      footing.v.y = m[1]! * v.x + m[4]! * v.y + m[7]! * v.z;
      footing.v.z = m[2]! * v.x + m[5]! * v.y + m[8]! * v.z;
      footing.ground = groundOn(surfaces![hit.surface]!);
      footing.wet = hit.wet;
      place.hub = at;
      at.x = f.hub[i]!.x - com.x;
      at.y = f.hub[i]!.y - com.y;
      at.z = f.hub[i]!.z - com.z;
      place.up = f.up[i]!;
      place.heading = f.ways[i]!;
      ask.drive = driveOf(f, i, mean);
      ask.brake = brakeOf(f, i);
      ask.pairTravel = pairTravel;
      stepWheel(tread, def.wheels[i]!, place, motion, footing, ask, s, i, h, force);
      roll(s, i, h);
      f.probes[i]!.floor = hit.frame.kind === 'part';
      const { load } = force;
      if (!(load > 0)) {
        touch.inContact = false;
        continue;
      }
      if (!touch.inContact && vessel.airborneTime > LANDED_AFTER && !vessel.contact.anyContact) {
        const speed = v3.dist(motion.v, footing.v);
        c.emit({ type: 'touchdown', ut: c.step.ut, vesselId: vessel.id, speed, surface: 'land', partId: eventPartId(vessel, f.p) });
        vessel.airborneTime = 0;
      }
      touch.inContact = true;
      loaded++;
      // (At a creep a tread that only bends slips without end.)
      s.slip = Math.max(s.slip, force.slip * Math.min(1, force.slide / FADE));
      if (load > most) {
        most = load;
        const def = surfaces![hit.surface]!;
        s.surface = hit.surface + 1;
        s.wet = hit.wet;
        s.grip = tread.grip * (hit.wet ? def.frictionWet : def.friction);
        const [ox, oy, oz] = [motion.v.x - footing.v.x, motion.v.y - footing.v.y, motion.v.z - footing.v.z];
        s.ahead = ox * f.fore[i]!.x + oy * f.fore[i]!.y + oz * f.fore[i]!.z;
        s.aside = ox * f.side[i]!.x + oy * f.side[i]!.y + oz * f.side[i]!.z;
      }
      const { at: p, force: g } = force;
      if (hit.carrier >= 0) {
        other.at.x = b.rx + m[0]! * p.x + m[1]! * p.y + m[2]! * p.z;
        other.at.y = b.ry + m[3]! * p.x + m[4]! * p.y + m[5]! * p.z;
        other.at.z = b.rz + m[6]! * p.x + m[7]! * p.y + m[8]! * p.z;
        laid.x = -(m[0]! * g.x + m[1]! * g.y + m[2]! * g.z);
        laid.y = -(m[3]! * g.x + m[4]! * g.y + m[5]! * g.z);
        laid.z = -(m[6]! * g.x + m[7]! * g.y + m[8]! * g.z);
        support!.react(hit.carrier, other.at, laid);
      }
      p.x += com.x;
      p.y += com.y;
      p.z += com.z;
      out.force(p, g);
    }
    if (s.righted > 0) turnUp(f, b, c.env.mu, mass, 2 * loaded > f.hub.length, out);
    burns(f, mean, out);
    round(s);
    s.slip = Math.fround(s.slip);
    s.grip = Math.fround(s.grip);
    s.ahead = Math.fround(s.ahead);
    s.aside = Math.fround(s.aside);
  },
  aloft({ fit: f, dt }, _def, s) {
    const mean = meanSpin(f);
    for (let i = 0; i < f.hub.length; i++) before[i] = s.travel[i]!;
    for (let i = 0; i < f.hub.length; i++) {
      f.probes[i]!.s.inContact = false;
      if (!s.broken[i]) hang(f, i, f.pair[i]! < 0 ? 0 : before[f.pair[i]!]!, mean, dt);
    }
    s.surface = 0;
    s.slip = 0;
    round(s);
  },

  busy: { words: 'is being driven', now: (_def, s) => s.busy },
  work: ({ wheels: { length } }, s) => length * (s.surface > 0 ? WORK : WORK_ALOFT),
  stance({ mp: { com }, w }, { p, hub, up: [up], fore: [fore], side: [side] }, { tread: { radius } }, s, out) {
    if (s.surface === 0) return false;
    out.grip = s.grip;
    // (Kept is how the centre of mass goes. Its rolling is none of it: it is told level with that.)
    const own = v3.scale(v3.cross(up!, v3.sub(partPoint(p, [0, 0, 0]), com)), v3.dot(w, up!));
    out.over.x = s.aside + v3.dot(own, side!);
    out.over.y = s.ahead + v3.dot(own, fore!);
    out.over.z = 0;
    out.way = s.crab;
    const [c, d] = [Math.cos(s.crab), Math.sin(s.crab)];
    const along = v3.addScaled(v3.scale(fore!, c), side!, d);
    const across = v3.addScaled(v3.scale(side!, c), fore!, -d);
    let [height, port, starboard, astern, ahead] = [0, 0, 0, 0, 0];
    hub.forEach((h, i) => {
      const at = v3.sub(h, com);
      height += (radius - s.travel[i]! - v3.dot(at, up!)) / hub.length;
      port = Math.max(port, -v3.dot(at, across));
      starboard = Math.max(starboard, v3.dot(at, across));
      astern = Math.max(astern, -v3.dot(at, along));
      ahead = Math.max(ahead, v3.dot(at, along));
    });
    height = Math.max(height, radius);
    out.tips.side = Math.min(port, starboard) / height;
    out.tips.ahead = ahead / height;
    out.tips.astern = astern / height;
    return true;
  },
  handling({ wheels: list, steer, lateral }): Record<string, number> {
    const mean = (of: (w: WheelsModuleDef['wheels'][number]) => number): number => list.reduce((sum, w) => sum + of(w), 0) / list.length;
    const [y, share] = [mean((w) => w.at[1]), mean((w) => w.steer)];
    // By how much of the lock more a wheel turns, the farther ahead it is: over one whole lock lies the length it turns on, and where
    // none of it is left, the axle it turns about.
    const [spread, more] = [mean((w) => (w.at[1] - y) ** 2), mean((w) => (w.at[1] - y) * (w.steer - share))];
    const brakes = list.reduce((sum, w) => sum + w.brake, 0);
    return steer === undefined || !(more > 0) ? { lateral, brakes } : { lateral, brakes, steerMax: steer.max, steerBase: spread / more, steerPivot: y - (share * spread) / more };
  },
  // (Steering is no push: it says where the wheels go.)
  effect(vessel, f, { drive, tread: { radius } }, s, input, out) {
    const weight = vessel.mp.mass * v3.len(vessel.properAccel);
    let push = 0;
    if (input === 'throttle' && drive !== undefined) push = Math.min(torqueAt(drive, radius, 1, s.ahead / radius) / radius, s.grip * weight);
    if (input === 'brake') push = -Math.sign(s.ahead) * Math.min(f.brakes, s.grip * weight);
    v3.addScaledTo(out.force, out.force, f.fore[0]!, push);
  },
};

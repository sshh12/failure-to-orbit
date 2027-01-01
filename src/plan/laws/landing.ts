/**
 * DOWN WITHOUT AIR, ON THE ENGINE. The craft falls along its path until what it needs to stop over the spot is most of what the engine
 * gives, brakes evenly to a gate over the ground just before the spot, flies the last metres to it upright and sinks onto it. All of it is
 * read from where the craft is and how fast: begun in the middle, after a cut engine or a hand at the stick, the law goes on from there. A
 * spot that can no longer be reached is flown past and come back to; one that the tanks do not reach is given up for the ground below.
 */
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { PlanState } from '@/core/contracts/plan';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3, type Vec3Tuple } from '@/core/math/vec3';
import { makeOrbit, nextApsisTime, nextRadiusCrossing, propagate, timeOfTrueAnomaly, type Orbit } from '@/sim/orbit';
import { SEPARATION } from './burn';

/** What a landing is told once; axes of the sky, about the body. */
export interface Descent {
  mu: number;
  /** How the body turns, rad/s. */
  spin: Vec3Tuple;
  /** The ground at the spot, m from the middle of the body, and the second it is there: it turns with the body. */
  spot: Vec3Tuple;
  at: number;
  /** The ground before the spot, along the path: m over the ground at the spot, `lookAt(i)` m before it. */
  way: number[];
  /** It is over the spot and only has to be set down: nothing is left to brake for. */
  over: boolean;
  /** Share of the full thrust that it begins to brake at. */
  from: number;
  craft: {
    /** Centre of mass over the feet, m. */
    below: number;
    /** Fastest it is set down, m/s. */
    touch: number;
    /** So many stages are left when it lands; `sheds`: what is before them goes before the engine is lit, else when it is empty. */
    lands: number;
    sheds: boolean;
    /** Its engine starts so few times that it is lit once and burns to the ground. */
    once: boolean;
    /** rad/s it can be turned at. */
    turns: number;
  };
}

/** What the law sees. */
export interface Look {
  /** s of the universe. */
  t: number;
  r: Vec3;
  v: Vec3;
  nose: Vec3;
  /** Feet over the ground under them, m. */
  alt: number;
  kg: number;
  /** Of the engine that burns next: N at full thrust, the least share of it, s it takes to die away. No engine: 0 N. */
  engine: { force: number; least: number; fade: number };
  stages: number;
  /** m/s in the tanks of the stages that land. */
  dv: number;
}

export interface Order {
  /** wait: falling, turned to where it will brake. */
  phase: 'wait' | 'brake' | 'near';
  nose: Vec3;
  /** Of full thrust; 0 is off. */
  share: number;
  /** Drop a stage. */
  press: boolean;
  /** Over the spot, low and slow: from here it goes straight down. */
  ready: boolean;
  /** The spot was given up for the ground below. */
  astray: boolean;
  /** To the spot over the ground, m; the wanted thrust as a share of what there is. */
  range: number;
  need: number;
}

/** It is to come to rest over the ground so high over the spot, m; the last of its braking takes so long, s. */
const GATE = 80;
const EASES = 16;
/** Slower than this toward the spot it is there, m/s. */
const ARRIVED = 4;
/** Most of the thrust that braking may ask for: the rest is to steer with. */
const MOST = 0.97;
/** Low over the ground it does not wait until it needs all of it, but begins with this share of what the engine has over the weight, and s to begin a turn. */
const CATCHES = 0.5;
const TURN_BEGINS = 3;
/** Past the spot, or when it is about to hit the ground, it stops falling within this share of its height. */
const STOPS_IN = 0.7;
/** Whoever flies over the spot does so at this height, m, and has to be over it more nearly the lower it is. */
const PASS = 80;
const LOWEST = 50;
const CONE = 0.2;
const CONE_FOOT = 4;
/** Fastest over the ground on the way to the spot, m/s; 1/s of the way that is left. */
const FAST = 40;
const CLOSING = 0.12;
/** 1/s: how fast a wrong speed is set right, over the ground and down. */
const FLAT_GAIN = 0.4;
const SINK_GAIN = 0.8;
/** It sinks so that the ground is this far off in time, s, and with so much of the thrust that is over in hand. */
const SINK_TIME = 10;
const SINK_SHARE = 0.25;
/** How far it leans up to which speed over the ground, m/s and rad; the share of it that its way is reckoned with. */
const LEANS = [
  [6, 18 * DEG],
  [12, 35 * DEG],
  [FAST, 50 * DEG],
] as const;
const LEANS_USED = 0.5;
/** On the last metres, m, it leans no more than this, rad. */
const LOW = 20;
const LEANS_LOW = 10 * DEG;
/** Faster than this it still brakes with all it has, m/s. */
const RUNS = 45;
const SLOW = 6;
/** Nearer than this only the ground below counts, not that at the spot, m. */
const AWAY = 60;
/** Under this height it only stops drifting, m. */
const UPRIGHT = 10;
/** Off by more than this the engine would push it astray, rad. */
const OFF = 40 * DEG;
const UPRIGHT_ENOUGH = 0.45;
/** An engine that gives more than is wanted at its least is lit now and then: when it is this much behind, m/s, and until it is that much ahead. */
const BEHIND = 0.4;
const IN_FRONT = 0.2;
/** Straight down begins at this height, m, this slow over the ground, m/s. */
const READY = 30;
const READY_DRIFT = 1;
/** s on the way ahead at which the ground is looked at, and the room it is to leave, m and as a share of the way to the spot, up to a most, m. */
const AHEAD = [6, 12, 24, 40] as const;
const ROOM = 60;
const ROOM_SHARE = 0.02;
const ROOM_MOST = 1000;
/** A map leaves out what is small, and is off by that. A craft sees by how much where it is; `away` m from there so much of it still holds. */
const FADES = 1500;
export const stillOff = (away: number): number => Math.max(0, 1 - away / FADES);

/** The ground is looked at every so many m, so many times, and from there on ever wider apart: far off only mountains matter. */
const LOOK = 500;
const EVEN = 64;
export const lookAt = (i: number): number => (i <= EVEN ? i * LOOK : EVEN * LOOK * (1 + 1 / EVEN) ** (i - EVEN));
const lookOf = (before: number): number => (before <= EVEN * LOOK ? before / LOOK : EVEN + Math.log(before / (EVEN * LOOK)) / Math.log1p(1 / EVEN));

/** How high the ground lies `before` m before the spot, m over the ground there. */
export function groundOn({ way }: Descent, before: number): number {
  if (way.length === 0) return 0;
  const at = Math.min(way.length - 1, lookOf(Math.max(0, before)));
  const i = Math.floor(at);
  const [a, b] = [way[i]!, way[Math.min(way.length - 1, i + 1)]!];
  return a + (b - a) * (at - i);
}

/** The spot at `t`, m from the middle of the body. */
export const spotAt = (d: Pick<Descent, 'spin' | 'spot' | 'at'>, t: number): Vec3 => quat.rotate(quat.fromRotVec(v3.scale(v3.fromTuple(d.spin), t - d.at)), v3.fromTuple(d.spot));

/** How the craft goes over the ground, seen from it. */
export interface Seen {
  up: Vec3;
  /** Level, toward the spot. */
  toward: Vec3;
  /** m over the ground to the spot; m of the feet over the ground there. */
  range: number;
  height: number;
  /** m/s over the ground, level, and up. */
  flat: Vec3;
  climb: number;
  /** m/s^2 that pull it down, and what is left of that on its way round the body. */
  pull: number;
  weight: number;
}

export function seenFrom(d: Descent, { t, r, v }: Pick<Look, 't' | 'r' | 'v'>, spot = spotAt(d, t)): Seen {
  const radius = v3.len(r);
  const up = v3.scale(r, 1 / radius);
  const ground = v3.len(spot);
  const flatTo = v3.reject(spot, up);
  const off = v3.len(flatTo);
  const range = Math.atan2(off, v3.dot(spot, up)) * ground;
  const rel = v3.sub(v, v3.cross(v3.fromTuple(d.spin), r));
  const climb = v3.dot(rel, up);
  const pull = d.mu / (radius * radius);
  return {
    up,
    toward: off > 0.01 ? v3.scale(flatTo, 1 / off) : v3.normalize(v3.anyOrthogonal(up)),
    range,
    height: radius - ground - d.craft.below,
    flat: v3.reject(rel, up),
    climb,
    pull,
    weight: pull - v3.lenSq(v3.reject(v, up)) / radius,
  };
}

/** Fastest toward a spot `range` m away that it can still stop at, with most of what it may lean, m/s. */
function closing(range: number, pull: number): number {
  let left = range;
  let speed = 0;
  for (const [upTo, lean] of LEANS) {
    const slows = LEANS_USED * pull * Math.tan(lean);
    const way = (upTo * upTo - speed * speed) / (2 * slows);
    if (way >= left) {
      speed = Math.sqrt(speed * speed + 2 * slows * left);
      break;
    }
    left -= way;
    speed = upTo;
  }
  return Math.min(CLOSING * range, speed);
}
const leanAt = (speed: number): number => (LEANS.find(([upTo]) => speed <= upTo) ?? LEANS.at(-1)!)[1];
/** m over the ground in which a craft that flies level at `speed` comes to rest. */
export const restsIn = (speed: number, pull: number): number => (speed * speed) / (2 * Math.max(1e-3, pull * Math.tan(leanAt(speed))));
/** m/s that it takes to come down from `height` m over the ground without haste. */
const sinks = (height: number, pull: number): number => 1.3 * Math.sqrt(2 * pull * Math.max(0, height)) + 3 * SINK_TIME * pull;

interface Thrust {
  /** m/s^2 of the full engine and of the least it gives. */
  full: number;
  least: number;
}

/** How fast it sinks `h` m over the ground it is to stand on, m/s. */
function sinkAt({ craft: { touch } }: Descent, h: number, weight: number, { full }: Thrust): number {
  if (h <= 0) return touch;
  return Math.max(touch, Math.min(h / SINK_TIME, Math.sqrt(2 * SINK_SHARE * Math.max(0.1 * weight, full - weight) * h)));
}

export class Landing {
  private braking = false;
  private near: boolean;
  /** The spot it stands on in the end when that is not the one it was told: with the ground, m from the middle, and when. */
  private other: { spot: Vec3Tuple; at: number } | null = null;
  private astray = false;
  private dives = false;
  private on = false;
  /** m by which the ground under the craft is higher than the map has it. */
  private off = 0;
  /** m/s the engine still owes. */
  private owes = 0;
  private stages: number | null = null;
  /** No thrust before: something is still beside it. */
  private clear = -Infinity;
  private last: number | null = null;

  constructor(private readonly d: Descent) {
    this.near = d.over;
  }

  /** It is to stand where it comes to rest: a hand has moved it there. */
  here(look: Look): void {
    const s = seenFrom(this.d, look);
    this.settle(look, s);
  }

  step(look: Look): Order {
    const { d } = this;
    const dt = this.last === null ? 0 : Math.min(1, look.t - this.last);
    this.last = look.t;
    const press = this.staging(look);
    const s = seenFrom(d, look, spotAt(this.other === null ? d : { ...d, ...this.other }, look.t));
    const { force, least } = look.engine;
    const thrust: Thrust = { full: force / look.kg, least: (force * least) / look.kg };
    const along = v3.dot(s.flat, s.toward);
    const off = this.other === null ? s.height - look.alt - (along > 0 ? groundOn(d, s.range) : 0) : 0;
    // (On its side its lowest point is not its feet.)
    this.off = Math.sign(off) * Math.max(0, Math.abs(off) - d.craft.below);
    this.near ||= this.comesNear(s, along);
    const at = this.near ? this.fly(look, s, thrust) : this.brake(look, s, thrust);
    const size = v3.len(at.accel);
    const need = thrust.full > 0 ? size / thrust.full : Infinity;
    if (!this.near && !this.braking) {
      this.dives = this.falls(look, s, thrust);
      this.braking = this.dives || need >= d.from;
    }
    const phase = this.near ? 'near' : this.braking ? 'brake' : 'wait';
    const nose = v3.normalize(phase === 'wait' ? this.ahead(s, along, thrust) : size > 1e-9 ? at.accel : s.up);
    const straight = v3.dot(look.nose, nose);
    // (What it pushes along is where it points, not where it should. Over the spot what holds it up counts.)
    const upright = v3.dot(look.nose, s.up);
    const holds = at.lifts !== null && upright > UPRIGHT_ENOUGH;
    const goes = phase !== 'wait' && look.t >= this.clear && thrust.full > 0 && (holds || straight > Math.cos(OFF));
    const wanted = holds ? at.lifts! / upright / thrust.full : need * straight;
    return {
      phase,
      nose,
      share: this.lever(goes ? wanted : 0, goes, look, thrust, dt),
      press,
      // (With nearly dry tanks it goes on by itself: between two legs nothing would hold it up.)
      ready: this.near && look.alt < READY && s.range < CONE_FOOT + 2 * CONE * READY && v3.len(s.flat) < READY_DRIFT && look.dv > sinks(look.alt, s.pull),
      astray: this.astray,
      range: s.range,
      need,
    };
  }

  /** Turned upright from where it points now, it only just catches itself over the ground. */
  private falls({ nose, alt }: Look, { up, climb, weight }: Seen, { full }: Thrust): boolean {
    const turns = v3.angle(nose, up) / this.d.craft.turns + TURN_BEGINS;
    const speed = weight * turns - climb;
    const left = alt - ((speed - climb) / 2) * turns;
    return speed > 0 && speed * speed > 2 * CATCHES * Math.max(0, full - weight) * left;
  }

  /** Empty stages, and those that do not land, go first; the engine waits until they are out of the way. */
  private staging(look: Look): boolean {
    const { lands, sheds } = this.d.craft;
    if (this.stages !== null && look.stages < this.stages) this.clear = look.t + SEPARATION;
    this.stages = look.stages;
    if (look.stages <= lands || look.t < this.clear || !(sheds || look.engine.force === 0)) return false;
    this.clear = look.t + SEPARATION;
    return true;
  }

  /** It has stopped over the spot, or beside it, or beyond it. */
  private comesNear({ range, flat }: Seen, along: number): boolean {
    return v3.len(flat) < RUNS && (along < ARRIVED || range < 3 * ARRIVED);
  }

  /** Evenly slower, and in the last seconds less and less, so that it is upright when it comes to rest over the spot. Past the spot it only stops. */
  private brake(look: Look, s: Seen, thrust: Thrust): { accel: Vec3; lifts: null } {
    const { d } = this;
    const speed = v3.len(s.flat);
    const past = v3.dot(s.flat, s.toward) < speed / 2;
    const toward = past && speed > 0 ? v3.scale(s.flat, 1 / speed) : s.toward;
    const along = v3.dot(s.flat, toward);
    const left = past ? 1 : Math.max(1, s.range);
    const most = MOST * thrust.full;
    const last = 3 * left <= EASES * along;
    const evenly = last ? (2 * along * along) / (3 * left) : (6 / EASES ** 2) * (2 * left - Math.sqrt(4 * left * left - (along * along * EASES * EASES) / 3));
    let back = Math.min(most, evenly);
    // (With the ground this much higher than the map has it, the way ends under it: it goes on level, well over what else is not on the map.)
    const buried = this.off > look.alt;
    // (Past the spot it is still fast and leans far: it sinks no lower than it could stand up in.)
    const room = buried ? look.alt - GATE : past ? Math.min(STOPS_IN * look.alt, look.alt - LOWEST) : STOPS_IN * look.alt;
    const stops = s.weight + Math.max(0, -s.climb) ** 2 / (2 * Math.max(1, room));
    let lift = 0;
    let time = 0;
    // Down first: what is left of the thrust is for the way over the ground, and a spot that is too near for it is flown past.
    for (let i = 0; i < 2; i++) {
      time = last ? (2 * along) / back : along / back + EASES / 2;
      lift = Math.min(most, past ? stops : this.lifts(s, Math.max(1, time), along, thrust));
      // (Too high for the time that braking takes, or begun late, it falls and is caught before the ground.)
      this.dives = lift < stops && (this.dives || ((lift < s.weight || buried) && this.falls(look, s, thrust)));
      if (this.dives) lift = Math.min(most, stops);
      back = Math.min(back, Math.sqrt(Math.max(0.01 * most * most, most * most - lift * lift)));
    }
    const side = v3.addScaled(s.flat, toward, -along);
    const accel = v3.addScaled(v3.scale(s.up, lift), toward, -back);
    return { accel: v3.addScaled(v3.addScaled(accel, side, -4 / Math.max(4, time)), v3.cross(v3.fromTuple(d.spin), s.flat), 2), lifts: null };
  }

  /** The push up, m/s^2, that has it at the gate in `time` s, and clear of the ground on the way there. */
  private lifts(s: Seen, time: number, along: number, thrust: Thrust): number {
    const gate = sinkAt(this.d, GATE, s.pull, thrust);
    let up = (6 * (GATE + this.off * stillOff(s.range) - s.height)) / (time * time) - (4 * s.climb - 2 * gate) / time;
    for (const t of AHEAD) {
      if (t > time) break;
      const before = s.range - along * t;
      const over = groundOn(this.d, before) + this.off * stillOff(along * t) + ROOM + Math.min(ROOM_MOST, ROOM_SHARE * Math.max(0, before));
      if (s.height + s.climb * t - (s.weight * t * t) / 2 < over) up = Math.max(up, (2 * (over - s.height - s.climb * t)) / (t * t));
    }
    return Math.max(0, up + s.weight);
  }

  /** Where the push will point when it begins. */
  private ahead(s: Seen, along: number, thrust: Thrust): Vec3 {
    const back = this.d.from * thrust.full;
    if (!(back > 0) || along <= 0) return v3.len(s.flat) > 1 ? v3.neg(s.flat) : s.up;
    const lift = Math.min(back, this.lifts(s, along / back, along, thrust));
    return v3.addScaled(v3.scale(s.up, lift), v3.normalize(s.flat), -Math.sqrt(Math.max(0, back * back - lift * lift)));
  }

  /** The last of the way: to the spot over the ground, and down onto it. */
  private fly(look: Look, seen: Seen, thrust: Thrust): { accel: Vec3; lifts: number } {
    const { pull } = seen;
    const speed = v3.len(seen.flat);
    const push = pull * Math.tan(leanAt(speed));
    let s = seen;
    let height = s.range < AWAY ? look.alt : Math.min(look.alt, s.height - this.off * stillOff(s.range));
    if (!this.astray && s.range > AWAY && look.dv < pull * this.way(s, push) + sinks(height, pull)) {
      this.astray = true;
      this.settle(look, s);
      s = seenFrom(this.d, look, spotAt({ ...this.d, ...this.other! }, look.t));
      height = look.alt;
    }
    // Straight down over the spot; before that no lower than it can fly at, and no sooner than it is there.
    const over = s.range < CONE_FOOT + CONE * Math.max(0, height);
    const spare = over ? height : height - PASS;
    let sink = sinkAt(this.d, height, pull, thrust);
    let eases = (sinkAt(this.d, height + 1, pull, thrust) ** 2 - sink * sink) / 2;
    if (!over) {
      sink = spare > 0 ? Math.min(2 * sinkAt(this.d, spare, pull, thrust), spare / Math.max(2, 0.7 * this.way(s, push))) : height < LOWEST ? -Math.min(3, (LOWEST - height) / 4) : 0;
      eases = 0;
    }
    const lifts = Math.max(0, SINK_GAIN * (-sink - s.climb) + eases + s.weight);
    const miss = v3.sub(v3.scale(s.toward, height < UPRIGHT ? 0 : closing(s.range, pull)), s.flat);
    // (It falls upright: when the engine has to catch it there is no time to turn.)
    const up = Math.max(lifts, pull / 2);
    const most = up * Math.tan(height > LOW ? leanAt(speed) : LEANS_LOW);
    return { accel: v3.addScaled(v3.scale(miss, Math.min(FLAT_GAIN, most / Math.max(1e-9, v3.len(miss)))), s.up, up), lifts };
  }

  /** s until it is over the spot: to turn the speed it has into the one it wants, and the way. */
  private way({ flat, toward, range, pull }: Seen, push: number): number {
    const fast = Math.max(1, closing(range, pull));
    return v3.len(v3.addScaled(flat, toward, -fast)) / push + (2 * range) / fast;
  }

  /** The spot is from now on the ground it comes to rest over. */
  private settle(look: Look, s: Seen): void {
    const speed = v3.len(s.flat);
    const on = v3.addScaled(look.r, s.flat, restsIn(speed, s.pull) / Math.max(1e-9, speed));
    this.other = { spot: v3.toTuple(v3.scale(on, (v3.len(look.r) - look.alt - this.d.craft.below) / v3.len(on))), at: look.t };
  }

  /** The share of the thrust to ask for: what is wanted, or now and then the least there is. */
  private lever(want: number, goes: boolean, { engine }: Look, { full, least }: Thrust, dt: number): number {
    if (!goes) {
      this.owes = 0;
      this.on = false;
      return 0;
    }
    if (want >= engine.least || (this.d.craft.once && this.on)) {
      this.owes = 0;
      this.on = true;
      return Math.min(1, Math.max(engine.least, want));
    }
    this.owes += (want * full - (this.on ? least : 0)) * dt;
    if (this.on ? this.owes <= -IN_FRONT : this.owes >= Math.max(BEHIND, 2 * engine.fade * least)) this.on = !this.on;
    return this.on ? engine.least : 0;
  }
}

// ------------------------------------------------------------------------------------------------ flown ahead

/** A moment of a landing that is reckoned ahead. */
export interface Moment {
  t: number;
  r: Vec3;
  v: Vec3;
  nose: Vec3;
  /** m/s the engine has given by then, of them those that were not in the tanks, and how often it was lit. */
  dv: number;
  short: number;
  starts: number;
  /** m from the spot. */
  range: number;
}

export interface Ahead extends Moment {
  /** down: it stands; hard: it hits the ground too fast; never: it does not come down. */
  end: 'down' | 'hard' | 'never';
  /** When it is over its place and only has to go straight down; null: it never is. */
  ready: Moment | null;
  /** When it begins to brake. */
  lit: Moment | null;
  astray: boolean;
  /** m by which it comes nearer to the ground on the way than it should. */
  grazes: number;
}

type Tanks = Pick<PlanState, 'kg' | 'stages'>;

/** So long after the lowest point of its fall it stands, s, or never will; steps in which it falls or brakes, and in which it lands, s. */
const LONGEST = 7200;
const STRIDE = 1;
const STEP = 0.2;
/** Under this distance the short steps begin, m. */
const NEARLY = 3000;
/** Room over the ground that a good way down leaves: m, and as a share of the way that is left, up to a most; near the spot less. */
const CLEAR = [500, 0.05, 3000] as const;
const CLEAR_LAST = [30, 0.1] as const;
const roomAt = (before: number): number => Math.min(CLEAR[0] + CLEAR[1] * before, CLEAR_LAST[0] + CLEAR_LAST[1] * before, CLEAR[2]);
/** Faster than so many times what it is meant to be it does not stand, m/s on top. */
const HARD = 2;

/** The whole way down from `s`, flown by the same law with a thrust `strength` times what it should be. `strays`: it gives up a spot that the tanks do not reach. */
export function foresee(d: Descent, s: Pick<PlanState, 'tick' | 'r' | 'v' | 'q'> & Tanks, strength = 1, strays = true): Ahead {
  const law = new Landing(d);
  const stages = s.stages.map((x) => ({ ...x }));
  let { kg } = s;
  let { t, r, v, nose, grazes } = falls(d, s);
  let on = stages[0]?.lit === true;
  let [dv, short, starts] = [0, 0, 0];
  let [ready, lit]: (Moment | null)[] = [null, null];
  let astray = false;
  const now = (range: number): Moment => ({ t, r, v, nose, dv, short, starts, range });
  const over = (end: Ahead['end'], range: number): Ahead => ({ ...now(range), end, ready: ready!, lit: lit!, astray, grazes });
  const until = LONGEST + (meetsGround(makeOrbit('', d.mu, r, v, t), v3.len(v3.fromTuple(d.spot)), t) ?? t);
  while (t < until) {
    const seen = seenFrom(d, { t, r, v });
    const comes = v3.dot(seen.flat, seen.toward) > 0;
    const alt = seen.height - (comes ? groundOn(d, seen.range) : 0);
    if (alt <= 0) return over(-seen.climb <= HARD * d.craft.touch && v3.len(seen.flat) <= HARD * d.craft.touch ? 'down' : 'hard', seen.range);
    const first = stages[0];
    const empty = !first || first.left <= 0;
    const last = stages.length <= d.craft.lands;
    // (What the tanks do not hold is flown all the same and counted: it says how much is missing.)
    const force = first && (!empty || last) ? first.thrust * strength : 0;
    const order = law.step({ t, r, v, nose, alt, kg, engine: { force: force / strength, least: first?.minThrottle ?? 1, fade: first?.fade ?? 0 }, stages: stages.length, dv: last && strays ? velocityLeft({ kg, stages: stages.slice(0, 1) }) : Infinity });
    astray = order.astray;
    // (An engine that burns to the ground and gives more than the weight at its least never lets it down there.)
    if (d.craft.once && order.phase === 'near' && first && first.thrust * first.minThrottle > seen.pull * kg) return over('hard', seen.range);
    if (order.phase !== 'near' && comes) grazes = Math.max(grazes, roomAt(seen.range) - alt);
    if (order.phase !== 'wait') lit ??= now(seen.range);
    if (order.ready) ready ??= now(seen.range);
    if (order.press && first) {
      kg -= first.left + first.dry;
      stages.shift();
      on = false;
    }
    const step = order.phase === 'near' || seen.range < NEARLY ? STEP : STRIDE;
    const turn = v3.angle(nose, order.nose);
    const most = d.craft.turns * step;
    nose = turn <= most ? order.nose : v3.normalize(v3.addScaled(v3.scale(nose, Math.sin(turn - most)), order.nose, Math.sin(most)));
    const push = order.press ? 0 : force * order.share;
    if (push > 0 && !on) starts++;
    on = push > 0;
    const accel = v3.scale(nose, push / kg);
    const pull = v3.scale(r, -d.mu / v3.len(r) ** 3);
    const sum = v3.add(accel, pull);
    r = v3.addScaled(v3.addScaled(r, v, step), sum, (step * step) / 2);
    v = v3.addScaled(v, v3.lerp(pull, v3.scale(r, -d.mu / v3.len(r) ** 3), 0.5), step);
    v = v3.addScaled(v, accel, step);
    t += step;
    if (push > 0 && first) {
      const gives = (push / kg) * step;
      const burnt = (push / first.exhaust) * step;
      dv += gives;
      if (first.left > 0) {
        const real = Math.min(first.left, burnt);
        first.left -= real;
        kg -= real;
      } else short += gives;
    }
  }
  return over('never', seenFrom(d, { t, r, v }).range);
}

/** Longer than so many times the way it brakes on it only falls; that near behind it, rad, a spot has just been passed. */
const FALLS = 1.4;
const PASSED = 0.35;
/** It must stay so far over the ground at the spot on the way there, m. */
const ALOFT = 1000;

/** When a path that leads into the ground, or nearly, is at its lowest, s; null: it does not lead there, or no more. */
const meetsGround = (own: Orbit, ground: number, t: number): number | null => (own.conic.p / (1 + own.conic.e) < ground + ALOFT ? nextApsisTime(own, 'periapsis', t) : null);

/** The craft where it soon begins to brake: until then it falls along its path, however far round the body, and is turned in good time. */
function falls(d: Descent, s: Pick<PlanState, 'tick' | 'r' | 'v' | 'q'> & Tanks): Pick<Moment, 't' | 'r' | 'v' | 'nose'> & { grazes: number } {
  const t = s.tick / TICKS_PER_SECOND;
  const here = { t, r: s.r, v: s.v, nose: quat.rotate(s.q, v3.unitY()), grazes: -Infinity };
  const stage = s.stages.at(-d.craft.lands);
  if (!stage || !(stage.thrust > 0)) return here;
  const own = makeOrbit('', d.mu, s.r, s.v, t);
  const { P, Q, W, p, e } = own.conic;
  const spot = spotAt(d, t);
  const ground = v3.len(spot);
  const back = v3.cross(W, s.r);
  const angle = Math.atan2(v3.dot(back, spot) / v3.len(back), v3.dot(s.r, spot) / v3.len(s.r));
  const ahead = angle < 0 ? angle + 2 * Math.PI : angle;
  const kg = s.kg - s.stages.slice(0, -d.craft.lands).reduce((sum, x) => sum + x.left + x.dry, 0);
  const brakes = ((FALLS * v3.lenSq(s.v) * kg) / (2 * d.from * stage.thrust) + NEARLY) / ground;
  // (The place turns on while it falls.)
  let then: number | null = ahead < brakes || ahead > 2 * Math.PI - PASSED ? null : t;
  for (let i = 0; i < 4 && then !== null; i++) {
    const place = spotAt(d, then);
    const next: number | null = timeOfTrueAnomaly(own, Math.atan2(v3.dot(place, Q), v3.dot(place, P)) - brakes, t);
    then = i > 0 && next !== null && next - then > (own.period ?? Infinity) / 2 ? null : next;
  }
  const lowest = meetsGround(own, ground, t);
  if (lowest !== null && (then === null || lowest < then)) {
    // It meets the ground before that: it falls to where it has to begin to stop.
    const spare = (d.from * stage.thrust) / kg - d.mu / (ground * ground);
    const stops = (FALLS * (v3.lenSq(s.v) + 2 * d.mu * (1 / ground - 1 / v3.len(s.r)))) / (2 * spare) + NEARLY;
    const high = spare > 0 ? nextRadiusCrossing(own, ground + stops, -1, t) : null;
    if (high === null || high > lowest) return here;
    const at = propagate(own, high);
    return { t: high, r: at.r, v: at.v, nose: v3.normalize(v3.neg(at.v)), grazes: -Infinity };
  }
  if (then === null) return here;
  let at = propagate(own, then);
  if (v3.len(at.r) < ground + ALOFT) return here;
  // What it passes over until then, seen back from there: a mountain in the way is as far as it falls.
  const there = Math.atan2(v3.dot(at.r, Q), v3.dot(at.r, P)) + brakes;
  let grazes = -Infinity;
  let blocked: number | null = null;
  for (let i = Math.ceil(lookOf(brakes * ground)); i < d.way.length && lookAt(i) < ahead * ground; i++) {
    const height = p / (1 + e * Math.cos(there - lookAt(i) / ground)) - ground - d.craft.below - d.way[i]!;
    if (height < CLEAR[0]) blocked = i;
    grazes = Math.max(grazes, roomAt(lookAt(i)) - height);
  }
  if (blocked !== null) {
    const before = lookAt(blocked + 2) / ground;
    then = before < ahead ? timeOfTrueAnomaly(own, there - before, t) : null;
    if (then === null) return { ...here, grazes };
    at = propagate(own, then);
  }
  return { t: then, r: at.r, v: at.v, grazes, nose: v3.normalize(v3.neg(v3.reject(at.v, v3.normalize(at.r)))) };
}

function velocityLeft({ kg, stages }: Tanks): number {
  let m = kg;
  let sum = 0;
  for (const x of stages) {
    if (x.left > 0) sum += x.exhaust * Math.log(m / (m - x.left));
    m -= x.left + x.dry;
  }
  return sum;
}

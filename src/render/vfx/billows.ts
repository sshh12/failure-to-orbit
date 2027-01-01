/**
 * THE GAS OF A LAUNCH OR A LANDING as a stream of bodies with billows on them. Pure: numbers in, spheres out.
 *
 * What an engine sends to the ground is momentum and heat, and both set the size of everything here. Momentum over the air's
 * density drives the gas out along the ground, through a trench as two jets, on open ground all round: it slows as one over its
 * way and widens with it. Heat lifts: a gust of hot gas climbs as the root of its age (Morton, Taylor and Turner 1956). The gas
 * comes without a break, so what is drawn does too: each body follows the one before it, and those of one moment fill the bank
 * from the ground to its top. Most gusts are cool and stay a low bank; a hot one draws its bodies out into a tower that keeps
 * its foot. On the way out the gas of small bodies goes over into fewer large ones.
 *
 * No body knows of another: where one is and how large follows smoothly from its own way and age, so none can jump. (Only how
 * firm it is at last all the gas of a craft has in common.)
 * It steps in fixed steps of simulated time and is drawn between the last two of them: the same cloud at any number of
 * pictures a second. The site frame: x east, y up, z north, metres, the origin on the ground.
 */
import { ROUGH_LAND, windShare } from './wind';

/** Seconds of one step. */
export const CLOUD_STEP = 1 / 30;
/** Numbers of one billow in the buffer: centre, radius | turn (its own axes to those of the site) | extinction of soot and of steam (1/m), its number (0..1 of a billow on a body, 1..2 of a body), how firm its skin is 0..1 (0: a haze). */
export const BILLOW_FLOATS = 12;

/** The air of the place. */
export interface CloudAir {
  /** Pa, kg/m^3, m/s^2. */
  pressure: number;
  density: number;
  gravity: number;
  /** Wind aloft, east and north, m/s. */
  wind: [number, number];
}

/** What stands under a craft on a pad, with the pad's water: a mount, most often over a trench that opens on both sides. */
export interface CloudMount {
  /** Its middle, east and north, m, and the unit way of the trench. */
  x: number;
  z: number;
  dir: [number, number];
  /** From the middle to the mouths, and half the width, m. */
  reach: number;
  halfWidth: number;
  trench: boolean;
}

/** What one craft's engines send to the ground in a step. */
export interface CloudJet {
  /** Names the craft, and says how its gusts fall. */
  key: string;
  /** Where the jet meets the ground, east and north, m. */
  x: number;
  z: number;
  /** Way from the nozzles down to the ground, and from where they stood when they were lit, m. */
  height: number;
  climb: number;
  /** Radius of the merged jet at the nozzles, m. */
  radius: number;
  /** N, and exhaust speed, m/s. */
  thrust: number;
  speed: number;
  /** Extinction of soot it gives off, and of steam where all of it meets the water, m^2/s. */
  soot: number;
  steam: number;
  /** Of the pad it burns over; null: open ground. */
  mount: CloudMount | null;
}

/** A cylinder that holds all of it: middle east and north, radius and top, m. */
export interface CloudBounds {
  x: number;
  z: number;
  radius: number;
  top: number;
}

/** Heat of an exhaust over thrust times its speed: what is burnt over twice the energy of the jet's way. */
const HEAT = 1.3;
/** Enthalpy of a two-atomic gas over its pressure: g / (g - 1). */
const ENTHALPY = 3.5;
/** Share of the lift that is left where the water of a pad has drunk of the heat: as steam it still takes up room, but it hardly rises. */
const WET_LIFT = 0.45;
/** Speed times way of the gas over the root of the momentum flux (thrust / air density): out of a trench; round the foot of a
 * jet on open ground, and over a pad along its trench; elsewhere on a pad. (Of a free jet 3. That of the trench by the half width
 * of the cloud of 35 MN in photographs, 320 m after 10 s; steel, turning and the water's spray have the rest.) */
const TRENCH_WAY = 0.9;
const OPEN_WAY = 0.6;
const PAD_WAY = 0.3;
/** Share of the radius by which a free jet widens with its way. */
const JET_SPREAD = 0.11;
/** The same root over the way down: how fast the jet still is where it meets the ground, m/s; slower, it stirs up nothing. */
const JET_LEFT = 6.8;
const STIRS = 115;
/** A jet that has widened by so much of the half width of a trench since it left the mount over it (which is as wide as the jet) goes down it by 63 %. */
const HOLE = 0.59;
/** Less than this share of a jet is not to be seen. */
const TRACE = 0.02;

/** Half the width of the stream over its way, what the open air about it adds to that (with the root of the third power of its age: Richardson), and the height of its cool part over that. */
const WIDENS = 0.28;
const MIXES = 0.12;
const BANK = 1.15;
/** A gust lasts so many times as long as its heat takes to make up for the jet's momentum. */
const GUST = 0.36;
/** Height of a buoyant body: the square of it over its age and the root of its lift. */
const CLIMBS = 5;
/** Radius of a tower over its height. */
const STOUT = 0.14;
/** Bodies that a source gives while the gas goes its own width. */
const RATE = 2;
/** Way over the source's width from which on the gas of small ones goes over into large ones. */
const JOINS = 7;
/** Seconds a body takes to go, and at most to come: as long as the gas takes for so many times the way over which it keeps its speed. */
const COMES = 0.7;
const FIRST = 4.3;
/** Seconds after the last jet from which on the gas is carried in longer steps. */
const QUIET = 3;
/** Steps of what is owed that one picture takes on beside its own (each of them carries all the gas). */
const PAYS = 25;
/** Billows on the largest body, how far (in turn) one rolls down before another takes its place. */
const LUMPS = 9;
const ROLL = 1.9;
/** With fewer billows than all: their number falls as this power of the share of the bodies, that of the billows on each as the rest of its square. */
const MORE = 0.7;
/** The fastest it rolls, 1/s: a billow, too, takes its time to come. */
const SPINS = 1.2;
/** A body less firm than this has no billows on it. */
const BARE = 0.02;
const MOST_BODIES = 1024;

const { PI } = Math;
const smooth = (a: number, b: number, x: number): number => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};
/** How firm the skin of a body of so many mean free paths is after so many seconds. Behind four of them nothing is to be seen; with less it lets light through, and that is what makes its skin soft. And the air that it has drawn in meanwhile widens its edge. */
const skin = (depth: number, age: number): number => smooth(0.8, 4, depth) * (1 - 0.3 * smooth(10, 45, age));
/** From when to when a body shares the fate of the rest of its craft's gas, s, and how far back in time that goes: when most of this has no skin any more, the body lets go of its own. */
const SHARES = [2, 6] as const;
const RECENT = 20;

function hashKey(key: string): number {
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 16777619);
  return h >>> 0;
}
/** 0..1 from two whole numbers. */
function chance(a: number, b: number): number {
  let h = Math.imul(a ^ Math.imul(b + 1, 0x9e3779b1), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}
/** The `k`-th of an even sequence over four numbers 0..1: any stretch of it, and any part of one by one of them, leaves no hole in the others. */
const EVEN = [0.8566749, 0.7338919, 0.6287067, 0.5385973] as const;
const even = (k: number, seed: number, n: 0 | 1 | 2 | 3): number => (k * EVEN[n] + chance(seed, n)) % 1;

/** How far down a jet stirs the gas up, m. */
export const jetReach = (thrust: number, density: number): number => (JET_LEFT / STIRS) * Math.sqrt(thrust / density);

/** A jet as it was `back` of the way from its state `b` to the one before. */
function between(b: CloudJet, a: CloudJet | undefined, back: number): CloudJet {
  if (!a || back <= 0) return b;
  const m = (k: 'x' | 'z' | 'height' | 'climb' | 'radius' | 'thrust' | 'speed' | 'soot' | 'steam'): number => b[k] + (a[k] - b[k]) * back;
  return { ...b, x: m('x'), z: m('z'), height: m('height'), climb: m('climb'), radius: m('radius'), thrust: m('thrust'), speed: m('speed'), soot: m('soot'), steam: m('steam') };
}

/** Share of a jet that meets a mount (and its water), less the farther beside it blows; and of that, what goes down the hole in it: all while the craft stands there, less as it climbs. */
function onMount(j: CloudJet, m: CloudMount): [number, number] {
  const ex = j.x - m.x;
  const ez = j.z - m.z;
  const beside = Math.hypot(Math.max(0, Math.abs(ex * m.dir[0] + ez * m.dir[1]) - m.reach), Math.max(0, Math.abs(ex * m.dir[1] - ez * m.dir[0]) - m.halfWidth));
  const widened = JET_SPREAD * Math.max(j.climb, 1e-3);
  return [Math.exp(-((beside / (j.radius + widened)) ** 2)), m.trench ? 1 - Math.exp(-(((HOLE * m.halfWidth) / widened) ** 3)) : 0];
}

/** The gas of one craft: what it has given of late (m^2 of extinction), what of that is dense enough for a skin, and how much of its skin that leaves to a body, 0..1. */
interface Whole {
  gas: number;
  solid: number;
  holds: number;
}

/** Where gas comes up: one side of a trench, or the foot of a jet. */
interface Source {
  id: string;
  key: string;
  whole: Whole;
  seed: number;
  x: number;
  z: number;
  /** Way out of a trench; null: all round. */
  way: [number, number] | null;
  /** What steel and water take of its speed on a pad, 0..1, and the way along which they do not: that of the trench there; null: none. */
  held: number;
  along: [number, number] | null;
  /** Half width where the gas comes out, m, and how far from here it runs between walls. */
  size: number;
  length: number;
  /** Speed times way, m^2/s: what it drives now, and at most so far; and seconds since that was over half of this. */
  drive: number;
  most: number;
  calm: number;
  /** Rise of its hottest gas (height squared over twice the age, m^2/s), soot and steam (m^2/s), length of a gust (s). */
  rise: number;
  soot: number;
  steam: number;
  gust: number;
  /** Volume of its hot gas at the pressure of the air, m^3/s. */
  volume: number;
  /** Seconds it has blown, bodies it has given, and the share of the next that is due. */
  age: number;
  given: number;
  due: number;
  seen: boolean;
}

/** How a body stands: middle (east, up, north) and radius, how far it has rolled, its extinction of soot and of steam, its skin, how much of it is left where it goes, and the share of all bodies that was drawn beside it. */
const [X, Y, Z, R, ROLLED, GAS_SOOT, GAS_STEAM, SKIN, GOES, PART, STATE] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10] as const;
/** One body in the table: its place in the stream, the turn of its axes (four numbers), and how it stood a step ago and stands now. */
const [ANCHOR_X, ANCHOR_Z, WAY_X, WAY_Z, WAY, SPAN, SHARE, HOT, UP, RISE, SIZE, NARROW, KEEP, SOOT, STEAM, AGE, FROM, SEED, PACE, DRIVE, OWN, LEFT, AXES, WAS, NOW, FIELDS] = [
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 26, 26 + STATE, 26 + 2 * STATE,
] as const;

export class PadCloud {
  /** The bodies, the oldest first. */
  private readonly table = new Float64Array(MOST_BODIES * FIELDS);
  /** The one that is being written. */
  private readonly at = new Float64Array(STATE);
  private n = 0;
  private sources: Source[] = [];
  /** The jets at the end of the frame before. */
  private past = new Map<string, CloudJet>();
  private rest = 0;
  /** Steps since something blew, steps of the last carry, and how many of them are still to come. */
  private quiet = 0;
  private stretch = 1;
  private ahead = 0;
  /** What nobody has carried it through yet: the steps of a recall, and after them the pictures since. */
  private before: { steps: number; jetsAt: (t: number) => readonly CloudJet[]; air: CloudAir } | null = null;
  private readonly due: { dt: number; jets: readonly CloudJet[]; air: CloudAir }[] = [];
  /** Billows the last list had room for, and the share of all bodies (and of the billows on each) that are drawn for it; whether the gas has begun since. */
  private most = Infinity;
  private share = 1;
  private fresh = true;
  /** What of its extinction is drawn, 0..1: whoever needs its place thins it out by this. */
  fade = 1;
  readonly bounds: CloudBounds = { x: 0, z: 0, radius: 0, top: 0 };
  /** Extinction of what has a skin in the bodies, their mean, 1/m, and the share of soot in that of all. */
  dense = 0;
  sooty = 0;

  constructor(private readonly dry: { soot: number; steam: number }) {}

  get empty(): boolean {
    return this.n === 0 && !this.owes;
  }

  /** Not all of its past is done: there is nothing to be seen of it yet. */
  get owes(): boolean {
    return this.before !== null || this.due.length > 0;
  }

  clear(): void {
    this.n = 0;
    this.sources = [];
    this.past.clear();
    this.rest = 0;
    this.quiet = 0;
    this.stretch = 1;
    this.ahead = 0;
    this.before = null;
    this.due.length = 0;
    this.fade = 1;
  }

  /** `dt` seconds go by, at the end of which the jets do this. What is owed comes first, a part of it in each picture. */
  advance(dt: number, jets: readonly CloudJet[], air: CloudAir): void {
    if (dt > 0) this.due.push({ dt, jets, air });
    let pays = PAYS + dt / CLOUD_STEP;
    for (let b = this.before; b && pays > 0;) {
      this.step(b.jetsAt((1 - b.steps) * CLOUD_STEP), b.air);
      // (Those the gas has gone ahead of are for nothing.)
      if (this.ahead === 0) pays--;
      if (--b.steps > 0) continue;
      this.past = new Map(b.jetsAt(0).map((j) => [j.key, j]));
      this.before = b = null;
    }
    while (!this.before && this.due.length > 0 && pays > 0) {
      const d = this.due.shift()!;
      this.go(d.dt, d.jets, d.air);
      pays -= d.dt / CLOUD_STEP;
    }
  }

  /** What the gas has gone through before anybody looked: `jetsAt(t)` from `-seconds` to now. */
  recall(seconds: number, jetsAt: (t: number) => readonly CloudJet[], air: CloudAir): void {
    const steps = Math.round(seconds / CLOUD_STEP);
    if (steps > 0) this.before = { steps, jetsAt, air };
  }

  /** (Each step has the jets as they were at its own time.) */
  private go(dt: number, jets: readonly CloudJet[], air: CloudAir): void {
    this.rest += dt;
    while (this.rest >= CLOUD_STEP - 1e-9) {
      this.rest -= CLOUD_STEP;
      const back = Math.max(this.rest, 0) / dt;
      this.step(jets.map((j) => between(j, this.past.get(j.key), back)), air);
    }
    this.past = new Map(jets.map((j) => [j.key, j]));
  }

  // ------------------------------------------------------------------------------------------------ what comes in

  private step(jets: readonly CloudJet[], air: CloudAir): void {
    const h = CLOUD_STEP;
    if (this.n === 0) this.fresh = true;
    for (const s of this.sources) s.seen = false;
    for (const j of jets) {
      if (!(j.thrust > 0) || !(air.density > 0)) continue;
      const root = Math.sqrt(j.thrust / air.density);
      // What is left of it down there: a jet that has come far has mixed itself away.
      const left = Math.max(0, 1 - j.height / jetReach(j.thrust, air.density)) ** 1.5;
      if (left <= 0) continue;
      const [on, down] = j.mount ? onMount(j, j.mount) : [0, 0];
      const through = on * down;
      const steam = on * j.steam;
      const heat = (HEAT * j.thrust * j.speed * left) / (ENTHALPY * air.pressure);
      const gust = (GUST * ENTHALPY * air.pressure) / (air.density * air.gravity * HEAT * j.speed);
      const lift = air.gravity * heat * (1 - (1 - WET_LIFT) * smooth(0, 1, steam / Math.max(j.soot, 1e-6)));
      const feed = (id: string, x: number, z: number, way: [number, number] | null, size: number, length: number, share: number, drive: number, held = 0, along: [number, number] | null = null): void => {
        if (share < TRACE) return;
        let s = this.sources.find((o) => o.id === id);
        if (!s) this.sources.push((s = { id, key: j.key, whole: this.sources.find((o) => o.key === j.key)?.whole ?? { gas: 0, solid: 0, holds: 1 }, seed: hashKey(id), x, z, way, held, along, size, length, drive: 0, most: 0, calm: 0, rise: 0, soot: 0, steam: 0, gust, volume: 0, age: 0, given: 0, due: 0, seen: true }));
        s.drive += (drive * root * Math.sqrt(left * share) - s.drive) * Math.min(1, h / 0.5);
        Object.assign(s, { x, z, size, gust, held, seen: true, rise: (CLIMBS / 2) * Math.sqrt(lift * share * gust), soot: j.soot * left * share, steam: steam * left * share, volume: heat * share });
        this.give(s, h);
      };
      if (j.mount) {
        const { x, z, dir, reach, halfWidth } = j.mount;
        for (const side of [1, -1]) feed(`${j.key}|${side}`, x, z, [dir[0] * side, dir[1] * side], halfWidth, reach, through / 2, TRENCH_WAY);
      }
      // (Steel and water take half of the way out of it on a pad, but not where that opens into its trench: the gas from there runs after that of the banks.)
      feed(`${j.key}|foot`, j.x, j.z, null, j.radius + JET_SPREAD * j.height, 0, 1 - through, OPEN_WAY, on * (1 - PAD_WAY / OPEN_WAY), j.mount?.trench ? j.mount.dir : null);
    }
    for (const s of this.sources) {
      if (!s.seen) s.drive = 0;
      s.most = Math.max(s.most, s.drive);
      s.calm = s.drive > 0.5 * s.most ? 0 : s.calm + h;
    }
    // A cloud that nothing drives any more changes slowly: it is carried on by several steps at once, ahead of the time.
    this.quiet = this.sources.some((s) => s.seen) ? 0 : this.quiet + 1;
    if (this.ahead > 0) this.ahead--;
    else {
      this.stretch = this.quiet > QUIET / h ? 4 : 1;
      this.ahead = this.stretch - 1;
      this.carry(this.stretch * h, air);
    }
  }

  /** Way over which the speed of a source's gas has not fallen yet. */
  private near(s: Source): number {
    return (s.way ? 4 : 1.6) * s.size;
  }

  /** Half the width of the stream where the body at `o` is. */
  private half(o: number): number {
    const b = this.table;
    return b[o + SIZE]! + WIDENS * b[o + WAY]! + MIXES * b[o + AGE]! ** 1.5;
  }

  /** The bodies that a source gives in this step. */
  private give(s: Source, h: number): void {
    s.age += h;
    const rate = Math.min((RATE * s.drive) / (this.near(s) * 2 * s.size) * (s.way ? 1 : 3), 45);
    s.due += rate * h;
    for (; s.due >= 1; s.due--) {
      if (this.n >= MOST_BODIES) continue;
      const k = ++s.given;
      const seed = (s.seed ^ Math.imul(k, 0x2545f491)) >>> 0;
      const b = this.table;
      const o = this.n++ * FIELDS;
      const span = 2 * even(k, s.seed, 1) - 1;
      const share = even(k, s.seed, 2);
      // (Over a pad more of it goes along the trench than against the steel, as much more as it is faster.)
      const turn = 2 * PI * even(k, s.seed, 1);
      const around = s.along ? Math.atan2(s.along[1], s.along[0]) + turn - (0.5 * s.held / (2 - s.held)) * Math.sin(2 * turn) : turn;
      const [wx, wz] = s.way ?? [Math.cos(around), Math.sin(around)];
      // A gust is hot by itself, on each side of the stream by another measure: most are cool, a few are not.
      const at = s.age / s.gust;
      const heatAt = (row: number): number => {
        const c = (i: number): number => chance(s.seed + 1 + row, 900 + Math.floor(at) + i);
        return c(0) + (c(1) - c(0)) * smooth(0, 1, at % 1);
      };
      const across = s.way ? span + 1 : 1 + Math.sin(3 * around);
      const side = Math.min(Math.floor(across), 1);
      const warm = smooth(0.1, 1, heatAt(side) + (heatAt(side + 1) - heatAt(side)) * smooth(0, 1, across - side));
      const hot = s.way ? 0.1 + 0.9 * warm ** 1.5 : 0.35 + 0.3 * warm;
      b[o + ANCHOR_X] = s.x; b[o + ANCHOR_Z] = s.z; b[o + WAY_X] = wx; b[o + WAY_Z] = wz; b[o + WAY] = 0;
      b[o + SPAN] = s.way ? span : 0; b[o + SHARE] = share; b[o + HOT] = hot; b[o + UP] = s.size; b[o + RISE] = s.rise;
      b[o + SIZE] = s.size; b[o + NARROW] = (s.way ? 0.38 : 0.55) + 0.42 * chance(seed, 1) ** 1.5; b[o + KEEP] = even(k, s.seed, 0);
      b[o + SOOT] = s.soot / rate; b[o + STEAM] = s.steam / rate; b[o + AGE] = (s.due - 1) / rate;
      // (Round the foot of a jet the slow ones fill the middle.)
      const free = s.along ? (wx * s.along[0] + wz * s.along[1]) ** 2 : 0;
      b[o + PACE] = (1 - (s.way ? 0.35 : 0.8) * even(k, s.seed, 3)) * (1 - s.held * (1 - free)); b[o + DRIVE] = s.drive;
      b[o + OWN] = s.volume / rate;
      b[o + FROM] = this.sources.indexOf(s); b[o + SEED] = seed;
      // The way it pushes out of the bank: up, to its side, and on.
      fromUp(b, o + AXES, 0.5 * wx + (s.way ? -wz * span : 0), 0.4 + 1.2 * share, 0.5 * wz + (s.way ? wx * span : 0));
      b[o + LEFT] = 0; b[o + NOW + ROLLED] = 0; b[o + NOW + PART] = this.share;
      this.place(o, 0);
      for (let i = 0; i < STATE; i++) b[o + WAS + i] = b[o + NOW + i]!;
    }
  }

  // ------------------------------------------------------------------------------------------------ how it goes on

  private carry(h: number, air: CloudAir): void {
    const b = this.table;
    const total = this.n;
    let kept = 0;
    let drawn = 0;
    for (const { whole } of this.sources) whole.gas = whole.solid = 0;
    for (let i = 0; i < total; i++) {
      const o = i * FIELDS;
      const s = this.sources[b[o + FROM]!]!;
      const way = b[o + WAY]!;
      const age = (b[o + AGE]! += h);
      const y = b[o + NOW + Y]!;
      const half = this.half(o);
      // What drove it out drives it on, and what comes after it pushes. The jet it rides in slows with its way; inside a trench it
      // is the steam that wells up over it. What has climbed is left behind.
      const drive = Math.max(b[o + DRIVE]!, s.drive);
      const gone = Math.max(way - s.length, 0) + this.near(s);
      const jet = (drive / gone) * (0.3 + 0.7 * smooth(0, Math.max(s.length, 1), way));
      const speed = (b[o + PACE]! * jet) / (1 + Math.max(0, y / (BANK * half) - 0.4));
      b[o + WAY] = way + speed * h;
      // Where the jet has ended the gas is a puff, which slows with the third power of its way: what left last stays at the pad. (The
      // end runs after the gas twice as fast as that goes: it has reached what left as long before it as it is ago.)
      b[o + DRIVE] = drive - (drive - s.drive) * smooth(0.4, 0.6, s.calm / age) * Math.min(1, (2 * speed * h) / gone);
      // A body of hot gas is as heavy as the air it moves: it starts slowly.
      // And the end of a gust rises the less the less of it comes after: it lies as a slope, not as a row of balls one on the other.
      const climb = Math.min(b[o + RISE]! / b[o + UP]!, 0.5 * air.gravity * age) * smooth(1, 0.5, s.calm / age);
      b[o + UP]! += climb * h;
      const free = 8 / (8 + jet);
      const wind = windShare(y, ROUGH_LAND) * free;
      b[o + ANCHOR_X]! += air.wind[0] * wind * h;
      b[o + ANCHOR_Z]! += air.wind[1] * wind * h;
      // (The larger it has grown, the faster it mixes away.)
      const dry = h * (1 + (age / 150) ** 2);
      b[o + SOOT]! *= Math.exp(-this.dry.soot * dry);
      b[o + STEAM]! *= Math.exp(-this.dry.steam * dry * (0.5 + 0.7 * b[o + SHARE]! + 0.6 * Math.abs(b[o + SPAN]!)));
      for (let k = 0; k < STATE; k++) b[o + WAS + k] = b[o + NOW + k]!;
      b[o + NOW + ROLLED]! += Math.min((0.5 * (speed + b[o + HOT]! * climb)) / half + 0.03, SPINS) * h;
      if (!this.place(o, h)) continue;
      drawn += 1 + Math.ceil(this.lumpsOf(o, b[o + NOW + PART]!));
      if (kept !== i) b.copyWithin(kept * FIELDS, o, o + FIELDS);
      kept++;
    }
    this.n = kept;
    for (const { whole } of this.sources) whole.holds = whole.gas > 0 ? smooth(0.1, 0.4, whole.solid / whole.gas) : 1;
    // Fewer for a setting that allows fewer, always the same ones, and slowly: each of them shrinks away. More only of gas that is
    // still coming.
    const want = Math.min(1, this.share * Math.sqrt((0.86 * this.most) / Math.max(drawn, 1)));
    if (want < this.share) this.share += (want - this.share) * Math.min(1, h / 0.4);
    else if (this.quiet === 0) this.share += (want - this.share) * Math.min(1, h / 4);
  }

  /** Where the body at `o` stands by its way, its height and its age; false: it is gone, or will never be drawn. */
  private place(o: number, h: number): boolean {
    const b = this.table;
    const way = b[o + WAY]!;
    const size = b[o + SIZE]!;
    const s = this.sources[b[o + FROM]!]!;
    const half = this.half(o);
    const share = b[o + SHARE]!;
    const tower = b[o + HOT]! * b[o + UP]!;
    const at = o + NOW;
    // (What there was no room for does not come back: only gas that comes later has more bodies to it.)
    const part = (b[at + PART] = Math.min(b[at + PART]!, this.share));
    // Of the bodies of a place so many are left; the last third of them is on its way out.
    // (Those of a tower stay longer: it stands free, and is a chain of many.)
    const run = ((JOINS * size) / Math.max(Math.max(way - s.length, 0) + this.near(s), JOINS * size)) ** (1 - 0.5 * share);
    const there = smooth(0, 0.4, 1.4 - b[o + KEEP]! / Math.max(run * part ** MORE, 1e-6));
    const before = b[o + LEFT]!;
    const comes = Math.min(COMES, (FIRST * this.near(s) ** 2) / Math.max(b[o + DRIVE]!, 1e-3));
    const left = (b[o + LEFT] = before + Math.min(Math.max(there - before, -h / COMES), h / comes));
    if (before <= 0 && left <= 0 && h > 0) return false;
    const age = b[o + AGE]!;
    const grown = 1 + 0.006 * age;
    const bank = BANK * half;
    const free = tower / (tower + bank);
    const whole = (b[o + NARROW]! * half * (1 - share * (0.25 + 0.2 * free)) + STOUT * tower * share) * grown;
    // (Fewer of them are larger, by what the missing ones would hold.)
    const r = whole * part ** (-MORE / 3);
    // (A tower stretches the more the higher: its foot stays on the ground.)
    const y = 0.3 * r + share * Math.max(bank - 0.9 * r, 0) + share * share * tower;
    // Round on top, and a tower draws in.
    const across = b[o + SPAN]! * half * Math.sqrt(1 - 0.7 * share * share) * (1 - 0.4 * share * free);
    b[at + X] = b[o + ANCHOR_X]! + b[o + WAY_X]! * way - b[o + WAY_Z]! * across;
    b[at + Y] = y;
    b[at + Z] = b[o + ANCHOR_Z]! + b[o + WAY_Z]! * way + b[o + WAY_X]! * across;
    // (Three of them share a place, and what is lost on the way is in those that are left. In thin air the jet's own gas takes up
    // the room. The skin is that of the gas of the place, whatever part of it this body is: neighbours turn to haze together.)
    const deep = 0.55 * half * grown + STOUT * tower * share;
    const volume = b[o + OWN]! + ((run * 4.19) / 3) * deep ** 3;
    const depth = ((b[o + SOOT]! + b[o + STEAM]!) / volume) * deep;
    // (And all the gas of a craft lets go of it at last: no single ball is left standing in the fog.)
    const own = skin(depth, age);
    const gas = (b[o + SOOT]! + b[o + STEAM]!) * left * Math.exp(-age / RECENT);
    s.whole.gas += gas;
    s.whole.solid += gas * own;
    const firm = own * (1 - smooth(SHARES[0], SHARES[1], age) * (1 - s.whole.holds));
    b[at + R] = r * left;
    // (One that goes frays away before it is small: no ball is left in clear air.)
    const going = left * left;
    const thin = going / volume;
    b[at + GAS_SOOT] = b[o + SOOT]! * thin;
    b[at + GAS_STEAM] = b[o + STEAM]! * thin;
    b[at + GOES] = going;
    b[at + SKIN] = firm;
    return depth > 0.02;
  }

  /** Billows on it, the last one in part: the more the farther out of the bank it stands. */
  private lumpsOf(o: number, part: number): number {
    const b = this.table;
    return part ** (2 - MORE) * LUMPS * (0.25 + 0.75 * Math.max(b[o + SHARE]!, Math.abs(b[o + SPAN]!)) + 0.4 * b[o + SHARE]!);
  }

  /** How deep in the gas a point is: 0 outside, 1 from the solid middle of a body on. */
  inside(x: number, y: number, z: number): number {
    const b = this.table;
    let deep = 0;
    for (let i = 0; i < this.n; i++) {
      const at = i * FIELDS + NOW;
      const r = b[at + R]!;
      if (r > 0) deep = Math.max(deep, smooth(1.2, 0.8, Math.hypot(x - b[at + X]!, y - b[at + Y]!, z - b[at + Z]!) / r) * b[at + GOES]! * b[at + SKIN]!);
    }
    return deep * this.fade;
  }

  // ------------------------------------------------------------------------------------------------ what is drawn

  /** Write the billows as they are now, at most `most`; returns how many. First the bodies that have a skin, then the billows on them, then the hazes, the youngest of each first: where there are too many, the last of them is what nobody misses. */
  pack(out: Float32Array, most: number): number {
    this.most = most;
    // (Gas that has just begun starts with about the share that the cloud of a large rocket ends with.)
    if (this.fresh) this.share = Math.min(1, Math.sqrt(most / 4500));
    this.fresh = false;
    const total = this.owes ? 0 : this.n;
    const a = Math.min(1, (this.stretch - 1 - this.ahead + this.rest / CLOUD_STEP) / this.stretch);
    const at = this.at;
    let n = 0;
    let mass = 0;
    let all = 0;
    let soot = 0;
    let volume = 0;
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity, top = 0;
    for (const bare of [false, true]) {
      for (let i = total - 1; i >= 0 && n < most; i--) {
        const o = i * FIELDS;
        if (!this.stands(o, a) || (at[SKIN]! < BARE) !== bare) continue;
        const x = at[X]!, y = at[Y]!, z = at[Z]!, r = at[R]!;
        const firm = Math.max(at[GOES]! * at[SKIN]! * this.fade, 1e-3);
        const p = n++ * BILLOW_FLOATS;
        out[p] = x; out[p + 1] = y; out[p + 2] = z; out[p + 3] = r;
        // (It rolls over, the way its billows go down it.)
        out[p + 4] = Math.atan2(this.table[o + WAY_Z]!, this.table[o + WAY_X]!); out[p + 5] = 0.35 * at[ROLLED]!;
        turned(out, p + 4, this.table, o + AXES);
        out[p + 8] = at[GAS_SOOT]! * this.fade; out[p + 9] = at[GAS_STEAM]! * this.fade; out[p + 10] = 1 + chance(this.table[o + SEED]!, 6); out[p + 11] = firm;
        const v = r * r * r;
        const gas = v * (out[p + 8]! + out[p + 9]!);
        volume += v;
        mass += gas * firm;
        all += gas;
        soot += v * out[p + 8]!;
        const far = 1.6 * r;
        x0 = Math.min(x0, x - far); x1 = Math.max(x1, x + far); z0 = Math.min(z0, z - far); z1 = Math.max(z1, z + far); top = Math.max(top, y + far);
      }
      const bodies = n;
      for (let i = total - 1, body = 0; !bare && body < bodies; i--) {
        if (this.stands(i * FIELDS, a) && at[SKIN]! >= BARE) n = this.dress(out, n, most, body++ * BILLOW_FLOATS, i * FIELDS);
      }
    }
    this.dense = volume > 0 ? mass / volume : 0;
    this.sooty = all > 0 ? soot / all : 0;
    if (n === 0) x0 = x1 = z0 = z1 = 0;
    const b = this.bounds;
    b.x = (x0 + x1) / 2;
    b.z = (z0 + z1) / 2;
    b.radius = Math.hypot(x1 - b.x, z1 - b.z);
    b.top = top;
    return n;
  }

  /** How the body at `o` stands `a` of the way from the step before to the last one, all of it by the same measure, into `at`; false: too small to be seen. */
  private stands(o: number, a: number): boolean {
    const b = this.table;
    for (let k = 0; k < STATE; k++) this.at[k] = b[o + WAS + k]! + (b[o + NOW + k]! - b[o + WAS + k]!) * a;
    return this.at[R]! >= 0.2;
  }

  /** The billows on one body (which stands in `at`): they come up where it pushes out of the bank, roll down its flanks and go in. */
  private dress(out: Float32Array, n: number, most: number, body: number, o: number): number {
    const b = this.table;
    const seed = b[o + SEED]!;
    const radius = out[body + 3]!;
    const count = this.lumpsOf(o, this.at[PART]!);
    // (They draw in as its skin goes: none is left standing in its haze as a ball.)
    const seen = this.at[SKIN]!;
    for (let k = 0; k < count && n < most; k++) {
      const there = smooth(k, k + 1, count) * seen;
      const at = this.at[ROLLED]! / ROLL + chance(seed, 20 + k);
      const life = Math.floor(at);
      const t = at - life;
      const c = 100 + 5 * k + 311 * life;
      const r = radius * (0.26 + 0.44 * chance(seed, c) ** 2) * smooth(0, 0.4, t) * smooth(1, 0.6, t) * there;
      if (r < 0.2) continue;
      const theta = 1.1 * Math.sqrt(chance(seed, c + 1)) + ROLL * 0.7 * t;
      const phi = 2 * PI * chance(seed, c + 2);
      const p = n++ * BILLOW_FLOATS;
      // It sits in the skin, some deeper than others.
      const st = Math.sin(theta);
      const far = (0.98 - 0.45 * (1 - seen)) * radius - r * (0.7 - 0.6 * chance(seed, c + 3));
      out[p] = far * st * Math.cos(phi); out[p + 1] = far * Math.cos(theta); out[p + 2] = far * st * Math.sin(phi);
      rotate(out, p, b, o + AXES);
      out[p]! += out[body]!;
      out[p + 1] = Math.max(out[body + 1]! + out[p + 1]!, 0.2 * r);
      out[p + 2]! += out[body + 2]!;
      out[p + 3] = r;
      out[p + 4] = phi; out[p + 5] = theta;
      turned(out, p + 4, b, o + AXES);
      out[p + 8] = out[body + 8]!; out[p + 9] = out[body + 9]!; out[p + 10] = 0.999 * chance(seed, c + 4); out[p + 11] = out[body + 11]!;
    }
    return n;
  }
}

/** The turn that takes the y axis to this way, into `q`. */
function fromUp(q: Float64Array, o: number, x: number, y: number, z: number): void {
  const l = Math.hypot(x, y, z) || 1;
  const w = 1 + y / l;
  const n = Math.hypot(z / l, x / l, w) || 1;
  q[o] = z / l / n;
  q[o + 1] = 0;
  q[o + 2] = -x / l / n;
  q[o + 3] = w / n;
}
// (These two are called a thousand times a picture. They find their numbers where the answer goes: as arguments each of them would
// be a piece of garbage.)
/** What stands at `at` in the axes `q` turns from, in those it turns to. */
function rotate(out: Float32Array, at: number, q: Float64Array, o: number): void {
  const a = out[at]!, b = out[at + 1]!, c = out[at + 2]!;
  const x = q[o]!, y = q[o + 1]!, z = q[o + 2]!, w = q[o + 3]!;
  const tx = 2 * (y * c - z * b);
  const ty = 2 * (z * a - x * c);
  const tz = 2 * (x * b - y * a);
  out[at] = a + w * tx + y * tz - z * ty;
  out[at + 1] = b + w * ty + z * tx - x * tz;
  out[at + 2] = c + w * tz + x * ty - y * tx;
}
/** The turn of what has rolled so far (the second number at `at`) down from the pole of `q` along a meridian (the first, phi): y goes over to (cos phi, 0, sin phi). */
function turned(out: Float32Array, at: number, q: Float64Array, o: number): void {
  const phi = out[at]!, roll = out[at + 1]!;
  const s = Math.sin(roll / 2);
  const x = q[o]!, y = q[o + 1]!, z = q[o + 2]!, w = q[o + 3]!;
  const a = Math.sin(phi) * s, c = -Math.cos(phi) * s, d = Math.cos(roll / 2);
  out[at] = w * a + x * d + y * c;
  out[at + 1] = y * d + z * a - x * c;
  out[at + 2] = w * c + z * d - y * a;
  out[at + 3] = w * d - x * a - z * c;
}

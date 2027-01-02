/**
 * THE CLIMB: from the ground, or from whatever state a craft is in on its way up, to an orbit that lasts. One law for every rocket and
 * every body; the leg flies it, and `predict` flies the same lines on a point mass.
 *
 * It follows no plan. At every look what to do follows from what the craft is and does:
 *   in thick air    the nose goes where the height asks for it, never further from the airflow than the weakest joint takes
 *   above it        one steady elevation over all the burns that are left ends the climb level at the speed of the orbit (`steadyPitch`);
 *                   a craft that is high enough already coasts to the top of its path and burns there
 *   stages          what is empty is dropped, but not in thick air: the craft first coasts out of it. What still burns is dropped only
 *                   when orbit is in reach without it and not with it
 *   the end         an orbit, or `lost`: what is left does not reach one, for certain. What then is the planner's business
 * What it remembers are times (how long there has been no thrust, since when a look ahead was bad). It is thrown away with the leg.
 */
import { clamp, DEG, G0 } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';

// ------------------------------------------------------------------------------------------------ what it is told

/** Air by height: kg/m^3 every `step` m up to `top`. */
export interface Air {
  top: number;
  step: number;
  density: number[];
}

/** The body, as much of it as a climb feels. Plain data: it travels with the leg. */
export interface Globe {
  mu: number;
  radius: number;
  /** rad/s about each axis. */
  spin: Vec3;
  air: Air | null;
  /** Height over that radius from which the air is counted: where the surface of reference lies under the craft, m. */
  sea: number;
  /** The ground ahead stays under this height, m over the reference radius. */
  clear: number;
}

/** The orbit a climb ends in: periapsis at least, and the height it levels off at, m over the reference radius; the normal of its plane, or whichever the climb is in. */
export interface ClimbAim {
  pe: number;
  ap: number;
  normal: Vec3 | null;
}

/** A burn still to come at full throttle: m/s^2 it begins with, exhaust speed, m/s, and how long its propellant lasts, s. */
export interface Burn {
  accel: number;
  exhaust: number;
  time: number;
}

/** The craft at one moment. Position and velocity in axes about the body that do not turn. */
export interface Look {
  /** s. */
  t: number;
  r: Vec3;
  v: Vec3;
  nose: Vec3;
  /** rad/s. */
  spin: number;
  /** m over the ground. */
  alt: number;
  landed: boolean;
  /** The pad holds it until its first stage is fired. */
  clamped: boolean;
  /** An engine gives thrust. */
  lit: boolean;
  /** The next thing to burn is under something empty that must be dropped first. */
  empty: boolean;
  /** kg that can be dropped without ending the burn. */
  shell: number;
  burns: Burn[];
  /** Pa rad its joints bear. */
  load: number;
  /** It can turn without its engines. */
  thrusters: boolean;
  /** Somebody else turns it: where it points and how it spins is their doing. */
  led?: boolean;
}

export type Phase = 'pad' | 'rise' | 'turn' | 'level' | 'coast' | 'circle' | 'shed' | 'over';

export interface Order {
  phase: Phase;
  /** Where the nose goes and where its +Z side faces; `hold`: the craft's own hold keeps it along its way instead. */
  nose: Vec3;
  dorsal: Vec3 | null;
  hold: 'ahead' | 'back' | null;
  lever: number;
  press: boolean;
  /** s until its engines are wanted again; 0: they are wanted, or may be at any time. */
  rest: number;
  end: 'orbit' | 'lost' | null;
}

// ------------------------------------------------------------------------------------------------ numbers

/** Where the air is this thin, kg/m^3: the climb is steered to its orbit; shells may go; the first turn is over; a nose may stand across it. */
const STEER_DENSITY = 1.84e-2;
const SHELL_DENSITY = 5.7e-4;
const TURN_DENSITY = 1.63e-4;
const HIGH_DENSITY = 3.4e-6;
/** The same by pressure of the wind, Pa. */
const STEER_Q = 4000;
const SHELL_Q = 400;
/** Two stages part cleanly under this, Pa; a craft that hardly climbs, m/s, has no better moment to wait for. */
const PARTING_Q = 1500;
const TOP_CLIMB = 15;

/** The first turn: straight up to the first height, m; then down by so many degrees at the end of it, with this exponent, to the least pitch. */
const STRAIGHT = 800;
const TURN_BY = 68;
const TURN_BENDS = 0.6;
const TURN_LEAST = 22;
/** Where hardly any air is: straight up so far, m. */
const CLEAR_OF_GROUND = 150;
/** Over ground that rises ahead the craft gains so much of the weight as speed upward. */
const LIFT_OVER = 0.5;

/** Share of what the joints bear that steering may spend, the load seen this far ahead, s, in air that thins by e in so many m. */
const LOAD_SHARE = 0.45;
const LOAD_AHEAD = 4;
const SCALE_HEIGHT = 7500;
/** From this pressure on the throttle is eased; at the second it is at its least, Pa. */
const EASE_Q = 40e3;
const LEAST_Q = 50e3;
/** Largest acceleration that is flown, m/s^2. */
const MOST_ACCEL = 4 * G0;
/** Slower than this against the air, m/s, a path says nothing yet. */
const SLOW = 80;
/** A path so much under the pitch of the turn raises the nose, by at most the second, rad. */
const LAG = 6 * DEG;
const RAISE = 40 * DEG;

/** The end may lie so far over the height that is aimed at, m; a craft that sinks is caught over this share of the air, and lower down within so many m. */
const OVER = 15e3;
const CATCH_SHARE = 0.87;
const CATCH_WITHIN = 4e3;
/** Bare parts (legs, tanks) stand the air no longer where its density times the sixth power of the speed is over this, kg/m^3 (m/s)^6: from there the craft climbs so fast at least, m/s, and out of it in so many s, gaining so much, m/s^2. */
const HOT = 1e15;
const OUT_OF_HEAT = 150;
const OUT_WITHIN = 60;
const OUT_AT = 3;
/** Lower side under upper side of the orbit that is aimed at, at least, m; near it the throttle is eased. */
const APSIS_BAND = 12e3;
const EASE_OFF = 60e3;

/** Shares of the air's height: a coast begins over the first; a climb that sinks under the second is lost. */
const COAST_SHARE = 0.57;
const FLOOR_SHARE = 0.39;
/** A coast to the top of the path is worth it when it is at least so far away, s. */
const COAST_LEAST = 60;
/** A burn at the top begins so long before its half, s; one that is late counts within this share of a turn; it eases off over so long, s. */
const LIGHT_LEAD = 4;
const NEAR_APSIS = 0.05;
const APSIS_EASE = 5;
/** A path that comes down to this share of the air and no lower lasts another turn. */
const LASTS_SHARE = 0.95;
/** A burn at the top waits for the nose, rad; within the second the engine may help it round. */
const ALIGNED = 4 * DEG;
const TURNS_ON_ENGINE = 40 * DEG;
const ASTRAY = 50 * DEG;
/** Levers that only turn the craft. */
const TURN_LEVER = 0.1;
const LEAST_LEVER = 0.01;
/** A nose that is no nearer after so long, s, is not turned by what the craft has; a spin over this share of what it was is not being caught. */
const STUCK_TIME = 25;
const CALMER = 0.8;
/** No turn that is asked for is this fast, rad/s: engines under which such a spin lasts for so long, s, are what drives it. */
const DRIVEN_SPIN = 0.2;
const DRIVEN_TIME = 12;
/** At rest under this, rad/s; the engines stay lit so long, s, to bring it there. */
const REST_SPIN = 0.015;
const CALM = 0.1;
const REST_TIME = 5;

/** The longest an engine takes from the press to thrust, s; the longest a press takes to be seen; two looks further apart: somebody else flew. */
const LIGHTING_TIME = 7;
const PRESS_SEEN = 3;
const AWAY_TIME = 2;
/** Presses in a row that light nothing before the engines are taken for dead. */
const DEAD_PRESSES = 4;
/** The pad lets go within this, s, or the engines are too weak. */
const PAD_TIME = 60;
/** The look ahead: every so often, s; it must stay bad so long, s; and is worth nothing so near the ground, m. */
const LOOK_PERIOD = 1;
const CERTAIN = 5;
const LOOK_HEIGHT = 1000;
/** What a look ahead can be wrong by, m/s. */
const DOUBT = 150;
/** A turn into another plane costs so much more than its bare speed. */
const TURN_LOSS = 1.15;

// ------------------------------------------------------------------------------------------------ the body

export function densityAt(air: Air | null, height: number): number {
  if (air === null || height >= air.top) return 0;
  const at = Math.max(0, height) / air.step;
  const i = Math.min(Math.floor(at), air.density.length - 2);
  const [a, b] = [air.density[i]!, air.density[i + 1]!];
  return a > 0 && b > 0 ? a * Math.pow(b / a, at - i) : a * Math.max(0, 1 - (at - i));
}

/** The height over which the air is thinner than `density`; 0 where it is everywhere. */
function heightOf(air: Air, density: number): number {
  let height = 0;
  for (let i = 0; i + 1 < air.density.length; i++) {
    const [a, b] = [air.density[i]!, air.density[i + 1]!];
    if (a < density) break;
    height = air.step * (b >= density ? i + 1 : i + (b > 0 ? Math.log(a / density) / Math.log(a / b) : (a - density) / a));
  }
  return height;
}

/** Heights that matter to a climb, m: none of them says anything where there is no air. */
interface Layers {
  steer: number;
  shell: number;
  turn: number;
  high: number;
  top: number;
}
function layersOf({ air, sea }: Globe): Layers {
  const at = (density: number): number => (air === null ? 0 : sea + heightOf(air, density));
  return { steer: at(STEER_DENSITY), shell: at(SHELL_DENSITY), turn: at(TURN_DENSITY), high: at(HIGH_DENSITY), top: air === null ? 0 : sea + air.top };
}

/** The path from here without thrust: its ends, m over the reference radius, and s to each. */
interface Path {
  pe: number;
  ap: number;
  toAp: number;
  toPe: number;
  period: number;
}

function pathOf(r: Vec3, v: Vec3, globe: Pick<Globe, 'mu' | 'radius'>): Path {
  const { mu, radius } = globe;
  const d = v3.len(r);
  const h = v3.len(v3.cross(r, v));
  const e = v3.len(v3.sub(v3.scale(v3.cross(v, v3.cross(r, v)), 1 / mu), v3.scale(r, 1 / d)));
  const p = (h * h) / mu;
  const pe = p / (1 + e) - radius;
  if (e >= 1) return { pe, ap: Infinity, toAp: Infinity, toPe: Infinity, period: Infinity };
  const a = p / (1 - e * e);
  const period = 2 * Math.PI * Math.sqrt((a * a * a) / mu);
  const cos = e > 1e-9 ? clamp((1 - d / a) / e, -1, 1) : 1;
  const E = v3.dot(r, v) < 0 ? 2 * Math.PI - Math.acos(cos) : Math.acos(cos);
  const since = ((E - e * Math.sin(E)) / (2 * Math.PI)) * period;
  return { pe, ap: a * (1 + e) - radius, toAp: (1.5 * period - since) % period, toPe: period - since, period };
}

// ------------------------------------------------------------------------------------------------ directions

/** A way along the horizon at `r`, raised by `pitch`. */
const raised = (pitch: number, heading: Vec3, up: Vec3): Vec3 => v3.normalize(v3.add(v3.scale(heading, Math.cos(pitch)), v3.scale(up, Math.sin(pitch))));

/** `dir`, brought to within `room` rad of the airflow. */
function withinAirflow(dir: Vec3, air: Vec3, room: number): Vec3 {
  const flow = v3.normalize(air);
  if (v3.angle(dir, flow) <= room) return dir;
  const aside = v3.reject(dir, flow);
  const axis = v3.len(aside) > 1e-6 ? v3.normalize(aside) : v3.anyOrthogonal(flow);
  return v3.add(v3.scale(flow, Math.cos(room)), v3.scale(axis, Math.sin(room)));
}

/** The angle of a place over the plane, rad, on the side of its normal. */
const beside = (r: Vec3, normal: Vec3): number => Math.asin(clamp(v3.dot(v3.normalize(r), normal), -1, 1));

/** Speed across the plane is taken out this many times as hard as speed along it is gained, at least and at most. */
const ACROSS = 1;
const MOST_ACROSS = 12;
/** Beside the plane the craft flies toward it, so many times as steeply as it is beside it, and less so once under this share of the speed is missing. */
const TOWARD = 3;
const ALONG_FROM = 0.3;

/** Where the thrust goes along the horizon to end the climb in the plane `normal` at `speed`: the less speed is missing, the more of it goes into the turn. */
function headingInto(normal: Vec3, r: Vec3, v: Vec3, speed: number): Vec3 {
  const up = v3.normalize(r);
  const level = v3.normalize(v3.reject(normal, up));
  const along = v3.cross(level, up);
  const flat = v3.reject(v, up);
  const missing = Math.max(0, speed - v3.len(flat));
  const toward = TOWARD * Math.min(1, missing / (ALONG_FROM * speed));
  const want = v3.normalize(v3.sub(along, v3.scale(level, Math.tan(clamp(toward * beside(r, normal), -0.5, 0.5)))));
  const now = v3.len(flat) > 1 ? v3.normalize(flat) : want;
  const across = clamp(v3.len(flat) / Math.max(1, missing), ACROSS, MOST_ACROSS);
  return v3.normalize(v3.reject(v3.add(want, v3.scale(v3.sub(want, now), across)), up));
}

/** What ending the climb in the plane `normal` costs over going straight on, m/s. */
function turnInto(normal: Vec3, r: Vec3, v: Vec3, speed: number): number {
  const now = v3.len(v3.reject(v, v3.normalize(r)));
  const turn = v3.angle(v3.cross(r, v), normal);
  return TURN_LOSS * (Math.sqrt(Math.max(0, speed * speed + now * now - 2 * speed * now * Math.cos(turn))) - Math.abs(speed - now));
}

// ------------------------------------------------------------------------------------------------ the end, seen from here

/** A climb under way above the air: where it is, m and m/s, the height it is aimed at, and the burns that are left. */
interface Rise {
  mu: number;
  r: number;
  height: number;
  up: number;
  along: number;
  target: number;
  burns: readonly Burn[];
  /** A craft that sinks is caught over this height, m. */
  catchAt: number;
}

const STEP = 2;
const PAUSE = 6;
/** With less time left, s, only the climb rate is still steered. */
const LAST = 60;

function burnAt(b: Burn, used: number): { accel: number; lever: number } {
  const full = b.accel / (1 - Math.min(0.95, (b.accel * used) / b.exhaust));
  const lever = Math.min(1, MOST_ACCEL / full);
  return { accel: full * lever, lever };
}

/**
 * Elevation of the thrust that ends a climb level at the speed of its orbit: one steady elevation over all burns that are left. Only a
 * path that would end under the target or far over it is bent, by a sine that changes evenly: to insist on the height would swing the nose
 * far up and down again. Rounds: the speed gained along the horizon depends on the elevation that is looked for.
 */
function steadyPitch(s: Rise): number {
  const r = s.r + 0.5 * (s.target - s.height);
  const enough = Math.sqrt(s.mu / r);
  let start = 0.3;
  let slope = 0;
  for (let round = 0; round < 4; round++) {
    let t = 0;
    let along = s.along;
    // Of the thrust, of the thrust times the time, and of the weight: the speed each gives, and the height.
    let [v1, vt, vw, h1, ht, hw] = [0, 0, 0, 0, 0, 0];
    const step = (accel: number): void => {
      const sin = clamp(start + slope * t, -1, 1);
      v1 += accel * STEP;
      vt += accel * t * STEP;
      vw += (s.mu / (r * r) - (along * along) / r) * STEP;
      h1 += v1 * STEP;
      ht += vt * STEP;
      hw += vw * STEP;
      along += accel * Math.sqrt(1 - sin * sin) * STEP;
      t += STEP;
    };
    s.burns.forEach((b, i) => {
      if (i > 0) for (let p = 0; p < PAUSE && along < enough; p += STEP) step(0);
      for (let used = 0; used < b.time && along < enough; ) {
        const { accel, lever } = burnAt(b, used);
        step(accel);
        used += STEP * lever;
      }
    });
    if (v1 <= 0) return 0;
    const level = (vw - s.up) / v1;
    const end = s.height + s.up * t + level * h1 - hw;
    const miss = clamp(end, s.target, Math.max(s.target + OVER, s.height)) - end;
    const det = v1 * ht - vt * h1;
    if (t < LAST || Math.abs(det) < 1e-6) [start, slope] = [level, 0];
    else [start, slope] = [level - (vt * miss) / det, (v1 * miss) / det];
  }
  return Math.asin(clamp(Math.max(start, catching(s)), -0.3, 0.98));
}

/** The sine of the thrust that stops a fall over `catchAt`; -1 where nothing falls toward it. */
function catching(s: Rise): number {
  const room = Math.max(s.height - s.catchAt, Math.min(CATCH_WITHIN, 0.25 * s.height));
  const accel = Math.min(s.burns[0]?.accel ?? 0, MOST_ACCEL);
  if (s.up >= 0 || accel <= 0) return -1;
  return (s.mu / (s.r * s.r) - (s.along * s.along) / s.r + (s.up * s.up) / (2 * room)) / accel;
}

/** Until the first burn is under way, s, and between two looks at its elevation. */
const REACH_START = 10;
const REACH_LOOK = 20;

/** How the burns that are left end: in an orbit with `spare` m/s, or `short` m/s under its speed. */
interface Outlook {
  reaches: boolean;
  spare: number;
  short: number;
}

/** The climb flown ahead in no air, never under `floor`, m. */
function outlook(s: Rise, floor: number): Outlook {
  const { mu } = s;
  let { height, up, along } = s;
  let sin = 0;
  const step = (accel: number): boolean => {
    const r = s.r + height - s.height;
    up += (accel * sin - mu / (r * r) + (along * along) / r) * STEP;
    along += accel * Math.sqrt(1 - sin * sin) * STEP;
    height += up * STEP;
    return along * along >= mu / r && height > floor;
  };
  const missing = (): number => Math.max(0, Math.sqrt(mu / (s.r + height - s.height)) - along);
  const left = (b: Burn, used: number): number => {
    const share = Math.min(0.999, (b.accel * b.time) / b.exhaust);
    return b.exhaust * Math.log((1 - Math.min(share, (b.accel * used) / b.exhaust)) / (1 - share));
  };
  for (let i = 0; i < s.burns.length; i++) {
    const b = s.burns[i]!;
    for (let t = 0; t < (i === 0 ? REACH_START : PAUSE); t += STEP) step(0);
    let look = 0;
    for (let used = 0; used < b.time; ) {
      if (height < floor) return { reaches: false, spare: 0, short: missing() };
      const now = burnAt(b, used);
      if (look <= 0) {
        look = REACH_LOOK;
        sin = Math.sin(steadyPitch({ ...s, r: s.r + height - s.height, height, up, along, burns: [{ accel: now.accel / now.lever, exhaust: b.exhaust, time: b.time - used }, ...s.burns.slice(i + 1)] }));
      }
      look -= STEP;
      if (step(now.accel)) return { reaches: true, spare: s.burns.slice(i + 1).reduce((sum, x) => sum + left(x, 0), left(b, used)), short: 0 };
      used += STEP * now.lever;
    }
  }
  return { reaches: false, spare: 0, short: missing() };
}

// ------------------------------------------------------------------------------------------------ the law

/** What a look says at first sight. */
interface Seen extends Look {
  up: Vec3;
  heading: Vec3;
  /** Against the air that turns with the body. */
  wind: Vec3;
  height: number;
  climb: number;
  along: number;
  q: number;
  path: Path;
}

/** Tail first: the engines push against the fall. */
const fallsBackwards = (s: Seen): boolean => s.climb < 0 && v3.dot(s.nose, s.wind) < 0;

export class Climb {
  private readonly layers: Layers;
  private readonly speed: number;
  private normal: Vec3 | null;
  private last = -Infinity;
  private phase: Phase = 'pad';
  private since = 0;
  /** What was asked for last, and for how long it has given nothing, s. */
  private lever = 0;
  private dry = 0;
  private emptyFor = 0;
  /** It has seen the engines burn since the last press: what is empty now was not dropped a moment ago. */
  private burnt = false;
  /** Orbit is in reach without the stage that burns; nothing holds the craft against its engines. */
  private weak = false;
  private wild = false;
  private pressed = -Infinity;
  private presses = 0;
  private pushes = Infinity;
  private grounded = 0;
  private coasting = false;
  private settles = false;
  private astrayFor = 0;
  private astraySpin = 0;
  /** How long the craft has spun under its engines without growing calmer, s, and the spin that is measured by. */
  private drivenFor = 0;
  private drivenSpin = 0;
  /** m/s under the speed of an orbit at the end of what there is to burn, by the last look ahead. */
  lacks = 0;
  /** The last burns the climb is not steered by. */
  private spared = 0;
  private look = { due: -Infinity, bad: Infinity, dear: Infinity };

  /** `period`: s between two looks ahead: they are dear, and a prediction can do with fewer. */
  constructor(
    private readonly aim: ClimbAim,
    private readonly globe: Globe,
    private readonly period = LOOK_PERIOD,
  ) {
    this.layers = layersOf(globe);
    this.speed = Math.sqrt(globe.mu / (globe.radius + aim.ap));
    this.normal = aim.normal;
  }

  step(look: Look): Order {
    const s = this.see(look);
    const dt = look.t - this.last;
    this.watch(s, dt > AWAY_TIME ? 0 : dt);
    const order = this.decide(s);
    if (order.phase !== this.phase) [this.phase, this.since] = [order.phase, s.t];
    this.last = s.t;
    this.lever = order.lever;
    if (order.press) {
      this.pressed = s.t;
      this.presses++;
      this.dry = this.emptyFor = this.astrayFor = this.drivenFor = 0;
      this.burnt = this.weak = this.wild = false;
    }
    return order;
  }

  private see(x: Look): Seen {
    const { globe } = this;
    const d = v3.len(x.r);
    const up = v3.scale(x.r, 1 / d);
    const climb = v3.dot(x.v, up);
    const flat = v3.reject(x.v, up);
    const wind = v3.sub(x.v, v3.cross(globe.spin, x.r));
    const height = d - globe.radius;
    const speed = v3.len(wind);
    const pole = v3.len(globe.spin) > 0 ? v3.normalize(globe.spin) : { x: 0, y: 0, z: 1 };
    const east = v3.cross(pole, up);
    const ahead = v3.len(flat) > 1e-6 ? v3.normalize(flat) : v3.len(east) > 1e-6 ? v3.normalize(east) : v3.anyOrthogonal(up);
    return {
      ...x,
      up,
      heading: this.normal ? headingInto(this.normal, x.r, x.v, this.speed) : ahead,
      wind,
      height,
      climb,
      along: v3.len(flat),
      q: 0.5 * densityAt(globe.air, height - globe.sea) * speed * speed,
      path: pathOf(x.r, x.v, globe),
    };
  }

  private watch(s: Seen, dt: number): void {
    if (dt === 0) this.dry = this.emptyFor = 0;
    this.dry = this.lever > 0 && !s.lit ? this.dry + dt : 0;
    this.emptyFor = s.empty ? this.emptyFor + dt : 0;
    this.pushes = s.lit ? Math.min(this.pushes, s.t) : Infinity;
    if (s.lit) [this.presses, this.burnt] = [0, true];
    this.grounded = s.landed && s.lit ? this.grounded + dt : 0;
    if (dt === 0 || !s.lit || s.spin < DRIVEN_SPIN || s.spin < CALMER * this.drivenSpin) [this.drivenFor, this.drivenSpin] = [0, s.spin];
    else this.drivenFor += dt;
    this.wild ||= this.drivenFor > DRIVEN_TIME;
  }

  private decide(s: Seen): Order {
    if (s.landed) return this.fromGround(s);
    if (s.path.pe >= Math.min(this.aim.pe, this.aim.ap - APSIS_BAND) && Number.isFinite(s.path.ap)) return this.order('over', s.nose, { end: 'orbit' });
    if (this.outOfReach(s)) return this.order('over', s.nose, { end: 'lost' });
    const full = s.burns[0]?.accel ?? 0;
    const lever = full > 0 ? Math.min(1, MOST_ACCEL / full) : 1;
    const steers = s.height >= this.layers.steer && s.q < STEER_Q;
    if (!steers) return this.staged(s, this.throughAir(s, lever));
    if (s.alt < CLEAR_OF_GROUND && s.height < this.globe.clear) return this.staged(s, this.order('rise', s.up, { dorsal: v3.neg(s.heading), lever }));
    return this.staged(s, this.toOrbit(s, lever));
  }

  private order(phase: Phase, nose: Vec3, more: Partial<Order> = {}): Order {
    return { phase, nose, dorsal: null, hold: null, lever: 0, press: false, rest: 0, end: null, ...more };
  }

  /** From its pad, or from where it stands: up as soon as it can. */
  private fromGround(s: Seen): Order {
    if (this.isDead(s) || this.grounded > PAD_TIME) return this.order('over', s.nose, { end: 'lost' });
    const up = this.order('pad', s.up, { dorsal: v3.neg(s.heading), lever: 1 });
    // What does not lift it after a while is dropped when what comes next would.
    const weight = this.globe.mu / v3.dot(s.r, s.r);
    const weak = this.grounded > 2 * LIGHTING_TIME && !s.clamped && (s.burns[1]?.accel ?? 0) > weight;
    const press = this.mayPress(s) && (weak || (!s.lit && (s.clamped || s.empty || this.dry > LIGHTING_TIME)));
    return { ...up, press };
  }

  /** Through thick air: by the height, within what the joints bear. */
  private throughAir(s: Seen, lever: number): Order {
    const { height, climb, q } = s;
    const speed = v3.len(s.wind);
    const turned = Math.max(0, height - STRAIGHT) / this.layers.turn;
    let pitch = s.alt < STRAIGHT ? 90 * DEG : Math.max(TURN_LEAST, 90 - TURN_BY * Math.pow(turned, TURN_BENDS)) * DEG;
    const phase = pitch >= 90 * DEG ? 'rise' : 'turn';
    if (speed > SLOW) pitch = Math.min(90 * DEG, pitch + clamp(pitch - Math.asin(clamp(climb / speed, -1, 1)) - LAG, 0, RAISE));
    const want = raised(pitch, s.heading, s.up);
    const nose = this.fliesInto(want, s);
    // (A dive is not to be made faster; a fall on the engines is stopped by nothing else.)
    const slows = climb < 0 && v3.dot(nose, s.wind) < 0;
    const dives = nose !== want && climb < -0.7 * speed;
    return this.order(phase, nose, { dorsal: raised(pitch + 90 * DEG, s.heading, s.up), lever: slows ? lever : dives ? 0 : lever * clamp((LEAST_Q - q) / (LEAST_Q - EASE_Q), 0.3, 1) });
  }

  /** The way nearest to `want` on which the air does not break the craft. Wind along it bends it from neither end: one that falls tail first stays so while the air is too thick to turn in. */
  private fliesInto(want: Vec3, s: Seen): Vec3 {
    const ahead = s.q * Math.exp((LOAD_AHEAD * Math.max(0, -s.climb)) / SCALE_HEIGHT);
    const room = (LOAD_SHARE * s.load) / Math.max(1, ahead);
    const along = fallsBackwards(s) ? v3.neg(s.wind) : s.wind;
    if (v3.len(s.wind) < 1 || v3.angle(want, along) <= room || (s.climb < 0 && this.brakes(s))) return want;
    return withinAirflow(want, along, room);
  }

  /** It falls, and is to turn onto its engines: whether they stop it before the air on its side would break it. */
  private brakes(s: Seen): boolean {
    const push = Math.min(MOST_ACCEL, s.burns[0]?.accel ?? 0) - this.globe.mu / v3.dot(s.r, s.r);
    if (push <= 0 || s.empty) return false;
    let speed = -s.climb;
    // (What it flies along the ground the engines do not take away meanwhile.)
    const level = v3.lenSq(s.wind) - speed * speed;
    let density = densityAt(this.globe.air, s.height - this.globe.sea);
    let peak = 0;
    for (let t = 0; t < 200 && speed > 0; t++) {
      peak = Math.max(peak, 0.5 * density * (level + speed * speed));
      density *= Math.exp(speed / SCALE_HEIGHT);
      speed -= push;
    }
    return (peak * Math.PI) / 2 < 0.9 * s.load;
  }

  /** Above the thick air: level into the orbit, or by way of the top of the path where that is high enough already. */
  private toOrbit(s: Seen, lever: number): Order {
    const top = this.apsisBurn(s);
    if (top !== null) {
      const { wait, past, time } = top;
      // Not when so much speed is missing that the burn there takes longer than the way there. One that has begun goes on while the
      // craft is anywhere near the top: engines take their time to light.
      const lasts = this.lasts(s);
      const early = 0.5 * time + LIGHT_LEAD;
      const late = NEAR_APSIS * s.path.period;
      const near = this.coasting ? 0 : late;
      this.coasting = lasts ? wait > Math.max(early, near) && past > Math.max(early, late) : wait > (this.coasting ? early : Math.max(time, COAST_LEAST, s.path.pe > 0 ? near : 0));
      const back = top.deltaV < 0;
      const along = back ? v3.neg(v3.normalize(v3.reject(s.v, s.up))) : s.heading;
      if (this.coasting) return this.coast(s, along, back, wait - early);
      if (lasts) {
        const error = v3.angle(s.nose, along);
        // Nothing until the nose is on its way: a burn off it would raise the wrong side. A stage without thrusters turns by its engine.
        const stuck = this.astray(s, error) > STUCK_TIME && s.spin < REST_SPIN;
        const gently = Math.max(0.02, Math.abs(top.deltaV) / (Math.max(s.burns[0]?.accel ?? 1, 0.05) * APSIS_EASE));
        return this.order('circle', along, { dorsal: s.up, lever: error <= ALIGNED ? Math.min(lever, gently) : error < TURNS_ON_ENGINE || stuck ? LEAST_LEVER : 0 });
      }
    } else this.coasting = false;
    let pitch = steadyPitch(this.rise(s, s.burns.slice(0, Math.max(1, s.burns.length - this.spared))));
    if (s.height < this.globe.clear) pitch = Math.max(pitch, Math.asin(clamp(((1 + LIFT_OVER) * this.globe.mu) / v3.dot(s.r, s.r) / Math.max(1e-3, s.burns[0]?.accel ?? 0), 0, 1)));
    const hot = this.hotUnder(s) - s.height;
    if (hot > 0 && s.climb < Math.max(OUT_OF_HEAT, hot / OUT_WITHIN)) {
      const weight = this.globe.mu / v3.dot(s.r, s.r) - (s.along * s.along) / v3.len(s.r);
      pitch = Math.max(pitch, Math.asin(clamp((weight + OUT_AT) / Math.max(1e-3, s.burns[0]?.accel ?? 0), 0, 0.98)));
    }
    // At the speed of an orbit only height is missing.
    const lifts = hot > 0 && s.along > this.speed;
    if (lifts) pitch = 90 * DEG;
    const nose = this.fliesInto(raised(pitch, s.heading, s.up), s);
    const error = v3.angle(s.nose, nose);
    const order = this.order('level', nose, { dorsal: raised(pitch + 90 * DEG, s.heading, s.up), lever: lifts ? Math.min(lever, (2 * OUT_AT) / Math.max(1e-3, s.burns[0]?.accel ?? 0)) : lever });
    // Close to the orbit, gently: its far side rises fast at that speed.
    const short = Math.max(this.aim.pe - s.path.pe, 0.5 * (this.aim.ap - s.path.ap));
    if (s.height > 0.6 * this.aim.ap && short < EASE_OFF) order.lever = Math.min(order.lever, Math.max(0.25, short / EASE_OFF));
    this.wild = this.isStuck(s, error) || (this.wild && (s.spin > CALM || error > ASTRAY));
    if (error > ASTRAY && s.height > this.layers.high && (s.climb > 0 || s.path.pe > 0)) order.lever = Math.min(order.lever, TURN_LEVER);
    return order;
  }

  /** The nose waits where the next burn wants it; without engines a heavy craft is brought to rest there by its own hold, which knows how weakly it turns. */
  private coast(s: Seen, along: Vec3, back: boolean, rest: number): Order {
    if (this.phase !== 'coast') this.settles = s.spin > REST_SPIN;
    // A spin that is left over when the engines go out stays for the whole coast on a stage without thrusters.
    this.settles &&= s.lit && s.spin > REST_SPIN && (this.phase !== 'coast' || s.t - this.since < REST_TIME);
    if (this.settles) return this.order('coast', s.nose, { lever: LEAST_LEVER });
    return this.order('coast', along, { dorsal: s.up, hold: back ? 'back' : 'ahead', rest: Math.max(0, rest) });
  }

  /** For how long the nose has been far off its way, s; a moment on it in a tumble takes little of that back. */
  private astray(s: Seen, error: number): number {
    if (this.astrayFor === 0) this.astraySpin = s.spin;
    const dt = Math.min(AWAY_TIME, s.t - this.last);
    this.astrayFor = Math.max(0, this.astrayFor + (error > ASTRAY ? dt : -0.5 * dt));
    return this.astrayFor;
  }

  /** The nose is not brought round, nor the tumble calmed, however long the engines are lit. */
  private isStuck(s: Seen, error: number): boolean {
    return this.astray(s, error) >= STUCK_TIME && s.t - this.pushes >= STUCK_TIME && s.spin > CALMER * this.astraySpin;
  }

  private rise(s: Seen, burns: readonly Burn[]): Rise {
    const { top } = this.layers;
    return { mu: this.globe.mu, r: v3.len(s.r), height: s.height, up: s.climb, along: s.along, target: this.aim.ap, burns, catchAt: top > 0 ? Math.max(CATCH_SHARE * top, this.hotUnder(s)) : 0.75 * s.height };
  }

  /** The height under which the air is too hot at this speed. */
  private hotUnder(s: Seen): number {
    const { air, sea } = this.globe;
    return air === null ? 0 : sea + heightOf(air, HOT / Math.pow(Math.max(1, v3.len(s.wind)), 6));
  }

  /** The path does not come down into the air, or to the ground, on this turn. */
  private lasts(s: Seen): boolean {
    return s.path.pe > LASTS_SHARE * (this.layers.top || this.aim.pe);
  }

  /** The burn at the top of the path that lifts its low side: `wait` s from now and `past` s after the last time there. Null when there is none to wait for. */
  private apsisBurn(s: Seen): { wait: number; past: number; time: number; deltaV: number } | null {
    const { pe, ap, toAp, period } = s.path;
    if (!Number.isFinite(ap) || ap < this.aim.ap || !(s.thrusters || this.lasts(s))) return null;
    if (!this.lasts(s) && (s.height < Math.max(COAST_SHARE * this.layers.top, this.hotUnder(s)) || s.climb <= 0)) return null;
    const { mu, radius } = this.globe;
    const at = radius + ap;
    const speed = (other: number): number => Math.sqrt(Math.max(0, mu * (2 / at - 2 / (at + radius + other))));
    const deltaV = speed(Math.min(ap, this.aim.pe + 0.25 * APSIS_BAND)) - speed(pe);
    return { wait: toAp, past: period - toAp, time: Math.abs(deltaV) / Math.max(0.05, Math.min(s.burns[0]?.accel ?? 1, MOST_ACCEL)), deltaV };
  }

  // ------------------------------------------------------------------------------------------------ stages

  /** In thick air the pieces are pushed into each other. A craft that still climbs reaches thinner air by itself; one that does not has no better moment. */
  private mayPart(s: Seen): boolean {
    return s.q < PARTING_Q || s.climb < TOP_CLIMB;
  }

  private mayPress(s: Seen): boolean {
    return s.t - this.pressed > PRESS_SEEN;
  }

  private staged(s: Seen, order: Order): Order {
    if (!this.mayPress(s)) return order;
    const spent = !s.lit && ((s.empty && (this.burnt || this.emptyFor > PRESS_SEEN)) || this.dry > LIGHTING_TIME);
    if (!spent) {
      if (this.weak && this.mayPart(s) && s.t - this.pressed > LIGHTING_TIME) return { ...order, press: true };
      // A shell is dead weight once the air is gone, unless the craft is on its way back into it. One that is thrown off in a spin comes back.
      const useless = s.q < SHELL_Q && s.height >= this.layers.shell && (s.climb > 0 || s.height > this.layers.high);
      return s.shell > 0 && s.spin < CALM && !this.coasting && useless ? { ...order, press: true } : order;
    }
    if (this.mayPart(s)) return { ...order, lever: 0, press: true };
    return this.order('shed', v3.normalize(s.wind));
  }

  // ------------------------------------------------------------------------------------------------ giving it up

  /** Whether orbit is out of reach for certain. A stage that stands in its way is dropped. */
  private outOfReach(s: Seen): boolean {
    if (this.isDead(s)) return true;
    // (What a hand does to the path is no fault of the engines: nothing that burns is dropped for it, and it may be put right again.)
    if (s.led) {
      this.weak = this.wild = false;
      this.look.bad = Infinity;
      return false;
    }
    if (s.t < this.look.due || s.alt < LOOK_HEIGHT || this.coasting) return false;
    this.look.due = s.t + this.period;
    const { top } = this.layers;
    const floor = s.height > (FLOOR_SHARE + 0.04) * top ? FLOOR_SHARE * top : 0;
    let rise = this.rise(s, s.burns);
    let now = outlook(rise, floor);
    // One elevation over weak stages too that are not needed may let the craft sink where the strong ones alone would not.
    for (this.spared = 0; !now.reaches && this.spared + 1 < s.burns.length; ) {
      const fewer = this.rise(s, s.burns.slice(0, -++this.spared));
      const then = outlook(fewer, floor);
      if (then.reaches) [rise, now] = [fewer, then];
    }
    if (!now.reaches) this.spared = 0;
    this.mindPlane(s, rise, floor);
    this.lacks = now.short;
    // Its engines may be too weak for what it still weighs: then orbit is in reach only without the stage that burns. Engines that push so
    // far beside its middle that nothing holds it against them bring it nowhere, whatever is left in their tanks.
    this.weak = (!now.reaches || this.wild) && s.burns.length > 1 && outlook(this.rise(s, s.burns.slice(1)), floor).reaches;
    if (now.reaches || this.weak) {
      this.look.bad = Infinity;
      return false;
    }
    // (The outlook knows one elevation up to the end: a fall that the engines can stop is judged once they have.)
    if (s.lit && (s.burns[0]?.accel ?? 0) > this.globe.mu / v3.dot(s.r, s.r) && (fallsBackwards(s) || (s.climb < 0 && this.brakes(s)))) {
      this.look.bad = Infinity;
      return false;
    }
    this.look.bad = Math.min(this.look.bad, s.t);
    const lost = s.t - this.look.bad >= CERTAIN && now.short >= DOUBT;
    // Nothing is lost any more by letting go of what tumbles it.
    this.weak = lost && this.wild && s.burns.length > 1;
    return lost && !this.weak;
  }

  /** Nothing left that burns, or press after press lights nothing. */
  private isDead(s: Seen): boolean {
    return !s.lit && (s.burns.length === 0 || (this.presses >= DEAD_PRESSES && this.dry > LIGHTING_TIME));
  }

  /** A plane that costs more to turn into than there is to spare is let go: the climb comes first. */
  private mindPlane(s: Seen, rise: Rise, floor: number): void {
    if (!this.normal) return;
    const turn = turnInto(this.normal, s.r, s.v, this.speed);
    const { reaches, spare } = outlook({ ...rise, along: rise.along - turn }, floor);
    // One that has begun is finished as long as the orbit is not at stake: what it has cost is spent.
    if (reaches && spare >= (turn < DOUBT ? 0 : DOUBT)) {
      this.look.dear = Infinity;
      return;
    }
    this.look.dear = Math.min(this.look.dear, s.t);
    if (s.t - this.look.dear >= CERTAIN) this.normal = null;
  }
}

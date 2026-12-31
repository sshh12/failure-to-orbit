/** Up, from the ground or from the middle of a climb, to an orbit that lasts. */
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { Capabilities, LegModel, LegOutput, PlanState, PlanView, PlanWorld } from '@/core/contracts/plan';
import { bendingAngle, clamp, DEG } from '@/core/math/scalar';
import { quat } from '@/core/math/quat';
import { v3, type Vec3, type Vec3Tuple } from '@/core/math/vec3';
import { atmosphereFunction, type BodyInfo, type BodySystem } from '@/sim/bodies';
import { bodyOf, floorOf, lowOf, nameOf } from '../body';
import { leg as draft, type LegDraft } from '../ladder/rung';
import { Climb, densityAt, type Air, type Burn, type ClimbAim, type Globe, type Look, type Order } from '../laws/ascent';
import { AttitudeStick } from '../laws/attitude';
import { afterBurn, capsAfter, dvLeft } from '../state';

const NOSE: Vec3 = { x: 0, y: 1, z: 0 };

// ------------------------------------------------------------------------------------------------ asking for it

/** What the leg carries: the orbit it ends in, the body as the climb feels it, and what the craft bears: m across, and by stages dropped the load of its joints and whether it turns without its engines. */
interface ClimbParams {
  aim: ClimbAim;
  globe: Globe;
  craft: { across: number; stages: Pick<Look, 'load' | 'thrusters'>[] };
}

/** The low side of the orbit a climb ends in lies so far under its high side, m: the last seconds of the engines need not hit a height. */
const UNDER = 20e3;
/** Rows of the table of the air. */
const ROWS = 40;
/** The ground is looked at so far ahead, m, in so many places, and passed at least so high. */
const AHEAD = 30e3;
const PLACES = 10;
const PASS_OVER = 300;

function airOf(body: BodyInfo): Air | null {
  const top = body.def.atmosphere?.simTop;
  if (top === undefined) return null;
  const sample = atmosphereFunction(body.def);
  const step = top / ROWS;
  return { top, step, density: Array.from({ length: ROWS + 1 }, (_, i) => sample(i * step).density) };
}

/** `into`: normal of the plane it is to climb into, if any: the ground that way counts as well as that under its present way. */
function globeOf(s: PlanState, body: BodyInfo, w: PlanWorld, into: Vec3 | null): Globe {
  const system = w.system as BodySystem;
  const turned = system.orientation(body.id, s.tick / TICKS_PER_SECOND);
  const up = v3.normalize(s.r);
  const here = quat.rotateInv(turned, up);
  const sea = system.surfaceRadius(body.id, here) - body.radius;
  // What stands goes where it is aimed; without an aim it is carried by the ground, which is the way it will take.
  const ways = [...(into ? [v3.cross(into, up)] : []), ...(into && s.landed ? [] : [v3.reject(s.v, up)])];
  let clear = -Infinity;
  for (const way of ways) {
    const flat = quat.rotateInv(turned, way);
    const ahead = v3.len(flat) > 1e-6 ? v3.normalize(flat) : v3.anyOrthogonal(here);
    for (let i = 0; i <= PLACES; i++) {
      const a = ((i / PLACES) * AHEAD) / body.radius;
      const d = v3.add(v3.scale(here, Math.cos(a)), v3.scale(ahead, Math.sin(a)));
      clear = Math.max(clear, w.ground(body.id, Math.asin(clamp(d.z, -1, 1)), Math.atan2(d.y, d.x))?.height ?? -Infinity);
    }
  }
  return { mu: body.mu, radius: body.radius, spin: v3.clone(body.spin), air: airOf(body), sea, clear: sea + (Number.isFinite(clear) ? clear : 0) + PASS_OVER };
}

/** What a climb is to end in: an orbit this high, in this plane (its normal, axes of the body's sky) or of this tilt, rad; both null: whatever is cheapest. */
export interface ClimbTo {
  height: number;
  normal: Vec3Tuple | null;
  incl: number | null;
}

/** The normal of the plane of this tilt that the craft is in or over, on the side it flies to; as much tilted as its latitude asks for. */
function tiltedOver(s: PlanState, spin: Vec3, incl: number): Vec3 {
  const up = v3.normalize(s.r);
  const pole = v3.len(spin) > 0 ? v3.normalize(spin) : v3.unitZ();
  const north = v3.reject(pole, up);
  const share = v3.len(north);
  if (share < 1e-6) return v3.anyOrthogonal(up);
  // Of all that lie level here, the two whose share along the pole is the cosine that is asked for.
  const along = clamp(Math.cos(incl) / share, -1, 1);
  const [x, y] = [v3.scale(north, 1 / share), v3.cross(up, v3.scale(north, 1 / share))];
  const two = [1, -1].map((side) => v3.add(v3.scale(x, along), v3.scale(y, side * Math.sqrt(1 - along * along))));
  const h = v3.cross(s.r, s.v);
  return v3.dot(two[0]!, h) >= v3.dot(two[1]!, h) ? two[0]! : two[1]!;
}

/** The leg a ladder asks for. An orbit higher than the low one is entered from the low one: straight up there costs far more. Null where nobody knows the body. */
export function climbTo(s: PlanState, caps: Capabilities, w: PlanWorld, { height, normal, incl }: ClimbTo): LegDraft | null {
  const body = bodyOf(w, s.body);
  if (body === null) return null;
  const into = normal ? v3.fromTuple(normal) : incl === null ? null : tiltedOver(s, body.spin, incl);
  const low = lowOf(body.def);
  const ap = clamp(height, floorOf(body.def) + UNDER, low);
  const params: ClimbParams = {
    aim: { pe: ap - UNDER, ap, normal: into },
    globe: globeOf(s, body, w, into),
    craft: { across: caps.size.width, stages: s.stages.map((_, i) => bearing(capsAfter(caps, i))) },
  };
  return draft('ascend', 'Climbing to orbit', 'Climb to orbit', {
    needs: ['power', 'attitude'],
    params: { ...params },
    entry: { frame: s.frame },
    exit: { frame: { kind: 'orbit', body: s.body }, ...(body.soiRadius !== null && { height: [floorOf(body.def), body.soiRadius - body.radius] }), engines: 'off', rate: 1 * DEG, landed: false },
  });
}

// ------------------------------------------------------------------------------------------------ what the law sees

/** The burns that are left, each at the mass it begins with. */
function burnsOf({ kg, stages }: Pick<PlanState, 'kg' | 'stages'>): Burn[] {
  const out: Burn[] = [];
  let m = kg;
  for (const x of stages) {
    // (An engine without a start left burns on, and is dead once it is out.)
    const dead = x.ignitions === 0 && !x.lit;
    if (x.left > 0 && x.thrust > 0 && !dead) out.push({ accel: x.thrust / m, exhaust: x.exhaust, time: (x.left * x.exhaust) / x.thrust });
    m -= x.left + x.dry;
  }
  return out;
}

/** Pa rad: what has no joint to break bears more than any air does to it. The leg is stored, and no store knows infinity. */
const MOST_LOAD = 1e9;
const bearing = ({ space }: Capabilities): Pick<Look, 'load' | 'thrusters'> => ({ load: Math.min(space?.qAlpha ?? 0, MOST_LOAD), thrusters: space?.rcs.some((n) => n > 0) ?? false });

function lookOf(s: PlanState, bears: Pick<Look, 'load' | 'thrusters'>, t: number): Look {
  const first = s.stages[0];
  return {
    t,
    r: s.r,
    v: s.v,
    nose: quat.rotate(s.q, NOSE),
    spin: v3.len(s.w),
    alt: s.alt,
    landed: s.landed,
    clamped: s.configuration['clamped'] === true,
    lit: first?.lit ?? false,
    empty: first === undefined || first.left <= 0,
    shell: first?.lit ? (s.shell ?? 0) : 0,
    burns: burnsOf(s),
    ...bears,
  };
}

// ------------------------------------------------------------------------------------------------ flown ahead

/** Drag of a slender craft over that of the air on its cross-section; share of the thrust that air as thick as at sea level takes away, and that air, kg/m^3. */
const DRAG = 0.35;
const PRESSED = 0.11;
const SEA_LEVEL = 1.225;
/** From the press to the lighting of the next engine, and to the opening of the clamps, s; how fast a nose comes round, rad/s. */
const LIGHTS_AFTER = 3.5;
const CLAMPS_AFTER = 3;
const TURNS = 8 * DEG;
/** How fast a spin is stopped, rad/s^2: until then the nose goes where the spin takes it. */
const STOPS = 0.1;
const STOPS_WITHIN = 8;
/** Steps in the air, above it, and in a coast, s; between two looks at the end, s; the longest climb, s. */
const IN_AIR = 0.25;
const ABOVE = 0.5;
const COASTS = 10;
const LOOKS = 20;
const LONGEST = 9000;
/** Share of what its joints bear that a craft is trusted with. */
const BEARS = 0.9;
/** Bare parts are gone in seconds where the density of the air times the sixth power of the speed is over this, kg/m^3 (m/s)^6; slower than the second, m/s, it is out of such air before that. */
const BURNS_UP = 3.6e16;
const BURNS_FROM = 4000;
/** The least that lacks, m/s, where a climb does not end in orbit. */
const LACKS = 150;

interface Ahead {
  end: 'orbit' | 'lost' | 'ground' | 'broken' | 'burnt';
  r: Vec3;
  v: Vec3;
  /** s, and m/s of its engines that are gone. */
  time: number;
  dv: number;
  /** All it has does not do: m/s that lack beside. */
  short: number;
  /** m/s it had left then, and whether it threw off the shell it began with. */
  left: number;
  bare: boolean;
  starts: number;
}

/** The law on a point mass with the same tanks. `noise`: draws of a normal distribution, for how well its engines and the air are known. */
function flyAhead(s0: PlanState, { aim, globe, craft }: ClimbParams, noise?: () => number): Ahead {
  const law = new Climb(aim, globe, LOOKS);
  const force = 1 + 0.01 * (noise?.() ?? 0);
  const drag = DRAG * (1 + 0.15 * (noise?.() ?? 0)) * Math.PI * (craft.across / 2) ** 2;
  const stages = s0.stages.map((x) => ({ ...x }));
  const s: PlanState = { ...s0, stages, configuration: { ...s0.configuration } };
  const ground = v3.len(s.r) - s.alt;
  let nose = quat.rotate(s.q, NOSE);
  let burning = stages[0]?.lit ? 1 : 0;
  const spin = quat.rotate(s.q, { ...s.w, y: 0 });
  const stops = s.landed ? 0 : Math.min(STOPS_WITHIN, v3.len(spin) / STOPS);
  let [t, waits, clamps, starts] = [0, 0, Infinity, 0];
  const done = (end: Ahead['end']): Ahead => {
    const lost = end !== 'orbit';
    return { end, r: s.r, v: s.v, time: t, dv: dvLeft(s0) - (lost ? 0 : dvLeft(s)), short: lost ? Math.max(LACKS, law.lacks) : 0, left: dvLeft(s), bare: !s.shell, starts };
  };
  while (t < LONGEST) {
    const first = stages[0];
    if (first) first.lit = burning > 0.02;
    const look = { ...lookOf(s, craft.stages[s0.stages.length - stages.length] ?? craft.stages.at(-1)!, t), nose, spin: 0 };
    const order = law.step(look);
    if (order.end !== null) return done(order.end);
    if (order.press) {
      if (look.clamped) clamps = t + CLAMPS_AFTER;
      else if (first && look.shell > 0) {
        s.kg -= look.shell;
        first.dry -= look.shell;
        s.shell = 0;
      } else if (first && (look.lit || first.left <= 0)) {
        s.kg -= first.left + first.dry;
        stages.shift();
        s.shell = 0;
        [burning, waits] = [0, t + LIGHTS_AFTER];
      }
    }
    if (t >= clamps) s.configuration['clamped'] = false;
    const height = v3.len(s.r) - globe.radius;
    const wind = v3.sub(s.v, v3.cross(globe.spin, s.r));
    const speed = v3.len(wind);
    const density = densityAt(globe.air, height - globe.sea);
    if (0.5 * density * speed * speed * bendingAngle(v3.angle(nose, wind)) > BEARS * look.load && speed > 1) return done('broken');
    if (speed > BURNS_FROM && density * Math.pow(speed, 6) > BURNS_UP) return done('burnt');
    const dt = order.rest > 2 * COASTS && density === 0 ? COASTS : density > 1e-5 || s.landed ? IN_AIR : ABOVE;

    const engine = stages[0];
    let push = 0;
    if (!engine || engine.left <= 0) burning = 0;
    else {
      const want = order.lever > 0 && t >= waits ? engine.minThrottle + (1 - engine.minThrottle) * order.lever : 0;
      if (want > 0 && burning === 0) starts++;
      burning = want === 0 ? 0 : engine.spool > 0 ? want + (burning - want) * Math.exp(-dt / engine.spool) : want;
      const burnt = Math.min(engine.left, ((burning * engine.thrust * force) / engine.exhaust) * dt);
      push = ((burnt * engine.exhaust) / dt) * (1 - PRESSED * Math.min(1, density / SEA_LEVEL));
      engine.left -= burnt;
      s.kg -= burnt;
      if (engine.left < 1e-6 * engine.propellant) [engine.left, burning] = [0, 0];
    }
    const off = v3.angle(nose, order.nose);
    if (t < stops) nose = v3.normalize(quat.rotate(quat.fromRotVec(v3.scale(spin, (1 - t / stops) * dt)), nose));
    else if (!s.landed && off > 1e-6) nose = off <= TURNS * dt ? v3.normalize(order.nose) : v3.normalize(quat.rotate(quat.slerp(quat.identity(), quat.fromTo(nose, v3.normalize(order.nose)), (TURNS * dt) / off), nose));
    const accel = (r: Vec3): Vec3 => v3.scale(r, -globe.mu / v3.len(r) ** 3);
    const thrust = v3.add(v3.scale(nose, push / s.kg), v3.scale(wind, (-0.5 * density * speed * drag) / s.kg));
    t += dt;
    if (s.landed) {
      if (s.configuration['clamped'] || push / s.kg <= globe.mu / v3.dot(s.r, s.r)) continue;
      s.landed = false;
    }
    const half = v3.add(s.v, v3.scale(v3.add(accel(s.r), thrust), dt / 2));
    s.r = v3.add(s.r, v3.scale(half, dt));
    s.v = v3.add(half, v3.scale(v3.add(accel(s.r), thrust), dt / 2));
    s.alt = v3.len(s.r) - ground;
    if (s.alt < -1) return done('ground');
  }
  return done('lost');
}

/** Whether a craft can climb at all and what it costs are answers of one flight. */
const flown = new WeakMap<PlanState, { key: string; ahead: Ahead }>();
function aheadOf(s: PlanState, params: ClimbParams): Ahead {
  const key = JSON.stringify(params);
  const known = flown.get(s);
  if (known?.key === key) return known.ahead;
  const ahead = flyAhead(s, params);
  flown.set(s, { key, ahead });
  return ahead;
}

/** A craft on the ground may lean so far, rad; one that spins faster than this, rad/s, stands across the wind before anything stops it. */
const LEANS = 30 * DEG;
const SPINS = 1.2;
/** m/s a prediction is wrong by, one flight like another, beside what the record of the leg says. */
const SIGMA = 20;

export const ascend: LegModel = {
  kind: 'ascend',

  applies(s, caps, w) {
    if (!caps.space || !s.stages) return 'It has no rocket engine to climb with.';
    const burns = burnsOf(s);
    if (burns.length === 0) return 'Its engines have nothing to burn.';
    const order = climbTo(s, caps, w, { height: Infinity, normal: null, incl: null });
    if (order === null) return 'Nobody knows the body it is at.';
    const params = order.params as unknown as ClimbParams;
    const { globe } = params;
    const up = v3.normalize(s.r);
    const weight = globe.mu / v3.dot(s.r, s.r);
    if (s.landed) {
      if (v3.angle(quat.rotate(s.q, NOSE), up) > LEANS) return 'It lies on its side and cannot take off.';
      if (!burns.some((b) => b.accel > weight)) return 'Its engines are too weak to lift it off the ground.';
    }
    const wind = v3.sub(s.v, v3.cross(globe.spin, s.r));
    const q = 0.5 * densityAt(globe.air, v3.len(s.r) - globe.radius - globe.sea) * v3.dot(wind, wind);
    if (v3.len(s.w) > SPINS && (q * Math.PI) / 2 > caps.space.qAlpha) return 'It tumbles in the air: nothing can steer it.';
    const { end, left, short } = aheadOf(s, params);
    if (end === 'ground') return `It would be back on the ground of ${nameOf(w, s.body)} before its engines have it in orbit.`;
    if (end === 'lost' && !s.landed && left > 2 * short) return 'It is too low and too slow: it comes down before its engines have it in orbit.';
    if (end === 'burnt') return 'The air would burn it up on the way: it is too low for its speed.';
    if (end === 'broken') return 'The air would break it on the way up.';
    return null;
  },

  predict(s, leg, _w, noise) {
    const params = leg.params as unknown as ClimbParams;
    const ahead = noise ? flyAhead(s, params, noise) : aheadOf(s, params);
    const dv = ahead.dv + ahead.short;
    // What does not get there is said by what it lacks: the plan goes on from the orbit it was to reach.
    const { r, v } = ahead.end === 'orbit' ? ahead : circleOver(ahead, params);
    const from = ahead.bare ? withoutShell(s) : s;
    const burnt = afterBurn(from, ahead.end === 'orbit' ? dvLeft(from) - ahead.left : Infinity).after;
    const after: PlanState = {
      ...burnt,
      // Its engines are out: the next burn has to start them.
      stages: burnt.stages.map((x) => ({ ...x, lit: false })),
      tick: s.tick + Math.round(ahead.time * TICKS_PER_SECOND),
      frame: { kind: 'orbit', body: s.body },
      r,
      v,
      q: quat.fromTo(NOSE, v3.normalize(v)),
      w: v3.zero(),
      alt: v3.len(r) - params.globe.radius,
      landed: false,
      configuration: { ...s.configuration, clamped: false },
    };
    return { after, need: { dv: { mean: dv, sigma: SIGMA }, time: ahead.time, ignitions: ahead.starts, kg: {} } };
  },

  fly: (leg) => new Flight(leg.params as unknown as ClimbParams),
};

/** The same craft once its tower or fairing is gone. */
function withoutShell({ shell = 0, ...s }: PlanState): PlanState {
  const [first, ...rest] = s.stages;
  return first && shell > 0 ? { ...s, kg: s.kg - shell, stages: [{ ...first, dry: first.dry - shell, waste: first.waste - shell }, ...rest] } : s;
}

/** The circle the climb was aimed at, over where it ended. */
function circleOver({ r, v }: Pick<Ahead, 'r' | 'v'>, { aim, globe }: ClimbParams): Pick<Ahead, 'r' | 'v'> {
  const up = v3.normalize(r);
  const flat = v3.reject(v, up);
  const at = globe.radius + aim.ap;
  return { r: v3.scale(up, at), v: v3.scale(v3.len(flat) > 1e-6 ? v3.normalize(flat) : v3.anyOrthogonal(up), Math.sqrt(globe.mu / at)) };
}

// ------------------------------------------------------------------------------------------------ flown

/** What the station's switch for the hold calls its ways, and the level of its assist that keeps an attitude. */
const HOLDS = { steady: 0, ahead: 1, back: 2 } as const;
const HOLD_LEVEL = 1;
/** A switch that shows no answer after this long, s, is pressed again. */
const ANSWERS = 1;
/** Over so long, s, a wait may be skipped, to so long before its end; and the craft must stand so still on its way, rad/s and rad. */
const WORTH_SKIPPING = 60;
const BEFORE = 20;
const STILL = 0.1 * DEG;
const ON_ITS_WAY = 4 * DEG;
/** The orbit is handed over when the engines are out and the craft turns slower than this, rad/s, or after so long, s. */
const HANDED_OVER = 1 * DEG;
const SETTLES = 15;

class Flight {
  private readonly law: Climb;
  private readonly stick = new AttitudeStick();
  private last = -Infinity;
  private hold: number | null = null;
  private asked: Record<string, number> = {};
  private there = Infinity;

  constructor(params: ClimbParams) {
    this.law = new Climb(params.aim, params.globe);
  }

  step(view: PlanView, out: LegOutput): 'going' | 'done' {
    const { state: s } = view;
    const t = s.tick / TICKS_PER_SECOND;
    const dt = t - this.last;
    const look = { ...lookOf(s, bearing(view.caps), t), led: view.value('hands:attitude') > 0 };
    const order = this.law.step(look);
    if (order.end === 'orbit') this.there = Math.min(this.there, t);
    const over = Number.isFinite(this.there);
    this.press(order, out);
    if (order.press && !look.shell) this.stick.reset();
    this.switches(order, view, t, out);
    const free = order.hold !== null || over;
    const { pitch, yaw, roll } = free ? { pitch: 0, yaw: 0, roll: 0 } : this.stick.update(s.q, s.w, order.nose, order.dorsal, dt > 1 ? 0 : dt);
    Object.assign(out.channels, { throttle: over ? 0 : order.lever, pitch, yaw, roll });
    if (free) this.stick.reset();
    else out.aims = { axis: v3.toTuple(NOSE), dir: v3.toTuple(order.nose) };
    if (order.rest > WORTH_SKIPPING && this.waits(order, look)) out.time = { kind: 'jump', tick: s.tick + Math.floor((order.rest - BEFORE) * TICKS_PER_SECOND) };
    this.last = t;
    if (order.end === 'lost') return 'done';
    return over && ((!look.lit && look.spin < HANDED_OVER) || t - this.there > SETTLES) ? 'done' : 'going';
  }

  private press({ press }: Order, out: LegOutput): void {
    if (press) out.acts.push({ action: 'stage', arg: { kind: 'none' } });
  }

  /** What a pilot sets before and while flying: the craft holds its attitude, answers the full stick, and has its thrusters once the air is thin. */
  private switches(order: Order, view: PlanView, t: number, out: LegOutput): void {
    const hold = HOLDS[order.hold ?? 'steady'];
    if (this.hold === null) out.acts.push({ action: 'assist', arg: { kind: 'number', value: HOLD_LEVEL } });
    if (this.hold !== hold) out.acts.push({ action: 'holdMode', arg: { kind: 'number', value: hold } });
    this.hold = hold;
    const turn = (action: string): void => {
      if (t - (this.asked[action] ?? -Infinity) < ANSWERS) return;
      this.asked[action] = t;
      out.acts.push({ action, arg: { kind: 'none' } });
    };
    if (view.value('fine') > 0) turn('fine');
    if (THIN.has(order.phase) && view.state.configuration['rcs'] === false) turn('rcs');
  }

  private waits(order: Order, look: Look): boolean {
    return !look.lit && look.spin < STILL && v3.angle(look.nose, order.nose) < ON_ITS_WAY;
  }
}

const THIN: ReadonlySet<Order['phase']> = new Set(['level', 'coast', 'circle']);

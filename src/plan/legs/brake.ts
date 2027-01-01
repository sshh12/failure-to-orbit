import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { Capabilities, Leg, LegModel, LegOutput, PlanState, PlanView, PlanWorld } from '@/core/contracts/plan';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3, type Vec3Tuple } from '@/core/math/vec3';
import type { BodySystem } from '@/sim/bodies';
import { AttitudeStick } from '../laws/attitude';
import { burning, SEPARATION, turnRate } from '../laws/burn';
import { foresee, Landing, spotAt, type Ahead, type Descent, type Look, type Order } from '../laws/landing';
import { afterBurn, capsAfter, dvLeft } from '../state';

/** What both legs of a landing are told. */
export interface DownTo extends Descent {
  /** Level, where the back of the craft is to face, as it is at `at`; null: anywhere. */
  faces: Vec3Tuple | null;
  /** Number of the stage that would take the legs from under it: up to there the stage key may be pressed for an engine that does not start. */
  keep: number;
}

/** The place a craft is to stand at: the ground there in axes of the sky at `at` s, and the heights before it. */
export type Spot = Pick<DownTo, 'spot' | 'at' | 'way' | 'faces' | 'over'>;

/** Softest the ground is met, m/s, and the share of what the legs bear. */
const TOUCH = 1;
const TOUCH_SHARE = 0.4;
/** An engine with fewer starts than this is lit once and burns to the ground. */
const FEW_STARTS = 4;
/** Turning, rad/s: what the engine's gimbals can do the thrusters need not. */
const TURNS = 8 * DEG;
/** Shares of the thrust that braking may begin at; the low ones where the ground pulls so little that the way down takes longer than the way there. */
const FROM = [0.9, 0.6, 0.35, 0.2, 0.12] as const;
const FEEBLE = 0.12;

/** What is left of the craft when it lands: the last of its combinations that stands on legs, and how many stages it has then. */
export function lander(s: PlanState, caps: Capabilities): { caps: Capabilities; lands: number } | null {
  let found: ReturnType<typeof lander> = null;
  for (let i = 0; i < s.stages.length; i++) {
    const at = capsAfter(caps, i);
    if (at.space?.legs && s.stages[i]!.thrust > 0) found = { caps: at, lands: s.stages.length - i };
    if (!at.next) break;
  }
  return found;
}

const DROPS: ReadonlySet<string> = new Set(['decouple', 'undock']);

/** Number of the stage that parts the landed craft from its legs. */
function keepsTo(caps: Capabilities, lands: number, w: PlanWorld): number {
  const stages = (w.system as BodySystem | null)?.defs.vehicles[caps.vehicle]?.stages ?? [];
  if (lands < 2) return stages.length;
  const drops = stages.flatMap((stage, i) => (stage.actions.some((a) => DROPS.has(a.kind)) ? [i] : []));
  return drops.at(1 - lands) ?? 0;
}

/** How the way down to `spot` goes that costs least. Null: nothing of the craft can stand there. */
export function wayDown(s: PlanState, caps: Capabilities, w: PlanWorld, spot: Spot): { params: DownTo; ahead: Ahead } | null {
  const craft = lander(s, caps);
  const body = (w.system as BodySystem).body(s.body);
  if (craft === null) return null;
  const { lands } = craft;
  const { size, space } = craft.caps;
  const stage = s.stages[s.stages.length - lands]!;
  const pull = body.mu / v3.lenSq(v3.fromTuple(spot.spot));
  const flying = kgAt(s, lands);
  const params = (from: number, sheds: boolean): DownTo => ({
    ...spot,
    mu: body.mu,
    spin: v3.toTuple(body.spin),
    from,
    craft: {
      below: size.below,
      touch: Math.min(TOUCH, TOUCH_SHARE * space!.legs!.sink),
      lands,
      sheds,
      once: stage.ignitions !== null && stage.ignitions < FEW_STARTS,
      turns: Math.min(TURNS, Math.max(turnRate(craft.caps), 4 * Math.min(space!.turnBurning[0], space!.turnBurning[2]))),
    },
    keep: keepsTo(caps, lands, w),
  });
  const costs = ({ ahead }: { ahead: Ahead }): number => ahead.dv + (ahead.astray ? 1e5 : 0) + (ahead.end === 'down' ? 0 : 1e6);
  let best: { params: DownTo; ahead: Ahead } | null = null;
  // What does not land is thrown away first, unless its last drops are needed.
  for (const sheds of s.stages.length > lands ? [true, false] : [false]) {
    for (const from of pull < (FEEBLE * stage.thrust) / flying ? FROM : FROM.slice(0, 1)) {
      const p = params(from, sheds);
      const way = { params: p, ahead: foresee(p, s) };
      if (best === null || costs(way) < costs(best)) best = way;
    }
    if (best!.ahead.end === 'down' && best!.ahead.short === 0) break;
  }
  // (What the way to the spot itself would take, when that is more than there is.)
  if (best!.ahead.astray) best = { params: best!.params, ahead: { ...foresee(best!.params, s, 1, false), astray: true } };
  known.set(best!.params, { s, ahead: best!.ahead });
  return best;
}

/** m/s^2 of the engine it lands with, before anything of its propellant is burnt. */
export const landingPush = (s: PlanState, lands: number): number => s.stages[s.stages.length - lands]!.thrust / kgAt(s, lands);

/** Mass once only the stages that land are left. */
function kgAt(s: PlanState, lands: number): number {
  let { kg } = s;
  for (const x of s.stages.slice(0, s.stages.length - lands)) kg -= x.left + x.dry;
  return kg;
}

/** The way that was looked at when the leg was chosen is the one it is weighed by. */
const known = new WeakMap<object, { s: PlanState; ahead: Ahead }>();
function aheadOf(s: PlanState, leg: Leg): Ahead {
  const at = known.get(leg.params);
  if (at?.s === s) return at.ahead;
  const ahead = foresee(leg.params as unknown as DownTo, s);
  known.set(leg.params, { s, ahead });
  return ahead;
}

/** m/s that are rounding. */
const TINY = 1e-6;
/** Share a thrust is off by, one flight like another. */
const THRUST_SIGMA = 0.015;
export const looked = (s: PlanState, leg: Leg, noise?: () => number): Ahead => (noise ? foresee(leg.params as unknown as DownTo, s, 1 + THRUST_SIGMA * noise()) : aheadOf(s, leg));

/** m/s in the tanks of the stage that lands, and of those before it: what is above it is for the way back. */
export const dvDown = (s: PlanState, lands: number): number => dvLeft({ kg: s.kg, stages: s.stages.slice(0, s.stages.length - lands + 1) });

/** The craft with what a way down burns gone, and the stages it drops: the one it lands on stays, however empty. */
export function spent(s: PlanState, { craft: { lands, sheds } }: DownTo, dv: number): PlanState {
  let left = s;
  while (sheds && left.stages.length > lands) {
    const [first, ...rest] = left.stages;
    left = { ...left, kg: left.kg - first!.left - first!.dry, stages: rest };
  }
  const { after } = afterBurn(left, Math.max(0, Math.min(dv, dvDown(left, lands) - TINY)));
  return { ...after, stages: after.stages.map((x) => ({ ...x, lit: false })) };
}

export function needOf(s: PlanState, after: PlanState, { short, starts, t }: Pick<Ahead, 'short' | 'starts' | 't'>): Leg['need'] {
  return { dv: { mean: dvLeft(s) - dvLeft(after) + short, sigma: 0 }, time: t - s.tick / TICKS_PER_SECOND, ignitions: starts, kg: {} };
}

export function cannotLand(s: PlanState, caps: Capabilities): string | null {
  if (!caps.space) return 'It has no engine.';
  if (s.landed) return 'It stands on the ground.';
  return lander(s, caps) === null ? 'No landing legs under an engine.' : null;
}

export const brake: LegModel = {
  kind: 'brake',
  applies: cannotLand,
  predict: (s, leg, _w, noise) => {
    const params = leg.params as unknown as DownTo;
    const ahead = looked(s, leg, noise);
    // (One that finds no place to go down from is reckoned to the end of what was looked at.)
    const at = ahead.astray || ahead.ready === null ? ahead : ahead.ready;
    const landed = at === ahead && ahead.end !== 'never';
    const after: PlanState = {
      ...spent(s, params, at.dv - at.short),
      tick: Math.round(at.t * TICKS_PER_SECOND),
      frame: { kind: landed ? 'body' : 'orbit', body: s.body },
      r: at.r,
      v: at.v,
      q: quat.fromTo(v3.unitY(), at.nose),
      w: v3.zero(),
      alt: landed ? 0 : v3.len(at.r) - v3.len(spotAt(params, at.t)) - params.craft.below,
      landed,
      configuration: { ...s.configuration, legs: true, rcs: true },
    };
    return { after, need: needOf(s, after, at) };
  },
  fly: (leg) => {
    const pilot = new Lander(leg.params as unknown as DownTo);
    return { step: (view, out) => pilot.step(view, out, true) };
  },
};

// ------------------------------------------------------------------------------------------------ flown

/** What the station's hold keeps to when it only keeps the attitude, and the level of its assist that does. */
const HOLD_LEVEL = 1;
/** Between two presses of the same switch, s. */
const AGAIN = 2;
/** An engine that is asked for so long and gives nothing was never set off, s. */
const PATIENCE = 2;

/** Rolling is stopped in about so long, s; slower than this it is left alone, rad/s. */
const ROLL_STOPS = 1;
const ROLL_LEFT = 0.1 * DEG;
/** The back is turned to where it is to face once the nose is this near the vertical, rad. */
const UPRIGHT = 30 * DEG;
/** Off the ground by more than this it flies again, m. */
const BOUNCED = 3;
/** On the ground it is held upright for so long, s; it rests when it moves and turns slower than this, m/s and rad/s, or is left as it is after so long, s. */
const HELD = 3;
const RESTS = 0.05;
const RESTS_TURN = 0.2 * DEG;
const LEFT = 30;
/** Where the ground pulls less than this the thrusters press it down until it rests, m/s^2. */
const LIGHT = 0.5;

/** Flies a landing by its law, to over the spot or to the ground: what it keeps it can do without, a new one goes on from any moment. */
export class Lander {
  private readonly law: Landing;
  private readonly stick = new AttitudeStick();
  private last: { tick: number; kg: number; stages: number } | null = null;
  private asked: Record<string, number> = {};
  /** s the engine has been asked for without an answer. */
  private deaf = 0;
  /** Tick it first stood on the ground at. */
  private stands: number | null = null;

  constructor(private readonly p: DownTo) {
    this.law = new Landing(p);
  }

  /** `over`: it is only to be brought over the spot. One that has to come down elsewhere is brought to the ground there: no plan waits for that. */
  step(view: PlanView, out: LegOutput, over: boolean): 'going' | 'done' {
    const { state: s, tick, caps } = view;
    const c = out.channels;
    Object.assign(c, { throttle: 0, pitch: 0, yaw: 0, roll: 0, slideX: 0, slideY: 0, slideZ: 0 });
    const dt = this.last === null ? 0 : (tick - this.last.tick) / TICKS_PER_SECOND;
    const parted = this.last !== null && this.last.stages !== s.stages.length;
    const burnt = this.last !== null && !parted && this.last.kg - s.kg > 0;
    this.last = { tick, kg: s.kg, stages: s.stages.length };
    if (parted) this.stick.reset();
    if (s.landed) this.stands ??= tick;
    else if (s.alt > BOUNCED) this.stands = null;
    if (this.stands !== null) return this.stand(view, out);

    const look = this.look(s);
    // A hand at the stick chooses the spot: it stands where that brings it.
    if (view.value('hands:attitude') > 0) this.law.here(look);
    const order = this.law.step(look);
    if (order.press && !(view.value('lock') > 0)) out.acts.push({ action: 'stage', arg: { kind: 'none' } });
    if (dt === 0) out.acts.push({ action: 'assist', arg: { kind: 'number', value: HOLD_LEVEL } }, { action: 'holdMode', arg: { kind: 'number', value: 0 } });
    if (s.configuration['rcs'] === false) this.turn('rcs', view, out);
    if (view.value('fine') > 0) this.turn('fine', view, out);
    if (s.configuration['legs'] === false && s.stages.length <= this.p.craft.lands && caps.space?.legs) this.turn('gear', view, out);
    this.steer(s, caps, order, dt, look.t, out);
    const engine = burning(s)?.stage;
    if (order.share > 0 && engine) {
      c['throttle'] = engine.minThrottle < 1 ? Math.max(0.002, (order.share - engine.minThrottle) / (1 - engine.minThrottle)) : 1;
      this.deaf = engine.lit || burnt ? 0 : this.deaf + dt;
      if (this.deaf > PATIENCE + engine.spool && view.value('stage') < this.p.keep) {
        this.deaf = -SEPARATION;
        out.acts.push({ action: 'stage', arg: { kind: 'none' } });
      }
    }
    return over && order.ready && !order.astray ? 'done' : 'going';
  }

  private look(s: PlanState): Look {
    const engine = s.stages[0];
    const gives = engine !== undefined && engine.left > 0 && !(engine.ignitions === 0 && !engine.lit);
    const { lands } = this.p.craft;
    return {
      t: s.tick / TICKS_PER_SECOND,
      r: s.r,
      v: s.v,
      nose: quat.rotate(s.q, v3.unitY()),
      alt: s.alt,
      kg: s.kg,
      engine: gives ? { force: engine.thrust, least: engine.minThrottle, fade: engine.fade } : { force: 0, least: 1, fade: 0 },
      stages: s.stages.length,
      dv: s.stages.length > lands ? Infinity : dvLeft({ kg: s.kg, stages: s.stages.slice(0, 1) }),
    };
  }

  private steer(s: PlanState, caps: Capabilities, { nose, phase }: Order, dt: number, t: number, out: LegOutput): void {
    const { faces } = this.p;
    const up = v3.normalize(s.r);
    const dorsal: Vec3 | null = faces !== null && phase === 'near' && v3.angle(quat.rotate(s.q, v3.unitY()), up) < UPRIGHT ? spotAt({ ...this.p, spot: faces }, t) : null;
    const { pitch, yaw, roll } = this.stick.update(s.q, s.w, nose, dorsal, dt > 1 ? 0 : dt);
    const turn = Math.max(caps.space?.turn[1] ?? 0, 1e-3);
    const stops = Math.abs(s.w.y) < ROLL_LEFT ? 0 : Math.max(-1, Math.min(1, -s.w.y / (turn * ROLL_STOPS)));
    Object.assign(out.channels, { pitch, yaw, roll: dorsal === null ? stops : roll });
    out.aims = { axis: [0, 1, 0], dir: v3.toTuple(nose) };
  }

  /** Engines out, held as it stands until it rests; then the thrusters are out as well. */
  private stand(view: PlanView, out: LegOutput): 'going' | 'done' {
    const { state: s, tick } = view;
    const since = (tick - this.stands!) / TICKS_PER_SECOND;
    const { mu, spin } = this.p;
    if (since < HELD && mu / v3.lenSq(s.r) < LIGHT) out.channels['slideY'] = -1;
    const moves = v3.len(v3.sub(s.v, v3.cross(v3.fromTuple(spin), s.r)));
    if (since < LEFT && (since < HELD || !s.landed || moves > RESTS || v3.len(s.w) > RESTS_TURN)) return 'going';
    if (s.configuration['rcs'] !== true) return 'done';
    this.turn('rcs', view, out);
    return 'going';
  }

  private turn(action: string, { tick }: PlanView, out: LegOutput): void {
    if (tick - (this.asked[action] ?? -Infinity) < AGAIN * TICKS_PER_SECOND) return;
    this.asked[action] = tick;
    out.acts.push({ action, arg: { kind: 'none' } });
  }
}

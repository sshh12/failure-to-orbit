import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { Capabilities, Leg, LegModel, LegOutput, PlanState, PlanView, PlanWorld } from '@/core/contracts/plan';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3, type Vec3Tuple } from '@/core/math/vec3';
import { makeOrbit, propagate } from '@/sim/orbit';
import { bodyOf } from '../body';
import { leg, type LegDraft } from '../ladder/rung';
import { bestThrust, burning, flown, leadOf, leftOf, missingTo, ontoOrbit, planBurn, SEPARATION, SMALL, steer, TINY, turnRate, turnTime, type BurnPlan, type Why } from '../laws/burn';
import { coastTo } from './coast';

const SAY: Readonly<Record<Why, readonly [now: string, next: string]>> = {
  raise: ['Raising the orbit', 'Raise the orbit'],
  lower: ['Lowering the orbit', 'Lower the orbit'],
  turn: ['Turning the orbit', 'Turn the orbit'],
  transfer: ['Leaving for the other body', 'Leave for the other body'],
  meet: ['Setting course for the other ship', 'Set course for the other ship'],
  correct: ['Correcting the path', 'Correct the path'],
  capture: ['Braking into orbit', 'Brake into orbit'],
  deorbit: ['Braking out of orbit', 'Brake out of orbit'],
  match: ['Matching speeds', 'Match speeds'],
};

/** The craft is where the burn begins this long before its middle, and has this long to settle once it is turned, s. */
const EARLY = 150;
const SETTLE = 30;
/** A coast shorter than this is not worth a leg of its own, s. */
const SHORT = 60;

/** The next leg toward the push `dv` at `ut` on the path it is on: the burn when it is due, before that the coast to it. */
export function toBurn(s: PlanState, caps: Capabilities, w: PlanWorld, push: { why: Why; ut: number; dv: Vec3 }): LegDraft {
  const { mu } = bodyOf(w, s.body)!;
  const at = propagate(makeOrbit(s.body, mu, s.r, s.v, s.tick / TICKS_PER_SECOND), push.ut);
  const b = planBurn(s, caps, w, { ...push, mu, r: at.r, v: at.v });
  const turn = turnTime(caps, v3.angle(quat.rotate(s.q, v3.fromTuple(b.axis)), push.dv));
  const until = b.tick - Math.round(Math.max(EARLY, leadOf(s, b) + SETTLE + turn) * TICKS_PER_SECOND);
  if (until - s.tick > SHORT * TICKS_PER_SECOND) return coastTo(s, w, until, { axis: b.axis, dir: b.dir });
  const [now, next] = SAY[b.why];
  const frame = { kind: 'orbit', body: s.body } as const;
  return leg('burn', now, next, {
    needs: b.by === 'rcs' ? ['slide', 'attitude'] : ['power', 'attitude'],
    params: { ...b },
    entry: { frame },
    exit: { frame, engines: 'off', rate: DEG },
    guards: b.by === 'rcs' ? [] : [{ id: 'weak', of: 'thrust', under: 0.3, for: 5 + SEPARATION, then: 'plan', say: 'The engine gives too little.' }],
  });
}

/** Lit only when it points this well, cut when it swings this far off, rad. */
const LIT_WITHIN = 4 * DEG;
const LIT_RATE = 1 * DEG;
const CUT_BEYOND = 40 * DEG;
/** The last of a burn is made with the lever drawn back, so that it takes this long, s. */
const LAST = 1.5;
/** Seconds before the end from which the nose is held where it is: what is left has no direction worth following. */
const HELD = 3;
/** An engine that is asked for so long, s, and does not light: its stage is spent, or was never set off. */
const PATIENCE = 1;
/** Acts it takes at most to be rid of an empty stage: legs or a fairing may come before it. */
const ACTS = 4;
/** Share of its thrust at which an engine that is dying away goes out. */
const GOES_OUT = 0.01;
/** With less than this missing a burn is done, m/s. */
const DONE = 0.05;
/** Times the engine is lit again at most for more than the thrusters are meant for. */
const RELIGHTS = 3;
/** More than this the thrusters leave alone when it was meant for the engine, m/s. */
const TOO_MUCH = 5;
/** The thrusters may take this many times what they should need, and s on top. */
const PATIENT = 2;
const SPARE = 15;
/** How often it looks whether they do, s, and the share of what they should do that is too little. */
const LOOK = 10;
const POOR = 0.15;
/** The thrusters close what is missing in about this long, s. */
const ANSWER = 1;

export const burn: LegModel = {
  kind: 'burn',
  applies: (s, caps) => {
    if (!caps.space) return 'It has no engine.';
    return s.landed ? 'It stands on the ground.' : null;
  },
  predict: (s, l) => {
    const b = l.params as unknown as BurnPlan;
    const { after, seconds, dv } = flown(s, b);
    const dropped = (burning(s)?.after ?? 0) - (burning(after)?.after ?? 0);
    const lit = s.stages[0]?.lit === true;
    const ignitions = b.by === 'rcs' || burning(s) === null ? 0 : Math.max(0, dropped) + (lit ? 0 : 1);
    return { after: { ...after, stages: after.stages.map((x) => ({ ...x, lit: false })) }, need: { dv: { mean: b.by === 'rcs' ? 0 : dv, sigma: 0 }, time: seconds, ignitions, kg: b.kg } };
  },
  fly: (l) => new Burner(l),
};

/** Flies a burn by the push that is left to the orbit it ends in. It keeps only what it saw of the engine: a new one goes on from any moment. */
class Burner {
  private readonly b: BurnPlan;
  /**
   * The orbit it is to end in. Once the engine is closed it is the one through where the craft then is: a long burn ends some way beside
   * the orbit it was planned for, and what is missing to that one grows as fast as thrusters make it up.
   */
  private onto: ReturnType<typeof ontoOrbit>;
  private last: { tick: number; kg: number; stages: number } | null = null;
  /** What was left a moment ago, m/s. */
  private left: Vec3 | null = null;
  /** The way of the last seconds. */
  private held: Vec3 | null = null;
  /** The engine is closed for good; since when it is out, and until when the thrusters may work at what it left, s of the universe. */
  private shut = false;
  private since: number | null = null;
  private relights = 0;
  /** Tick since when it only has to be turned to be lit. */
  private pointing: number | null = null;
  private until: number | null = null;
  /** Where the craft turns to for that, when it has no thrusters toward what is missing as it stands. */
  private aim: { axis: Vec3; dir: Vec3 } | null = null;
  /** What was missing when the thrusters were last looked at, m/s, and when, s. */
  private looked: { size: number; at: number } | null = null;
  /** Seconds the lever has been open without an answer; no thrust before `waits`. */
  private deaf = 0;
  private waits = -Infinity;
  private acts = 0;
  private asked = -Infinity;

  constructor(l: Leg) {
    this.b = l.params as unknown as BurnPlan;
    this.onto = ontoOrbit(this.b);
  }

  step({ tick, state: s, caps }: PlanView, out: LegOutput): 'going' | 'done' {
    const { b, last } = this;
    const c = out.channels;
    Object.assign(c, { throttle: 0, slideX: 0, slideY: 0, slideZ: 0 });
    const dt = last ? (tick - last.tick) / TICKS_PER_SECOND : 0;
    const parted = last !== null && last.stages !== s.stages.length;
    const flow = last && dt > 0 && !parted ? (last.kg - s.kg) / dt : 0;
    this.last = { tick, kg: s.kg, stages: s.stages.length };
    if (parted) {
      this.waits = tick + SEPARATION * TICKS_PER_SECOND;
      this.acts = 0;
    }

    const next = b.by === 'main' ? burning(s) : null;
    const engine = next?.stage ?? null;
    const due = tick >= b.tick - leadOf(s, b) * TICKS_PER_SECOND;
    // (Until it is lit it is turned to where the whole push will go; the thrusters see at every moment what is missing.)
    const steered = engine !== null && !this.shut;
    this.left = !steered ? null : engine.lit || due ? leftOf(s, b, this.onto, parted ? null : this.left) : v3.scale(v3.fromTuple(b.dir), b.dv);
    const missing = this.left ?? missingTo(this.onto, s.r, s.v, tick / TICKS_PER_SECOND);
    const full = next ? next.stage.thrust / next.kg : 0;
    // What the engine gives now, m/s^2, read from what it burns, and what it would still give if it were closed now.
    const lit = engine?.lit === true;
    const now = engine && lit ? (flow * engine.exhaust) / s.kg : 0;
    const fading = engine ? Math.max(0, now - GOES_OUT * full) * engine.fade : 0;
    const size = v3.len(missing);
    const near = full * (HELD + (engine?.fade ?? 0));
    const nose = quat.rotate(s.q, v3.fromTuple(b.axis));
    const straight = size > 0 && v3.angle(nose, missing) < LIT_WITHIN;
    if (size > near || (!lit && !this.shut)) this.held = null;
    // (Far off so near the end, a turn would only leave it spinning: the thrusters have the rest.)
    else this.held ??= straight ? v3.scale(missing, 1 / size) : nose;
    const dir = this.held ?? (size > 0 ? v3.scale(missing, 1 / size) : v3.fromTuple(b.dir));
    const along = v3.dot(missing, dir);

    const { axis, dir: to } = this.aim ?? { axis: v3.fromTuple(b.axis), dir };
    const { error, ...stick } = steer(s.q, s.w, axis, to, turning(caps, lit), turnRate(caps));
    Object.assign(c, stick);
    out.aims = { axis: v3.toTuple(axis), dir: v3.toTuple(to) };
    if (s.configuration['rcs'] === false && this.may(tick)) out.acts.push({ action: 'rcs', arg: { kind: 'none' } });

    if (b.by === 'rcs' || this.shut) return lit ? 'going' : this.trim(tick, s, caps, missing, error, out);

    // (Dry tanks: a little is left to the thrusters, more is for a new plan.)
    if (engine === null) return this.close(tick, s, missing);
    // An empty stage in the way goes first.
    if (engine !== s.stages[0] && tick >= this.waits && this.acts < ACTS) this.stage(tick, out);
    if (lit) this.pointing = null;
    else if (due) {
      // A craft that cannot be brought to point there is not kept waiting: what is left is for the thrusters, or for a new plan.
      this.pointing ??= tick;
      if ((tick - this.pointing) / TICKS_PER_SECOND > 2 * turnTime(caps, Math.PI) + SETTLE) {
        this.relights = RELIGHTS;
        return this.close(tick, s, missing);
      }
    }
    if (lit ? error > CUT_BEYOND : !due || error > LIT_WITHIN || v3.len(s.w) > LIT_RATE) return 'going';
    if (tick < this.waits) return 'going';
    // Cut now, or a step later: whichever ends nearer. (The first look does not know yet what burns.)
    if (dt === 0 && along < full * (LAST + engine.fade)) return 'going';
    if (lit ? along - fading < (now * dt) / 2 : along < TINY) return this.close(tick, s, missing);
    const wanted = along / (LAST + engine.fade) / full;
    c['throttle'] = wanted >= 1 ? 1 : Math.max(0.002, (wanted - engine.minThrottle) / Math.max(1e-6, 1 - engine.minThrottle));
    // (Should the word to stop come late, the engine stops by itself at the mass it then has.)
    const tail = Math.max(engine.minThrottle, Math.min(1, wanted)) * full * engine.fade;
    if (engine === s.stages[0] && s.kg * (1 - Math.exp(-along / engine.exhaust)) < engine.left) out.setPoints.push({ kind: 'value', id: 'cutAtKg', value: s.kg * Math.exp(-Math.max(0, along - tail) / engine.exhaust) });
    this.deaf = lit ? 0 : this.deaf + dt;
    if (this.deaf > PATIENCE + engine.spool && this.acts === 0) this.stage(tick, out);
    return 'going';
  }

  private close(tick: number, s: PlanState, missing: Vec3): 'going' {
    this.shut = true;
    this.onto = makeOrbit(s.body, this.b.onto.mu, s.r, v3.add(s.v, missing), tick / TICKS_PER_SECOND);
    return 'going';
  }

  private may(tick: number): boolean {
    if (tick - this.asked < TICKS_PER_SECOND) return false;
    this.asked = tick;
    return true;
  }

  /** What is missing is for the engine once more, if there is one that has not had its turns. */
  private relight(s: PlanState): boolean {
    if (this.b.by === 'rcs' || burning(s) === null || this.relights >= RELIGHTS) return false;
    this.relights++;
    this.shut = false;
    this.held = null;
    this.since = null;
    this.until = null;
    this.looked = null;
    return true;
  }

  private stage(tick: number, out: LegOutput): void {
    this.acts++;
    this.deaf = 0;
    this.waits = tick + SEPARATION * TICKS_PER_SECOND;
    out.acts.push({ action: 'stage', arg: { kind: 'none' } });
  }

  /** What the engine left, or all of a small burn: pushes along every axis there are thrusters for. */
  private trim(tick: number, s: PlanState, caps: Capabilities, missing: Vec3, error: number, out: LegOutput): 'going' | 'done' {
    const { b } = this;
    const small = b.by === 'rcs';
    if (small && this.until === null && (tick < b.tick - leadOf(s, b) * TICKS_PER_SECOND || error > LIT_WITHIN)) return 'going';
    const now = tick / TICKS_PER_SECOND;
    this.since ??= now;
    if (this.until === null && v3.len(s.w) > LIT_RATE && now - this.since < SETTLE) return 'going';
    const size = v3.len(missing);
    const { axis, force } = bestThrust(caps);
    const rcs = caps.space?.rcs ?? [0, 0, 0, 0, 0, 0];
    const to = quat.rotateInv(s.q, missing);
    const sides = ([to.x, to.y, to.z] as const).map((v, i) => ({ v, f: rcs[v >= 0 ? 2 * i : 2 * i + 1]! }));
    const needs = force > 0 ? Math.max(...sides.map(({ v, f }) => (Math.abs(v) * s.kg) / (f || force))) : Infinity;
    if (this.until === null) {
      if (size > SMALL && this.relight(s)) return 'going';
      this.until = now + (force > 0 && (small || size < TOO_MUCH) ? PATIENT * needs + SPARE : 0);
    }
    const bare = sides.some(({ v, f }) => !(f > 0) && Math.abs(v) > DONE);
    const pushes = sides.map(({ v, f }) => (Math.abs(v) < DONE / 2 || !(f > 0) ? 0 : Math.max(-1, Math.min(1, (v * s.kg) / f / ANSWER))));
    if (now > this.until || size < DONE) return now > this.until + SPARE || v3.len(s.w) < DEG ? 'done' : 'going';
    if (pushes.every((x) => x === 0) && (!bare || force === 0)) return 'done';
    // (Thrusters that would turn the craft give hardly anything to that side, whatever they are good for.)
    this.looked ??= { size, at: now };
    let stuck = false;
    if (now - this.looked.at > LOOK) {
      stuck = this.looked.size - size < POOR * Math.min(size, (LOOK * force) / s.kg);
      this.looked = { size, at: now };
    }
    if ((bare || stuck) && size > TINY && this.relight(s)) return 'going';
    if ((bare || stuck) && this.aim === null && force > 0) {
      const dir = v3.scale(missing, 1 / size);
      this.aim = { axis, dir };
      this.until = now + turnTime(caps, v3.angle(quat.rotate(s.q, axis), dir)) + (PATIENT * size * s.kg) / force + SPARE;
    }
    const [slideX, slideY, slideZ] = pushes;
    Object.assign(out.channels, { slideX, slideY, slideZ });
    return 'going';
  }
}

/** With the engine burning its gimbals help. */
function turning(caps: Capabilities, lit: boolean): Vec3Tuple {
  const { turn, turnBurning } = caps.space ?? { turn: [0, 0, 0], turnBurning: [0, 0, 0] };
  return lit ? [Math.max(turn[0], turnBurning[0]), Math.max(turn[1], turnBurning[1]), Math.max(turn[2], turnBurning[2])] : turn;
}

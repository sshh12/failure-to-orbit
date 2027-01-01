/**
 * A PUSH AS AN ENGINE MAKES IT: how long it lasts, where its middle lies, what the tanks do not hold, and where the craft is when it is
 * over. A plan that counts a push as one kick promises an orbit that a burn of minutes does not reach: the craft falls round the body
 * while it pushes, and what it gains goes ever further aside of its way.
 *
 * The thrust of an engine comes and goes as a first-order lag. Two things of it count, how much it gives in all and around which moment:
 * so every stage is flown at full thrust for a while, as long and around the same moment as the engine gives as much (`pulseOf`).
 *
 * Pure, and of a known worst cost: STEPS steps for each stage it goes through, whatever is asked, and LOOKS such burns to find a push.
 */
import { PHYSICS_DT } from '@/core/contracts/defs';
import { v3, type Vec3 } from '@/core/math/vec3';
import { propagate, type Orbit } from '../orbit/kepler';

/** One stage of a craft as a burn sees it. */
export interface BurnStage {
  /** Mass of the whole craft when this stage begins to push, kg. */
  kg: number;
  /** N, and the speed of its exhaust, m/s: both in vacuum. */
  thrust: number;
  exhaust: number;
  /** What it can still burn, kg. */
  left: number;
  /** Seconds in which its thrust comes and goes (time constants). */
  rise: number;
  fade: number;
}

/** Full thrust of one stage, for a while. */
interface Piece {
  stage: BurnStage;
  /** Seconds after the light, and for how long. */
  from: number;
  seconds: number;
  dv: number;
}

export interface Burn {
  pieces: Piece[];
  /** m/s in all. */
  dv: number;
  /** Seconds from the light to the cut, and to the end of the thrust. */
  cut: number;
  out: number;
  /** Seconds from the light to the middle of the push. Lit so long before a moment, a burn does what a kick at that moment does, as near as a burn can. */
  middle: number;
  /** m/s of it that the tanks do not hold. The path is still drawn as asked for: they are added at once when the tanks are empty. */
  short: number;
}

/** Most steps for one stage: a burn of three revolutions is still reckoned finely enough. */
const STEPS = 400;
/** Steps while the craft goes round by one radian, or flies by one radius, and while it burns one e-th of its mass: an error of some mm/s and a metre in the end. */
const PER_RADIAN = 24;
const PER_LIGHTENING = 16;
/** Between the last thrust of a stage and the light of the next, s: a hand sees the engine die and fires. */
const STAGING = 2;
/** The same of the autopilot, which waits until the empty stage is out of the way of the next engine. */
export const SEPARATION = 8;
/** An engine that is closed goes out at this share of its thrust (src/sim/modules/engine.ts). */
const SHUTDOWN_THRESHOLD = 0.01;
/** Less than this is rounding, m/s. */
const NOTHING = 1e-9;

/** m/s a stage has in it. */
export const pushOf = (s: BurnStage): number => (s.left > 0 && s.left < s.kg ? s.exhaust * Math.log(s.kg / (s.kg - s.left)) : 0);

/**
 * An engine that is to give as much as `seconds` of its full thrust: how long after the light it is cut, and around which moment it pushes.
 * `up`: the share of its thrust it has already. It follows the lever as the simulation lets it: a step ahead of a smooth lag, and out
 * altogether at a small share.
 */
function pulseOf(seconds: number, rise: number, fade: number, up: number): { cut: number; middle: number } {
  const half = PHYSICS_DT / 2;
  const low = rise > 0 ? (1 - Math.min(1, up)) * Math.exp(-half / rise) : 0;
  const lack = (c: number): number => (rise > 0 ? low * Math.exp(-c / rise) : 0);
  // (The share it dies away from, and for how long it does.)
  const last = (c: number): number => (fade > 0 ? (1 - lack(c)) * Math.exp(-half / fade) : 0);
  const given = (c: number): number => c - rise * (low - lack(c)) + fade * Math.max(0, last(c) - SHUTDOWN_THRESHOLD);
  let [least, most] = [0, seconds + rise + fade];
  const long = seconds + rise * low - fade;
  let cut = given(0) >= seconds ? 0 : long > 0 ? long : seconds;
  for (let i = 0; i < 40 && cut > 0; i++) {
    const over = given(cut) - seconds;
    if (Math.abs(over) < 1e-6) break;
    if (over > 0) most = cut;
    else least = cut;
    const next = cut - over / (1 - lack(cut) + (rise > 0 ? (fade * lack(cut)) / rise : 0));
    cut = next > least && next < most ? next : (least + most) / 2;
  }
  const from = last(cut);
  const dying = from > SHUTDOWN_THRESHOLD ? fade * Math.log(from / SHUTDOWN_THRESHOLD) : 0;
  const moment = (cut * cut) / 2 - rise * (rise * low - (cut + rise) * lack(cut)) + (dying > 0 ? cut * fade * (from - SHUTDOWN_THRESHOLD) + fade * (fade * from - (dying + fade) * SHUTDOWN_THRESHOLD) : 0);
  const sum = given(cut);
  return { cut, middle: sum > 0 ? moment / sum : cut };
}

/**
 * The push of `dv` m/s with these stages, one after the other; null when none of them has an engine. `up`: the share of its thrust that the
 * first one has already, null when it is still to be lit. `staging`: seconds from the last thrust of one to the light of the next.
 */
export function planBurn(stages: readonly BurnStage[], dv: number, up: number | null = null, staging = STAGING): Burn | null {
  const able = stages.filter((s) => s.thrust > 0 && s.exhaust > 0 && s.kg > 0);
  if (able.length === 0) return null;
  const full = able.filter((s) => s.left > 0);
  const use = full.length > 0 ? full : able.slice(0, 1);
  const pieces: Piece[] = [];
  let want = Math.max(0, dv);
  /** The light of the stage. */
  let t = 0;
  let cut = 0;
  let sum = 0;
  for (let i = 0; i < use.length; i++) {
    const stage = use[i]!;
    const part = Math.min(want, pushOf(stage));
    const x = part / stage.exhaust;
    const pace = (stage.kg * stage.exhaust) / stage.thrust;
    const seconds = -pace * Math.expm1(-x);
    want -= part;
    const done = want <= NOTHING || i === use.length - 1;
    // (A stage that runs dry is cut by that.)
    const pulse = pulseOf(seconds, stage.rise, done ? stage.fade : 0, i === 0 && stage === able[0] ? (up ?? 0) : 0);
    const from = Math.max(t, t + pulse.middle - seconds / 2);
    pieces.push({ stage, from, seconds, dv: part });
    // (A craft grows lighter as it burns and gains most at the end: the middle of the push is later than that of the time.)
    sum += part * from + (x > 1e-6 ? pace * stage.exhaust * (x + Math.expm1(-x)) : (part * seconds) / 2);
    cut = t + pulse.cut;
    t = from + seconds;
    if (done) break;
    t = Math.max(t, cut) + staging;
  }
  const short = want > 1e-6 ? want : 0;
  sum += short * t;
  return { pieces, dv: Math.max(0, dv), cut, out: t, middle: dv > NOTHING ? sum / dv : t, short };
}

/** The stages as a burn leaves them. */
export function stagesAfter(stages: readonly BurnStage[], burn: Burn): BurnStage[] {
  const last = burn.pieces[burn.pieces.length - 1]!;
  const at = stages.indexOf(last.stage);
  const burnt = last.stage.kg * -Math.expm1(-last.dv / last.stage.exhaust);
  const rest = { ...last.stage, kg: last.stage.kg - burnt, left: Math.max(0, last.stage.left - burnt) };
  return [rest, ...stages.slice(at + 1)];
}

/** Where a craft is and how it moves, about the body whose pull it feels. */
export interface PushState {
  bodyId: string;
  r: Vec3;
  v: Vec3;
  ut: number;
}

/** What a burn takes place in. */
export interface Surroundings {
  mu(bodyId: string): number;
  /** For so long from `s` on the craft surely stays with the same body, s. */
  clear(s: PushState): number;
  /** The same state about the body whose pull counts there. */
  about(s: PushState): PushState;
  /** What ended the way between two states that follow each other closely: it went into the air, or to the ground. */
  met(from: PushState, to: PushState): 'atmosphere' | 'impact' | null;
  /** In how many pieces the way between two states is looked at for that. */
  looks(from: PushState, to: PushState): number;
}

/** Halvings of a step to find where in it the way ended: to a thousandth of a second. */
const HALVINGS = 24;

/**
 * The craft after the burn `b`, lit at `from` and held along the unit vector `dir`, and what ended its way before the burn was over.
 * `seen` is told the way: the start, and then the end of every step.
 */
export function flyBurn(around: Surroundings, from: PushState, dir: Vec3, b: Burn, seen?: (s: PushState) => void): { at: PushState; met: 'atmosphere' | 'impact' | null } {
  let s = from;
  let t = 0;
  let met: 'atmosphere' | 'impact' | null = null;
  seen?.(s);
  const go = (until: number, stage: BurnStage | null): void => {
    const begin = t;
    const flow = stage ? stage.thrust / stage.exhaust : 0;
    for (let n = STEPS; t < until && !met; n--) {
      const rest = until - t;
      const mu = around.mu(s.bodyId);
      const radius = v3.len(s.r);
      const kg = stage ? stage.kg - flow * (t - begin) : 1;
      const h = Math.min(Math.sqrt((radius * radius * radius) / mu) / PER_RADIAN, radius / v3.len(s.v) / PER_RADIAN, stage ? kg / flow / PER_LIGHTENING : Infinity, around.clear(s));
      // (No last step that is a mere remainder, and no more steps than there are.)
      const span = n <= 1 || rest <= h ? rest : Math.max(rest < 2 * h ? rest / 2 : h, rest / n);
      const was = s;
      const after = (x: number): PushState => ({ bodyId: was.bodyId, ...step(mu, was.r, was.v, dir, stage ? stage.thrust : 0, kg, flow, x), ut: was.ut + x });
      s = after(span);
      const looks = around.looks(was, s);
      let before = was;
      for (let k = 1; k <= looks && !met; k++) {
        const here = k === looks ? s : after((span * k) / looks);
        met = around.met(before, here);
        if (met) {
          let [low, high] = [(span * (k - 1)) / looks, (span * k) / looks];
          for (let i = 0; i < HALVINGS; i++) {
            const half = (low + high) / 2;
            if (around.met(before, after(half))) high = half;
            else low = half;
          }
          s = after(high);
        }
        before = here;
      }
      t = span === rest ? until : t + span;
      if (!met) s = around.about({ ...s, ut: from.ut + t });
      seen?.(s);
    }
  };
  for (const p of b.pieces) {
    go(p.from, null);
    go(p.from + p.seconds, p.stage);
  }
  return { at: met || b.short === 0 ? s : { ...s, v: v3.addScaled(s.v, dir, b.short) }, met };
}

/**
 * What `v` lacks at `r` to go on along `onto`. Compared where the craft is, not where it should be by now: one that burnt late is some way
 * behind, and the speed of the place it should be at would lead it onto another orbit.
 */
export function missingTo(onto: Orbit, r: Vec3, v: Vec3, ut: number): Vec3 {
  let at = propagate(onto, ut);
  let t = ut;
  for (let i = 0; i < 4; i++) {
    const angle = Math.atan2(v3.dot(v3.cross(at.r, r), onto.conic.W), v3.dot(at.r, r));
    const rate = v3.len(v3.cross(at.r, at.v)) / v3.lenSq(at.r);
    if (Math.abs(angle) < 1e-9 || !(rate > 0)) break;
    t += angle / rate;
    at = propagate(onto, t);
  }
  return v3.sub(at.v, v);
}

/** So many burns are flown at most to find a push, and it is found when it ends so near to the speed it is for, m/s. */
const LOOKS = 8;
const FOUND = 1e-3;

/**
 * The push that ends with the speed of `onto` at the place where it ends, when it is held along one direction from `from` on. That is what is
 * left of a burn, read from the state alone: one that was lit late, or led astray, or is taken over in the middle, ends where it was to.
 * `guess`: the answer of a moment ago; one look then keeps it right.
 */
export function pushOnto(around: Surroundings, from: PushState, onto: Orbit, stages: readonly BurnStage[], how: { up: number | null; staging?: number; guess?: Vec3 | null; looks?: number }): Vec3 {
  let push = how.guess ?? missingTo(onto, from.r, from.v, from.ut);
  let nearest = push;
  let least = Infinity;
  for (let i = 0; i < (how.looks ?? LOOKS); i++) {
    const dv = v3.len(push);
    const b = dv > NOTHING ? planBurn(stages, dv, how.up, how.staging) : null;
    if (!b) return missingTo(onto, from.r, from.v, from.ut);
    const { at } = flyBurn(around, from, v3.scale(push, 1 / dv), b);
    const lack = missingTo(onto, at.r, at.v, at.ut);
    const size = v3.len(lack);
    // (Not found by going on: the nearest of those that were flown.)
    if (size >= least) return nearest;
    [nearest, least] = [push, size];
    push = v3.add(push, lack);
    if (size < FOUND) break;
  }
  return push;
}

/** One step under pull and thrust (Runge, Kutta and Nystrom, fourth order: the pull does not ask for the speed). */
function step(mu: number, r: Vec3, v: Vec3, dir: Vec3, thrust: number, kg: number, flow: number, h: number): { r: Vec3; v: Vec3 } {
  const pull = (x: number, y: number, z: number, t: number): Vec3 => {
    const d2 = x * x + y * y + z * z;
    const g = -mu / (d2 * Math.sqrt(d2));
    const a = thrust > 0 ? thrust / (kg - flow * t) : 0;
    return { x: g * x + a * dir.x, y: g * y + a * dir.y, z: g * z + a * dir.z };
  };
  const half = h / 2;
  const e = (h * h) / 8;
  const f = (h * h) / 2;
  const a1 = pull(r.x, r.y, r.z, 0);
  const a2 = pull(r.x + half * v.x + e * a1.x, r.y + half * v.y + e * a1.y, r.z + half * v.z + e * a1.z, half);
  const a3 = pull(r.x + h * v.x + f * a2.x, r.y + h * v.y + f * a2.y, r.z + h * v.z + f * a2.z, h);
  const s = (h * h) / 6;
  const w = h / 6;
  return {
    r: { x: r.x + h * v.x + s * (a1.x + 2 * a2.x), y: r.y + h * v.y + s * (a1.y + 2 * a2.y), z: r.z + h * v.z + s * (a1.z + 2 * a2.z) },
    v: { x: v.x + w * (a1.x + 4 * a2.x + a3.x), y: v.y + w * (a1.y + 4 * a2.y + a3.y), z: v.z + w * (a1.z + 4 * a2.z + a3.z) },
  };
}

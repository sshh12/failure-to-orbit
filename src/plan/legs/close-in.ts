import type { CraftId } from '@/core/contracts/ids';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { Capabilities, Leg, LegModel, LegOutput, PlanState, PlanView, SeenCraft } from '@/core/contracts/plan';
import { quat, type Quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { makeOrbit } from '@/sim/orbit';
import { bodyOf } from '../body';
import { atRest, before, berthOf, gateOf, having, keepOut, type Look, outside, type Pair, paceOf, portNamed, slide, type Thrusters, thrustersOn, toPlace, toPoint, turnTo, watchPorts, wayRound, weakest } from '../laws/approach';
import { trailing } from '../laws/meet';

/** Before a port; beside the craft on the side the ship comes from; or behind it on its own orbit. m from middle to middle. */
export type Beside = { kind: 'port'; pair: Pair } | { kind: 'beside'; distance: number } | { kind: 'behind'; distance: number };

export interface ClosingIn {
  to: CraftId;
  at: Beside;
  /** Pull of the body both go round, m^3/s^2. */
  mu: number;
  by: Thrusters;
}

/** Nearer than this the place is flown to in its own axes, and this fast at most, m and m/s. */
const NEAR = 40;
const NEAR_PACE = 1;
/** It is there: so near, m, and so slow, m/s. */
const THERE = 8;
const SLOW = 0.1;
/** Behind another on its orbit two ships keep their distance for hours only if they go alike, m/s. */
const ALIKE = 0.015;
/** What a path misses is let be under this, m/s, or this share of the speed; once pushed at, it is made good to a quarter of that. */
const BAND = 0.02;
const BAND_SHARE = 0.04;
const GOOD = 0.25;
/** Thrusters this much weaker sideways than along the craft are used along it: it lies along its way while that is longer than this, m. */
const LOPSIDED = 0.4;
const LYING = 300;
const POINTED = 5 * DEG;
/** More than this is missing, m/s: it lies along that first, for across it the same push costs many times as much. */
const MUCH = 0.5;
const STILL = 0.1 * DEG;
/** Past this many times what it should take, and s on top, it is planned again. */
const PATIENT = 3;
const SPARE = 600;
/** The last of the way is flown ever slower, s; s to come to rest. */
const LAST = 150;
const SETTLE = 60;

type Moving = Pick<PlanState, 'r' | 'v'>;
/** `aim`: from `of`, in the axes of the sky; `round`: the sphere round it that the way must not cut, m. */
interface Place {
  of: Moving;
  aim: Vec3;
  round: number;
  q: Quat | null;
}

function placeOf({ at, mu }: ClosingIn, s: Pick<PlanState, 'r' | 'q'>, size: Capabilities['size'], target: SeenCraft, own: SeenCraft | null): Place | null {
  const round = keepOut(target, size);
  if (at.kind === 'port') {
    const [mine, theirs] = [portNamed(own, at.pair.own), portNamed(target, at.pair.port)];
    if (mine === null || theirs === null) return null;
    const berth = berthOf(target, theirs, mine, s.q);
    return { of: target, aim: before(berth, gateOf(berth, outside(target, size))), round, q: berth.q };
  }
  const from = v3.sub(s.r, target.r);
  if (at.kind === 'beside') return { of: target, aim: v3.scale(v3.normalize(from), Math.max(at.distance, outside(target, size))), round, q: null };
  const behind = trailing(makeOrbit('', mu, target.r, target.v, 0), at.distance, 0);
  const aim = v3.sub(behind.r0, target.r);
  // (Seen from a point of that orbit the way there stands still: from the craft itself it turns.)
  return wayRound(from, aim, round).aim === aim ? { of: { r: behind.r0, v: behind.v0 }, aim: v3.zero(), round: 0, q: null } : { of: target, aim, round, q: null };
}

export const closeIn: LegModel = {
  kind: 'close-in',
  applies: (s, caps, w) => {
    if (s.landed) return 'It stands on the ground.';
    if (bodyOf(w, s.body) === null) return 'Nobody knows the body it is at.';
    return weakest(s, caps) > 0 ? null : 'It has no thrusters to come near another craft with.';
  },
  predict: (s, l, w) => {
    const p = l.params as unknown as ClosingIn;
    const ownOf = (tick: number): SeenCraft | null => (p.at.kind === 'port' ? w.craft(p.at.pair.own.craft, tick) : null);
    const target = w.craft(p.to, s.tick);
    const place = target && placeOf(p, s, p.by.size, target, ownOf(s.tick));
    if (!place) return having(s, p.by, 0, 0);
    const { left } = wayRound(v3.sub(s.r, place.of.r), place.aim, place.round);
    const pace = Math.max(0.05, paceOf(left, p.by.cruise, p.by.a / 2));
    const time = left / pace + (left > NEAR ? LAST * Math.log(Math.max(Math.E, (LAST * pace) / NEAR)) : 0) + SETTLE;
    const tick = s.tick + Math.round(time * TICKS_PER_SECOND);
    const target2 = w.craft(p.to, tick);
    const there = (target2 && placeOf(p, { r: s.r, q: place.q ?? s.q }, p.by.size, target2, ownOf(tick))) ?? place;
    const spin = target2 && place.q ? v3.cross(quat.rotate(target2.q, target2.w), there.aim) : v3.zero();
    const after: PlanState = { ...s, tick, r: v3.add(there.of.r, there.aim), v: v3.add(there.of.v, spin), q: there.q ?? s.q, w: v3.zero() };
    return having(after, p.by, v3.dist(s.v, place.of.v) + 2 * pace, time);
  },
  fly: (l) => new ClosesIn(l),
};

function isLopsided(caps: Capabilities): boolean {
  const [right, wrong, up, down, near, far] = caps.space!.held;
  return Math.min(right, wrong, near, far) < LOPSIDED * Math.min(up, down);
}

class ClosesIn {
  private readonly p: ClosingIn;
  private readonly ports: ReturnType<typeof watchPorts> | null;
  private readonly on = thrustersOn();
  private readonly patience: number;
  private begun: number | null = null;
  private pushing = false;
  /** Lying along its way it has its nose ahead, or its tail. */
  private ahead: 1 | -1 | null = null;
  private turned = false;

  constructor({ params, need }: Leg) {
    this.p = params as unknown as ClosingIn;
    this.ports = this.p.at.kind === 'port' ? watchPorts(this.p.at.pair) : null;
    this.patience = (PATIENT * need.time + SPARE) * TICKS_PER_SECOND;
  }

  step(view: PlanView, out: LegOutput): 'going' | 'done' {
    const { p } = this;
    const { state: s, caps, tick } = view;
    this.begun ??= tick;
    atRest(out);
    const target = view.craft(p.to);
    const look = this.ports?.(view) ?? null;
    if (target === null || target.body !== s.body || (this.ports !== null && look === null) || tick - this.begun > this.patience) return 'done';
    this.on(view, out);
    const place: Place = look ? { of: target, aim: before(look.berth, gateOf(look.berth, outside(target, caps.size))), round: keepOut(target, caps.size), q: null } : placeOf(p, s, caps.size, target, null)!;
    const at = v3.sub(s.r, place.of.r);
    const v = v3.sub(v3.sub(s.v, place.of.v), v3.cross(look?.spin ?? v3.zero(), at));
    const { aim, left } = wayRound(at, place.aim, place.round);
    if (left < THERE && v3.len(v) < (p.at.kind === 'behind' ? ALIKE : SLOW)) return 'done';
    const a = weakest(s, caps) / 2;
    const lies = left > LYING && isLopsided(caps);
    let way = v3.sub(aim, at);
    if (left < NEAR) slide(s, caps, toPlace(at, place.aim, v, NEAR_PACE, a), out);
    else {
      const pace = paceOf(left, p.by.cruise, a);
      const missing = toPoint(s, place.of, p.mu, aim, pace);
      const band = Math.max(BAND, BAND_SHARE * pace);
      this.pushing = v3.len(missing) > (this.pushing ? GOOD * band : band);
      const turns = lies && v3.len(missing) > (this.turned ? MUCH / 2 : MUCH);
      if (turns !== this.turned) this.ahead = null;
      this.turned = turns;
      if (turns) way = missing;
      const nose = quat.rotate(s.q, v3.unitY());
      if (this.pushing) slide(s, caps, turns ? v3.scale(nose, v3.dot(missing, nose)) : missing, out);
    }
    this.face(s, caps, lies, way, look, out);
    return 'going';
  }

  private face(s: PlanState, caps: Capabilities, lies: boolean, way: Vec3, look: Look | null, out: LegOutput): void {
    if (lies) {
      const nose = quat.rotate(s.q, v3.unitY());
      this.ahead ??= v3.dot(nose, way) >= 0 ? 1 : -1;
      const along = v3.scale(way, this.ahead);
      if (v3.angle(nose, along) > POINTED || v3.len(s.w) > STILL) turnTo(s, caps, quat.mul(quat.fromTo(nose, v3.normalize(along)), s.q), v3.zero(), out);
    } else if (look) turnTo(s, caps, look.berth.q, look.spin, out);
    else if (v3.len(s.w) > STILL) turnTo(s, caps, s.q, v3.zero(), out);
  }
}

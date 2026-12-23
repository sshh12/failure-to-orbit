/**
 * The Armed tier's wake-ups as EVENTS (an Armed member costs nothing per tick).
 *
 * An Armed member is on its conic and is not in the step loop. What takes it out of the tier is scheduled:
 *
 *  - the events of its conic (the air, the ground, the terrain gate, the island's hand-over when it is the
 *    anchor), computed once on the conic and again only when the conic changes: a heap by tick;
 *  - another member inside its armed margin (`armedMarginBase + armedClosingTime x closing speed`, between
 *    the bounding spheres). THE RULE IS THE SWEPT TEST OF 6.2, UNCHANGED: the condition is evaluated on the
 *    states of a test tick (every `claim.armedTestInterval`), and a member wakes at the first test tick at
 *    which it holds. What is scheduled is WHICH test ticks need the evaluation: a pair is examined at a tick
 *    only when a bound on its relative motion cannot exclude the condition there, so the result is that of
 *    testing every pair at every test tick, to the tick.
 *
 * The bound (`safeTime`). Two points on conics about one body, both at radii >= rMin, at range u: their
 * relative acceleration is at most k u with k = `K_TIDAL` mu / rMin^3 (the gravity gradient along the chord
 * while u < 0.78 rMin, the sum of the two accelerations beyond). So u'' >= -k u, and by comparison with
 * x'' = -k x from the same range and range rate, u >= x while x > 0; the relative speed grows by at most
 * k U t with U the largest range in the interval. The condition needs
 * u - radii - base - closingTime x speed < 0, which cannot hold while the same expression on the bounds is
 * positive. A member that is integrated has no conic: it is represented by the conic of its state (a
 * "ghost") with a slack, and its measured deviation from the ghost is compared with the slack at every
 * test tick; beyond it the ghost is made again and the member is screened again.
 *
 * Pairs are found by a sweep over all free members at intervals of about half a radian of the tidal
 * frequency (minutes): in a field rotating with one member's angular velocity, co-orbiting members are
 * slow, each gets a reach radius, and only pairs whose reach spheres touch (a hash grid) are examined at
 * all. A member whose conic changes between two sweeps is screened against the others once.
 *
 * NOTHING HERE IS ISLAND STATE, AND NOTHING HERE MAY DECIDE AN ANSWER (hand-off 1.5, invariant 1).
 * The schedule is derived, it is made anew at a decode, and an island that was decoded and the
 * island that never was hold different ones for the same members. They answer alike because every answer is
 * THE RULE's, a function of what `encode` writes: a member leaves the tier at the event of its conic, and at
 * the first test tick, the island's own included, at which the condition holds on the states of that tick (in
 * a rails advance: on the conics, with the attitudes of its start). What differs between two schedules is only
 * which pairs are looked at when. For that to be so the schedule holds NOTHING FROM BEFORE THE ISLAND'S TICK:
 *  - the conic part is what `conicChanged` makes of a member's conic and event whenever it is asked (the gate
 *    crossing is a closed form of the conic: the same instant from any tick before it);
 *  - the pair part (the tick of the next sweep, the pairs to look at) is run up to the island's tick by every
 *    pass at a test tick and by every rails advance, and is VOID when the tier is empty: the advances of an
 *    empty tier do not run it, and a sweep tick left standing would be found in the past by the next member to
 *    arm between two test ticks (the fault of that request: the advance then looked for pairs on conics run
 *    BACKWARD, found one, and did not move);
 *  - where several events stand at one tick they are taken in slot order, never in the order they were scheduled.
 * `ArmedTier.audit` is the assertion mode that holds the schedule to this in the tests, against the rule
 * evaluated on every pair at every test tick.
 */
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { floorAltitude } from '../bodies/shape';
import { ceilTick, TICKS_PER_SECOND, utOfTick } from '../clock';
import type { Orbit } from '../orbit/kepler';
import { structureOf } from '../vessel';
import { comStateOf } from './frames';
import { armedEvent, gateCrossing } from './conics';
import { pathNeedsGround } from './ground';
import { nearNow } from './pairs';
import { comBci } from './reference';
import type { IslandImpl } from './island';
import { fresh, wake, type Rec } from './members';
import { orbitOf, railsStateAt } from './rails';

/** Relative acceleration of two points at radii >= rMin and range u about a body: at most K_TIDAL mu / rMin^3 u. */
export const K_TIDAL = 2.6;
/** A bound of `safeTime` reaches this phase of the tidal frequency at most, rad (k t^2 <= 0.49). */
export const SAFE_PHASE = 0.7;
/** Interval between two sweeps as a phase of the tidal frequency at the lowest member, rad. */
export const SWEEP_PHASE = 0.5;
/** Longest interval between two sweeps, s. */
export const SWEEP_MAX_INTERVAL = 86_400;
/** Largest angular rate of the sweep's rotating field as a share of the tidal frequency (a circular orbit turns at 0.62 of it, a periapsis at up to 0.88). */
export const SWEEP_FIELD_SHARE = 0.9;
/** Slack of a ghost conic as a share of the member's distance to the nearest armed margin, and its floor, m. */
export const GHOST_SLACK_SHARE = 0.25;
export const GHOST_SLACK_MIN = 0.5;
/** Body rate an attended member may gain before its model is made again, rad/s. */
export const MODEL_RATE_ALLOWANCE = 1;
/** Above this many free members a sweep finds its pairs through the hash grid. */
export const SWEEP_GRID_MIN = 48;
/** The look-ahead of a rails advance wakes this much early, m (it predicts with the attitudes of the advance's start). */
export const AHEAD_MARGIN = 1e-3;

/** What the schedule knows of a free member: the conic its bounds are made on and the allowances around it. */
export interface ArmedModel {
  /** Conic of the centre of mass: the member's own, or the ghost of an integrated member. */
  orbit: Orbit;
  ghost: boolean;
  /** Measured deviation of the centre of mass from the ghost that the bounds allow for, m and m/s (0 on the member's own conic). */
  slackR: number;
  slackV: number;
  /** Allowance between the origin and the centre of mass, with the slack: m and m/s. */
  eR: number;
  eV: number;
  radius: number;
  comLen: number;
  /** Body rate up to which `eV` holds, rad/s. */
  wLimit: number;
  /** The conic stays at or above this radius until tick `until`. */
  rMin: number;
  until: number;
}

interface Ev {
  tick: number;
  n: number;
  a: Rec;
  sa: number;
  b: Rec | null;
  sb: number;
  ut: number;
  kind: 'atmosphere' | 'impact' | 'wake';
}

/** A binary heap of events by tick (ties in the order they were pushed). */
class TickHeap {
  private readonly items: Ev[] = [];
  private pushed = 0;

  get size(): number {
    return this.items.length;
  }

  clear(): void {
    this.items.length = 0;
  }

  peek(): Ev {
    return this.items[0]!;
  }

  /** Every entry, in no order (the audit reads them). */
  each(fn: (e: Ev) => void): void {
    for (const e of this.items) fn(e);
  }

  push(tick: number, a: Rec, sa: number, b: Rec | null = null, sb = 0, ut = 0, kind: Ev['kind'] = 'wake'): void {
    this.put({ tick, n: 0, a, sa, b, sb, ut, kind });
  }

  /** Put an entry in (one that was taken out goes back behind the entries of its tick). */
  put(e: Ev): void {
    e.n = this.pushed++;
    const h = this.items;
    let i = h.length;
    h.push(e);
    while (i > 0) {
      const p = (i - 1) >> 1;
      const q = h[p]!;
      if (q.tick < e.tick || (q.tick === e.tick && q.n < e.n)) break;
      h[i] = q;
      i = p;
    }
    h[i] = e;
  }

  pop(): Ev {
    const h = this.items;
    const top = h[0]!;
    const last = h.pop()!;
    const n = h.length;
    if (n > 0) {
      let i = 0;
      for (;;) {
        let c = 2 * i + 1;
        if (c >= n) break;
        const r = c + 1;
        if (r < n && (h[r]!.tick < h[c]!.tick || (h[r]!.tick === h[c]!.tick && h[r]!.n < h[c]!.n))) c = r;
        const x = h[c]!;
        if (last.tick < x.tick || (last.tick === x.tick && last.n < x.n)) break;
        h[i] = x;
        i = c;
      }
      h[i] = last;
    }
    return top;
  }
}

/**
 * The longest time (s, at most `cap`) over which the armed-margin condition of a pair cannot hold: `rho` the
 * range of the centres of mass, `s0` their relative speed, `c0` the closing speed (positive = approaching),
 * `k` the tidal constant of the pair, `rm` the radii, the base margin and the position allowances, `tc` the
 * closing time of the margin, `eV` the velocity allowances. 0 = it cannot be excluded now.
 */
export function safeTime(rho: number, s0: number, c0: number, k: number, rm: number, tc: number, eV: number, cap: number): number {
  const omega = Math.sqrt(k);
  const g = (tau: number): number => {
    const th = omega * tau;
    const x = rho * Math.cos(th) - (c0 / omega) * Math.sin(th);
    const U = (rho + s0 * tau) / (1 - 0.5 * k * tau * tau);
    return Math.min(rho, x) - rm - tc * (s0 + k * U * tau + eV);
  };
  if (!(cap > 0) || !(g(0) > 0)) return 0;
  const top = Math.min(cap, SAFE_PHASE / omega);
  if (g(top) > 0) return top;
  let lo = 0;
  let hi = top;
  for (let i = 0; i < 12; i++) {
    const mid = 0.5 * (lo + hi);
    if (g(mid) > 0) lo = mid;
    else hi = mid;
  }
  return lo;
}

/** The armed-margin condition on two origin states: the expression of the test, for states that are not the members' own. */
export function insideMargin(pr: Vec3, pv: Vec3, pRadius: number, qr: Vec3, qv: Vec3, qRadius: number, base: number, closingTime: number, extra: number): boolean {
  const dx = qr.x - pr.x;
  const dy = qr.y - pr.y;
  const dz = qr.z - pr.z;
  const range = Math.sqrt(dx * dx + dy * dy + dz * dz);
  const gap = range - pRadius - qRadius;
  let margin = base + extra;
  if (gap >= margin && range > 0) {
    const closing = -((qv.x - pv.x) * dx + (qv.y - pv.y) * dy + (qv.z - pv.z) * dz) / range;
    if (closing > 0) margin += closingTime * closing;
  }
  return gap < margin;
}

/** Thrown in the assertion mode (`ArmedTier.audit`): the schedule did not answer as the rule does, or holds what it may not. */
export class ArmedAuditError extends Error {
  constructor(detail: string) {
    super(`armed tier audit: ${detail}`);
    this.name = 'ArmedAuditError';
  }
}

export class ArmedTier {
  /** The Armed members, in no order (`Rec.armedAt` is a member's place). */
  readonly armed: Rec[] = [];
  private readonly conic = new TickHeap();
  private readonly hard = new TickHeap();
  private readonly prox = new TickHeap();
  /** Tick of the next sweep; -1 = every pair bound is void: sweep at the next test tick. */
  private sweepTick = -1;
  /** Pairs found inside their margin in the pass under way (a, b, a, b, ...): applied when the pass is done. */
  private readonly near: Rec[] = [];
  private readonly sa = { r: v3.zero(), v: v3.zero() };
  private readonly sb = { r: v3.zero(), v: v3.zero() };

  constructor(private readonly island: IslandImpl) {}

  get count(): number {
    return this.armed.length;
  }

  /** Ticks between two tests of the armed margin (the rules' interval, a whole number of control ticks). */
  get testTicks(): number {
    return this.island.armedTestTicks;
  }

  private nextTest(after: number): number {
    const t = this.testTicks;
    return (Math.floor(after / t) + 1) * t;
  }

  /** How many Armed members are on a conic that comes within reach of the ground of the island's body (the island holds the body for them). */
  needing = 0;

  reset(): void {
    for (const rec of this.armed) {
      rec.armedAt = -1;
      rec.groundPath = false;
    }
    this.needing = 0;
    this.armed.length = 0;
    this.conic.clear();
    this.hard.clear();
    this.prox.clear();
    this.sweepTick = -1;
  }

  /** Every pair bound is void (the island changed body; the members were listed again). */
  stale(): void {
    this.sweepTick = -1;
    this.prox.clear();
  }

  /** The members' own states were placed in another frame: they are evaluated again when read. */
  staleStates(): void {
    for (const rec of this.armed) rec.stateTick = -1;
  }

  /** A member became Armed at the island's tick (its state is current). */
  add(rec: Rec): void {
    const isl = this.island;
    rec.armedAt = this.armed.length;
    this.armed.push(rec);
    rec.serial++;
    rec.model = this.makeModel(rec, rec.orbit!, false, isl.tick, 0);
    this.conicChanged(rec);
    if (this.sweepTick < 0) return;
    // Screened once against the others: the first test tick at which each pair must be looked at.
    for (const c of this.armed) if (c !== rec) this.examine(rec, c, isl.tick, false);
    for (const m of isl.active) if (m.vessel.hold === null && this.modelHolds(m, isl.tick)) this.examine(rec, m, isl.tick, false);
  }

  remove(rec: Rec): void {
    const i = rec.armedAt;
    if (i < 0) return;
    const last = this.armed.pop()!;
    if (last !== rec) {
      this.armed[i] = last;
      last.armedAt = i;
    }
    rec.armedAt = -1;
    rec.serial++;
    rec.evSerial++;
    rec.model = null;
    if (rec.groundPath) {
      rec.groundPath = false;
      this.needing--;
    }
    // The last Armed member is gone: every pair bound is void, as in an island that was just decoded. (A sweep
    // tick kept from before would be passed unseen by the rails advances of an empty tier, and the next member
    // to arm between two test ticks would be looked for at ticks the island has left: request island-core-11.)
    if (this.armed.length === 0) this.stale();
  }

  /** The conic of an Armed member, or its next event, changed: its wake-up is scheduled again. */
  conicChanged(rec: Rec): void {
    const isl = this.island;
    rec.evSerial++;
    rec.gateUt = gateCrossing(isl, rec);
    const needs = pathNeedsGround(isl, rec);
    if (needs !== rec.groundPath) {
      rec.groundPath = needs;
      this.needing += needs ? 1 : -1;
    }
    let wake = Infinity;
    const ev = rec.railsEvent;
    if (ev) {
      wake = ceilTick(ev.ut) - 1;
      if (ev.kind === 'atmosphere' || ev.kind === 'impact') this.hard.push(ceilTick(ev.ut), rec, rec.evSerial, null, 0, ev.ut, ev.kind);
    }
    if (rec.gateUt !== null) {
      wake = Math.min(wake, ceilTick(rec.gateUt) - 1);
      this.hard.push(ceilTick(rec.gateUt), rec, rec.evSerial, null, 0, rec.gateUt, 'wake');
    }
    if (wake < Infinity) this.conic.push(Math.max(wake, isl.tick), rec, rec.evSerial);
  }

  /** The earliest event of an Armed member at which a rails advance must land: the air, the ground, the terrain gate. */
  nextHard(): { tick: number; ut: number; kind: 'atmosphere' | 'impact' | 'wake'; vesselId: string } | null {
    if (this.audit && this.armed.length > 0) this.auditConics();
    const h = this.hard;
    const stands = (e: Ev): boolean => e.a.armedAt >= 0 && e.sa === e.a.evSerial;
    while (h.size > 0 && !stands(h.peek())) h.pop();
    if (h.size === 0) return null;
    // Of the events of the earliest tick: the earliest instant, then the lowest slot, then the conic's own event
    // before the gate. The order they were scheduled in (a member's history, the slot order of a decode) says nothing.
    let best = h.pop();
    const same: Ev[] = [best];
    while (h.size > 0 && h.peek().tick === best.tick) {
      const e = h.pop();
      if (!stands(e)) continue;
      same.push(e);
      if (e.ut < best.ut || (e.ut === best.ut && (e.a.slot < best.a.slot || (e.a.slot === best.a.slot && e.kind < best.kind)))) best = e;
    }
    for (const e of same) h.put(e);
    return { tick: best.tick, ut: best.ut, kind: best.kind, vesselId: best.a.vessel.id };
  }

  /** The conic events of the step that begins at `tick` and ends at `utNew`, members in slot order. */
  wakeDue(tick: number, utNew: number): void {
    const h = this.conic;
    if (h.size === 0 || h.peek().tick > tick) return;
    const due: Rec[] = [];
    while (h.size > 0 && h.peek().tick <= tick) {
      const e = h.pop();
      if (e.a.armedAt >= 0 && e.sa === e.a.evSerial) due.push(e.a);
    }
    due.sort((a, b) => a.slot - b.slot);
    for (const rec of due) armedEvent(this.island, rec, utNew, false);
  }

  // ------------------------------------------------------------------------------------------ models

  private makeModel(rec: Rec, orbit: Orbit, ghost: boolean, tick: number, slackR: number): ArmedModel {
    const isl = this.island;
    const v = rec.vessel;
    const comLen = v3.len(v.mp.com);
    const w = v3.len(v.w);
    const wLimit = rec.armedAt >= 0 ? w : w + MODEL_RATE_ALLOWANCE;
    const slackV = slackR / (2 * isl.deps.rules.claim.armedClosingTime);
    const m: ArmedModel = { orbit, ghost, slackR, slackV, eR: 1.05 * comLen + 0.5 + slackR, eV: wLimit * (1.05 * comLen + 0.5) + slackV, radius: structureOf(v).boundingRadius, comLen, wLimit, rMin: 0, until: 0 };
    this.bound(m, tick);
    return m;
  }

  /** The lowest radius the conic of a model reaches, and until which tick that holds (from its state at `tick`). */
  private bound(m: ArmedModel, tick: number): void {
    const isl = this.island;
    const o = m.orbit;
    const info = isl.frames.info(isl.bodyId);
    const fl = floorAltitude(info.def);
    const floorR = Math.max(0.5 * info.radius, fl === null ? 0.98 * info.radius : Math.min(0.98 * info.radius, info.radius + fl));
    const rp = o.conic.p / (1 + o.conic.e);
    const rNow = v3.len(railsStateAt(o, utOfTick(tick)).r);
    const low = Math.max(rp, floorR);
    if (low >= 0.5 * rNow) {
      // The conic's own periapsis, or the floor under which nothing is on a conic.
      m.rMin = Math.min(low, rNow);
      m.until = Infinity;
      return;
    }
    // Far above its periapsis: half the present radius, for as long as the fall to it takes at the speed it would have there.
    m.rMin = 0.5 * rNow;
    const speed = Math.sqrt(Math.max(0, o.mu * (2 / m.rMin - o.alpha)));
    m.until = tick + Math.floor(((0.5 * rNow) / Math.max(speed, 1e-9)) * TICKS_PER_SECOND);
  }

  /** True while the model of an active free member stands: its conic is the one the bounds were made on, or its measured deviation from the ghost is inside the slack. */
  private modelHolds(m: Rec, tick: number): boolean {
    const md = m.model;
    if (!md) return false;
    const v = m.vessel;
    if (v3.len(v.w) > md.wLimit || structureOf(v).boundingRadius !== md.radius || v3.len(v.mp.com) > 1.05 * md.comLen + 0.5) return false;
    if (!md.ghost) return md.orbit === m.orbit;
    if (m.orbit !== null) return false;
    const isl = this.island;
    const s = railsStateAt(md.orbit, utOfTick(tick));
    const c = comBci(isl, m, isl.ut);
    return v3.dist(s.r, c.r) <= md.slackR && v3.dist(s.v, c.v) <= md.slackV;
  }

  /** Make the model of an active free member again at `tick` and screen it against every Armed member. `test`: at a test tick, the condition is evaluated too. */
  private screenActive(m: Rec, tick: number, test: boolean): void {
    const isl = this.island;
    m.serial++;
    if (m.orbit !== null) m.model = this.makeModel(m, m.orbit, false, tick, 0);
    else {
      // A ghost: the conic of the state now, with a slack that is a share of the distance to the nearest margin.
      const claim = isl.deps.rules.claim;
      const c = comStateOf(m.vessel);
      const radius = structureOf(m.vessel).boundingRadius;
      let d = Infinity;
      for (const a of this.armed) {
        fresh(isl, a);
        const o = comStateOf(a.vessel);
        d = Math.min(d, v3.dist(c.r, o.r) - radius - a.model!.radius - claim.armedMarginBase - claim.armedClosingTime * v3.dist(c.v, o.v));
      }
      const ut = utOfTick(tick);
      m.model = this.makeModel(m, orbitOf(isl.frames, isl.bodyId, comBci(isl, m, ut), ut), true, tick, Math.max(GHOST_SLACK_MIN, GHOST_SLACK_SHARE * d));
    }
    for (const a of this.armed) this.examine(m, a, tick, test);
  }

  // ----------------------------------------------------------------------------------------- pairs

  /** Centre-of-mass state of a member at `tick` for a pair's difference: the member's own state at the island's tick (the island's frame), its model's conic ahead of it (BCI). */
  private comState(rec: Rec, tick: number, out: { r: Vec3; v: Vec3 }): void {
    const isl = this.island;
    if (tick === isl.tick) {
      if (rec.armedAt >= 0) fresh(isl, rec);
      const s = comStateOf(rec.vessel);
      out.r = s.r;
      out.v = s.v;
    } else {
      const s = railsStateAt(rec.model!.orbit, utOfTick(tick));
      out.r = s.r;
      out.v = s.v;
    }
  }

  /** The condition ahead of the island's tick, on the origins the conics and the attitudes of now give. */
  private nearAhead(a: Rec, b: Rec): boolean {
    const claim = this.island.deps.rules.claim;
    const origin = (rec: Rec, s: { r: Vec3; v: Vec3 }): { r: Vec3; v: Vec3 } => {
      const v = rec.vessel;
      return { r: v3.sub(s.r, quat.rotate(v.q, v.mp.com)), v: v3.sub(s.v, quat.rotate(v.q, v3.cross(v.w, v.mp.com))) };
    };
    const p = origin(a, this.sa);
    const q = origin(b, this.sb);
    return insideMargin(p.r, p.v, a.model!.radius, q.r, q.v, b.model!.radius, claim.armedMarginBase, claim.armedClosingTime, AHEAD_MARGIN);
  }

  /**
   * Look at a pair with an Armed member at `tick`: with `test` the condition is evaluated (a pair inside its
   * margin is noted for the end of the pass); else, and when it does not hold, the first test tick at which
   * it could is scheduled, unless the next sweep comes first.
   */
  private examine(a: Rec, b: Rec, tick: number, test: boolean): void {
    const isl = this.island;
    const ma = a.model;
    const mb = b.model;
    if (!ma || !mb || (a.armedAt < 0 && b.armedAt < 0)) return;
    this.comState(a, tick, this.sa);
    this.comState(b, tick, this.sb);
    if (test) {
      isl.counters.armedTests++;
      if (tick === isl.tick ? nearNow(isl, a, b) : this.nearAhead(a, b)) {
        this.near.push(a, b);
        return;
      }
    }
    const claim = isl.deps.rules.claim;
    const dr = v3.sub(this.sb.r, this.sa.r);
    const dv = v3.sub(this.sb.v, this.sa.v);
    const rho = v3.len(dr);
    const s0 = v3.len(dv);
    const c0 = rho > 0 ? -v3.dot(dr, dv) / rho : s0;
    const rMin = Math.min(ma.rMin, mb.rMin);
    const k = (K_TIDAL * ma.orbit.mu) / (rMin * rMin * rMin);
    let cap = Math.min(ma.until - tick, mb.until - tick) / TICKS_PER_SECOND;
    if (this.sweepTick >= 0) cap = Math.min(cap, (this.sweepTick - tick) / TICKS_PER_SECOND);
    const tau = safeTime(rho, s0, c0, k, ma.radius + mb.radius + claim.armedMarginBase + ma.eR + mb.eR, claim.armedClosingTime, ma.eV + mb.eV, cap);
    const next = this.nextTest(tick + Math.floor(tau * TICKS_PER_SECOND));
    if (this.sweepTick >= 0 && next >= this.sweepTick) return;
    this.prox.push(next, a, a.serial, b, b.serial);
  }

  /**
   * The sweep at `tick` (a test tick): every free member's model is made again, and every pair with an Armed
   * member that a bound over the interval to the next sweep cannot exclude is examined. `now`: at the
   * island's tick (integrated members get ghosts); else ahead of it, in a rails advance, where every free
   * member is on its conic.
   */
  private sweep(tick: number, now: boolean): void {
    const isl = this.island;
    isl.counters.armedSweeps++;
    this.prox.clear();
    const claim = isl.deps.rules.claim;
    const ut = utOfTick(tick);
    const members: Rec[] = [];
    for (const rec of this.armed) {
      this.bound(rec.model!, tick);
      members.push(rec);
    }
    this.sweepTick = tick + this.testTicks;
    for (const m of isl.active) {
      if (m.vessel.hold !== null) {
        if (m.model) {
          m.model = null;
          m.serial++;
        }
        continue;
      }
      m.serial++;
      if (m.orbit !== null) m.model = this.makeModel(m, m.orbit, false, tick, 0);
      else if (now) m.model = this.makeModel(m, orbitOf(isl.frames, isl.bodyId, comBci(isl, m, ut), ut), true, tick, GHOST_SLACK_MIN);
      else continue;
      members.push(m);
    }
    const n = members.length;
    // The interval to the next sweep: half a radian of the tidal frequency at the lowest member, inside every model's validity.
    let rMin = Infinity;
    let until = Infinity;
    for (const m of members) {
      rMin = Math.min(rMin, m.model!.rMin);
      until = Math.min(until, m.model!.until);
    }
    const mu = isl.frames.info(isl.bodyId).mu;
    const omega = Math.sqrt((K_TIDAL * mu) / (rMin * rMin * rMin));
    const seconds = Math.min(SWEEP_PHASE / omega, (until - tick) / TICKS_PER_SECOND, SWEEP_MAX_INTERVAL);
    const t = this.testTicks;
    this.sweepTick = tick + Math.max(t, Math.floor((seconds * TICKS_PER_SECOND) / t) * t);
    if (n < 2) return;
    // States of the centres of mass about the body, and each member's speed in a field that turns with the first member.
    const px = new Float64Array(n);
    const py = new Float64Array(n);
    const pz = new Float64Array(n);
    const reach = new Float64Array(n);
    const dt = (this.sweepTick - tick) / TICKS_PER_SECOND;
    const theta = omega * dt;
    const tc = claim.armedClosingTime;
    const beta = Math.sin(theta) / omega + tc * (1 + (theta * theta) / (1 - 0.5 * theta * theta));
    let field = v3.zero();
    let kappa = 1;
    let mean = 0;
    for (let i = 0; i < n; i++) {
      const m = members[i]!;
      const s = now ? comBci(isl, m, ut) : railsStateAt(m.model!.orbit, ut);
      if (i === 0) {
        field = v3.scale(v3.cross(s.r, s.v), 1 / v3.lenSq(s.r));
        const rate = v3.len(field);
        if (rate > SWEEP_FIELD_SHARE * omega) field = v3.scale(field, (SWEEP_FIELD_SHARE * omega) / rate);
        kappa = Math.cos(theta) - (tc * omega * theta) / (1 - 0.5 * theta * theta) - v3.len(field) * beta;
      }
      px[i] = s.r.x;
      py[i] = s.r.y;
      pz[i] = s.r.z;
      const md = m.model!;
      // Outside the sum of two reaches a pair cannot meet its margin before the next sweep.
      reach[i] = (md.radius + 0.5 * claim.armedMarginBase + md.eR + tc * md.eV + beta * v3.len(v3.sub(s.v, v3.cross(field, s.r)))) / kappa;
      mean += reach[i]! / n;
    }
    const pair = (i: number, j: number): void => {
      const a = members[i]!;
      const b = members[j]!;
      if (a.armedAt < 0 && b.armedAt < 0) return;
      const dx = px[j]! - px[i]!;
      const dy = py[j]! - py[i]!;
      const dz = pz[j]! - pz[i]!;
      const sum = reach[i]! + reach[j]!;
      if (dx * dx + dy * dy + dz * dz < sum * sum) this.examine(a, b, tick, true);
    };
    if (n < SWEEP_GRID_MIN) {
      for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) pair(i, j);
      return;
    }
    // A hash grid of twice the cut reach: two members under the cut can only touch from adjacent cells; the rest are paired with everybody.
    const cut = 2 * mean;
    const cell = 2 * cut;
    const SPAN = 1 << 16;
    const grid = new Map<number, number[]>();
    const wide: number[] = [];
    const cx = new Int32Array(n);
    const cy = new Int32Array(n);
    const cz = new Int32Array(n);
    const key = (x: number, y: number, z: number): number => (x + SPAN) + (y + SPAN) * (2 * SPAN) + (z + SPAN) * (2 * SPAN) * (2 * SPAN);
    for (let i = 0; i < n; i++) {
      const x = Math.floor((px[i]! - px[0]!) / cell);
      const y = Math.floor((py[i]! - py[0]!) / cell);
      const z = Math.floor((pz[i]! - pz[0]!) / cell);
      if (!(reach[i]! <= cut) || Math.abs(x) >= SPAN - 1 || Math.abs(y) >= SPAN - 1 || Math.abs(z) >= SPAN - 1) {
        wide.push(i);
        cx[i] = SPAN;
        continue;
      }
      cx[i] = x;
      cy[i] = y;
      cz[i] = z;
      const kk = key(x, y, z);
      const list = grid.get(kk);
      if (list) list.push(i);
      else grid.set(kk, [i]);
    }
    for (let i = 0; i < n; i++) {
      if (cx[i] === SPAN) continue;
      for (let ax = -1; ax <= 1; ax++) {
        for (let ay = -1; ay <= 1; ay++) {
          for (let az = -1; az <= 1; az++) {
            const list = grid.get(key(cx[i]! + ax, cy[i]! + ay, cz[i]! + az));
            if (list) for (const j of list) if (j > i) pair(i, j);
          }
        }
      }
    }
    for (const i of wide) for (let j = 0; j < n; j++) if (j !== i && (cx[j] !== SPAN || j > i)) pair(Math.min(i, j), Math.max(i, j));
  }

  private applyNear(): void {
    const near = this.near;
    for (const rec of near) rec.nearOther = true;
    for (const rec of near) if (rec.armedAt >= 0) wake(this.island, rec);
    near.length = 0;
  }

  /**
   * The armed margins at a test tick, at the island's tick: the pairs that are due are tested on the members'
   * states, and a member inside a margin leaves the tier (both members of the pair are flagged).
   */
  proximity(tick: number): void {
    if (this.armed.length === 0) {
      if (this.prox.size > 0) this.prox.clear();
      this.sweepTick = -1;
      return;
    }
    const isl = this.island;
    if (this.audit) this.auditConics();
    this.near.length = 0;
    if (this.sweepTick < 0 || tick >= this.sweepTick) this.sweep(tick, true);
    else {
      for (const m of isl.active) {
        if (m.vessel.hold !== null) {
          if (m.model) {
            m.model = null;
            m.serial++;
          }
        } else if (!this.modelHolds(m, tick)) this.screenActive(m, tick, true);
      }
      const h = this.prox;
      while (h.size > 0 && h.peek().tick <= tick) {
        const e = h.pop();
        if (e.sa === e.a.serial && e.sb === e.b!.serial) this.examine(e.a, e.b!, tick, true);
      }
    }
    this.applyNear();
    if (this.audit) this.auditNow();
  }

  // ------------------------------------------------------------------------------------------- audit

  /**
   * THE ASSERTION MODE OF THE TESTS (`auditArmedTier` of ./index.ts). With it on, every
   * answer of the schedule is compared with THE RULE ITSELF, evaluated on what `encode` writes of the members
   * (their conics, events, attitudes, structure), and the schedule is looked through for anything it may not
   * hold; a difference throws `ArmedAuditError`. An island that was never encoded and the island decoded from
   * its bytes both pass it, and so give one answer: the rule's.
   *  - The conic part: every Armed member's gate crossing, ground need and scheduled events are what
   *    `conicChanged` makes of its conic and its event at the island's tick, whenever it was scheduled.
   *  - The pair part holds nothing at or before the island's tick when a rails advance begins.
   *  - A rails advance passed no test tick at which a pair with an Armed member is inside its margin (every
   *    pair, at every test tick from the island's to the landing).
   *  - After the pass at a test tick no member that is still Armed is inside the margin of a free member.
   * It costs every pair at every test tick: off outside tests.
   */
  audit = false;

  private broken(what: string): never {
    throw new ArmedAuditError(`island ${this.island.id} at tick ${this.island.tick}: ${what}`);
  }

  private auditConics(): void {
    const isl = this.island;
    const now = isl.tick;
    const conic = new Map<Rec, number[]>();
    this.conic.each((e) => {
      if (e.a.armedAt < 0 || e.sa !== e.a.evSerial) return;
      const list = conic.get(e.a);
      if (list) list.push(e.tick);
      else conic.set(e.a, [e.tick]);
    });
    const hard = new Map<Rec, string[]>();
    this.hard.each((e) => {
      if (e.a.armedAt < 0 || e.sa !== e.a.evSerial) return;
      const line = `${e.kind} at tick ${e.tick} (${e.ut})`;
      const list = hard.get(e.a);
      if (list) list.push(line);
      else hard.set(e.a, [line]);
    });
    let needing = 0;
    for (const rec of this.armed) {
      const id = rec.vessel.id;
      if (rec.orbit === null || rec.model === null || rec.model.orbit !== rec.orbit || rec.model.ghost) this.broken(`"${id}" is Armed without the model of its own conic`);
      const gate = gateCrossing(isl, rec);
      if (gate !== rec.gateUt) this.broken(`"${id}" comes down to the terrain gate at ${String(gate)}, the schedule holds ${String(rec.gateUt)}`);
      const needs = pathNeedsGround(isl, rec);
      if (needs !== rec.groundPath) this.broken(`"${id}" ${needs ? 'needs' : 'does not need'} the ground of the body, the schedule says otherwise`);
      if (needs) needing++;
      let wake = Infinity;
      const want: string[] = [];
      const ev = rec.railsEvent;
      if (ev) {
        wake = ceilTick(ev.ut) - 1;
        if (ev.kind === 'atmosphere' || ev.kind === 'impact') want.push(`${ev.kind} at tick ${ceilTick(ev.ut)} (${ev.ut})`);
      }
      if (gate !== null) {
        wake = Math.min(wake, ceilTick(gate) - 1);
        want.push(`wake at tick ${ceilTick(gate)} (${gate})`);
      }
      const have = conic.get(rec) ?? [];
      // (An event that is due stands at the tick it was scheduled at, or at any tick up to the island's: it is taken by the next step either way.)
      if (wake === Infinity ? have.length !== 0 : have.length !== 1 || Math.max(have[0]!, now) !== Math.max(wake, now)) this.broken(`"${id}" leaves its conic in the step from tick ${wake}, the schedule holds [${have.join(', ')}]`);
      const got = (hard.get(rec) ?? []).sort().join('; ');
      if (got !== want.sort().join('; ')) this.broken(`the events of "${id}" at which a rails advance lands are [${want.join('; ')}], the schedule holds [${got}]`);
    }
    if (needing !== this.needing) this.broken(`${needing} Armed members need the ground of the body, the schedule counts ${this.needing}`);
  }

  private auditPairs(): void {
    const now = this.island.tick;
    if (this.sweepTick >= 0 && this.sweepTick <= now) this.broken(`the next sweep stands at tick ${this.sweepTick}, at or before the island's`);
    this.prox.each((e) => {
      if (e.sa === e.a.serial && e.sb === e.b!.serial && e.tick <= now) this.broken(`the pair "${e.a.vessel.id}", "${e.b!.vessel.id}" is to be looked at at tick ${e.tick}, at or before the island's`);
    });
  }

  /** The rule on one pair at a test tick: on the members' states at the island's tick, ahead of it on their conics with the attitudes of now (what a rails advance predicts with). */
  private ruleAt(a: Rec, b: Rec, tick: number): boolean {
    const isl = this.island;
    if (tick === isl.tick) return nearNow(isl, a, b);
    const claim = isl.deps.rules.claim;
    const ut = utOfTick(tick);
    const origin = (rec: Rec): { r: Vec3; v: Vec3 } => {
      const s = railsStateAt(rec.orbit!, ut);
      const v = rec.vessel;
      return { r: v3.sub(s.r, quat.rotate(v.q, v.mp.com)), v: v3.sub(s.v, quat.rotate(v.q, v3.cross(v.w, v.mp.com))) };
    };
    const p = origin(a);
    const q = origin(b);
    return insideMargin(p.r, p.v, structureOf(a.vessel).boundingRadius, q.r, q.v, structureOf(b.vessel).boundingRadius, claim.armedMarginBase, claim.armedClosingTime, AHEAD_MARGIN);
  }

  /** A rails advance from `from` lands on `landing`: at no test tick before the landing is a pair with an Armed member inside its margin. */
  private auditAhead(from: number, landing: number): void {
    const isl = this.island;
    const t = this.testTicks;
    const armed = this.armed;
    for (let tick = Math.ceil(from / t) * t; tick < landing; tick += t) {
      for (let i = 0; i < armed.length; i++) {
        const a = armed[i]!;
        for (let j = i + 1; j < armed.length; j++) {
          if (this.ruleAt(a, armed[j]!, tick)) this.broken(`a rails advance lands on tick ${landing} past the test tick ${tick}, at which "${a.vessel.id}" and "${armed[j]!.vessel.id}" are inside their margin`);
        }
        for (const m of isl.active) {
          if (m.vessel.hold !== null || (tick !== from && m.orbit === null)) continue;
          if (this.ruleAt(a, m, tick)) this.broken(`a rails advance lands on tick ${landing} past the test tick ${tick}, at which "${a.vessel.id}" and "${m.vessel.id}" are inside their margin`);
        }
      }
    }
  }

  /** After the pass at a test tick: no member that is still Armed is inside the margin of another free member. */
  private auditNow(): void {
    const isl = this.island;
    for (const a of this.armed) {
      for (const b of this.armed) if (a.armedAt < b.armedAt && nearNow(isl, a, b)) this.broken(`"${a.vessel.id}" and "${b.vessel.id}" are inside their margin at this test tick and both still Armed`);
      for (const m of isl.active) if (m.vessel.hold === null && nearNow(isl, a, m)) this.broken(`"${a.vessel.id}" is inside the margin of "${m.vessel.id}" at this test tick and still Armed`);
    }
  }

  /**
   * A rails advance toward `to`: the schedule is run ahead of the island on the conics. Returns the tick the
   * advance must land on: `to`, or the first test tick at which a pair is inside its margin (the pass at the
   * landing wakes it), or the tick of an Armed anchor's hand-over. Nothing of any member's state is changed.
   */
  lookAhead(to: number): number {
    if (!this.audit) return this.ahead(to);
    const from = this.island.tick;
    if (this.armed.length > 0) {
      this.auditConics();
      this.auditPairs();
    }
    const landing = this.ahead(to);
    this.auditAhead(from, landing);
    return landing;
  }

  private ahead(to: number): number {
    const isl = this.island;
    if (this.armed.length === 0) return to;
    const from = isl.tick;
    const t = this.testTicks;
    this.near.length = 0;
    if (this.sweepTick < 0) {
      // Every pair bound is void: the first sweep is at the first test tick from here on, the island's own
      // included (there it evaluates the condition on the members' states of now).
      this.sweepTick = Math.ceil(from / t) * t;
    } else {
      // A free member whose model does not stand any more (it came since the last pass, went on a conic, was
      // turned) is screened against the Armed ones. AT A TEST TICK THE CONDITION IS EVALUATED TOO, as that
      // sweep would: a vessel put in at a test tick inside a margin, with nobody taking the margins after it,
      // stops the advance here, whether the schedule is as old as the island or was made a call ago.
      const test = from % t === 0;
      for (const m of isl.active) if (m.vessel.hold === null && !this.modelHolds(m, from)) this.screenActive(m, from, test);
      if (this.near.length > 0) return this.landOn(from);
    }
    for (;;) {
      const c = this.conic.size > 0 ? this.conic.peek().tick + 1 : Infinity;
      const x = this.prox.size > 0 ? this.prox.peek().tick : Infinity;
      const p = Math.min(x, this.sweepTick);
      if (Math.min(c, p) > to) return to;
      if (c <= p) {
        // The conic events of one tick in slot order (the order of a step: `wakeDue`), whatever order they were scheduled in.
        const due: Ev[] = [];
        while (this.conic.size > 0 && this.conic.peek().tick === c - 1) {
          const e = this.conic.pop();
          if (e.a.armedAt >= 0 && e.sa === e.a.evSerial) due.push(e);
        }
        due.sort((a, b) => a.a.slot - b.a.slot);
        for (let k = 0; k < due.length; k++) {
          if (armedEvent(isl, due[k]!.a, utOfTick(c), true)) continue;
          // It leaves the tier here: the advance lands, and the pass at the landing (`wakeDue`) takes it off its conic, and looks at the rest of this tick's events after it.
          for (let j = k; j < due.length; j++) this.conic.put(due[j]!);
          return Math.max(c, from);
        }
        continue;
      }
      if (this.sweepTick <= x) this.sweep(p, p === from);
      else {
        const e = this.prox.pop();
        if (e.sa !== e.a.serial || e.sb !== e.b!.serial) continue;
        this.examine(e.a, e.b!, p, true);
      }
      if (this.near.length > 0) return this.landOn(p);
    }
  }

  /** Pairs were found inside their margin at the test tick `p`: the advance lands there, and the pass at the landing looks at them on the members' own states. */
  private landOn(p: number): number {
    const near = this.near;
    for (let i = 0; i < near.length; i += 2) this.prox.push(p, near[i]!, near[i]!.serial, near[i + 1]!, near[i + 1]!.serial);
    near.length = 0;
    return p;
  }
}

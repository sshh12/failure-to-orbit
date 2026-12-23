/**
 * Pads and time: one timetable of tick intervals per pad, live, cohort
 * and window slots, THE VISIBLE LAUNCH QUEUE, the hold of an unflown seat, the stay cap, clearance and
 * safing, range safety and keep-out recovery. Every number is a `UniverseRules.pads` field; the pads and
 * their count are the site files'. No count and no rate is stated here.
 *
 * THE QUEUE (user decision of 2026-11-13). When every pad the vehicle's class may use is taken at the
 * requested time the request is neither refused nor moved to another clock: it WAITS. The session is told
 * its place and an honest estimate (`spawnQueued`), again whenever either changes, and the request ends
 * with `seatResult` or the session's cancel. A session has one spawn in flight. Order: a pad that frees
 * goes to the queue of ITS OWN class first, as the requests came, and to the next smaller class only when
 * that queue is empty: a heavy vehicle has nothing but the heavy pads, so a light request that came
 * earlier does not take one from it.
 *
 * THE ESTIMATE NEVER PROMISES LESS THAN WHAT IS BOOKED (lead decision F12 of 2026-12-01; it replaces D13;
 * review 1, finding 12). The tick at which the request would be seated, by the queue's own order, when every
 * launch ahead of it takes one planning cycle (`pads.meanCycle`) and every vehicle now on a pad is read so
 * (`padPlan`, `queuePlan`):
 *   INSIDE ITS PLANNING CYCLE (one `meanCycle` from its seat): the plan's quote, the end of that cycle, and no
 *     pad free sooner than a safing from now;
 *   PAST IT: THE END OF ITS BOOKED INTERVAL (the stay cap and the safing after it, with its extension once its
 *     engines run; the interval after it where that cuts the stay), which the timetable knows to the tick, and
 *     A REASON: the kind (`LaunchDelay`: 'padOccupied', 'stayExtended') and the seconds it adds.
 * An estimate may shrink freely. WHEN IT GROWS THE ENTRY IS TOLD WHY, and no quote is passed in silence: the
 * queue's timer fires when the time last told to an entry has come, and an entry whose plan is later than what
 * it was told is told again there, with the reason (`tellQueue`).
 *
 * THE HOLD (session.ts). A seated craft its session has NOT flown to is held for
 * `pads.reservationHold` of up-time from the seat; then it is rolled back to the hangar (no debris), the
 * pad is freed and the session is told (`padReleased`, 'rolledBack'). `maxStay` starts when the session
 * flies to the craft: 300 s of the pad's clock, one `stayExtension` while engines run, an up-time cap that
 * can only roll back.
 */
import type { LaunchDelay, PadClass, PadState } from '@/core/contracts/net';
import type { SpawnRequest, SpawnSlot } from '@/core/contracts/session';
import { padLimitsOf, padLocationOf } from '@/core/defs/sites';
import { isAssemblyId, launchedCraftId } from '@/sim/vessel';
import { upMsAtTick } from './clock';
import { cohortClock, planClock, wake } from './clockPlan';
import type { UniverseCore } from './core';
import { capAllowsLaunch, removeVessel, slotsUsed, sweep, sweepDue } from './expiry';
import { islandInput, stamp } from './islands';
import { TPS, ticksOf, type ClockRec, type PadRec, type PilotRec, type QueueEntry, type VehicleFacts, type VesselRec } from './records';
import { takeSeat } from './sessions';
import { joinWait, partyOf } from './solid';
import { timerKind } from './timers';
import { PadTimetable, intervalName, type PadInterval } from './timetable';

const DEG = Math.PI / 180;
const CLASS_ORDER: readonly PadClass[] = ['light', 'medium', 'heavy'];
const rank = (c: PadClass): number => CLASS_ORDER.indexOf(c);

export type SpawnAnswer =
  | { state: 'seated'; vesselId: string; clockId: string; siteId: string; padId: string }
  | { state: 'queued'; position: number; etaSeconds: number; padClass: PadClass; /** Why the estimate is longer than the plain plan (lead decision F12); null while it is the planned one. */ reason: LaunchDelay | null }
  | { state: 'refused'; reason: string; alternative: { site: string; pad: string; slot: SpawnSlot } | null };

/** The pads of every site of the library, from the site files (made once; `withdrawn` and the timetables are the state). */
export function padsOf(u: Pick<UniverseCore, 'pads' | 'defs' | 'rules' | 'touch'>): Map<string, PadRec> {
  if (u.pads.size > 0) return u.pads;
  for (const site of Object.values(u.defs.sites).sort((a, b) => (a.id < b.id ? -1 : 1))) {
    for (const pad of site.pads) {
      const limits = padLimitsOf(pad, u.rules);
      const where = padLocationOf(site, pad.id);
      const key = `${site.id}/${pad.id}`;
      u.pads.set(key, {
        key,
        siteId: site.id,
        padId: pad.id,
        bodyId: site.bodyId,
        class: pad.class,
        maxLiftoffMass: limits.maxLiftoffMass,
        maxDiameter: limits.maxDiameter,
        keepOutRadius: pad.keepOutRadius ?? u.rules.pads.keepOutRadius[pad.class],
        latitude: where.latDeg * DEG,
        longitude: where.lonDeg * DEG,
        altitude: typeof where.padElevation === 'number' ? where.padElevation : 0,
        timetable: new PadTimetable((interval) => u.touch('interval', `${key}@${intervalName(interval)}`)),
        withdrawn: false,
      });
    }
  }
  return u.pads;
}

/** The smallest pad class that takes a vehicle (9.3: mass and diameter limits are rules data, per class); null when none does. */
export function classOf(u: UniverseCore, facts: VehicleFacts): PadClass | null {
  for (const c of CLASS_ORDER) {
    const l = u.rules.pads.classLimits[c];
    if (facts.massKg <= l.maxLiftoffMass && facts.diameter <= l.maxDiameter) return c;
  }
  return null;
}

const fits = (pad: PadRec, facts: VehicleFacts): boolean => !pad.withdrawn && (facts.massKg <= pad.maxLiftoffMass && facts.diameter <= pad.maxDiameter);

/** The pads of a site a vehicle may use: its class and every larger one, the smallest class first, then by pad id. */
export function usablePads(u: UniverseCore, siteId: string, facts: VehicleFacts): PadRec[] {
  return [...padsOf(u).values()].filter((p) => p.siteId === siteId && fits(p, facts)).sort((a, b) => rank(a.class) - rank(b.class) || (a.padId < b.padId ? -1 : a.padId > b.padId ? 1 : 0));
}

const cycleTicks = (u: UniverseCore): number => ticksOf(u.rules.pads.meanCycle);

/** The clock of a slot: the live clock, the cohort clock of the bucket a tick falls in, or a named clock somebody is on; null when the slot does not exist. */
function clockOfSlot(u: UniverseCore, slot: SpawnSlot): ClockRec | null {
  if (slot.kind === 'live') return u.live;
  const t = u.rules.time;
  if (slot.kind === 'cohort') {
    const bucket = ticksOf(t.cohortBucket);
    const k = Math.round((slot.tick - u.liveTick()) / bucket);
    if (k < 0 || k * t.cohortBucket > t.cohortHorizon) return null;
    return cohortClock(u, k);
  }
  const clock = u.clockOf(slot.clockId) ?? null;
  if (!clock) return null;
  return clock.kind === 'live' || clock.kind === 'cohort' || clock.members.size > 0 ? clock : null;
}

/** True when a landed row stands inside the pad's keep-out radius (great-circle distance on the body's sphere). */
function insideKeepOut(u: UniverseCore, pad: PadRec, rec: VesselRec): boolean {
  if (!rec.landed || rec.bodyId !== pad.bodyId) return false;
  const c = Math.sin(rec.x) * Math.sin(pad.latitude) + Math.cos(rec.x) * Math.cos(pad.latitude) * Math.cos(rec.y - pad.longitude);
  return Math.acos(Math.max(-1, Math.min(1, c))) * u.system.body(pad.bodyId).radius <= pad.keepOutRadius;
}

/**
 * EVERYTHING AT REST INSIDE A KEEP-OUT, ATTENDED OR NOT (lead decision F15; review 1, finding 15: a landed
 * craft with its pilot aboard on a pad's centre was neither recovered nor a reason to close the pad, and a
 * launch was seated on it). The landed rows that stand on no pad of their own: the passive ones near any of
 * `pads` (`UniverseCore.resting`; those that carry a time of the range wherever they stand) AND THE LANDED
 * VESSELS OF THE ISLANDS, whoever is aboard, by id.
 */
function restingRows(u: UniverseCore, pads: Iterable<PadRec>): VesselRec[] {
  const near = new Set<string>(u.resting.timed);
  for (const pad of pads) for (const id of u.resting.around(pad.bodyId, pad.latitude, pad.longitude, pad.keepOutRadius)) near.add(id);
  const out: VesselRec[] = [];
  for (const id of near) {
    const rec = u.vessels.get(id);
    if (rec && rec.pad === null) out.push(rec);
  }
  // (By island and vessel id: who is told and recovered first does not follow the order things were made in.)
  for (const island of [...u.islands.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    if (island.dissolved) continue;
    for (const id of [...island.vessels].sort()) {
      const rec = u.vessels.get(id);
      // (A vehicle that has cleared its pad is at rest again when its island SAYS so, in a report after the clearance.)
      if (rec && rec.landed && rec.pad === null && (rec.clearedTick === null || rec.headTick > rec.clearedTick)) out.push(rec);
    }
  }
  return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** How long the pad's keep-out stays closed by what rests in it, ticks: until the range recovers the last of it (`restRecoveryTime` from when it came to rest), and a safing at least while anything is there; 0 when it is clear. */
function keepOutWait(u: UniverseCore, pad: PadRec, tick: number, resting: readonly VesselRec[] = restingRows(u, [pad])): number {
  const after = ticksOf(u.rules.pads.restRecoveryTime);
  let wait = 0;
  for (const rec of resting) {
    if (rec.headTick > tick || !insideKeepOut(u, pad, rec)) continue;
    const island = rec.islandId !== null ? u.islandRec(rec.islandId) : null;
    const rested = island ? (rec.restSinceTick === null ? 0 : island.tick - rec.restSinceTick) : tick - rec.headTick;
    wait = Math.max(wait, after - rested, ticksOf(u.rules.pads.safingTime));
  }
  return wait;
}

/** True when anything is at rest inside the pad's keep-out radius at `tick` (9.4: the pad is not free then: no spawn, not offered, the timetable waits). */
function keepOutBlocked(u: UniverseCore, pad: PadRec, tick: number): boolean {
  for (const rec of restingRows(u, [pad])) if (rec.headTick <= tick && insideKeepOut(u, pad, rec)) return true;
  return false;
}

/** A pad that has a slot free for the vehicle at `tick` on its timetable, the requested pad first; null when every one is taken. */
function freePad(u: UniverseCore, request: SpawnRequest, facts: VehicleFacts, tick: number): PadRec | null {
  const pads = usablePads(u, request.site, facts);
  const asked = pads.find((p) => p.padId === request.pad);
  const order = asked ? [asked, ...pads.filter((p) => p !== asked)] : pads;
  for (const pad of order) if (pad.timetable.isFree(tick, cycleTicks(u)) && !keepOutBlocked(u, pad, tick)) return pad;
  return null;
}

/**
 * The earliest cohort slot for a vehicle at a site (5.9): the first bucket inside the cohort horizon in
 * which a usable pad has a slot free at that cohort's tick NOW. Null when none is free inside the horizon:
 * the directory offers no slot beyond it.
 */
export function earliestCohortSlot(u: UniverseCore, siteId: string, facts: VehicleFacts): { k: number; tick: number; padId: string } | null {
  const t = u.rules.time;
  const bucket = ticksOf(t.cohortBucket);
  const live = u.liveTick();
  const buckets = Math.floor(t.cohortHorizon / t.cohortBucket) * 1;
  const pads = usablePads(u, siteId, facts);
  for (let k = 1; k <= buckets; k++) {
    const tick = live + k * bucket;
    for (const pad of pads) if (pad.timetable.isFree(tick, cycleTicks(u))) return { k, tick, padId: pad.padId };
  }
  return null;
}

/**
 * The tick at which the timetable PLANS a pad to have a slot free, for a clock that stands at `now`, and why
 * that is later than the plain plan: every quote of a wait is made with it (lead decision F12). Intervals that
 * lie ahead are as booked; an interval in safing ends where it says; a finished one where it ended. The vehicle
 * that stands on the pad:
 *   inside its planning cycle (`pads.meanCycle` from its seat): the end of that cycle, and no sooner than a
 *     safing from now;
 *   past it: THE END OF ITS BOOKED INTERVAL (never sooner than a safing from now), with the delay that adds
 *     over the plain plan: 'stayExtended' once its stay was extended, else 'padOccupied'.
 */
export function padPlan(u: UniverseCore, pad: PadRec, now: number, resting?: readonly VesselRec[]): { tick: number; delay: LaunchDelay | null } {
  const cycle = cycleTicks(u);
  const current = pad.timetable.at(now);
  if (!current) {
    // Nothing is booked, but something rests inside the keep-out (lead decision F15): the pad is free when the range has recovered it.
    const wait = keepOutWait(u, pad, now, resting);
    return { tick: pad.timetable.firstFree(now + wait, cycle), delay: wait > 0 ? { kind: 'padOccupied', seconds: wait / TPS } : null };
  }
  // A FINISHED interval is read by its end (review 1, finding 8): the ticks a rolled-back cohort seat used lie
  // ahead of the live clock; nothing stands there, and the pad is free where they end.
  if (current.phase === 'done') return { tick: pad.timetable.firstFree(current.toTick, cycle), delay: null };
  if (current.phase === 'safing') return { tick: pad.timetable.firstFree(current.toTick, cycle, current), delay: null };
  const plain = Math.max(current.fromTick + cycle, now + ticksOf(u.rules.pads.safingTime));
  const booked = Math.max(current.toTick, plain);
  if (now < current.fromTick + cycle || booked === plain) return { tick: pad.timetable.firstFree(plain, cycle, current), delay: null };
  return { tick: pad.timetable.firstFree(booked, cycle, current), delay: { kind: current.stayExtended ? 'stayExtended' : 'padOccupied', seconds: (booked - plain) / TPS } };
}

export function plannedFree(u: UniverseCore, pad: PadRec, now: number): number {
  return padPlan(u, pad, now).tick;
}

/** The wait for a live pad of the vehicle's class at a site, s, as the timetable plans it: 0 when one is free now. */
export function liveWait(u: UniverseCore, siteId: string, facts: VehicleFacts): number {
  const live = u.liveTick();
  let best = Infinity;
  for (const pad of usablePads(u, siteId, facts)) best = Math.min(best, plannedFree(u, pad, live) - live);
  return Number.isFinite(best) ? best / TPS : Infinity;
}

/** The pads of a site as the pad-selection screen sees them. */
export function padStates(u: UniverseCore, siteId: string, facts: VehicleFacts | null = null, range = true): PadState[] {
  const live = u.liveTick();
  const out: PadState[] = [];
  for (const pad of [...padsOf(u).values()].filter((p) => p.siteId === siteId)) {
    const now = pad.timetable.at(live);
    // (`range`: the shared range closes a pad while anything rests inside its keep-out, and recovers it; a universe without one does neither.)
    // (A pad booked while its ground is made ready, 'warming', is reserved: the same word, a launch held for its account.)
    const state: PadState['state'] = pad.withdrawn || (range && keepOutBlocked(u, pad, live)) ? 'closed' : !now ? 'free' : now.phase === 'reserved' || now.phase === 'warming' ? 'reserved' : now.phase === 'safing' ? 'safing' : 'occupied';
    const firstLive = plannedFree(u, pad, live);
    const slot = facts && fits(pad, facts) ? earliestCohortSlot(u, siteId, facts) : null;
    out.push({
      siteId,
      padId: pad.padId,
      class: pad.class,
      state,
      accountId: now?.accountId ?? null,
      callsign: now?.accountId ? u.callsignOf(now.accountId) : null,
      vesselId: now?.vesselId ?? null,
      freeAtTick: now ? now.toTick : null,
      nextLiveTick: pad.withdrawn ? null : firstLive,
      nextCohortTick: slot ? slot.tick : null,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------- the queue

/** The classes a pad of class `c` serves, in its order (D12): its own first, then each smaller one. */
function classesServed(c: PadClass): number[] {
  const out: number[] = [];
  for (let r = rank(c); r >= 0; r--) out.push(r);
  return out;
}

/** The request a pad takes among those that wait: the one that came first. */
function firstWaiting(left: readonly QueueEntry[], takes: (q: QueueEntry) => boolean): QueueEntry | null {
  return left.find(takes) ?? null;
}

/** The requests of one site and clock that wait for a pad, in the order a freed pad of class `c` serves them (not one served by a booked pad whose ground warms: `QueueEntry.pad`). */
function waiting(u: UniverseCore, siteId: string, clockId: string): QueueEntry[] {
  return u.queue.filter((q) => q.request.site === siteId && q.clockId === clockId && q.pad === undefined).sort((a, b) => a.seq - b.seq);
}

/**
 * The order of the queue played forward on the timetable: every pad frees at its planned end, serves its
 * own class first (then the next smaller), each launch takes one planning cycle. The tick each waiting
 * request would be seated at.
 */
export function queuePlan(u: UniverseCore, siteId: string, clockId: string): Map<QueueEntry, { position: number; tick: number; delay: LaunchDelay | null }> {
  const clock = u.clockOf(clockId);
  const out = new Map<QueueEntry, { position: number; tick: number; delay: LaunchDelay | null }>();
  if (!clock) return out;
  const now = u.tickOf(clock);
  const cycle = cycleTicks(u);
  const left = waiting(u, siteId, clockId);
  const position = new Map<QueueEntry, number>();
  for (const c of CLASS_ORDER) left.filter((q) => q.padClass === c).forEach((q, i) => position.set(q, i + 1));
  // (What delays a pad delays every request planned behind the vehicle that stands on it.)
  // (What rests inside the keep-outs is read once for the plan, not once a pad: `padPlan` with `resting`.)
  const open = [...padsOf(u).values()].filter((p) => p.siteId === siteId && !p.withdrawn);
  const resting = restingRows(u, open);
  const pads = open.map((p) => {
    const plan = padPlan(u, p, now, resting);
    return { pad: p, free: plan.tick, delay: plan.delay, current: p.timetable.at(now) };
  });
  // THE QUEUE's COST IS LINEAR IN ITS LENGTH (review 3, finding 8; request -55, F8): the waiting requests of each class are a
  // list in the order they came, read from a mark that only moves forward; a pad takes the first of the largest class it serves
  // that fits it. (The plan scanned the whole queue, and spliced it, for every request it placed: a spawn with 1,600 waiting took
  // 636 ms of the directory's one thread, a freed pad 232 ms.)
  const byRank = new Map<number, QueueEntry[]>();
  for (const q of left) {
    const r = rank(q.padClass);
    const list = byRank.get(r);
    if (list) list.push(q);
    else byRank.set(r, [q]);
  }
  const mark = new Map<number, number>();
  const placed = new Set<QueueEntry>();
  let remaining = left.length;
  for (let guard = 0; remaining > 0 && guard < 100_000; guard++) {
    // The pad that frees next (earliest tick, then the smallest class, then by id).
    pads.sort((a, b) => a.free - b.free || rank(a.pad.class) - rank(b.pad.class) || (a.pad.padId < b.pad.padId ? -1 : 1));
    let served = false;
    for (const slot of pads) {
      // Its own class first, then smaller ones: the first waiting request, of the largest class it may serve, that fits.
      let pick: QueueEntry | null = null;
      for (const r of classesServed(slot.pad.class)) {
        const list = byRank.get(r);
        if (!list) continue;
        let i = mark.get(r) ?? 0;
        while (i < list.length && placed.has(list[i]!)) i++;
        mark.set(r, i);
        for (let k = i; k < list.length; k++) {
          const q = list[k]!;
          if (!placed.has(q) && fits(slot.pad, q.facts)) {
            pick = q;
            break;
          }
        }
        if (pick) break;
      }
      if (!pick) continue;
      out.set(pick, { position: position.get(pick) ?? 1, tick: slot.free, delay: slot.delay });
      placed.add(pick);
      remaining--;
      slot.free = slot.pad.timetable.firstFree(slot.free + cycle, cycle, slot.current);
      served = true;
      break;
    }
    if (!served) break;
  }
  return out;
}

/** One tick of wall time, ms: two estimates of one plan tick, made at two moments, differ by less. */
const TICK_MS = 1000 / TPS;

/** A plan of a queue (`queuePlan`). */
type QueuePlan = Map<QueueEntry, { position: number; tick: number; delay: LaunchDelay | null }>;

/** A place in the queue as a waiting pilot reads it: exact up to 10, then its first two figures (11, 12, ..., 99, 100, 110, ..., 1,600). */
function shownPlace(position: number): number {
  if (position <= 10) return position;
  const unit = 10 ** Math.max(0, Math.floor(Math.log10(position)) - 1);
  return Math.floor(position / unit) * unit;
}

/**
 * Tell each waiting session its place and estimate when either changed. `all`: tell everybody (a resume).
 * `why`: what changed the plan, when the caller knows it and the plan itself does not say (a withdrawn pad).
 *
 * LEAD DECISION F12. An estimate may shrink freely. One that GROWS says why: the delay of the plan (the
 * vehicle on the pad is past its planning cycle, or has extended its stay), else `why`, else 'padOccupied'
 * (the request now waits for a pad that is taken longer), with the seconds it adds to what the entry was last
 * told. An entry is told again when its place changed, when the estimate moved by more than a safing, when
 * the reason changed, AND WHEN THE TIME IT WAS LAST TOLD HAS COME while the plan is later: no quote is passed
 * in silence (the queue's timer fires at that time: `armQueueTimer`).
 */
export function tellQueue(u: UniverseCore, siteId: string, clockId: string, all = false, why: LaunchDelay['kind'] | null = null, made: QueuePlan | null = null): void {
  const clock = u.clockOf(clockId);
  if (!clock) return;
  const now = u.tickOf(clock);
  const plan = made ?? queuePlan(u, siteId, clockId);
  const quoted = quoteNow(u);
  for (const [entry, at] of plan) {
    // (Nobody is there to be told: the place stands, and is stated again when the session is back, `padSocketBack`.)
    if (absent(u, entry)) continue;
    const etaSeconds = heldSeconds(u, clock) + Math.max(0, (at.tick - now) / TPS);
    const readyMs = quoted + etaSeconds * 1000;
    const told = entry.toldPosition !== 0;
    const grownMs = told ? readyMs - entry.toldReadyUpMs : 0;
    const moved = Math.abs(readyMs - entry.toldReadyUpMs) > u.rules.pads.safingTime * 1000;
    const passed = grownMs > TICK_MS && quoted >= entry.toldReadyUpMs - TICK_MS;
    let reason: LaunchDelay | null = at.delay;
    if (grownMs > TICK_MS) reason = { kind: at.delay?.kind ?? why ?? 'padOccupied', seconds: grownMs / 1000 };
    const kind = reason?.kind ?? null;
    // (A reason that lapses while the estimate stands needs no message; a new one is stated.)
    // A PLACE IS TOLD WHEN IT MOVES BY A VISIBLE STEP (review 3, finding 8; request -55, F8): exactly up to 10, then when its
    // first two figures change - not one message per freed pad for every request behind (1,595 for one pad of 1,600). Switch
    // `queue.visibleStep`.
    const samePlace = shownPlace(entry.toldPosition) === shownPlace(at.position);
    if (!all && samePlace && !moved && !passed && (kind === null || kind === entry.toldReason)) continue;
    entry.toldPosition = at.position;
    entry.toldReadyUpMs = readyMs;
    entry.toldReason = kind;
    u.effect({ kind: 'spawnQueued', accountId: entry.accountId, reqId: entry.reqId, position: at.position, etaSeconds, padClass: entry.padClass, reason });
  }
}

/**
 * THE QUEUE AFTER AN OUTAGE (review 2, N7).
 *
 * (a) A QUOTE IS A MOMENT OF UP-TIME. The wait of a request is counted on its clock, and the clocks stand while
 * the universe is down: so does the quote (`QueueEntry.toldReadyUpMs`). It was a wall time, which runs through
 * an outage: after two hours down a request was told `padOccupied, 7200 s` on an estimate of 140 s. A reason's
 * seconds are what the WAIT grew by. And the wait does include the rest of a resume window (5.2: the live clock
 * and the cohorts are held): the estimate says so when it is made inside one, and nothing grows at its end.
 *
 * (b) A REQUEST WHOSE SESSION IS NOT THERE IS NOT SEATED. A session whose socket is lost keeps its place for its
 * reconnect grace (5.9: the place is the session's) and is passed over by a pad that frees: whoever waits behind
 * it and is there is seated. It is seated, in its place, when its socket is back (`padSocketBack` serves the
 * queue), and dropped with its session when the grace ends (`sessionGone`). No pad stands held for nobody: before,
 * a request that never resumed after a restart was seated in its turn and its pad stood held until the pad's
 * disconnect grace rolled the seat back.
 */
const quoteNow = (u: UniverseCore): number => u.up;

/** What is left of a resume window on a clock that it holds, s. */
function heldSeconds(u: UniverseCore, clock: ClockRec): number {
  if (u.liveHeldUntilUpMs === null || (clock.kind !== 'live' && clock.kind !== 'cohort')) return 0;
  return Math.max(0, u.liveHeldUntilUpMs - u.up) / 1000;
}

/** True for a waiting request whose session has lost its socket (it is in its reconnect grace: `sessions.socketLost`). */
function absent(u: UniverseCore, entry: QueueEntry): boolean {
  return u.pilots.get(entry.accountId)?.connected === false;
}

/** The plan of a site changed otherwise than by a pad freeing (a stay extended, a vehicle cleared early): every queue of the site is told. */
function tellSite(u: UniverseCore, siteId: string, why: LaunchDelay['kind'] | null = null): void {
  for (const clockId of [...new Set(u.queue.filter((q) => q.request.site === siteId).map((q) => q.clockId))].sort()) {
    tellQueue(u, siteId, clockId, false, why);
    armQueueTimer(u, siteId, clockId);
  }
}

/** A pad of a site freed on a clock, or a request left: seat who can be seated, tell the rest. */
export function serveQueue(u: UniverseCore, siteId: string, clockId: string): void {
  const clock = u.clockOf(clockId);
  if (!clock) return;
  for (let guard = 0; guard < 1000; guard++) {
    const tick = u.tickOf(clock);
    // (Who is there: a request whose session has lost its socket keeps its place and is passed over, N7.)
    const left = waiting(u, siteId, clockId).filter((q) => !absent(u, q));
    if (left.length === 0) break;
    let seated = false;
    // Each free pad, the smallest class first, takes the first request of the largest class it may serve.
    for (const pad of [...padsOf(u).values()].filter((p) => p.siteId === siteId && !p.withdrawn).sort((a, b) => rank(a.class) - rank(b.class) || (a.padId < b.padId ? -1 : 1))) {
      if (!pad.timetable.isFree(tick, cycleTicks(u)) || keepOutBlocked(u, pad, tick)) continue;
      let pick: QueueEntry | null = null;
      for (const r of classesServed(pad.class)) pick ??= firstWaiting(left, (q) => rank(q.padClass) === r && fits(pad, q.facts));
      if (!pick) continue;
      if (warmFirst(u)) bookWarming(u, pick, pad, clock, tick);
      else {
        u.queue = u.queue.filter((q) => q !== pick);
        const pilot = u.pilot(pick.accountId);
        if (pilot) {
          const rec = seatOnPad(u, pilot, pad, clock, tick, pick.request, pick.facts);
          u.effect({ kind: 'seatResult', accountId: pick.accountId, reqId: pick.reqId, ok: true, vesselId: rec.id, clockId: pilot.clockId, reason: null });
        }
      }
      seated = true;
      break;
    }
    if (!seated) break;
  }
  // (One plan for the call: what is told and the timer are made of it.)
  const plan = queuePlan(u, siteId, clockId);
  tellQueue(u, siteId, clockId, false, null, plan);
  armQueueTimer(u, siteId, clockId, plan);
}

/** One timer per waiting queue: the tick at which its first request is planned to be seated. */
function armQueueTimer(u: UniverseCore, siteId: string, clockId: string, made: QueuePlan | null = null): void {
  const key = `queue:${siteId}:${clockId}`;
  u.disarm(key);
  const clock = u.clockOf(clockId);
  if (!clock) return;
  // (For the requests whose sessions are there: a pad that frees while only absent sessions wait seats nobody,
  // and the queue is served again when one of them is back. The first tick is the plan's first all the same: a
  // pad planned for an absent request takes the next one that is there.)
  if (!waiting(u, siteId, clockId).some((q) => !absent(u, q))) return;
  let first: number | null = null;
  for (const at of (made ?? queuePlan(u, siteId, clockId)).values()) if (first === null || at.tick < first) first = at.tick;
  if (first === null) return;
  // A pad that frees by an event serves the queue itself; one that frees by the passing of ticks (a finished
  // interval ahead of the clock) is served by this timer AT the tick the plan names. When the plan says a pad
  // is free now and nobody could be seated (a keep-out that is not clear), it looks again a safing from now.
  const now = u.tickOf(clock);
  let up = upMsAtTick(clock, first > now ? first : now + ticksOf(u.rules.pads.safingTime));
  // AND WHEN THE TIME AN ENTRY WAS LAST TOLD COMES (lead decision F12): a plan that is later by then is told there, with its reason.
  for (const q of waiting(u, siteId, clockId)) {
    if (absent(u, q)) continue;
    const toldUp = u.up + (q.toldReadyUpMs - quoteNow(u));
    if (q.toldPosition !== 0 && toldUp > u.up && (up === null || toldUp < up)) up = toldUp;
  }
  if (up !== null) u.arm(key, Math.max(up, u.up), QUEUE_DUE, siteId, clockId);
}

// ------------------------------------------------------------------------------------------------- spawn

/**
 * Seat a launch on a pad: its craft, the pad's interval, the seat. `booked`: the interval booked for it while the pad's
 * ground was made ready (phase 'warming'): it becomes the seat's interval, named by the
 * vessel from here (its document under its first tick goes), its hold counted from the seat; else one is booked now.
 */
function seatOnPad(u: UniverseCore, pilot: PilotRec, pad: PadRec, clock: ClockRec, tick: number, request: SpawnRequest, facts: VehicleFacts, booked: PadInterval | null = null): VesselRec {
  const craftId = u.craftIds.next(facts.vehicleId);
  const rec = u.addVessel({
    id: craftId,
    kind: 'ship',
    crafts: [{ craftId, parent: null, ownerId: pilot.accountId, vehicleId: facts.vehicleId, name: request.name, command: facts.command, station: false, advanceLimit: null, abandonedBy: null, joinedTick: tick }],
    tick,
    bodyId: pad.bodyId,
    landed: true,
    r: { x: pad.latitude, y: pad.longitude, z: pad.altitude },
    v: { x: 0, y: 0, z: 0 },
    radius: facts.radius,
    massKg: facts.massKg,
  });
  rec.pad = pad.key;
  let interval: PadInterval;
  if (booked !== null) {
    disarmInterval(u, pad, booked);
    const was = `${pad.key}@${intervalName(booked)}`;
    booked.vesselId = rec.id;
    booked.phase = 'reserved';
    booked.seatedUpMs = u.up;
    u.touch('interval', was);
    interval = booked;
  } else interval = pad.timetable.book(tick, cycleTicks(u), { vesselId: rec.id, accountId: pilot.accountId, clockId: clock.id, upMs: u.up });
  writeInterval(u, pad, interval);
  takeSeat(u, pilot, rec, clock, tick);
  pilot.flown = false;
  // The hold of an unflown seat, on up-time (it does not run while the universe is down): the interval's own timer.
  armInterval(u, pad, interval);
  return rec;
}

/**
 * A LAUNCH WAITS FOR ITS PAD's GROUND (the lead's approval of 2026-12-15; switch
 * `pad.warm`): on a directory whose host warms a pad's ground (`UniverseDeps.warmsPads`: the server's shard) a launch that
 * gets a free pad does not take its seat in the same call. THE PAD IS BOOKED FOR IT - an interval of its own in the pad's
 * timetable, phase 'warming', no vessel, the account's (`bookWarming`) - and the request stays FIRST IN THE QUEUE, served
 * by that pad (`QueueEntry.pad`), while the host warms the collision surface under the pad (the effect `padWarm`). At the
 * host's word that it is warm (`padWarm`) the craft is built and seated on the booked interval and the session is answered
 * `seatResult` as any served request is; the shard then builds the craft on a warm surface. Until then the pad is
 * 'reserved' to every pad screen, and the waiting session was told: first in the queue, an estimate of 0 s, no reason
 * (`LaunchDelay` has no kind for ground being made ready; a kind of its own is on the lead's list for the next protocol
 * step). A cancel, the session's end or a refusal frees the booking (`freeBooking`): the pad serves the queue again; the
 * shard leaves the surface to the terrain's own rule. A host that never says the word (one gone, one that warms nothing)
 * holds nothing for ever: at `pads.reservationHold` from the booking the request is seated as the ground stands (`PAD_HOLD`).
 * Elsewhere (a `LocalSession`, every rig that does not state it) a launch is seated at once, as before.
 */
function warmFirst(u: UniverseCore): boolean {
  return u.warmsPads;
}

/** Book `pad` for the waiting `entry` while its ground is made ready: the interval, the host told (`armInterval`), the session told it is first. */
function bookWarming(u: UniverseCore, entry: QueueEntry, pad: PadRec, clock: ClockRec, tick: number): void {
  const interval = pad.timetable.book(tick, cycleTicks(u), { vesselId: null, accountId: entry.accountId, clockId: clock.id, upMs: u.up });
  interval.phase = 'warming';
  entry.pad = pad.key;
  writeInterval(u, pad, interval);
  armInterval(u, pad, interval);
  entry.toldPosition = 1;
  entry.toldReadyUpMs = quoteNow(u);
  entry.toldReason = null;
  u.effect({ kind: 'spawnQueued', accountId: entry.accountId, reqId: entry.reqId, position: 1, etaSeconds: 0, padClass: entry.padClass, reason: null });
}

/**
 * THE HOST's WORD: THE GROUND UNDER `padKey` IS WARM (`Universe.padWarm`). Every booking of
 * the pad whose ground was being made ready is seated now (`seatOnPad` on the booked interval) and its session answered.
 * True when one was; false when the pad has none (a cancel came first: nothing to do).
 */
export function padWarm(u: UniverseCore, padKey: string): boolean {
  const pad = u.pads.get(padKey);
  if (!pad) return false;
  const warming = pad.timetable.intervals.filter((i) => i.phase === 'warming');
  for (const interval of warming) seatWarmed(u, pad, interval);
  return warming.length > 0;
}

/** Seat the request a booking waited for, on it; a booking whose request or session is gone, or whose pilot sits elsewhere meanwhile, is freed. */
function seatWarmed(u: UniverseCore, pad: PadRec, interval: PadInterval): void {
  const entry = u.queue.find((q) => q.pad === pad.key && q.accountId === interval.accountId && q.clockId === interval.clockId) ?? null;
  const clock = u.clockOf(interval.clockId);
  const pilot = entry ? u.pilot(entry.accountId) : undefined;
  // (`dropQueued` frees the booking of the request it ends.)
  if (entry === null) return freeBooking(u, pad, interval);
  if (!clock || !pilot) return dropQueued(u, entry, 'The launch could not be seated');
  if (pilot.vesselId !== null) return dropQueued(u, entry, 'Leave the present seat first');
  const tick = u.tickOf(clock);
  // (A clock that warps may have run past the ticks that were booked: the pad is booked anew where the clock is.)
  const passed = tick >= interval.toTick;
  if (passed) {
    disarmInterval(u, pad, interval);
    pad.timetable.remove(interval);
    if (!pad.timetable.isFree(tick, cycleTicks(u)) || keepOutBlocked(u, pad, tick)) {
      delete entry.pad;
      return serveQueue(u, pad.siteId, clock.id);
    }
  }
  u.queue = u.queue.filter((q) => q !== entry);
  const rec = seatOnPad(u, pilot, pad, clock, tick, entry.request, entry.facts, passed ? null : interval);
  u.effect({ kind: 'seatResult', accountId: entry.accountId, reqId: entry.reqId, ok: true, vesselId: rec.id, clockId: pilot.clockId, reason: null });
  tellQueue(u, pad.siteId, clock.id);
  armQueueTimer(u, pad.siteId, clock.id);
}

/** A booking whose ground was being made ready goes, before anything stood on the pad (no history): the pad serves its site's queues again. */
function freeBooking(u: UniverseCore, pad: PadRec, interval: PadInterval): void {
  disarmInterval(u, pad, interval);
  pad.timetable.remove(interval);
  for (const clockId of new Set(u.queue.filter((q) => q.request.site === pad.siteId && q.pad === undefined).map((q) => q.clockId))) serveQueue(u, pad.siteId, clockId);
}

/**
 * The admission hook of a launch against the cap of the lobby (15.5): the pressure rule goes first (a sweep,
 * when the passive count is at the cap), and the launch is refused only when it has nothing left to take.
 */
export function admitLaunch(u: UniverseCore): { ok: true } | { ok: false; reason: string } {
  if (u.passiveCount < u.rules.expiry.lobbyObjectCap) return { ok: true };
  sweep(u);
  return capAllowsLaunch(u);
}

/**
 * A session asks to launch (the wire's `spawn`). Seated at once when a pad of the class has a slot free
 * at the requested time; else the request waits in the visible queue; refused only for what waiting cannot
 * mend (no such site or slot, a vehicle no pad takes, the ship slots, the cap of the lobby, a spawn
 * already in flight).
 */
export function spawn(u: UniverseCore, accountId: string, reqId: number, request: SpawnRequest, facts: VehicleFacts): SpawnAnswer {
  const refuse = (reason: string, alternative: { site: string; pad: string; slot: SpawnSlot } | null = null): SpawnAnswer => ({ state: 'refused', reason, alternative });
  // 6.2: the sweep "runs first, before the answer, when the next request arrives" (review 1, finding 19).
  if (sweepDue(u)) sweep(u);
  const pilot = u.pilot(accountId);
  if (!pilot) return refuse('No session');
  const sent = u.queue.find((q) => q.accountId === accountId);
  if (sent) {
    if (sent.reqId !== reqId || sent.request.site !== request.site || sent.request.vehicleId !== request.vehicleId) return refuse('A launch request of this session is already waiting');
    // The same request, sent again after the link was lost: it waits where it did, and is told its place again.
    const etaSeconds = Math.max(0, (sent.toldReadyUpMs - quoteNow(u)) / 1000);
    const position = Math.max(1, sent.toldPosition);
    u.effect({ kind: 'spawnQueued', accountId, reqId, position, etaSeconds, padClass: sent.padClass, reason: null });
    return { state: 'queued', position, etaSeconds, padClass: sent.padClass, reason: null };
  }
  if (pilot.vesselId !== null) return refuse('Leave the present seat first');
  const site = u.defs.sites[request.site];
  if (!site) return refuse('No such site');
  const padClass = classOf(u, facts);
  if (padClass === null) return refuse('No pad class takes this vehicle');
  const pads = usablePads(u, request.site, facts);
  if (pads.length === 0) {
    // Another site may have a pad for it.
    const other = [...padsOf(u).values()].find((p) => fits(p, facts));
    return refuse('No pad of this site takes the vehicle', other ? { site: other.siteId, pad: other.padId, slot: request.slot } : null);
  }
  if (slotsUsed(u, accountId) >= u.rules.expiry.shipSlots) return refuse(`All ${u.rules.expiry.shipSlots} ship slots are in use: abandon a ship that is not docked`);
  const cap = admitLaunch(u);
  if (!cap.ok) return refuse(cap.reason);
  const clock = clockOfSlot(u, request.slot);
  if (!clock) return refuse(request.slot.kind === 'clock' ? 'Nobody is at that time any more' : 'No such launch slot');
  // A launch at another pilot's time is a join, and waits as one.
  if (clock.kind !== 'live' && clock.kind !== 'cohort') {
    const party = partyOf(u, accountId);
    if (![...clock.members.keys()].some((m) => party.has(m))) {
      const wait = joinWait(u, accountId);
      if (wait !== null) return refuse(wait);
      u.account(accountId).cooldowns.set('join', u.up + u.rules.time.joinCooldown * 1000);
    }
  }
  // THE QUEUE IS SERVED IN ORDER (review 1, finding 8): whoever waits for a pad of this site on this clock is
  // seated before a request that only now arrives. (A pad may have become free by the passing of ticks, with no
  // event to serve the queue: the newcomer took it, and the first in the queue waited a hold longer.)
  if (u.queue.some((q) => q.request.site === request.site && q.clockId === clock.id)) serveQueue(u, request.site, clock.id);
  const tick = u.tickOf(clock);
  const pad = freePad(u, request, facts, tick);
  const enqueue = (): QueueEntry => {
    const entry: QueueEntry = { accountId, reqId, request, facts, padClass, clockId: clock.id, seq: u.nextNumber(), toldPosition: 0, toldReadyUpMs: 0, toldReason: null };
    u.queue.push(entry);
    // (At the time of a friend who is away: no pad frees while it stands.)
    if (wake(u, clock)) planClock(u, clock);
    return entry;
  };
  if (pad && warmFirst(u)) {
    // THE PAD IS BOOKED AND ITS GROUND MADE READY FIRST: the request is first in
    // the queue, served by that pad, and is seated at the host's word (`padWarm`).
    bookWarming(u, enqueue(), pad, clock, tick);
    return { state: 'queued', position: 1, etaSeconds: 0, padClass, reason: null };
  }
  if (pad) {
    const rec = seatOnPad(u, pilot, pad, clock, tick, request, facts);
    // (The clock she is on: somebody who warps is joined at their tick, and their rate is not taken along from a pad.)
    return { state: 'seated', vesselId: rec.id, clockId: pilot.clockId ?? clock.id, siteId: pad.siteId, padId: pad.padId };
  }
  const entry = enqueue();
  // (One plan for the call: what is told, the timer and the answer are made of it.)
  const plan = queuePlan(u, request.site, clock.id);
  tellQueue(u, request.site, clock.id, false, null, plan);
  armQueueTimer(u, request.site, clock.id, plan);
  const at = plan.get(entry);
  return { state: 'queued', position: at?.position ?? entry.toldPosition, etaSeconds: at ? Math.max(0, (at.tick - tick) / TPS) : 0, padClass, reason: (at?.delay ?? null) };
}

/**
 * The session withdraws its pending spawn (the wire's `spawnCancel`). True when one waited: it is told
 * `seatResult` refused with the reason that the player withdrew it. A cancel that comes after the seat does
 * not undo the seat: false, and the session holds the pad.
 */
export function cancelSpawn(u: UniverseCore, accountId: string): boolean {
  const entry = u.queue.find((q) => q.accountId === accountId);
  if (!entry) return false;
  dropQueued(u, entry, 'The launch request was withdrawn by the player');
  return true;
}

/** End a waiting request without a seat. */
export function dropQueued(u: UniverseCore, entry: QueueEntry, reason: string): void {
  u.queue = u.queue.filter((q) => q !== entry);
  // (A request served by a booked pad whose ground was being made ready frees its booking: request universe-directory-45.)
  const pad = entry.pad !== undefined ? u.pads.get(entry.pad) : undefined;
  const booking = pad?.timetable.intervals.find((i) => i.phase === 'warming' && i.accountId === entry.accountId && i.clockId === entry.clockId);
  if (pad && booking) freeBooking(u, pad, booking);
  u.effect({ kind: 'seatResult', accountId: entry.accountId, reqId: entry.reqId, ok: false, vesselId: null, clockId: null, reason });
  tellQueue(u, entry.request.site, entry.clockId);
  armQueueTimer(u, entry.request.site, entry.clockId);
}

/** The session of an account is gone (lost past the grace, or taken over): its waiting request goes with it. */
export function sessionGone(u: UniverseCore, accountId: string): void {
  const entry = u.queue.find((q) => q.accountId === accountId);
  if (entry) dropQueued(u, entry, 'The session ended');
}

/** A pad is withdrawn, or the rules changed: requests that no pad of their site takes any more are refused with the reason. */
export function revalidateQueue(u: UniverseCore, reason: string): void {
  for (const entry of [...u.queue]) {
    const cls = classOf(u, entry.facts);
    if (cls === null || usablePads(u, entry.request.site, entry.facts).length === 0) dropQueued(u, entry, reason);
    else entry.padClass = cls;
  }
}

export function withdrawPad(u: UniverseCore, siteId: string, padId: string): boolean {
  const pad = padsOf(u).get(`${siteId}/${padId}`);
  if (!pad) return false;
  pad.withdrawn = true;
  u.touch('pad', pad.key);
  // (A booking of it whose ground was being made ready goes, and its request waits for another pad in its place:
  // request universe-directory-45.)
  const unbooked = new Set<string>();
  for (const interval of pad.timetable.intervals.filter((i) => i.phase === 'warming')) {
    const entry = u.queue.find((q) => q.pad === pad.key && q.accountId === interval.accountId && q.clockId === interval.clockId);
    if (entry) delete entry.pad;
    unbooked.add(interval.clockId);
    disarmInterval(u, pad, interval);
    pad.timetable.remove(interval);
  }
  revalidateQueue(u, 'The pad was withdrawn and no other pad of the site takes the vehicle');
  for (const clockId of [...unbooked].sort()) serveQueue(u, siteId, clockId);
  // Who still waits is told its new estimate, and why it grew: a pad of the class was taken out of use.
  tellSite(u, siteId, 'padWithdrawn');
  return true;
}

/**
 * THE RULES CHANGED (`Universe.setRules`; review 1, finding 18). The pads take their limits from the new rules
 * (a pad's own limit in its site file stays), every interval that is not done has its timers armed again by
 * them, and the queue is validated: a request whose vehicle no pad of its site takes any more is refused
 * ("The vehicle no longer fits a pad of this site (the rules changed)"), one whose account is over the new
 * ship slots is refused ("The rules changed: all N ship slots are in use"); the others keep their place, take
 * the class the new limits give them, and are all told the place and the estimate again.
 */
export function rulesChanged(u: UniverseCore): void {
  for (const site of Object.values(u.defs.sites)) {
    for (const def of site.pads) {
      const pad = padsOf(u).get(`${site.id}/${def.id}`);
      if (!pad) continue;
      const limits = padLimitsOf(def, u.rules);
      pad.maxLiftoffMass = limits.maxLiftoffMass;
      pad.maxDiameter = limits.maxDiameter;
      pad.keepOutRadius = def.keepOutRadius ?? u.rules.pads.keepOutRadius[pad.class];
      for (const interval of pad.timetable.intervals) if (interval.phase !== 'done') armInterval(u, pad, interval);
    }
  }
  revalidateQueue(u, 'The vehicle no longer fits a pad of this site (the rules changed)');
  for (const entry of [...u.queue]) {
    if (slotsUsed(u, entry.accountId) >= u.rules.expiry.shipSlots) dropQueued(u, entry, `The rules changed: all ${u.rules.expiry.shipSlots} ship slots are in use`);
  }
  for (const key of [...new Set(u.queue.map((q) => `${q.request.site}\n${q.clockId}`))].sort()) {
    const [siteId, clockId] = key.split('\n') as [string, string];
    serveQueue(u, siteId, clockId);
    tellQueue(u, siteId, clockId, true);
  }
}

// ------------------------------------------------------------------------------- the life of an interval

function intervalOf(u: UniverseCore, rec: VesselRec): { pad: PadRec; interval: PadInterval } | null {
  const pad = rec.pad !== null ? padsOf(u).get(rec.pad) : null;
  const interval = pad?.timetable.intervals.find((i) => i.vesselId === rec.id && i.phase !== 'done') ?? null;
  return pad && interval ? { pad, interval } : null;
}

/** Whether the pad a vehicle stands on is booked for it at `tick` too. */
export function padHolds(u: UniverseCore, rec: VesselRec, tick: number): boolean {
  const found = intervalOf(u, rec);
  return found !== null && tick < (stayUntil(u, found.interval) ?? found.interval.toTick);
}

/** The vehicle stands on the pad it was seated on. (One that no clamps held tells of no lift-off: it is off the ground then.) */
export const standsOnPad = (rec: VesselRec): boolean => rec.pad !== null && rec.landed && rec.liftoffTick === null;

/**
 * THE BOOKING OF A PAD GOES WITH THE VEHICLE THAT STANDS ON IT TO THE CLOCK IT IS PUT ON, whichever rule moved it (its row says so
 * itself: `UniverseCore.padMoves`). Its stay is counted on the clock its pilot sees.
 */
export function settlePads(u: UniverseCore): void {
  const moved = [...u.padMoves].sort();
  u.padMoves.clear();
  for (const id of moved) {
    const rec = u.vessels.get(id);
    const found = rec ? intervalOf(u, rec) : null;
    if (!rec || !found || rec.clockId === null || found.interval.clockId === rec.clockId) continue;
    found.interval.clockId = rec.clockId;
    writeInterval(u, found.pad, found.interval);
    armInterval(u, found.pad, found.interval);
  }
}

const PAD_TIMERS = ['padHold', 'padStay', 'padStayUp', 'padSafing', 'padGrace'] as const;
type PadTimer = (typeof PAD_TIMERS)[number];

/**
 * The key of a timer of ONE INTERVAL (review 1, finding 1). A pad has one timetable across all clocks (5.9), so
 * a live interval and a cohort interval of the same pad are alive at the same wall time: a key by the pad let
 * the second booking take the first one's hold, stay, cap and grace, and the end of either disarmed both. An
 * interval is named by the vehicle that stands in it (an id is never reused).
 */
function timerKey(kind: PadTimer, pad: PadRec, interval: PadInterval): string {
  return `${kind}:${interval.vesselId ?? `${pad.key}@${interval.fromTick}`}`;
}

function disarmInterval(u: UniverseCore, pad: PadRec, interval: PadInterval): void {
  for (const kind of PAD_TIMERS) u.disarm(timerKey(kind, pad, interval));
}

/** The interval as it stands, written ahead: what a restart arms its timers from. */
function writeInterval(u: UniverseCore, pad: PadRec, interval: PadInterval): void {
  u.touch('interval', `${pad.key}@${intervalName(interval)}`);
  // (A booking before the seat, 'warming', is its document alone: the store's `padInterval` event, an event of a change
  // whose state is in the same batch, names the phases of a seated interval (src/core/contracts/universe.ts), and is
  // written for it at its seat, when it has its vessel. Request universe-directory-45.)
  if (interval.phase === 'warming') return;
  u.write({
    kind: 'padInterval',
    siteId: pad.siteId,
    padId: pad.padId,
    fromTick: interval.fromTick,
    toTick: interval.toTick,
    vesselId: interval.vesselId,
    accountId: interval.accountId,
    ended: interval.phase === 'done',
    clockId: interval.clockId,
    phase: interval.phase,
    seatedUpMs: interval.seatedUpMs,
    flownUpMs: interval.flownUpMs,
    stayDeadlineTick: interval.stayDeadlineTick,
    stayExtended: interval.stayExtended,
    graceUntilUpMs: interval.graceUntilUpMs,
  });
}

/** The tick of the pad's clock at which an occupied interval is rolled back: its deadline, or a safing before the interval after it. */
function stayUntil(u: UniverseCore, interval: PadInterval): number | null {
  return interval.stayDeadlineTick === null ? null : Math.min(interval.stayDeadlineTick, interval.toTick - ticksOf(u.rules.pads.safingTime));
}

/**
 * Arm the timers of ONE interval from what the interval itself says: the hold of an unflown seat, the stay
 * and its up-time cap, the safing, the pad's disconnect grace. Each is the interval's own (`timerKey`) and is
 * disarmed by nothing but its own interval. The timers are a function of the interval's fields and of its
 * clock's schedule, so a directory restored from its store arms them again by calling this for every interval
 * that is not done.
 */
export function armInterval(u: UniverseCore, pad: PadRec, interval: PadInterval): void {
  disarmInterval(u, pad, interval);
  if (interval.phase === 'done') return;
  const p = u.rules.pads;
  const clock = u.clockOf(interval.clockId);
  if (interval.phase === 'warming') {
    // THE HOST IS TOLD TO WARM THE PAD's GROUND: here, at the booking, and wherever the
    // interval's timers are armed again (a rules change; `tellWarming` after a restore). The hold bounds the wait for its word.
    tellWarm(u, pad);
    u.arm(timerKey('padHold', pad, interval), interval.seatedUpMs + p.reservationHold * 1000, PAD_HOLD, pad.key, intervalName(interval));
    return;
  }
  if (interval.phase === 'reserved') {
    u.arm(timerKey('padHold', pad, interval), interval.seatedUpMs + p.reservationHold * 1000, PAD_HOLD, pad.key, intervalName(interval));
  } else if (interval.phase === 'occupied') {
    const until = stayUntil(u, interval);
    const up = until !== null && clock ? upMsAtTick(clock, until) : null;
    if (up !== null) u.arm(timerKey('padStay', pad, interval), Math.max(up, u.up), PAD_STAY, pad.key, intervalName(interval));
    if (interval.flownUpMs !== null) {
      const cap = interval.flownUpMs + p.maxStayUpTime * 1000;
      const rec = interval.vesselId !== null ? u.vessels.get(interval.vesselId) : undefined;
      // (In the air it is looked at again and again until it is clear of the pad: `stayOver`.)
      u.arm(timerKey('padStayUp', pad, interval), rec && !rec.landed ? Math.max(cap, u.up + p.safingTime * 1000) : cap, PAD_STAY_UP, pad.key, intervalName(interval));
    }
  } else {
    const up = clock ? upMsAtTick(clock, interval.toTick) : null;
    if (up === null) finishSafing(u, pad, interval);
    else u.arm(timerKey('padSafing', pad, interval), Math.max(up, u.up), PAD_SAFING, pad.key, intervalName(interval));
    return;
  }
  if (interval.graceUntilUpMs !== null) u.arm(timerKey('padGrace', pad, interval), interval.graceUntilUpMs, PAD_GRACE, pad.key, intervalName(interval));
}

/**
 * What a timer of an interval does when it is due. A timer names its interval by the pad and the interval's
 * name (./timers.ts: a timer is data; ./timetable.ts `intervalName`): an interval that is no longer in the
 * timetable has no timer left to act (`disarmInterval`), and one that is found is the interval the timer was
 * armed for.
 */
function intervalTimer(due: (u: UniverseCore, pad: PadRec, interval: PadInterval) => void): (u: UniverseCore, padKey: string, name: string) => void {
  return (u, padKey, name) => {
    const pad = u.pads.get(padKey);
    const interval = pad?.timetable.named(name);
    if (pad && interval) due(u, pad, interval);
  };
}

const QUEUE_DUE = timerKind('queueDue', (u, siteId: string, clockId: string) => serveQueue(u, siteId, clockId));
const PAD_HOLD = timerKind('padHold', intervalTimer((u, pad, interval) => {
  if (interval.phase === 'reserved') rollBack(u, pad, interval, 'The pad was held for you and you did not fly to it');
  // (A booking whose ground the host never said warm is seated as the ground stands: request universe-directory-45.)
  else if (interval.phase === 'warming') seatWarmed(u, pad, interval);
}));

/** Tell the host to warm the ground under `pad` (the effect `padWarm`). */
function tellWarm(u: UniverseCore, pad: PadRec): void {
  u.effect({ kind: 'padWarm', siteId: pad.siteId, padId: pad.padId, bodyId: pad.bodyId, latitude: pad.latitude, longitude: pad.longitude, altitude: pad.altitude });
}

/** A directory restored from its store tells its host again of every pad whose ground is being made ready (the host's own list was not kept). */
export function tellWarming(u: UniverseCore): void {
  for (const pad of u.pads.values()) if (pad.timetable.intervals.some((i) => i.phase === 'warming')) tellWarm(u, pad);
}
const PAD_STAY = timerKind('padStay', intervalTimer((u, pad, interval) => stayDue(u, pad, interval)));
const PAD_STAY_UP = timerKind('padStayUp', intervalTimer((u, pad, interval) => {
  if (interval.phase === 'occupied') stayOver(u, pad, interval);
}));
const PAD_SAFING = timerKind('padSafing', intervalTimer((u, pad, interval) => finishSafing(u, pad, interval)));
const PAD_GRACE = timerKind('padGrace', intervalTimer((u, pad, interval) => {
  const accountId = interval.accountId;
  if (accountId !== null && u.pilot(accountId)?.connected) return;
  const rec = interval.vesselId !== null ? u.vessels.get(interval.vesselId) : undefined;
  if (rec && !standsOnPad(rec)) return;
  if (interval.phase === 'reserved' || interval.phase === 'occupied') rollBack(u, pad, interval, 'Disconnected on the pad');
}));

function endInterval(u: UniverseCore, pad: PadRec, interval: PadInterval, tick: number, reason: 'cleared' | 'rolledBack' | 'safed'): void {
  pad.timetable.setEnd(interval, Math.max(interval.fromTick, tick));
  disarmInterval(u, pad, interval);
  interval.phase = 'done';
  interval.graceUntilUpMs = null;
  writeInterval(u, pad, interval);
  u.effect({ kind: 'padReleased', accountId: interval.accountId, siteId: pad.siteId, padId: pad.padId, reason });
  pad.timetable.prune(Math.min(u.liveTick(), tick));
  for (const clockId of new Set(u.queue.filter((q) => q.request.site === pad.siteId).map((q) => q.clockId))) serveQueue(u, pad.siteId, clockId);
}

/** Roll a vehicle back to the hangar (9.4): removed without debris, the pad freed, the session told. */
function rollBack(u: UniverseCore, pad: PadRec, interval: PadInterval, text: string): void {
  const rec = interval.vesselId !== null ? u.vessels.get(interval.vesselId) : null;
  const clock = u.clockOf(interval.clockId);
  const tick = clock ? u.tickOf(clock) : interval.fromTick;
  if (interval.accountId !== null) u.effect({ kind: 'notice', accountIds: [interval.accountId], notice: 'info', text, vesselIds: rec ? [rec.id] : [], untilUpMs: null });
  if (rec) {
    rec.pad = null;
    removeVessel(u, rec, 'rolledBack', true);
  }
  endInterval(u, pad, interval, tick, 'rolledBack');
}

/**
 * The pilot of a vehicle that stands on its pad has gone (an explicit leave: session.ts, "the session gives the
 * pad up earlier with `detach()`"; or the session ended): the vehicle is rolled back to the hangar at once, the
 * pad is freed and the queue served. Nothing stands on a pad without the session that was seated there.
 */
export function padGivenUp(u: UniverseCore, rec: VesselRec, text: string): boolean {
  const found = intervalOf(u, rec);
  if (!found || found.interval.phase === 'safing') return false;
  rollBack(u, found.pad, found.interval, text);
  return true;
}

/**
 * The session has flown to the craft it was seated in (its first input or its attach): the pad is
 * occupied, and the longest stay starts now: `maxStay` of the pad's clock, capped in up-time, and no
 * later than where the interval after it begins.
 */
export function flownTo(u: UniverseCore, accountId: string): boolean {
  const pilot = u.pilot(accountId);
  const rec = pilot?.vesselId ? u.vessels.get(pilot.vesselId) : null;
  const found = rec ? intervalOf(u, rec) : null;
  if (!pilot || !rec || !found || found.interval.phase !== 'reserved') return false;
  const { pad, interval } = found;
  const clock = u.clockOf(interval.clockId);
  if (!clock) return false;
  pilot.flown = true;
  interval.phase = 'occupied';
  interval.flownUpMs = u.up;
  setStay(u, pad, interval, u.tickOf(clock) + ticksOf(u.rules.pads.maxStay), false);
  writeInterval(u, pad, interval);
  armInterval(u, pad, interval);
  return true;
}

/** The stay of an occupied interval ends at `deadline`: the interval follows it; where another interval follows, the stay ends there. */
function setStay(u: UniverseCore, pad: PadRec, interval: PadInterval, deadline: number, extended: boolean): void {
  pad.timetable.setEnd(interval, Math.max(interval.toTick, deadline + ticksOf(u.rules.pads.safingTime)));
  interval.stayDeadlineTick = deadline;
  interval.stayExtended = extended;
}

/** The stay timer of an interval is due: one extension while engines run, else the roll-back. */
function stayDue(u: UniverseCore, pad: PadRec, interval: PadInterval): void {
  if (interval.phase !== 'occupied' || interval.stayDeadlineTick === null) return;
  const rec = interval.vesselId !== null ? u.vessels.get(interval.vesselId) : null;
  // One extension while engines run (the island reports the vessel as integrated), unless the interval after it cut the stay.
  const cut = stayUntil(u, interval) !== interval.stayDeadlineTick;
  if (!interval.stayExtended && rec?.integrated && !cut) {
    setStay(u, pad, interval, interval.stayDeadlineTick + ticksOf(u.rules.pads.stayExtension), true);
    writeInterval(u, pad, interval);
    armInterval(u, pad, interval);
    // Whoever waits behind it is told at once that the wait grew, and why (lead decision F12).
    tellSite(u, pad.siteId, 'stayExtended');
  } else stayOver(u, pad, interval);
}

/**
 * The stay on a pad is over: the vehicle that stands there goes back to the hangar. ONE THAT HAS LIFTED OFF IS TAKEN OFF NO PAD. In
 * the air the pad stays its own until it is clear of it, or until the next launch is booked there; come down again, it
 * rests like anything else inside a keep-out (`recoverResting`).
 */
function stayOver(u: UniverseCore, pad: PadRec, interval: PadInterval): void {
  const rec = interval.vesselId !== null ? u.vessels.get(interval.vesselId) : undefined;
  if (!rec || standsOnPad(rec)) return rollBack(u, pad, interval, 'The longest stay on the pad has passed');
  const clock = u.clockOf(interval.clockId);
  const tick = clock ? u.tickOf(clock) : interval.toTick;
  if (!rec.landed && rec.status !== 'passive') {
    setStay(u, pad, interval, tick + ticksOf(u.rules.pads.safingTime), interval.stayExtended);
    if (stayUntil(u, interval)! > tick) {
      writeInterval(u, pad, interval);
      armInterval(u, pad, interval);
      tellSite(u, pad.siteId);
      return;
    }
  }
  padCleared(u, rec.id, tick);
}

/**
 * THE CONDITION OF A CLEARED PAD (9.4, "state"): the vehicle is above
 * `clearAltitude` OVER ITS PAD and more than `clearDistance` FROM IT (the straight line from the pad's point to
 * the vehicle: a vehicle that climbs straight up has left its pad too). Both, each by itself: the rules may
 * state a distance larger than the altitude. Whoever holds the vehicle measures the two (`UniverseHost.range`)
 * and says `padCleared` when this is true, and not before: until then the vehicle is on its pad's record, its
 * interval occupied, its stay running.
 */
export function clearOfPad(u: Pick<UniverseCore, 'rules'>, height: number, distance: number): boolean {
  return (height > u.rules.pads.clearAltitude && distance > u.rules.pads.clearDistance);
}

/** A point on the ground is inside a pad's keep-out radius (the great-circle distance on the body's reference sphere: the one measure range safety and the clearance of a pad share). */
function inKeepOut(u: Pick<UniverseCore, 'system'>, pad: Pick<PadRec, 'bodyId' | 'latitude' | 'longitude' | 'keepOutRadius'>, point: { latitude: number; longitude: number }): boolean {
  const c = Math.sin(point.latitude) * Math.sin(pad.latitude) + Math.cos(point.latitude) * Math.cos(pad.latitude) * Math.cos(point.longitude - pad.longitude);
  return !(Math.acos(Math.max(-1, Math.min(1, c))) * u.system.body(pad.bodyId).radius > pad.keepOutRadius);
}

/**
 * A PAD IS NOT CLEARED WHILE ITS LAUNCHER STILL THREATENS IT (9.4; the lead's rule of 2026-12-03, amending item 1
 * of request universe-directory-12). `padCleared` is said only when the vehicle is above `clearAltitude` over the
 * pad AND beyond `clearDistance` (`clearOfPad`) AND (above `rangeSafetyAltitude` OR its instantaneous impact point
 * is outside that pad's keep-out). No new number: the three exist. The safing runs from there.
 *
 * WHY. The next in the queue is seated at the safing's end, and from that tick the pad is another's for range
 * safety (`launchedFrom`). A slow, heavy, honest ascent (thrust-to-weight 1.3, a late pitch-over) is still below
 * `rangeSafetyAltitude` with its impact point on the pad it left a safing after it passed `clearAltitude`: the
 * seat of the pilot behind it destroyed a nominal launch. With this condition the pad is given away only when the
 * launcher is out of the range's reach or no longer aimed at the pad, so a launcher can meet "another vehicle on
 * its pad" only by COMING BACK towards it after it was clear, which is what range safety is for.
 *
 * `altitude` and `impact` are what `rangeSafety` is handed (the height over the reference sphere; the point the
 * host computed, null when its conic meets no ground): the two rules judge by the same measure.
 */
export function threatensPad(u: Pick<UniverseCore, 'rules' | 'system'>, pad: Pick<PadRec, 'bodyId' | 'latitude' | 'longitude' | 'keepOutRadius'>, altitude: number, impact: { latitude: number; longitude: number } | null): boolean {
  return altitude < u.rules.pads.rangeSafetyAltitude && impact !== null && inKeepOut(u, pad, impact);
}

/** The clamps of a vehicle on its pad let go at `tick`. */
export function liftedOff(u: UniverseCore, vesselId: string, tick: number): void {
  const rec = u.vessels.get(vesselId);
  if (!rec || rec.liftoffTick !== null) return;
  rec.liftoffTick = tick;
  u.writeRow(rec);
}

/**
 * The vehicle has cleared its pad (above `clearAltitude` and more than `clearDistance` away: `clearOfPad`) or
 * was destroyed (`padVehicleGone`), at `tick` of the pad's clock: safing runs for `safingTime`, then wreckage
 * inside the keep-out radius is removed and the pad is free.
 */
export function padCleared(u: UniverseCore, vesselId: string, tick: number): boolean {
  const rec = u.vessels.get(vesselId);
  const found = rec ? intervalOf(u, rec) : null;
  if (!rec || !found || found.interval.phase === 'safing') return false;
  const { pad, interval } = found;
  rec.pad = null;
  rec.clearedTick = tick;
  // (A craft that no clamps held tells of no lift-off.)
  rec.liftoffTick ??= tick;
  interval.phase = 'safing';
  interval.graceUntilUpMs = null;
  pad.timetable.setEnd(interval, tick + ticksOf(u.rules.pads.safingTime));
  writeInterval(u, pad, interval);
  armInterval(u, pad, interval);
  // The wait behind it is known to the tick now: whoever waits is told when that moved the estimate.
  tellSite(u, pad.siteId);
  return true;
}

/**
 * "OR DESTROYED" (9.4): a vehicle that is removed from the universe while it stands on its pad's record (it blew
 * up there, or on its way up before the condition of `clearOfPad`) has cleared its pad at that tick: safing
 * runs, the wreckage inside the keep-out goes with it, the pad is free a safing later. (A roll-back is not this:
 * it takes the vehicle off the record first and ends the interval itself.) Called by `Universe.remove` before
 * the row goes.
 */
export function padVehicleGone(u: UniverseCore, rec: VesselRec): boolean {
  if (rec.pad === null) return false;
  const island = rec.islandId !== null ? u.islandRec(rec.islandId) : null;
  const clock = rec.clockId !== null ? u.clockOf(rec.clockId) : null;
  return padCleared(u, rec.id, island ? island.tick : clock ? u.tickOf(clock) : rec.headTick);
}

/** The safing of an interval is over: wreckage inside the keep-out goes, the pad is free. */
function finishSafing(u: UniverseCore, pad: PadRec, interval: PadInterval): void {
  if (interval.phase !== 'safing') return;
  const end = interval.toTick;
  safe(u, pad, end);
  endInterval(u, pad, interval, end, 'cleared');
}

/** Safing: wreckage at rest inside the keep-out radius is removed (reason `recovered`); a reserved piece waits for its release (U4). */
function safe(u: UniverseCore, pad: PadRec, tick: number): void {
  // Wreckage: what rests there with nobody aboard, passive or still a member of an island (the clamps and
  // stages a launch leaves on its pad are members of the launcher's island until that lets them go: with the
  // keep-out closed by ANY vessel at rest, lead decision F15, they would hold the pad a rest-recovery time longer).
  // A craft with its pilot aboard is no wreckage: the range tells its pilot and recovers it by `recoverResting`.
  for (const rec of restingRows(u, [pad])) {
    if (rec.headTick > tick || !insideKeepOut(u, pad, rec) || u.pilotsAboard(rec.id, true).length > 0) continue;
    if (rec.reservation !== null) {
      const list = u.deferred.get(rec.id) ?? [];
      list.push({ kind: 'safing', reason: 'recovered' });
      u.deferred.set(rec.id, list);
    } else removeVessel(u, rec, 'recovered', rec.islandId !== null);
  }
}

/**
 * Anything at rest inside a keep-out radius is recovered after `restRecoveryTime` of ticks (9.4). Called
 * with the live tick; a vessel that stands on its own pad in its interval is not "at rest in a keep-out".
 */
export function recoverResting(u: UniverseCore): string[] {
  const out: string[] = [];
  const after = ticksOf(u.rules.pads.restRecoveryTime);
  const pads = [...padsOf(u).values()];
  for (const rec of restingRows(u, pads)) {
    const pad = pads.find((p) => insideKeepOut(u, p, rec));
    if (!pad) {
      rec.restSinceTick = null;
      continue;
    }
    // WHEN IT CAME TO REST THERE, on the clock it is on: a passive row at its head; a vessel of an island at the
    // tick this pass first found it inside the keep-out (its head moves with every report of its island).
    const island = rec.islandId !== null ? u.islandRec(rec.islandId) : null;
    const now = island ? island.tick : u.liveTick();
    if (island && rec.restSinceTick === null) {
      rec.restSinceTick = now;
      // THE PILOT ABOARD IS TOLD (lead decision F15): the range's notice, with the time left.
      const pilots = u.pilotsAboard(rec.id).map((p) => p.accountId);
      if (pilots.length > 0) u.effect({ kind: 'notice', accountIds: pilots, notice: 'range', text: `RANGE: inside the keep-out of pad ${pad.padId}: move clear, or the craft is recovered in ${Math.round(u.rules.pads.restRecoveryTime)} s`, vesselIds: [rec.id], untilUpMs: null });
    }
    const since = island ? rec.restSinceTick! : rec.headTick;
    if (now - since < after) continue;
    if (removeVessel(u, rec, 'recovered', island !== null) === 'removed') out.push(rec.id);
  }
  // The queues that waited for a keep-out are served: a pad may be free now.
  if (out.length > 0) for (const key of [...new Set(u.queue.map((q) => `${q.request.site}\n${q.clockId}`))].sort()) serveQueue(u, key.split('\n')[0]!, key.split('\n')[1]!);
  return out;
}

/** After a disconnect on the pad the vehicle is rolled back after `disconnectGrace` of up-time (9.4). */
export function padSocketLost(u: UniverseCore, accountId: string): void {
  const pilot = u.pilot(accountId);
  const rec = pilot?.vesselId ? u.vessels.get(pilot.vesselId) : null;
  const found = rec ? intervalOf(u, rec) : null;
  if (!found || found.interval.phase === 'safing') return;
  const { pad, interval } = found;
  interval.graceUntilUpMs = u.up + u.rules.pads.disconnectGrace * 1000;
  writeInterval(u, pad, interval);
  armInterval(u, pad, interval);
}

export function padSocketBack(u: UniverseCore, accountId: string): void {
  const pilot = u.pilot(accountId);
  const rec = pilot?.vesselId ? u.vessels.get(pilot.vesselId) : null;
  const found = rec ? intervalOf(u, rec) : null;
  if (found && found.interval.graceUntilUpMs !== null) {
    found.interval.graceUntilUpMs = null;
    writeInterval(u, found.pad, found.interval);
    armInterval(u, found.pad, found.interval);
  }
  const entry = u.queue.find((q) => q.accountId === accountId);
  if (!entry) return;
  // A resume inside the grace keeps the place: the directory states it again. And the session is there again:
  // a pad that freed while it was not, and that nobody behind it took, is its own now (N7).
  entry.toldPosition = 0;
  serveQueue(u, entry.request.site, entry.clockId);
}

/**
 * The launched craft at the top of the lineage of everything a row is made of: a launched craft is its own (its
 * vessel id is its craft id); a piece it shed is named after it (`<launched craft>~<root part>`,
 * its craft `<launched craft>.<root part>`); an assembly has those of its craft. A vehicle is seated once, and
 * the interval of its launch is named by this id (`intervalName`).
 */
function launchersOf(rec: VesselRec): Set<string> {
  const out = new Set<string>([rec.id]);
  for (const c of rec.crafts) out.add(launchedCraftId(c.craftId));
  const tilde = rec.id.indexOf('~');
  if (tilde > 0 && !isAssemblyId(rec.id)) out.add(rec.id.slice(0, tilde));
  return out;
}

/**
 * THE PAD A VEHICLE WAS LAUNCHED FROM IS NOT "ANOTHER PAD" UNTIL ANOTHER VEHICLE'S INTERVAL HAS BEGUN ON IT (9.4;
 * the lead's decision of 2026-12-02 on request universe-directory-12). The end of the launcher's own safing does
 * not make its pad another's: a rocket a safing after its clearance is a few hundred metres over the pad it
 * left, its impact point on it, and nobody is there to protect. The pad is another's from the tick somebody else
 * is seated there (an interval after the launcher's that has begun at `tick` of the vehicle's island: the
 * timetable is one line of ticks across all clocks, 5.9, and a seat booked for ticks that lie ahead stands there
 * from those ticks on). The same holds for what the launcher shed (`launchersOf`).
 *
 * WHAT KEEPS THE LAUNCH: the launcher's interval, by its name, for as long as the timetable holds it. It holds
 * the newest finished interval of a pad until a later one has ended (`PadTimetable.prune`), which is at least
 * as long as this asks for; the interval is written and restored like every other.
 */
function launchedFrom(u: UniverseCore, pad: PadRec, rec: VesselRec, tick: number): boolean {
  const list = pad.timetable.intervals;
  const ids = launchersOf(rec);
  const at = list.findIndex((i) => i.vesselId !== null && ids.has(i.vesselId));
  if (at < 0) return false;
  // (Before the decision: its own pad while its own interval was not done, and no longer.)
  for (let k = at + 1; k < list.length; k++) if (list[k]!.fromTick <= tick) return false;
  return true;
}

/**
 * Range safety (9.4): a vehicle below `rangeSafetyAltitude` whose instantaneous impact point enters
 * ANOTHER pad's keep-out radius is destroyed by the range: a journaled `destruct` input of its island and
 * a server event shown as such. `impact`: the point the host computed, latitude and longitude in rad.
 * The pad it stands on and the pad it was launched from (`launchedFrom`) are not another pad.
 */
export function rangeSafety(u: UniverseCore, vesselId: string, altitude: number, impact: { latitude: number; longitude: number }): boolean {
  const rec = u.vessels.get(vesselId);
  const island = rec?.islandId ? u.islandRec(rec.islandId) : null;
  if (!rec || !island || altitude >= u.rules.pads.rangeSafetyAltitude) return false;
  for (const pad of padsOf(u).values()) {
    if (pad.bodyId !== rec.bodyId || pad.key === rec.pad) continue;
    if (launchedFrom(u, pad, rec, island.tick)) continue;
    if (!inKeepOut(u, pad, impact)) continue;
    islandInput(u, island, { ...stamp(island), kind: 'destruct', vesselId });
    const pilots = u.pilotsAboard(vesselId).map((p) => p.accountId);
    u.effect({ kind: 'notice', accountIds: pilots, notice: 'range', text: `RANGE SAFETY: destroyed, its impact point entered the keep-out of ${pad.padId}`, vesselIds: [vesselId], untilUpMs: null });
    u.effect({ kind: 'log', what: 'rangeSafety', detail: `${vesselId} over ${pad.key}` });
    return true;
  }
  return false;
}

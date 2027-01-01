/**
 * THE SCHEDULE OF AN AUTHORITATIVE ISLAND, AND HOW A REPLICA FOLLOWS IT (the lead's decision
 * of 2026-12-07).
 *
 * THE LAW: WHERE AN AUTHORITATIVE ISLAND INTEGRATES IS PART OF WHAT ITS REPLICAS ARE TOLD. An island advances a tick
 * either by a step (every member integrated: its forces, its thermal state, its step count) or on rails; the two do not
 * give the same bits, so the schedule of steps is state a replica needs.
 *
 * THE RULE, IN THIS ONE PLACE FOR BOTH SIDES:
 *  - A RECORDING ISLAND (`Island.recordOps`) NAMES EVERY TICK IT INTEGRATED: `AdvanceReport.stepped` of each `step()`
 *    that was made. Every one, not only those a replica could not foresee: no rule a replica could apply by itself sees
 *    every reason its server steps (a contact the server follows, which a replica does not solve; an input of another
 *    account, refused or not, which a replica is not given; a lever of another pilot). A stream carries the records as
 *    runs (`joinRuns`); a run is stamped by the operations' rule at `first + count`, the tick the island stood at when it
 *    was complete, so it reaches a replica after the ticks it names: a replica that replays what it was sent reads it
 *    ahead (as it reads the operations' stamps ahead to know where to land).
 *  - A REPLICA THAT HAS BEEN SENT EVERYTHING UP TO A TICK ADVANCES TO IT BY THE SCHEDULE (`followSchedule`): it steps
 *    from exactly the ticks the runs name, and advances on rails everywhere else, its rails advances landing at every
 *    stamp of an operation and every start of a run (it applies the operations stamped k when it stands at k, as
 *    always). Integrating without solving a contact is what a replica does for every member. If the replica cannot
 *    advance on rails where its server did (its own `mustIntegrate()` is true there: a member of its own differs, or
 *    it holds an input its server did not take), the schedule is not followed and `ScheduleError` says where: nothing
 *    is stepped in its place.
 *  - WHAT IT HOLDS: every member no contact follows (no outcome pending) to the bit at every tick both stand at
 *    (tests/unit/docking/schedule.test.ts).
 * A REFUSED INPUT FORCES NO STEP (`dueInputMayStep` of ./inputs.ts): the levers and the navball's reference of an account
 * that is not at the helm are refused by a rails advance as by a step, and the island coasts on.
 * The island's state does not change by any of this: the schedule is in the log, not in the island's bytes.
 *
 * THE CANONICAL CUT (the lead's decision of 2026-12-08 on review 2's finding 5: the law above was not met by what the log
 * tells - a rails advance gives other bits when it is cut elsewhere: a turning member's attitude is carried per advance,
 * the upkeep and with it the Armed tier run at every landing, and a queued input, refused or not, was a landing):
 * IN A SHARED UNIVERSE AN ISLAND ON RAILS LANDS ONLY AT (i) every control tick, (ii) every tick it steps, (iii) every tick a
 * record of its log names (an operation; an accepted input, which steps; an outcome due, at a control tick) - AND NOWHERE
 * ELSE; a refused input is no landing as it is no step. `landingsBetween` is THE ONE RULE the authoritative host and every
 * replica read; the island keeps to it under `Island.canonicalCut` (the host's setting: it then does not land off the cut);
 * a replica follows it with `followSchedule(island, log, target, { cut: 'canonical' })`, landing at every control tick
 * however long its call. What holds: an island advanced by the cut in passes of any length, and a replica that follows its
 * log by the cut at any interval, are one hash in the replicated form at every control tick
 * (tests/unit/docking/canonicalCut.test.ts). Without the cut (a LocalSession; a server and a client that have not switched
 * together: requests universe-directory and netcode-client of 2026-12-08) everything lands as before.
 *
 * THE CUT'S GRID SCALES WITH THE ISLAND'S CLOCK RATE (the lead's correction of 2026-12-08: a grid of every control tick is
 * 30 landings a second of SIMULATED time - at a rate of 1,000 that is 30,000 a second of real time, at the rails warp's
 * 10,000,000 three hundred million, and a host that lands so never finishes a pass): ON RAILS AN ISLAND LANDS AT THE
 * MULTIPLES OF `cutStride(rate)` - the control interval times its rate (whole, never under one control interval) - at every
 * tick it steps, at every tick a record of its log names, and at every tick its rate changes (a `rate` input: it is applied
 * at its tick, and a due input of that kind makes the island step there, so it is a run of the log and a landing). The
 * landings in a second of REAL time are so bounded at any warp (30 at a whole rate, under 60 at any rate of 1 or more), and
 * both sides compute them: THE RATE IS THE ISLAND'S OWN STATE (`Island.rate`, in its bytes; changed only by the `rate`
 * input, which a replica is given as its server was).
 *
 * A CLOCK'S JUMP IS ONE LANDING (the lead's decision of 2026-12-08): the
 * host gives the island a `jump` input at the jump's stamp S, where the island stands, naming the tick T the directory holds
 * it at; from S the island's next landing under the cut is T in place of the next tick of its grid (`Island.jumpTo`, state
 * in its bytes, which a replica is given as its server was), and from T the grid of the rate in force goes on. Before it a
 * jump under the cut was one landing a stride (an hour at rate 1: 108,000 landings; 30 days: 7.8e7). The jump lifts the
 * grid's bound and nothing else: the island's own events, its queued inputs, its merge tick and the records of its log
 * still land it on the way, and it goes on to T from each. `Island.nextCutTick()` is the island's next landing of the grid,
 * its jump in force (or due where it stands) read; `landingsBetween` reads the log's jumps (`ScheduleLog.jumps`) as it reads
 * its rate changes.
 * WHY NOT THE `rate` INPUT (asked by the lead first): a rate does not state a jump. Its grid is the multiples of the stride
 * counted from tick 0, not from the stamp (a rate of (T - S) / 4 lands at T only when T is a multiple of its stride and no
 * multiple lies between); a due `rate` input makes the island STEP ('always': a jump makes no step); it takes a second input
 * at T to give the rate back, itself a step; and the rate is read as the clock's rate by more than the grid (the universe
 * copies it into the islands it makes, a replica holds its server's clock rates by it).
 */
import { CONTROL_TICKS } from '../clock';
import type { AdvanceReport, AppliedOp, Island, SteppedRun } from './api';

/** The replica could not follow its server's schedule at `tick` (it would integrate where the server advanced on rails). */
export class ScheduleError extends Error {
  readonly tick: number;
  constructor(tick: number, detail: string) {
    super(`island schedule: ${detail}`);
    this.name = 'ScheduleError';
    this.tick = tick;
  }
}

/** The records joined into runs: adjacent and overlapping runs are one; in the order of their first tick. */
export function joinRuns(records: readonly SteppedRun[]): SteppedRun[] {
  const sorted = records.filter((r) => r.count > 0).sort((a, b) => a.first - b.first);
  const out: SteppedRun[] = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && r.first <= last.first + last.count) last.count = Math.max(last.count, r.first + r.count - last.first);
    else out.push({ first: r.first, count: r.count });
  }
  return out;
}

/** The runs name `tick`: the server stepped from it. */
export function steppedAt(runs: readonly SteppedRun[], tick: number): boolean {
  for (const r of runs) if (tick >= r.first && tick < r.first + r.count) return true;
  return false;
}

/** The island's clock rate from `tick` on: a `rate` input applied at that tick (a record of the log: `ScheduleLog.rates`). */
export interface RateRecord {
  tick: number;
  rate: number;
}

/** A clock's jump: a `jump` input applied at `tick` - a landing of its own - whose next landing is `toTick` (a record of the log: `ScheduleLog.jumps`). */
export interface JumpRecord {
  tick: number;
  toTick: number;
}

/**
 * What a replica has been sent of its server's log: the operations in the order they were reported, and the runs
 * (`joinRuns`). Both are consumed as the replica passes them. `rates`: the island's rate changes, in tick order (a replica
 * that is given its server's `rate` inputs holds them in its own island and need not list them; the one rule reads both).
 * `jumps`: the island's jumps, in tick order, as the rates (a replica given the `jump` inputs holds the one in force,
 * `Island.jumpTo`).
 */
export interface ScheduleLog {
  ops: AppliedOp[];
  runs: SteppedRun[];
  rates?: RateRecord[];
  jumps?: JumpRecord[];
}

/** The first control tick after `tick`. */
export function nextControlTick(tick: number): number {
  return (Math.floor(tick / CONTROL_TICKS) + 1) * CONTROL_TICKS;
}

/**
 * THE STRIDE OF THE CUT'S GRID AT A CLOCK RATE, ticks: the control interval times the rate, whole (its integer part), and
 * never under one control interval (a rate under 1, or 0, lands at every control tick: as at 1, no more often in real time).
 */
export function cutStride(rate: number): number {
  return rate > 1 ? CONTROL_TICKS * Math.floor(rate) : CONTROL_TICKS;
}

/** The first tick of the cut's grid at `rate` after `tick` (a multiple of `cutStride(rate)`). */
export function nextGridTick(tick: number, rate: number): number {
  const stride = cutStride(rate);
  return (Math.floor(tick / stride) + 1) * stride;
}

/** How many ticks of that grid lie after `from`, up to `to`. */
export function gridTicksIn(from: number, to: number, rate: number): number {
  const stride = cutStride(rate);
  return Math.floor(to / stride) - Math.floor(from / stride);
}

/**
 * THE LANDINGS BETWEEN TWO TICKS BY THE CANONICAL CUT (this file's top): every tick in (`from`, `to`] that is a tick of the
 * grid of the rate in force there (`rate` at `from`, then each of the log's `rates` from its tick: a multiple of
 * `cutStride`), the first tick of a run of the log or the tick after its last (its stamp: where the island stands when the
 * run is complete), the stamp of an operation of the log, or the tick of a rate change - in order, each once. With an
 * empty log at rate 1: the control ticks, which is where a host lands an island that coasts. (An island's own events - a
 * conic's, an Armed member's - are found by every holder of its states alike and land it there too: they need no record.)
 * A CLOCK'S JUMP: `jumpTo` is the jump in force at `from` (`Island.jumpTo`), and each of the log's `jumps` is one applied at
 * its tick (a landing of its own): while a jump is in force no tick of the grid is a landing; its `toTick` is, and from
 * there the grid of the rate in force goes on. (A jump record whose `toTick` is not after its tick is a refused one: no
 * landing, nothing changed.)
 */
export function landingsBetween(from: number, to: number, log: { readonly ops: readonly { tick: number }[]; readonly runs: readonly SteppedRun[]; readonly rates?: readonly RateRecord[]; readonly jumps?: readonly JumpRecord[] }, rate = 1, jumpTo: number | null = null): number[] {
  const out = new Set<number>();
  const take = (t: number): void => {
    if (t > from && t <= to) out.add(t);
  };
  // The stretches of one rate and one jump: from `from` at `rate` (and `jumpTo`), and from each rate change or jump in
  // (from, to] (in tick order; a rate change before a jump of the same tick: they change different things).
  let start = from;
  let r = rate;
  let jump = jumpTo !== null && jumpTo > from ? jumpTo : null;
  /** The grid's landings in (a, b] at the rate and jump in force from a: none while the jump holds past b; else its tick, then the grid from there. */
  const grid = (a: number, b: number): void => {
    let t0 = a;
    if (jump !== null) {
      if (jump > b) return;
      out.add(jump);
      t0 = jump;
      jump = null;
    }
    for (let t = nextGridTick(t0, r); t <= b; t += cutStride(r)) out.add(t);
  };
  type Change = { tick: number; rate: number } | { tick: number; toTick: number };
  const changes: Change[] = [...(log.rates ?? []), ...(log.jumps ?? [])].filter((x) => x.tick > from && x.tick <= to).sort((a, b) => a.tick - b.tick || ('rate' in a ? 0 : 1) - ('rate' in b ? 0 : 1));
  for (const c of changes) {
    if (!('rate' in c) && !(c.toTick > c.tick)) continue;
    grid(start, c.tick);
    take(c.tick);
    start = c.tick;
    if ('rate' in c) r = c.rate;
    else jump = c.toTick;
  }
  grid(start, to);
  for (const run of log.runs) {
    take(run.first);
    take(run.first + run.count);
  }
  for (const o of log.ops) take(o.tick);
  return [...out].sort((a, b) => a - b);
}

/**
 * The first landing by the canonical cut after `from`, no later than `to` (`to` when there is none before it): the grid of
 * the island (`Island.nextCutTick`: its jump in force or due now, else the grid of its rate, in force from `from` until a
 * rate change or a jump, each a landing of its own), a run's first tick or stamp, an operation's stamp, a rate change or a
 * jump of the log.
 */
function nextLanding(from: number, to: number, log: ScheduleLog, island: Island): number {
  let t = Math.min(to, island.nextCutTick());
  for (const r of log.runs) {
    if (r.first > from && r.first < t) t = r.first;
    const end = r.first + r.count;
    if (end > from && end < t) t = end;
  }
  for (const o of log.ops) if (o.tick > from && o.tick < t) t = o.tick;
  for (const c of log.rates ?? []) if (c.tick > from && c.tick < t) t = c.tick;
  for (const c of log.jumps ?? []) if (c.tick > from && c.tick < t && c.toTick > c.tick) t = c.tick;
  return t;
}

/** How a replica follows (`followSchedule`): 'stamps' (the default, as before) or 'canonical' (THE CANONICAL CUT). */
export interface FollowOptions {
  cut?: 'stamps' | 'canonical';
}

/**
 * A REPLICA'S ADVANCE BY ITS SERVER'S SCHEDULE, to `target` (the rule at this file's top): at every tick it stands at,
 * the operations stamped with it; then a step where the runs name the tick, else a rails advance to the next stamp,
 * the next run's start or `target`, whichever comes first (the island itself may land earlier, at an event of its
 * own, and goes on from there). Returns the reports of its advances; stops early on a held advance (the island waits
 * for its ground) and throws `ScheduleError` where it cannot advance on rails where the server did.
 * `{ cut: 'canonical' }`: BY THE CANONICAL CUT - every rails advance ends at the next landing (`landingsBetween`: a tick of
 * the grid of the island's rate - its own state, `Island.rate` - or the tick of its jump in force, `Island.jumpTo`; a run's
 * first tick or stamp, an operation's stamp, a rate change or a jump), so the replica lands at every tick of the grid
 * however long the call, and at a jump's tick in one advance, as its server (under `Island.canonicalCut`) did.
 */
export function followSchedule(island: Island, log: ScheduleLog, target: number, options: FollowOptions = {}): AdvanceReport[] {
  const canonical = options.cut === 'canonical';
  const reports: AdvanceReport[] = [];
  for (;;) {
    while (log.ops.length > 0 && log.ops[0]!.tick <= island.tick) island.applyReported(log.ops.shift()!);
    while (log.runs.length > 0 && log.runs[0]!.first + log.runs[0]!.count <= island.tick) log.runs.shift();
    while (log.rates !== undefined && log.rates.length > 0 && log.rates[0]!.tick <= island.tick) log.rates.shift();
    while (log.jumps !== undefined && log.jumps.length > 0 && log.jumps[0]!.tick <= island.tick) log.jumps.shift();
    const now = island.tick;
    if (now >= target) return reports;
    let report: AdvanceReport;
    if (steppedAt(log.runs, now)) report = island.step();
    else {
      let to = target;
      // (A rails advance applies no input that changes the rate: one due here makes the island step, and its run says so. A
      // jump due here is applied by the advance itself, which then lands at its tick: the island's own bound.)
      if (canonical) to = nextLanding(now, target, log, island);
      if (log.ops.length > 0) to = Math.min(to, log.ops[0]!.tick);
      for (const r of log.runs) if (r.first > now) to = Math.min(to, r.first);
      if (island.mustIntegrate()) throw new ScheduleError(now, `the replica must integrate at tick ${now}, where its server advanced on rails`);
      report = island.advanceTo(to);
    }
    if (report.held) return reports;
    if (island.tick === now) throw new ScheduleError(now, `the replica did not advance from tick ${now}`);
    reports.push(report);
  }
}

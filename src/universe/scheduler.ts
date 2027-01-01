/**
 * The scheduler interface of docs/ARCHITECTURE.md 6.1 and 6.2: THE CALLER SAYS HOW MUCH UP-TIME IT HAS
 * (`StepBudget`), the universe answers which island may be stepped to which tick (`IslandPlan`) and where an
 * input stamped for a tick is applied (`InputAcceptance`). Nothing here steps anything or reads a clock: the
 * executors (the real-time lane, the trailing batches, the deferred lane) are the host's (`UniverseHost` in
 * process, server/ on a shard).
 *
 *   lane          real time: an island with vessels of two or more owners, any island in contact, every
 *                 island while `lagCap` is 0. Trailing: every other single-owner island. Deferred: an
 *                 un-paced run (a clock nobody is on that paces a fate, U13).
 *   targetTick    where the island's clock stands at the budget's up-time (its committed tick, U7).
 *   limitTick     the earliest of `targetTick`, the pending merge tick (6.1) and a hold: an island that is
 *                 held (a reservation answer, terrain, its pilots) stays at its tick (U18).
 *   lagTicks L    0 in the real-time lane, under a threshold watch and once `tau <= lagZeroTau`; else
 *                 min(lagCap, tau / lagTauDivisor), where `tau` is the smallest reach time to a solid vessel
 *                 of another owner (the island's own measurement: `IslandFacts.tau`).
 *   dueTick       the tick the island must have reached now: `targetTick - L`, never past `limitTick`.
 *
 * An input stamped for tick k is applied at k when it arrives before the island steps k, and at the island's
 * tick when it arrives later (a late command is re-timed, never refused for being late); a stamp beyond
 * `clock(up) + roundTripAllowance` is dropped. Every accepted input is acknowledged with its applied tick.
 */
import type { InputAcceptance, IslandFacts, IslandPlan, Lane, StepBudget } from '@/core/contracts/universe';
import { CONTROL_TICK_STEPS } from '@/core/contracts/sim';
import { committedTick, scheduleTick } from './clock';
import type { UniverseCore } from './core';
import { peopleOf } from './islands';
import { TPS, ticksOf, type ClockRec, type IslandRec } from './records';

/** The accounts that own a craft aboard a vessel or a copy of an island, or are there themselves. */
export function ownersInIsland(u: UniverseCore, island: IslandRec): Set<string> {
  const owners = new Set<string>();
  for (const id of island.vessels) {
    const rec = u.vessels.get(id);
    if (rec) for (const o of u.ownersOf(rec)) owners.add(o);
  }
  for (const id of island.copies.keys()) {
    const rec = u.vessels.get(id);
    if (rec) for (const o of u.ownersOf(rec)) owners.add(o);
  }
  for (const { doc } of peopleOf(u, island.id)) owners.add(doc.account);
  return owners;
}

/** The lane an island runs in (6.2). */
export function laneOf(u: UniverseCore, island: IslandRec, clock: ClockRec, facts: IslandFacts): Lane {
  if (clock.unpaced) {
    // NO SLICE OF THE DEFERRED LANE EVER CARRIES AN ISLAND WITH A PILOT ABOARD (the lead's decision of 2026-12-03:
    // a seat ends a fate's unattended run, `sessions.takeSeat`). The lane flies a run as fast as the budget
    // allows: with a pilot in it, seconds of her flight in one slice. A state the rule makes impossible; it is
    // asserted where the lane is given, and again where the executor takes it (`UniverseHost.run`).
    if (clock.members.size > 0) throw new Error(`universe: the un-paced clock "${clock.id}" has a pilot (${[...clock.members.keys()].sort().join(', ')}): island "${island.id}" may not run in the deferred lane`);
    for (const id of island.vessels) if (u.pilotsAboard(id).length > 0) throw new Error(`universe: island "${island.id}" has a pilot aboard "${id}": it may not run in the deferred lane`);
    return 'deferred';
  }
  if (u.rules.time.lagCap <= 0 || facts.inContact) return 'realTime';
  return ownersInIsland(u, island).size >= 2 ? 'realTime' : 'trailing';
}

/** The commit lag of an island, ticks (6.2). */
export function commitLagTicks(u: UniverseCore, lane: Lane, facts: IslandFacts): number {
  if (lane !== 'trailing' || facts.thresholdWatch) return 0;
  const t = u.rules.time;
  if (facts.tau === null) return ticksOf(t.lagCap);
  if (facts.tau <= t.lagZeroTau) return 0;
  return Math.max(0, Math.floor(Math.min(t.lagCap, facts.tau / t.lagTauDivisor) * TPS));
}

/** The plan of one island at the budget's up-time. Null when the island or its clock is gone. */
export function planIsland(u: UniverseCore, islandId: string, budget: StepBudget, facts: IslandFacts): IslandPlan | null {
  const island = u.islands.get(islandId);
  const clock = island ? u.clocks.get(island.clockId) : null;
  if (!island || !clock || island.dissolved) return null;
  const lane = laneOf(u, island, clock, facts);
  const heldFor = [...island.heldFor];
  if (facts.terrainPending && !heldFor.includes('terrain')) heldFor.push('terrain');
  heldFor.sort();
  const tick = facts.tick;
  const targetTick = lane === 'deferred' ? null : Math.max(tick, committedTick(clock, budget.upMs, u.rules));
  let limitTick: number | null = targetTick;
  if (island.mergeTick !== null) limitTick = limitTick === null ? island.mergeTick : Math.min(limitTick, island.mergeTick);
  // Held for a reservation answer, for terrain or for its pilots: it stays where it is (U18). A pending merge
  // holds it only AT the merge tick.
  if (heldFor.some((h) => h !== 'merge')) limitTick = tick;
  if (limitTick !== null && limitTick < tick) limitTick = tick;
  const lagTicks = commitLagTicks(u, lane, facts);
  const due = targetTick === null ? tick : targetTick - lagTicks;
  const dueTick = Math.max(tick, limitTick === null ? due : Math.min(limitTick, due));
  const acceptanceTicks = lane === 'realTime' ? u.rules.time.jitterControlTicks * CONTROL_TICK_STEPS : lagTicks;
  const size = island.vessels.size + island.copies.size;
  return {
    islandId,
    clockId: clock.id,
    epoch: island.epoch,
    lane,
    tick,
    targetTick,
    limitTick,
    dueTick,
    lagTicks,
    acceptanceTicks,
    tau: facts.tau,
    heldFor,
    rails: clock.rate > u.rules.time.physicsWarpMax || !facts.mustIntegrate,
    overBudget: size > u.rules.docking.islandVesselBudget,
  };
}

/** The plans of every island, in the order an executor serves them: the real-time lane first, then trailing, then deferred; by island id within a lane. */
export function planIslands(u: UniverseCore, budget: StepBudget, factsOf: (islandId: string) => IslandFacts | null): IslandPlan[] {
  const out: IslandPlan[] = [];
  for (const id of [...u.islands.keys()].sort()) {
    const facts = factsOf(id);
    const plan = facts ? planIsland(u, id, budget, facts) : null;
    if (plan) out.push(plan);
  }
  const rank: Record<Lane, number> = { realTime: 0, trailing: 1, deferred: 2 };
  return out.sort((a, b) => rank[a.lane] - rank[b.lane] || (a.islandId < b.islandId ? -1 : a.islandId > b.islandId ? 1 : 0));
}

/**
 * Where an input of a pilot stamped for `stampTick` is applied on an island that stands at `islandTick`
 * (6.2): at its stamp when the island has not stepped it yet, else at the island's tick (re-timed). Dropped
 * when the island is unknown, when the sender's epoch is fenced, and when the stamp lies beyond
 * `clock(up) + roundTripAllowance`, which is up-time and so counts more ticks the faster the clock runs: the server never accepts a
 * time the clock cannot have shown.
 */
export function acceptInput(u: UniverseCore, islandId: string, epoch: number, stampTick: number, islandTick: number, budget: StepBudget): InputAcceptance {
  const island = u.islands.get(islandId);
  const clock = island ? u.clocks.get(island.clockId) : null;
  if (!island || !clock || island.dissolved) return { accepted: false, reason: 'unknownIsland' };
  if (epoch !== island.epoch) return { accepted: false, reason: 'fenced' };
  const horizon = Math.max(islandTick, scheduleTick(clock, budget.upMs)) + ticksOf(u.rules.time.roundTripAllowance) * Math.max(1, clock.rate);
  if (!Number.isFinite(stampTick) || stampTick > horizon) return { accepted: false, reason: 'beyondClock' };
  return stampTick >= islandTick ? { accepted: true, appliedTick: stampTick, retimed: false } : { accepted: true, appliedTick: islandTick, retimed: true };
}

/**
 * U18, the vessel budget and overload as DILATION: what an executor that could not bring an island to its due
 * tick says to the directory. `achieved` ticks were stepped where `asked` were due; below one the island runs
 * behind real time at that rate (`fallBehind`), and at one it holds real time again.
 */
export function dilationOf(asked: number, achieved: number): number {
  if (!(asked > 0)) return 1;
  return Math.max(0, Math.min(1, achieved / asked));
}

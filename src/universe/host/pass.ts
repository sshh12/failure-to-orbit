/** The executor: every island toward its plan at the caller's up-time. */
import { CONTROL_TICK_STEPS } from '@/core/contracts/sim';
import type { IslandPlan, StepBudget } from '@/core/contracts/universe';
import { refusalText } from '@/sim/island';
import { upMsAtTick } from '../clock';
import type { HostImpl } from '../host';
import { TPS } from '../records';
import { dilationOf } from '../scheduler';
import { advanceIsland, factsOf, landJump, onClock, rests, stepIsland } from './advance';
import { byId, type HostedIsland, type RunOptions } from './api';
import { settle } from './effects';
import { lookDue, reportIsland, reserveCopies, upkeep } from './formation';
import { epochOf } from './journal';
import { formationHorizon } from './neighbours';
import { warmPads } from './range';
import { putAway, replayTail, touch } from './store';
import { countWait, endWait, holdForTerrain, TERRAIN_GRACE_TICKS, waitsForTerrain } from './terrain';
import { reconcile } from './transfers';
import { lookAtPeople, peopleLookDue, writeDown } from './walkers';
import { firstStepWork, NO_WORK, workBetween, workCounts } from './work';
import { farTick, reportFar } from './world';

/**
 * THE MOST LANDINGS OF ONE ISLAND IN ONE PASS OF THE EXECUTOR. A landing is one turn of the executor's loop on an island: a step, a
 * rails advance, the landing of a jump, a look. A pass of n ticks makes at most about 2n of them, and the rules' largest pass some
 * 9,000; but nothing bounds n, and an absolute tick taken for up-time asks for a pass that never ends. AT THE BOUND THE PASS ENDS
 * WHERE THE ISLAND STANDS: it is behind by U18 like any island its host cannot bring to its tick, and goes on in the next pass; the
 * host counts it and says so (`guardedPasses`, `guardedLast`).
 */
export const PASS_LANDINGS = 65_536;

/**
 * Every island toward its plan at the caller's up-time. An island is stepped while something in it must be integrated and advanced
 * on rails otherwise; it never passes its limit (a pending merge, a hold). `maxSteps` bounds the single steps of one island in this
 * call: an island that does not reach its due tick is BEHIND (U18: it dilates; nothing else is affected), and holds again when it
 * does. A deferred island (an un-paced run) is given `deferredTicks`. Returns the plans it worked from.
 */
export function runPass(host: HostImpl, budget: StepBudget, options: RunOptions = {}): IslandPlan[] {
  if (peopleLookDue(host)) lookAtPeople(host);
  settle(host);
  putAway(host);
  if (host.warming.size > 0) warmPads(host);
  for (const h of host.islands.values()) onClock(host, h);
  const plans = host.u.plan(budget, (id) => factsOf(host, id));
  const maxSteps = options.maxSteps ?? Infinity;
  const maxLandings = options.maxLandings ?? PASS_LANDINGS;
  // (The caller's number, or on a host of a shared universe the rules': `HostOptions.shared`.)
  const stated = options.workPerTick ?? (host.shared ? host.u.rules.contact.islandWorkPerTick : undefined);
  const workPerTick = stated !== undefined ? stated : null;
  const contact = host.u.rules.contact;
  const deferred = options.deferredTicks ?? Math.max(1, Math.round(host.u.rules.time.deferredSlice * TPS));
  /** The islands that rest in this pass (`rests`). */
  const resting = new Set<HostedIsland>();
  for (const plan of plans) {
    const h = host.islands.get(plan.islandId);
    if (!h) continue;
    host.underway = h.island;
    // (What the executor finds of it, behind, waiting or held for terrain, is kept beside it: `hosted`.)
    touch(host, h);
    // NO SLICE OF THE DEFERRED LANE CARRIES AN ISLAND WITH A PILOT ABOARD (a seat ends a fate's unattended run:
    // `sessions.takeSeat`; the directory asserts it of its records in `scheduler.laneOf`, the executor of the
    // island it is about to fly).
    if (plan.lane === 'deferred') {
      for (const m of h.island.members) if (m.pilot !== null || m.attended) throw new Error(`universe host: island "${h.id}" has a pilot aboard "${m.vessel.id}": it may not run in the deferred lane`);
    }
    // A restored island whose journal is not replayed to its end (the ground of its body was refused): that first.
    if (h.tail && !replayTail(host, h)) {
      const refusal = h.island.terrainRefusal();
      if (refusal !== null && plan.lane !== 'deferred') holdForTerrain(host, h, refusalText(refusal));
      countWait(host, h, budget.upMs);
      settle(host);
      continue;
    }
    let limit = plan.limitTick ?? h.island.tick + deferred;
    if (plan.heldFor.includes('reservation')) {
      // U4: THE ISLAND ASKS. A copy that is admitted inside the armed margin at the last control tick of a pass holds the island
      // from that tick, and the plan of a held island does not move it: left to the reports of its steps, nothing would ever ask,
      // and the island would stand for good. In process the answer is immediate: granted, or the copy is gone.
      reserveCopies(host, h, true);
      settle(host);
      const rec = host.u.islands.get(h.id);
      if (host.islands.get(plan.islandId) !== h || !rec) continue;
      if (rec.heldFor.size === 0 && plan.targetTick !== null) limit = h.island.mergeTick !== null ? Math.min(plan.targetTick, h.island.mergeTick) : plan.targetTick;
    }
    const from = h.island.tick;
    let steps = 0;
    // THE WORK THIS ISLAND MAY DO (`RunOptions.workPerTick`): A BUCKET, counted in what the island reports, never in time. Each
    // pass gives it `workPerTick` for every tick of up-time since it was last given, kept up to the pass's allowance. The island
    // steps while its bucket holds anything, and a step's work is taken from it: in ANY window of passes its work is at most their
    // allowances and one step. There is no floor of a step a pass.
    const bucketed = workPerTick !== null;
    let gaveAt: number | null = null;
    if (bucketed) {
      const now = Math.floor((budget.upMs * TPS) / 1000);
      // (The up-time of the pass that gave: what the buckets beside the islands are written against, `hostedDoc`.)
      host.passUpTick = now;
      const w = (h.work ??= { bucket: 0, at: now - Math.max(1, plan.dueTick - from), step: firstStepWork(h.island.members.length, contact) });
      // A CALL THAT GIVES NOTHING TAKES NOTHING: a call at the up-time of the last refill, or before it (`runPassAwaited`'s next
      // round, the shard's trailing lane behind its real-time lane), leaves the bucket as the last refill left it. The cap is of
      // what a refill adds.
      gaveAt = w.at;
      if (now > w.at) {
        const given = workPerTick * Math.max(0, now - w.at);
        // (Kept up to the pass's allowance: an island whose bucket LENDS its step, below, takes a step dearer than a pass
        // whenever its bucket holds anything and pays it from the refills after - the law is then exactly a window's
        // allowances and one step. Up to that step's cost while it waited to cover it, as before the loan.)
        w.bucket = Math.min(w.bucket + given, given);
        w.at = now;
      }
    }
    const work0 = workPerTick !== null ? workCounts(h.island) : NO_WORK;
    const workLimit = workPerTick !== null && !bucketed ? workPerTick * Math.max(1, plan.dueTick - from) : Infinity;
    // (Every turn of this loop is a landing of the island, `PASS_LANDINGS`: at the bound its pass ends where it stands.)
    let landings = 0;
    let guarded = false;
    /** The pass ended for the island's bucket: its work, not anything else, left it where it stands. */
    let starved = false;
    /** The pass ended on the canonical cut: the island's next landing is beyond the tick the pass asked of it. */
    let onCut = false;
    while (host.islands.get(plan.islandId) === h && h.island.tick < limit) {
      if (landings >= maxLandings) {
        guarded = true;
        break;
      }
      landings++;
      // A merge decided while this island ran: it does not step past the merge tick; the other island comes there.
      if (h.island.mergeTick !== null && h.island.tick >= h.island.mergeTick) break;
      if (waitsForTerrain(host, h)) break;
      // Its clock jumped (U8, U9): the island lands where the directory holds it before anything looks at it.
      if (landJump(host, h)) continue;
      if (lookDue(h)) {
        // Formation has not looked yet (a new island, an island that arrived, an island that was held): it does before anything moves.
        upkeep(host, h);
        settle(host);
        continue;
      }
      if (!h.island.mustIntegrate()) {
        // On rails no further than formation can vouch for: nothing comes inside the join distance unseen.
        const look = h.island.tick + formationHorizon(host, h);
        // AN ISLAND THAT RESTS IS NOT MOVED (`rests`): nothing can change it before the clock's tick, so it stands
        // where its last landing left it and nothing is journaled, reported or written for it in this pass.
        if (limit < look && plan.lane !== 'deferred' && rests(host, h, limit)) {
          resting.add(h);
          writeDown(host, h);
          break;
        }
        let stop = Math.min(limit, look);
        if (h.island.canonicalCut) {
          // ON THE CANONICAL CUT THE PASS ENDS ON A LANDING: where the island's next
          // landing - the next tick of the grid of its rate (`nextGridTick`), an event of its own, its merge tick - is
          // beyond the tick the pass asks of it, it stands where it stands (on rails, short of its due tick by less
          // than a stride, never stepped to catch up) and the pass is not short (`onCut`).
          // (The island's next landing of the cut: the next tick of its grid, or of a jump in force - `nextCutTick`.)
          const grid = h.island.nextCutTick();
          const own = h.island.nextEvent();
          if (limit < grid && (own === null || own.tick > limit) && (h.island.mergeTick === null || h.island.mergeTick > limit)) {
            onCut = true;
            break;
          }
          // FORMATION LOOKS ON THE GRID: its horizon is rounded up to the next landing of the cut (a stride is 4 x
          // the rate ticks: at rate 1 never more than the horizon, at the physics warp's 4 at most 12 ticks more). The
          // approach bound is not (`advanceIsland`: a member of another island inside the join distance, a run of the
          // clock): where it falls short of the grid the advance does not move and the island steps, tick by tick,
          // bounded by its work and `PASS_LANDINGS`, each step a landing its log names.
          stop = Math.min(limit, Math.max(look, grid));
        }
        if (advanceIsland(host, h.id, stop) !== null) continue;
      }
      if (steps >= maxSteps || (workLimit !== Infinity && workBetween(work0, workCounts(h.island), contact) >= workLimit)) break;
      // THE BUCKET LENDS ONE STEP: a step that costs more than is left is paid from the next refills. Covered in advance, one dear
      // step (a burst of piece measures as a wreck's pairs meet) would leave the island standing for the rest of the pass with work
      // in hand.
      if (bucketed && h.work!.bucket <= 0) {
        starved = true;
        break;
      }
      const before = bucketed ? workCounts(h.island) : NO_WORK;
      const stepped = stepIsland(host, h.id);
      if (bucketed && host.islands.get(plan.islandId) === h) {
        const spent = workBetween(before, workCounts(h.island), contact);
        h.work!.bucket -= spent;
        if (spent > 0) h.work!.step = spent;
      }
      if (stepped === null || stepped.held) break;
      steps++;
    }
    if (guarded) {
      // THE HOST SAYS SO AND COUNTS IT (`PASS_LANDINGS`): the island is short of its due tick, and behind below.
      h.guarded = (h.guarded ?? 0) + 1;
      host.guardedPasses++;
      host.guardedLast = `universe host: island "${h.id}" made ${landings} landings in one pass, from tick ${from} to ${h.island.tick} of the ${limit} it was asked: the most one pass makes; it goes on in the next pass`;
    }
    if (host.islands.get(plan.islandId) !== h) continue;
    // An island that stands (a clock that is stopped, ground that is awaited) makes no look: what the directory took
    // from it goes back all the same, or it would hold a vessel that another island has by now.
    if (h.island.tick === from && (host.u.islands.get(h.id)?.tick ?? from) <= from) reconcile(host, h);
    // Held for the ground of a body (U18): not an overload. A wait that outlasts the grace, or a refusal, puts the
    // island behind (in the second pass that finds it where it stands: the first asked).
    const waiting = waitsForTerrain(host, h);
    if (waiting) {
      const refusal = h.island.terrainRefusal();
      const grace = options.terrainGraceTicks ?? TERRAIN_GRACE_TICKS;
      const stood = grace === 0 || (h.terrainWait === true && h.island.tick === from);
      if (plan.lane !== 'deferred' && ((stood && (plan.targetTick ?? 0) - h.island.tick > grace) || refusal !== null)) holdForTerrain(host, h, refusal !== null ? refusalText(refusal) : null);
      h.terrainWait = true;
      countWait(host, h, budget.upMs);
      // (What it was given to do in this pass is given again: it makes the ticks good when its ground is in.)
      if (h.work && gaveAt !== null && h.island.tick === from) h.work.at = gaveAt;
      settle(host);
      continue;
    }
    h.terrainWait = false;
    endWait(host, h, budget.upMs);
    if (plan.lane === 'deferred') continue;
    if (h.terrainHold) {
      // The ground is in: its clock runs again from where it stood (it stays behind until its pilots rejoin).
      h.terrainHold = false;
      h.terrainText = null;
      h.behind = false;
      host.u.holder.holdsAgain(h.id, epochOf(host, h.id));
      settle(host);
      continue;
    }
    // U18: an island that cannot hold its clock dilates; it is never refused anything. (A merge decided while it ran: it is due at
    // the merge tick and no further. Waiting there for the other island is no overload: the two are one island at that tick.)
    const due = h.island.mergeTick !== null ? Math.min(plan.dueTick, h.island.mergeTick) : plan.dueTick;
    const asked = due - from;
    // (An island that rests is not short of anything: it is a function of where it stands until something changes it.
    // Nor is one that stands on the canonical cut with its next landing beyond its due tick: it is on time there.)
    const onTime = h.island.tick >= due || (onCut && limit >= due);
    const short = !onTime && plan.heldFor.length === 0 && !resting.has(h);
    // ONE PASS SHORT FOR ITS BUCKET IS LATE, NOT BEHIND: U18 is for an island that CANNOT hold real time. One that a dear step left
    // a tick or two short at the end of one pass stays on its clock, nobody is told, and the next pass brings it to its due tick
    // from the refill. Short at the end of the pass after too, it is behind and its pilots are told.
    const late = short && !h.behind && starved && h.work !== undefined && h.work.late !== true;
    if (h.work) {
      if (late) h.work.late = true;
      else delete h.work.late;
    }
    // (What it held when it fell may be more than it holds now: a clock left at that rate runs ahead of the island, and with
    // it the pages that fly by it.)
    const slower = short && h.behind && due - h.island.tick > CONTROL_TICK_STEPS;
    if (slower || (short && !h.behind && !late)) {
      h.behind = true;
      // THE DILATED CLOCK BEGINS WHERE THE ISLAND STANDS: a stepped island reports at its control ticks, so the directory's record
      // may stand up to a control tick behind it, and the clock `fallBehind` makes is anchored at the record. It is reported where
      // it stands first.
      if ((host.u.islands.get(h.id)?.tick ?? h.island.tick) < h.island.tick) reportIsland(host, h);
      host.u.holder.fallBehind(h.id, Math.min(dilationOf(asked, h.island.tick - from), 1 - Number.EPSILON), 'overload', epochOf(host, h.id));
      if (plan.overBudget && !slower) keepOut(host, h);
    } else if (!short && h.behind && onTime) {
      h.behind = false;
      // (As at the fall: its clock runs again from where it stands, not from its last report.)
      if ((host.u.islands.get(h.id)?.tick ?? h.island.tick) < h.island.tick) reportIsland(host, h);
      host.u.holder.holdsAgain(h.id, epochOf(host, h.id));
    }
    settle(host);
  }
  host.underway = null;
  // The objects of a clock that has no island are brought on with their clock (a Reduced piece, a fate under way).
  // (By clock id: the order the sets were made in is not state.)
  for (const [clockId, far] of [...host.fars].sort((a, b) => byId(a[0], b[0]))) {
    const clock = host.u.clocks.get(clockId);
    if (!clock) {
      // The clock is gone and nothing is left of what it paced: the set is let go, with the bodies it held.
      if (far.objects.every((o) => o.removed)) {
        far.dispose();
        host.fars.delete(clockId);
        host.unwrittenFars.add(clockId);
      }
      continue;
    }
    // (Or whose islands all rest: what moves outside them does not wait for their next landing.)
    if ([...host.islands.values()].some((x) => x.clockId === clockId && !resting.has(x)) || far.terrainHeld()) continue;
    if (!far.moving.some((o) => !o.removed && (o.tier === 'reduced' || o.railsEvent !== null))) continue;
    const tick = clock.unpaced ? farTick(far) + deferred : host.u.tickOf(clock);
    host.unwrittenFars.add(clockId);
    far.advanceTo(tick);
    settle(host);
    reportFar(host, clockId, tick);
    far.compact();
    settle(host);
  }
  // (An island that fell behind in this pass is on its own clock from here.)
  for (const h of host.islands.values()) onClock(host, h);
  return plans;
}

/**
 * `runPass`, and while an island or a far set waits for ground that is ON ITS WAY the loader's promise is awaited and the islands
 * are brought on again, at the same up-time. A refused request is not awaited (nothing is in flight for it): that island holds, the
 * others are where their plans put them. Nothing is polled: every pass but the first follows a settled request.
 */
export async function runPassAwaited(host: HostImpl, budget: StepBudget, options: RunOptions = {}): Promise<IslandPlan[]> {
  for (;;) {
    const plans = runPass(host, budget, options);
    const waits: Promise<void>[] = [];
    for (const h of host.islands.values()) {
      // An island that waits and was not refused waits for a request in flight: the policy's promise is that
      // request's (a refusal has no promise: it is answered, and asked again by its owner's looks).
      if (!waitsForTerrain(host, h) || h.island.terrainRefusal() !== null || (host.fars.get(h.clockId)?.terrainRefusal() ?? null) !== null) continue;
      const p = host.policy.pending();
      if (p !== null) waits.push(p);
    }
    for (const far of host.fars.values()) {
      const p = far.terrainHeld() && far.terrainRefusal() === null ? host.policy.pending() : null;
      if (p !== null) waits.push(p);
    }
    // Nothing waits for an answer that is on its way (what is left, if anything, was refused): done.
    if (waits.length === 0) return plans;
    await Promise.all(waits);
  }
}

/**
 * A piece falls outside every island, on a clock that runs. It is flown a pass at a time and no timer of the directory
 * says so: whoever paces this host goes on making passes until it is down, or it would hang in the air until the next.
 */
export function pieceFalls(host: HostImpl): boolean {
  for (const [clockId, far] of host.fars) {
    if (!far.moving.some((o) => !o.removed && o.tier === 'reduced')) continue;
    const clock = host.u.clocks.get(clockId);
    if (clock && (clock.unpaced || upMsAtTick(clock, host.u.tickOf(clock) + 1) !== null) && !far.terrainHeld()) return true;
  }
  return false;
}

/** The neighbourhood of an island above its vessel budget is closed to new arrivals: its pilots and those near are told. */
export function keepOut(host: HostImpl, h: HostedIsland): void {
  const rec = host.u.islands.get(h.id);
  if (!rec) return;
  const accountIds: string[] = [];
  for (const p of host.u.pilots.values()) if (p.vesselId !== null && rec.vessels.has(p.vesselId)) accountIds.push(p.accountId);
  host.tell('effect', { kind: 'notice', accountIds: accountIds.sort(), notice: 'keepOut', text: 'KEEP OUT: this island is above its vessel budget and runs behind', vesselIds: [...rec.vessels].sort(), untilUpMs: null });
}

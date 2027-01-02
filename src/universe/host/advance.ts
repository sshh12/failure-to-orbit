/** One island moved: a step, a rails advance, a jump, with the host's work after it; and what lets an island rest. */
import { CONTROL_TICK_STEPS } from '@/core/contracts/sim';
import type { IslandFacts } from '@/core/contracts/universe';
import { type AdvanceReport, FarSet, type Island } from '@/sim/island';
import { structureOf } from '@/sim/vessel';
import type { HostImpl } from '../host';
import { DIRECTORY_ACCOUNT } from '../records';
import { absorb } from './absorb';
import type { HostedIsland } from './api';
import { approachHorizon, mergePass } from './approach';
import { tendBroken } from './brokenStep';
import { farSaid, settle } from './effects';
import { upkeep } from './formation';
import { appliedQueued } from './inputs';
import { flushRun, giveInput, writeRow } from './journal';
import { coastingBy, restingBy } from './neighbours';
import { rangeLookDue } from './range';
import { farStateAt, memberStateAt } from './states';
import { batchDue, checkpointDue, touch, writeCheckpoint } from './store';
import { waitsForTerrain } from './terrain';
import { awaitsMoveIn } from './transfers';
import { farSetOf } from './world';

/** The report of an advance that was not made because an object of the island's clock waits for its body. */
export function heldReport(): AdvanceReport {
  return { events: [], ops: [], commands: [], departures: [], arrivals: [], replan: [], incompleteTerrain: false, held: true, frameChange: null };
}

/** One tick of an island (and of the objects of its clock outside it), with the host's work after it. Null for an unknown island. */
export function stepIsland(host: HostImpl, islandId: string): AdvanceReport | null {
  const h = host.islands.get(islandId);
  if (!h) return null;
  // (A restored island whose journal is not replayed to its end yet stands: `replayTail`.)
  if (h.tail) return heldReport();
  onClock(host, h);
  host.policy.throwIfBroken();
  const far = farSetOf(host, h.clockId);
  // AN OBJECT IT PACES OUTSIDE ITS ISLANDS THAT WAITS FOR ITS BODY WAITS BY ITSELF: its events and its Reduced steps are made at
  // their own instants when the body is in, and the island steps on. (Asked all the same: a refused request is asked again here.)
  far.terrainHeld();
  // Nor does an island a vessel of its own has not moved into yet (`moveIn`: it waits for its body in a far set).
  if (host.movingIn.size > 0 && awaitsMoveIn(host, h)) return heldReport();
  // (The step applies the inputs queued for this tick first.)
  if (host.queuedInputs.size > 0) appliedQueued(host, h);
  // (A step the island's state does not force - short of the cut, where its rails advance was not made: the approach
  // bound - is one a replay cannot tell from a landing the rule implies: its run is written, `writeRow`.)
  if (h.island.canonicalCut && !h.island.mustIntegrate()) h.unforced = true;
  const report = h.island.step();
  if (report.held) {
    // THE ADVANCE WAS NOT MADE (the island waits for the ground of its body): no step is counted or journaled;
    // what the inputs that were due did is told.
    absorb(host, h, report);
    settle(host);
    return report;
  }
  h.stepRun++;
  h.stepped++;
  h.unwritten = (h.unwritten ?? 0) + 1;
  touch(host, h);
  far.step(h.island.tick);
  afterAdvance(host, h, report, false);
  return report;
}

/**
 * A rails advance of an island toward `tick`: it lands there or earlier (an event of the island, a queued
 * input, the merge tick, an Armed member's wake-up, the entry of a vessel of its clock that needs a run), and
 * not at all while something in it must be integrated. `island.tick` says where it landed; the journal
 * holds that tick.
 */
export function advanceIsland(host: HostImpl, islandId: string, tick: number): AdvanceReport | null {
  const h = host.islands.get(islandId);
  if (!h || h.tail || !(tick > h.island.tick) || h.island.mustIntegrate()) return null;
  host.policy.throwIfBroken();
  onClock(host, h);
  const far = farSetOf(host, h.clockId);
  // (Its answer holds no island: asked so that a request the authority refused is made again.)
  far.terrainHeld();
  if (host.movingIn.size > 0 && awaitsMoveIn(host, h)) return null;
  // (Never past the moment a member of another island of the clock could be inside the join distance.)
  return railsAdvance(host, h, far, Math.min(tick, far.nextRunTick(), h.island.tick + approachHorizon(host, h, tick - h.island.tick)));
}

/**
 * THE CLOCK OF THIS ISLAND JUMPED (U8, U9). The directory holds the island at a later tick than it stands at. Until it stands there
 * too the two disagree about WHEN it is, so it comes there on rails, in one advance, before it is reported, formed or stepped:
 * formation between the two ticks would admit what is near the island where it WAS under the solid window of where it WILL be. The
 * jump itself was screened (U10): no formation horizon applies to it. False when there is nothing to land, or when the island
 * cannot go on rails: it then comes forward by its steps, and reports and forms when it has arrived (`upkeep`).
 */
export function landJump(host: HostImpl, h: HostedIsland): boolean {
  const rec = host.u.islands.get(h.id);
  if (!rec || !(rec.tick > h.island.tick) || h.island.mustIntegrate()) return false;
  onClock(host, h);
  const far = farSetOf(host, h.clockId);
  far.terrainHeld();
  if (host.movingIn.size > 0 && awaitsMoveIn(host, h)) return false;
  // A JUMP IS ONE LANDING: under the canonical cut the island is told where its next landing is by the `jump` input, stamped WHERE
  // IT STANDS (at the directory's tick it would name its own tick and be refused), and one rails advance lands there. The input is
  // the fact, journaled and carried to replicas; the advance is a landing the rule implies. Not again while the island holds that
  // jump: it landed short of it at an event of its own and goes on to it.
  if (h.island.canonicalCut && h.island.jumpTo !== rec.tick) {
    const receipt = giveInput(host, h, { tick: h.island.tick, accountId: DIRECTORY_ACCOUNT, seq: host.u.nextInputSeq(h.id) ?? 0, kind: 'jump', toTick: rec.tick });
    if (receipt.report) absorb(host, h, receipt.report);
  }
  return railsAdvance(host, h, far, rec.tick) !== null;
}

/**
 * WHEN THE HOST MOVES AN ISLAND: only when
 *   1. a member must be integrated (`mustIntegrate`): every tick, as the scheduler allows;
 *   2. an event of its own is due by the clock's tick: a queued input, the entry or the ground of its member's conic, its merge
 *      tick;
 *   3. the directory holds it at a later tick (a jump: `landJump`), or holds it for a reservation;
 *   4. formation must look again (`formationHorizon`);
 *   5. a pilot's input reaches it (`rouse`: it is brought to its clock's tick first, so the input is judged against the tick it is
 *      given at);
 *   6. somebody in it moves by themselves, or it holds more than one vessel and not all of them stand held on their ground (`apart`): the tests of its Armed members are the island's own schedule, which it does not show;
 *   7. it pumps from or to a tank that is not in it: how far it has come is booked there when the line parts, whoever parts it;
 *   8. the range must look at a launch that begins, counts or is called off on its pad (`rangeLookDue`).
 * OTHERWISE IT RESTS: it stands at the tick of its last landing and is, with everything a session draws of it, a pure function of
 * that state. Nothing is journaled, reported or written; the next call on it is ONE rails advance to whichever of the above comes
 * first. It is not behind (U18) while it rests. True when island `h` rests up to `limit`.
 * Not asked: the run of a ship of its clock that meets the air. The directory starts that run by its own timer before any island is
 * moved, and a ship that must wait for it waits AT ITS ENTRY TICK whatever tick the far set is brought to.
 */
export function rests(host: HostImpl, h: HostedIsland, limit: number): boolean {
  const island = h.island;
  if (!apart(island) || island.mergeTick !== null || h.behind || !island.everybodyRests()) return false;
  if (island.members.some((m) => m.vessel.flows.some((f) => f.line !== undefined && f.rate > 0))) return false;
  // (What somebody on foot is about to do is no landing of the island's own: it is done at the next one.)
  if (island.persons.length > 0 && island.queued().some((i) => i.tick <= limit)) return false;
  const next = island.nextEvent();
  if (next !== null && next.tick <= limit) return false;
  const look = rangeLookDue(host, h);
  return look === null || look > limit;
}

/** Its vessels are nothing to each other for as long as nothing is done to them: there is one, or each is held where it stands. */
export const apart = ({ members, captures }: Island): boolean => members.length < 2 || (captures.length === 0 && members.every((m) => m.vessel.hold !== null));

/** The rails advance itself, to `landing` or the island's own earlier stop, with the host's work after it. Null when the island did not move. */
export function railsAdvance(host: HostImpl, h: HostedIsland, far: FarSet, landing: number): AdvanceReport | null {
  if (!(landing > h.island.tick)) return null;
  const from = h.island.tick;
  // (The steps before this advance are written first: the journal is the order of the calls.)
  flushRun(host, h);
  // (The advance applies the inputs queued for this tick first, whether or not it moves.)
  if (host.queuedInputs.size > 0) appliedQueued(host, h);
  // (Under the canonical cut: the landing the rule gives an advance that begins here, `implied` below.)
  const cut = h.island.canonicalCut ? h.island.nextCutTick() : null;
  // (Who is in the Armed tier AS THE ADVANCE BEGINS: `implied` below. Reading the members brings an Armed one to this tick,
  // which is a function of the tick alone - as every read of it, and the checkpoint's, does.)
  const armedBefore = cut !== null && h.island.members.some((m) => m.mode === 'armed');
  const report = h.island.advanceTo(landing);
  if (report.held) {
    // Not made (the ground of the island's body is not in): nothing is journaled as an advance.
    absorb(host, h, report);
    settle(host);
    return null;
  }
  // A LANDING THE RULE IMPLIES IS NOT WRITTEN. Under the canonical cut an island on rails lands where its state says (the next tick
  // of its grid or of its jump, an event of its own) whatever it is asked beyond that: such a landing is A FUNCTION OF THE ISLAND'S
  // STATE, and a replay lands there by the same rule (`fillByRule`). Nor does it make a batch of its own (`afterAdvance`). Not with
  // an Armed member, AT THE ADVANCE'S START OR AFTER IT: its tier's look-ahead runs as far as the advance was ASKED, which the rule
  // does not give, and a member that was armed only at the start has bounded the advance all the same.
  const implied = cut !== null && h.island.tick > from && (h.island.tick < landing || h.island.tick === cut) && !armedBefore && !h.island.members.some((m) => m.mode === 'armed');
  // THE CALL IS JOURNALED AS IT WAS MADE, the tick it was asked to reach and the tick it landed on, ALSO WHEN THE ISLAND DID NOT
  // MOVE. A rails advance is no read: it applies the inputs that are due, takes the margins when a member is inside one, and runs
  // the Armed tier's schedule as far as it was asked to; a replay must ask the same. Under the cut the row says where it began
  // (`from`): landings the rule implies may stand between it and the row before.
  if (!implied) writeRow(host, h, 'advance', h.island.tick, h.island.canonicalCut ? { to: landing, from } : { to: landing }, false);
  if (h.island.tick === from) {
    // (What was due here is done all the same, and is told: who sat down in this tick would hear nothing of it.)
    absorb(host, h, report);
    settle(host);
    return null;
  }
  far.advanceTo(h.island.tick);
  afterAdvance(host, h, report, true, implied);
  return report;
}

/** The host's work after an advance of an island: the clock, the directory, formation at the control-tick cadence. */
export function afterAdvance(host: HostImpl, h: HostedIsland, report: AdvanceReport, rails: boolean, implied = false): void {
  const island = h.island;
  // (The report of this advance holds whatever the island carried for it: `HostedIsland.carries`.)
  h.carries = false;
  host.clockDriver?.(h.clockId, island.tick);
  // What the objects outside the island did in this advance comes first (their events and fates), then the island's.
  farSaid(host);
  absorb(host, h, report);
  farSetOf(host, h.clockId).stampAges(island.tick);
  tendBroken(host, h, report);
  // (An island that has come to its pending merge tick looks at once, whatever the tick: the other may stand there already.)
  const cadence = rails || island.tick % CONTROL_TICK_STEPS === 0 || island.mergeTick === island.tick;
  if (cadence) {
    upkeep(host, h);
    if (host.islands.has(h.id)) mergePass(host, h);
  }
  settle(host);
  // The batch goes to the store at a control tick WHEN THERE IS SOMETHING TO WRITE THAT IS NOT THE STATE OF A STEPPED ISLAND, or
  // when that state is due (`batchDue`); nothing waits for it. An island whose checkpoint is due is written whole with it.
  if (cadence) {
    // (Not while the island carries a report for its next advance: the checkpoint is written at the next control
    // tick at which nothing was given after the landing. `HostedIsland.carries`.)
    if (host.islands.get(h.id) === h && checkpointDue(host, h) && !h.carries) writeCheckpoint(host, h);
    if ((rails && !implied) || batchDue(host, h, report)) host.u.flush();
  }
  host.tell('advanced', h.id, report, rails);
}

/**
 * THE CLOCK THE DIRECTORY HAS THE ISLAND ON. The directory moves an island to another clock (it falls behind, an unattended run
 * ends) and tells no effect of it: the host runs it on that clock from the next time it touches it. The far set it steps with, the
 * islands it may merge with, and whether a passive vessel enters it as itself or as a copy are all the clock's.
 */
export function onClock(host: HostImpl, h: HostedIsland): void {
  const rec = host.u.islands.get(h.id);
  if (rec && rec.clockId !== h.clockId) {
    h.clockId = rec.clockId;
    touch(host, h);
  }
}

// --------------------------------------------------------------------------------------- stepping

export function facts(host: HostImpl, h: HostedIsland): IslandFacts {
  const island = h.island;
  return { tick: island.tick, tau: tauOf(host, h), thresholdWatch: island.thresholdWatch(), inContact: island.captures.length > 0, terrainPending: waitsForTerrain(host, h), mustIntegrate: island.mustIntegrate() };
}

/** What the host knows of an island for the scheduler; null for an unknown island. */
export function factsOf(host: HostImpl, islandId: string): IslandFacts | null {
  const h = host.islands.get(islandId);
  return h ? facts(host, h) : null;
}

/**
 * The smallest reach time between the island and a solid vessel of another owner on its clock; null when there is none. What rests
 * so far off that it takes nothing from the largest lag (`lagCap`, `lagTauDivisor`) may be left out.
 */
export function tauOf(host: HostImpl, h: HostedIsland): number | null {
  const rec = host.u.islands.get(h.id);
  const { lagCap, lagTauDivisor } = host.u.rules.time;
  if (!rec || lagCap <= 0) return null;
  const owners = new Set<string>();
  for (const id of rec.vessels) for (const o of host.u.ownersOf(host.u.vessels.get(id)!)) owners.add(o);
  let tau: number | null = null;
  const far = host.fars.get(h.clockId);
  if (far) {
    for (const o of [...far.moving, ...restingBy(host, h.clockId, h.island, lagCap * lagTauDivisor), ...coastingBy(host, h.clockId, h.island, lagCap * lagTauDivisor)]) {
      const row = host.u.vessels.get(o.vessel.id);
      if (o.removed || o.bodyId !== h.island.bodyId || !row || !host.u.ownersOf(row).some((x) => !owners.has(x))) continue;
      const at = farStateAt(far, o, h.island.tick);
      const reach = h.island.reach({ r: at.r, v: at.v, radius: structureOf(o.vessel).boundingRadius });
      if (Number.isFinite(reach.tau) && (tau === null || reach.tau < tau)) tau = reach.tau;
    }
  }
  for (const other of host.islands.values()) {
    if (other === h || other.clockId !== h.clockId || other.island.bodyId !== h.island.bodyId) continue;
    for (const m of other.island.members) {
      const row = host.u.vessels.get(m.vessel.id);
      if (!row || !host.u.ownersOf(row).some((x) => !owners.has(x))) continue;
      const s = memberStateAt(host, other, m, h.island.tick);
      const reach = h.island.reach({ r: s.r, v: s.v, radius: structureOf(m.vessel).boundingRadius });
      if (Number.isFinite(reach.tau) && (tau === null || reach.tau < tau)) tau = reach.tau;
    }
  }
  return tau;
}

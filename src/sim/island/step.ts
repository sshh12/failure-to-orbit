/**
 * ONE TICK OF AN ISLAND: every member stepped once, what the step decided and broke, and the upkeep of the control tick.
 */
import { PHYSICS_DT } from '@/core/contracts/defs';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { belowFloor, floorAltitude } from '../bodies/shape';
import { CONTROL_TICKS, SUN_SAMPLE_TICKS, TICKS_PER_SECOND, utOfTick } from '../clock';
import type { StepOptions } from '../dynamics/integrator';
import { isControllable, needsIntegration as vesselNeedsIntegration, type StepResult, stepVessel, structureOf, type Vessel } from '../vessel';
import { moduleWork } from '../vessel/modules/registry';
import { collidersOf, queryCounters } from '../vessel/collide/colliders';
import { partKeyOf } from '../vessel/ids';
import { mergeBound, passedJump } from './advance';
import type { AdvanceReport } from './api';
import { blast, queueBlast } from './breakage';
import { encodeMember } from './codec';
import { advanceOnRails, checkSoiIntegrated, climbingAway, handOverAtTick, leaveRails, toRails } from './conics';
import { divided, issue, originOf } from './divisions';
import { afterUndocked, dockingHead, dockingStructureChanged, dockingTail, strainOf } from './docking';
import { IslandEnv } from './environment';
import { groundReady, terrainWork } from './ground';
import { applyQueued } from './inputs';
import { memberMustIntegrate } from './integration';
import type { IslandImpl } from './island';
import { adopt, depart, type Rec } from './members';
import { applyOp } from './ops';
import { contactOutcomes, legCollapsed, OUTCOME_ORDER, thresholdOutcomes, TOLD_AT_TICK, writeOutcome } from './outcomes';
import { clearNascent, exempt, pairGroups, refreshMargins, settleNascent, stepGroup } from './pairs';
import { envAt, frameUp, inBci, posOf, rebase, refreshSun, velOf } from './reference';
import { begin, end, reportRecords } from './report';
import { wakeUnsupported } from './rest';
import { controlsOf, helmFollowsLife, reseat, seatFor, updateSasHold } from './seats';
import { following, followOps, shadowFrom, stepShadows } from './twins';
import { mergeFragments, weldTouching } from './welds';

/** What a member's step starts from (taken before it, compared after it). */
export interface PreStep {
  env: IslandEnv;
  must: boolean;
  parts: number;
  crewAlive: boolean;
  id: string;
  hold: Vessel['hold'];
  surface: Vessel['surface'];
  /** The part the helm is flown from, by its key, of a docked assembly somebody is seated in (an undock in the step: `reseat`); null otherwise. */
  controlKey: string | null;
}

export function step(island: IslandImpl): AdvanceReport {
  const merge = mergeBound(island);
  if (merge !== null && island.tick >= merge) throw new Error(`island ${island.id}: step past the pending merge tick ${merge}`);
  island.policy.throwIfBroken();
  const report = begin(island);
  frameUp(island);
  applyQueued(island);
  // The island does not move without the ground it needs (`groundReady`): the step is not made, and says so.
  if (!groundReady(island)) {
    report.held = true;
    return end(island);
  }
  // (The pair work of the step is counted from here to its end: `PairWorkCounters`.)
  markWork(island);
  const ut0 = island.ut;
  const dt = PHYSICS_DT;
  const utNew = utOfTick(island.tick + 1);
  // Docking, on the states of this tick: cooldowns that are over, ports that have come to each other's faces (./docking.ts).
  // The server's alone: a replica is sent the capture, the miss and the release as operations stamped with this tick.
  if (island.mode === 'authoritative' && island.hook === island.pass) dockingHead(island);
  // An Armed member whose conic has an event in this step is on rails from here, and is stepped as such.
  if (island.armedTier.count > 0) island.armedTier.wakeDue(island.tick, utNew);
  if (island.tick % CONTROL_TICKS === 0) terrainWork(island);
  // The hold direction is the helm's: the seat of the member's pilot, members in slot order (never the order seats were made in).
  for (const rec of island.active) {
    const seat = seatFor(island, rec);
    if (seat) updateSasHold(island, rec, seat);
  }
  // What a replica steps each followed member under, as this step begins (`followOps`), and where the step's operations begin.
  const follow = following(island);
  const opMark = island.report.ops.length;
  if (follow) {
    for (const [rec, s] of island.shadows) {
      s.controls = controlsOf(island, rec);
      s.seat = seatFor(island, rec);
    }
  }
  const groups = pairGroups(island);
  if (groups !== null) island.counters.contactPairs += groups.pairs.length;
  // Members in id order; vessels a step brings into being are stepped once in the same tick, after them.
  const turn = island.active.slice();
  const born: Rec[] = [];
  let incomplete = false;
  island.midStep = true;
  for (const rec of turn) {
    if (rec.removed) continue;
    const group = groups?.get(rec);
    if (group) {
      if (group[0] === rec && stepGroup(island, group, groups!.pairs, ut0, utNew, dt, born)) incomplete = true;
    } else if (stepMember(island, rec, ut0, utNew, dt, born)) incomplete = true;
  }
  for (let k = 0; k < born.length; k++) {
    const rec = born[k]!;
    if (!rec.removed && stepMember(island, rec, ut0, utNew, dt, born)) incomplete = true;
  }
  // The explosions of the step reach the other members now that each of them is at the new tick.
  for (let k = 0; k < island.blasts.length; k++) blast(island, island.blasts[k]!.source, island.blasts[k]!.events, island.blasts[k]!.pieces, true);
  island.blasts.length = 0;
  island.late.clear();
  if (island.shadows.size > 0) stepShadows(island, ut0, dt);
  island.midStep = false;
  island.pass.settle(island.tick);
  if (island.pendingHandOver) {
    const ev = island.pendingHandOver;
    island.pendingHandOver = null;
    // Every state is at the new tick now; members on a conic are evaluated there by the hand-over itself.
    const saved = island.tick;
    island.tick = saved + 1;
    handOverAtTick(island, { ut: utNew, kind: ev.kind, nextBodyId: ev.nextBodyId });
    island.tick = saved;
  }
  report.incompleteTerrain = incomplete;
  island.tick += 1;
  passedJump(island);
  // THE SCHEDULE'S RECORD (`AdvanceReport.stepped`): this tick was integrated.
  if (island.recordOps) report.stepped = { first: island.tick - 1, count: 1 };
  stampAges(island);
  island.counters.steps++;
  island.railsWarp = false;
  // The anchor left inside the step: the reference orbit goes to the new anchor now, when every state is this tick's.
  if (island.anchorLeft && island.reference !== null && island.recs.length > 0) rebase(island, island.ut, 'anchor');
  island.anchorLeft = false;
  // Docking, on the states of the new tick: the items' timers, the hard dock, the strength of docked links (./docking.ts).
  if (island.captures.length > 0) dockingTail(island, (a, b) => island.hook === island.pass && island.pass.softClamped(a, b));
  for (const rec of island.active.slice()) if (!rec.removed && rec.vessel.links.length > 0) strainOf(island, rec);
  if (island.tick % CONTROL_TICKS === 0) upkeep(island);
  wakeUnsupported(island);
  // The twins take the step's operations as a replica takes them at this tick: after its own step, in the report's order.
  if (follow) followOps(island, opMark);
  let touched: Set<Rec> | null = null;
  if (island.contactGroups.length > 0 || island.shadows.size > 0) {
    // CONTACT IS THE AUTHORITATIVE ISLAND'S ALONE (`pairGroups`): a replica steps every member as if no other were
    // there. THE LAW OF WHAT IT IS TOLD (`contactOutcomes`): a member that took the sub-stepped path with another
    // is sent whole when its state differs, beyond the reconciliation tolerances, from what a replica that has
    // stepped it alone since its last outcome holds. Judged at EVERY tick (an outcome is due from the tick the
    // contact changed the member's state: `outcomePending`), written at the control tick.
    touched = new Set<Rec>();
    for (const g of island.contactGroups) for (const r of g) touched.add(r);
    // And every vessel that left one of them since (a stage it shed, a piece that broke off): the replica made it,
    // or was told to make it, from a parent it had elsewhere.
    for (let grew = true; grew; ) {
      grew = false;
      for (const b of island.bornSince) {
        if (touched.has(b.child) || !touched.has(b.parent)) continue;
        touched.add(b.child);
        grew = true;
      }
    }
    contactOutcomes(island, touched, island.tick % CONTROL_TICKS === 0);
    if (island.tick % CONTROL_TICKS === 0) island.contactGroups.length = 0;
  }
  if (island.tick % CONTROL_TICKS === 0) island.bornSince.length = 0;
  if (island.outcomes.size > 0 && island.tick % CONTROL_TICKS === 0) {
    // When the whole step is done, its upkeep included: each member that had a threshold outcome, as it is now, in
    // slot order. (Every operation of a step carries the tick the step ended at: the tick of the state it leaves.)
    for (const rec of island.recs) {
      const outcomes = island.outcomes.get(rec);
      if (outcomes) writeOutcome(island, rec, outcomes, touched, follow);
    }
    island.outcomes.clear();
  } else if (island.toldAtTick.size > 0) {
    // A SLEEP AND A WAKE ARE TOLD AT THEIR TICK (what the server decides for a craft at a tick, the
    // replica has at that tick), AND SO IS THE FAMILY (`TOLD_AT_TICK`: a splashdown confirmed, a crew lost, a canopy failed, a leg collapsed): a member whose step decided
    // one is written now, whole, with every kind it had since the last control tick - not at the next control tick, where a
    // replica would step for up to three ticks a member the server had changed.
    for (const rec of island.recs) {
      const outcomes = island.toldAtTick.has(rec) ? island.outcomes.get(rec) : undefined;
      if (!outcomes) continue;
      writeOutcome(island, rec, outcomes, touched, follow);
      island.outcomes.delete(rec);
    }
  }
  island.toldAtTick.clear();
  // UNDER THE THRESHOLD WATCH a member is followed before anything breaks (`following`): what a replica holds of it
  // is the member as it stands (nothing is due of it), stepped alone from here; the step that breaks it then has a
  // twin to cut, and its pieces are told in the state form.
  if (follow && island.tick % CONTROL_TICKS === 0) {
    for (const rec of island.active) {
      if (rec.thresholdWatch && rec.mode === 'integrated' && rec.vessel.hold === null && !island.shadows.has(rec) && !island.outcomes.has(rec)) shadowFrom(island, rec, encodeMember(island, rec));
    }
  }
  countWork(island);
  return end(island);
}

export function markWork(island: IslandImpl): void {
  const p = island.pass.counters;
  const w = island.workAt;
  w.sweeps = p.sweeps;
  w.advances = p.advances;
  w.contacts = p.contacts;
  w.pieces = queryCounters.piecePairs;
  w.parted = queryCounters.parted;
}

/**
 * THE PAIR WORK SINCE `markWork`, into `PairWorkCounters`: what the pass swept, advanced and
 * solved (its own counters), and the pairs of pieces the distance queries took within reach - every query made between the
 * two calls is this island's (a step is one synchronous call; the colliders count every query they answer). A count, never
 * a time: the same on every machine and in every replay of the same ticks.
 */
export function countWork(island: IslandImpl): void {
  const p = island.pass.counters;
  const w = island.workAt;
  const c = island.counters;
  c.pairSweeps += p.sweeps - w.sweeps;
  c.pairAdvances += p.advances - w.advances;
  c.contactPoints += p.contacts - w.contacts;
  const pieces = queryCounters.piecePairs - w.pieces;
  c.pieceTests += pieces;
  c.pieceMeasures += pieces - (queryCounters.parted - w.parted);
}

export function stampAges(island: IslandImpl): void {
  for (const rec of island.active) rec.vessel.age = (island.tick - rec.bornTick) / TICKS_PER_SECOND;
}

/** What is done for a member before its vessel is stepped: the pose for interpolation, the environment, the sun sample, leaving rails. */
export function preStep(island: IslandImpl, rec: Rec, ut0: number): PreStep {
  const v = rec.vessel;
  v3.copyTo(rec.prevR, v.r);
  v3.copyTo(rec.prevV, v.v);
  rec.prevQ.x = v.q.x;
  rec.prevQ.y = v.q.y;
  rec.prevQ.z = v.q.z;
  rec.prevQ.w = v.q.w;
  v3.copyTo(rec.prevW, v.w);
  rec.previous = { r: rec.prevR, v: rec.prevV, q: rec.prevQ };
  const env = envAt(island, rec, ut0);
  if (island.tick % SUN_SAMPLE_TICKS === 0) refreshSun(island, rec, ut0);
  const must = v.hold !== null ? false : memberMustIntegrate(island, rec, env, ut0);
  if (rec.mode === 'rails' && must) {
    leaveRails(island, rec);
    island.report.replan.push(v.id);
  }
  const controlKey = v.links.length > 0 && island.seats.size > 0 && v.helm.controlPart >= 0 && v.helm.controlPart < v.parts.length ? partKeyOf(v, v.helm.controlPart) : null;
  return { env, must, parts: v.parts.length, crewAlive: v.crewAlive, id: v.id, hold: v.hold, surface: v.surface, controlKey };
}

export function stepOptions(island: IslandImpl, extra?: Partial<StepOptions>): StepOptions | undefined {
  // (A predicting island always journals its own splits: it knows the server's copy of one by them.)
  const records = island.recordOps || island.mode === 'predict';
  if (island.mode === 'authoritative' && !extra && !records) return undefined;
  return { mode: island.mode, records, ...extra };
}

/** One physics step of a member. Returns true when a terrain query ran on data that was not final. */
function stepMember(island: IslandImpl, rec: Rec, ut0: number, utNew: number, dt: number, born: Rec[]): boolean {
  const pre = preStep(island, rec, ut0);
  const res = stepVessel(rec.vessel, pre.env, controlsOf(island, rec), dt, stepOptions(island));
  return postStep(island, rec, pre, res, ut0, utNew, dt, born);
}

/** What follows a member's step: events, new vessels, a destroyed vessel, the state machine, the terrain accounting. */
export function postStep(island: IslandImpl, rec: Rec, pre: PreStep, res: StepResult, ut0: number, utNew: number, dt: number, born: Rec[]): boolean {
  const v = rec.vessel;
  // The ids of what the step brought into being (and the member's own, when a separation of an assembly derived it anew) are the island's to issue.
  if (v.id !== pre.id || res.spawned.length > 0) issue(island, rec, pre.id, res.spawned, res.events, res.records);
  const env = pre.env;
  const must = pre.must;
  if (res.path !== 'none') island.counters.moduleWork += moduleWork(v);
  if (res.path === 'free') island.counters.freeSteps++;
  // (A member held on the body - asleep, in its clamps - visited and not integrated: `HeldStepCounters`.)
  else if (res.path === 'held') island.counters.heldSteps++;
  else if (res.path === 'substep') {
    if (res.probeNear) island.counters.probeSubsteps++;
    else island.counters.pairSubsteps++;
  }
  for (const ev of res.events) island.report.events.push(ev);
  if (res.records) reportRecords(island, rec, res.records);
  // (After the step's own operations: a joint a blast breaks on another member is an operation that follows the destroy that caused it.)
  if (res.events.length > 0) queueBlast(island, rec, res.events, res.spawned);
  const outcomes = island.recordOps && island.mode === 'authoritative' ? thresholdOutcomes(res.events, pre, v) : null;
  let divided: Rec[] | null = null;
  for (const s of res.spawned) {
    const child = adopt(island, s, rec, originOf(s, res.events));
    // A piece a collision made came into being when the step was over (`collide`): it IS at the new tick, and is
    // not stepped in this one. Every other new vessel left its parent inside the parent's step, and takes its own.
    if (island.late.has(s)) child.bornTick = island.tick + 1;
    else born.push(child);
    // What a threshold outcome brought into being is sent whole too: the replica's pieces come from a state held at its limits.
    if (outcomes && outcomes.length > 0 && !island.outcomes.has(child)) island.outcomes.set(child, []);
    (divided ??= []).push(child);
  }
  // EVERY DIVISION THE VESSEL'S OWN STEP MADE (a stage action on its craft's timer, an undock of one, a joint that
  // broke, a collision's cut, a destroyed part): A SEAT GOES WITH ITS CRAFT (`reseat`).
  if (divided !== null && island.seats.size > 0) reseat(island, rec, divided, pre.controlKey);
  if (outcomes && outcomes.length > 0) {
    // Folded into the one operation of the control tick: every kind once, in the order of `ThresholdOutcome`.
    const had = island.outcomes.get(rec);
    island.outcomes.set(rec, had ? OUTCOME_ORDER.filter((o) => had.includes(o) || outcomes.includes(o)) : outcomes);
    // (A sleep, a wake and the family - a splashdown confirmed, a crew lost, a canopy failed, a leg collapsed - are written
    // at the end of this very step: `toldAtTick`.)
    if (outcomes.some((o) => TOLD_AT_TICK.has(o)) || (outcomes.includes('jointBroken') && legCollapsed(res.events, v))) island.toldAtTick.add(rec);
  }
  // Command authority goes with the command parts and with their crew.
  if (v.parts.length !== pre.parts || v.crewAlive !== pre.crewAlive) rec.controllable = isControllable(v);
  // The helm follows life (`helmFollowsLife`): a part the step destroyed may be her craft's last command part.
  if (v.parts.length !== pre.parts && !v.destroyed && v.parts.length > 0) helmFollowsLife(island, rec);
  if (island.captures.length > 0 && v.parts.length !== pre.parts && !v.destroyed && v.parts.length > 0) dockingStructureChanged(island, v.id);
  // (A stage action that undocked on its timer: the two ports cool down against each other.)
  if (res.spawned.length > 0) for (const ev of res.events) if (ev.type === 'undocked') afterUndocked(island, ev.partId, ev.otherPartId);
  if (v.destroyed || v.parts.length === 0) {
    const burned = res.events.some((x) => x.type === 'partDestroyed' && x.cause === 'overheat');
    depart(island, rec, burned ? 'burnedUp' : 'impact', utNew);
    return false;
  }
  if (rec.mode === 'rails') {
    advanceOnRails(island, rec, utNew);
  } else if (v.hold !== null) {
    rec.mode = 'landed';
    rec.coastTime = 0;
    rec.forceIntegrate = false;
  } else {
    if (rec.mode === 'landed') {
      rec.mode = 'integrated';
      island.report.replan.push(v.id);
    }
    if (must) {
      rec.coastTime = 0;
      if (rec.forceIntegrate && (inBci(island, rec, utNew, () => vesselNeedsIntegration(v, env)) || climbingAway(island, rec, utNew))) rec.forceIntegrate = false;
    } else {
      rec.coastTime += dt;
      if (rec.coastTime >= island.deps.rules.time.coastTimeToRails) toRails(island, rec, utNew);
    }
  }
  // Terrain data accounting: contact probes ran, or the vessel is where a step reads the full-detail ground.
  if (v.hold === null && island.frames.base(island.bodyId).hasTerrain) {
    const st = structureOf(v);
    // (Where the step began: the gate let it go from there. What it came down in it the next look sees.)
    const r = posOf(island, rec, utNew);
    const sank = Math.max(0, -v3.dot(velOf(island, rec, utNew), r) / v3.len(r)) * PHYSICS_DT;
    const low = rec.terrainRegime && v3.len(r) + sank - island.frames.base(island.bodyId).info.radius < rec.fineBelow - 1e-3;
    if (low || v.groundClearance < 10 + 2 * st.boundingRadius) {
      const dirFixed = quat.rotateInv(env.qFixedToInertial, v3.normalize(posOf(island, rec, utNew)));
      if (!island.policy.isFinalAt(island.bodyId, dirFixed)) return true;
    }
  }
  return false;
}

/** Control-tick cadence, after the step: the floor of a body without a surface, the hand-over of an integrated anchor, the armed margins. */
export function upkeep(island: IslandImpl): void {
  checkFloor(island);
  checkSoiIntegrated(island);
  island.checkReference();
  // The two budgets of a wreck (the server's alone: a replica is sent each weld): the step's pairs in contact first
  // (what TOUCHES is welded, `weldTouching`), then the members (what is near, `mergeFragments`).
  if (island.mode === 'authoritative') {
    if (island.hook === island.pass) weldTouching(island);
    if (island.recs.length > island.deps.rules.docking.islandVesselBudget) mergeFragments(island);
  }
  refreshMargins(island);
  // A predicting island judges its pairs on states the server may still correct at this tick: it keeps what it had
  // (`settleNascent`), and what the server's operations of the tick bring, an empty list's included.
  island.nascentBefore = island.mode === 'predict' ? { tick: island.tick, pairs: island.nascentPairs.slice(), born: [] } : null;
  clearNascent(island);
  watchThresholds(island);
}

/**
 * A body without a surface: a member below the body's floor is destroyed, cause
 * 'overstress'. A threshold outcome: the authoritative mode produces it, the predict mode never does.
 */
function checkFloor(island: IslandImpl): void {
  const def = island.frames.base(island.bodyId).def;
  if (island.mode !== 'authoritative' || floorAltitude(def) === null) return;
  const q = island.frames.orientAt(island.bodyId, island.ut);
  for (const rec of island.active.slice()) {
    if (rec.removed || !belowFloor(def, quat.rotateInv(q, posOf(island, rec, island.ut)))) continue;
    applyOp(island, { op: 'destroy', slot: rec.slot, parts: rec.vessel.parts.map((_, i) => i), cause: 'overstress' });
  }
}

/** Fractions of the threshold watch: within 10 % of a temperature limit, above 80 % of a joint limit, a probe within 2 s of the ground. */
export const WATCH_TEMPERATURE_FRACTION = 0.9;

export const WATCH_JOINT_FRACTION = 0.8;

export const WATCH_GROUND_TIME = 2;

/** True when a vessel is close to a threshold outcome ("threshold watch"). */
export function underThresholdWatch(v: Vessel): boolean {
  const st = structureOf(v);
  if (v.gLoad > WATCH_JOINT_FRACTION * st.minJointG) return true;
  for (const p of v.parts) {
    if (p.stress > 0) return true;
    const surfaces = p.def.thermal?.surfaces;
    if (surfaces) for (let k = 0; k < surfaces.length; k++) if (p.temps[k]! > WATCH_TEMPERATURE_FRACTION * surfaces[k]!.maxTemp) return true;
    for (const m of p.modules) if (m.type === 'parachute' && (m.state === 'reefed' || m.state === 'full') && m.envelope !== null && m.envelope !== 'safe') return true;
  }
  if (Number.isFinite(v.groundClearance)) {
    // Descent rate from the last step's clearance is not kept: the vessel's speed bounds it.
    const speed = v3.len(v.aero.airVelocity);
    if (v.groundClearance < WATCH_GROUND_TIME * Math.max(speed, 1)) return true;
  }
  return false;
}

function watchThresholds(island: IslandImpl): void {
  for (const rec of island.active) rec.thresholdWatch = rec.mode === 'integrated' && underThresholdWatch(rec.vessel);
  // A COLLISION AHEAD is a threshold too: two members whose bounding spheres meet within the
  // watch time (`time.watchGroundTime`, as a probe within that time of the ground), closing along their line of
  // centres faster than a contact can rest (`contact.restitutionMinSpeed`: a docking approach is slower and is not
  // watched). Both are flagged: what the contact destroys is the server's to say, of either.
  const within = island.deps.rules.time.watchGroundTime;
  const least = island.deps.rules.contact.restitutionMinSpeed;
  for (let i = 0; i < island.active.length; i++) {
    const a = island.active[i]!;
    for (let j = i + 1; j < island.active.length; j++) {
      const b = island.active[j]!;
      if ((a.thresholdWatch && b.thresholdWatch) || (a.vessel.hold !== null && b.vessel.hold !== null)) continue;
      const px = b.vessel.r.x - a.vessel.r.x;
      const py = b.vessel.r.y - a.vessel.r.y;
      const pz = b.vessel.r.z - a.vessel.r.z;
      const d = Math.sqrt(px * px + py * py + pz * pz);
      if (!(d > 0)) continue;
      const closing = -(px * (b.vessel.v.x - a.vessel.v.x) + py * (b.vessel.v.y - a.vessel.v.y) + pz * (b.vessel.v.z - a.vessel.v.z)) / d;
      if (!(closing > least)) continue;
      // (The radii last: most pairs are not closing.)
      if (d - collidersOf(a.vessel).radius - collidersOf(b.vessel).radius > closing * within || exempt(island, a.vessel.id, b.vessel.id)) continue;
      a.thresholdWatch = true;
      b.thresholdWatch = true;
    }
  }
}

export function thresholdWatch(island: IslandImpl): boolean {
  for (const rec of island.active) if (rec.thresholdWatch) return true;
  return false;
}

/** After the operations of a step that ended on a control tick: what the island's upkeep derives from the members' states, derived again from the states the operations left. */
export function settled(island: IslandImpl): void {
  if (island.tick % CONTROL_TICKS !== 0) return;
  refreshMargins(island);
  settleNascent(island);
  clearNascent(island);
  watchThresholds(island);
}

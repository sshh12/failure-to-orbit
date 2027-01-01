/**
 * PAIRS OF MEMBERS: which vessels are stepped together as a contact group and how, the pairs left out of contact (nascent,
 * clearing, captured), and the margin inside which both are integrated.
 */
import { PHYSICS_DT } from '@/core/contracts/defs';
import { v3 } from '@/core/math/vec3';
import { BLOW_LEVER, motionBound, type PairGroup } from '../contact/pass';
import { substepForces, substepIntegrate, type SubstepRun } from '../dynamics/integrator';
import { type StepResult, stepVessel, structureOf, type Vessel } from '../vessel';
import { collidersOf } from '../vessel/collide/colliders';
import { vesselsWithin } from '../vessel/collide/vessels';
import { type CaptureConstraint, type ClearingPair, ISLAND_CALL_ACCOUNT, type NascentOrigin, type NascentPair, type PairRef } from './api';
import { afterCollisions, collide } from './breakage';
import { asCarrier, blowsOnDecks, carryAlong, feelNow, firm, floorsUnder, leftBehind, liesOn, meetAll, nominalMass, solveBoth, standsOn, stood, tiedTo, unfeeling } from './carriers';
import { blows, onItsPad, touched } from './fixtures';
import { encodeMember } from './codec';
import { aboveGate } from './conics';
import { softSpecOf } from './docking';
import { applyNow } from './inputs';
import { flyOver } from './flyOver';
import type { IslandImpl } from './island';
import { reach } from './links';
import { arm, byId, fresh, type Rec } from './members';
import { atRest, stock } from '../support/hold';
import { restGroup, wakeNow } from './rest';
import { controlsOf, seatFor } from './seats';
import { postStep, preStep, stepOptions, withChannels } from './step';
import { following, shadowFrom } from './twins';

export const orderedPair = (a: string, b: string): PairRef => (a < b ? { a, b } : { a: b, b: a });

export function exempt(island: IslandImpl, a: string, b: string): boolean {
  for (const p of island.nascentPairs) if (p.a === a && p.b === b) return true;
  for (const p of island.clearingPairs) if (p.a === a && p.b === b) return true;
  return false;
}

/**
 * The pairs the hook puts in the contact regime at this tick, and the groups they connect. A pair switches
 * as a pair: both vessels take the sub-stepped path in the same tick and leave it in the same tick.
 */
export function pairGroups(island: IslandImpl): (Map<Rec, Rec[]> & { pairs: [Rec, Rec][] }) | null {
  solveBoth(island, []);
  if (island.active.length < 2) return null;
  // CONTACT IS THE AUTHORITATIVE ISLAND'S ALONE: a predicting island does not ask the pass.
  // It would solve contacts between states the server is still to correct (a piece of a break-up it made a step
  // late stands tens of metres from the server's at orbital speed), and what such a contact pushed, a member the
  // server never saw touched, would stay wrong: the server has nothing to send for it. Every member the server's
  // pass took through the sub-stepped path is sent whole at the control tick instead (`step`).
  if (island.mode === 'predict' && island.hook === island.pass) return null;
  const pairs: [Rec, Rec][] = [];
  // Who stands on what does not feel them (./carriers.ts): the rider, then what carries it.
  const light: [Rec, Rec][] = [];
  // The pairs born overlapping, with how each was born, and the pairs that clear (one map and one set a call: the lists
  // were scanned for every pair of members).
  const key = (a: string, b: string): string => `${a}\n${b}`;
  const nascent = island.nascentPairs.length > 0 ? new Map(island.nascentPairs.map((p) => [key(p.a, p.b), p.origin])) : null;
  const clearing = island.clearingPairs.length > 0 ? new Set(island.clearingPairs.map((p) => key(p.a, p.b))) : null;
  // A NASCENT PAIR, BY HOW IT WAS BORN:
  //  - BORN OF A SEPARATION of one craft's own hardware (a decoupler, a fairing's jettison, a stage's drop):
  //    SKIPPED WHOLE until the two are clear. Separation hardware (hinges,
  //    rails, springs, an interstage's guide) is not modelled as shapes: the pieces' shapes interpenetrate at the birth
  //    by design (the panels' feet on the stage's face, a bell in its interstage), and the hardware's effect is the
  //    staging's impulses. (A stack under thrust drives its face into the feet of the fairing it jettisons exactly as a
  //    ferry under thrust is driven into the station she left: no rule of motion tells the two apart, the birth does.)
  //  - BORN OF AN UNDOCK (a port's release, whoever owns the two sides) OR OF A BREAK: LOOKED AT BY THE PASS, BY PAIRS OF PARTS
  //    (`PairPass.regime`). Docked ports mate face to face and nothing is nested, so a part of one driven into the
  //    other is one craft driven through another (skipped whole, a craft that undocked with its engine burning would fly
  //    through the vessel it left).
  // Another hook has no such rule: every nascent pair is skipped for it.
  const depth = island.deps.rules.contact.nascentClearance;
  const byParts = island.hook === island.pass && island.nascentByParts;
  let idle: [Rec, Rec][] | null = null;
  // (Two that are held do not move against each other, or what moves them does not feel it.)
  const plain = nascent === null && island.captures.length === 0 && island.hook === island.pass;
  for (let i = 0; i < island.active.length; i++) {
    const a = island.active[i]!;
    if (a.tier !== 'full') continue;
    for (let j = i + 1; j < island.active.length; j++) {
      const b = island.active[j]!;
      if (b.tier !== 'full' || (plain && a.vessel.hold !== null && b.vessel.hold !== null)) continue;
      const k = nascent !== null || clearing !== null ? key(a.vessel.id, b.vessel.id) : '';
      if (clearing !== null && clearing.has(k)) continue;
      const origin = nascent !== null ? nascent.get(k) : undefined;
      if (origin === 'separation' || (origin === 'undock' && !byParts)) continue;
      const born = origin === 'undock';
      // (What is tied down on the other moves with it.)
      if (tiedTo(island, a.vessel, b) || tiedTo(island, b.vessel, a)) continue;
      // (Nor is a pair that is listed a deck to either: `decksNear` leaves it out.)
      const under = origin !== undefined ? null : unfeeling(island, a, b);
      // (What is held for good is met as a wall by all who meet it: nothing is ever solved with it.)
      if (!born && under !== null && firm(under.vessel)) continue;
      // A pair in soft capture takes the sub-stepped path whatever its colliders say: the pass holds the constraint there.
      const soft = island.captures.length > 0 && island.hook === island.pass ? softSpecOf(island, a, b) : null;
      if (soft !== null) {
        island.pass.soft(a.vessel.id, b.vessel.id, island.tick, soft);
        if (born) island.pass.nascent(a.vessel.id, b.vessel.id, island.tick, depth);
        pairs.push([a, b]);
      } else if (!born && under !== null && !liesOn(under, under === a ? b : a)) {
        light.push(under === b ? [a, b] : [b, a]);
      } else if (born) {
        if (island.pass.regime(a, b, island.tick, depth) === 'contact') pairs.push([a, b]);
        else (idle ??= []).push([a, b]);
      } else if (island.hook.regime(a, b, island.tick) === 'contact') pairs.push([a, b]);
    }
  }
  if (pairs.length === 0) return null;
  if (light.length > 0) feltTogether(island, pairs, light);
  // A CONTACT WAKES A SLEEPER, BEFORE THE PAIR IS SOLVED (`wakeByContact`).
  if (island.hook === island.pass) for (const [a, b] of pairs) wakeByContact(island, a, b);
  // A NASCENT PAIR IN WHICH NOTHING CLOSES IS STILL LOOKED AT IN EVERY SUB-STEP WHEN ONE OF THE TWO TAKES A BLOW ON THE
  // SUB-STEPPED PATH FROM ANOTHER VESSEL: what the blow does to the piece inside the tick is seen in the sub-step it
  // happens in, and the piece is held at the depth, not found beyond it at the next tick. A BLOW is a pair whose
  // points can close fast enough that the piece it strikes may move the depth within the tick (`BLOW_LEVER`: at
  // most (1 + restitution) times the closing speed, four times that at a slender piece's far end) and whose
  // nascent partner is within that reach; a slower touch moves no point of it by the depth in a tick, and the
  // nascent pair is the pass's at the next tick by its own state (a staging's pieces that brush each other as they
  // part do not draw the craft onto the sub-stepped path: the stagings take the step they took). In id order.
  // A NASCENT PAIR A BLOW REACHES IN WHICH NOTHING STANDS DEEPER THAN THE DEPTH IS MET: for the contacts it is an ordinary
  // pair from this tick, as it would be had the two been clear once (`clearNascent`). What its exemption was for - two
  // pieces that part where they were joined - is over, and a load the blow drives through one into the other could
  // press a nascent pair past the band and have it dropped as born there (`bornIn`, src/sim/contact/pass.ts); an
  // ordinary pair sinks under it and comes out again. A pair born deeper in each other (a bell in its interstage)
  // stays nascent and is looked at in every sub-step of the tick.
  if (idle !== null) {
    const blow = new Map<Rec, number>();
    for (const [a, b] of pairs) {
      const c = motionBound(a.vessel, b.vessel);
      if (!(c <= (blow.get(a) ?? 0))) blow.set(a, c);
      if (!(c <= (blow.get(b) ?? 0))) blow.set(b, c);
    }
    const lever = BLOW_LEVER * (1 + island.deps.rules.contact.restitution) * PHYSICS_DT;
    let grew = false;
    for (const [a, b] of idle) {
      const reach = lever * Math.max(blow.get(a) ?? 0, blow.get(b) ?? 0);
      if (reach < depth) continue;
      const apart = v3.dist(a.vessel.r, b.vessel.r) - collidersOf(a.vessel).radius - collidersOf(b.vessel).radius;
      if (apart > reach + motionBound(a.vessel, b.vessel) * PHYSICS_DT) continue;
      if (!vesselsWithin(a.vessel, b.vessel, -depth)) {
        island.nascentPairs = island.nascentPairs.map((p) => (p.a === a.vessel.id && p.b === b.vessel.id ? { ...p, origin: 'met' } : p));
        if (island.pass.regime(a, b, island.tick) !== 'contact') continue;
      } else island.pass.nascent(a.vessel.id, b.vessel.id, island.tick, depth);
      pairs.push([a, b]);
      grew = true;
    }
    if (grew) inOrder(island, pairs);
  }
  solveBoth(island, pairs);
  const { root, find } = connected(pairs);
  const groups = new Map<Rec, Rec[]>() as Map<Rec, Rec[]> & { pairs: [Rec, Rec][] };
  const byRoot = new Map<Rec, Rec[]>();
  for (const rec of island.active) {
    if (!root.has(rec)) continue;
    const r = find(rec);
    let g = byRoot.get(r);
    if (!g) byRoot.set(r, (g = []));
    g.push(rec);
    groups.set(rec, g);
  }
  groups.pairs = pairs;
  return groups;
}

const inOrder = (island: IslandImpl, pairs: [Rec, Rec][]): void => {
  pairs.sort((p, q) => island.active.indexOf(p[0]) - island.active.indexOf(q[0]) || island.active.indexOf(p[1]) - island.active.indexOf(q[1]));
};

/** Connected components over pairs, each found by its first member in id order. */
function connected(pairs: readonly [Rec, Rec][]): { root: Map<Rec, Rec>; find: (r: Rec) => Rec } {
  const root = new Map<Rec, Rec>();
  const find = (r: Rec): Rec => {
    let x = r;
    while (root.get(x) !== undefined && root.get(x) !== x) x = root.get(x)!;
    return x;
  };
  for (const [a, b] of pairs) {
    if (!root.has(a)) root.set(a, a);
    if (!root.has(b)) root.set(b, b);
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) root.set(byId(ra.vessel.id, rb.vessel.id) < 0 ? rb : ra, byId(ra.vessel.id, rb.vessel.id) < 0 ? ra : rb);
  }
  return { root, find };
}

/** A craft too light to be felt is felt with those it leans on when they are heavy together, or when what carries it is among them: such pairs are solved with the others. */
function feltTogether(island: IslandImpl, pairs: [Rec, Rec][], light: readonly [Rec, Rec][]): void {
  const { heavyRatio } = island.deps.rules.support;
  let rest = light;
  for (let grew = true; grew; ) {
    grew = false;
    const { root, find } = connected(pairs);
    const more: [Rec, Rec][] = [];
    rest = rest.filter(([rider, carrier]) => {
      if (!root.has(rider)) return true;
      const with_ = [...root.keys()].filter((r) => find(r) === find(rider));
      if (!with_.includes(carrier) && !(with_.reduce((sum, r) => sum + nominalMass(r.vessel), 0) * heavyRatio >= nominalMass(carrier.vessel))) return true;
      const pair: [Rec, Rec] = island.active.indexOf(rider) < island.active.indexOf(carrier) ? [rider, carrier] : [carrier, rider];
      if (island.pass.regime(pair[0], pair[1], island.tick) === 'contact') more.push(pair);
      return false;
    });
    if (more.length === 0) continue;
    pairs.push(...more);
    inOrder(island, pairs);
    grew = true;
  }
}

/**
 * A CONTACT WAKES A SLEEPER (a held craft takes nothing from a contact: a second lander coming down on a sleeping lander's
 * legs would break ITSELF while the sleeper stayed whole, a craft hitting scenery). A member ASLEEP (`hold` 'asleep') in the
 * contact regime with an AWAKE one (`hold` null) WAKES AT THIS TICK, BEFORE THE PAIR IS SOLVED - so both take the response
 * and the crash law judges both by the whole speed each meets - when the contact WOULD ACT ON IT ABOVE THE REST RULE's OWN
 * THRESHOLD: the speed the contact can give the sleeper, (1 + the rules' restitution) times the fastest closing of the two
 * within the tick (`PairPass.closing`: of every pair of their pieces that can touch in the tick, its two points along its
 * own normal) times the awake member's share of the two masses, above `SupportRules.restSpeed` (the speed the rest rule lets a
 * craft at rest have). WHAT RESTS ON A SLEEPER below it (a settled piece, a neighbour leaning on it, one drifting into it
 * slowly, a light piece against a heavy craft) does not wake it; a pair the pass takes by its pieces (a nascent pair) or
 * in soft capture is not looked at; a member held otherwise (in its clamps) is not woken. A threshold the server decides (a
 * predicting island solves no contact): the wake is told AT ITS TICK, as the sleep is (`toldAtTick`: the member whole at
 * the step's end), and the step that follows the decision integrates it with the pair.
 */
function wakeByContact(island: IslandImpl, a: Rec, b: Rec): void {
  const asleepA = atRest(a.vessel.hold);
  if (asleepA === atRest(b.vessel.hold)) return;
  const sleeper = asleepA ? a : b;
  const other = asleepA ? b : a;
  if (other.vessel.hold !== null) return;
  const ms = sleeper.vessel.mp.mass;
  const mo = other.vessel.mp.mass;
  if (!(ms > 0) || !(mo > 0)) return;
  const closing = island.pass.closing(a, b);
  if (!((1 + island.deps.rules.contact.restitution) * closing * (mo / (ms + mo)) > island.deps.rules.support.restSpeed)) return;
  wakeNow(island, sleeper);
}

/**
 * One step of a group in the contact regime: every vessel takes the sub-stepped path, and the sub-steps of
 * all of them advance together, with the pair pass between the force evaluation and the integration.
 */
export function stepGroup(island: IslandImpl, group: Rec[], pairs: [Rec, Rec][], ut0: number, utNew: number, dt: number, born: Rec[]): boolean {
  if (island.recordOps && island.mode === 'authoritative' && island.hook === island.pass) island.contactGroups.push(group);
  for (const rec of group) if (leftBehind(island, rec)) wakeNow(island, rec);
  const pres = group.map((rec) => {
    // A member of a pair in the contact regime is integrated, whatever else holds.
    if (rec.vessel.hold === null) rec.forceIntegrate = true;
    return preStep(island, rec, ut0);
  });
  const runs: (SubstepRun | null)[] = group.map(() => null);
  const results: StepResult[] = [];
  // The part list each vessel has while the pass looks at it: an impact names its parts by their index in it (`collide`).
  const lists: Vessel['parts'][] = group.map((rec) => rec.vessel.parts);
  // WHAT A REPLICA HOLDS OF A MEMBER THAT ENTERS A CONTACT is the member as it stands now, before this step, stepped
  // alone from here (`compactOutcomes`): with it the first touch can be told in the state-only form.
  // (A member HELD ON THE BODY too: a replica holds it as it stands, and when the contact breaks it the replica's copy
  // is what its `destroy` is applied to, and where its explosion pushes the others from: `followOps`.)
  if (following(island)) {
    for (const rec of group) if (!island.shadows.has(rec) && !island.outcomes.has(rec)) shadowFrom(island, rec, encodeMember(island, rec));
  }
  // A group in free fall takes the second-order sub-step (`StepOptions.pairFree`): no vessel of it is held on the
  // body, and none is within reach of the ground by its own probes (the lowest probe's clearance at its last step:
  // a pile of wreckage on a pad is the ground's regime as much as a piece on a landed craft).
  const near = group.map((rec, k) => meetAll(island, rec, pres[k]!.env));
  const floor = floorsUnder(island, group, near);
  const walls = near.flatMap((n, member) => (n === null ? [] : n.walls.map((wall) => ({ member, wall }))));
  const pairFree = walls.length === 0 && group.every((rec) => rec.vessel.hold === null && !(rec.vessel.groundClearance < 10 + 2 * structureOf(rec.vessel).boundingRadius));
  const indexed: [number, number][] = [];
  for (const [a, b] of pairs) if (group.includes(a)) indexed.push([group.indexOf(a), group.indexOf(b)]);
  const rides: PairGroup['rides'] = (k, sub) => (stock(group[k]!.vessel) ? null : island.carrying.frames.of(group[k]!, sub));
  const spares: PairGroup['spares'] = (k, other, part, p, nx, ny, nz) => {
    const run = runs[k];
    return run != null && standsOn(island, group[k]!, group[other]!) && onItsPad(run, part, p, nx, ny, nz);
  };
  const lockstep = (): void => {
    let count = 0;
    for (const run of runs) if (run) count = run.count;
    for (let i = 0; i < count; i++) {
      for (const run of runs) if (run) substepForces(run, i);
      feelNow(island, group, runs);
      island.hook.solve({ members: group, runs, pairs: indexed, walls, rides, spares }, island.tick, i);
      for (const run of runs) if (run) substepIntegrate(run, i);
    }
  };
  // Each vessel's step is entered in turn and stays open while the others enter theirs; the sub-steps of
  // all run inside the innermost, and every step then finishes with its own vessel.
  const enter = (k: number): void => {
    if (k === group.length) {
      lockstep();
      return;
    }
    const rec = group[k]!;
    let entered = false;
    results[k] = stepVessel(
      rec.vessel,
      pres[k]!.env,
      controlsOf(island, rec),
      dt,
      stepOptions(island, withChannels(island, rec, {
        ...asCarrier(island, rec),
        ...near[k]?.options,
        pairContact: true,
        pairFree,
        groupRest: true,
        restsOn: () => floor(k)?.state ?? null,
        lockstep: (run) => {
          entered = true;
          runs[k] = run;
          lists[k] = rec.vessel.parts.slice();
          if (near[k]) touched(near[k], rec, run);
          enter(k + 1);
        },
      })),
    );
    // A vessel that did not come to its sub-steps (held on the body, or gone): the others go on without it.
    if (!entered) enter(k + 1);
  };
  // (A vessel that does not come to its sub-steps is looked at as it stands before its step.)
  for (let k = 0; k < group.length; k++) lists[k] = group[k]!.vessel.parts.slice();
  enter(0);
  const broken = new Set(group.filter((_, k) => results[k]!.broken));
  for (const rec of broken) flyOver(island, rec, ut0, utNew);
  // (What a broken step did to those it touched is nobody's blow, and the push it remembers is none to begin the next with.)
  if (broken.size > 0) {
    pairs = pairs.filter(([a, b]) => !broken.has(a) && !broken.has(b));
    island.pass.forget();
  }
  for (const rec of group) rec.track?.end(island.tick, rec.vessel);
  for (const rec of group) carryAlong(island, rec);
  group.forEach((rec, k) => pres[k]!.hold === null && stood(island, rec, floor(k)));
  if (island.mode === 'authoritative') restGroup(island, group, pres, near, floor);
  // What the tick's impacts destroy and break, decided when every vessel of the group has finished its step and
  // made on the vessels before their steps are closed: the parts, the pieces and the operations are the step's.
  const collided = island.hook === island.pass && island.mode === 'authoritative' ? collide(island, group, pairs, results, lists, utNew) : null;
  const struck = group.flatMap((rec, k) => [blows(island, rec, near[k]!, results[k]!, utNew), blowsOnDecks(island, rec, near[k]!, results[k]!, utNew)]);
  let incomplete = false;
  for (let k = 0; k < group.length; k++) if (postStep(island, group[k]!, pres[k]!, results[k]!, ut0, utNew, dt, born)) incomplete = true;
  for (const c of [collided, ...struck]) if (c !== null) afterCollisions(island, c);
  return incomplete;
}

export function setNascent(island: IslandImpl, pair: PairRef, on: boolean, origin: NascentOrigin = 'separation'): void {
  const p = orderedPair(pair.a, pair.b);
  island.nascentPairs = island.nascentPairs.filter((x) => !(x.a === p.a && x.b === p.b));
  if (on) island.nascentPairs.push({ ...p, origin });
  island.nascentPairs.sort((x, y) => byId(x.a, y.a) || byId(x.b, y.b));
}

/** A thin sender of the `clearing` input (`Island.setClearing`): applied at once where the island stands, as the call was. */
export function setClearing(island: IslandImpl, pair: ClearingPair | PairRef, on: boolean): void {
  applyNow(island, { kind: 'clearing', a: pair.a, b: pair.b, on, sinceTick: 'sinceTick' in pair ? pair.sinceTick : island.tick, tick: island.tick, accountId: ISLAND_CALL_ACCOUNT, seq: 0 });
}

/** The `clearing` input applied (`applyNow`): the pair made or taken away. */
export function clearPair(island: IslandImpl, a: string, b: string, on: boolean, sinceTick: number): void {
  const p = orderedPair(a, b);
  island.clearingPairs = island.clearingPairs.filter((x) => !(x.a === p.a && x.b === p.b));
  if (on) island.clearingPairs.push({ ...p, sinceTick });
  island.clearingPairs.sort((x, y) => byId(x.a, y.a) || byId(x.b, y.b));
}

export function setCapture(island: IslandImpl, constraint: CaptureConstraint | PairRef, on: boolean): void {
  const p = orderedPair(constraint.a, constraint.b);
  island.captures = island.captures.filter((x) => !(x.a === p.a && x.b === p.b));
  if (on && 'state' in constraint) {
    const swap = p.a !== constraint.a;
    island.captures.push({ a: p.a, b: p.b, aPort: swap ? constraint.bPort : constraint.aPort, bPort: swap ? constraint.aPort : constraint.bPort, state: constraint.state.slice(), clampTicks: constraint.clampTicks, ageTicks: constraint.ageTicks, dwellTicks: constraint.dwellTicks });
  }
  island.captures.sort((x, y) => byId(x.a, y.a) || byId(x.b, y.b));
}

/**
 * A replica's nascent pairs when the server's operations of a control tick arrive. The replica's own upkeep
 * of that tick judged the pairs on its own states (pieces a threshold made a step late, a member a blast
 * moved): a pair it let go there is put back, and the pairs are judged again on the states each operation
 * leaves. When the last operation of the tick has been applied the states are the server's, and so is the list.
 * A PAIR BORN OF AN OPERATION OF THE TICK (a division the server made by a contact the replica does not solve) is
 * kept with them from the operation that bore it to the tick's last: between two operations the states are of
 * neither side - one piece told by its outcome, its partner not yet - and a pair let go there is put back when the
 * partner is told (a spent stage's engine born touching its interstage stands clear of it between the outcome of the
 * one and that of the other, where the server holds both).
 */
export function settleNascent(island: IslandImpl): void {
  const had = island.nascentBefore;
  if (!island.applyingReported || had === null || had.tick !== island.tick) return;
  const key = (p: NascentPair): string => `${p.a}\n${p.b}`;
  // What came since the upkeep, in the order it came: kept by this record, not by a list a judgement has thinned.
  const known = new Set([...had.pairs, ...had.born].map(key));
  for (const p of island.nascentPairs) {
    if (known.has(key(p))) continue;
    had.born.push(p);
    known.add(key(p));
  }
  // In the order the list had: what it held before the upkeep, then what came since (of members that are still here).
  const here = (p: NascentPair): boolean => island.byVesselId.has(p.a) && island.byVesselId.has(p.b);
  island.nascentPairs = [...had.pairs.filter(here), ...had.born.filter(here)];
}

/**
 * The armed margin: free members closer to each other than `armedMarginBase +
 * armedClosingTime x closing speed`, between their bounding spheres, are integrated (Full tier). A
 * quiescent member that nobody attends, outside the margin of every other member and above the terrain
 * gate, is ARMED: not stepped, not placed, not looked at until an event of its conic or a test of its
 * margin that cannot be excluded (./armed.ts). The test itself is the swept test: a pair with an Armed
 * member is judged on the states of the test ticks (`claim.armedTestInterval`: the margin's closing term
 * covers the travel between two tests twenty times over); every other pair at every control tick.
 */
export function refreshMargins(island: IslandImpl): void {
  const free: Rec[] = [];
  for (const rec of island.active) {
    rec.nearOther = false;
    if (rec.vessel.hold === null) free.push(rec);
  }
  // The pairs with an Armed member: a member inside a margin leaves the tier here, flagged like its neighbour.
  if (island.tick % island.armedTestTicks === 0) island.armedTier.proximity(island.tick);
  for (let i = 0; i < free.length; i++) {
    for (let j = i + 1; j < free.length; j++) {
      if (nearNow(island, free[i]!, free[j]!)) {
        free[i]!.nearOther = true;
        free[j]!.nearOther = true;
      }
    }
  }
  for (const rec of island.active.slice()) {
    if (rec.mode === 'rails' && !rec.attended && seatFor(island, rec) === null && !rec.nearOther && rec.orbit !== null && aboveGate(island, rec)) arm(island, rec);
  }
}

/** The armed-margin condition of two free members on their states at the island's tick. */
export function nearNow(island: IslandImpl, p: Rec, q: Rec): boolean {
  fresh(island, p);
  fresh(island, q);
  const claim = island.deps.rules.claim;
  const dx = q.vessel.r.x - p.vessel.r.x;
  const dy = q.vessel.r.y - p.vessel.r.y;
  const dz = q.vessel.r.z - p.vessel.r.z;
  const range = Math.sqrt(dx * dx + dy * dy + dz * dz);
  const gap = range - structureOf(p.vessel).boundingRadius - structureOf(q.vessel).boundingRadius;
  let margin = claim.armedMarginBase;
  if (gap >= margin && range > 0) {
    // Closing speed along the line between the two (positive = approaching).
    const closing = -((q.vessel.v.x - p.vessel.v.x) * dx + (q.vessel.v.y - p.vessel.v.y) * dy + (q.vessel.v.z - p.vessel.v.z) * dz) / range;
    if (closing > 0) margin += claim.armedClosingTime * closing;
  }
  return gap < margin;
}

/** Pairs born overlapping stop ignoring each other once their bounding spheres are clear by the rules' clearance. */
export function clearNascent(island: IslandImpl): void {
  if (island.nascentPairs.length === 0) return;
  const clearance = island.deps.rules.contact.nascentClearance;
  island.nascentPairs = island.nascentPairs.filter((p) => {
    const a = island.rec(p.a);
    const b = island.rec(p.b);
    if (!a || !b) return false;
    fresh(island, a);
    fresh(island, b);
    // Clear bounding spheres settle it; inside them the colliders are asked. THE SPHERES ARE THE COLLIDERS' (the
    // radius about the VES origin of what can touch: `collidersOf`), not the structure's bounding radius: that one
    // does not hold a lander's legs when they are down (their collider is the cylinder about hinges and feet at
    // the current deployment), and a lander that left its adapter with the legs down would be let go of while the
    // leg cylinder still stands in the adapter: the pass would then move the two apart at its correction speed.
    if (v3.dist(a.vessel.r, b.vessel.r) - collidersOf(a.vessel).radius - collidersOf(b.vessel).radius >= clearance) return false;
    return vesselsWithin(a.vessel, b.vessel, clearance);
  });
}

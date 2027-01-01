/**
 * INPUTS: their order, the queue, whom an input addresses, and what each kind does.
 */
import { TICKS_PER_SECOND } from '../clock';
import { engage, handsOff, leave, man, placesOf, profileAt, sample, showSwitches, stationOn } from '../control/stations';
import { commandOf } from '../control/words';
import { setSasEnabled, setSasMode, structureOf } from '../vessel';
import { dockFace } from '../vessel/dock';
import { findPart, samePart } from '../vessel/ids';
import { stowedCrafts } from '../vessel/stowed';
import { type AdvanceReport, type CommandOutcome, INPUT_REPLICATION, type InputReceipt, type IslandInput } from './api';
import { wayToStation } from './boarding';
import { encodeMember } from './codec';
import { helmOnly, mayPress, NO_AUTHORITY, noSuchButton, press as pressButton, steers } from './commands';
import { moveJoint } from './drives';
import { setFixtureState, takeFixture } from './fixtures';
import type { IslandImpl } from './island';
import { workLatch } from './latches';
import { add, byId, depart, type Rec, settleMember, wake } from './members';
import { applyOp, decodeBlob } from './ops';
import { clearPair } from './pairs';
import { applyDeed, comingTo, decideFor, enterPerson, exitPerson, moveBody, onFoot, retimed, stopBody } from './persons';
import { NO_PUMP, pumpInput } from './pumps';
import { emptyReport, mergeReports } from './report';
import { wakeUnsupported } from './rest';
import { notePast, tryRewind } from './rewind';
import { controlIndex, craftCommandsIn, freePlace, giveHelm, passHelm, profilesOf, Seat, seated, seatOfPrincipal, standUp, takePlace } from './seats';
import { commandOnTwin, following, inputVoids, shadowFrom, shadowIs, voidShadow, voidShadows } from './twins';
import { setUpright } from './upset';
import { pressByHand, pressOf } from './uses';
import { sampleAtItsStamp } from './walks';
import { pieceOfDebris } from './welds';
import { NO_PROFILE } from './wire';

/** The canonical order of inputs: tick, account id, sequence. */
export const inputOrder = (a: IslandInput, b: IslandInput): number => a.tick - b.tick || byId(a.accountId, b.accountId) || a.seq - b.seq;

/** A `jump` to `toTick` is taken where the island (or its stamp) stands at `tick`: a whole tick after it - never into the past or nowhere. */
export const jumpAccepted = (toTick: number, tick: number): boolean => Number.isInteger(toTick) && toTick > tick;

/**
 * An input stamped for a later tick is queued and applied AT that tick (a rails advance lands there), the
 * queued inputs of one tick in the canonical order (tick, account, sequence) whichever arrived first. One
 * stamped for the island's tick or earlier is applied NOW (its receipt is the answer to this call): together
 * with whatever is still queued for this tick, in the canonical order; and when nothing is queued for it,
 * at once. Two inputs that both arrive when the island already stands at their tick are therefore applied in
 * the order of arrival: the order of two calls, which a journal holds like every other call.
 */
export function applyInput(island: IslandImpl, input: IslandInput): InputReceipt {
  if (!Number.isFinite(input.tick)) return { appliedTick: island.tick, accepted: false, reason: 'Invalid tick' };
  // AN INPUT A REPLICA DOES NOT APPLY (`INPUT_REPLICATION`, 'authoritative') is refused at once, whatever its tick: not queued.
  const replicaRefusal = replicaRefuses(island, input);
  if (replicaRefusal !== null) return { appliedTick: island.tick, accepted: false, reason: replicaRefusal };
  // A JUMP INTO THE PAST OR NOWHERE (its `toTick` not a whole number, or not after its own tick) is refused when it is
  // given, at once and not queued: what can be refused then is (a refused jump forces no landing).
  if (input.kind === 'jump' && !jumpAccepted(input.toTick, input.tick)) return { appliedTick: island.tick, accepted: false, reason: 'Invalid jump' };
  if (input.tick > island.tick) {
    // (What names a station its hand will not be at then moves nothing: said now, while its sender still waits for the answer.)
    if ((input.kind === 'controls' || input.kind === 'act') && numberAt(island, input) !== input.station) return { appliedTick: island.tick, accepted: false, reason: LAST_STATION };
    if (input.kind === 'controls' || input.kind === 'act') {
      const seat = seatOfPrincipal(island, input.accountId);
      const wrong = input.kind === 'act' ? (pressOf(island, input) === null ? notThere(seat, input) : null) : noHand(seat, input);
      if (wrong !== null) return { appliedTick: island.tick, accepted: false, reason: wrong };
    }
    island.queue.push(input);
    return { appliedTick: input.tick, accepted: true };
  }
  if (input.tick < island.tick) {
    const walked = input.kind === 'controls' ? sampleAtItsStamp(island, input) : null;
    if (walked !== null) return walked;
    const rec = addressOf(island, input);
    if (rec !== null && tryRewind(island, rec, input)) return { appliedTick: input.tick, accepted: true };
  }
  if (!island.queue.some((i) => i.tick <= island.tick)) return applyNow(island, input);
  island.queue.push(input);
  return applyDue(island, island.carried, input) ?? { appliedTick: island.tick, accepted: false, reason: 'Not applied' };
}

/** `Island.queued`: the queue, read only, in the order the island will apply it (the canonical order; a stable sort, as `applyDue`'s). */
export function queued(island: IslandImpl): readonly IslandInput[] {
  return island.queue.slice().sort(inputOrder);
}

/** The inputs stamped for the island's tick (or before it), in the canonical order, into the report of the advance that begins. */
export function applyQueued(island: IslandImpl): void {
  applyDue(island, island.report, null);
}

/** Apply every queued input that is due, in the canonical order; their outcomes go into `into`. Returns the receipt of `wanted`. */
function applyDue(island: IslandImpl, into: AdvanceReport, wanted: IslandInput | null): InputReceipt | null {
  if (!island.queue.some((i) => i.tick <= island.tick)) return null;
  const due = island.queue.filter((i) => i.tick <= island.tick);
  island.queue = island.queue.filter((i) => i.tick > island.tick);
  due.sort(inputOrder);
  const outer = island.report;
  let mine: InputReceipt | null = null;
  for (const input of due) {
    const receipt = applyNow(island, input);
    if (input === wanted) {
      mine = receipt;
      continue;
    }
    // A QUEUED INPUT REFUSED AT ITS STAMP LEAVES NO WORD (its author's replica refuses it at the same tick by the same code):
    // it is counted (`InputCounters.refusedAtStamp`, not state) - but a replica's refusal of a kind only the server applies.
    // Of a button somebody here pressed the authoritative island says so all the same: it was told taken when it was queued.
    if (!receipt.accepted && replicaRefuses(island, input) === null) island.counters.inputs.refusedAtStamp++;
    if (receipt.outcome) into.commands.push(receipt.outcome);
    else if (!receipt.accepted && input.kind === 'act' && island.mode === 'authoritative' && !island.replays && (island.seats.has(input.accountId) || island.person(input.accountId) !== null)) into.commands.push({ accountId: input.accountId, seq: input.seq, vesselId: '', tick: receipt.appliedTick, ok: false, ...(receipt.reason === undefined ? {} : { reason: receipt.reason }) });
    if (receipt.report) mergeReports(into, receipt.report);
  }
  island.report = outer;
  return mine;
}

/**
 * People take their step at the end of a landing, and on rails nobody lands for a sample of theirs: those stamped before this tick are in
 * their hands now. So a sample counts in the same step whether the island came here on rails or by steps, and whether it came in time.
 */
export function handsBefore(island: IslandImpl): void {
  const due = island.queue.filter((i): i is Extract<IslandInput, { kind: 'controls' }> => i.kind === 'controls' && i.tick < island.tick && onFoot(island, i.accountId) !== null);
  if (due.length === 0) return;
  island.queue = island.queue.filter((i) => !due.some((d) => d === i));
  for (const i of due.sort(inputOrder)) {
    const wrong = i.station === 0 ? moveBody(island, onFoot(island, i.accountId)!, i.controls.profile, i.controls.values, i.tick) : LAST_STATION;
    if (wrong !== null) island.counters.inputs.refusedAtStamp++;
  }
}

/**
 * A due input may make the island step (`mustIntegrate`), unless it will be refused when it is applied: a refused one forces no step, for
 * no replica is told of it. Decided before the island decides to integrate, from what an advance on rails does not change: seats,
 * helms, members, command authority. Judged only while everything due is of the kinds that can be judged ahead (`INPUT_REPLICATION`):
 * a station taken before them may make them good.
 */
export function dueInputMayStep(island: IslandImpl): boolean {
  let due = false;
  for (const i of island.queue) {
    if (i.tick > island.tick) continue;
    // (The table's column: a kind that steps when due whatever becomes of it; one that never steps - a jump - is no reason.)
    const steps = INPUT_REPLICATION[i.kind].steps;
    if (steps === 'never') continue;
    due = true;
    if (steps === 'always') return true;
  }
  if (!due) return false;
  for (const i of island.queue) if (i.tick <= island.tick && INPUT_REPLICATION[i.kind].steps === 'accepted' && !changesNothing(island, i)) return true;
  return false;
}

/**
 * An input that steps only when it is applied will change nothing the step reads: it is refused, or it is a sample of a station the
 * vessel is not steered from, which is kept there and moves nothing.
 */
function changesNothing(island: IslandImpl, input: IslandInput): boolean {
  if (input.kind !== 'controls' && input.kind !== 'act') throw new Error(`island: an input of kind "${input.kind}" is not judged ahead (INPUT_REPLICATION states it steps ${INPUT_REPLICATION[input.kind].steps})`);
  const seat = seatOfPrincipal(island, input.accountId);
  const rec = seat === null ? null : island.rec(seat.vesselId);
  if (seat === null || rec === null || !atStation(seat, input)) return true;
  if (input.kind === 'controls') return !steers(island, rec, seat) || rec.controllable === false;
  return helmOnly(seat, input.action) && !steers(island, rec, seat);
}

/** The station the hand believes it is at is the one it is at. A goal sits nowhere and says 0. */
const atStation = (seat: Seat, input: { station: number }): boolean => seat.number === input.station;

/**
 * Where an input is applied, resolved when it is applied: a hand's at its seat, whose vessel a dock or a division may have renamed since;
 * a `station` naming a craft in the member that holds that craft; every other at the member it names. Null: none, or none is named.
 */
function addressOf(island: IslandImpl, input: IslandInput): Rec | null {
  switch (input.kind) {
    case 'act':
    case 'controls': {
      const seat = seatOfPrincipal(island, input.accountId);
      return seat === null ? null : island.rec(seat.vesselId);
    }
    case 'exit':
    case 'person': {
      const seat = island.seats.get(input.account);
      return seat === undefined ? null : island.rec(seat.vesselId);
    }
    case 'station': {
      const named = island.rec(input.vesselId);
      const craftId = input.craftId ?? (input.key === null ? null : input.key.craft);
      if (craftId === null) return named;
      const holds = (r: Rec): boolean => r.vessel.crafts.some((c) => c.craftId === craftId);
      if (named !== null && holds(named)) return named;
      return island.recs.find(holds) ?? null;
    }
    case 'engage':
    case 'joint':
    case 'upright':
    case 'latch':
      return island.recs.find((r) => findPart(r.vessel, input.key) >= 0) ?? null;
    case 'flow': {
      // (Between two crafts of one vessel; one that ends in a town's tank has one end here.)
      const has = (r: Rec): boolean => ('start' in input ? r.vessel.crafts.some((c) => c.craftId === input.start.to || c.craftId === input.start.from) : r.vessel.flows.some((f) => f.id === ('stop' in input ? input.stop : input.drop)));
      return island.recs.find(has) ?? null;
    }
    case 'helm':
    case 'remove':
    case 'reservation':
    case 'protect':
    case 'destruct':
    case 'timer':
    case 'settle':
      return island.rec(input.vesselId);
    default:
      return null;
  }
}

/** Why this island refuses `input` for being a replica's (the predict mode) and of a kind only the authoritative island applies (`INPUT_REPLICATION`); null = it does not. */
function replicaRefuses(island: IslandImpl, input: IslandInput): string | null {
  const row = INPUT_REPLICATION[input.kind];
  return island.mode === 'predict' && row.replica === 'authoritative' ? `Authoritative only (a replica does not apply a ${input.kind}): ${row.what}` : null;
}

/**
 * The tick of the earliest input queued for a later tick; null = none. Under the canonical cut one that will change nothing is no landing:
 * it is applied at the next one.
 */
export function nextInputTick(island: IslandImpl): number | null {
  let t: number | null = null;
  for (const i of island.queue) {
    if (i.tick <= island.tick || (t !== null && i.tick >= t)) continue;
    if (island.canonicalCut && INPUT_REPLICATION[i.kind].steps === 'accepted' && changesNothing(island, i)) continue;
    t = i.tick;
  }
  return t;
}

/** The number of the station a hand is at when its input comes to be applied: by what waits in the queue before it, else as it sits now or, on foot, will by then. */
function numberAt(island: IslandImpl, input: IslandInput): number {
  const walks = onFoot(island, input.accountId);
  if (walks !== null) return comingTo(island, walks, input.tick);
  let next: IslandInput | null = null;
  for (const i of island.queue) if ((i.kind === 'station' || i.kind === 'exit') && i.account === input.accountId && inputOrder(i, input) <= 0 && (next === null || inputOrder(next, i) <= 0)) next = i;
  return next === null ? (seatOfPrincipal(island, input.accountId)?.number ?? 0) : next.kind === 'station' ? next.number : 0;
}

/** Why no button of the station the act names is that one; null when one is, or when its hand sits down there only later. */
const notThere = (seat: Seat | null, input: Extract<IslandInput, { kind: 'act' }>): string | null => (seat === null || !atStation(seat, input) ? null : noSuchButton(seat, input.action, input.arg));

/** Why the station a sample names is not steered by such a hand; null when it is, or when its hand sits down there only later and the sample could be read. */
const noHand = (seat: Seat | null, input: Extract<IslandInput, { kind: 'controls' }>): string | null =>
  (seat === null || !atStation(seat, input) ? input.controls.profile === NO_PROFILE : input.controls.profile !== seat.flown?.number) ? NOTHING_TO_STEER : null;

const NOTHING_TO_STEER = 'Nothing to steer here';

/** Why a sample or an act of a hand that has sat down elsewhere since is not taken. */
export const LAST_STATION = 'Of another station';

/** Kinds that change nothing of a member but what its step reads: what is known of the replicas' copies stays good. */
const STILL: ReadonlySet<IslandInput['kind']> = new Set(['controls', 'engage', 'settle', 'clearing', 'jump', 'enter', 'person', 'joint', 'fixture', 'fixtureState'] as const);

export function applyNow(island: IslandImpl, input: IslandInput): InputReceipt {
  const target = addressOf(island, input);
  const receipt = applyOne(island, input);
  if (receipt.accepted) notePast(island, target, input, receipt.report);
  wakeUnsupported(island);
  return receipt;
}

/** The same and nothing that follows from it. */
export function applyOne(island: IslandImpl, input: IslandInput): InputReceipt {
  // (A replica that holds a queued input of a kind it does not apply - it came in the island's bytes - refuses it here, changing nothing.)
  const replicaRefusal = replicaRefuses(island, input);
  if (replicaRefusal !== null) return { appliedTick: island.tick, accepted: false, reason: replicaRefusal };
  const target = addressOf(island, input);
  if (target !== null && 'vesselId' in input && target.vessel.id !== input.vesselId) island.counters.inputs.rebound++;
  // (Whatever changes a member otherwise than its step under its controls does voids what is known of a replica's copy:
  // of every member; where the island follows the break-ups, of the member the input is about, `inputVoids`. A `settle`
  // and a `clearing` change no vessel - a member's mode and conic, a pair of the list - and void nothing, as the host's
  // calls they were did not; nor does a `jump`, which changes where the island lands next and no member.)
  if (!STILL.has(input.kind)) {
    if (following(island)) inputVoids(island, input, target);
    else voidShadows(island);
  }
  const appliedTick = island.tick;
  const refuse = (reason: string): InputReceipt => ({ appliedTick, accepted: false, reason });
  const ok: InputReceipt = { appliedTick, accepted: true };
  switch (input.kind) {
    case 'controls': {
      const seat = seatOfPrincipal(island, input.accountId);
      const station = seat?.station ?? null;
      const profile = seat?.flown ?? null;
      const walks = onFoot(island, input.accountId);
      if (walks !== null) {
        const wrong = input.station === 0 ? moveBody(island, walks, input.controls.profile, input.controls.values, input.tick) : LAST_STATION;
        return wrong === null ? ok : refuse(wrong);
      }
      if (seat === null || target === null) return refuse('Not aboard this vessel');
      if (!atStation(seat, input)) return refuse(LAST_STATION);
      if (station === null || profile === null || input.controls.profile !== profile.number) return refuse(NOTHING_TO_STEER);
      // At the helm without command authority (no living crew, no remote avionics) the levers stay where they are. Off the helm a sample is
      // kept at its station and steers nothing until the craft is its own again.
      if (target.controllable === false && steers(island, target, seat)) return refuse(NO_AUTHORITY);
      sample(station, profile, input.controls.values, station.goal === input.accountId);
      return ok;
    }
    case 'act': {
      const press = pressOf(island, input);
      if (press !== null) return pressByHand(island, press, input);
      const rec = target;
      const seat = seatOfPrincipal(island, input.accountId);
      if (seat === null || rec === null) return refuse('Not aboard this vessel');
      if (!atStation(seat, input)) return refuse(LAST_STATION);
      const mayNot = mayPress(island, rec, seat, input.action, input.arg);
      if (mayNot !== null) return refuse(mayNot);
      const saved = island.report;
      island.report = emptyReport();
      // What a replica holds of the commanded member (`following`): a replica presses the same button at this tick
      // on its own copy. Where that copy is the member to the bit, so it is after the act, and the twin is made
      // again of the member; where it is not (a member in contact, within the tolerances), the twin takes an act
      // that sets a switch, and any other leaves the replica's copy unknown.
      const s = following(island) ? island.shadows.get(rec) : undefined;
      const exact = s !== undefined && s.ok && shadowIs(island, rec, s);
      // (The craft it was pressed in and the member as they were before: a stage may seat them elsewhere, an undock may rename it.)
      const craftBefore = seat.craftId;
      const appliedTo = rec.vessel.id;
      const command = seat.profile === null ? null : commandOf(seat.profile, input);
      const result = pressButton(island, rec, seat, input.action, input.arg);
      if (s !== undefined && result === null && island.shadows.get(rec) === s) {
        if (exact && !rec.removed && rec.vessel.hold === null) shadowFrom(island, rec, encodeMember(island, rec)).touch = s.touch;
        else if (command === null || !s.ok || !commandOnTwin(island, rec, s, command, craftBefore)) voidShadow(island, rec);
      }
      const report = island.report;
      island.report = saved;
      const outcome: CommandOutcome = { accountId: input.accountId, seq: input.seq, vesselId: appliedTo, tick: appliedTick, ok: result === null };
      if (result !== null) outcome.reason = result;
      return { appliedTick, accepted: true, outcome, report };
    }
    case 'station': {
      const walks = onFoot(island, input.account);
      if (walks !== null) {
        // (Whoever is on their feet has a way to go. The server says whether they may, and what comes of it is told as an input of its own.)
        if (island.mode !== 'authoritative' || island.replays) return ok;
        return decideFor(island, walks, wayToStation(island, walks, target, input));
      }
      if (target === null) return refuse('No vessel');
      return sitDown(island, target, input) ?? ok;
    }
    case 'exit': {
      const seat = island.seats.get(input.account);
      const left = exitPerson(island, input.account);
      if (seat === undefined) return left ? ok : refuse('Not aboard this vessel');
      standUp(island, seat, true);
      island.seats.delete(input.account);
      if (target === null) return ok;
      vacated(island, target, input.account);
      return { ...ok, left: target.vessel.id };
    }
    case 'engage': {
      const part = target === null ? undefined : target.vessel.parts[findPart(target.vessel, input.key)];
      const profile = part === undefined ? null : profileAt(part, input.item, profilesOf(island));
      if (target === null || part === undefined || profile === null) return refuse('No such station');
      const station = stationOn(part, input.item) ?? (input.goal === null ? null : man(target.vessel, part, input.item, profile));
      if (station === null) return ok;
      const held = [...island.seats.values()].some((x) => x.accountId !== input.goal && x.vesselId === target.vessel.id && samePart(x.part, input.key) && x.item === input.item);
      engage(station, profile, input.goal, input.groups, input.confirm);
      if (!held) leave(part, station, profile, false);
      wake(island, target);
      return ok;
    }
    case 'enter':
    case 'person':
    case 'joint': {
      const wrong = input.kind === 'enter' ? enterPerson(island, input.person) : input.kind === 'person' ? applyDeed(island, input.account, input.op) : moveJoint(island, target, input);
      return wrong === null ? ok : refuse(wrong);
    }
    case 'upright':
      return target !== null && setUpright(island, target) ? ok : refuse('It has no wheels to stand on');
    case 'latch': {
      const wrong = workLatch(island, target, input);
      return wrong === null ? ok : refuse(wrong);
    }
    case 'fixture':
    case 'fixtureState': {
      const wrong = input.kind === 'fixture' ? takeFixture(island, input) : setFixtureState(island, input);
      return wrong === null ? ok : refuse(wrong);
    }
    case 'flow': {
      const why = target === null ? NO_PUMP : pumpInput(island, target, input);
      return why === null ? ok : refuse(why);
    }
    case 'helm': {
      // A DELIBERATE HAND-OVER: sent BY THE PILOT AT THE HELM,
      // to a pilot seated aboard (herself: another craft or control part). Nothing else is needed for the helm to move:
      // it passes by rule when its holder leaves (`passHelm`), and a vacant helm is taken by the first pilot seated.
      const rec = island.rec(input.vesselId);
      if (!rec) return refuse('No vessel');
      const v = rec.vessel;
      if (rec.pilot === null || rec.pilot !== input.accountId) return refuse('Not at the helm');
      const seat = input.pilot === null ? undefined : island.seats.get(input.pilot);
      if (!seat || seat.vesselId !== v.id) return refuse('The helm is handed to a pilot aboard');
      // THE HELM IS TAKEN AT A SEAT'S OWN CONTROL PART: HER craft (the one her seat sits in; the craft named must be it) and a part of it she may fly
      // from - her control point, or the part named, which must be a command part or a docking port of her craft (as
      // the `controlPoint` command's). A seat whose craft is destroyed takes no helm. Who may ask and when is the host's
      // (ARCHITECTURE 7.5's grants): the island's side is this.
      if (seat.craftId !== null && input.craftId !== null && input.craftId !== seat.craftId) return refuse('Not her craft');
      const craft = v.crafts.findIndex((c) => c.craftId === (input.craftId ?? seat.craftId));
      if (craft < 0) return refuse('No such craft');
      if (!craftCommandsIn(v, v.crafts[craft]!.craftId)) return refuse(stowedCrafts(v).has(craft) ? 'That craft is a load now' : 'Her craft is gone');
      let part = controlIndex(island, rec, seat, craft);
      if (input.controlPartKey !== null) {
        part = v.parts.findIndex((p) => `${v.crafts[p.craft]!.craftId}/${p.instanceId}` === input.controlPartKey);
        if (part < 0) return refuse('No such part');
        if (v.parts[part]!.craft !== craft) return refuse('Not a part of her craft');
        if (v.parts[part]!.command === null && dockFace(v.parts[part]!) === null) return refuse('Not a part to control from');
      }
      // (Who holds it is the member's `pilot`, below: the vessel keeps where it is flown from.)
      v.helm = { craft, controlPart: part };
      rec.pilot = seat.accountId;
      wake(island, rec);
      island.report.events.push({ type: 'helmChanged', ut: island.ut, vesselId: v.id, accountId: input.pilot, callsign: null, craftId: v.crafts[v.helm.craft]!.craftId });
      return ok;
    }
    case 'add': {
      const saved = island.report;
      island.report = emptyReport();
      const vessel = decodeBlob(island, input.vessel, 'raw');
      if (island.rec(vessel.id)) {
        island.report = saved;
        return refuse('Already a member');
      }
      add(island, vessel, { bornTick: input.bornTick, admittedFromHead: input.admittedFromHead });
      vessel.age = (island.tick - input.bornTick) / TICKS_PER_SECOND;
      island.report.arrivals.push({ vesselId: vessel.id, fromVesselId: vessel.id });
      const report = island.report;
      island.report = saved;
      return { appliedTick, accepted: true, report };
    }
    case 'remove': {
      const rec = island.rec(input.vesselId);
      if (!rec) return refuse('No vessel');
      const saved = island.report;
      island.report = emptyReport();
      depart(island, rec, input.reason, island.ut);
      const report = island.report;
      island.report = saved;
      return { appliedTick, accepted: true, report };
    }
    case 'reservation': {
      const rec = island.rec(input.vesselId);
      if (!rec) return refuse('No vessel');
      rec.reservation = input.state;
      return ok;
    }
    case 'protect': {
      // (`Island.weldable` has the rule. An id that is no member is refused: nothing is kept for an id nobody bears.)
      const rec = island.rec(input.vesselId);
      if (!rec) return refuse('No vessel');
      if (rec.protected === input.on) return ok;
      // THE CAP: a protected piece of debris keeps every
      // pair it is in out of the weld backstop, so A PROTECTED PIECE MUST NOT UN-BOUND A PILE. Protection is of the piece
      // a pilot targets or sits in - the host protects few: the island protects AT MOST `contactPairBudget` PIECES OF
      // DEBRIS AT ONCE (the backstop's own number: as many protected pieces as the pairs it lets stand) and refuses a
      // protection beyond it, in words. A vessel that is no piece of debris (a craft) is never counted nor refused: the
      // weld rule never takes one.
      if (input.on && pieceOfDebris(island, rec)) {
        const cap = island.deps.rules.contact.contactPairBudget;
        let protectedPieces = 0;
        for (const r of island.recs) if (!r.removed && r.protected && pieceOfDebris(island, r)) protectedPieces++;
        if (protectedPieces >= cap) return refuse(`Protection cap: ${protectedPieces} pieces of debris protected already, the most the island protects (the contact pair budget, ${cap})`);
      }
      rec.protected = input.on;
      // The flag is the member's state and a replica is not given the host's inputs: it is told the member at the next
      // control tick, in whichever form the island tells it (the flag is among the member's items in both).
      if (island.recordOps && island.mode === 'authoritative' && !island.outcomes.has(rec)) island.outcomes.set(rec, []);
      return ok;
    }
    case 'destruct': {
      const rec = island.rec(input.vesselId);
      if (!rec) return refuse('No vessel');
      const saved = island.report;
      island.report = emptyReport();
      const parts = rec.vessel.parts.map((_, i) => i);
      applyOp(island, { op: 'destroy', slot: rec.slot, parts, cause: 'explosion' });
      const report = island.report;
      island.report = saved;
      return { appliedTick, accepted: true, report };
    }
    case 'timer': {
      const rec = island.rec(input.vesselId);
      const seat = island.seats.get(input.accountId);
      const walks = onFoot(island, input.accountId);
      if (walks !== null) {
        stopBody(island, walks);
        return ok;
      }
      if (!rec) return refuse('No vessel');
      if (!seat) return refuse('No such pilot');
      const station = seat.station;
      const profile = seat.flown;
      // Their hands are off the sticks; and with the engines, off the levers too. Where the nose is held to is no lever.
      if (station !== null && profile !== null) handsOff(station, profile, input.timer === 'enginesOff' ? 'latched' : 'spring');
      if (input.timer === 'enginesOff') return ok;
      // (The way a SAS that is off was last set to point is nothing the pilot asks for now: it would turn the vessel round.)
      if (rec.pilot === input.accountId && structureOf(rec.vessel).sasAvailable && !rec.vessel.sas.enabled)
        for (const vessel of [rec.vessel, island.shadows.get(rec)?.rec.vessel]) {
          if (!vessel) continue;
          setSasMode(vessel, 'stability');
          setSasEnabled(vessel, true);
        }
      showSwitches(rec.vessel, profilesOf(island));
      return ok;
    }
    case 'rate': {
      if (!(input.rate >= 0)) return refuse('Invalid rate');
      if (input.rate === island.rate) return ok;
      island.rate = input.rate;
      const report = retimed(island);
      return report === null ? ok : { ...ok, report };
    }
    case 'mergeAt':
      island.mergeTick = input.mergeTick;
      return ok;
    case 'settle': {
      const rec = island.rec(input.vesselId);
      if (!rec) return refuse('No vessel');
      settleMember(island, rec);
      return ok;
    }
    case 'clearing': {
      // (A pair taken away that is not there changes nothing; one made of an id that is no member is refused.)
      if (input.on && (!island.rec(input.a) || !island.rec(input.b))) return refuse('No vessel');
      clearPair(island, input.a, input.b, input.on, input.sinceTick);
      return ok;
    }
    case 'jump':
      // (The island stands at or past the tick it names: nothing to land - refused, changing nothing. Never so for a
      // queued one when it comes due: it was given before its `toTick`, and the island lands at its stamp.)
      if (!jumpAccepted(input.toTick, island.tick)) return refuse('Invalid jump');
      island.jumpTo = input.toTick;
      return ok;
  }
}

type Taking = Extract<IslandInput, { kind: 'station' }>;

/** An account takes a station, leaving the one it has. Null when it sits there now. */
export function sitDown(island: IslandImpl, rec: Rec, input: Taking): InputReceipt | null {
  const { account } = input;
  const refuse = (reason: string): InputReceipt => ({ appliedTick: island.tick, accepted: false, reason });
  if (!(Number.isInteger(input.number) && input.number >= 1 && input.number <= 255)) return refuse('No such station number');
  const v = rec.vessel;
  const old = island.seats.get(account);
  const craft = input.craftId === null ? v.helm.craft : v.crafts.findIndex((c) => c.craftId === input.craftId);
  // (Told to sit where it sits: the seat, its levers and its helm stay as they are.)
  const stays = old !== undefined && old.vesselId === v.id && (input.key === null ? input.craftId === null || old.craftId === input.craftId : samePart(old.part, input.key) && (input.item === null || old.item === input.item));
  if (!stays) {
    const place = freePlace(island, rec, account, craft, input.key, input.item);
    if (typeof place === 'string') return refuse(place);
    const seat = old ?? new Seat(island, account);
    const prev = old === undefined ? null : island.rec(old.vesselId);
    if (old !== undefined) standUp(island, old, prev !== rec);
    seat.controlPart = null;
    seat.craftId = v.crafts[craft]?.craftId ?? null;
    takePlace(island, rec, seat, place);
    island.seats.set(account, seat);
    if (prev !== null && prev !== rec) vacated(island, prev, account);
  }
  const seat = island.seats.get(account)!;
  seat.number = input.number;
  // A vacant helm is taken at once by whoever sits where it is flown from; an occupied one stays with its pilot until they hand it over
  // (`helm`) or leave.
  if ((rec.pilot === null || besideGoal(island, rec.pilot, seat)) && flies(rec, seat)) giveHelm(island, rec, seat, false);
  rec.attended = true;
  wake(island, rec);
  return null;
}

/** A passenger's place is nobody's helm, nor is one in a load; a seat without any place is the vessel's, as good as none. */
const flies = (rec: Rec, seat: Seat): boolean => {
  const part = seat.partIn(rec.vessel);
  return part === null || (seat.helmPlace && !stowedCrafts(rec.vessel).has(part.craft));
};

/** The helm is that of a goal, whose station this is: a person there is its pilot. */
const besideGoal = (island: IslandImpl, pilot: string, seat: Seat): boolean => {
  const helm = pilot === seat.accountId ? null : (island.seats.get(pilot)?.station ?? null);
  return helm !== null && helm.goal === pilot && helm === seat.station;
};

/** An account has left a member: who attends it, and the helm it may have had passes by rule. */
export function vacated(island: IslandImpl, rec: Rec, account: string): void {
  rec.attended = seated(island, rec);
  if (rec.pilot !== account) return;
  rec.pilot = null;
  passHelm(island, rec);
}

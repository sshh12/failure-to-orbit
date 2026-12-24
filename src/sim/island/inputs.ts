/**
 * INPUTS: their order, the queue, whom an input addresses, and what each kind does.
 */
import { NEUTRAL_CONTROLS } from '@/core/contracts/controls';
import { v3 } from '@/core/math/vec3';
import { TICKS_PER_SECOND } from '../clock';
import { setSasEnabled, setSasMode, structureOf } from '../vessel';
import { dockFace } from '../vessel/dock';
import { type AdvanceReport, COMMAND_AUTHORITY, type CommandOutcome, INPUT_REPLICATION, type InputReceipt, type IslandInput } from './api';
import { encodeMember } from './codec';
import { command, NO_AUTHORITY } from './commands';
import type { IslandImpl } from './island';
import { add, byId, depart, type Rec, settleMember, wake } from './members';
import { applyOp, decodeBlob } from './ops';
import { clearPair } from './pairs';
import { emptyReport, mergeReports } from './report';
import { wakeUnsupported } from './rest';
import { tryRewind } from './rewind';
import { clampControls, cloneControls, controlIndex, craftCommandsIn, giveHelm, helmCraftId, newSeat, passHelm, seated } from './seats';
import { commandOnTwin, following, inputVoids, shadowFrom, shadowIs, voidShadow, voidShadows } from './twins';
import { pieceOfDebris } from './welds';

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
    island.queue.push(input);
    return { appliedTick: input.tick, accepted: true };
  }
  if (input.tick < island.tick) {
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
    if (!receipt.accepted && replicaRefuses(island, input) === null) island.counters.inputs.refusedAtStamp++;
    if (receipt.outcome) into.commands.push(receipt.outcome);
    if (receipt.report) mergeReports(into, receipt.report);
  }
  island.report = outer;
  return mine;
}

/**
 * A DUE INPUT MAY MAKE THE ISLAND STEP (`mustIntegrate`), unless it will be refused when it is applied
 * (a refused input forces no step; a replica is never told of it). Decided here,
 * before the island decides to integrate, from what an advance on rails does not change - the seats, the helms, the
 * membership, a member's command authority: the levers and the navball's reference of an account that is not at the
 * helm of the vessel the input names (`applyNow`'s 'Not at the helm', and for the levers its command authority) will
 * be refused. That is judged of each due input alone only when every due input is one of those two kinds (they change
 * no seat, helm or member); when another kind is due (a seat, a helm, a command, an addition ...), the step stays as it
 * was. NOTHING IS REFUSED AT THE QUEUE that is not refused there already (an invalid tick): an input queued for a later
 * tick may be made acceptable by a seat or a helm queued before it.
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
  for (const i of island.queue) if (i.tick <= island.tick && INPUT_REPLICATION[i.kind].steps === 'accepted' && !refusedAtTheHelm(island, i)) return true;
  return false;
}

/**
 * An input of a kind that steps only when it will be applied (`INPUT_REPLICATION`'s 'accepted': the levers and the
 * navball's reference) will CHANGE NOTHING THE STEP READS when applied now - the conditions of `applyNow`, read without
 * applying: refused (a reference off the helm, a vessel she is not aboard, the levers at a helm without authority), or
 * the levers of a seat that is not at the helm, which are RECORDED for her seat and steer nothing
 * (what a refused lever meant for the schedule holds for a recorded one - it forces no step, and under
 * the canonical cut it is applied at the next landing). Throws for an input of any other kind: no rule here judges one ahead.
 */
function refusedAtTheHelm(island: IslandImpl, input: IslandInput): boolean {
  if (input.kind !== 'controls' && input.kind !== 'reference') throw new Error(`island: an input of kind "${input.kind}" is not judged ahead (INPUT_REPLICATION states it steps ${INPUT_REPLICATION[input.kind].steps})`);
  // (Addressed as `applyNow` addresses it, `addressOf`: the member her seat is in - a rails advance moves no seat.)
  const seat = island.seats.get(input.accountId);
  const rec = addressOf(island, input);
  if (!seat || rec === null || seat.vesselId !== rec.vessel.id || rec.pilot !== input.accountId) return true;
  return input.kind === 'controls' && rec.controllable === false;
}

/**
 * WHERE AN INPUT IS APPLIED: ITS ADDRESS, RESOLVED WHEN IT IS APPLIED (`IslandInput` has the law). A PILOT's INPUT IS HERS, NOT A VESSEL ID's - the same code on the
 * server's island and in every replica, so both apply it to one member and neither translates an id:
 *  - `command`, `controls`, `reference` OF AN ACCOUNT WITH A SEAT IN THIS ISLAND: the member her seat is in. Her seat is moved
 *    with her craft by everything that changes its id - a hard dock (`dockAccess.absorbed`), a member renamed (`renamed`),
 *    every division (`reseat`) - so the queue is never rewritten. The id the input states is the sender's belief at her press
 *    and decides nothing. OF AN ACCOUNT WITHOUT A SEAT (none of the three is ever accepted from one: each needs her seat - a
 *    pilot who left between the take and the stamp, a LocalSession following a piece nobody can sit in): the member it names,
 *    as before, so it is refused for the reason it always was.
 *  - `seat`, ABOARD, NAMING A CRAFT: the member that holds that craft (the named one first, then in slot order: a craft id is
 *    one craft's); null - 'No vessel' - when no member holds it. Naming no craft, and a leave: the member named.
 *  - EVERY OTHER INPUT that names a vessel (the universe's own: the timers, a removal, a reservation, a protection, a destruct,
 *    a helm, a settle): the member it names. Null for a kind that names none or names two (`add`, `rate`, `mergeAt`, `jump`,
 *    `clearing`) and for an id that is no member.
 * A read: it changes nothing (what it counts is counted where the input is applied, `applyNow`).
 */
function addressOf(island: IslandImpl, input: IslandInput): Rec | null {
  switch (input.kind) {
    case 'command':
    case 'controls':
    case 'reference': {
      const seat = island.seats.get(input.accountId);
      return island.rec(seat ? seat.vesselId : input.vesselId);
    }
    case 'seat': {
      const craftId = input.aboard ? (input.craftId ?? null) : null;
      const named = island.rec(input.vesselId);
      if (craftId === null) return named;
      const holds = (r: Rec): boolean => r.vessel.crafts.some((c) => c.craftId === craftId);
      if (named !== null && holds(named)) return named;
      for (const r of island.recs) if (holds(r)) return r;
      return null;
    }
    case 'helm':
    case 'remove':
    case 'reservation':
    case 'protect':
    case 'destruct':
    case 'timer':
    case 'settle':
      return island.rec(input.vesselId);
    case 'add':
    case 'rate':
    case 'mergeAt':
    case 'clearing':
    case 'jump':
      return null;
  }
}

/** Why this island refuses `input` for being a replica's (the predict mode) and of a kind only the authoritative island applies (`INPUT_REPLICATION`); null = it does not. */
function replicaRefuses(island: IslandImpl, input: IslandInput): string | null {
  const row = INPUT_REPLICATION[input.kind];
  return island.mode === 'predict' && row.replica === 'authoritative' ? `Authoritative only (a replica does not apply a ${input.kind}): ${row.what}` : null;
}

/**
 * The tick of the earliest input queued for a later tick; null = none. Under THE CANONICAL CUT an input that will be
 * refused (the levers or the reference of an account not at the helm: `refusedAtTheHelm`, decided from what a rails
 * advance does not change, and an input of another kind before it is a landing of its own) is no landing: it is
 * applied, and refused, at the next landing.
 */
export function nextInputTick(island: IslandImpl): number | null {
  let t: number | null = null;
  for (const i of island.queue) {
    if (i.tick <= island.tick || (t !== null && i.tick >= t)) continue;
    if (island.canonicalCut && INPUT_REPLICATION[i.kind].steps === 'accepted' && refusedAtTheHelm(island, i)) continue;
    t = i.tick;
  }
  return t;
}

export function applyNow(island: IslandImpl, input: IslandInput): InputReceipt {
  const receipt = applyOne(island, input);
  wakeUnsupported(island);
  return receipt;
}

function applyOne(island: IslandImpl, input: IslandInput): InputReceipt {
  // (A replica that holds a queued input of a kind it does not apply - it came in the island's bytes - refuses it here, changing nothing.)
  const replicaRefusal = replicaRefuses(island, input);
  if (replicaRefusal !== null) return { appliedTick: island.tick, accepted: false, reason: replicaRefusal };
  // THE INPUT's ADDRESS, RESOLVED NOW (`addressOf`): a pilot's command, levers and reference go to
  // the member her seat is in, a seat naming a craft to the member that holds it. Where that is not the vessel the input names
  // (the sender's belief at her press), it is counted - not state: how often the law mattered.
  const target = addressOf(island, input);
  if (target !== null && 'vesselId' in input && target.vessel.id !== input.vesselId) island.counters.inputs.rebound++;
  // (Whatever changes a member otherwise than its step under its controls does voids what is known of a replica's copy:
  // of every member; where the island follows the break-ups, of the member the input is about, `inputVoids`. A `settle`
  // and a `clearing` change no vessel - a member's mode and conic, a pair of the list - and void nothing, as the host's
  // calls they were did not; nor does a `jump`, which changes where the island lands next and no member.)
  if (input.kind !== 'controls' && input.kind !== 'settle' && input.kind !== 'clearing' && input.kind !== 'jump') {
    if (following(island)) inputVoids(island, input, target);
    else voidShadows(island);
  }
  const appliedTick = island.tick;
  const refuse = (reason: string): InputReceipt => ({ appliedTick, accepted: false, reason });
  const ok: InputReceipt = { appliedTick, accepted: true };
  switch (input.kind) {
    case 'controls': {
      // (Her seat is the address: with a seat, `target` is the member it is in; without one she is aboard nothing.)
      const seat = island.seats.get(input.accountId);
      const rec = target;
      if (!seat || !rec || seat.vesselId !== rec.vessel.id) return refuse('Not aboard this vessel');
      // A SEAT'S LEVERS ARE HERS AND ARE WHAT SHE LAST SAID, AT THE HELM OR NOT - never refused for not being at the helm - recorded for her seat. Several
      // accounts may sit in one vessel and the helm alone steers it ("one helm or none": `controlsOf`
      // reads the seat at the helm), so a lever of a seat off the helm changes nothing the step reads (it forces no step:
      // `refusedAtTheHelm`); when her craft is her own again (an undock, the helm passed to her by rule) the vessel takes
      // the levers her seat holds then - a neutral said while docked is neutral at the undock.
      // At the helm without command authority (no living crew in a command part, no remote avionics) the levers stay where they are.
      if (rec.pilot === input.accountId && rec.controllable === false) return refuse(NO_AUTHORITY);
      seat.controls = clampControls(input.controls);
      seat.sasHold = input.sasHold ? v3.clone(input.sasHold) : null;
      return ok;
    }
    case 'reference': {
      const seat = island.seats.get(input.accountId);
      if (!seat || !target || seat.vesselId !== target.vessel.id || target.pilot !== input.accountId) return refuse('Not at the helm');
      seat.reference = input.reference;
      return ok;
    }
    case 'command': {
      // (Addressed to the member her seat is in, `target`; of an account without a seat, the member named - and refused below.)
      const rec = target;
      const seat = island.seats.get(input.accountId);
      if (!rec) return refuse('No vessel');
      // WHO COMMANDS WHAT (`COMMAND_AUTHORITY`, the one table): a command of her own craft from her seat, at the helm or
      // not; what moves the whole vessel from the helm alone.
      const helmOnly = COMMAND_AUTHORITY[input.command.kind] === 'helm';
      if (!seat || seat.vesselId !== rec.vessel.id) return refuse(helmOnly ? 'Not at the helm' : 'Not aboard this vessel');
      if (helmOnly && rec.pilot !== input.accountId) return refuse('Not at the helm');
      if (!rec.controllable) return refuse(NO_AUTHORITY);
      const saved = island.report;
      island.report = emptyReport();
      // What a replica holds of the commanded member (`following`): a replica executes the same command at this tick
      // on its own copy. Where that copy is the member to the bit, so it is after the command, and the twin is made
      // again of the member; where it is not (a member in contact, within the tolerances), the twin takes a command
      // that sets a switch, and any other leaves the replica's copy unknown.
      const s = following(island) ? island.shadows.get(rec) : undefined;
      const exact = s !== undefined && s.ok && shadowIs(island, rec, s);
      // (The craft she commanded from, as it was before the command: a stage may seat her elsewhere. And the member it is
      // applied to, as it was named then: an undock may name it anew.)
      const craftBefore = seat.craftId;
      const appliedTo = rec.vessel.id;
      const result = command(island, rec, input.command, seat);
      if (s !== undefined && result === null && island.shadows.get(rec) === s) {
        if (exact && !rec.removed && rec.vessel.hold === null) shadowFrom(island, rec, encodeMember(island, rec)).touch = s.touch;
        else if (!s.ok || !commandOnTwin(island, rec, s, input.command, craftBefore)) voidShadow(island, rec);
      }
      const report = island.report;
      island.report = saved;
      // (The outcome names the member the command was applied to - its address - not the id it was given with.)
      const outcome: CommandOutcome = { accountId: input.accountId, seq: input.seq, vesselId: appliedTo, tick: appliedTick, ok: result === null };
      if (result !== null) outcome.reason = result;
      return { appliedTick, accepted: true, outcome, report };
    }
    case 'seat': {
      // (Aboard with a craft named: the member that holds that craft at this tick, `addressOf` - whatever id the input states;
      // none holds it: 'No vessel'. Naming no craft, and a leave: the member named.)
      const rec = target;
      if (!rec) return refuse('No vessel');
      if (input.aboard) {
        // The craft she sits in: the one the input names (a craft of this member, by its address), else the craft of the vessel's helm.
        const craftId = input.craftId ?? null;
        // THE ISLAND'S OWN RULE FOR A CRAFT NAMED (O6): A CRAFT ANOTHER ACCOUNT SITS IN IS HERS -
        // a seat in it for this account is refused. The directory seats an account in her own craft (by ownership, the
        // universe's to choose) and never two accounts in one craft, so this refuses nothing the directory would ask.
        if (craftId !== null) for (const other of island.seats.values()) if (other.accountId !== input.accountId && other.craftId === craftId) return refuse("Another pilot's craft");
        const old = island.seats.get(input.accountId);
        if (old) {
          const prev = island.rec(old.vesselId);
          if (prev && prev !== rec) {
            old.vesselId = rec.vessel.id;
            old.craftId = craftId ?? helmCraftId(island, rec);
            old.controlPart = null;
            prev.attended = seated(island, prev);
            // The helm she left passes by rule (`passHelm`).
            if (prev.pilot === input.accountId) {
              prev.pilot = null;
              passHelm(island, prev);
            }
          } else if (craftId !== null && craftId !== old.craftId) {
            old.craftId = craftId;
            old.controlPart = null;
          }
        } else island.seats.set(input.accountId, newSeat(island, input.accountId, rec, craftId));
        // A vacant helm is taken at once, at her craft and her control point; an occupied one stays with its pilot
        // until she hands it over (`helm`) or leaves (`passHelm`).
        if (rec.pilot === null) giveHelm(island, rec, island.seats.get(input.accountId)!, false);
        rec.attended = true;
        wake(island, rec);
      } else {
        if (island.seats.get(input.accountId)?.vesselId === rec.vessel.id) island.seats.delete(input.accountId);
        rec.attended = seated(island, rec);
        // The helm she left passes by rule (`passHelm`).
        if (rec.pilot === input.accountId) {
          rec.pilot = null;
          passHelm(island, rec);
        }
      }
      return ok;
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
      if (!craftCommandsIn(v, v.crafts[craft]!.craftId)) return refuse('Her craft is gone');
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
      if (!rec) return refuse('No vessel');
      if (!seat) return refuse('No such pilot');
      if (input.timer === 'enginesOff') {
        seat.controls.throttle = 0;
        return ok;
      }
      seat.controls = { ...cloneControls(NEUTRAL_CONTROLS), throttle: seat.controls.throttle };
      // (The way a SAS that is off was last set to point is nothing the pilot asks for now: it would turn the vessel round.)
      if (rec.pilot === input.accountId && structureOf(rec.vessel).sasAvailable && !rec.vessel.sas.enabled)
        for (const vessel of [rec.vessel, island.shadows.get(rec)?.rec.vessel]) {
          if (!vessel) continue;
          setSasMode(vessel, 'stability');
          setSasEnabled(vessel, true);
        }
      return ok;
    }
    case 'rate':
      if (!(input.rate >= 0)) return refuse('Invalid rate');
      island.rate = input.rate;
      return ok;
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

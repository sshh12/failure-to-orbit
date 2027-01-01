/** The pilots' inputs: judged, given to the island, and followed until they are applied or can never be. */
import type { InputAcceptance } from '@/core/contracts/universe';
import type { InputReceipt, IslandInput } from '@/sim/island';
import type { HostImpl } from '../host';
import { absorb } from './absorb';
import { advanceIsland, apart } from './advance';
import type { HostedIsland, InputFate, SeatInput } from './api';
import { settle } from './effects';
import { giveInput } from './journal';
import { formationHorizon } from './neighbours';
import { touch } from './store';
import { islandOfMember } from './world';

const walksThere = ({ island }: HostedIsland, accountId: string): boolean => island.person(accountId) !== null && island.seatOf(accountId) === null;

/** The island somebody is up and about in; null: there is none. */
export function walksIn(host: HostImpl, accountId: string): HostedIsland | null {
  for (const h of host.islands.values()) if (walksThere(h, accountId)) return h;
  return null;
}

/** An input the host told 'queued' and the island has not applied yet (`UniverseHost.queuedInputs`). */
export interface QueuedInput {
  accountId: string;
  seq: number;
  vesselId: string;
  stampTick: number;
  /** The tick the island applies it at (its stamp). */
  tick: number;
}

// -------------------------------------------------------------------------------------- inputs

/**
 * An input of a pilot on the vessel it is seated in, or of somebody on foot (`vesselId` ''), stamped by them for `stampTick` (default: now).
 * Applied at the stamp when the island has not stepped it yet, else at the island's tick; every accepted
 * input is acknowledged with its applied tick (`HostListener.inputApplied`, the wire's `inputAck`). `awaited`: it is an act that is
 * only judged at its stamp, and what comes of it is told then (`HostListener.pressed`).
 */
export function pilotInput(host: HostImpl, accountId: string, input: SeatInput, stampTick?: number): { acceptance: InputAcceptance; receipt: InputReceipt | null; seq: number; fate: InputFate | null; awaited: boolean } {
  const h = input.vesselId === '' ? walksIn(host, accountId) : islandOfMember(host, input.vesselId);
  const rec = h ? host.u.islands.get(h.id) : null;
  const seq = (host.inputSeq.get(accountId) ?? 0) + 1;
  if (!h || !rec) return { acceptance: { accepted: false, reason: 'unknownIsland' }, receipt: null, seq, fate: null, awaited: false };
  // (An island that rests stands where its last landing left it: it comes to its clock's tick first.)
  rouse(host, h);
  const stamp = stampTick ?? h.island.tick;
  const acceptance = host.u.holder.acceptInput(h.id, rec.epoch, stamp, h.island.tick);
  if (!acceptance.accepted) return { acceptance, receipt: null, seq, fate: null, awaited: false };
  host.inputSeq.set(accountId, seq);
  // (The number is written with the batch of the input it names, ONCE PER BATCH with the newest: `writeAhead`. A restart does not issue it again.)
  host.seqUnwritten.add(accountId);
  // (Whoever walks or steers has gone where their own page showed them: what they did late counts from when they did it, and the
  // island judges how late that may be, and for whom.)
  const word = h.island.inputOf(accountId, input, { tick: stamp, seq });
  const full = word.kind === 'controls' || walksThere(h, accountId) ? word : { ...word, tick: acceptance.appliedTick };
  // THE ROUTE (the island's own rule, `Island.applyInput`): stamped for a
  // later tick than the island stands at it is QUEUED and applied at its stamp by a step made there; otherwise
  // it is applied AT ONCE, with whatever is still queued for this tick, and no step is made for it.
  const queued = full.tick > h.island.tick;
  const awaited = queued && full.kind === 'act' && h.island.byHand(full);
  const receipt = giveInput(host, h, full);
  const back = full.kind === 'controls' && h.island.seatOf(accountId) !== null && receipt.appliedTick < h.island.tick;
  const fate: InputFate = !receipt.accepted ? 'refused' : queued ? 'queued' : back ? 'atStamp' : 'atOnce';
  if (fate === 'queued') {
    const list = host.queuedInputs.get(h.id);
    const entry: QueuedInput = { accountId, seq, vesselId: input.vesselId, stampTick: stamp, tick: full.tick };
    if (list) list.push(entry);
    else host.queuedInputs.set(h.id, [entry]);
  } else if (host.queuedInputs.size > 0) appliedQueued(host, h);
  host.u.noteInput(accountId, stamp);
  if (receipt.report) absorb(host, h, receipt.report);
  host.tell('inputApplied', accountId, h.id, seq, stamp, receipt.appliedTick, fate);
  settle(host);
  return { acceptance, receipt, seq, fate, awaited: awaited && fate === 'queued' };
}

/**
 * An island that rests is brought to its clock's tick before a pilot's input is judged (rule 5 of `rests`): on
 * rails, by the looks formation asks for on the way. Nothing is done for an island that is being integrated,
 * whose vessels are not `apart` (it never rests), or that stands at its clock's tick already.
 */
export function rouse(host: HostImpl, h: HostedIsland): void {
  const clock = host.u.clocks.get(h.clockId);
  if (!clock || h.tail || !apart(h.island) || h.upkeepTick !== h.island.tick) return;
  const now = host.u.tickOf(clock);
  for (let guard = 0; guard < 64 && host.islands.get(h.id) === h && h.island.tick < now && !h.island.mustIntegrate(); guard++) {
    if (advanceIsland(host, h.id, Math.min(now, h.island.tick + formationHorizon(host, h))) === null) break;
  }
}

/**
 * The island applies the inputs queued for the tick it stands at when its next advance begins, and when an
 * input arrives that is applied at once (`Island.applyInput`): called before the one and after the other, this
 * forgets them. What stays in `queuedInputs` is what the island still holds in its queue.
 */
export function appliedQueued(host: HostImpl, h: HostedIsland): void {
  const list = host.queuedInputs.get(h.id);
  if (!list) return;
  const tick = h.island.tick;
  let kept = 0;
  for (const q of list) if (q.tick > tick) list[kept++] = q;
  // (The list is in the island's document, `hostedDoc`: written again with the batch in which it changed.)
  if (kept !== list.length) touch(host, h);
  if (kept === 0) host.queuedInputs.delete(h.id);
  else list.length = kept;
}

/**
 * AN INPUT THAT WAS ANSWERED "QUEUED" AND IS NEVER APPLIED IS SAID SO. When a vessel leaves its island before the tick an input of
 * its seat was queued for, and when the island is closed (`vesselId` null), nothing applies that input any more. Each is told once
 * more, 'dropped', with the tick the vessel left at. THE ISLAND APPLIES A PILOT'S INPUT AT THEIR SEAT, in the member that seat is
 * in, whatever became of the id the input named: an input whose pilot still holds a seat in the island (the vessel was renamed by a
 * dock or an undock, or leaves while the seat is in another member) is NOT dropped. It stays queued under the member the seat is in
 * now. (Called before the island takes a departing vessel out, after it renamed one.)
 */
export function dropQueued(host: HostImpl, h: HostedIsland, vesselId: string | null): void {
  const list = host.queuedInputs.get(h.id);
  if (!list) return;
  const kept: QueuedInput[] = [];
  let moved = false;
  for (const q of list) {
    if (vesselId !== null && q.vesselId !== vesselId) {
      kept.push(q);
      continue;
    }
    const seat = vesselId !== null ? h.island.seatOf(q.accountId) : null;
    if (seat && seat.vesselId !== vesselId) {
      kept.push({ ...q, vesselId: seat.vesselId });
      moved = true;
    } else host.tell('inputApplied', q.accountId, h.id, q.seq, q.stampTick, h.island.tick, 'dropped');
  }
  if (kept.length !== list.length || moved) touch(host, h);
  if (kept.length === 0) host.queuedInputs.delete(h.id);
  else host.queuedInputs.set(h.id, kept);
}

/**
 * A PILOT WHO LEAVES THE HELM, OR LOSES IT, BEFORE THE STAMP OF AN INPUT THEY WERE TOLD IS QUEUED: the craft stays in the island,
 * so nothing of `dropQueued` sees it, and at the stamp the island refuses the input and says so nowhere. The host sees the helm
 * change go into the island (an `exit`, a `helm` input that names another pilot or nobody) and tells every
 * input of theirs for that vessel that the island would apply AFTER it, 'dropped', with the tick the helm changed at. "After" is
 * the island's canonical order of inputs (tick, account, sequence): what is due before the change is applied by their hand.
 * So it is with one who SITS DOWN ELSEWHERE: what they said at the last station is for that one, and moves nothing at the next.
 */
export function dropUnhelmed(host: HostImpl, h: HostedIsland, input: Extract<IslandInput, { kind: 'exit' | 'helm' | 'station' }>): void {
  const list = host.queuedInputs.get(h.id);
  if (!list) return;
  const kept: QueuedInput[] = [];
  for (const q of list) {
    const loses = input.kind !== 'helm' ? q.accountId === input.account : q.vesselId === input.vesselId && q.accountId !== input.pilot;
    const before = q.tick < input.tick || (q.tick === input.tick && (q.accountId < input.accountId || (q.accountId === input.accountId && q.seq < input.seq)));
    if (!loses || before) kept.push(q);
    else host.tell('inputApplied', q.accountId, h.id, q.seq, q.stampTick, Math.max(h.island.tick, input.tick), input.kind === 'station' ? 'elsewhere' : 'dropped');
  }
  if (kept.length !== list.length) touch(host, h);
  if (kept.length === 0) host.queuedInputs.delete(h.id);
  else host.queuedInputs.set(h.id, kept);
}

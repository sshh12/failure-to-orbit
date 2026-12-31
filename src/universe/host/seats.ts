/** The seats of the pilots aboard a vessel that passes from one holder to another. */
import { type ControlInputs, NEUTRAL_CONTROLS } from '@/core/contracts/controls';
import type { StoredValue } from '@/core/contracts/universe';
import type { Vec3 } from '@/core/math/vec3';
import type { PartKey } from '@/core/contracts/ids';
import type { AdvanceReport, Island, IslandInput, SeatWord } from '@/sim/island';
import { findPart, samePart } from '@/sim/vessel/ids';
import type { HostImpl } from '../host';
import type { Effect } from '../records';
import { absorb } from './absorb';
import type { HostedIsland } from './api';
import { epochOf, giveInput } from './journal';
import { putDoc } from './store';
import { islandOfMember } from './world';

/** The seats of a vessel the directory holds with its pilots aboard (`UniverseHost.carried`). */
export interface Carried {
  pilot: string | null;
  attended: boolean;
  seats: CarriedSeat[];
}

/** The seat of a pilot aboard a vessel that moves between islands by value. */
export interface CarriedSeat {
  accountId: string;
  /** It flies the vessel (the helm): its controls are the latched ones. */
  helm: boolean;
  /** What the hands ask (`Seated.hand`): what a plan has set travels in the vessel itself. */
  controls: ControlInputs;
  sasHold: Vec3 | null;
  reference: 'surface' | 'orbit';
  /** The craft of the vessel they sit in, when it is not the craft of the vessel's helm (every pilot sits in their own craft); absent: the helm's craft. */
  craftId?: string;
  /** The station they sit at; absent: the first free one of the craft. */
  at?: { key: PartKey; item: string };
  /** The count of the stations they have had (`Seated.number`). */
  number: number;
  /** Of a goal: the groups of its station it has (bits, in the profile's order). A vessel that was at rest meanwhile comes without its stations. */
  groups?: number;
}

export const seatDoc = (s: CarriedSeat): StoredValue => ({ accountId: s.accountId, helm: s.helm, controls: { ...s.controls, translate: { ...s.controls.translate } }, sasHold: s.sasHold ? { ...s.sasHold } : null, reference: s.reference, ...(s.craftId !== undefined ? { craftId: s.craftId } : {}), ...(s.at !== undefined ? { at: { key: { ...s.at.key }, item: s.at.item } } : {}), number: s.number, ...(s.groups !== undefined ? { groups: s.groups } : {}) });

export function seatOfDoc(doc: StoredValue): CarriedSeat {
  const s = doc as unknown as CarriedSeat;
  return { accountId: s.accountId, helm: s.helm, controls: { ...s.controls, translate: { ...s.controls.translate } }, sasHold: s.sasHold ? { ...s.sasHold } : null, reference: s.reference, ...(typeof s.craftId === 'string' ? { craftId: s.craftId } : {}), ...(s.at !== undefined ? { at: { key: { ...s.at.key }, item: s.at.item } } : {}), number: s.number, ...(typeof s.groups === 'number' ? { groups: s.groups } : {}) };
}

export function putCarried(host: HostImpl, vesselId: string): void {
  const kept = host.carried.get(vesselId);
  putDoc(host, 'host', `carried/${vesselId}`, kept ? { pilot: kept.pilot, attended: kept.attended, seats: kept.seats.map(seatDoc) } : null);
}

/** A vessel leaves its island for the directory: when its pilots stay aboard (the row says so), their seats wait with it. */
export function carrySeats(host: HostImpl, island: Island, vesselId: string): void {
  const row = host.u.vessels.get(vesselId);
  const m = island.member(vesselId);
  if (!row || !m || (row.status !== 'attended' && row.status !== 'cruising')) return;
  const seats = seatsOf(host, island, vesselId);
  if (seats.length > 0) {
    host.carried.set(vesselId, { pilot: m.pilot, attended: m.attended, seats });
    putCarried(host, vesselId);
  }
}

/** The seats of the pilots aboard a member as its island holds them: who is at the helm, and what each has latched. */
export function seatsOf(host: HostImpl, island: Island, vesselId: string): CarriedSeat[] {
  const out: CarriedSeat[] = [];
  const m = island.member(vesselId);
  const helm = m?.pilot ?? null;
  // (The craft of the vessel's helm: a seat in it is given again as it was given, naming no craft.)
  const helmCraft = m ? (m.vessel.crafts[m.vessel.helm.craft]?.craftId ?? null) : null;
  for (const p of host.u.pilotsAboard(vesselId, true)) {
    const seat = island.seatOf(p.principal);
    if (!seat) {
      // A SEAT THE DIRECTORY GAVE THAT THE ISLAND HOLDS IN ITS QUEUE (stamped for a later tick) TRAVELS WITH THE VESSEL: the queued
      // input stays with the island the vessel leaves and is never applied there. In the craft the directory chose
      // (`PilotRec.seatCraft`).
      if (p.holding) continue;
      out.push({ accountId: p.principal, helm: false, controls: { ...NEUTRAL_CONTROLS, translate: { ...NEUTRAL_CONTROLS.translate } }, sasHold: null, reference: 'surface', ...(p.seatCraft !== undefined ? { craftId: p.seatCraft } : {}), ...(p.seatAt?.named ? { at: { key: { ...p.seatAt.key }, item: p.seatAt.item } } : {}), number: p.station });
      continue;
    }
    if (seat.vesselId !== vesselId) continue;
    const own = seat.craftId !== null && seat.craftId !== helmCraft ? { craftId: seat.craftId } : {};
    const { station } = seat;
    const has = p.kind === 'goal' && station?.goal === p.principal ? { groups: station.drivers.reduce((bits, driver, g) => (driver === 'plan' ? bits + 2 ** g : bits), 0) } : {};
    out.push({ accountId: p.principal, helm: p.principal === helm && p.kind === 'session', ...seat.hand, reference: seat.reference, ...own, ...(seat.part !== null && seat.item !== null ? { at: { key: seat.part, item: seat.item } } : {}), number: seat.number, ...has });
  }
  return out;
}

/**
 * The seats a vessel came with are taken again in the island it entered: a hand-over moves a vessel BY VALUE, and who is aboard,
 * who flies and what was latched are part of it. Journaled inputs of that island, stamped by the directory at the island's tick.
 * The helm's seat exists already (the vessel was added with its pilot); it gets its latched controls and its velocity reference
 * back, so a burn goes on.
 */
export function reseat(host: HostImpl, h: HostedIsland, vesselId: string, seats: readonly CarriedSeat[]): void {
  // (The inputs below take their numbers from the directory's record of the island: it changes, and is written ahead.)
  const rec = host.u.islandRec(h.id);
  if (seats.length === 0) return;
  const give = (input: IslandInput): void => {
    const receipt = giveInput(host, h, input);
    if (receipt.report) absorb(host, h, receipt.report);
  };
  // (An island the directory opened and dissolved within one request, a fork that goes on above the physics
  // warp, has no record to number its inputs by: the vessel passes through it with its seats, and nothing follows.)
  let passing = 0;
  for (const s of seats) {
    const at = (): { tick: number; accountId: string; seq: number } => ({ tick: h.island.tick, accountId: s.accountId, seq: (rec ? host.u.nextInputSeq(h.id) : null) ?? passing++ });
    const say = (word: SeatWord): void => {
      const { tick, accountId, seq } = at();
      give(h.island.inputOf(accountId, word, { tick, seq }));
    };
    // (In the craft they sat in where it was not the helm's. The helm's seat was
    // made by the `add` in the helm's craft; one that sat elsewhere is put back in their own.)
    const now = h.island.seatOf(s.accountId);
    // (What a goal has of its station came with the vessel, but where that was at rest or the goal took the seat while nobody held one.)
    if (s.at !== undefined && host.u.pilots.get(s.accountId)?.kind === 'goal') {
      const vessel = h.island.member(vesselId)?.vessel;
      const part = vessel === undefined ? -1 : findPart(vessel, s.at.key);
      if (part >= 0 && !vessel!.parts[part]!.stations?.some((x) => x.goal === s.accountId)) give({ ...at(), kind: 'engage', key: s.at.key, item: s.at.item, goal: s.accountId, groups: s.groups ?? 0, confirm: false });
    }
    if (!s.helm || s.craftId !== undefined || now === null || now.number !== s.number || (s.at !== undefined && !(samePart(now.part, s.at.key) && now.item === s.at.item)))
      give({ ...at(), kind: 'station', account: s.accountId, vesselId, craftId: s.craftId ?? null, key: s.at?.key ?? null, item: s.at?.item ?? null, number: s.number });
    if (!s.helm) continue;
    say({ kind: 'reference', reference: s.reference });
    say({ kind: 'controls', controls: s.controls, sasHold: s.sasHold });
  }
}

/** The seats that went with a piece that broke off (a piece of a piece included); those of an undock moved with its rows. */
export function seatsFollow(host: HostImpl, h: HostedIsland, arrivals: AdvanceReport['arrivals']): void {
  const from = new Map(arrivals.map((a) => [a.vesselId, a.fromVesselId] as const));
  for (const p of host.u.pilots.values()) {
    const seat = p.vesselId !== null ? h.island.seatOf(p.principal) : null;
    if (!seat || seat.vesselId === p.vesselId) continue;
    // (Only from the vessel the piece came from: a pilot who asked for another ship is where the directory says.)
    let id: string | undefined = seat.vesselId;
    for (let n = 0; n < arrivals.length && id !== undefined && id !== p.vesselId; n++) id = from.get(id);
    if (id === p.vesselId) host.u.holder.seatFollows(h.id, p.principal, seat.vesselId, epochOf(host, h.id));
  }
}

/** A seat given or ended while the directory holds the vessel: it waits with the vessel (`carried`). */
export function seatHeld(host: HostImpl, e: Extract<Effect, { kind: 'seat' }>): void {
  // A seat that ended while the directory held the vessel (a leave, a grace that ran out at warp) does not wait for it.
  if (e.vesselId === null) {
    for (const [id, kept] of [...host.carried]) {
      kept.seats = kept.seats.filter((s) => s.accountId !== e.accountId);
      if (kept.seats.length === 0) host.carried.delete(id);
      putCarried(host, id);
    }
  } else if (!islandOfMember(host, e.vesselId)) {
    // A SEAT TAKEN IN A VESSEL THE DIRECTORY HOLDS: an owner who attaches to their parked ship ON A CLOCK THAT RUNS ABOVE THE
    // PHYSICS WARP is seated in a ship that cruises, and no island is opened for it (U8b). Their seat waits with the vessel like
    // the seats of a ship that went cruising with its pilots (`carried`), and is taken in the island the vessel enters when its
    // clock comes down (`moveIn`). The first aboard is at the helm, the controls neutral.
    const kept = host.carried.get(e.vesselId) ?? { pilot: null, attended: false, seats: [] };
    if (!kept.seats.some((s) => s.accountId === e.accountId)) {
      const helm = kept.pilot === null;
      // A SEAT NAMES ITS CRAFT: the one the directory chose for them (`PilotRec.seatCraft`). Naming none, the island would seat
      // them in the craft of the vessel's helm, whose commands they would then give.
      const pilot = host.u.pilots.get(e.accountId);
      const craftId = pilot?.seatCraft;
      kept.seats.push({ accountId: e.accountId, helm, controls: { ...NEUTRAL_CONTROLS, translate: { ...NEUTRAL_CONTROLS.translate } }, sasHold: null, reference: 'surface', ...(craftId !== undefined ? { craftId } : {}), ...(pilot?.seatAt?.named ? { at: { key: { ...pilot.seatAt.key }, item: pilot.seatAt.item } } : {}), number: pilot?.station ?? 1 });
      if (helm) kept.pilot = e.accountId;
      kept.attended = true;
      host.carried.set(e.vesselId, kept);
      putCarried(host, e.vesselId);
    }
  }
  // (A seat taken in an island the deferred lane flew ahead of its clock ends that run and needs no word of the host: the
  // directory's record of an un-paced run follows its island at every report, and the pilot's clock is anchored at the record.)
  host.tell('effect', e);
}

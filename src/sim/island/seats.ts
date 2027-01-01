/**
 * SEATS: who sits at which station, who is at a vessel's helm and how the helm passes, and the direction the SAS of a member is told
 * to hold. What a hand asks is kept at the station (../control/stations.ts), on the part the seat is of.
 */
import type { ControlProfile } from '@/core/contracts/control';
import { type ControlInputs, NEUTRAL_CONTROLS } from '@/core/contracts/controls';
import { v3, type Vec3 } from '@/core/math/vec3';
import { enuBasis } from '../frames/bodyFrames';
import { flightDirections } from '../nav/navball';
import type { PartKey } from '@/core/contracts/ids';
import { type PartDef, PHYSICS_DT } from '@/core/contracts/defs';
import { type ChannelSource, leverOf } from '../modules';
import { channelsAt, controlProfiles, engage, handsAt, leave, man, placesOf, type Profile, profileAt, type Profiles, stationOn } from '../control/stations';
import { holdOf, leversOf } from '../control/words';
import { setSasHoldDirection, type Vessel } from '../vessel';
import { defaultControlPart } from '../vessel/assemble';
import { findPart, findPartByKey, findPartOfLineage, nameOfPart, partKeyOf, samePart } from '../vessel/ids';
import { stowedCrafts } from '../vessel/stowed';
import type { PartRuntime, StationRuntime } from '../vessel/types';
import type { Seated } from './api';
import type { IslandImpl } from './island';
import { byId, type Rec, wake } from './members';
import { posOf, velOf } from './reference';

/** The seat of one principal (`Seated` of ./api.ts). */
export class Seat implements Seated {
  vesselId = '';
  craftId: string | null = null;
  controlPart: string | null = null;
  part: PartKey | null = null;
  item: string | null = null;
  number = 0;
  /** Where the part was found last: what it is looked for first. */
  #at = 0;
  /** The station as it was last seen: a member that leaves inside a step is followed to the step's end under it. */
  #last: StationRuntime | null = null;
  readonly #island: IslandImpl;

  constructor(
    island: IslandImpl,
    readonly accountId: string,
  ) {
    this.#island = island;
  }

  /** The part the seat is of, in the vessel as it is; null when it has none, or none any more. */
  partIn(vessel: Vessel): PartRuntime | null {
    const key = this.part;
    if (key === null) return null;
    const there = vessel.parts[this.#at];
    if (there !== undefined && there.instanceId === key.part && vessel.crafts[there.craft]!.craftId === key.craft) return there;
    const i = findPart(vessel, key);
    if (i < 0) return null;
    this.#at = i;
    return vessel.parts[i]!;
  }

  get station(): StationRuntime | null {
    const vessel = this.#island.rec(this.vesselId)?.vessel;
    if (vessel === undefined) return this.#last;
    const part = this.partIn(vessel);
    return (this.#last = part === null || this.item === null ? null : stationOn(part, this.item));
  }

  /** The profile with its numbers. */
  get flown(): Profile | null {
    return this.flownAt(this.station);
  }
  /** The same for who has the station at hand already: to look for it goes through the vessel. */
  flownAt(station: StationRuntime | null): Profile | null {
    return station === null ? null : (profileNumbered(this.#island, station.controls.profile) ?? null);
  }

  /** The craft is flown from here, when the helm is given to who sits here. */
  get helmPlace(): boolean {
    const vessel = this.#island.rec(this.vesselId)?.vessel;
    const part = vessel === undefined ? null : this.partIn(vessel);
    return part !== null && placesOf(part.def).some((p) => p.item === this.item && p.helm);
  }

  get profile(): ControlProfile | null {
    return this.flown?.def ?? null;
  }

  get controls(): ControlInputs {
    const s = this.station;
    const p = this.profile;
    return s === null || p === null ? cloneControls(NEUTRAL_CONTROLS) : leversOf(p, s.controls.values);
  }

  get sasHold(): Vec3 | null {
    const s = this.station;
    const p = this.profile;
    return s === null || p === null ? null : holdOf(p, s.controls.values);
  }

  /** Where the law of the station itself points the nose: it goes before what the instruments hold it to. */
  get steered(): Vec3 | null {
    return this.steeredAt(this.station);
  }
  steeredAt(s: StationRuntime | null): Vec3 | null {
    const p = this.flownAt(s);
    const i = p === null ? -1 : p.direction;
    return i < 0 || s!.applied[i] === s!.controls.values[i] ? null : holdOf(p!.def, s!.applied);
  }

  get hand(): { controls: ControlInputs; sasHold: Vec3 | null } {
    const s = this.station;
    const p = this.flown;
    if (s === null || p === null) return { controls: cloneControls(NEUTRAL_CONTROLS), sasHold: null };
    const values = handsAt(s, p);
    return { controls: leversOf(p.def, values), sasHold: holdOf(p.def, values) };
  }

  get reference(): 'surface' | 'orbit' {
    const i = this.profile?.channels.findIndex((c) => c.id === 'reference') ?? -1;
    return i >= 0 && this.station!.controls.values[i] !== 0 ? 'orbit' : 'surface';
  }
}

export const profilesOf = (island: IslandImpl): Profiles => controlProfiles(island.deps.defs);

function profileNumbered(island: IslandImpl, number: number): Profile | undefined {
  for (const p of profilesOf(island).values()) if (p.number === number) return p;
  return undefined;
}

/** Somebody else sits there, or is on their way. (A goal that has a station and whoever sits down at it are there together.) */
const taken = (island: IslandImpl, v: Vessel, i: number, item: string, account: string): boolean => {
  const part = nameOfPart(v, i);
  const goal = stationOn(v.parts[i]!, item)?.goal ?? null;
  for (const s of island.seats.values()) if (s.accountId !== account && s.vesselId === v.id && samePart(s.part, part) && s.item === item && (goal === null || (goal !== s.accountId && goal !== account))) return true;
  return goal !== account && sitsThere(island, part, item, account);
};

/** Another person sits there, or is on their way: a station is theirs from the first step towards it. */
export const sitsThere = (island: IslandImpl, part: PartKey, item: string, account: string): boolean =>
  island.persons.some(({ person: { account: who, mode, hold } }) => who !== account && hold !== null && samePart(hold.key, part) && (mode === 'station' ? hold.item === item : hold.then?.do === 'station' && hold.then.item === item));

/** Where an account sits down: the station named, or the first free one the craft is flown from, the crewed parts first. A string: why not. */
export function freePlace(island: IslandImpl, rec: Rec, account: string, craft: number, key: PartKey | null, item: string | null): { part: number; item: string } | null | string {
  const v = rec.vessel;
  if (key !== null) {
    const i = findPart(v, key);
    const place = i < 0 ? undefined : placesOf(v.parts[i]!.def).find((p) => item === null || p.item === item);
    if (place === undefined) return 'No such seat';
    return taken(island, v, i, place.item, account) ? 'Somebody sits there' : { part: i, item: place.item };
  }
  let any = false;
  for (const crewed of [true, false]) {
    for (let i = 0; i < v.parts.length; i++) {
      const p = v.parts[i]!;
      if (p.craft !== craft || (p.command !== null && p.command.crew.length > 0) !== crewed) continue;
      for (const place of placesOf(p.def)) {
        if (!place.helm) continue;
        any = true;
        if (!taken(island, v, i, place.item, account)) return { part: i, item: place.item };
      }
    }
  }
  // (A craft without any place to fly it from is followed from a seat that steers nothing.)
  return any ? 'No free seat' : null;
}

/** The seat is at this place from here on, with its levers as they stand there. */
export function takePlace(island: IslandImpl, rec: Rec, seat: Seat, place: { part: number; item: string } | null): void {
  const v = rec.vessel;
  seat.vesselId = v.id;
  if (place === null) {
    seat.part = seat.item = null;
    return;
  }
  const part = v.parts[place.part]!;
  seat.part = nameOfPart(v, place.part);
  seat.item = place.item;
  seat.craftId = v.crafts[part.craft]!.craftId;
  const profile = profileAt(part, place.item, profilesOf(island));
  // (A goal at its own station is no hand there.)
  if (profile !== null && stationOn(part, place.item)?.goal !== seat.accountId) man(v, part, place.item, profile);
}

/** The station the seat is at is left. `closed`: for good, and its levers with it. */
export function standUp(island: IslandImpl, seat: Seat, closed: boolean): void {
  const vessel = island.rec(seat.vesselId)?.vessel;
  const part = vessel === undefined ? null : seat.partIn(vessel);
  const station = seat.station;
  const profile = seat.flown;
  if (part === null || station === null || profile === null) return;
  if (station.goal === seat.accountId) {
    engage(station, profile, null, 0, false);
    // (Whoever sits there too has the levers as the plan left them.)
    for (const s of island.seats.values()) if (s !== seat && s.vesselId === seat.vesselId && samePart(s.part, seat.part!) && s.item === seat.item) return;
  }
  leave(part, station, profile, closed);
}

/**
 * Where a seat of the craft `craftId` sits after ONE division (`reseat`, at every division): of the parts of
 * THE CRAFT OR A PIECE CRAFT THAT LEFT IT IN THE DIVISION (one whose `parent` is `craftId`: a piece's craft id need not
 * begin with its parent's), THE FIRST CREWED COMMAND PART, else the first command part, in the
 * order of `pieces` and of their parts - with the piece that holds it and the craft it is of now. Null: no command part
 * of the craft is left in them.
 */
function seatPart(pieces: readonly Rec[], craftId: string): { rec: Rec; craftId: string } | null {
  let any: { rec: Rec; craftId: string } | null = null;
  for (const p of pieces) {
    const v = p.vessel;
    for (const part of v.parts) {
      if (part.command === null) continue;
      const c = v.crafts[part.craft]!;
      if (c.craftId !== craftId && c.parent !== craftId) continue;
      if (part.command.crew.length > 0) return { rec: p, craftId: c.craftId };
      any ??= { rec: p, craftId: c.craftId };
    }
  }
  return any;
}

/** The part a seat is of, after ONE division: whatever became of its craft, whoever sits there went with it. */
function ownPart(pieces: readonly Rec[], seat: Seat): { rec: Rec; craftId: string; part: number } | null {
  if (seat.part === null) return null;
  for (const rec of pieces) {
    const part = findPartOfLineage(rec.vessel, seat.part.craft, seat.part.part);
    if (part >= 0) return { rec, craftId: rec.vessel.crafts[rec.vessel.parts[part]!.craft]!.craftId, part };
  }
  return null;
}

/** The craft is held as a load. */
const stowedIn = (v: Vessel, craftId: string): boolean => {
  const loads = stowedCrafts(v);
  return loads.size > 0 && loads.has(v.crafts.findIndex((c) => c.craftId === craftId));
};

/**
 * A seat's craft LIVES in `v`: a command part of the craft `craftId` is aboard - the part she sits in
 * (the helm follows life; a seat whose craft has none is not at the helm and is passed no helm). Nobody flies from a load.
 */
export function craftCommandsIn(v: Vessel, craftId: string): boolean {
  if (stowedIn(v, craftId)) return false;
  for (const p of v.parts) if ((p.command !== null || placesOf(p.def).some((place) => place.helm)) && v.crafts[p.craft]!.craftId === craftId) return true;
  return false;
}

export const cloneControls = (c: ControlInputs): ControlInputs => ({ pitch: c.pitch, yaw: c.yaw, roll: c.roll, translate: { x: c.translate.x, y: c.translate.y, z: c.translate.z }, throttle: c.throttle });

/** A new seat in a member's vessel: at the first free station of the craft the vessel's helm is of. */
export function newSeat(island: IslandImpl, accountId: string, rec: Rec): Seat {
  const seat = new Seat(island, accountId);
  seat.number = 1;
  seat.vesselId = rec.vessel.id;
  seat.craftId = helmCraftId(island, rec);
  const place = freePlace(island, rec, accountId, rec.vessel.helm.craft, null, null);
  takePlace(island, rec, seat, typeof place === 'string' ? null : place);
  return seat;
}

/** The id of the craft a member's helm is of; null for a vessel without one. */
export function helmCraftId(island: IslandImpl, rec: Rec): string | null {
  return rec.vessel.crafts[rec.vessel.helm.craft]?.craftId ?? null;
}

/** The part a seat's control point names in a member's vessel, a part of her craft (`craft`, its index); her craft's command part when she states none or it is not of her craft there. */
export function controlIndex(island: IslandImpl, rec: Rec, seat: Seat, craft: number): number {
  const v = rec.vessel;
  if (seat.controlPart !== null) {
    const i = findPartByKey(v, seat.controlPart);
    if (i >= 0 && v.parts[i]!.craft === craft) return i;
  }
  return defaultControlPart(v, craft);
}

/** A seat's control point named again in the member she is in after a division: the part of her craft's lineage with its instance id, if it is of the craft she sits in now; else null (her command part). */
function controlPointIn(island: IslandImpl, rec: Rec, seat: Seat): string | null {
  const key = seat.controlPart!;
  const slash = key.indexOf('/');
  const v = rec.vessel;
  const i = findPartOfLineage(v, key.slice(0, slash), key.slice(slash + 1));
  if (i < 0 || v.crafts[v.parts[i]!.craft]!.craftId !== seat.craftId) return null;
  return partKeyOf(v, i);
}

/** What a member is steered with: what the station at its helm answers, or everything at rest. */
export function controlsOf(island: IslandImpl, rec: Rec): ControlInputs {
  const seat = seatFor(island, rec);
  const station = seat?.station ?? null;
  const profile = seat?.flownAt(station) ?? null;
  return profile === null ? NEUTRAL_CONTROLS : leversOf(profile.def, station!.applied);
}

const listening = new WeakMap<PartDef, boolean>();

/** Some module of the part takes its input from a channel. */
function listens(def: PartDef): boolean {
  let known = listening.get(def);
  if (known === undefined) listening.set(def, (known = def.modules.some((m) => m.bind !== undefined)));
  return known;
}

const heard = new WeakMap<object, boolean>();
/** Some part of a vessel does. Kept by its structure: it has another as soon as a part is not where it was. */
function anyListens({ struct, parts }: Vessel): boolean {
  let known = struct === null ? undefined : heard.get(struct as object);
  if (known !== undefined) return known;
  known = parts.some((p) => listens(p.def));
  if (struct !== null) heard.set(struct as object, known);
  return known;
}

/** Where the channels of a member's stations stand for its modules; null = none of them listens. */
export function channelsOf(island: IslandImpl, rec: Rec): ChannelSource | null {
  const v = rec.vessel;
  if (!anyListens(v)) return null;
  return channelsAt(v, profilesOf(island), seatFor(island, rec)?.station ?? null, (channel) => leverOf(v, channel));
}

/** The same as they stand now, for whoever asks when the member itself has been stepped, or taken apart. */
export function channelsNow(island: IslandImpl, rec: Rec): ChannelSource | null {
  const of = channelsOf(island, rec);
  if (of === null) return null;
  const said = new Map<string, number>();
  for (const p of rec.vessel.parts) for (const m of p.def.modules) for (const { channel } of Object.values(m.bind ?? {})) said.set(`${p.craft}\n${channel}`, of(p, channel));
  return (p, channel) => said.get(`${p.craft}\n${channel}`) ?? 0;
}

/** Some account has a seat in the member's vessel, or walks in it. */
export function seated(island: IslandImpl, rec: Rec): boolean {
  for (const seat of island.seats.values()) if (seat.vesselId === rec.vessel.id) return true;
  return island.persons.some(({ person: { frame } }) => frame.kind === 'part' && rec.vessel.crafts.some((c) => c.craftId === frame.craft));
}

/** Who steers a member: the pilot at its helm, or, with nobody there, the goal that has a station it is flown from. */
export function seatFor(island: IslandImpl, rec: Rec): Seat | null {
  if (rec.pilot === null) return goalSeat(island, rec, null);
  const seat = island.seats.get(rec.pilot);
  return seat && seat.vesselId === rec.vessel.id ? seat : null;
}

/** The station of a member that a goal has (`goal` null: any goal, at a station the vessel is flown from), as a seat of that goal. */
function goalSeat(island: IslandImpl, rec: Rec, goal: string | null): Seat | null {
  const { parts } = rec.vessel;
  for (let i = 0; i < parts.length; i++) {
    const stations = parts[i]!.stations;
    if (stations === undefined) continue;
    for (const s of stations) {
      if (s.goal === null || (goal !== null && s.goal !== goal)) continue;
      if (goal === null && (placesOf(parts[i]!.def).find((p) => p.item === s.station)?.helm !== true || stowedCrafts(rec.vessel).has(parts[i]!.craft))) continue;
      const seat = new Seat(island, s.goal);
      seat.vesselId = rec.vessel.id;
      seat.craftId = rec.vessel.crafts[parts[i]!.craft]!.craftId;
      seat.part = nameOfPart(rec.vessel, i);
      seat.item = s.station;
      return seat;
    }
  }
  return null;
}

/** Where a principal is: its own seat, or the station it has as a goal. */
export function seatOfPrincipal(island: IslandImpl, id: string): Seat | null {
  const seat = island.seats.get(id);
  if (seat !== undefined) return seat;
  for (const rec of island.recs) {
    const at = goalSeat(island, rec, id);
    if (at !== null) return at;
  }
  return null;
}

/**
 * A SEAT GOES WITH ITS CRAFT, AT EVERY DIVISION. The member `rec` was
 * divided into itself and `pieces` - by an undock, a staging or an abort (a decoupler, a stage action on its timer),
 * a joint that broke (a load, a collision, a blast) or parts destroyed: every seat that was in it is recorded in THE
 * PIECE THAT HOLDS HER CRAFT'S COMMAND PART (`seatPart`), in the craft that part is of now (a piece that took the
 * command part away from her craft's root is a new craft, and her seat is in it), seats in the order of their
 * accounts. A craft with no command part left: the piece that holds the craft (its root); none: the vessel object. A
 * seat that states no craft: the pilot at the helm goes with the piece that holds the part the helm
 * is flown from (`controlKey`, taken before the division; null where the caller has none), anyone else stays with
 * the vessel object.
 * THE HELMS: the pilot who was at the helm is at the helm of the piece she is in now (the helm itself went with its
 * control part, `separateVessel`; where that is another piece, she is at the helm of hers at her craft and its
 * command part). A piece whose helm the division left vacant - a new piece, or the one the helm's pilot left - is
 * taken by the first pilot seated in it whose craft it holds, at that craft's helm and its default control part.
 * THE LEVERS: a seat's levers steer only the vessel she is at the helm of (`controlsOf`): A VESSEL WHOSE HELM HAS GONE
 * HAS ITS LEVERS CLOSED - nobody's controls reach it (neutral: no throttle, no attitude, no translation) until a pilot
 * is at its helm again, and a piece of an assembly the helm did not go with has its throttle closed at the division
 * (`separateVessel`); her own levers go with her seat. Attendance follows the seats.
 */
export function reseat(island: IslandImpl, rec: Rec, pieces: readonly Rec[], controlKey: string | null): void {
  const id = rec.vessel.id;
  const all = [rec, ...pieces];
  const helmPilot = rec.pilot;
  const aboard: Seat[] = [];
  for (const seat of island.seats.values()) if (seat.vesselId === id) aboard.push(seat);
  if (aboard.length === 0) return;
  aboard.sort((a, b) => byId(a.accountId, b.accountId));
  const holds = (p: Rec, craftId: string): boolean => p.vessel.crafts.some((c) => c.craftId === craftId);
  for (const seat of aboard) {
    const own = ownPart(all, seat);
    const craftId = seat.craftId;
    const at = own ?? (craftId === null ? null : seatPart(all, craftId));
    let to = at?.rec ?? (craftId === null ? undefined : all.find((p) => holds(p, craftId)));
    if (to === undefined) to = seat.accountId === helmPilot && controlKey !== null ? (all.find((p) => findPartByKey(p.vessel, controlKey) >= 0) ?? rec) : rec;
    seat.vesselId = to.vessel.id;
    if (at !== null) seat.craftId = at.craftId;
    if (own !== null) seat.part = nameOfPart(to.vessel, own.part);
    else if (seat.part !== null) {
      // The part they sat in is gone and the craft is not: another place in it, with its levers at rest.
      const craft = to.vessel.crafts.findIndex((c) => c.craftId === seat.craftId);
      const place = craft < 0 ? null : freePlace(island, to, seat.accountId, craft, null, null);
      takePlace(island, to, seat, typeof place === 'string' ? null : place);
    }
    // Her control point is a part of her craft by its key: named again where it is now, or her command part if it left her.
    if (seat.controlPart !== null) seat.controlPart = controlPointIn(island, to, seat);
  }
  /** The pilot of a seat takes the helm of the piece she is in: at the craft she sits in and her control point, where the piece's helm is not of it. */
  const takes = (p: Rec, seat: Seat): void => {
    p.pilot = seat.accountId;
    const craft = seat.craftId === null ? -1 : p.vessel.crafts.findIndex((c) => c.craftId === seat.craftId);
    if (craft >= 0 && p.vessel.helm.craft !== craft) p.vessel.helm = { craft, controlPart: controlIndex(island, p, seat, craft) };
  };
  const helmSeat = helmPilot !== null ? island.seats.get(helmPilot) : undefined;
  let left = false;
  if (helmPilot !== null && helmSeat !== undefined && aboard.includes(helmSeat)) {
    const hers = all.find((p) => p.vessel.id === helmSeat.vesselId) ?? rec;
    left = hers !== rec;
    if (left) rec.pilot = null;
    // The helm she flew went with its control part: where that is the piece she is in, it is hers as it was.
    if (controlKey !== null && findPartByKey(hers.vessel, controlKey) >= 0) hers.pilot = helmPilot;
    else takes(hers, helmSeat);
  }
  const moved = aboard.some((s) => s.vesselId !== id);
  for (const p of all) {
    // A helm the division left vacant passes by rule (`passHelm`), told; one whose pilot's craft the division destroyed
    // passes too (`helmFollowsLife`).
    if (p.pilot === null && (p !== rec || left)) passHelm(island, p);
    else helmFollowsLife(island, p);
    if (p !== rec || moved) p.attended = seated(island, p);
  }
}

/**
 * THE HELM PASSES BY RULE: when the pilot at a vessel's helm
 * leaves it - a division that takes her away (`reseat`), her seat vacated (`seat` with `aboard` false, the reconnect
 * grace ended), her seat taken into another vessel - the helm goes AT ONCE, the island's own decision at that tick, to
 * THE PILOT ABOARD WHOSE CRAFT HOLDS THE VESSEL'S ROOT PART; when nobody's does, to the first pilot aboard in the order of
 * accounts (a vacant helm is granted at once to a pilot aboard); nobody aboard: it stays vacant, and the
 * first pilot seated takes it. She takes it at her craft and her control point, and it is told (`helmChanged`). No
 * request and no host input: the `helm` input stays for a deliberate hand-over, by the holder to a pilot aboard.
 */
export function passHelm(island: IslandImpl, rec: Rec): void {
  if (rec.pilot !== null || rec.removed) return;
  const v = rec.vessel;
  const root = v.parts.length > 0 ? (v.crafts[v.parts[0]!.craft]?.craftId ?? null) : null;
  let first: Seat | null = null;
  let owner: Seat | null = null;
  for (const s of island.seats.values()) {
    if (s.vesselId !== v.id) continue;
    // (A seat whose craft is destroyed - no command part of it aboard - is passed no helm: `helmFollowsLife`.)
    if (s.craftId !== null && !craftCommandsIn(v, s.craftId)) continue;
    if (first === null || byId(s.accountId, first.accountId) < 0) first = s;
    if (s.craftId !== null && s.craftId === root && (owner === null || byId(s.accountId, owner.accountId) < 0)) owner = s;
  }
  const seat = owner ?? first;
  if (seat !== null) giveHelm(island, rec, seat, true);
}

/**
 * A pilot aboard takes a vessel's helm: at the craft her seat sits in and her control point. `told`: the island's own
 * decision (`passHelm`), told by `helmChanged`; a vacant helm taken by the host's `seat` input is the host's to know.
 */
export function giveHelm(island: IslandImpl, rec: Rec, seat: Seat, told: boolean): void {
  const v = rec.vessel;
  rec.pilot = seat.accountId;
  const craft = seat.craftId === null ? -1 : v.crafts.findIndex((c) => c.craftId === seat.craftId);
  if (craft >= 0) v.helm = { craft, controlPart: controlIndex(island, rec, seat, craft) };
  wake(island, rec);
  if (told) island.report.events.push({ type: 'helmChanged', ut: island.ut, vesselId: v.id, accountId: seat.accountId, callsign: null, craftId: v.crafts[v.helm.craft]!.craftId });
}

// (THE ACCOUNT AT A HELM IS THE ISLAND's SEAT AT IT, `Island.member(..).pilot` - one record: the vessel's own `helm`
// names no account.)

/**
 * THE HELM FOLLOWS LIFE: when the parts of a
 * member change, a pilot at its helm whose craft is destroyed - no command part of her craft is aboard any more (a
 * collision's destroy, an impact, a blast) - leaves the helm IN THAT TICK, by the rule that passes a helm (`passHelm`), to
 * the next seat the rule names or to none (told by `helmChanged` either way). Her seat stays where it is; her levers are
 * still recorded for it, and steer nothing. Every holder of the island derives it from the same parts.
 */
export function helmFollowsLife(island: IslandImpl, rec: Rec): void {
  if (rec.pilot === null || rec.removed) return;
  const seat = island.seats.get(rec.pilot);
  if (seat === undefined || seat.vesselId !== rec.vessel.id || seat.craftId === null || craftCommandsIn(rec.vessel, seat.craftId)) return;
  const v = rec.vessel;
  rec.pilot = null;
  passHelm(island, rec);
  if (rec.pilot === null && v.parts.length > 0) island.report.events.push({ type: 'helmChanged', ut: island.ut, vesselId: v.id, accountId: null, callsign: null, craftId: v.crafts[v.helm.craft]!.craftId });
}

/** Unit direction (island axes) that the member's SAS mode holds, or null for stability / nothing to hold. */
export function sasHoldDirection(island: IslandImpl, rec: Rec, seat: Seat, ut: number): Vec3 | null {
  const v = rec.vessel;
  const mode = v.sas.mode;
  const { steered } = seat;
  if (steered !== null) return steered;
  if (mode === 'stability') return null;
  if (mode === 'maneuver' || mode === 'target' || mode === 'antiTarget' || mode === 'portAlign') return seat.sasHold;
  // (Along and against the drift to a target: only the pilot's view knows which, and sends the direction.)
  if ((mode === 'prograde' || mode === 'retrograde') && seat.sasHold !== null) return seat.sasHold;
  return flightHold(island, seat, mode, posOf(island, rec, ut), velOf(island, rec, ut), ut);
}

/** The direction that a mode made from the craft's own flight holds at a position and velocity (BCI). */
function flightHold(island: IslandImpl, seat: Seat, mode: Vessel['sas']['mode'], r: Vec3, vel0: Vec3, ut: number): Vec3 | null {
  const base = island.frames.base(island.bodyId);
  const qf = island.frames.orientAt(island.bodyId, ut);
  const enu = enuBasis(qf, r);
  const vel = seat.reference === 'surface' ? v3.sub(vel0, v3.cross(base.info.spin, r)) : vel0;
  const d = flightDirections(r, vel, enu);
  switch (mode) {
    case 'prograde':
      return d.prograde;
    case 'retrograde':
      return v3.neg(d.prograde);
    case 'normal':
      return d.normal;
    case 'antinormal':
      return v3.neg(d.normal);
    case 'radialOut':
      return d.radialOut;
    case 'radialIn':
      return v3.neg(d.radialOut);
    default:
      return null;
  }
}

export function updateSasHold(island: IslandImpl, rec: Rec, seat: Seat): void {
  const v = rec.vessel;
  if (!v.sas.enabled || (v.sas.mode === 'stability' && seat.steered === null)) {
    if (v.sas.holdDir !== null) setSasHoldDirection(v, null);
    return;
  }
  const dir = sasHoldDirection(island, rec, seat, island.ut);
  setSasHoldDirection(v, dir, dir === null ? null : holdTurn(island, rec, seat, dir));
}

/**
 * How fast the held direction goes round by itself, rad/s: that of a craft's own flight while it coasts on its conic. A craft
 * that is pushed is given none: its own push turns its velocity, and a nose that followed that would push it further.
 */
function holdTurn(island: IslandImpl, rec: Rec, seat: Seat, dir: Vec3): Vec3 | null {
  // (A direction that was sent, or that a law steers by, is not of the craft's own flight.)
  if (rec.orbit === null || seat.steered !== null || seat.sasHold !== null) return null;
  const r = posOf(island, rec, island.ut);
  const v = velOf(island, rec, island.ut);
  const fall = v3.scale(r, -island.frames.gravityAt(island.bodyId, r) / v3.len(r));
  const next = flightHold(island, seat, rec.vessel.sas.mode, v3.addScaled(r, v, PHYSICS_DT), v3.addScaled(v, fall, PHYSICS_DT), island.ut + PHYSICS_DT);
  return next && v3.scale(v3.cross(dir, next), 1 / PHYSICS_DT);
}

/**
 * PILOTS: the seats, the levers latched for them, who is at a vessel's helm and how the helm passes, and the direction the SAS
 * of a member is told to hold.
 */
import { type ControlInputs, NEUTRAL_CONTROLS } from '@/core/contracts/controls';
import { v3, type Vec3 } from '@/core/math/vec3';
import { enuBasis } from '../frames/bodyFrames';
import { flightDirections } from '../nav/navball';
import { setSasHoldDirection, type Vessel } from '../vessel';
import { defaultControlPart } from '../vessel/assemble';
import { findPartByKey, findPartOfLineage, partKeyOf } from '../vessel/ids';
import type { IslandImpl } from './island';
import { byId, type Rec, wake } from './members';
import { posOf, velOf } from './reference';

/** The pilot's seat: what the island latches for one account. */
export interface Seat {
  accountId: string;
  vesselId: string;
  /** The craft of that vessel she sits in (`Island.seatOf`); null = none stated. */
  craftId: string | null;
  /**
   * HER CONTROL POINT: the part
   * of her craft she flies it from - a command part or a docking port, by its part key - set by her `controlPoint` command
   * whether or not she is at the helm; null = her craft's own command part (`defaultControlPart`). At the helm it is the
   * helm's control part (the CTL frame, the docking instrument's own port, the 'portAlign' hold).
   */
  controlPart: string | null;
  controls: ControlInputs;
  sasHold: Vec3 | null;
  reference: 'surface' | 'orbit';
  // (No tick of an outage: the directory keeps the outage and runs its timers on up-time.)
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

/**
 * A seat's craft LIVES in `v`: a command part of the craft `craftId` is aboard - the part she sits in
 * (the helm follows life; a seat whose craft has none is not at the helm and is passed no helm).
 */
export function craftCommandsIn(v: Vessel, craftId: string): boolean {
  for (const p of v.parts) if (p.command !== null && v.crafts[p.craft]!.craftId === craftId) return true;
  return false;
}

export const cloneControls = (c: ControlInputs): ControlInputs => ({ pitch: c.pitch, yaw: c.yaw, roll: c.roll, translate: { x: c.translate.x, y: c.translate.y, z: c.translate.z }, throttle: c.throttle });

export function clampControls(inputs: ControlInputs): ControlInputs {
  const c = cloneControls(inputs);
  const clampUnit = (x: number): number => (Number.isFinite(x) ? Math.max(-1, Math.min(1, x)) : 0);
  c.pitch = clampUnit(c.pitch);
  c.yaw = clampUnit(c.yaw);
  c.roll = clampUnit(c.roll);
  c.translate.x = clampUnit(c.translate.x);
  c.translate.y = clampUnit(c.translate.y);
  c.translate.z = clampUnit(c.translate.z);
  c.throttle = Number.isFinite(c.throttle) ? Math.max(0, Math.min(1, c.throttle)) : 0;
  return c;
}

/** A new seat in a member's vessel: in the craft named, else in the craft the vessel's helm is of. */
export function newSeat(island: IslandImpl, accountId: string, rec: Rec, craftId: string | null = null): Seat {
  return { accountId, vesselId: rec.vessel.id, craftId: craftId ?? helmCraftId(island, rec), controlPart: null, controls: cloneControls(NEUTRAL_CONTROLS), sasHold: null, reference: 'surface' };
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

export function controlsOf(island: IslandImpl, rec: Rec): ControlInputs {
  const seat = rec.pilot !== null ? island.seats.get(rec.pilot) : undefined;
  return seat && seat.vesselId === rec.vessel.id ? seat.controls : NEUTRAL_CONTROLS;
}

/** Some account has a seat in the member's vessel. */
export function seated(island: IslandImpl, rec: Rec): boolean {
  for (const seat of island.seats.values()) if (seat.vesselId === rec.vessel.id) return true;
  return false;
}

export function seatFor(island: IslandImpl, rec: Rec): Seat | null {
  const seat = rec.pilot !== null ? island.seats.get(rec.pilot) : undefined;
  return seat && seat.vesselId === rec.vessel.id ? seat : null;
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
    const craftId = seat.craftId;
    const at = craftId === null ? null : seatPart(all, craftId);
    let to = at?.rec ?? (craftId === null ? undefined : all.find((p) => holds(p, craftId)));
    if (to === undefined) to = seat.accountId === helmPilot && controlKey !== null ? (all.find((p) => findPartByKey(p.vessel, controlKey) >= 0) ?? rec) : rec;
    seat.vesselId = to.vessel.id;
    if (at !== null) seat.craftId = at.craftId;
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
  if (mode === 'stability') return null;
  if (mode === 'maneuver' || mode === 'target' || mode === 'antiTarget' || mode === 'portAlign') return seat.sasHold;
  // (Along and against the drift to a target: only the pilot's view knows which, and sends the direction.)
  if ((mode === 'prograde' || mode === 'retrograde') && seat.sasHold !== null) return seat.sasHold;
  const base = island.frames.base(island.bodyId);
  const qf = island.frames.orientAt(island.bodyId, ut);
  const r = posOf(island, rec, ut);
  const vel0 = velOf(island, rec, ut);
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
  if (!v.sas.enabled || v.sas.mode === 'stability') {
    if (v.sas.holdDir !== null) setSasHoldDirection(v, null);
    return;
  }
  setSasHoldDirection(v, sasHoldDirection(island, rec, seat, island.ut));
}

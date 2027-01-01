/**
 * ACTS: the button of a station, pressed on the member it is on. What each does is ../control/actions; here is who may press it, and what
 * divides a vessel or turns its helm over, which only the island can carry out.
 */
import type { ActionArg } from '@/core/contracts/control';
import { v3 } from '@/core/math/vec3';
import { CONTROL_TICKS, TICKS_PER_SECOND } from '../clock';
import { type ActionContext, actionOf, NOT_YET } from '../control/actions';
import { lawOf } from '../control/laws';
import { needsHelm } from '../control/machine';
import { showSwitches } from '../control/stations';
import { assistView } from '../control/view';
import { corotationVelocity } from '../frames/bodyFrames';
import { abort as abortVessel, fireNextStage } from '../vessel';
import { defaultControlPart } from '../vessel/assemble';
import { findPart, partKeyOf } from '../vessel/ids';
import { devicesNear, inTheWay, moveShield } from './carriers';
import { issue, originOf } from './divisions';
import { afterUndocked, undockPort } from './docking';
import type { IslandImpl } from './island';
import { adopt, afterStructureChange, type Rec } from './members';
import { builtPart } from './fixtures';
import { around } from './persons';
import { envAt, environmentOf } from './reference';
import { profilesOf, reseat, type Seat, seatFor } from './seats';

/** Why a seat's controls and commands are refused on a vessel nobody aboard can command. */
export const NO_AUTHORITY = 'No command authority';

/** The act moves the whole vessel, or is a switch of the place it is flown from: whoever steers may, and nobody else aboard. */
export function helmOnly(seat: Seat, action: number): boolean {
  const def = seat.profile?.actions[action];
  return def !== undefined && needsHelm(def, seat.helmPlace);
}

/** Why the station has no such button, whatever the craft does until it is pressed; null when it has. */
export function noSuchButton(seat: Seat, action: number, arg: ActionArg): string | null {
  const def = seat.profile?.actions[action];
  if (seat.station === null || def === undefined) return 'No such button here';
  return arg.kind !== def.arg && !(def.optional === true && arg.kind === 'none') ? 'Not what this button takes' : null;
}

/** Why a button is refused before it is tried; null = whoever sits there may press it. */
export function mayPress(island: IslandImpl, rec: Rec, seat: Seat, action: number, arg: ActionArg): string | null {
  const none = noSuchButton(seat, action, arg);
  if (none !== null) return none;
  const def = seat.profile!.actions[action]!;
  // (Whose craft it is does not reach the island: nobody has a right here that it could be judged by.)
  if (def.authority === 'take') return NOT_YET;
  if (helmOnly(seat, action) && !steers(island, rec, seat)) return 'Not at the helm';
  // (What only an instrument reads asks nothing of the craft.)
  return rec.controllable || def.params?.['instrument'] === true ? null : NO_AUTHORITY;
}

/** Pa of oxygen in the air about a member. */
export function oxygenAt(island: IslandImpl, vesselId: string): number {
  const env = environmentOf(island, vesselId)!;
  const { r } = island.rec(vesselId)!.vessel;
  return env.atmosphereAt(v3.len(env.origin === undefined ? r : v3.add(env.origin.r, r)) - env.radius).oxygen;
}

/**
 * Press a button of the station a seat is at, now. Null when it was done, else why not. The seat's own craft, always: its stack, its
 * abort sequence, its ports and its control point, never those of whichever craft the helm is of.
 */
export function press(island: IslandImpl, rec: Rec, seat: Seat, action: number, arg: ActionArg): string | null {
  const v = rec.vessel;
  const station = seat.station;
  const profile = seat.flown;
  const def = profile?.def.actions[action];
  if (station === null || profile === null || def === undefined) return 'No such button here';
  const craft = seat.craftId === null ? v.helm.craft : v.crafts.findIndex((x) => x.craftId === seat.craftId);
  if (craft < 0) return 'No such craft';
  const ctx: ActionContext = {
    vessel: v,
    craft,
    station,
    profile,
    ut: island.ut,
    oxygen: () => oxygenAt(island, v.id),
    emit: (event) => void island.report.events.push(event),
    find: (key) => {
      for (const r of island.recs) {
        const i = findPart(r.vessel, key);
        if (i >= 0) return r.vessel.parts[i]!;
      }
      return builtPart(island, key);
    },
    devices: (type, at, reach) => devicesNear(island, type, at, reach),
    shield: (on, up) => moveShield(island, on, up),
    inTheWay: (on, a, b, up, half) => inTheWay(island, v, on, a, b, up, half),
    gravity: () => island.frames.base(island.bodyId).info.mu / v3.lenSq(v.r),
    air: () => corotationVelocity(v.r, island.frames.base(island.bodyId).info.spin),
    stage: () => fire(island, rec, craft, false),
    abort: () => fire(island, rec, craft, true),
    undock: (part) => undockPort(island, rec, part),
    cannot: (level) => {
      const law = profile.def.assist && lawOf(profile.def.assist.law);
      return law?.refuses?.(level, assistView(v, craft, profile.def, () => envAt(island, rec, island.ut), (ref, ahead) => around(island).later(ref, ahead), CONTROL_TICKS / TICKS_PER_SECOND)) ?? null;
    },
    controlPoint: (part) => {
      const at = part ?? defaultControlPart(v, craft);
      seat.controlPart = part === null ? null : partKeyOf(v, at);
      // At the helm, the helm is flown from it (and so is on their craft).
      if (rec.pilot === seat.accountId) v.helm = { craft, controlPart: at };
      return null;
    },
  };
  const handler = actionOf(def.does);
  const why = handler.check(ctx, def, arg) ?? handler.run(ctx, def, arg);
  if (why === null) showSwitches(v, profilesOf(island));
  return why;
}

/** The seat's station is the one the vessel is steered from now. */
export function steers(island: IslandImpl, rec: Rec, seat: Seat): boolean {
  const helm = seatFor(island, rec);
  return helm !== null && (helm.accountId === seat.accountId || (helm.station !== null && helm.station === seat.station));
}

/** The next stage of a craft, or its abort sequence. */
function fire(island: IslandImpl, rec: Rec, craft: number, abort: boolean): string | null {
  const v = rec.vessel;
  const env = envAt(island, rec, island.ut);
  const idBefore = v.id;
  // (The part the helm is flown from, should the stage undock: `reseat`.)
  const controlKey = v.links.length > 0 && island.seats.size > 0 && v.helm.controlPart >= 0 && v.helm.controlPart < v.parts.length ? partKeyOf(v, v.helm.controlPart) : null;
  const res = abort ? abortVessel(v, env, craft) : fireNextStage(v, env, craft);
  if (!res.ok) return res.reason ?? (abort ? 'Abort refused' : 'Staging refused');
  // The ids of what the command brought into being are the island's to issue (and the member's own, when it is one craft now).
  issue(island, rec, idBefore, res.spawned, res.events, undefined);
  for (const ev of res.events) island.report.events.push(ev);
  const pieces = res.spawned.map((s) => adopt(island, s, rec, originOf(s, res.events)));
  // Whatever the stage divided (a decoupler, an undock): a seat goes with its craft (`reseat`).
  if (pieces.length > 0 && island.seats.size > 0) reseat(island, rec, pieces, controlKey);
  afterStructureChange(island, rec);
  // A stage action that undocks: the two ports cool down against each other like any undock's.
  for (const ev of res.events) if (ev.type === 'undocked') afterUndocked(island, ev.partId, ev.otherPartId);
  return null;
}

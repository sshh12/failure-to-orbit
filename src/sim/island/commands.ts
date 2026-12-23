/**
 * A PILOT'S COMMANDS, executed on the member her seat is in.
 */
import { abort as abortVessel, fireNextStage, setFineControl, setRcsEnabled, setSasEnabled, setSasMode, structureOf, toggleLegs, toggleLights } from '../vessel';
import { defaultControlPart } from '../vessel/assemble';
import { dockFace } from '../vessel/dock';
import { findPartByKey, partKeyOf } from '../vessel/ids';
import { armPort } from '../vessel/modules/dockingPortState';
import type { IslandCommand } from './api';
import { issue, originOf } from './divisions';
import { afterUndocked, undockPort } from './docking';
import type { IslandImpl } from './island';
import { adopt, afterStructureChange, type Rec } from './members';
import { envAt } from './reference';
import { helmCraftId, reseat, type Seat } from './seats';

/** Why a seat's controls and commands are refused on a vessel nobody aboard can command. */
export const NO_AUTHORITY = 'No command authority';

/**
 * Execute a seat's command on its vessel now. Returns null when it was done, else why not (the words of v1's commands).
 * `craftId` is the craft the seat sits in (`Seat.craftId`; a seat that states none, the helm's craft).
 *
 * CRAFT SOVEREIGNTY: a pilot arms or disarms ONLY A PORT OF THE CRAFT HER SEAT
 * SITS IN ('Not a port of your craft'), and undocks ONLY A LINK ONE SIDE OF WHICH IS HER CRAFT ('Neither side of this
 * link is your craft') - at the helm of an assembly too: the ferry's pilot who took a station's vacant helm at the dock
 * cannot release another owner's craft docked to it, nor arm the station's ports. A CRAFT WITH NOBODY ABOARD (a station
 * its owner left): its ports keep the state its owner left them in, and nobody else arms or disarms them; a link between
 * it and a visitor is the visitor's to undock (one side of it is hers). Who may sit in an empty craft is the directory's
 * lend policy, not the island's.
 *
 * THE SEAT'S CRAFT, ALWAYS: `stage` and `abort` fire HER
 * CRAFT'S stack and its abort sequence, and `controlPoint` chooses a part of HER CRAFT - never the stack or the parts
 * of whichever craft the helm is of (the helm's craft says who steers, never whose stack is staged). Her control point
 * is her seat's (`Seat.controlPart`); at the helm it is the helm's control part, and the helm is on her craft.
 */
export function command(island: IslandImpl, rec: Rec, c: IslandCommand, seat: Seat): string | null {
  const v = rec.vessel;
  const ut = island.ut;
  const craftId = seat.craftId ?? helmCraftId(island, rec);
  // (The craft she sits in, by its index in the vessel; a seat that states none sits in the helm's.)
  const craft = seat.craftId === null ? v.helm.craft : v.crafts.findIndex((x) => x.craftId === seat.craftId);
  switch (c.kind) {
    case 'stage':
    case 'abort': {
      if (craft < 0) return 'No such craft';
      const env = envAt(island, rec, ut);
      const idBefore = v.id;
      // (The part the helm is flown from, should the stage undock: `reseat`.)
      const controlKey = v.links.length > 0 && island.seats.size > 0 && v.helm.controlPart >= 0 && v.helm.controlPart < v.parts.length ? partKeyOf(v, v.helm.controlPart) : null;
      const res = c.kind === 'stage' ? fireNextStage(v, env, craft) : abortVessel(v, env, craft);
      if (!res.ok) return res.reason ?? (c.kind === 'stage' ? 'Staging refused' : 'Abort refused');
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
    case 'armPort': {
      const i = findPartByKey(v, c.portId);
      if (i < 0 || dockFace(v.parts[i]!) === null) return 'No such docking port';
      if (v.crafts[v.parts[i]!.craft]?.craftId !== craftId) return 'Not a port of your craft';
      if (!armPort(v, i, c.armed)) return 'No such docking port';
      return null;
    }
    case 'undock': {
      const i = findPartByKey(v, c.portId);
      if (i < 0) return 'No such docking port';
      const link = v.links.find((l) => l.a === i || l.b === i);
      if (link && v.crafts[v.parts[link.a]!.craft]?.craftId !== craftId && v.crafts[v.parts[link.b]!.craft]?.craftId !== craftId) return 'Neither side of this link is your craft';
      return undockPort(island, rec, i);
    }
    case 'controlPoint': {
      // "Control from here": a command part or a docking port OF HER CRAFT; null = her craft's own command part.
      if (craft < 0) return 'No such craft';
      const i = c.partKey === null ? defaultControlPart(v, craft) : findPartByKey(v, c.partKey);
      const part = v.parts[i];
      if (!part || part.craft !== craft) return 'No such part on this craft';
      if (part.command === null && dockFace(part) === null) return 'Not a part to control from';
      seat.controlPart = c.partKey === null ? null : partKeyOf(v, i);
      // At the helm, the helm is flown from it (and so is on her craft).
      if (rec.pilot === seat.accountId) v.helm = { craft, controlPart: i };
      return null;
    }
    case 'sas':
      if (c.on && !structureOf(v).sasAvailable) return 'No SAS on this vessel';
      setSasEnabled(v, c.on);
      return null;
    case 'sasMode':
      setSasMode(v, c.mode);
      return null;
    case 'rcs':
      setRcsEnabled(v, c.on);
      return null;
    case 'legs': {
      // Her craft's legs (`toggleLegs` of a craft; a vessel of one craft: all of them, as ever).
      if (craft < 0) return 'No such craft';
      const evs = toggleLegs(v, ut, craft);
      if (evs.length === 0) return 'No landing legs';
      for (const ev of evs) island.report.events.push(ev);
      return null;
    }
    case 'lights':
      // Her craft's lights (`toggleLights`; a vessel of one craft: the vessel's switch, as ever).
      if (craft < 0) return 'No such craft';
      toggleLights(v, craft);
      return null;
    case 'fineControl':
      setFineControl(v, c.on);
      return null;
  }
}

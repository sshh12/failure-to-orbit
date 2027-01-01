/**
 * SWITCHES THAT ARE PART OF THE MACHINE. Some channels only acts write are no station's own: the lamps are lit or not, whoever sits
 * where. Such a switch is thrown on the vessel and read back from it at every station, so that a passenger's hand on it holds.
 */
import type { ActionDef, ControlProfile } from '@/core/contracts/control';
import { SAS_MODES, SAS_TARGET_MODES, type SasMode } from '@/core/contracts/controls';
import type { DriveModuleState, HookModuleState, HullModuleState } from '@/core/contracts/machines';
import type { SimEvent } from '@/core/contracts/sim';
import { aimOf, type DriveOf, drivesOf, driveState, sendDriveAt } from '../modules/drive';
import { legsDeployed, setFineControl, setRcsEnabled, thrustersAnswer, toggleLegs, toggleLights } from '../vessel/staging';
import { towerOf } from '../vessel/escape';
import { structureOf } from '../vessel/structure';
import type { Vessel } from '../vessel/types';
import { attitude } from './laws/attitude';
import { setSasEnabled, setSasMode } from './sas';

/** What the nose is held to, by the number of the channel `mode`: the last four ways only the instruments of whoever sits there know. */
export const HOLD_MODES: readonly SasMode[] = [...SAS_MODES, ...SAS_TARGET_MODES];

export interface MachineSwitch {
  /** It moves the whole vessel, and so belongs to whoever steers it; else it is the craft's own. */
  readonly whole: boolean;
  /** `full`: the greatest number of the channel, for a switch that modules listen to as well. */
  read(vessel: Vessel, craft: number, full?: number): number;
  /** Null when it is so now, else why not. */
  write(vessel: Vessel, craft: number, value: number, ut: number, emit: (event: SimEvent) => void): string | null;
}

const lampsOf = (vessel: Vessel, craft: number): boolean => {
  if (vessel.crafts.length <= 1) return vessel.lightsOn;
  let lamps = 0;
  for (const p of vessel.parts) {
    if (p.craft !== craft) continue;
    for (const m of p.modules) {
      if (m.type !== 'light') continue;
      if (m.on) return true;
      lamps++;
    }
  }
  return lamps === 0 && vessel.lightsOn;
};

function hullOf(vessel: Vessel, craft: number): HullModuleState | null {
  for (const p of vessel.parts) if (p.craft === craft) for (const m of p.modules) if (m.type === 'hull') return m;
  return null;
}

const hooksOf = (vessel: Vessel, craft: number): HookModuleState[] => vessel.parts.flatMap((p) => (p.craft === craft ? p.modules.filter((m) => m.type === 'hook') : []));

/** The drives of a craft that listen to a switch, and where each goes for a value of it from 0 to 1. */
const drivesBy = (vessel: Vessel, craft: number, channel: string): { of: DriveOf; state: DriveModuleState; to(value: number): number }[] =>
  vessel.parts.flatMap((p) =>
    p.craft !== craft
      ? []
      : drivesOf(p.def).flatMap((of) => {
          const bound = of.def.bind?.['to'];
          return bound?.channel === channel ? [{ of, state: driveState(p, of), to: (value: number) => (bound.gain ?? 1) * value + (bound.offset ?? 0) }] : [];
        }),
  );

/** It has legs or wheels that can be put away. */
export const gearMoves = (vessel: Vessel, craft: number): boolean => legsDeployed(vessel, craft) !== null || drivesBy(vessel, craft, 'gear').length > 0;

/** A drive is where it is sent to within this, of its channel. */
const SAME = 1e-3;

const SWITCHES: Readonly<Record<string, MachineSwitch>> = {
  mode: {
    whole: true,
    read: (vessel) => HOLD_MODES.indexOf(vessel.sas.mode),
    write: (vessel, _craft, value) => {
      const mode = HOLD_MODES[value];
      if (mode === undefined) return 'No such hold';
      setSasMode(vessel, mode);
      return null;
    },
  },
  rcs: {
    whole: true,
    read: (vessel) => (thrustersAnswer(vessel) ? 1 : 0),
    write: (vessel, _craft, value) => (setRcsEnabled(vessel, value !== 0), null),
  },
  fine: {
    whole: true,
    read: (vessel) => (vessel.fineControl ? 1 : 0),
    write: (vessel, _craft, value) => (setFineControl(vessel, value !== 0), null),
  },
  gear: {
    whole: false,
    // (Legs are down at 1. Gear that folds is where its drives are bound to be, whichever way that is.)
    read: (vessel, craft, full = 1) => {
      const on = legsDeployed(vessel, craft) ?? drivesBy(vessel, craft, 'gear').some((d) => Math.abs(aimOf(d.of, d.state) - d.to(1)) < Math.abs(aimOf(d.of, d.state) - d.to(0)));
      return on ? full : 0;
    },
    write: (vessel, craft, value, ut, emit) => {
      const down = legsDeployed(vessel, craft);
      if (down === null) {
        const drives = drivesBy(vessel, craft, 'gear').map((d) => ({ ...d, end: d.to(value !== 0 ? 1 : 0) }));
        // (It would fold under the craft's weight, or come out into the ground.)
        const stands = vessel.hold !== null || vessel.contact.anyContact;
        if (stands && drives.some((d) => d.of.bears && Math.abs(aimOf(d.of, d.state) - d.end) > SAME)) return 'The gear moves only in the air';
        for (const d of drives) sendDriveAt(d.of, d.state, d.end, ut);
        return drives.length > 0 ? null : 'No landing legs';
      }
      if (down !== (value !== 0)) for (const e of toggleLegs(vessel, ut, craft)) emit(e);
      return null;
    },
  },
  anchor: {
    whole: true,
    read: (vessel, craft) => (hullOf(vessel, craft)?.moor === 'anchor' ? 1 : 0),
    write: (vessel, craft, value) => {
      const hull = hullOf(vessel, craft);
      if (hull === null) return 'No anchor';
      if (hull.moor === 'berth') return 'She lies at her berth';
      if ((hull.moor === 'anchor') !== (value !== 0)) hull.moor = value !== 0 ? 'anchor' : 'none';
      return null;
    },
  },
  hook: {
    whole: false,
    read: (vessel, craft) => (hooksOf(vessel, craft).some((h) => h.down) ? 1 : 0),
    write: (vessel, craft, value) => {
      const hooks = hooksOf(vessel, craft);
      for (const h of hooks) h.down = value !== 0;
      return hooks.length === 0 ? 'No hook' : null;
    },
  },
  tower: {
    whole: false,
    read: (vessel, craft) => (towerOf(vessel, craft)?.armed ? 1 : 0),
    write: (vessel, craft, value) => {
      const tower = towerOf(vessel, craft);
      if (tower === null) return 'No escape tower';
      tower.armed = value !== 0;
      return null;
    },
  },
  lights: {
    whole: false,
    read: (vessel, craft) => (lampsOf(vessel, craft) ? 1 : 0),
    write: (vessel, craft, value) => {
      if (lampsOf(vessel, craft) !== (value !== 0)) toggleLights(vessel, craft);
      return null;
    },
  },
};

export const machineOf = (channel: string): MachineSwitch | null => (Object.hasOwn(SWITCHES, channel) ? SWITCHES[channel]! : null);

type Assist = NonNullable<ControlProfile['assist']>;

/** The level a station shows: the attitude hold is the vessel's, so its lowest level is that hold switched off. */
export function machineLevel(vessel: Vessel, assist: Assist, level: string): string {
  if (assist.law !== attitude.id) return level;
  if (!vessel.sas.enabled) return assist.levels[0]!;
  return level === assist.levels[0] ? assist.default : level;
}

/** Sets a station's level on the machine. Null when it is so now, else why not. */
export function setMachineLevel(vessel: Vessel, assist: Assist, level: string): string | null {
  if (assist.law !== attitude.id) return null;
  const on = level !== assist.levels[0];
  if (on && !structureOf(vessel).sasAvailable) return 'No SAS on this vessel';
  setSasEnabled(vessel, on);
  return null;
}

/** Whether an act is the helm's alone. `flies`: the station is one the craft is flown from; any other keeps its switches to itself. */
export function needsHelm(def: ActionDef, flies: boolean): boolean {
  if (def.authority !== 'station') return false;
  const channel = def.params?.['channel'];
  return (typeof channel === 'string' ? machineOf(channel)?.whole : undefined) ?? flies;
}

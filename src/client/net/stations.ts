/**
 * WHAT THE SERVER SAYS OF THE STATIONS OF A CRAFT, laid over the replica's own: who drives, what is asked, how the switches stand.
 * The replica steps a craft somebody else flies with nothing more than this.
 */
import type { SetPoint } from '@/core/contracts/control';
import type { FrameRef } from '@/core/contracts/frames';
import type { WireSetPoint, WireStation } from '@/core/contracts/wire';
import { DRIVERS, packDrivers, readDrivers, readState } from '@/core/controls/pack';
import { v3 } from '@/core/math/vec3';
import { lawOf } from '@/sim/control/laws';
import { machineLevel, machineOf, setMachineLevel } from '@/sim/control/machine';
import { profileAt, showSwitches, type Profile, type Profiles } from '@/sim/control/stations';
import type { PartRuntime, Vessel } from '@/sim/vessel';
import type { StationRuntime } from '@/sim/vessel/types';

/** The frame a number of this session stands for; null: not told yet. */
export type FrameOf = (index: number) => FrameRef | null;

export interface AdoptOptions {
  profiles: Profiles;
  /** Instant of the state, s. */
  ut: number;
  frameOf: FrameOf;
  /**
   * The station these hands sit at. Of it only what a plan drives is taken over: what the hands do is known here first, and the
   * state is of before the hand's newest samples.
   */
  own: StationRuntime | null;
  /** The switches may be set too: false while a button of these hands is on its way, which the state does not know. */
  switches: boolean;
}

const same = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/** Two states of one station that say the same. A memory is left out: it is said in keys only. */
export const sameStation = (a: WireStation, b: WireStation): boolean =>
  a.index === b.index && a.drivers === b.drivers && a.level === b.level && same(a.controls, b.controls) && JSON.stringify(a.setPoints) === JSON.stringify(b.setPoints);

const PLAN = DRIVERS.indexOf('plan');
/** A plan has a group of it. */
export function planFlies(s: WireStation | undefined): boolean {
  for (let bits = s?.drivers ?? 0; bits > 0; bits = Math.floor(bits / 4)) if (bits % 4 === PLAN) return true;
  return false;
}

/** The replica's own station has gone from hands to machine, or back, as the server says it did; what a plan takes or gives up is not made here. */
export function handedOver(vessel: Vessel | undefined, told: WireStation): boolean {
  const s = vessel?.parts.flatMap((p) => p.stations ?? [])[told.index];
  return s !== undefined && !planFlies(told) && packDrivers(s.drivers) === told.drivers;
}

function setPointOf(p: WireSetPoint, names: readonly string[], frameOf: FrameOf): SetPoint | null {
  const id = names[p.id];
  if (id === undefined) return null;
  if (p.kind === 'value') return { kind: 'value', id, value: p.value };
  const frame = frameOf(p.frame);
  if (frame === null) return null;
  return p.kind === 'dir' ? { kind: 'dir', id, dir: v3.toTuple(p.dir), frame } : { kind: 'path', id, frame, points: p.points.map(v3.toTuple), speeds: p.speeds.slice() };
}

const values: number[] = [];

function adoptOne(vessel: Vessel, part: PartRuntime, s: StationRuntime, profile: Profile, told: WireStation, o: AdoptOptions): void {
  const { channels, assist } = profile.def;
  const drivers = s.drivers.slice();
  // (Bytes of another profile: the station is not the one the state is of, and the next one says it again.)
  if (!readDrivers(told.drivers, profile.groups.length, drivers) || !readState(profile.def, told.controls, values)) return;
  const mine = s === o.own;
  drivers.forEach((driver, g) => {
    if (mine || s.drivers[g] === driver) return;
    s.drivers[g] = driver;
    s.touch[g] = 0;
  });
  channels.forEach((c, i) => {
    const n = values[i]!;
    if (c.by === 'act') {
      if (!o.switches) return;
      const machine = machineOf(c.id);
      const now = machine?.read(vessel, part.craft) ?? null;
      if (now === null) s.controls.values[i] = n;
      else if (now !== n) machine!.write(vessel, part.craft, n, o.ut, () => undefined);
      return;
    }
    const planned = drivers[profile.groupOf[i]!] === 'plan' && s.drivers[profile.groupOf[i]!] === 'plan';
    if (mine && !planned) return;
    s.controls.values[i] = n;
    // (The hands of a group a plan has are not said: they take it over by the drivers.)
    if (c.by === undefined && !planned) s.hand[i] = n;
  });
  const level = assist?.levels[told.level];
  if (assist && level !== undefined && o.switches && machineLevel(vessel, assist, s.level) !== level && setMachineLevel(vessel, assist, level) === null) s.level = level;
  if (!assist || (mine && s.goal === null)) return;
  const law = lawOf(assist.law);
  s.setPoints = told.setPoints.map((p) => setPointOf(p, law.setPoints, o.frameOf)).filter((p): p is SetPoint => p !== null);
  law.memory.forEach((name, i) => {
    const said = told.memory?.[i];
    // (Said in single precision: what is that number already stays as exact as it is.)
    if (said !== undefined && Math.fround(s.memory[name] ?? 0) !== said) s.memory[name] = said;
  });
}

/** The stations of a vessel as the server has them. One the replica does not have yet comes with whoever sits down. */
export function adoptStations(vessel: Vessel, told: readonly WireStation[], o: AdoptOptions): void {
  let index = 0;
  for (const part of vessel.parts) {
    for (const s of part.stations ?? []) {
      const state = told.find((x) => x.index === index);
      index++;
      const profile = state === undefined ? null : profileAt(part, s.station, o.profiles);
      if (state !== undefined && profile !== null) adoptOne(vessel, part, s, profile, state, o);
    }
  }
  showSwitches(vessel, o.profiles);
}

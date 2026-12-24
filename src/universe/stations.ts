/**
 * THE STATIONS OF A MEMBER AS KEYS, DELTAS AND CONTROL FRAMES STATE THEM: who drives, what is asked, how the switches stand. A frame of a
 * set-point has another number in every session, so it is put in last (`wireStations`).
 */
import type { SetPoint } from '@/core/contracts/control';
import type { FrameRef } from '@/core/contracts/frames';
import type { WireSetPoint, WireStation } from '@/core/contracts/wire';
import { MAX_CONTROLS_BYTES, packDrivers, packState } from '@/core/controls/pack';
import { v3 } from '@/core/math/vec3';
import { lawOf } from '@/sim/control/laws';
import { profileAt, type Profiles } from '@/sim/control/stations';
import type { Vessel } from '@/sim/vessel';
import type { StationRuntime } from '@/sim/vessel/types';

/** A station as it is stated, but for the numbers of its frames. */
export interface StatedStation extends Omit<WireStation, 'setPoints'> {
  /** (Never written into where they stand: one that changes is another object.) */
  setPoints: readonly SetPoint[];
  /** The names of the law's set-points, whose places the wire carries. */
  names: readonly string[];
}

export type NumberOf = (ref: FrameRef) => number;

const room = new Uint8Array(MAX_CONTROLS_BYTES);

/** The stations of a vessel in their order, those `only` names or all. */
export function stationsOf(vessel: Pick<Vessel, 'parts'>, profiles: Profiles, only: StationRuntime | null = null): StatedStation[] {
  const out: StatedStation[] = [];
  let index = 0;
  for (const part of vessel.parts) {
    for (const s of part.stations ?? []) {
      const at = index++;
      if (only !== null && s !== only) continue;
      const profile = profileAt(part, s.station, profiles);
      if (profile === null) continue;
      const { assist } = profile.def;
      const law = assist ? lawOf(assist.law) : null;
      out.push({
        index: at,
        controls: room.slice(0, packState(profile.def, s.controls.values, room)),
        drivers: packDrivers(s.drivers),
        level: Math.max(0, assist?.levels.indexOf(s.level) ?? 0),
        setPoints: s.setPoints,
        names: law?.setPoints ?? [],
        memory: (law?.memory ?? []).map((name) => Math.fround(s.memory[name] ?? 0)),
      });
    }
  }
  return out;
}

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/** The same but for what the law remembers, which only keys carry. */
export const sameStation = (a: StatedStation, b: StatedStation): boolean =>
  a.index === b.index && a.drivers === b.drivers && a.level === b.level && sameBytes(a.controls, b.controls) && a.setPoints.length === b.setPoints.length && a.setPoints.every((p, i) => p === b.setPoints[i]);

/** Those of `now` that are not as they were. */
export const stationsChanged = (now: readonly StatedStation[], was: readonly StatedStation[]): StatedStation[] => now.filter((s) => !was.some((w) => sameStation(s, w)));

function setPointOf(p: SetPoint, names: readonly string[], numberOf: NumberOf): WireSetPoint[] {
  const id = names.indexOf(p.id);
  if (id < 0) return [];
  if (p.kind === 'value') return [{ kind: 'value', id, value: p.value }];
  const frame = numberOf(p.frame);
  return p.kind === 'dir' ? [{ kind: 'dir', id, dir: v3.fromTuple(p.dir), frame }] : [{ kind: 'path', id, frame, points: p.points.map(v3.fromTuple), speeds: p.speeds.slice() }];
}

/** `key`: with what their laws remember. */
export const wireStations = (stations: readonly StatedStation[], numberOf: NumberOf, key: boolean): WireStation[] =>
  stations.map(({ names, setPoints, memory, ...s }) => ({ ...s, setPoints: setPoints.flatMap((p) => setPointOf(p, names, numberOf)), memory: key ? memory : null }));

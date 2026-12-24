/**
 * THE STATIONS OF A PART, KEPT: copied with a vessel, in its bytes, and in the state a replica goes back to. What they mean is
 * src/sim/control/stations.ts.
 */
import type { PartKey } from '@/core/contracts/ids';
import type { Driver, SetPoint } from '@/core/contracts/control';
import { type Reader, VesselDecodeError, type Writer } from './codec';
import { nameOfPart } from './ids';
import type { StateBuffer } from './state';
import type { PartRuntime, StationRuntime, Vessel } from './types';

const DRIVERS: readonly Driver[] = ['hand', 'assist', 'plan'];

export function cloneStation(s: StationRuntime): StationRuntime {
  return {
    ...s,
    controls: { profile: s.controls.profile, values: s.controls.values.slice() },
    applied: s.applied.slice(),
    drivers: s.drivers.slice(),
    // (The points themselves are never written into: one that changes is replaced.)
    setPoints: s.setPoints.slice(),
    memory: { ...s.memory },
    touch: s.touch.slice(),
    hand: s.hand.slice(),
    still: s.still.slice(),
  };
}

/** The keys of the stations' parts as they are in this vessel now: a part has another name after a cut. */
export function nameStations(vessel: Vessel): void {
  for (let i = 0; i < vessel.parts.length; i++) {
    const stations = vessel.parts[i]!.stations;
    if (stations === undefined) continue;
    const { craftId } = vessel.crafts[vessel.parts[i]!.craft]!;
    for (const s of stations) if (s.key.craft !== craftId || s.key.part !== vessel.parts[i]!.instanceId) s.key = nameOfPart(vessel, i);
  }
}

/** A station that is read is named by the vessel it is in (`nameStations`). */
const NOWHERE: PartKey = { craft: '', part: '' };

const same = (a: readonly number[], b: readonly number[]): boolean => a.every((x, i) => x === b[i]);

/** The strings and plain values of the codec that writes the part. */
export interface PlainWriter {
  text(s: string): void;
  plain(x: unknown): void;
}
export interface PlainReader {
  text(): string;
  plain(): unknown;
}

/** Only what differs from the plain case is written: a hand that flies has one list, not four. The part's key is its place's. */
export function writeStationBytes(w: Writer, out: PlainWriter, stations: readonly StationRuntime[] | undefined): void {
  w.uint(stations?.length ?? 0);
  for (const s of stations ?? []) {
    const asked = s.controls.values;
    const lists = [s.applied, s.hand, s.still].filter((list) => list.length !== asked.length);
    if (lists.length > 0) throw new Error(`station "${s.station}": lists of different lengths`);
    out.text(s.station);
    w.uint(s.controls.profile);
    out.text(s.level);
    w.uint(asked.length);
    for (const x of asked) w.int(x);
    const hands = same(s.hand, asked);
    const applied = same(s.applied, asked);
    w.u8((s.manned ? 1 : 0) | (s.confirm ? 2 : 0) | (s.goal !== null ? 4 : 0) | (hands ? 8 : 0) | (applied ? 16 : 0));
    if (s.goal !== null) out.text(s.goal);
    if (!hands) for (const x of s.hand) w.int(x);
    if (!applied) for (const x of s.applied) w.int(x);
    for (const x of s.still) w.int(x);
    w.uint(s.drivers.length);
    for (let g = 0; g < s.drivers.length; g++) {
      w.u8(DRIVERS.indexOf(s.drivers[g]!));
      w.num(s.touch[g]!);
    }
    w.num(s.warned);
    out.plain(s.setPoints);
    out.plain(s.memory);
  }
}

export function readStationBytes(r: Reader, from: PlainReader): StationRuntime[] | undefined {
  const count = r.uint();
  if (count === 0) return undefined;
  // (One by one: a length in broken bytes ends with the bytes and not with the memory.)
  const list = (n: number): number[] => {
    const out: number[] = [];
    for (let i = 0; i < n; i++) out.push(r.int());
    return out;
  };
  const stations: StationRuntime[] = [];
  for (let k = 0; k < count; k++) {
    const station = from.text();
    const profile = r.uint();
    const level = from.text();
    const n = r.uint();
    const values = list(n);
    const bits = r.u8();
    const goal = bits & 4 ? from.text() : null;
    const hand = bits & 8 ? values.slice() : list(n);
    const applied = bits & 16 ? values.slice() : list(n);
    const still = list(n);
    const drivers: Driver[] = [];
    const touch: number[] = [];
    for (let g = r.uint(); g > 0; g--) {
      const driver = DRIVERS[r.u8()];
      if (driver === undefined) throw new VesselDecodeError('format', `station "${station}": an unknown driver`);
      drivers.push(driver);
      touch.push(r.num());
    }
    stations.push({ key: NOWHERE, station, controls: { profile, values }, applied, level, drivers, touch, warned: r.num(), setPoints: from.plain() as SetPoint[], memory: from.plain() as Record<string, number>, goal, confirm: (bits & 2) !== 0, manned: (bits & 1) !== 0, hand, still });
  }
  return stations;
}

/** The same for `writeVesselState`: numbers into `a` from `n` on, the rest by reference. Returns the next place. */
export function writeStations(b: StateBuffer, a: Float64Array, n: number, p: PartRuntime): number {
  const stations = p.stations;
  a[n++] = stations?.length ?? 0;
  if (stations === undefined) return n;
  for (const s of stations) {
    b.refs[b.r++] = s.station;
    b.refs[b.r++] = s.key;
    b.refs[b.r++] = s.level;
    b.refs[b.r++] = s.goal;
    a[n++] = s.controls.profile;
    a[n++] = s.controls.values.length;
    for (const list of [s.controls.values, s.applied, s.hand, s.still]) for (let i = 0; i < list.length; i++) a[n++] = list[i]!;
    a[n++] = s.drivers.length;
    for (let g = 0; g < s.drivers.length; g++) {
      a[n++] = DRIVERS.indexOf(s.drivers[g]!);
      a[n++] = s.touch[g]!;
    }
    a[n++] = s.warned;
    a[n++] = s.confirm ? 1 : 0;
    a[n++] = s.manned ? 1 : 0;
    a[n++] = s.setPoints.length;
    for (const point of s.setPoints) b.refs[b.r++] = point;
    const names = Object.keys(s.memory);
    a[n++] = names.length;
    for (const name of names) {
      b.refs[b.r++] = name;
      a[n++] = s.memory[name]!;
    }
  }
  return n;
}

export function readStations(b: StateBuffer, a: Float64Array, n: number, p: PartRuntime): number {
  const count = a[n++]!;
  if (count === 0) {
    delete p.stations;
    return n;
  }
  const had = p.stations ?? [];
  const list = (into: number[], length: number): void => {
    into.length = length;
    for (let i = 0; i < length; i++) into[i] = a[n++]!;
  };
  p.stations = Array.from({ length: count }, (_, k) => {
    const s: StationRuntime = had[k] ?? { key: NOWHERE, station: '', controls: { profile: 0, values: [] }, applied: [], level: '', drivers: [], setPoints: [], memory: {}, touch: [], goal: null, confirm: false, hand: [], still: [], warned: 0, manned: false };
    s.station = b.refs[b.r++] as string;
    s.key = b.refs[b.r++] as PartKey;
    s.level = b.refs[b.r++] as string;
    s.goal = b.refs[b.r++] as string | null;
    s.controls.profile = a[n++]!;
    const channels = a[n++]!;
    for (const x of [s.controls.values, s.applied, s.hand, s.still]) list(x, channels);
    const groups = a[n++]!;
    s.drivers.length = groups;
    s.touch.length = groups;
    for (let g = 0; g < groups; g++) {
      s.drivers[g] = DRIVERS[a[n++]!]!;
      s.touch[g] = a[n++]!;
    }
    s.warned = a[n++]!;
    s.confirm = a[n++] !== 0;
    s.manned = a[n++] !== 0;
    s.setPoints = Array.from({ length: a[n++]! }, () => b.refs[b.r++] as SetPoint);
    s.memory = {};
    for (let m = a[n++]!; m > 0; m--) s.memory[b.refs[b.r++] as string] = a[n++]!;
    return s;
  });
  return n;
}

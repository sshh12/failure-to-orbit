/**
 * THE INSTRUMENTS, by name: a scheme lists what its strip shows ("altitude", "speed", "dv"), and here stands what each of
 * them reads. A new one is an entry in a file of `instruments/`; nothing else has to know of it.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import type { SimSnapshot } from '@/core/contracts/sim';
import type { ViewerSnapshot } from '@/core/contracts/viewer';
import { BODY_INSTRUMENTS } from './instruments/body';
import { FLIGHT_INSTRUMENTS } from './instruments/flight';
import { SPACE_INSTRUMENTS } from './instruments/space';

export interface InstrumentContext {
  s: SimSnapshot;
  defs: DefLibrary;
  /** The one who looks, where the session says who that is. */
  viewer: ViewerSnapshot | null;
  /** How a camera goes that flies by itself, m/s and m over the ground (NaN: not known yet), and the room it is in. Absent: the view is somebody's. */
  camera?: CameraReading | null;
}

export interface CameraReading {
  speed: number;
  height: number;
  zone: string | null;
}

export interface Reading {
  value: string;
  tone?: 'good' | 'caution' | 'warning';
  /** Said instead of the instrument's own label: what the number is just now (the speed's frame, the altitude's datum). */
  label?: string;
}

export interface Instrument {
  id: string;
  label: string;
  /** Null: there is nothing to read here and now, and its place is another's. */
  read(c: InstrumentContext): Reading | null;
}

export const INSTRUMENTS: readonly Instrument[] = [...FLIGHT_INSTRUMENTS, ...SPACE_INSTRUMENTS, ...BODY_INSTRUMENTS];

export interface Shown {
  id: string;
  label: string;
  value: string;
  tone: NonNullable<Reading['tone']> | '';
}

/**
 * What `count` places show: the instruments asked for, in their order, and in the place of one that is unknown or reads
 * nothing the next that does.
 */
export function readInstruments(asked: readonly string[], count: number, c: InstrumentContext, all: readonly Instrument[] = INSTRUMENTS): Shown[] {
  const wanted = asked.map((id) => all.find((i) => i.id === id)).filter((i) => i !== undefined);
  const out: Shown[] = [];
  for (const i of [...wanted, ...all.filter((x) => !wanted.includes(x))]) {
    if (out.length >= count) break;
    const r = i.read(c);
    if (r) out.push({ id: i.id, label: r.label ?? i.label, value: r.value, tone: r.tone ?? '' });
  }
  return out;
}

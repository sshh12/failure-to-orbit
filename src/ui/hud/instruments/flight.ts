/** What anything that flies reads: height, speed, attitude, weight and the clock. */
import { formatAltitude, formatMet, formatVerticalSpeed, formatWarp } from '../../format';
import { activeVesselOf, altitudeDatumName, altitudeSource, describeFlight, gTone, isLanded } from '../../model';
import type { Instrument, InstrumentContext } from '../registry';

const flying = (c: InstrumentContext): boolean => activeVesselOf(c.s) !== null;

export const FLIGHT_INSTRUMENTS: readonly Instrument[] = [
  {
    id: 'altitude',
    label: 'Alt',
    read(c) {
      if (!flying(c)) return null;
      const f = describeFlight(c.s, 'auto', c.defs);
      return { value: f.altitude, label: f.altitudeSource === 'radar' ? 'Alt radar' : `Alt ${altitudeDatumName(c.s, c.defs)}` };
    },
  },
  {
    id: 'speed',
    label: 'Speed',
    read(c) {
      if (!flying(c)) return null;
      const f = describeFlight(c.s, 'auto', c.defs);
      return { value: f.speed, label: { surface: 'Surface', orbit: 'Orbit', target: 'To target' }[f.speedMode] };
    },
  },
  {
    id: 'climb',
    label: 'Climb',
    read: (c) => (flying(c) && !isLanded(activeVesselOf(c.s)) ? { value: formatVerticalSpeed(c.s.readouts.verticalSpeed) } : null),
  },
  { id: 'heading', label: 'Heading', read: (c) => (c.viewer?.person ? { value: headingText(c.viewer.person.heading) } : flying(c) ? { value: describeFlight(c.s, 'auto', c.defs).heading } : null) },
  { id: 'height', label: 'Height', read: (c) => (flying(c) && altitudeSource(c.s, 'auto') !== 'radar' && c.s.terrain.complete ? { value: formatAltitude(c.s.readouts.altitudeRadar) } : null) },
  {
    id: 'g',
    label: 'G load',
    read(c) {
      if (!flying(c)) return null;
      const tone = gTone(c.s.readouts.gLoad);
      return { value: describeFlight(c.s, 'auto', c.defs).gLoad, ...(tone === 'normal' ? {} : { tone }) };
    },
  },
  { id: 'met', label: 'Flight time', read: (c) => (flying(c) && c.s.readouts.met > 0 ? { value: formatMet(c.s.readouts.met) } : null) },
  { id: 'warp', label: 'Time', read: (c) => (c.s.warp.index > 0 ? { value: formatWarp(c.s.warp.factor), tone: 'caution' } : null) },
];

/** Radians clockwise from north, as a compass reads. */
export function headingText(heading: number): string {
  const deg = Math.round((((heading * 180) / Math.PI) % 360) + 360) % 360;
  return `${String(deg).padStart(3, '0')}°`;
}

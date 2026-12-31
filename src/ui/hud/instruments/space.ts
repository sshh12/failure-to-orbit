/** What a ship in space reads: how far it still gets, the orbit it is on, the burn ahead and the thing it goes for. */
import { formatDeltaV, formatDistance, formatPercent, formatSpeed } from '../../format';
import { activeVesselOf, describeNodeBurn, describeOrbit, isLanded, orbitPhase } from '../../model';
import type { Instrument, InstrumentContext } from '../registry';

const ship = (c: InstrumentContext): boolean => activeVesselOf(c.s) !== null;
const offGround = (c: InstrumentContext): boolean => ship(c) && !isLanded(activeVesselOf(c.s));

export const SPACE_INSTRUMENTS: readonly Instrument[] = [
  { id: 'dv', label: 'Δv left', read: (c) => (ship(c) && c.s.readouts.deltaVTotal > 0 ? { value: formatDeltaV(c.s.readouts.deltaVTotal) } : null) },
  { id: 'apoapsis', label: 'Apoapsis', read: (c) => (offGround(c) ? { value: describeOrbit(c.s).apoapsis } : null) },
  {
    id: 'periapsis',
    label: 'Periapsis',
    read(c) {
      if (!offGround(c)) return null;
      const tone = orbitPhase(c.s, c.defs).periapsisTone;
      return { value: describeOrbit(c.s).periapsis, ...(tone === 'normal' ? {} : { tone }) };
    },
  },
  {
    id: 'burn',
    label: 'Burn in',
    read(c) {
      const b = describeNodeBurn(c.s);
      return b && b.startIn !== '' ? { value: b.startIn, label: b.word } : null;
    },
  },
  { id: 'throttle', label: 'Throttle', read: (c) => (ship(c) ? { value: formatPercent(c.s.readouts.throttle) } : null) },
  {
    id: 'stages',
    label: 'Stages left',
    read(c) {
      const { stages, nextStage } = c.s.staging;
      return ship(c) && stages.length > 0 ? { value: String(Math.max(0, stages.length - nextStage)) } : null;
    },
  },
  {
    id: 'range',
    label: 'Range',
    read(c) {
      const t = c.s.readouts.target;
      return ship(c) && t ? { value: formatDistance(t.range), label: `To ${t.name}` } : null;
    },
  },
  {
    id: 'closing',
    label: 'Closing',
    read(c) {
      const t = c.s.readouts.target;
      return ship(c) && t ? { value: formatSpeed(-t.rangeRate) } : null;
    },
  },
];

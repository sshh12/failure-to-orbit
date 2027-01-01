/** What a person reads of themselves: the air and the push left in their pack, the room they are in, what they hold still to. And what a camera reads that flies by itself. */
import { personRulesOf } from '@/core/defs/controls';
import { formatAltitude, formatNumber, formatSpeed, NBSP } from '../../format';
import { leftText } from './left';
import type { Instrument, InstrumentContext } from '../registry';

/** kg of oxygen somebody who walks breathes in a second. */
function breath(c: InstrumentContext): number {
  const { walk, o2PerKJ } = personRulesOf(c.defs).energy;
  return (walk / 1000) * o2PerKJ;
}

const person = (c: InstrumentContext) => c.viewer?.person ?? null;
/** "airlock-inner" -> "Airlock inner", and of "hull.room", a room of one piece of a thing, the "Room" */
const words = (id: string): string => {
  const said = id.slice(id.lastIndexOf('.') + 1).replace(/[-_]+/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
  return said.charAt(0).toUpperCase() + said.slice(1);
};

export const BODY_INSTRUMENTS: readonly Instrument[] = [
  {
    id: 'air',
    label: 'Air',
    read(c) {
      const b = person(c)?.body;
      return b?.suit && b.helmet ? leftText(b.o2 / breath(c)) : null;
    },
  },
  {
    id: 'pack',
    label: 'Pack',
    read(c) {
      const b = person(c)?.body;
      return b?.suit && b.pack > 0 ? { value: `${formatNumber(b.pack, 1)}${NBSP}m/s`, ...(b.pack < 5 ? { tone: 'caution' as const } : {}) } : null;
    },
  },
  {
    id: 'place',
    label: 'In',
    read(c) {
      const p = person(c) ?? c.camera;
      return p ? { value: p.zone ? words(p.zone) : 'Outside' } : null;
    },
  },
  { id: 'viewSpeed', label: 'Speed', read: (c) => (c.camera ? { value: formatSpeed(c.camera.speed) } : null) },
  { id: 'viewHeight', label: 'Height', read: (c) => (c.camera ? { value: formatAltitude(c.camera.height) } : null) },
  {
    id: 'relative',
    label: 'Holding to',
    read(c) {
      const to = person(c)?.relative;
      if (!to) return null;
      if (to.kind === 'part') return { value: c.s.vessels.find((v) => v.id === to.craft)?.name ?? 'the ship' };
      return { value: `${c.defs.bodies[to.body]?.name ?? words(to.body)}${to.kind === 'orbit' ? ' orbit' : ''}` };
    },
  },
];

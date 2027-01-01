/**
 * Holds and turns a craft by its thrusters, wheels and engines; stops an engine at a mass. Held or not, what is asked is what the modules
 * get, and the hold itself is the vessel's. By speed it slides beside what is near, or stands over the ground; elsewhere it only holds.
 */
import type { AssistLaw } from '@/core/contracts/control';
import { HOVER_MEMORY, hovers, tooLight } from './hover';
import { plain } from './levers';
import { slides } from './slide';

/** The levels at which the nose is only held, and at which hands ask for speeds. */
const HELD = 'hold';
export const BY_SPEED = 'velocity';

export const attitude: AssistLaw = {
  id: 'attitude',
  setPoints: ['near', 'cutAtKg'],
  memory: HOVER_MEMORY,
  plain: ['direct', HELD],
  needs: [],
  refuses: (level, view) => (level === BY_SPEED ? tooLight(view) : null),
  step: (state, view, applied) => {
    // (A plan says what the modules are to do, and not how fast to go.)
    if (state.level !== BY_SPEED || state.drivers.includes('plan')) {
      if (state.memory['over'] || state.memory['high'] || state.memory['down']) state.memory['over'] = state.memory['high'] = state.memory['down'] = 0;
    } else if (slides(state, view, applied) || hovers(state, view, applied)) return;
    // (It may have been asked for high up, where it is still good for thrusters: over the ground the station says what is so.)
    else if (tooLight(view) !== null) state.level = HELD;
    plain(state, applied);
  },
};

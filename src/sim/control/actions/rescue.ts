/** Being fetched when nothing else helps. */
import type { ActionHandler } from './types';

const BY_HAND = 'Get up first';

export const rescue: ActionHandler = {
  does: 'rescue',
  check: () => BY_HAND,
  run: () => BY_HAND,
  byHand: (hands) => hands.rescue(),
};

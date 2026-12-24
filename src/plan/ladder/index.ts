/** ONE LADDER PER GOAL. Which of them it is depends on what the craft moves in; what it does there stands in the ladder's own file. */
import type { Goal } from '@/core/contracts/plan';
import { AIR } from './air';
import { CARGO } from './cargo';
import { DISPOSE } from './dispose';
import { GROUND } from './ground';
import { MEET } from './meet';
import { ORBIT } from './orbit';
import { reach } from './reach';
import { climb, leg, type GoalOf, type Ladder, type Rung } from './rung';
import { SEA } from './sea';
import { SLOT } from './slot';
import { HOLD, HOME, UNDOCK } from './stay';

export type LadderTable = { readonly [K in Goal['kind']]: Rung<GoalOf<K>> };

const up =
  <G extends Goal>(ladder: Ladder<G>): Rung<G> =>
  (...at) =>
    climb(ladder, ...at);

/** To a craft that moves too: a ship in space, afloat, on wheels or on wings goes there its own way. */
const beside: Rung<GoalOf<'meet'> | GoalOf<'dock'>> = (...at) => {
  const caps = at[1];
  return climb(caps.ground ? GROUND : caps.sea ? SEA : caps.space ? MEET : AIR, ...at);
};

/** A slot of a plan stands on the ground, or in orbit: there the load is flown to it, here it is driven. */
const place: Rung<GoalOf<'place'>> = (s, caps, w, goal, began) => {
  const slot = w.resolve(goal.slot, s.tick);
  const onGround = slot !== null && !('wait' in slot) && slot.frame.kind === 'body';
  return climb(caps.space === null || onGround ? CARGO : SLOT, s, caps, w, goal, began);
};

export const LADDERS: LadderTable = {
  orbit: up(ORBIT),
  reach,
  meet: beside,
  dock: beside,
  undock: up(UNDOCK),
  load: up(CARGO),
  place,
  pump: up(CARGO),
  hold: up(HOLD),
  home: up(HOME),
  dispose: up(DISPOSE),
};

/** Goals for which a craft may stay on the bed or the hoist that carries it. */
const RIDES_ON: ReadonlySet<Goal['kind']> = new Set(['hold', 'home', 'pump']);

/** The one leg that is right from `s`: whatever else is asked, a craft that is carried is put down first. */
export const nextLeg = (ladders: LadderTable): Rung => (s, caps, w, goal, began) => {
  if (s.configuration.carried && s.landed && !RIDES_ON.has(goal.kind)) {
    return leg('unload', 'Being put down', 'Be put down by the carrier', { params: { carrier: s.dockedTo }, entry: { frame: s.frame, landed: true }, exit: { frame: s.frame, landed: true } });
  }
  return (ladders[goal.kind] as Rung)(s, caps, w, goal, began);
};

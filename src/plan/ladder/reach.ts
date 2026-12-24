/** WHICH WAY TO A PLACE. 'reach' drives, sails, flies or lands: what the craft can do and where the place is decide, never a vehicle by name. */
import type { Capabilities, PlanState, PlanWorld } from '@/core/contracts/plan';
import { bodyAt, bodyOf } from '../body';
import { AIR } from './air';
import { GROUND } from './ground';
import { LAND } from './land';
import { RETURN } from './return';
import { climb, type GoalOf, type Ladder, type Rung } from './rung';
import { SEA } from './sea';

type Reach = GoalOf<'reach'>;

function wayTo(s: PlanState, caps: Capabilities, w: PlanWorld, goal: Reach): Ladder<Reach> {
  if (caps.ground) return GROUND;
  if (caps.sea) return SEA;
  const body = bodyAt(w, goal.at, s.tick) ?? s.body;
  const air = (bodyOf(w, body)?.def.atmosphere ?? null) !== null;
  // Wings reach what lies under the same sky; from beyond it even a winged craft comes down as a ship does.
  if (caps.air && (caps.space === null || (air && s.frame.kind === 'body' && body === s.body))) return AIR;
  return air ? RETURN : LAND;
}

export const reach: Rung<Reach> = (s, caps, w, goal, began) => climb(wayTo(s, caps, w, goal), s, caps, w, goal, began);

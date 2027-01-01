/** Goals that lead nowhere else: stay, let go of a port, come back to everybody's time. */
import type { Goal, PlanState, SeenPort } from '@/core/contracts/plan';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import { v3 } from '@/core/math/vec3';
import { type Configuring, UNDOCKED } from '../legs/configure';
import { apsidesOf, bodyOf, floorOf, inOrbit, lowOf, onWings } from '../body';
import { craftOf } from '../requirements';
import { hostOf } from '../state';
import { span } from '../say';
import { AIR } from './air';
import { GROUND, rolls } from './ground';
import { comeDown } from './land';
import { ORBIT } from './orbit';
import { comeDownThrough } from './return';
import { climb, leg, type GoalOf, type Ladder, type LegDraft, type Rung } from './rung';
import { sails, SEA } from './sea';

/** Room between hulls after letting go of a port, m. */
const BACK_OFF = 100;

/**
 * `seconds` run from the tick the plan is made at: whoever plans again half way asks for what is left of them. Without an end there is
 * nothing to do once the craft can stay where it is, and the plan has no legs.
 */
export const HOLD: Ladder<GoalOf<'hold'>> = [
  (s, caps, w, goal, began) => {
    // (What rolls or sails is down and does not stay; what stands or floats still does.)
    if (caps.ground && rolls(s, caps, w)) return climb(GROUND, s, caps, w, goal, began);
    if (caps.sea && sails(s, caps, w)) return climb(SEA, s, caps, w, goal, began);
    if (s.landed || caps.ground || caps.sea) return null;
    const body = bodyOf(w, s.body);
    if (onWings(s, caps, body)) return climb(AIR, s, caps, w, goal, began);
    if (body === null || inOrbit(s, body)) return null;
    const low = lowOf(body.def);
    const { ap } = apsidesOf(s, body);
    const orbit: GoalOf<'orbit'> = { kind: 'orbit', body: s.body, pe: low, ap: Number.isFinite(ap) && body.radius + ap < (body.soiRadius ?? Infinity) / 2 ? Math.max(low, ap) : low, plane: 'any' };
    const up = climb(ORBIT, s, caps, w, orbit, began);
    return comeDown(s, caps, w, up, began) ?? comeDownThrough(s, caps, w, orbit) ?? up;
  },
  (s, _caps, _w, goal, began) => {
    const until = began + Math.round((goal.seconds ?? 0) * TICKS_PER_SECOND);
    if (s.tick >= until) return 'done';
    const wait = span((until - s.tick) / TICKS_PER_SECOND);
    return leg('wait-for', `Staying here, ${wait}`, `Stay here for ${wait}`, { entry: { frame: s.frame }, exit: { frame: s.frame }, clock: { warp: true, until } });
  },
];

const letGoOf = ({ frame }: PlanState, params: Configuring): LegDraft => leg('configure', 'Undocking', 'Undock', { params: { ...params }, entry: { frame, engines: 'off' }, exit: { frame } });

/** Away from what is near by, until there is room between the two. */
const backOff: Rung<Goal> = (s, caps, w) => {
  // (One that still hangs on another ship goes nowhere.)
  if (s.landed || hostOf(s) !== null) return 'done';
  const id = w.near(s);
  const other = id === null ? null : w.craft(id, s.tick);
  if (id === null || other === null) return 'done';
  const clear = other.radius + caps.size.radius + BACK_OFF;
  // (A leg ends within a metre of its point: one that ended there is not flown again.)
  if (v3.dist(s.r, other.r) >= clear - 1) return 'done';
  const frame = { kind: 'orbit', body: s.body } as const;
  return leg('clear-off', 'Backing away', `Back away ${BACK_OFF} m`, {
    at: { kind: 'craft', craft: id },
    params: { from: id, distance: clear },
    entry: { frame, engines: 'off' },
    exit: { frame, distance: [clear - 1, clear + 1], speed: [0, 0.2] },
  });
};

/** Off the ship it hangs on and clear of it, before it goes its own way. Its own load comes along. Null: it is on its own. */
export const loose: Rung<Goal> = (s, caps, w, goal, began) => {
  const from = hostOf(s);
  if (from !== null) return letGoOf(s, { undock: null, from });
  // (One that comes down again has no time to back away, and engines that must stay on: it climbs first.)
  const body = bodyOf(w, s.body);
  if (s.landed || body === null || apsidesOf(s, body).pe < floorOf(body.def)) return null;
  const clear = backOff(s, caps, w, goal, began);
  return clear === 'done' ? null : clear;
};

export const UNDOCK: Ladder<GoalOf<'undock'>> = [
  (s, caps, w, goal, began) => (caps.sea ? climb(SEA, s, caps, w, goal, began) : caps.ground ? climb(GROUND, s, caps, w, goal, began) : null),
  // (A craft may be joined to others by other ports: those it keeps.)
  (s, caps, w, goal) => {
    const of = craftOf(goal.own.craft, s);
    if ('no' in of) return of;
    const isPort = (p: Pick<SeenPort, 'key'>): boolean => p.key.part === goal.own.part;
    const isMine = of.id === s.craft || s.loads.includes(of.id);
    if (!isMine || s.configuration[UNDOCKED] || (of.id === s.craft && caps.ports.some(isPort))) return null;
    const from = w.craft(of.id, s.tick)?.ports.find(isPort)?.peer?.craft ?? (of.id === s.craft ? s.dockedTo : null);
    return from === null ? null : letGoOf(s, { undock: goal.own, from });
  },
  backOff,
];

export const HOME: Ladder<GoalOf<'home'>> = [
  (s, _caps, w) =>
    Math.abs(s.tick - w.liveTick) < TICKS_PER_SECOND
      ? 'done'
      : leg('home', "Going back to everybody's time", "Go back to everybody's time", { entry: { frame: s.frame, engines: 'off' }, exit: { frame: s.frame }, clock: { warp: false, until: w.liveTick } }),
];

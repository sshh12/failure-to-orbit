/** A SLOT OF A PLAN THAT STANDS IN ORBIT: a piece with a port to come to is docked there; the first one is flown to the orbit of the plan and entered in its books. */
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { Capabilities, PlaceRef, PlanState, PlanWorld, Resolved } from '@/core/contracts/plan';
import { DEG } from '@/core/math/scalar';
import { v3 } from '@/core/math/vec3';
import { SETTLEMENT_RULES } from '@/sim/settlement/ops';
import { apsidesOf, bodyOf } from '../body';
import { weakest } from '../laws/approach';
import { type Configuring, FILLED } from '../legs/configure';
import { craftOf } from '../requirements';
import { metres } from '../say';
import { dvLeft } from '../state';
import { asOne, meet, SELDOM, waitBehind } from './meet';
import { ORBIT, poleOf } from './orbit';
import { climb, leg, type GoalOf, type Ladder, type LegDraft, type No } from './rung';

/** The books take a piece whose orbit is this near to that of the plan, m and rad; it is brought a little nearer than that. */
const { height: HEIGHT, inclinationDeg } = SETTLEMENT_RULES.orbit;
const TILT = inclinationDeg * DEG;
const WITHIN = 0.8 * HEIGHT;
/** What is to stay with what carries the piece when that is in its place, to back away from it and come down, m/s. */
const WAY_DOWN = 200;

/** Whether it goes round where the plan stands. */
function onIt(s: PlanState, w: PlanWorld, place: Resolved, orbit: { altitude: number; incl: number }): boolean {
  const body = bodyOf(w, s.body);
  if (body === null || s.landed || place.frame.kind === 'part' || place.frame.body !== s.body) return false;
  const { pe, ap } = apsidesOf(s, body);
  const incl = v3.angle(v3.cross(s.r, s.v), poleOf(w, body, s.tick));
  return Math.abs(pe - orbit.altitude) < HEIGHT && Math.abs(ap - orbit.altitude) < HEIGHT && Math.abs(incl - orbit.incl) < TILT;
}

/**
 * Whether the stage under the craft goes now, on the way up: it has no thrusters to leave the piece with, and what stands on it can fly the
 * rest. At the station it would float about for ever; from here it crosses that height once a round.
 */
function sheds(s: PlanState, caps: Capabilities, w: PlanWorld, altitude: number): boolean {
  const body = bodyOf(w, s.body);
  const [first, ...stages] = s.stages;
  if (body === null || s.landed || first === undefined || first.lit || stages.length === 0 || caps.next === undefined || weakest(s, caps) > 0) return false;
  const { pe, ap } = apsidesOf(s, body);
  if (Math.abs(ap - altitude) > HEIGHT || pe > altitude - HEIGHT) return false;
  const kg = s.kg - first.left - first.dry;
  const [low, high] = [body.radius + pe, body.radius + ap];
  const push = Math.sqrt(body.mu / high) * (1 - Math.sqrt((2 * low) / (low + high)));
  return weakest({ kg }, caps.next) > 0 && dvLeft({ kg, stages }) > 2 * push + WAY_DOWN;
}

type Orbit = NonNullable<NonNullable<Resolved['slot']>['orbit']>;

/** To the orbit where the first piece stands; null: it is there. What it carries stays on it on the way. */
function toOrbit(s: PlanState, caps: Capabilities, w: PlanWorld, load: string, place: Resolved, orbit: Orbit, began: number): LegDraft | No | null {
  if (onIt(s, w, place, orbit) && s.stages[0]?.lit !== true) {
    if (s.tick !== began || began - w.liveTick <= 120) return null;
    return leg('home', "Going back to everybody's time", "Go back to everybody's time", { entry: { frame: s.frame, engines: 'off' }, exit: { frame: s.frame }, clock: { warp: false, until: w.liveTick } });
  }
  const { altitude, incl } = orbit;
  if (sheds(s, caps, w, altitude)) return leg('configure', 'Leaving the stage behind', 'Leave the stage behind', { primitive: 'powered', params: { stage: true }, entry: { frame: s.frame, engines: 'off' }, exit: { frame: s.frame, engines: 'off' } });
  if (place.frame.kind === 'part') return { no: 'Nothing is built at that place.' };
  const way = climb(ORBIT, s.dockedTo === load ? asOne(s) : s, caps, w, { kind: 'orbit', body: place.frame.body, pe: altitude, ap: altitude, plane: { incl }, within: WITHIN }, began);
  return way === 'done' ? { no: `Its orbit is too far from the one of the plan, at ${metres(altitude)}.` } : way;
}

/** Of the pieces that come to the first one, so many before this one. */
const laterThan = (nth: number | undefined): number | null => (nth === undefined ? null : Math.max(0, nth - 1));

/** A piece whose port another one brings: near the station, or as long as there is none in the orbit of the plan, it waits for that. */
function awaits(s: PlanState, caps: Capabilities, w: PlanWorld, load: string, at: Extract<PlaceRef, { kind: 'slot' }>, { wait, nth }: { wait: string; nth?: number }, began: number): LegDraft | No | 'done' {
  const awaited = `"${wait}"`;
  let stands = w.resolve({ ...at, slot: wait }, s.tick);
  while (stands !== null && 'wait' in stands) stands = w.resolve({ ...at, slot: stands.wait }, s.tick);
  const slot = stands?.slot;
  if (stands === null || !slot) return { no: 'That place is not there any more.' };
  if (slot.dock !== null) return waitBehind(s, caps, w, { host: slot.dock.host.craft, nth: laterThan(nth) ?? 0, awaited }, began);
  if (slot.orbit === null) return { no: 'The plan does not say where that is to stand.' };
  const way = toOrbit(s, caps, w, load, stands, slot.orbit, began);
  if (way !== null) return way;
  if (s.tick !== began) return 'done';
  return leg('wait-for', `Waiting for ${awaited}`, `Wait for ${awaited}`, { params: { rests: true }, entry: { frame: s.frame, engines: 'off' }, exit: { frame: s.frame }, clock: { warp: false, until: s.tick + SELDOM * TICKS_PER_SECOND } });
}

export const SLOT: Ladder<GoalOf<'place'>> = [
  (s, caps, w, goal, began) => {
    const load = craftOf(goal.craft, s);
    if ('no' in load) return load;
    const place = w.resolve(goal.slot, s.tick);
    if (place === null) return { no: 'That place is not there any more.' };
    // (In a plan that begins on the ground the load is still under its fairing, and joined to what carries it all the same.)
    const isWith = load.id === s.craft || s.dockedTo === load.id || w.craft(load.id, s.tick)?.ports.some((p) => p.peer?.craft === s.craft) === true;
    if ('wait' in place) return !isWith ? { no: 'The load is not on this craft.' } : goal.slot.kind === 'slot' ? awaits(s, caps, w, load.id, goal.slot, place, began) : null;
    const { slot } = place;
    if (slot === undefined || goal.slot.kind !== 'slot' || place.frame.kind === 'part') return { no: 'Nothing is built at that place.' };
    if (slot.by === load.id || s.configuration[FILLED]) return 'done';
    if (slot.by !== null) return { no: 'Another craft stands there already.' };
    if (slot.dock !== null) {
      const { host, own } = slot.dock;
      const isIn = s.tick !== began && s.dockedTo === host.craft;
      if (isIn) return 'done';
      if (!isWith) return { no: 'The load is not on this craft.', instead: { kind: 'dock', with: { kind: 'craft', craft: load.id } } };
      return meet(laterThan(slot.nth), s, caps, w, { kind: 'dock', with: { kind: 'port', key: host }, own: { craft: load.id, part: own } }, began);
    }
    if (slot.orbit === null) return { no: 'The plan does not say where that is to stand.' };
    if (!isWith) return { no: 'The load is not on this craft.' };
    const way = toOrbit(s, caps, w, load.id, place, slot.orbit, began);
    if (way !== null) return way;
    const fill: Configuring = { fill: { settlement: goal.slot.settlement, slot: goal.slot.slot, craft: load.id } };
    return leg('configure', 'Taking its place', 'Take its place', { params: { ...fill }, entry: { frame: s.frame, engines: 'off' }, exit: { frame: s.frame } });
  },
];

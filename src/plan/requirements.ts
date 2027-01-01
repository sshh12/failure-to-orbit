/** WHAT MUST BE SO BEFORE ANYTHING IS RECKONED: whole sentences, all of them at once, each about this craft and this goal. Empty: go on and plan. */
import type { BodyId } from '@/core/contracts/defs';
import type { Capabilities, CraftRef, Goal, PlaceRef, PlanState, PlanWorld, Resolved } from '@/core/contracts/plan';
import { facesFit } from '@/core/defs/sockets';
import { v3 } from '@/core/math/vec3';
import { apsidesOf, bodyAt, bodyOf, floorOf, hasGround, isAwaited, nameOf } from './body';
import { list, metres } from './say';
import { combinations, dvLeft, letGo } from './state';
import type { GoalOf } from './ladder/rung';

/** Slower than this a craft in the air is past what burns it, m/s. */
const SLOW_IN_AIR = 1000;

/** The craft a goal names, or why nobody can say yet which one it is. */
export function craftOf(ref: CraftRef, s: PlanState): { id: string } | { no: string } {
  if (typeof ref !== 'string') return { no: 'any' in ref ? 'It is not settled yet which vehicle carries the load.' : 'The load has not been launched yet.' };
  if (ref === 'mine') return { id: s.craft };
  return ref.startsWith('@') ? { no: 'The craft it waits for has not been launched yet.' } : { id: ref };
}

const GONE = 'That craft is not there any more.';
const NO_PLACE = 'That place is not there any more.';

/** A craft that must be somewhere: null when it is. */
function missing(ref: CraftRef, s: PlanState, w: PlanWorld): string | null {
  const craft = craftOf(ref, s);
  if ('no' in craft) return craft.no;
  return craft.id === s.craft || w.craft(craft.id, s.tick) !== null ? null : GONE;
}

const any = (caps: Capabilities, has: (c: Capabilities) => unknown): boolean => [...combinations(caps)].some(has);

/** What it does when it moves, for a craft that cannot be planned with. */
const DOES: Partial<Record<Capabilities['kind'], string>> = { aircraft: 'this aircraft flies', ground: 'this vehicle drives', sea: 'this ship sails' };

/** Null when it can move by itself in some way. */
function stuck(caps: Capabilities): string | null {
  if (any(caps, (c) => c.space ?? c.air ?? c.ground ?? c.sea)) return null;
  const does = DOES[caps.kind];
  return does ? `Nobody has measured how ${does}.` : 'It has no engine.';
}

/** Null when it can leave the ground of its body for good. */
function bound(caps: Capabilities, s: PlanState, w: PlanWorld): string | null {
  if (any(caps, (c) => c.space)) return null;
  if (caps.air) return 'This craft cannot leave the air.';
  return caps.sea ? 'This ship cannot leave the water.' : `This vehicle cannot leave the ground of ${nameOf(w, s.body)}.`;
}

/** Null when an engine of its own has something to burn, or none is needed where it is. */
const dry = (s: PlanState): string | null => (s.landed && dvLeft(letGo(s)) <= 0 ? 'Its engines have nothing to burn.' : null);

function orbitNeeds(goal: GoalOf<'orbit'>, s: PlanState, w: PlanWorld): (string | null)[] {
  const body = bodyOf(w, goal.body);
  if (body === null) return ['Nobody here knows that body.'];
  const { name } = body.def;
  const floor = floorOf(body.def);
  const furthest = body.soiRadius === null ? Infinity : body.soiRadius - body.radius;
  return [
    goal.pe > goal.ap ? 'The low point of that orbit is above its high point.' : null,
    goal.pe < floor ? `That orbit is too low: around ${name} it must stay above ${metres(floor)}.` : null,
    goal.ap > furthest ? `That orbit is too high: ${name} holds nothing beyond ${metres(furthest)}.` : null,
    typeof goal.plane === 'object' && 'of' in goal.plane ? missing(goal.plane.of, s, w) : null,
  ];
}

const lengthOf = (axis: Resolved['p'][]): number => axis.reduce((sum, p, i) => (i === 0 ? 0 : sum + v3.dist(p, axis[i - 1]!)), 0);

/** On wings: is what it lands on long enough? A wire stops what has a hook. */
function runwayNeeds(at: PlaceRef, s: PlanState, air: NonNullable<Capabilities['air']>, w: PlanWorld): string | null {
  const place = w.resolve(at, s.tick);
  if (place === null || 'wait' in place || place.strip?.role !== 'landing' || (place.moving && air.hook)) return null;
  const length = lengthOf(place.strip.axis);
  return length < air.land ? `The runway is ${metres(length)}, this craft needs ${metres(air.land)}.` : null;
}

/** From space down to ground: what stops the fall. */
function landingNeeds(body: BodyId, s: PlanState, caps: Capabilities, w: PlanWorld): (string | null)[] {
  const info = bodyOf(w, body);
  if (info === null) return [];
  const { atmosphere, name } = info.def;
  if (atmosphere === null) return [any(caps, (c) => c.space?.legs) ? null : 'No landing legs.'];
  // (What has come down for good is judged by where it stands.)
  if (s.landed && s.body === body && dvLeft(letGo(s)) <= 0) return [];
  const pastFire = s.body === body && !s.landed && v3.len(s.v) < SLOW_IN_AIR && apsidesOf(s, info).pe < floorOf(info.def);
  return [
    any(caps, (c) => c.space?.legs ?? c.space?.chutes) ? null : 'No landing legs and no parachutes.',
    pastFire || any(caps, (c) => c.space?.shield) ? null : `No heat shield: the air of ${name} would burn it.`,
  ];
}

function reachNeeds(goal: GoalOf<'reach'>, s: PlanState, caps: Capabilities, w: PlanWorld): (string | null)[] {
  const on = goal.at.kind === 'craft' ? goal.at.craft : goal.at.kind === 'port' ? goal.at.key.craft : null;
  const body = bodyAt(w, goal.at, s.tick);
  // (What a town is built of is no craft that is out, and has its place all the same.)
  const gone = on === null || body !== null ? null : missing(on, s, w);
  if (gone !== null) return [gone];
  // (What is still to come is waited for: its ladder says how.)
  if (body === null) return [isAwaited(w, goal.at, s.tick) ? null : NO_PLACE];
  const info = bodyOf(w, body);
  if (info === null) return ['Nobody here knows that body.'];
  if (!hasGround(info.def)) return [`${info.def.name} has no ground.`];
  const here = body === s.body;
  if (caps.air && here) return [runwayNeeds(goal.at, s, caps.air, w)];
  if (!any(caps, (c) => c.space)) return [here ? null : bound(caps, s, w)];
  if (caps.ground || caps.sea) return [];
  return [goal.arrive === 'stop' ? null : 'It cannot stay over a place on the ground; it can land there.', ...landingNeeds(body, s, caps, w)];
}

const types = (classes: readonly string[]): string => `type ${list([...new Set(classes.map((c) => c.split('-')[0]!.toUpperCase()))].sort())}`;

function dockNeeds(goal: GoalOf<'dock'>, s: PlanState, caps: Capabilities, w: PlanWorld): (string | null)[] {
  const { with: at, own } = goal;
  const all = [...combinations(caps)].flatMap((c) => c.ports);
  const bearer = own ? craftOf(own.craft, s) : null;
  // (A port of what it carries is that craft's to show.)
  const shown = bearer !== null && 'id' in bearer && bearer.id !== s.craft ? (w.craft(bearer.id, s.tick)?.ports ?? []) : all;
  const mine = own ? shown.filter((p) => p.key.part === own.part) : all;
  const noPort = mine.length > 0 ? null : all.length > 0 ? 'That port is not free.' : 'It has no docking port.';
  if (at.kind !== 'port' && at.kind !== 'craft') return [noPort, w.resolve(at, s.tick) === null ? NO_PLACE : null];
  const ref = at.kind === 'port' ? at.key.craft : at.craft;
  const gone = missing(ref, s, w);
  if (gone !== null) return [noPort, gone];
  const host = craftOf(ref, s);
  if ('no' in host || host.id === s.craft) return [noPort, 'A craft cannot dock with itself.'];
  if (host.id === s.dockedTo) return [];
  const theirs = w.craft(host.id, s.tick)!.ports.filter((p) => at.kind === 'craft' || p.key.part === at.key.part);
  if (theirs.length === 0) return [noPort, at.kind === 'port' ? 'That port is not there any more.' : 'It has no docking port to come to.'];
  const fits = mine.some((p) => theirs.some((t) => facesFit(t, p)));
  return [noPort, noPort === null && !fits ? `No port that fits: it has ${types(theirs.map((t) => t.cls))}, this craft has ${types(mine.map((p) => p.cls))}.` : null];
}

function pumpNeeds(goal: GoalOf<'pump'>, s: PlanState, w: PlanWorld): (string | null)[] {
  const from = craftOf(goal.from, s);
  const to = craftOf(goal.to, s);
  const ends = [from, to].map((c) => ('id' in c ? c.id : null));
  return [
    missing(goal.from, s, w),
    missing(goal.to, s, w),
    ends[0] !== null && ends[0] === ends[1] ? 'It cannot be pumped into the tank it comes from.' : null,
    ends.includes(null) || ends.includes(s.craft) ? null : 'This craft is at neither end of the hose.',
    goal.kg !== 'full' && !(goal.kg > 0) ? 'There is nothing to pump.' : null,
  ];
}

function needs(goal: Goal, s: PlanState, caps: Capabilities, w: PlanWorld): (string | null)[] {
  if (goal.kind === 'hold' || goal.kind === 'home' || goal.kind === 'undock') return [];
  if (goal.kind === 'pump') return pumpNeeds(goal, s, w);
  const cannotMove = stuck(caps);
  if (cannotMove !== null) return [cannotMove];
  switch (goal.kind) {
    case 'orbit':
      return [bound(caps, s, w), ...orbitNeeds(goal, s, w), dry(s)];
    case 'reach':
      return reachNeeds(goal, s, caps, w);
    case 'meet': {
      const other = craftOf(goal.with, s);
      return ['id' in other && other.id === s.craft ? 'A craft cannot meet itself.' : missing(goal.with, s, w)];
    }
    case 'dock':
      return dockNeeds(goal, s, caps, w);
    case 'load':
      return [any(caps, (c) => c.latches.length > 0) ? null : 'Nothing on it can hold a load.', missing(goal.craft, s, w)];
    case 'place':
      return [missing(goal.craft, s, w), w.resolve(goal.slot, s.tick) === null ? NO_PLACE : null];
    case 'dispose':
      return [any(caps, (c) => c.space) ? null : 'It cannot take itself away: scrap it where it stands.'];
  }
}

export const cannot = (goal: Goal, s: PlanState, caps: Capabilities, w: PlanWorld): string[] => [...new Set(needs(goal, s, caps, w).filter((x) => x !== null))];

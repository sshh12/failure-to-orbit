/**
 * ON WINGS: off a runway or a catapult, through the air to a place, round and round it, and down on a runway or a deck. What it flies it
 * can also fly home from: whoever has not enough in the tanks for the way and some more is told so before they go, and is offered the
 * runway that is nearest.
 */
import type { Capabilities, Goal, PlaceRef, PlanState, PlanWorld } from '@/core/contracts/plan';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import { dirToLatLon } from '@/core/geo/cubeSphere';
import { clamp } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { BodySystem } from '@/sim/bodies';
import { stripsOfSite } from '@/sim/world/strips';
import { between, burnt, corridor, cruiseHeight, fuelOf, inSpace, type Over, overGround, towards, turnRadius, turnsOf, type Wings } from '../laws/air';
import { atGate, inFunnel, isOn, lieOn, linedUp, mouthOf, strips, wayTo, type Lie, type Way } from '../laws/funnel';
import type { Cruising } from '../legs/cruise';
import type { Down } from '../legs/final';
import { kilograms, metres, span } from '../say';
import { leg, type GoalOf, type Ladder, type LegDraft, type No } from './rung';

type Reach = GoalOf<'reach'>;
type At = { s: PlanState; caps: Capabilities; air: Wings; w: PlanWorld; own: Over; fuel: string | null; began: number };

/** Above the ground of a place it is flown over and round, m, where nobody has said how high. */
const OVER = 600;
/** It circles this much faster than its stall. */
const LOITERS = 2;
/** It is over a place when it is this near, m. */
const PASSES = 1000;
/** With nothing in its tanks that could run out, it stays for a day at the most, s. */
const LONGEST = 86400;
/** What is to be left in the tanks: so many s in a cruise, and a second way in. */
const SPARE = 1200 + 300;
/** It is offered a runway when the way there takes less than this share of the one it has asked for. */
const NEARER = 0.7;
/** Of the run a take-off takes, what a runway must have ahead. */
const RUN = 1.3;
/** A craft stands still over the strip, m/s. */
const STILL = 1;
/** Of a ship, against what stands on her deck. */
const BIGGER = 4;
/** A strip is looked over in steps of so many m; while somebody is on it, it is waited for so long at a time, s. */
const LOOKS = 300;
const WAITS = 90;
/** Ground that reaches this much into the way down is none the map is sure of, m. */
const UNSURE = 30;

// ------------------------------------------------------------------------------------------------ ways

/** s and kg to a place so far away, by a craft that stands on the ground or flies, and with the way down to a strip. */
function takes({ air, s, own }: At, distance: number, down: boolean): { seconds: number; kg: number } {
  const way = distance / air.cruise + (s.landed ? 60 : 0);
  const seconds = way + (down ? mouthOf(air) / air.approach + 60 : 0);
  const kg = burnt(air, s.kg, (s.landed ? 3 : 1) * 60, Math.max(0, cruiseHeight(air, distance) - own.height)) + burnt(air, s.kg, seconds + (down ? mouthOf(air) / air.approach : 0));
  return { seconds, kg };
}

const has = ({ s, fuel }: At): number => (fuel === null ? Infinity : (s.resources[fuel] ?? 0));

interface Field {
  at: PlaceRef;
  way: Way;
  lie: Lie;
  away: number;
}

/** The runways of a body that are long enough, from both ends, the nearest to `from` first and of its two ends the one a craft from there comes in straighter at. */
function fields({ air, w, s, own }: At, from: Vec3): Field[] {
  const system = w.system as BodySystem;
  const { def, radius } = system.body(s.body);
  const all = Object.values(system.defs.sites).flatMap((site) => (site.bodyId !== s.body ? [] : stripsOfSite(def, site).filter((x) => x.way === 'runway').map(({ id }) => ({ site: site.id, id }))));
  return all
    .flatMap(({ site, id }) => {
      const ends = (['start', 'end'] as const).flatMap((end): Field[] => {
        const at: PlaceRef = { kind: 'strip', site, id, from: end };
        const way = wayTo(at, s.tick, w);
        if (way === null || way.length < air.land) return [];
        const lie = lieOn(way, own, strips(way, s.tick));
        return [{ at, way, lie, away: 0 }];
      });
      const away = Math.min(...ends.map(({ lie }) => between(from, lie.aim, radius)));
      const straight = ({ lie }: Field): number => v3.dot(towards(from, lie.aim), lie.along);
      return ends.sort((a, b) => straight(b) - straight(a)).map((x) => ({ ...x, away }));
    })
    .sort((a, b) => a.away - b.away);
}

const nearest = (at: At, from: Vec3): Field | null => fields(at, from)[0] ?? null;

/** Those it gets to with what it has. (Out at sea there may be none.) */
const within = (at: At, from: Vec3): Field[] => fields(at, from).filter(({ away }) => at.fuel === null || (away / at.air.cruise + mouthOf(at.air) / at.air.approach) * at.air.burn < has(at));

/** Null when there is enough in the tanks to go so far and then to a runway, or down on a strip; else why not. */
function enough(at: At, distance: number, beyond: Vec3 | null): No | null {
  if (at.fuel === null || at.s.tick !== at.began) return null;
  const { own, air } = at;
  // (Where no runway is near enough now, none is asked of the place it goes to.)
  const back = beyond === null || within(at, own.p).length === 0 ? null : nearest(at, beyond);
  const way = takes(at, distance, beyond === null);
  const kg = way.kg + (back ? back.away / air.cruise * air.burn + burnt(air, 0, mouthOf(air) / air.approach) : 0);
  const have = has(at);
  const short = kg + air.burn * SPARE - have;
  if (short <= 0) return null;
  const home = at.s.landed ? null : nearest(at, own.p);
  const there = home && takes(at, home.away, true).kg;
  // (Whoever has less than is wise and nowhere nearer to go gets there or nowhere.)
  if (have >= kg && (home === null || there! > NEARER * kg) && beyond === null) return null;
  return {
    no: `It has ${kilograms(have)} of fuel; the way ${back === null ? 'there' : 'there and back'} takes ${kilograms(kg)}, and some must be left.`,
    ...(home !== null && there! <= have ? { instead: { kind: 'reach', at: home.at, arrive: 'stop' } satisfies Goal } : {}),
  };
}

// ------------------------------------------------------------------------------------------------ legs

const flying = (s: PlanState): { frame: { kind: 'body'; body: string } } => ({ frame: { kind: 'body', body: s.body } });
const STICKS = ['power', 'attitude'];

function through(at: At, to: Pick<Cruising, 'way' | 'to' | 'circle'> & { height?: number; speed?: number }, where: PlaceRef | null, end: Vec3, words: [now: string, next: string], until: number | null = null): LegDraft {
  const { s, w, air, own, fuel } = at;
  const turns = turnsOf(w, s.body, s.tick);
  const away = between(own.p, end, turns.radius);
  const over = corridor(w, s.body, turns.radius, own.p, end);
  const ground = Math.max(...over.tops);
  const params: Cruising = { turns, air, over, fuel, way: to.way, to: to.to, circle: to.circle, speed: to.speed ?? air.cruise, height: to.height ?? Math.min(0.9 * air.ceiling, ground + cruiseHeight(air, away)) };
  return leg('cruise', ...words, { at: where, needs: STICKS, params: { ...params }, entry: { ...flying(s), landed: false }, exit: flying(s), clock: { warp: false, until } });
}

/** Round and round a place, `height` m over the ground there. */
function circle(at: At, middle: Vec3, height: number, asked: number | undefined, until: number | null, words: [string, string]): LegDraft {
  const { s, w, air, fuel } = at;
  const { radius } = turnsOf(w, s.body, s.tick);
  const speed = clamp(asked ?? 0, Math.min(LOITERS * air.stall, air.cruise), air.cruise);
  const round = turnRadius(speed);
  const ground = highest(at, middle, round);
  const end = Math.min(until ?? Infinity, fuel === null ? s.tick + LONGEST * TICKS_PER_SECOND : Infinity);
  return through(at, { way: null, to: null, circle: { p: v3.toTuple(middle), radius: round, least: least(at, middle) }, speed, height: ground + height }, null, v3.scale(v3.normalize(middle), radius), words, Number.isFinite(end) ? end : null);
}

/** The highest ground within so many m of a place, m over the reference radius. */
function highest({ w, s }: At, middle: Vec3, round: number): number {
  const up = v3.normalize(middle);
  const { radius } = turnsOf(w, s.body, s.tick);
  const [a, b] = [v3.anyOrthogonal(up), v3.cross(up, v3.anyOrthogonal(up))];
  const places = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => dirToLatLon(v3.normalize(v3.addScaled(v3.addScaled(up, a, (Math.cos((i * Math.PI) / 4) * round) / radius), b, (Math.sin((i * Math.PI) / 4) * round) / radius))));
  places.push(dirToLatLon(up));
  w.expect?.(s.body, places);
  return Math.max(0, ...places.map(({ lat, lon }) => w.ground(s.body, lat, lon)?.height ?? 0));
}

/** What is to be left in the tanks of whoever circles somewhere: the way from there to the nearest runway, and what is spare. */
function least(at: At, middle: Vec3): number {
  const { air } = at;
  const home = at.fuel === null ? null : within(at, middle)[0];
  return air.burn * (SPARE + (home ? home.away / air.cruise + (2 * mouthOf(air)) / air.approach : 0));
}

/** It has no more than that, by where on its circle it happens to be, s: it goes down. */
const ABOUT = 60;
const isLow = (at: At, middle: Vec3): boolean => (at.fuel === null ? at.s.tick - at.began >= LONGEST * TICKS_PER_SECOND : has(at) <= least(at, middle) + at.air.burn * ABOUT);

// ------------------------------------------------------------------------------------------------ off the ground

/** From where it stands into the air: along the runway it looks along, or off the catapult it stands at. */
function off(at: At): LegDraft | No {
  const { s, w, air, own, fuel, caps } = at;
  const system = w.system as BodySystem;
  const body = system.body(s.body);
  const entry = { ...flying(s), landed: true };
  let stands = false;
  for (const site of Object.values(system.defs.sites)) {
    if (site.bodyId !== s.body) continue;
    for (const { id, way: kind } of stripsOfSite(body.def, site)) {
      if (kind !== 'runway') continue;
      for (const from of ['start', 'end'] as const) {
        const ref: PlaceRef = { kind: 'strip', site: site.id, id, from };
        const way = wayTo(ref, s.tick, w);
        const lie = way && lieOn(way, own, strips(way, s.tick));
        if (way === null || lie === null || !isOn(lie, way)) continue;
        stands = true;
        if (linedUp(s, way, lie) && lie.ahead >= RUN * air.takeoff) {
          return leg('takeoff', 'Taking off', 'Take off', { at: ref, needs: STICKS, params: { way, air, fuel }, entry, exit: flying(s) });
        }
      }
    }
  }
  const metresAhead = metres(Math.ceil((RUN * air.takeoff) / 50) * 50);
  if (stands) return { no: `Turn it along the runway, with ${metresAhead} ahead of it.` };
  const ship = w.near(s);
  const seen = ship === null ? null : w.craft(ship, s.tick);
  if (ship !== null && seen !== null && air.launchBar && seen.radius > BIGGER * caps.size.radius) {
    return leg('catapult', 'Taking off by catapult', 'Take off by catapult', { at: { kind: 'craft', craft: ship }, needs: STICKS, params: { turns: turnsOf(w, s.body, s.tick), air, fuel }, entry, exit: flying(s) });
  }
  return { no: air.launchBar ? 'It has to stand on a runway or on a catapult first: taxi it there.' : 'It has to stand on a runway first: taxi it there.' };
}

// ------------------------------------------------------------------------------------------------ down again

/** Somebody else who is on a runway; a deck keeps its own order. */
function isTaken({ s, w, own }: At, way: Way, lie: Lie): boolean {
  if (way.frame.kind !== 'body') return false;
  const near = new Set<string>();
  for (let m = 0; m <= way.length; m += LOOKS) {
    const p = v3.addScaled(v3.fromTuple(way.near), lie.along, m);
    const id = w.near({ ...s, ...inSpace(way.turns, s.tick, p, v3.zero()) });
    if (id !== null) near.add(id);
  }
  return [...near].some((id) => {
    const other = w.craft(id, s.tick);
    if (other === null) return false;
    return isOn(lieOn(way, { ...own, p: overGround(way.turns, { tick: s.tick, r: other.r, v: other.v }).p }, strips(way, s.tick)), way);
  });
}

/** Hills that stand in the way down. */
function isBarred({ w, s }: At, way: Way, lie: Lie, air: Wings): boolean {
  const { radius } = way.turns;
  const out = mouthOf(air);
  const from = v3.addScaled(lie.aim, lie.along, -out);
  const { tops } = corridor(w, s.body, radius, from, lie.aim, 0);
  const strip = v3.len(lie.aim) - radius;
  return tops.some((top, i) => top > strip + (out * (1 - i / tops.length)) * Math.tan(way.glide) + UNSURE);
}

/** Down on a strip, from anywhere in the air; done once it stands there. */
function down(at: At, ref: PlaceRef, way: Way): LegDraft | No | 'done' {
  const { s, air, own, caps, fuel, began } = at;
  const lie = lieOn(way, own, strips(way, s.tick, (id) => at.w.craft(id, s.tick)));
  const hook = way.frame.kind === 'part' && caps.air!.hook;
  const what = way.frame.kind === 'part' ? 'deck' : 'runway';
  const params: Down = { way, air, hook, fuel };
  const more = { at: ref, needs: ['attitude'], params: { ...params }, entry: flying(s) };
  const touch = (): LegDraft => leg('touch', `Landing on the ${what}`, `Land on the ${what}`, { ...more, exit: { ...flying(s), landed: true } });
  if (s.landed) {
    if (!isOn(lie, way)) return off(at);
    return lie.speed < STILL ? 'done' : touch();
  }
  const ready = own.speed < 1.3 * air.approach;
  const [mouth, gate] = [inFunnel(lie, own.speed, air), ready && atGate(lie, way)];
  if ((mouth || gate) && s.tick === began && isTaken(at, way, lie)) {
    const middle = v3.addScaled(lie.aim, lie.side, 2 * turnRadius(LOITERS * air.stall));
    return circle(at, middle, OVER, undefined, s.tick + WAITS * TICKS_PER_SECOND, [`Somebody is on the ${what}: it waits above`, `Wait until the ${what} is free`]);
  }
  if (gate) return touch();
  if (mouth) return leg('final', `Coming down to the ${what}`, `Come down to the ${what}`, { ...more, exit: flying(s) });
  if (s.tick === began && isBarred(at, way, lie, air)) return { no: 'There are hills in the way down to it from that side.' };
  const away = metres(between(own.p, lie.aim, way.turns.radius));
  return through(at, { way, to: null, circle: null }, ref, lie.aim, [`Flying to the ${what}`, `Fly to the ${what}, ${away}`]);
}

/** Down on the nearest runway: what is left when it cannot stay up. */
function home(at: At): LegDraft | No | 'done' {
  const { s, own, air } = at;
  const all = s.landed ? fields(at, own.p) : within(at, own.p);
  // (What stands somewhere can be left there; what still rolls along a runway is stopped first.)
  if (s.landed) {
    const on = all.find(({ way, lie }) => isOn(lie, way) && linedUp(s, way, lie));
    return on ? down(at, on.at, on.way) : 'done';
  }
  // (On its way down to one it goes on, whatever lies nearer.)
  const to = all.find(({ way, lie }) => inFunnel(lie, own.speed, air) || atGate(lie, way)) ?? all[0];
  if (to !== undefined) return down(at, to.at, to.way);
  // (As long as it stays up it does what it was told to; then it is for whoever flies it to say where it goes.)
  return s.tick === at.began ? { no: 'There is no runway that it could still get to.' } : 'done';
}

// ------------------------------------------------------------------------------------------------ goals

function reach(at: At, goal: Reach): LegDraft | No | 'done' {
  const { s, w, air, own, began } = at;
  const turns = turnsOf(w, s.body, s.tick);
  if (goal.arrive === 'stop') {
    const way = wayTo(goal.at, s.tick, w);
    if (way === null) {
      const to = s.landed ? null : nearest(at, own.p);
      return { no: 'It can only come down on a runway or on a deck to land on.', ...(to && { instead: { kind: 'reach', at: to.at, arrive: 'stop' } satisfies Goal }) };
    }
    const lie = lieOn(way, own, strips(way, s.tick));
    return (s.landed && isOn(lie, way) ? null : enough(at, between(own.p, lie.aim, turns.radius), null)) ?? down(at, goal.at, way);
  }
  const place = w.resolve(goal.at, s.tick);
  if (place === null || 'wait' in place || place.frame.kind !== 'body') return { no: 'That place is not under the same sky.' };
  const height = goal.height ?? OVER;
  const away = between(own.p, place.p, turns.radius);
  if (goal.arrive === 'pass' && !s.landed && away < 1.1 * PASSES) return 'done';
  const speed = Math.min(LOITERS * air.stall, air.cruise);
  const near = goal.arrive === 'pass' ? PASSES : 3 * turnRadius(speed);
  if (goal.arrive === 'hold' && isLow(at, place.p)) return s.landed && s.tick === began ? { no: 'Its tanks are down to what the way back takes.' } : home(at);
  const lacks = away < near ? null : enough(at, away, place.p);
  if (lacks !== null) return lacks;
  if (s.landed) return off(at);
  if (away > 1.1 * near) {
    const ground = highest(at, place.p, 100);
    return through(at, { way: null, to: { p: v3.toTuple(place.p), near }, circle: null, height: Math.max(ground + height, 0), ...(goal.speed !== undefined && { speed: clamp(goal.speed, speed, air.cruise) }) }, goal.at, place.p, ['Flying there', `Fly there, ${metres(away)}`]);
  }
  return circle(at, place.p, height, goal.speed, null, ['Circling over the place', 'Circle over the place']);
}

function hold(at: At, goal: GoalOf<'hold'>): LegDraft | No | 'done' {
  const { s, own, began, w } = at;
  const until = goal.seconds === null ? null : began + Math.round(goal.seconds * TICKS_PER_SECOND);
  if (until !== null && s.tick >= until) return 'done';
  if (s.landed || isLow(at, own.p)) return home(at);
  const { radius } = turnsOf(w, s.body, s.tick);
  const middle = v3.addScaled(own.p, v3.normalize(v3.cross(own.v, own.up)), turnRadius(LOITERS * at.air.stall));
  const over = Math.max(OVER, own.height - highest(at, middle, 1000));
  const words: [string, string] = until === null ? ['Circling here', 'Circle here until its fuel runs low'] : ['Circling here', `Circle here for ${span((until - s.tick) / TICKS_PER_SECOND)}`];
  return circle(at, v3.scale(v3.normalize(middle), radius), over, undefined, until, words);
}

/** On wings: off the ground, there, and down on a runway or a deck. */
export const AIR: Ladder = [
  (s, caps, w, goal, began) => {
    const { air } = caps;
    if (air === null) return null;
    const at: At = { s, caps, air, w, own: overGround(turnsOf(w, s.body, s.tick), s), fuel: fuelOf(w, caps.vehicle), began };
    if (goal.kind === 'reach') return reach(at, goal);
    if (goal.kind === 'hold') return hold(at, goal);
    return { no: 'On its wings it can fly somewhere, circle and land, and nothing else.' };
  },
];

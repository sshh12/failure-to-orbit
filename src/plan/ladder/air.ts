/**
 * ON WINGS: off a runway or a catapult, through the air to a place, round and round it, and down on a runway or a deck. What it flies it
 * can also fly home from: whoever has not enough in the tanks for the way and some more is told so before they go, and is offered the
 * runway that is nearest.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import type { CraftId } from '@/core/contracts/ids';
import type { Capabilities, Goal, PlaceRef, PlanState, PlanWorld } from '@/core/contracts/plan';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import { dirToLatLon } from '@/core/geo/cubeSphere';
import { clamp } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { BodySystem } from '@/sim/bodies';
import { stripsOfSite, stripsOfVehicle } from '@/sim/world/strips';
import { between, BURNS, burnt, corridor, cruiseHeight, fuelOf, onWheels, type Over, overGround, towards, turnRadius, turnsOf, type Wings } from '../laws/air';
import { atGate, clearAhead, inFunnel, isOn, lieOn, linedUp, mouthOf, onStrip, reachOf, strips, wayTo, type Lie, type Way } from '../laws/funnel';
import type { Cruising } from '../legs/cruise';
import type { Down } from '../legs/final';
import { kilograms, metres, span } from '../say';
import { leg, type GoalOf, type Ladder, type LegDraft, type No } from './rung';

type Reach = GoalOf<'reach'>;
type At = { s: PlanState; caps: Capabilities; air: Wings; w: PlanWorld; own: Over; fuel: string | null; began: number };

/** Above the ground of a place it is flown over and round, m, where nobody has said how high; no lower than this, and no nearer to its ceiling than this share of it. */
const OVER = 600;
const LOWEST = 100;
const OF_CEILING = 0.9;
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
/** Of a ship, against what stands on her deck; and nobody aboard is further from her middle than this, m. */
const BIGGER = 4;
const ABOARD = 1000;
/** While somebody is on a strip, it is waited for so long at a time, s: in the air, and on the ground. */
const WAITS = 90;
const LOOKS = 5;
/** It goes elsewhere while it still has this much more than the way there takes, s of a cruise; with less than this left the card says so. */
const ELSEWHERE = 300;
const SHORT = 600;
/** Ships so far round it are looked at for a deck, m; and everybody near a strip that is no further than this. */
const SHIPS = 60e3;
const ABOUT_STRIPS = 25e3;
/** Whoever is no further than this from a strip may be on it by the time another one is, m. */
const COMES = 12e3;
/** s of the way down that are not on the glide path: the touch, and the roll. */
const ROLLS = 30;
/** Ground that reaches this much into the way down is none the map is sure of, m. */
const UNSURE = 30;

// ------------------------------------------------------------------------------------------------ ways

/** s and kg to a place so far away, by a craft that stands on the ground or flies, no lower than `over` m, and with the way down to a strip. */
function takes({ air, s, own }: At, distance: number, down: boolean, over = 0): { seconds: number; kg: number } {
  const way = distance / air.cruise + (s.landed ? 60 : 0);
  const seconds = way + (down ? mouthOf(air) / air.approach + 60 : 0);
  const kg = burnt(air, s.kg, (s.landed ? 3 : 1) * 60, Math.max(0, over - own.height, cruiseHeight(air, distance) - own.height)) + burnt(air, s.kg, seconds + (down ? mouthOf(air) / air.approach : 0));
  return { seconds, kg };
}

const has = ({ s, fuel }: At): number => (fuel === null ? Infinity : (s.resources[fuel] ?? 0));

/** In the funnel over a strip, or already past its mouth and low: what it needs from here is to come down. */
const comesDown = ({ s, own, air }: At, way: Way, lie: Lie): { mouth: boolean; gate: boolean } =>
  s.landed ? { mouth: false, gate: false } : { mouth: inFunnel(lie, own.speed, air), gate: own.speed < 1.3 * air.approach && atGate(lie, way) };
const isComing = (at: At, way: Way, lie: Lie): boolean => Object.values(comesDown(at, way, lie)).some(Boolean);

/** kg from where it is to where it stands on a strip: what is left of the way down, or the way there first. */
const landing = (at: At, way: Way, lie: Lie): number =>
  isComing(at, way, lie) ? burnt(at.air, 0, BURNS.down * (Math.max(0, lie.left) / at.air.approach + ROLLS)) : takes(at, between(at.own.p, lie.aim, way.turns.radius), true).kg;

interface Field {
  at: PlaceRef;
  way: Way;
  lie: Lie;
  away: number;
}

const decks = new WeakMap<DefLibrary, readonly string[]>();
/** What decks to land on are called, whatever has one. */
function decksOf(defs: DefLibrary): readonly string[] {
  let ids = decks.get(defs);
  if (ids === undefined) decks.set(defs, (ids = [...new Set(Object.keys(defs.vehicles).flatMap((v) => stripsOfVehicle(defs, v).filter((x) => x.role === 'landing').map((x) => x.id)))]));
  return ids;
}

const isLong = ({ length, frame }: Way, { hook, land }: Wings): boolean => length >= land || (hook && frame.kind === 'part');

/** What it can come down on: the runways of a body and the decks of ships about it. The nearest to `from` first, and of a runway's two ends the one a craft from there comes in straighter at. */
function fields({ air, w, s, own, began }: At, from: Vec3): Field[] {
  const system = w.system as BodySystem;
  const { def, radius } = system.body(s.body);
  const runways = Object.values(system.defs.sites).flatMap((site) => (site.bodyId !== s.body ? [] : stripsOfSite(def, site).filter((x) => x.way === 'runway').map(({ id }) => (['start', 'end'] as const).map((end): PlaceRef => ({ kind: 'strip', site: site.id, id, from: end })))));
  const ships = w.around(s.craft, began, SHIPS).flatMap(({ craft }) => decksOf(system.defs).map((drive): PlaceRef[] => [{ kind: 'craft', craft, drive }]));
  return [...runways, ...ships]
    .flatMap((refs) => {
      const ends = refs.flatMap((at): Field[] => {
        const way = wayTo(at, s.tick, w);
        return way === null || !isLong(way, air) ? [] : [{ at, way, lie: lieOn(way, own, strips(way, s.tick)), away: 0 }];
      });
      const away = Math.min(...ends.map(({ lie }) => between(from, lie.aim, radius)));
      const straight = ({ lie }: Field): number => v3.dot(towards(from, lie.aim), lie.along);
      return ends.sort((a, b) => straight(b) - straight(a)).map((x) => ({ ...x, away }));
    })
    .sort((a, b) => a.away - b.away);
}

const nearest = (at: At, from: Vec3): Field | null => fields(at, from)[0] ?? null;

/** Those it gets to with what it has. (Out at sea there may be none.) */
const within = (at: At, from: Vec3): Field[] =>
  fields(at, from).filter(({ away, way, lie }) => at.fuel === null || (away / at.air.cruise + mouthOf(at.air) / at.air.approach) * at.air.burn < has(at) || (from === at.own.p && isComing(at, way, lie)));

const lacks = (have: number, kg: number, way: string): string => `It has ${kilograms(have)} of fuel; the way ${way} takes ${kilograms(kg)}, and some must be left.`;

/** A strip nobody is on, the nearest first. */
const firstFree = (at: At, of: Field[]): Field | undefined => of.find((x) => !isTaken(at, x.way));

/** Null when there is enough in the tanks to go so far at no less than `over` m, and then to a runway; else why not. */
function enough(at: At, distance: number, beyond: Vec3, over: number): No | null {
  if (at.fuel === null || at.s.tick !== at.began) return null;
  const { own, air } = at;
  // (Where no runway is near enough now, none is asked of the place it goes to.)
  const back = within(at, own.p).length === 0 ? null : nearest(at, beyond);
  const kg = takes(at, distance, false, over).kg + (back ? (back.away / air.cruise) * air.burn + burnt(air, 0, mouthOf(air) / air.approach) : 0);
  const have = has(at);
  if (have >= kg + air.burn * SPARE) return null;
  const home = at.s.landed ? null : (firstFree(at, fields(at, own.p)) ?? null);
  return { no: lacks(have, kg, back === null ? 'there' : 'there and back'), ...(home !== null && landing(at, home.way, home.lie) <= have && { instead: { kind: 'reach', at: home.at, arrive: 'stop' } satisfies Goal }) };
}

/**
 * Whether what is in the tanks brings it down on a strip: null, a warning, or why it does not go. On the ground it has to have some to
 * spare. In the air somebody has to fly it: it is refused a strip only where it can come down much nearer, or cannot get there at all.
 */
function enoughFor(at: At, way: Way, lie: Lie): No | string | null {
  const { s, own, air } = at;
  if (at.fuel === null || s.tick !== at.began) return null;
  const [have, kg] = [has(at), landing(at, way, lie)];
  const dry = `It may run dry on the way: it has ${kilograms(have)} of fuel, and the way takes up to ${kilograms(kg)}.`;
  if (isComing(at, way, lie)) return have < kg ? dry : null;
  if (have >= kg + air.burn * SPARE) return null;
  const home = s.landed ? null : (firstFree(at, fields(at, own.p)) ?? null);
  const there = home === null ? Infinity : landing(at, home.way, home.lie);
  const glides = air.glide * Math.max(0, own.height + way.turns.radius - v3.len(lie.aim));
  const reaches = (Math.max(0, between(own.p, lie.aim, way.turns.radius) - glides) / air.cruise) * air.burn < have;
  if (!s.landed && reaches && (there > have || there > NEARER * kg)) return have < kg ? dry : 'There will be little fuel left when it is down.';
  return { no: lacks(have, kg, 'there'), ...(home !== null && there <= have && { instead: { kind: 'reach', at: home.at, arrive: 'stop' } satisfies Goal }) };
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
  const params: Cruising = { turns, air, over, fuel, way: to.way, to: to.to, circle: to.circle, speed: to.speed ?? air.cruise, height: to.height ?? Math.min(OF_CEILING * air.ceiling, ground + cruiseHeight(air, away)) };
  return leg('cruise', ...words, { at: where, needs: STICKS, params: { ...params }, entry: { ...flying(s), landed: false }, exit: flying(s), clock: { warp: false, until } });
}

/** Round and round a place, `height` m over the ground there, until a tick or until no more than `keeps` kg are left. */
function circle(at: At, middle: Vec3, height: number, asked: number | undefined, until: number | null, words: [string, string], keeps = least(at, middle)): LegDraft {
  const { s, w, air, fuel } = at;
  const { radius } = turnsOf(w, s.body, s.tick);
  const speed = clamp(asked ?? 0, Math.min(LOITERS * air.stall, air.cruise), air.cruise);
  const round = turnRadius(speed);
  const ground = highest(at, middle, round);
  const end = Math.min(until ?? Infinity, fuel === null ? s.tick + LONGEST * TICKS_PER_SECOND : Infinity);
  return through(at, { way: null, to: null, circle: { p: v3.toTuple(middle), radius: round, least: keeps }, speed, height: ground + height }, null, v3.scale(v3.normalize(middle), radius), words, Number.isFinite(end) ? end : null);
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
  const { s, w, air, own, fuel, caps, began } = at;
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
          const others = about(at, way);
          if (s.tick === began && clearAhead(way, lie, s.tick, others.map((x) => w.craft(x, s.tick))) < Infinity) {
            return leg('wait-for', 'Somebody is on the runway: it waits', 'Wait until the runway is free', { at: ref, entry, exit: entry, clock: { warp: false, until: s.tick + LOOKS * TICKS_PER_SECOND } });
          }
          return leg('takeoff', 'Taking off', 'Take off', { at: ref, needs: STICKS, params: { way, air, fuel, others }, entry, exit: flying(s) });
        }
      }
    }
  }
  const metresAhead = metres(Math.ceil((RUN * air.takeoff) / 50) * 50);
  if (stands) return { no: `Turn it along the runway, with ${metresAhead} ahead of it.` };
  // (Others may stand beside it, nearer than the middle of the ship.)
  const ship = !air.launchBar ? undefined : w.around(s.craft, began, ABOARD).map(({ craft }) => craft).find((id) => {
    const seen = w.craft(id, s.tick);
    return seen !== null && seen.radius > BIGGER * caps.size.radius && v3.dist(seen.r, s.r) < seen.radius;
  });
  if (ship !== undefined) {
    return leg('catapult', 'Taking off by catapult', 'Take off by catapult', { at: { kind: 'craft', craft: ship }, needs: STICKS, params: { turns: turnsOf(w, s.body, s.tick), air, fuel }, entry, exit: flying(s) });
  }
  return { no: air.launchBar ? 'It has to stand on a runway or on a catapult first: taxi it there.' : 'It has to stand on a runway first: taxi it there.' };
}

// ------------------------------------------------------------------------------------------------ down again

/** Everybody who may come on to a strip while this one is at it: those who are near it now. */
function about({ s, w, began }: At, way: Way): CraftId[] {
  const own = w.craft(s.craft, began);
  const reach = way.on !== null ? (w.craft(way.on.craft, began)?.radius ?? 0) : own === null ? Infinity : reachOf(way, overGround(way.turns, { ...own, tick: began }).p);
  return reach > ABOUT_STRIPS ? [] : w.around(way.on?.craft ?? s.craft, began, reach + COMES).flatMap(({ craft }) => (craft === s.craft || s.loads.includes(craft) ? [] : [craft]));
}

const isTaken = (at: At, way: Way): boolean => about(at, way).some((id) => onStrip(way, at.s.tick, at.w.craft(id, at.s.tick)) !== null);

/** Above a strip somebody is on. Before its tanks are too low for that it is told to go to another one. */
function waits(at: At, way: Way, lie: Lie, what: string): LegDraft | No {
  const { s, air } = at;
  const lasts = (kg: number): boolean => has(at) > kg + air.burn * (WAITS + ELSEWHERE);
  const free = at.fuel === null ? undefined : firstFree(at, within(at, at.own.p));
  if (free !== undefined && !lasts(landing(at, free.way, free.lie))) {
    return { no: `Somebody is on the ${what}, and it has not the fuel to wait any longer.`, instead: { kind: 'reach', at: free.at, arrive: 'stop' } };
  }
  const left = has(at) / air.burn;
  const middle = v3.addScaled(lie.aim, lie.side, 2 * turnRadius(LOITERS * air.stall));
  const now = `Somebody is on the ${what}: it waits above${left < SHORT ? `, with fuel for ${span(left)}` : ''}`;
  return circle(at, middle, OVER, undefined, s.tick + WAITS * TICKS_PER_SECOND, [now, `Wait until the ${what} is free`], 0);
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
  const params: Down = { way, air, hook, fuel, others: about(at, way) };
  const more = { at: ref, needs: ['attitude'], params: { ...params }, entry: flying(s) };
  const touch = (): LegDraft => leg('touch', `Landing on the ${what}`, `Land on the ${what}`, { ...more, exit: { ...flying(s), landed: true } });
  if (s.landed) {
    if (!isOn(lie, way)) return off(at);
    return lie.speed < STILL ? 'done' : touch();
  }
  const { mouth, gate } = comesDown(at, way, lie);
  const away = between(own.p, lie.aim, way.turns.radius);
  if (s.tick === began && away < 2 * mouthOf(air) && isTaken(at, way)) return waits(at, way, lie, what);
  if (gate) return touch();
  if (mouth) return leg('final', `Coming down to the ${what}`, `Come down to the ${what}`, { ...more, exit: flying(s) });
  if (s.tick === began && isBarred(at, way, lie, air)) return { no: 'There are hills in the way down to it from that side.' };
  return through(at, { way, to: null, circle: null }, ref, lie.aim, [`Flying to the ${what}`, `Fly to the ${what}, ${metres(away)}`]);
}

/** Down on the nearest strip: what is left when it cannot stay up. */
function home(at: At): LegDraft | No | 'done' {
  const { s, own } = at;
  const all = s.landed ? fields(at, own.p) : within(at, own.p);
  // (What stands somewhere can be left there; what still rolls along a runway is stopped first.)
  if (s.landed) {
    const on = all.find(({ way, lie }) => isOn(lie, way) && linedUp(s, way, lie));
    return on ? down(at, on.at, on.way) : 'done';
  }
  // (On its way down to one it goes on, whatever lies nearer; where somebody stands only if there is no other.)
  const free = s.tick === at.began ? all.filter(({ way }) => !isTaken(at, way)) : all;
  const to = free.find(({ way, lie }) => isComing(at, way, lie)) ?? free[0] ?? all[0];
  if (to !== undefined) return down(at, to.at, to.way);
  // (As long as it stays up it does what it was told to; then it is for whoever flies it to say where it goes.)
  return s.tick === at.began ? { no: 'There is no runway that it could still get to.' } : 'done';
}

// ------------------------------------------------------------------------------------------------ goals

/** Why nobody flies over a place at that height; null: it can. */
function unflown({ air }: At, goal: Reach, height: number, ground: number): No | null {
  const top = OF_CEILING * air.ceiling - ground;
  if (height >= LOWEST && height <= top) return null;
  if (height < LOWEST && top >= LOWEST) return { no: `That is too low: it flies at least ${metres(LOWEST)} above the ground.`, instead: { ...goal, height: LOWEST } };
  if (top < LOWEST) return { no: 'The ground there is higher than it can fly.' };
  const step = top < 1e4 ? 100 : 1000;
  const most = Math.max(LOWEST, Math.floor(top / step) * step);
  return { no: `It cannot fly that high: at most ${metres(most)} above the ground there.`, instead: { ...goal, height: most } };
}

function reach(at: At, goal: Reach): LegDraft | No | 'done' {
  const { s, w, air, own, began } = at;
  const turns = turnsOf(w, s.body, s.tick);
  if (goal.arrive === 'stop') {
    const way = wayTo(goal.at, s.tick, w);
    if (way === null) {
      const to = s.landed ? null : nearest(at, own.p);
      return { no: 'It can only come down on a runway or on a deck to land on.', ...(to && { instead: { kind: 'reach', at: to.at, arrive: 'stop' } satisfies Goal }) };
    }
    if (!isLong(way, air)) return { no: `It is too short to land on: this aircraft needs ${metres(air.land)}.` };
    const lie = lieOn(way, own, strips(way, s.tick));
    const fuel = s.landed && isOn(lie, way) ? null : enoughFor(at, way, lie);
    if (fuel !== null && typeof fuel !== 'string') return fuel;
    const next = down(at, goal.at, way);
    return fuel === null || next === 'done' || 'no' in next ? next : { ...next, warn: fuel };
  }
  const place = w.resolve(goal.at, s.tick);
  if (place === null || 'wait' in place || place.frame.kind !== 'body') return { no: 'That place is not under the same sky.' };
  const height = goal.height ?? OVER;
  const away = between(own.p, place.p, turns.radius);
  if (goal.arrive === 'pass' && !s.landed && away < 1.1 * PASSES) return 'done';
  const speed = Math.min(LOITERS * air.stall, air.cruise);
  const near = goal.arrive === 'pass' ? PASSES : 3 * turnRadius(speed);
  if (goal.arrive === 'hold' && isLow(at, place.p)) return s.landed && s.tick === began ? { no: 'Its tanks are down to what the way back takes.' } : home(at);
  const ground = highest(at, place.p, goal.arrive === 'pass' ? PASSES : turnRadius(speed));
  const no = s.tick !== began ? null : (unflown(at, goal, height, ground) ?? (away < near ? null : enough(at, away, place.p, ground + height)));
  if (no !== null) return no;
  if (s.landed) return off(at);
  if (away > 1.1 * near) {
    return through(at, { way: null, to: { p: v3.toTuple(place.p), near }, circle: null, height: ground + height, ...(goal.speed !== undefined && { speed: clamp(goal.speed, speed, air.cruise) }) }, goal.at, place.p, ['Flying there', `Fly there, ${metres(away)}`]);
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
  (state, caps, w, goal, began) => {
    const { air } = caps;
    if (air === null) return null;
    // (One that still rolls is no more in the air than one that stands.)
    const s = onWheels(state) ? { ...state, landed: true } : state;
    const at: At = { s, caps, air, w, own: overGround(turnsOf(w, s.body, s.tick), s), fuel: fuelOf(w, caps.vehicle), began };
    if (goal.kind === 'reach') return reach(at, goal);
    if (goal.kind === 'hold') return hold(at, goal);
    return { no: 'On its wings it can fly somewhere, circle and land, and nothing else.' };
  },
];

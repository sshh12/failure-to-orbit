/**
 * DOWN TO A PLACE THROUGH AIR, on a shield and under canopies: one push out of the orbit, made when the way down from there ends at the
 * place; what is behind the shield is dropped; and the rest is steered by the lift of the shield alone. What falls comes down somewhere
 * whatever anybody plans: from there on every plan leads to the ground, as near to the place as it can.
 */
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { Capabilities, PlaceRef, PlanState, PlanWorld } from '@/core/contracts/plan';
import { dirToLatLon, latLonToDir } from '@/core/geo/cubeSphere';
import { quat } from '@/core/math/quat';
import { clamp, DEG, wrapPi, wrapTwoPi } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { BodyInfo, BodySystem } from '@/sim/bodies';
import { makeOrbit, nextRadiusCrossing, propagate, type Orbit } from '@/sim/orbit';
import { apsidesOf, bodyAt, bodyOf, floorOf, inOrbit, lowOf } from '../body';
import { inTime } from '../laws/burn';
import { aimAt, airIn, fall, flowAt, type Air, type AirOn, type Aimed, type Glide } from '../laws/entry';
import { toBurn } from '../legs/burn';
import type { Hanging } from '../legs/chutes';
import { coastTo } from '../legs/coast';
import type { Falling } from '../legs/entry';
import { metres, span, speed } from '../say';
import { combinations, dvLeft } from '../state';
import { cannotPush, ORBIT } from './orbit';
import { INBOUND, reachOf, ROUTE } from './route';
import { climb, leg, type GoalOf, type Ladder, type LegDraft, type No, type Rung } from './rung';
import { UNDOCK } from './stay';

type Reach = GoalOf<'reach'>;

/** Whoever comes down on canopies is there within this, m. */
const THERE = 30e3;
/** A way down that ends further from the place than this is worth another round, m. */
const ASTRAY = 25e3;

/** Bank a way down is planned with, as its cosine: from there it can still be made as much longer as shorter. And what a crew bears on it, g. */
const PLANNED = 0.5;
const BEARS = 8;
/** So far beside its path a craft still comes for nothing, rad. */
const BESIDE = 0.6 * DEG;
/** An hour of waiting is worth this much, m/s; so far ahead it looks for a pass, s; what the tanks do not hold counts as this much dearer, m/s. */
const PATIENCE = 2;
const HORIZON = 30 * 86400;
const DEAR = 1e4;
/** Places of an orbit that a push is looked for at, at the least and the most, and s between two of them on a long one. */
const PLACES = [36, 240] as const;
const APART = 1800;
/** An orbit with no more than this between its low and its high point is round, m. */
const ROUND = 100e3;
/** How well a push is brought to where it belongs, rad, and in how many steps at most. */
const EXACT = 0.05 * DEG;
const NEARLY = 0.5 * DEG;
const TRIES = 8;

/** What is behind the shield goes so long before the air, s, and the craft is turned shield ahead so long before it. */
const DROPS = 900;
const TURNS = 90;
/** A coast shorter than this is not worth a leg of its own, s. */
const SHORT = 60;
/** So near below the top of the air what climbs is as good as out of it, m. */
const EDGE = 5e3;
/** With so long left before the air it can go up again, s, and with so much in its tanks over what takes it up, m/s. */
const ROOM = 300;
const DOWN = 160;

/** Air at the ground of a body with much of it, kg/m^3: what the sink of a craft is stated for. */
const DENSE = 1.225;

const systemOf = (w: PlanWorld): BodySystem => w.system as BodySystem;
const secondsOf = (s: PlanState): number => s.tick / TICKS_PER_SECOND;

// ------------------------------------------------------------------------------------------------ the place and the craft

interface Site {
  /** Unit vector to it, axes of the body, and the ground there, m over the reference radius. */
  dir: Vec3;
  height: number;
}

function siteOf(at: PlaceRef, s: PlanState, w: PlanWorld, body: BodyInfo): Site | No {
  let dir: Vec3;
  if (at.kind === 'point') dir = latLonToDir(at.lat, at.lon);
  else {
    const place = w.resolve(at, s.tick);
    if (place === null) return { no: 'Nobody can say where that is.' };
    if ('wait' in place) return { no: 'Nobody can say where that is yet.' };
    dir = v3.normalize(place.frame.kind === 'body' ? place.p : quat.rotateInv(systemOf(w).orientation(body.id, secondsOf(s)), place.p));
  }
  return { dir, height: heightAt(w, body, dir) };
}

/** The ground or the sea there, m over the reference radius. */
function heightAt(w: PlanWorld, body: BodyInfo, dir: Vec3): number {
  const { lat, lon } = dirToLatLon(dir);
  return Math.max(w.ground(body.id, lat, lon)?.height ?? 0, body.def.ocean?.seaLevel ?? -Infinity);
}

const under = (s: PlanState, w: PlanWorld, body: BodyInfo): Vec3 => quat.rotateInv(systemOf(w).orientation(body.id, secondsOf(s)), v3.normalize(s.r));

const airOn = (body: BodyInfo): AirOn => ({ atmosphere: body.def.atmosphere!, mu: body.mu, radius: body.radius, spin: v3.toTuple(body.spin) });
const airs = new WeakMap<BodyInfo, Air>();
function airOf(body: BodyInfo): Air {
  const air = airs.get(body) ?? airIn(airOn(body));
  airs.set(body, air);
  return air;
}

/** The craft as it goes through the air: what is left of it once its shield is bare. */
interface Faller {
  glide: Glide;
  kg: number;
  /** m over the reference radius at which its first canopy opens. */
  down: number;
}

function fallerOf(s: PlanState, caps: Capabilities, site: Site): Faller | null {
  for (const { space } of combinations(caps)) {
    if (!space?.glide || !space.chutes) continue;
    const bare = space.glide === caps.space?.glide;
    const { under: opens = 0 } = space.chutes.opens[0] ?? {};
    return { glide: space.glide, kg: bare ? s.kg : space.glide.kg, down: Math.max(site.height, Number.isFinite(opens) ? opens : 0) };
  }
  return null;
}

/** m/s at the ground there under all canopies. */
const sinkAt = (sink: number, air: Air, height: number): number => sink * Math.sqrt(DENSE / Math.max(1e-9, air.at(height).density));

// ------------------------------------------------------------------------------------------------ where a fall leads

const orbitOf = (s: PlanState, body: BodyInfo): Orbit => makeOrbit(body.id, body.mu, s.r, s.v, secondsOf(s));

/** When a falling craft comes into the air; now, when it is in it and is not on its way out. */
function entersAt(own: Orbit, air: Air, now: number): number | null {
  const { r, v } = propagate(own, now);
  const top = air.radius + air.top;
  const leaves = v3.dot(r, v) > 0 && v3.len(r) > top - EDGE;
  return v3.len(r) <= top && !leaves ? now : nextRadiusCrossing(own, top, -1, now);
}

interface Lands extends Aimed {
  enters: number;
  wind: Vec3;
}

/** How near to the place a fall can be brought to its end. Null: it does not come into the air. */
function lands(s: PlanState, w: PlanWorld, body: BodyInfo, site: Site, craft: Faller): Lands | null {
  const air = airOf(body);
  const own = orbitOf(s, body);
  const enters = entersAt(own, air, secondsOf(s));
  if (enters === null) return null;
  const { r, v } = propagate(own, enters);
  const to = quat.rotate(systemOf(w).orientation(body.id, enters), site.dir);
  return { ...aimAt(air, craft.glide, craft.kg, r, v, to, 1, craft.down), enters, wind: flowAt(air, r, v).wind };
}

// ------------------------------------------------------------------------------------------------ out of an orbit

interface Leaving {
  ut: number;
  dv: Vec3;
  /** What it costs, m/s, waiting among it. */
  costs: number;
}

/** Speed at `r` onto a path in the plane of `normal` with its low point at `low`, as fast up or down as `v`. Null: `r` lies lower. */
function toward(mu: number, r: Vec3, v: Vec3, normal: Vec3, low: number): Vec3 | null {
  const d = v3.len(r);
  const up = v3.scale(r, 1 / d);
  const climbs = v3.dot(v, up);
  const level2 = (climbs * climbs + 2 * mu * (1 / low - 1 / d)) / ((d / low) ** 2 - 1);
  return d > low && level2 > 0 ? v3.addScaled(v3.scale(up, climbs), v3.cross(normal, up), Math.sqrt(level2)) : null;
}

/** The way down after a push at one place of the orbit: rad from there to where it lands, and s. */
interface Down {
  ut: number;
  dv: number;
  arc: number;
  lasts: number;
}

/** The cheapest pass of the place, and the push that leads down to it. Null: no push it can still make leads there. `past`: the place its orbit comes nearest to. */
function leaving(s: PlanState, caps: Capabilities, w: PlanWorld, body: BodyInfo, site: Site, craft: Faller): { best: Leaving | null; past: Vec3 | null } {
  const air = airOf(body);
  const own = orbitOf(s, body);
  const { W } = own.conic;
  const { mu } = body;
  const period = own.period!;
  const now = secondsOf(s);
  const low = body.radius + body.def.entry!.periapsis;
  const at = (ut: number): Vec3 => quat.rotate(systemOf(w).orientation(body.id, ut), site.dir);
  const can = inTime(s, caps, w);
  const spare = dvLeft(s) + (caps.space?.rcsExhaust ?? 0) * Math.log(s.kg / Math.max(1, s.kg - (caps.space?.rcsKg ?? 0)));
  const { glide, kg, down } = craft;

  /** After the push onto the plane of `normal` at `ut`. */
  const goes = (ut: number, normal: Vec3): (Down & { push: Vec3; r: Vec3; ends: Vec3 }) | null => {
    const { r, v } = propagate(own, ut);
    const to = toward(mu, r, v, normal, low);
    if (to === null) return null;
    const path = makeOrbit(body.id, mu, r, to, ut);
    const enters = nextRadiusCrossing(path, air.radius + air.top, -1, ut);
    if (enters === null) return null;
    const top = propagate(path, enters);
    const way = fall(air, glide, kg, top.r, top.v, { up: PLANNED, side: 1, to: null }, down);
    if (way.end !== 'down' || way.g > BEARS) return null;
    const push = v3.sub(to, v);
    return { ut, dv: v3.len(push), push, r, ends: way.r, arc: angleOn(r, way.r, normal), lasts: enters - ut + way.t };
  };
  /** The plane from `r` over the place as it lies at `ut`, no further turned from its own than it has to be. */
  const planeOver = (r: Vec3, ut: number): { normal: Vec3; place: Vec3 } => {
    const place = at(ut);
    const off = Math.asin(clamp(v3.dot(place, W), -1, 1));
    const rest = Math.sign(off) * Math.max(0, Math.abs(off) - BESIDE);
    const near = v3.addScaled(v3.scale(v3.normalize(v3.reject(place, W)), Math.cos(rest)), W, Math.sin(rest));
    const across = v3.cross(r, near);
    const n = v3.len(across) * Math.sign(v3.dot(across, W));
    return { normal: Math.abs(n) > 1e-6 * v3.len(r) && rest !== 0 ? v3.scale(across, 1 / n) : W, place: near };
  };

  // What becomes of a push at each place of its orbit is the same in every round. (The places are the orbit's own, or whoever asks again
  // when it is there would not find the same way.)
  const count = clamp(Math.ceil(period / APART), PLACES[0], PLACES[1]);
  const apart = period / count;
  const first = own.conic.tPeriapsis + apart * Math.floor((now - own.conic.tPeriapsis) / apart);
  const round = Array.from({ length: count }, (_, i) => goes(first + i * apart, W));
  /** How much too far the way down leads, rad: made at the place `down` is of, `k` rounds later. */
  const over = (way: Down & { r: Vec3 }, k: number): number => {
    const { normal, place } = planeOver(way.r, way.ut + k * period + way.lasts);
    return wrapPi(way.arc - angleOn(way.r, place, normal));
  };
  let best: Leaving | null = null;
  let [beside, past]: [number, Vec3 | null] = [Infinity, null];
  for (let k = 0; k * period < HORIZON && PATIENCE * ((k * period) / 3600) < (best?.costs ?? Infinity); k++) {
    let last = round[0] ? { way: round[0], off: over(round[0], k) } : null;
    for (let i = 1; i <= count; i++) {
      const way = i < count ? round[i]! : round[0] && { ...round[0], ut: round[0].ut + period };
      const next = way ? { way, off: over(way, k) } : null;
      const from = last;
      last = next;
      if (from === null || next === null || from.off * next.off > 0 || Math.abs(from.off - next.off) > 1) continue;
      // Between the two there is one that leads there.
      let [low, high] = [
        { ut: from.way.ut + k * period, off: from.off },
        { ut: next.way.ut + k * period, off: next.off },
      ];
      let lasts = (from.way.lasts + next.way.lasts) / 2;
      let found: ReturnType<typeof goes> = null;
      for (let j = 0; j < TRIES; j++) {
        // (Half way every other time: a bent curve holds one end for ever.)
        const ut = j % 3 === 2 ? (low.ut + high.ut) / 2 : low.ut - (low.off * (high.ut - low.ut)) / (high.off - low.off || 1);
        const { r } = propagate(own, ut);
        const { normal, place } = planeOver(r, ut + lasts);
        const tried = goes(ut, normal);
        if (tried === null) break;
        lasts = tried.lasts;
        const off = wrapPi(tried.arc - angleOn(r, place, normal));
        found = Math.abs(off) < NEARLY ? tried : null;
        if (Math.abs(off) < EXACT) break;
        if (off * low.off > 0) low = { ut, off };
        else high = { ut, off };
      }
      if (found === null) continue;
      const lies = at(found.ut + found.lasts);
      const aside = Math.abs(v3.dot(lies, W));
      if (aside < beside) [beside, past] = [aside, quat.rotateInv(systemOf(w).orientation(body.id, found.ut + found.lasts), v3.normalize(v3.reject(lies, W)))];
      const costs = found.dv + (PATIENCE * (found.ut - now)) / 3600 + (found.dv > spare ? DEAR : 0);
      if (costs < (best?.costs ?? Infinity) && can(found.ut, found.push)) best = { ut: found.ut, dv: found.push, costs };
    }
  }
  return { best: best !== null && best.costs < DEAR ? best : null, past };
}

/** rad from one direction to another, the way round that a craft in the plane of `normal` goes. */
const angleOn = (from: Vec3, to: Vec3, normal: Vec3): number => wrapTwoPi(Math.atan2(v3.dot(v3.cross(from, to), normal), v3.dot(from, to)));

// ------------------------------------------------------------------------------------------------ the rungs

/** Whether a plan began with a craft that falls, and whether it began on a way in with no orbit to wait in: it comes down somewhere, however far that is from the place. */
const falls = new WeakMap<Reach, { began: number; falls: boolean; comes: boolean }>();

const begins: Rung<Reach> = (s, _caps, w, goal, began) => {
  const body = bodyOf(w, s.body)!;
  if (s.tick === began) {
    const falling = !s.landed && body.def.atmosphere !== null && apsidesOf(s, body).pe < floorOf(body.def);
    falls.set(goal, { began, falls: falling, comes: falling || (!s.landed && !stays(s, w, body)) });
  }
  return null;
};

/** On the ground: it is there, or it goes up and comes down again. */
const landed: Rung<Reach> = (s, caps, w, goal, began) => {
  if (!s.landed || bodyAt(w, goal.at, s.tick) !== s.body) return null;
  const body = bodyOf(w, s.body)!;
  const site = siteOf(goal.at, s, w, body);
  if ('no' in site) return site;
  const away = v3.angle(under(s, w, body), site.dir) * body.radius;
  if (away <= THERE || (s.tick !== began && falls.get(goal)?.comes === true)) return 'done';
  if (s.tick !== began) return { no: `The nearest it comes down from here is ${metres(away)} from there.` };
  if (dvLeft(s) < Math.sqrt(body.mu / body.radius)) return { no: `It stands ${metres(away)} from there and cannot fly that far.` };
  const low = lowOf(body.def);
  const up = climb(ORBIT, s, caps, w, { kind: 'orbit', body: body.id, pe: low, ap: low, plane: 'any' }, began);
  return up === 'done' ? null : up;
};

const noWayThrough = (body: BodyInfo): No => ({ no: `Nobody knows a way down through the air of ${body.def.name} yet.` });

/** What nobody comes down through, said before it leaves. A craft that falls already has no choice. */
const barred: Rung<Reach> = (s, caps, w, goal) => {
  if (falls.get(goal)?.falls === true) return null;
  const to = bodyOf(w, bodyAt(w, goal.at, s.tick) ?? s.body)!;
  const site = siteOf(goal.at, s, w, to);
  if ('no' in site) return site;
  const { name } = to.def;
  const faller = fallerOf(s, caps, site);
  if (faller === null) return { no: `Nothing of it could fall through the air of ${name} on a bare shield and open parachutes.` };
  const chutes = [...combinations(caps)].find((c) => c.space?.glide === faller.glide)!.space!.chutes!;
  const sink = sinkAt(chutes.sink, airOf(to), site.height);
  if (sink > chutes.bears) return { no: `The air is too thin there for its parachutes: it would hit the ground at ${speed(sink)} and bears ${speed(chutes.bears)}.` };
  return to.def.entry ? null : noWayThrough(to);
};

/** Off whatever it is joined to, and clear of it where there is time for that. */
const loose: Rung<Reach> = (s, caps, w, _goal, began) => {
  if (s.dockedTo !== null) return leg('configure', 'Undocking', 'Undock', { params: { undock: null, from: s.dockedTo }, entry: { frame: s.frame, engines: 'off' }, exit: { frame: s.frame } });
  if (s.landed || apsidesOf(s, bodyOf(w, s.body)!).pe < floorOf(bodyOf(w, s.body)!.def)) return null;
  const clear = climb(UNDOCK, s, caps, w, { kind: 'undock', own: { craft: s.craft, part: '' } }, began);
  return clear === 'done' ? null : clear;
};

const elsewhere: Rung<Reach> = (s, caps, w, goal, began) => (bodyAt(w, goal.at, s.tick) === s.body ? null : climb(ROUTE, s, caps, w, goal, began));

/** Round this body and no other: it can wait here for as long as it likes. */
const stays = (s: PlanState, w: PlanWorld, body: BodyInfo): boolean => inOrbit(s, body) && body.radius + apsidesOf(s, body).ap < reachOf(systemOf(w), body, secondsOf(s));

/** Out of the orbit it is in, when the way down from there ends at the place. */
const out: Rung<Reach> = (s, caps, w, goal, began) => {
  const body = bodyOf(w, s.body)!;
  if (!stays(s, w, body)) return null;
  if (!body.def.entry) return noWayThrough(body);
  const site = siteOf(goal.at, s, w, body);
  if ('no' in site) return site;
  const { best, past } = leaving(s, caps, w, body, site, fallerOf(s, caps, site)!);
  if (best !== null) {
    const next = toBurn(s, caps, w, { why: 'deorbit', ...best });
    const wait = best.ut - secondsOf(s);
    return next.kind === 'coast' ? { ...next, at: goal.at, say: { now: `Waiting ${span(wait)} for the way down`, next: `Wait ${span(wait)} for the way down` } } : { ...next, at: goal.at };
  }
  // (From a long orbit the way down ends near its low point and nowhere else; from a round one anywhere under it.)
  const { pe, ap } = apsidesOf(s, body);
  if (ap - pe > ROUND) {
    const rounder = climb(ORBIT, s, caps, w, { kind: 'orbit', body: body.id, pe: Math.max(pe, lowOf(body.def)), ap: Math.max(pe, lowOf(body.def)), plane: 'any' }, began);
    if (rounder !== 'done' && !('no' in rounder)) return rounder;
  }
  const no = cannotPush(caps, 'Its orbit does not pass near enough to there, and it has too little left to turn it.');
  return past !== null && s.tick === began ? { ...no, instead: { ...goal, at: { kind: 'point', body: body.id, ...dirToLatLon(past) } } } : no;
};

/** Neither in an orbit to wait in nor on a way in: caught first. */
const caught: Rung<Reach> = (s, caps, w, _goal, began) => {
  const body = bodyOf(w, s.body)!;
  const far = reachOf(systemOf(w), body, secondsOf(s)) - body.radius;
  const { pe, ap } = apsidesOf(s, body);
  if (pe < floorOf(body.def)) return null;
  const next = climb(ORBIT, s, caps, w, { kind: 'orbit', body: body.id, pe: Math.min(pe, far / 2), ap: Math.min(ap, 0.9 * far), plane: 'any' }, began);
  return next === 'done' ? null : next;
};

/** Up again, where a fall leads far beside the place and the tanks hold a second way down. Asked only of the craft as it is now. */
function again(s: PlanState, caps: Capabilities, w: PlanWorld, body: BodyInfo, way: Lands | null): LegDraft | null {
  if (way !== null && (way.enters - secondsOf(s) < ROOM || (way.fall.end === 'down' && way.miss < ASTRAY))) return null;
  const low = lowOf(body.def);
  const { ap } = apsidesOf(s, body);
  if (body.radius + ap > reachOf(systemOf(w), body, secondsOf(s))) return null;
  const next = climb(ORBIT, s, caps, w, { kind: 'orbit', body: body.id, pe: low, ap: Math.max(low, ap), plane: 'any' }, s.tick);
  if (next === 'done' || 'no' in next) return null;
  const burn = next.kind === 'burn' ? next : null;
  if (burn === null) return next.kind === 'coast' && dvLeft(s) > 2 * DOWN ? next : null;
  return Number(burn.params['dv']) + DOWN < dvLeft(s) ? next : null;
}

/** Down through the air, from wherever it is: what is behind the shield goes, then it is turned, steered and hung under its canopies. */
const down: Rung<Reach> = (s, caps, w, goal, began) => {
  const body = bodyOf(w, s.body)!;
  const site = siteOf(goal.at, s, w, body);
  if ('no' in site) return site;
  const air = airOf(body);
  const now = secondsOf(s);
  const [space, ground] = [{ kind: 'orbit', body: s.body } as const, { kind: 'body', body: s.body } as const];
  const flow = flowAt(air, s.r, s.v);
  const craft = fallerOf(s, caps, site);
  const chutes = caps.space?.chutes ?? [...combinations(caps)].find((c) => c.space?.chutes)?.space?.chutes ?? null;
  const first = chutes?.opens[0];
  const opens = first === undefined || (caps.space?.glide && flow.height <= first.under && flow.mach < first.mach && flow.q < first.q && flow.speed < first.speed);
  if (s.configuration['chutes'] === true || craft === null || opens) {
    if (chutes === null) return { no: 'It has no parachutes.' };
    const here = heightAt(w, body, under(s, w, body));
    const params: Hanging = { air: airOn(body), sink: sinkAt(chutes.sink, air, here), ground: body.radius + here };
    return leg('chutes', 'Coming down under its parachutes', 'Come down under its parachutes', { at: goal.at, params: { ...params }, entry: { frame: space, landed: false }, exit: { frame: ground, landed: true, engines: 'off' } });
  }
  const way = lands(s, w, body, site, craft);
  if (s.tick === began) {
    const up = again(s, caps, w, body, way);
    if (up !== null) return up;
  }
  if (way === null) return { no: 'It does not come down by itself from here, and has nothing left to brake with.' };
  const { enters, miss, fall: ends } = way;
  const beside = miss > THERE || ends.end !== 'down' ? `, ${metres(miss)} from there` : '';
  const drops = caps.space?.glide ? null : enters - DROPS;
  if (drops !== null && drops - now <= SHORT)
    return leg('configure', 'Dropping what is behind the shield', 'Drop what is behind the shield', { primitive: 'powered', params: { stage: true }, entry: { frame: space }, exit: { frame: space, engines: 'off' } });
  // (Thrown out of the air again it is over its high point before it is made ready once more.)
  const flung = flow.height > air.top - EDGE && v3.dot(s.r, s.v) > 0;
  const until = drops ?? Math.max(enters - TURNS, flung ? (now + enters) / 2 : 0);
  if (until - now > (flung ? 0 : SHORT)) {
    const fallen = coastTo(s, w, Math.floor(until * TICKS_PER_SECOND), drops === null ? { axis: craft.glide.into, dir: v3.toTuple(v3.normalize(way.wind)) } : null);
    const wait = span(until - now);
    return { ...fallen, at: goal.at, say: { now: `Falling toward the air, ${wait}${beside}`, next: `Fall for ${wait} toward the air${beside}` } };
  }
  const params: Falling = { to: v3.toTuple(quat.rotate(systemOf(w).orientation(body.id, now), site.dir)), at: s.tick, down: craft.down, air: airOn(body), glide: craft.glide, kg: craft.kg };
  return leg('entry', `Gliding down through the air${beside}`, `Glide down through the air${beside}`, { needs: ['attitude'], at: goal.at, params: { ...params }, entry: { frame: space, landed: false }, exit: { frame: space } });
};

/** For a craft that comes from another body, or falls from far out: its path is kept right until it is near. */
const inbound: Rung<Reach> = (s, caps, w, goal, began) => INBOUND(s, caps, w, goal, began);

export const RETURN: Ladder<Reach> = [begins, landed, barred, loose, elsewhere, out, inbound, caught, down];

/** m/s into the lowest orbit, with what is lost on the way, in times what is missing to its speed. */
const LIFTS = 1.2;

/**
 * Whoever falls toward air without a place to go to comes down where its path leads. Null: that is not its case, or it has enough in its
 * tanks to go up again, or nothing to come down with.
 */
export function comeDownThrough(s: PlanState, caps: Capabilities, w: PlanWorld): LegDraft | null {
  const body = bodyOf(w, s.body)!;
  if (s.landed || body.def.atmosphere === null || apsidesOf(s, body).pe >= floorOf(body.def) || ![...combinations(caps)].some((c) => c.space?.chutes)) return null;
  if (dvLeft(s) > DOWN + LIFTS * Math.abs(Math.sqrt(body.mu / body.radius) - v3.len(s.v))) return null;
  const air = airOf(body);
  const craft = fallerOf(s, caps, { dir: v3.unitX(), height: 0 });
  const now = secondsOf(s);
  const enters = entersAt(orbitOf(s, body), air, now) ?? now;
  const top = propagate(orbitOf(s, body), enters);
  const ends = craft && fall(air, craft.glide, craft.kg, top.r, top.v, { up: PLANNED, side: 1, to: null }, craft.down);
  const ut = enters + (ends?.t ?? 0);
  const at: PlaceRef = { kind: 'point', body: body.id, ...dirToLatLon(quat.rotateInv(systemOf(w).orientation(body.id, ut), v3.normalize(ends?.r ?? s.r))) };
  const next = down(s, caps, w, { kind: 'reach', at, arrive: 'stop' }, NaN);
  return next === null || next === 'done' || 'no' in next ? null : next;
}

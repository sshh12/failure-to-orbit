/**
 * DOWN TO A PLACE ON A BODY WITHOUT AIR, on the engine: into a low orbit, its plane turned until it passes over the place, out of it half
 * a turn before, and down. In the descent it is asked at every look whether the place can still be reached; what cannot goes up again.
 */
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { Capabilities, PlaceRef, PlanState, PlanWorld } from '@/core/contracts/plan';
import { dirToLatLon, latLonToDir } from '@/core/geo/cubeSphere';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { BodyInfo, BodySystem } from '@/sim/bodies';
import { makeOrbit, propagate, timeOfTrueAnomaly } from '@/sim/orbit';
import { apsidesOf, bodyAt, bodyOf, floorOf, lowOf } from '../body';
import { burning, inTime } from '../laws/burn';
import { lookAt, restsIn, stillOff } from '../laws/landing';
import { levelSpeed } from '../laws/meet';
import { ascend, climbTo } from '../legs/ascend';
import { dvDown, lander, landingPush, wayDown, type DownTo, type Spot } from '../legs/brake';
import { toBurn } from '../legs/burn';
import { coastTo } from '../legs/coast';
import { metres, span, speed } from '../say';
import { cannotPush, ORBIT } from './orbit';
import { INBOUND, ROUTE } from './route';
import { climb, leg, type GoalOf, type Ladder, type LegDraft, type No, type Rung } from './rung';
import { UNDOCK } from './stay';

type Reach = GoalOf<'reach'>;

/** It stands at the place within this, m. */
const THERE = 100;
/** A place that is given in a town is taken as it is; one that somebody pointed at is moved to better ground, no further than this, m. */
const RINGS = [25, 50, 100, 150, 200, 300] as const;
const WAYS = ['north', 'north-east', 'east', 'south-east', 'south', 'south-west', 'west', 'north-west'] as const;
/** Ground to stand on: its slope, rad, the share of what the legs bear, and its bumps, m. */
const SLOPE = 8 * DEG;
const SLOPE_SHARE = 0.7;
const ROUGH = 0.3;
/** Room to what stands there, in times both sizes. */
const ROOM = 1.5;

/** The ground is looked at so far before the place, rad. A craft that is nearer comes straight from where it is, also when it has just passed the place by so much; any other along its path. */
const LOOKED_AT = 1;
const PASSED = 0.35;

/** How far beside its path the braking brings a craft for nothing, rad. */
const BESIDE = 1 * DEG;
/** An hour of waiting is worth this much, m/s; so far ahead it looks for a pass, s. */
const PATIENCE = 0.5;
const HORIZON = 30 * 86400;
/** The way down takes about so many times the speed of the lowest orbit; what the tanks do not hold after that counts as this much dearer, m/s. */
const DOWN = 1.12;
const DEAR = 1e4;
/** The plane is turned this much of an orbit before the place is passed, or whole halves before that. */
const TURNED = 0.75;
/** An orbit so many times as high as the low one is still one to come down from. */
const HIGH = 3;
/** The lowest point of the way down is between so many m over the ground there: as much as it falls while it brakes. It is raised where the ground asks for it, so often at most. */
const DIP = [6e3, 15e3] as const;
const DROPS = 0.6;
const RAISED = 4;
/** It begins to brake there at this share of the full thrust. */
const BRAKES = 0.9;
/** The place is asked for until so long after it should stand there, s; and looked at again so long after it was found taken, s. */
const LATER = 600;
const WAITS = 60;

/** The leg begins so long before it has to brake, s; a coast shorter than this is not worth a leg of its own. */
const EARLY = 90;
const SHORT = 60;
/** So low and so slow over the ground, and this near to the place, it only has to be set down, m, m/s and m. */
const OVER = 45;
const DRIFTS = 2;
const BESIDE_IT = 22;
/** Lower than this over the ground no way leads to a place, m: whoever is there and beside it was brought there by a hand, and stays. */
const BROUGHT = 80;
/** What it may have to spare for a way down to be flown, as a share of it. */
const SPARE = 1.03;
/** To rise again and come down once more takes about so many times the speed of a low orbit. */
const TWICE = 2.1;
/** And to rise into one. */
const ONCE = 1.2;
/** Where a falling craft looks for a place to stand: so many times the way it needs to stop, and s to turn round in. */
const STOPS = [1.2, 1.8, 3, 0.8] as const;
const TURNS = 8;

const systemOf = (w: PlanWorld): BodySystem => w.system as BodySystem;
const secondsOf = (s: PlanState): number => s.tick / TICKS_PER_SECOND;

// ------------------------------------------------------------------------------------------------ the place

/** The ground in a direction in the axes of the body, m from the middle; `known`: a map says so. */
type Ground = (dir: Vec3) => { radius: number; slope: number; rough: number; known: boolean };
/** Why a craft cannot stand there; null: it can. */
type Suits = (dir: Vec3) => string | null;

interface Site {
  /** Unit vector to it, axes of the body, and the ground there, m from the middle. */
  dir: Vec3;
  radius: number;
  ground: Ground;
  suits: Suits;
  /** It was given exactly, and is not to be changed for one beside it. */
  exact: boolean;
  /** rad from north; null: any. */
  heading: number | null;
  /** Where it was asked for, and why it is not there. */
  asked: Vec3;
  moved: string | null;
  /** Null: it will do. */
  no: string | null;
  /** Its height is known. */
  known: boolean;
}

/** A plan asks for the same place in every step: it is found once for each. */
const found = new WeakMap<object, { w: PlanWorld; began: number; site: Site | No }>();

function siteOf(at: PlaceRef, s: PlanState, caps: Capabilities, w: PlanWorld, body: BodyInfo, began: number): Site | No {
  const was = found.get(at);
  if (was?.w === w && was.began === began) return was.site;
  const site = findSite(at, s, caps, w, body, began);
  found.set(at, { w, began, site });
  return site;
}

/** The ground as the map has it, set right near a craft that sees how high it really is over it. */
function groundFor(s: PlanState, caps: Capabilities, w: PlanWorld, body: BodyInfo, began: number): Ground {
  const map = (dir: Vec3): ReturnType<PlanWorld['ground']> => {
    const { lat, lon } = dirToLatLon(dir);
    return w.ground(body.id, lat, lon);
  };
  // (What is only expected has seen nothing.)
  const sees = s.tick === began && !s.landed;
  const below = under(s, w, body);
  const real = v3.len(s.r) - s.alt - caps.size.below;
  const off = sees ? real - body.radius - (map(below)?.height ?? 0) : 0;
  return (dir) => {
    const at = map(dir);
    if (at === null) return { radius: sees ? real : body.radius, slope: 0, rough: 0, known: false };
    return { radius: body.radius + at.height + off * stillOff(v3.angle(dir, below) * body.radius), slope: at.slope, rough: at.rough, known: true };
  };
}

function findSite(at: PlaceRef, s: PlanState, caps: Capabilities, w: PlanWorld, body: BodyInfo, began: number): Site | No {
  if (at.kind === 'point') return choose(latLonToDir(at.lat, at.lon), at.heading ?? null, s, caps, w, body, began);
  const place = w.resolve(at, s.tick);
  if (place === null || 'wait' in place) return { no: 'Nobody can say where that is yet.' };
  const craft = place.frame.kind === 'part' ? w.craft(place.frame.craft, s.tick) : null;
  if (place.frame.kind === 'part' && craft === null) return { no: 'Nobody can say where that is.' };
  const p = craft?.r ?? place.p;
  const fixed = place.frame.kind === 'body' ? p : quat.rotateInv(systemOf(w).orientation(body.id, secondsOf(s)), p);
  const dir = v3.normalize(fixed);
  if (at.kind === 'craft' || at.kind === 'port') return choose(dir, null, s, caps, w, body, began);
  const ground = groundFor(s, caps, w, body, began);
  const { radius, known } = ground(dir);
  return { dir, radius: known ? radius : v3.len(fixed), ground, suits: () => null, exact: true, heading: place.heading, asked: dir, moved: null, no: null, known: true };
}

/** The nearest ground to a point that a craft can stand on. */
function choose(asked: Vec3, heading: number | null, s: PlanState, caps: Capabilities, w: PlanWorld, body: BodyInfo, began: number): Site {
  const ground = groundFor(s, caps, w, body, began);
  const stands = lander(s, caps)?.caps ?? caps;
  const steepest = Math.min(SLOPE, SLOPE_SHARE * (stands.space?.legs?.slope ?? SLOPE));
  const turned = systemOf(w).orientation(body.id, secondsOf(s));
  const look = (dir: Vec3): { radius: number; known: boolean; slope: number; no: string | null } => {
    const { radius, slope, rough, known } = ground(dir);
    const r = quat.rotate(turned, v3.scale(dir, radius));
    const id = w.near({ ...s, r });
    const other = id === null ? null : w.craft(id, s.tick);
    const no =
      other !== null && v3.dist(other.r, r) < ROOM * (other.radius + stands.size.radius) ? 'something stands there'
      : slope > steepest ? 'too steep there'
      : rough > ROUGH ? 'the ground is broken there'
      : null;
    return { radius, known, slope, no };
  };
  const first = look(asked);
  const suits: Suits = (dir) => look(dir).no;
  const site = (dir: Vec3, at: typeof first, moved: string | null): Site => ({ dir, radius: at.radius, ground, suits, exact: false, heading, asked, moved, no: at.no, known: at.known });
  if (first.no === null) return site(asked, first, null);
  const pole = v3.unitZ();
  const north = v3.normalize(Math.abs(asked.z) > 0.999999 ? v3.reject(v3.unitX(), asked) : v3.reject(pole, asked));
  const east = v3.cross(north, asked);
  let least: Site | null = null;
  let slope = Infinity;
  for (const ring of RINGS) {
    for (const [i, word] of WAYS.entries()) {
      const angle = (i * Math.PI) / 4;
      const way = v3.addScaled(v3.scale(north, Math.cos(angle)), east, Math.sin(angle));
      const dir = v3.normalize(v3.addScaled(asked, way, ring / first.radius));
      const at = look(dir);
      if (at.slope >= slope && (at.no !== null || least?.no === null)) continue;
      slope = at.slope;
      least = site(dir, at, `${metres(ring)} ${word} of there: ${first.no}`);
    }
    if (least?.no === null) return least;
  }
  return least!;
}

/** The place under the craft, axes of the body. */
const under = (s: PlanState, w: PlanWorld, body: BodyInfo): Vec3 => quat.rotateInv(systemOf(w).orientation(body.id, secondsOf(s)), v3.normalize(s.r));

/** Over the ground from the craft to a place, m. */
const awayFrom = (s: PlanState, dir: Vec3, w: PlanWorld, body: BodyInfo): number => v3.angle(under(s, w, body), dir) * body.radius;

/** The place in axes of the sky at `ut`, and the ground that a craft at `r` with `v` comes over on its way there. */
function spotOf(site: Site, w: PlanWorld, body: BodyInfo, ut: number, { r, v }: Pick<PlanState, 'r' | 'v'>): Spot {
  const turned = systemOf(w).orientation(body.id, ut);
  const up = quat.rotate(turned, site.dir);
  const way: number[] = [];
  const off = v3.angle(r, up);
  const straight = off < PASSED || (off < LOOKED_AT && v3.dot(v, v3.reject(up, r)) > 0);
  // (Over a body that turns it does not come from where its path about the middle leads.)
  const comes = v3.sub(v3.scale(v3.cross(v3.cross(r, v), up), 1 / site.radius), v3.scale(v3.cross(body.spin, up), site.radius));
  const back = v3.reject(straight ? r : v3.neg(comes), up);
  if (v3.len(back) > 1e-9 && site.known) {
    const from = quat.rotateInv(turned, v3.normalize(back));
    const far = straight ? off : LOOKED_AT;
    const over: Vec3[] = [];
    for (let i = 1; lookAt(i - 1) / site.radius < far; i++) {
      const at = lookAt(i) / site.radius;
      over.push(v3.addScaled(v3.scale(site.dir, Math.cos(at)), from, Math.sin(at)));
    }
    w.expect?.(body.id, over.map(dirToLatLon));
    way.push(0, ...over.map((dir) => Math.round(site.ground(dir).radius - site.radius)));
  }
  const pole = quat.rotate(turned, v3.unitZ());
  const north = v3.reject(pole, up);
  const faces = site.heading === null || v3.len(north) < 1e-6 ? null : v3.addScaled(v3.scale(v3.normalize(north), Math.cos(site.heading)), v3.cross(v3.normalize(north), up), Math.sin(site.heading));
  return { spot: v3.toTuple(v3.scale(up, site.radius)), at: ut, way, over: false, faces: faces && v3.toTuple(faces) };
}

// ------------------------------------------------------------------------------------------------ the legs

const words = (site: Site, now: string, next: string): { now: string; next: string } =>
  site.moved === null ? { now, next } : { now: `${now} ${site.moved}`, next: `${next} ${site.moved}` };

function draft(kind: 'brake' | 'touchdown', s: PlanState, at: PlaceRef, params: DownTo, say: { now: string; next: string }): LegDraft {
  const [space, ground] = [{ kind: 'orbit', body: s.body } as const, { kind: 'body', body: s.body } as const];
  return leg(kind, say.now, say.next, {
    needs: ['power', 'attitude'],
    at,
    params: { ...params },
    entry: { frame: space, landed: false },
    exit: kind === 'brake' ? { frame: ground } : { frame: ground, landed: true, engines: 'off' },
    guards: [{ id: 'weak', of: 'thrust', under: 0.3, for: 5, then: 'plan', say: 'The engine gives too little.' }],
  });
}

const flatSpeed = (s: PlanState, body: BodyInfo): number => v3.len(v3.reject(v3.sub(s.v, v3.cross(body.spin, s.r)), v3.normalize(s.r)));

/** Whether the stages that come down can pay for it. */
const affords = (s: PlanState, caps: Capabilities, dv: number): boolean => dv * SPARE <= dvDown(s, lander(s, caps)?.lands ?? 1);

/** Up to here it falls of itself, and from here on it brakes: the ground is ahead of it, or behind. */
const descent: Rung<Reach> = (s, caps, w, goal, began) => {
  const body = bodyOf(w, s.body)!;
  if (s.landed || apsidesOf(s, body).pe >= floorOf(body.def)) return null;
  const site = siteOf(goal.at, s, caps, w, body, began);
  if (!('dir' in site)) return site;
  const next = down(s, caps, w, goal.at, body, site, began);
  if (next?.lacks === 0) return next.leg;
  // (Only a craft that is there now goes up again: a plan that would end like that has not enough to burn, and says so.)
  return (s.tick === began ? again(s, caps, w, body) : null) ?? short(s, caps, next) ?? noWay(s, caps, w, body, site, began);
};

/** A way down that the tanks do not pay for: the planner says what is missing, unless it is in a stage above, which it would count as well. */
function short(s: PlanState, caps: Capabilities, next: ReturnType<typeof down>): LegDraft | No | null {
  if (next === null) return null;
  return lander(s, caps)!.lands > 1 && next.lacks > 0 ? { no: `The stage that lands has ${speed(Math.ceil(next.lacks))} too little.` } : next.leg;
}

/** Where a craft that is low over the place, or beside it, is set down: on it, or where a hand has brought it. Null: it has to fly there yet. */
function standsAt(s: PlanState, caps: Capabilities, w: PlanWorld, body: BodyInfo, site: Site, began: number): { site: Site; now: string; next: string } | null {
  const here = under(s, w, body);
  const height = v3.len(s.r) - site.ground(here).radius - (lander(s, caps)?.caps.size.below ?? 0);
  const flat = flatSpeed(s, body);
  if (height < OVER && flat < DRIFTS && awayFrom(s, site.dir, w, body) < BESIDE_IT) return { site, ...words(site, 'Setting down', 'Set down') };
  if (site.exact || s.tick !== began || height > BROUGHT) return null;
  const turned = systemOf(w).orientation(body.id, secondsOf(s));
  const along = quat.rotateInv(turned, v3.reject(v3.sub(s.v, v3.cross(body.spin, s.r)), v3.normalize(s.r)));
  const dir = v3.normalize(v3.addScaled(here, along, restsIn(flat, body.mu / v3.lenSq(s.r)) / Math.max(1e-9, flat) / body.radius));
  const away = Math.min(v3.angle(dir, site.dir), v3.angle(dir, site.asked)) * body.radius;
  if (away > THERE || site.suits(dir) !== null) return null;
  return { site: { ...site, dir, radius: site.ground(dir).radius }, now: 'Setting down here', next: 'Set down here' };
}

/** From a path that leads to the ground on to the place, and the m/s that are missing for it. Null: it is not to be reached. */
function down(s: PlanState, caps: Capabilities, w: PlanWorld, at: PlaceRef, body: BodyInfo, site: Site, began: number): { leg: LegDraft; lacks: number } | null {
  const now = secondsOf(s);
  const low = standsAt(s, caps, w, body, site, began);
  if (low !== null) {
    const way = wayDown(s, caps, w, { ...spotOf(low.site, w, body, now, s), over: true });
    // (Whoever is there now is set down however that ends: nothing else is better.)
    if (way !== null && (way.ahead.end === 'down' || s.tick === began)) return { leg: draft('touchdown', s, at, way.params, low), lacks: 0 };
  }
  const way = wayDown(s, caps, w, spotOf(site, w, body, now, s));
  if (way === null || way.ahead.end !== 'down') return null;
  const { params, ahead } = way;
  const lacks = Math.max(ahead.astray ? 1 : 0, SPARE * ahead.dv - dvDown(s, params.craft.lands));
  const begins = (ahead.lit?.t ?? now) - EARLY;
  if (begins - now <= SHORT) return { leg: draft('brake', s, at, params, words(site, 'Braking to land', 'Brake to land')), lacks };
  const wait = span(begins - now);
  const fall = coastTo(s, w, Math.floor(begins * TICKS_PER_SECOND), { axis: [0, 1, 0], dir: v3.toTuple(ahead.lit!.nose) });
  return { leg: { ...fall, at, say: { now: `Falling to where it brakes, ${wait}`, next: `Fall for ${wait} to where it brakes` } }, lacks };
}

/** Up into the low orbit again, where that leaves enough to come down once more. */
function again(s: PlanState, caps: Capabilities, w: PlanWorld, body: BodyInfo): LegDraft | null {
  if (!affords(s, caps, TWICE * Math.sqrt(body.mu / body.radius) - flatSpeed(s, body))) return null;
  const low = lowOf(body.def);
  const up = climb(ORBIT, s, caps, w, { kind: 'orbit', body: body.id, pe: low, ap: low, plane: 'any' }, s.tick);
  return up === 'done' || 'no' in up || (up.kind === 'ascend' && ascend.applies(s, caps, w) !== null) ? null : up;
}

function noWay(s: PlanState, caps: Capabilities, w: PlanWorld, body: BodyInfo, site: Site, began: number): No {
  if (lander(s, caps) === null) return { no: 'No landing legs under an engine.' };
  if (burning(s) === null) return { no: 'Its engines have nothing to burn.' };
  if (s.tick !== began) return { no: 'I find no way down to there from here.' };
  return { no: `It is too late to land there: it comes down before it can stop, ${metres(awayFrom(s, site.dir, w, body))} away.` };
}

/**
 * Whoever falls and does not get into orbit any more, by the leg `up` that would take it there, comes down where it can stop, on the best
 * ground there; so does one that is about to stand. Null: it climbs, or nothing can be done.
 */
export function comeDown(s: PlanState, caps: Capabilities, w: PlanWorld, up: ReturnType<Rung<Reach>>, began: number): LegDraft | null {
  const body = bodyOf(w, s.body)!;
  const craft = lander(s, caps);
  if (body.def.atmosphere || craft === null) return null;
  const fast = flatSpeed(s, body);
  const low = s.alt < OVER && fast < DRIFTS;
  const climbs = up !== null && up !== 'done' && !('no' in up) && (up.kind !== 'ascend' || (ascend.applies(s, caps, w) === null && affords(s, caps, ONCE * Math.sqrt(body.mu / body.radius) - fast)));
  if (climbs && !low) return null;
  const over = v3.normalize(s.r);
  const along = v3.reject(v3.sub(s.v, v3.cross(body.spin, s.r)), over);
  const stops = (fast * fast) / (2 * BRAKES * landingPush(s, craft.lands));
  for (const share of STOPS) {
    const way = low ? 0 : (share * stops + fast * TURNS) / v3.len(s.r);
    const there = v3.addScaled(v3.scale(over, Math.cos(way)), along, Math.sin(way) / Math.max(1e-9, fast));
    const site = choose(quat.rotateInv(systemOf(w).orientation(body.id, secondsOf(s)), there), null, s, caps, w, body, began);
    const next = down(s, caps, w, { kind: 'point', body: body.id, ...dirToLatLon(site.dir) }, body, site, began);
    if (next?.lacks === 0) return next.leg;
  }
  return null;
}

/** On the ground of that body: it is there, or it goes up and comes down again. */
const landed: Rung<Reach> = (s, caps, w, goal, began) => {
  const body = bodyOf(w, s.body)!;
  if (!s.landed) return null;
  const site = siteOf(goal.at, s, caps, w, body, began);
  if (!('dir' in site)) return site;
  const away = Math.min(awayFrom(s, site.dir, w, body), awayFrom(s, site.asked, w, body));
  if (away <= THERE) return 'done';
  const round = Math.sqrt(body.mu / body.radius);
  if (!affords(s, caps, TWICE * round)) return { no: `It stands ${metres(away)} from there and cannot fly that far.` };
  // Up over the place, and round to it.
  const over = v3.cross(s.r, quat.rotate(systemOf(w).orientation(body.id, secondsOf(s)), site.dir));
  return climbTo(s, caps, w, { height: lowOf(body.def), normal: v3.toTuple(v3.normalize(over)), incl: null });
};

/** Off whatever it is joined to, and clear of it. */
const loose: Rung<Reach> = (s, caps, w, _goal, began) => {
  if (s.dockedTo !== null) return leg('configure', 'Undocking', 'Undock', { params: { undock: null, from: s.dockedTo }, entry: { frame: s.frame, engines: 'off' }, exit: { frame: s.frame } });
  if (s.landed || apsidesOf(s, bodyOf(w, s.body)!).pe < floorOf(bodyOf(w, s.body)!.def)) return null;
  const clear = climb(UNDOCK, s, caps, w, { kind: 'undock', own: { craft: s.craft, part: '' } }, began);
  return clear === 'done' ? null : clear;
};

const elsewhere: Rung<Reach> = (s, caps, w, goal, began) => (bodyAt(w, goal.at, s.tick) === s.body ? null : climb(ROUTE, s, caps, w, goal, began));

const lowOrbit: Rung<Reach> = (s, caps, w, _goal, began) => {
  const body = bodyOf(w, s.body)!;
  const low = lowOf(body.def);
  const { ap } = apsidesOf(s, body);
  if (ap <= HIGH * low) return null;
  const next = climb(ORBIT, s, caps, w, { kind: 'orbit', body: body.id, pe: low, ap: low, plane: 'any' }, began);
  return next === 'done' ? null : next;
};

interface Leaving {
  why: 'turn' | 'deorbit';
  ut: number;
  dv: Vec3;
  /** s at which it stands at the place. */
  lands: number;
}

/** The cheapest pass over the place, and the first push toward it. Null: there is none it can still turn to. */
function leaving(s: PlanState, caps: Capabilities, w: PlanWorld, body: BodyInfo, site: Site): Leaving | null {
  const own = makeOrbit(body.id, body.mu, s.r, s.v, secondsOf(s));
  const { P, Q, W } = own.conic;
  const period = own.period!;
  const system = systemOf(w);
  const at = (ut: number): Vec3 => quat.rotate(system.orientation(body.id, ut), site.dir);
  /** When it is `back` rad before the place as that lies at `ut`: the time nearest to `near`. */
  const before = (ut: number, back: number, near: number): number => timeOfTrueAnomaly(own, wrap(Math.atan2(v3.dot(at(ut), Q), v3.dot(at(ut), P)) - back), near - period / 2)!;
  const can = inTime(s, caps, w);
  const craft = lander(s, caps);
  const accel = craft === null ? Infinity : landingPush(s, craft.lands);
  const now = secondsOf(s);
  const speed = Math.sqrt(body.mu / site.radius);
  /** rad it goes round while it brakes, and how long after it has come over the place as it was it stands there. */
  const brakes = (speed * speed) / (2 * BRAKES * accel) / site.radius;
  const late = speed / (2 * BRAKES * accel);
  /** m/s that are left to turn with. */
  const spare = craft === null ? 0 : dvDown(s, craft.lands) / SPARE - DOWN * speed;

  /** The push half a turn before it passes over the place at `over`, and when it stands there: the way down is shorter than the orbit, and the place turns on. */
  const deorbit = (over: number): Leaving => {
    let ut = over - period / 2;
    let stands = over + late;
    let dv = v3.zero();
    const dip = site.radius + Math.min(Math.max(DIP[0], Math.min(DIP[1], (DROPS * body.mu * late * late) / site.radius ** 2)), (v3.len(s.r) - site.radius) / 2);
    for (let i = 0; i < 3; i++) {
      ut = before(stands, brakes + Math.PI, ut);
      const from = propagate(own, ut);
      const r = v3.len(from.r);
      dv = v3.addScaled(v3.neg(from.v), v3.normalize(v3.cross(W, from.r)), levelSpeed(body.mu, dip, r, r));
      stands = ut + Math.PI * Math.sqrt(((r + dip) / 2) ** 3 / body.mu) + 2 * late;
    }
    return { why: 'deorbit', ut, dv, lands: stands };
  };
  const turn = (over: number, lands: number, halves: number): Leaving => {
    const place = at(lands);
    const ut = before(lands, (TURNED + halves / 2) * 2 * Math.PI - 2 * Math.PI * Math.floor(TURNED + halves / 2), over - (TURNED + halves / 2) * period);
    const from = propagate(own, ut);
    const normal = v3.normalize(v3.cross(from.r, place));
    const side = v3.dot(normal, W) < 0 ? -1 : 1;
    const up = v3.normalize(from.r);
    const climbing = v3.dot(from.v, up);
    const level = v3.len(v3.reject(from.v, up));
    return { why: 'turn', ut, dv: v3.sub(v3.addScaled(v3.scale(up, climbing), v3.cross(v3.scale(normal, side), up), level), from.v), lands };
  };

  let best: Leaving | null = null;
  let least = Infinity;
  for (let over = before(now, 0, now + period / 2); over - now < HORIZON; over += period) {
    const waits = (PATIENCE * (over - now)) / 3600;
    if (waits > least) break;
    const pass = before(over + late, 0, over);
    const down = deorbit(pass);
    const beside = Math.abs(Math.asin(Math.max(-1, Math.min(1, v3.dot(at(down.lands), W)))));
    const first = beside <= BESIDE ? [down] : [0, 1, 2].map((halves) => turn(pass, down.lands, halves));
    const push = first.find((x) => can(x.ut, x.dv));
    if (push === undefined) continue;
    const turns = push.why === 'turn' ? v3.len(push.dv) : 0;
    // (Whoever cannot pay for a turn now waits as long as it takes.)
    const costs = waits + turns + (turns > spare ? DEAR : 0);
    if (costs < least) [best, least] = [push, costs];
  }
  return best;
}

const wrap = (angle: number): number => Math.atan2(Math.sin(angle), Math.cos(angle));

/** Out of a low orbit: its plane turned until it passes over the place, and then down half a turn before it. */
const out: Rung<Reach> = (s, caps, w, goal, began) => {
  const body = bodyOf(w, s.body)!;
  const site = siteOf(goal.at, s, caps, w, body, began);
  if (!('dir' in site)) return site;
  if (site.no !== null) return { no: `No ground to land on within ${metres(RINGS.at(-1)!)}: ${site.no}.` };
  const push = leaving(s, caps, w, body, site);
  if (push === null) return cannotPush(caps, 'I find no way down from here.');
  if (push.why === 'turn') return toBurn(s, caps, w, push);
  const lands = push.lands + LATER;
  // (On the clock of the ship, the only one a plan knows: the place is one for all clocks, and who books it does that in up-time.)
  const book: LegDraft['book'] = { place: goal.at, span: { ticks: [Math.round(push.ut * TICKS_PER_SECOND), Math.round(lands * TICKS_PER_SECOND)] } };
  const next = toBurn(s, caps, w, { ...push, dv: clear(s, caps, w, body, site, push) });
  if (next.kind !== 'burn' || s.tick !== began) return { ...next, at: goal.at, book };
  // (What is found out only now is found out before it leaves the orbit.)
  const waits = !site.known ? 'the map of the ground' : !w.free(goal.at, book.span) ? 'the place to be free' : null;
  if (waits === null) return { ...next, at: goal.at, book };
  const frame = { kind: 'orbit', body: s.body } as const;
  return leg('wait-for', `Waiting for ${waits}`, `Wait for ${waits}`, { at: goal.at, entry: { frame }, exit: { frame }, clock: { warp: false, until: s.tick + WAITS * TICKS_PER_SECOND } });
};

/** The push out of the orbit, less of it where the way down would lead too near over a mountain. */
function clear(s: PlanState, caps: Capabilities, w: PlanWorld, body: BodyInfo, site: Site, push: Leaving): Vec3 {
  if (!site.known) return push.dv;
  const own = makeOrbit(body.id, body.mu, s.r, s.v, secondsOf(s));
  const from = propagate(own, push.ut);
  const level = v3.normalize(v3.cross(own.conic.W, from.r));
  let { dv } = push;
  for (let i = 0; i < RAISED; i++) {
    const v = v3.add(from.v, dv);
    const spot = spotOf(site, w, body, push.lands, { r: from.r, v });
    const lowest = wayDown({ ...s, r: from.r, v, tick: Math.round(push.ut * TICKS_PER_SECOND) }, caps, w, spot)?.ahead.grazes ?? 0;
    if (!(lowest > 0)) break;
    const r = v3.len(from.r);
    const { pe } = apsidesOf({ r: from.r, v }, body);
    dv = v3.addScaled(v3.neg(from.v), level, levelSpeed(body.mu, Math.min(r - 1, body.radius + pe + lowest), r, r));
  }
  return dv;
}

export const LAND: Ladder<Reach> = [
  (s, caps, w, goal, began) => (bodyAt(w, goal.at, s.tick) === s.body ? landed(s, caps, w, goal, began) : null),
  loose,
  elsewhere,
  // (The ladders import each other: what another one gives is there only once all are loaded.)
  (...at) => INBOUND(...at),
  descent,
  lowOrbit,
  out,
];

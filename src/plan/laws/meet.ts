/**
 * THE WAY TO ANOTHER ORBIT, as pushes that come all at once. `toOrbit`: to an orbit of a wanted height and plane, wherever on it.
 * `toShip`: to a point that moves along an orbit, at the moment it is there. Both look at every place of the orbit the craft is on, and
 * answer with the first push worth making: from the state after it the same question is asked again, so an interruption costs nothing.
 */
import { v3, type Vec3 } from '@/core/math/vec3';
import { conicRadiusCrossing, conicTrueAnomaly, timeFromPeriapsis } from '@/core/math/conic';
import { makeOrbit, propagate, timeOfTrueAnomaly, type Orbit } from '@/sim/orbit';
import { solveLambert } from '@/sim/orbit/lambert';

export interface Push {
  ut: number;
  dv: Vec3;
}

export interface Way {
  first: Push;
  /** m/s of all its pushes, and when the last of them comes. */
  dv: number;
  end: number;
}

/** What a way must keep to. */
export interface Bounds {
  /** Now, s. */
  from: number;
  /** Least distance from the centre of the body on any arc of it, m, and the furthest it may lead. */
  floor: number;
  ceiling: number;
  /** A place this little beyond the low and the high end of the wanted orbit is still on it, m. */
  slack: readonly [low: number, high: number];
  /** m/s an hour of waiting is worth. */
  patience: number;
  /** Whether the craft can be turned and lit in time for this push. */
  can(ut: number, dv: Vec3): boolean;
}

/** An orbit by its shape and plane; where in the plane its low point lies is free. */
export interface Shape {
  rp: number;
  ra: number;
  normal: Vec3;
}

/** What one push more is worth avoiding: a start of the engine, and the error it brings, m/s. */
const PER_PUSH = 1;
/** A push smaller than this is none, m/s: an engine ends no nearer to what it was asked for. */
const LEAST = 0.05;
/** Planes nearer to each other than this are one, rad. */
const SAME_PLANE = (0.05 * Math.PI) / 180;
const HOUR = 3600;

const unit = v3.normalize;
/** Angle of a place over a plane, rad. */
const beside = (up: Vec3, normal: Vec3): number => Math.asin(Math.max(-1, Math.min(1, v3.dot(up, normal))));
/** Speed along the horizon at `r` on an orbit between `rp` and `ra`. */
export const levelSpeed = (mu: number, rp: number, ra: number, r: number): number => Math.sqrt((2 * mu * rp * ra) / (rp + ra)) / r;
/** What is left between two speeds that lie `angle` apart. */
const gap = (a: number, b: number, angle: number): number => Math.sqrt(Math.max(0, a * a + b * b - 2 * a * b * Math.cos(angle)));

export function apsesOf(o: Orbit): { rp: number; ra: number } {
  const { p, e } = o.conic;
  return { rp: p / (1 + e), ra: o.period === null ? Infinity : p / (1 - e) };
}

/** A place of the craft's own orbit. */
export interface Place {
  ut: number;
  r: number;
  up: Vec3;
  v: Vec3;
  /** Speed upward and along the horizon, and the normal of its plane. */
  climb: number;
  level: number;
  normal: Vec3;
}

export function placeAt(o: Orbit, ut: number): Place {
  const s = propagate(o, ut);
  const up = unit(s.r);
  const climb = v3.dot(s.v, up);
  return { ut, r: v3.len(s.r), up, v: s.v, climb, level: v3.len(v3.addScaled(s.v, up, -climb)), normal: o.conic.W };
}

export const velocity = (at: Place, normal: Vec3, climb: number, level: number): Vec3 => v3.addScaled(v3.scale(at.up, climb), v3.cross(normal, at.up), level);
/** The plane over this place that is nearest to `normal`. */
const planeOver = (at: Place, normal: Vec3): Vec3 => unit(v3.reject(normal, at.up));

/** One push onto the orbit from a place that lies on it. */
export function onto(mu: number, at: Place, to: Shape): Vec3 {
  const rp = Math.min(to.rp, at.r);
  const ra = Math.max(to.ra, at.r);
  const level = levelSpeed(mu, rp, ra, at.r);
  const climb = Math.sqrt(Math.max(0, mu * (2 / at.r - 2 / (rp + ra)) - level * level));
  return v3.sub(velocity(at, planeOver(at, to.normal), at.climb < 0 ? -climb : climb, level), at.v);
}

const byOnePush = (mu: number, at: Place, to: Shape, [low, high]: Bounds['slack']): Way | null => {
  if (at.r < to.rp - low || at.r > to.ra + high) return null;
  const dv = onto(mu, at, to);
  return { first: { ut: at.ut, dv }, dv: v3.len(dv), end: at.ut };
};

/**
 * Two pushes half a turn apart, the second where the wanted orbit is at `r2`, the turn of the plane shared between them. Of all arcs
 * between two opposite places the level speed is given, and the climb that costs least at both ends has a formula.
 */
function byTwoPushes(mu: number, at: Place, to: Shape, r2: number, bounds: Bounds): Way {
  const normal = planeOver(at, to.normal);
  const turn = v3.angle(at.normal, normal);
  const away = levelSpeed(mu, Math.min(at.r, r2), Math.max(at.r, r2), at.r);
  const there = (away * at.r) / r2;
  const wanted = levelSpeed(mu, to.rp, to.ra, r2);
  const ends = (share: number): [number, number] => [gap(at.level, away, share * turn), gap(there, wanted, (1 - share) * turn)];
  const cost = (share: number): number => {
    const [a, b] = ends(share);
    return a + b;
  };
  let share = 0;
  if (turn > 1e-6) {
    let [low, high] = [0, 1];
    for (let i = 0; i < 24; i++) {
      const [a, b] = [low + (high - low) / 3, high - (high - low) / 3];
      if (cost(a) < cost(b)) high = b;
      else low = a;
    }
    share = (low + high) / 2;
  }
  const [a, b] = ends(share);
  // (It arrives with the climb it left with turned round; the wanted orbit may rise there or fall.)
  const steep = Math.sqrt(Math.max(0, mu * (2 / r2 - 2 / (to.rp + to.ra)) - wanted * wanted));
  const last = at.climb < 0 ? -steep : steep;
  let climb = a + b > 0 ? (at.climb * b + last * a) / (a + b) : at.climb;
  const p = (2 * at.r * r2) / (at.r + r2);
  const e = Math.hypot(p / at.r - 1, (climb * away * at.r) / mu);
  // (An arc that dips under the floor or leaves the body is laid level instead.)
  if (p / (1 + e) < bounds.floor || e >= 1 || p / (1 - e) > bounds.ceiling) climb = 0;
  const side = v3.reject(normal, at.normal);
  const angle = share * turn;
  const plane = turn > 1e-6 ? unit(v3.addScaled(v3.scale(at.normal, Math.cos(angle)), unit(side), Math.sin(angle))) : at.normal;
  const dv = v3.sub(velocity(at, plane, climb, away), at.v);
  return { first: { ut: at.ut, dv }, dv: v3.len(dv) + Math.hypot(climb - last, b), end: at.ut + halfTurn(mu, at.r, p, climb) };
}

/** Seconds from `r` to the opposite side of an orbit of this parameter that is left with this speed upward. */
function halfTurn(mu: number, r: number, p: number, climb: number): number {
  const [x, y] = [p / r - 1, climb * Math.sqrt(p / mu)];
  const e = Math.hypot(x, y);
  const nu = Math.atan2(y, x);
  const [from, to] = [nu, nu + (nu > 0 ? -Math.PI : Math.PI)].map((at) => timeFromPeriapsis(e, p, mu, at));
  return to! - from! + (nu > 0 ? 2 * Math.PI * Math.sqrt((p / (1 - e * e)) ** 3 / mu) : 0);
}

/** The way from the centre to the low point of the orbit that goes through a place at `v`; any on a circle. */
function lowWay(mu: number, at: Place, v: Vec3): Vec3 {
  const out = v3.addScaled(v3.cross(v, v3.cross(v3.scale(at.up, at.r), v)), at.up, -mu);
  return v3.len(out) > 1e-6 * mu ? unit(out) : at.up;
}

/** Three pushes: out to `far`, where a turn costs little, the turn, and down to the wanted orbit half a turn on. */
function byWayOf(mu: number, at: Place, to: Shape, far: number, r2: number): Way {
  const turn = v3.angle(at.normal, planeOver(at, to.normal));
  const first = v3.sub(velocity(at, at.normal, 0, levelSpeed(mu, at.r, far, at.r)), at.v);
  const second = gap(levelSpeed(mu, at.r, far, far), levelSpeed(mu, r2, far, far), turn);
  const third = Math.abs(levelSpeed(mu, r2, far, r2) - levelSpeed(mu, to.rp, to.ra, r2));
  const half = (a: number): number => Math.PI * Math.sqrt(a ** 3 / mu);
  return { first: { ut: at.ut, dv: first }, dv: v3.len(first) + second + third, end: at.ut + half((at.r + far) / 2) + half((r2 + far) / 2) };
}

/** Where an oval orbit is met beside its two ends, by the share of the way out. */
const BETWEEN = [0.2, 0.4, 0.6, 0.8];
/** Ways out for a large turn, in units of where the turn begins. */
const FAR = [1.5, 2, 3, 5, 8, 12, 20];
/** A turn smaller than this is never worth the way out, rad. */
const LARGE_TURN = (20 * Math.PI) / 180;
/** Places looked at in one round of the orbit, and how finely the best are placed, s. */
const PLACES = 120;
/** Rounds it looks ahead. */
const AHEAD = 1.2;
/** Places looked at from a crossing of two planes to where the craft has left the other one. */
const ACROSS = 4;
const FINE = 0.5;

/**
 * The cheapest way from a closed orbit onto one of the wanted shape and plane. `until`: when the craft falls below the floor, if it does.
 * Null: no push can be made in time.
 */
export function toOrbit(own: Orbit, to: Shape, bounds: Bounds, until = Infinity): Way | null {
  const { mu } = own;
  const { rp, ra } = apsesOf(own);
  const period = own.period ?? 0;
  const turn = v3.angle(own.conic.W, to.normal);
  const last = Math.min(until, bounds.from + 2.2 * period);
  const node = turn > SAME_PLANE ? unit(v3.cross(own.conic.W, to.normal)) : null;
  const nodes = node === null ? [] : [node, v3.neg(node)];
  const ends = to.ra > to.rp + bounds.slack[0] ? [to.rp, to.ra] : [to.ra];
  const between = ends.length > 1 ? BETWEEN.map((share) => to.rp ** (1 - share) * to.ra ** share) : [];
  const worth = (way: Way, pushes: number): number => way.dv + PER_PUSH * pushes + (bounds.patience * (way.end - bounds.from)) / HOUR;
  let best: Way | null = null;
  let least = Infinity;

  /** A place to look at, and how far from it, s, nothing else is looked at. */
  type Spot = { at: Place; reach: number };
  type Kind = (at: Place) => { way: Way; pushes: number } | null;
  /** What a push there would cost; Infinity where there is none. The best that can be begun in time is kept; `ideally`: whether it can does not matter, and none is kept. */
  const take = (kind: Kind, at: Place, ideally = false): number => {
    const { ut, r } = at;
    if (ut > last || (ut < bounds.from && !ideally) || (r < bounds.floor && ut !== bounds.from)) return Infinity;
    const found = kind(at);
    if (found === null || v3.len(found.way.first.dv) < LEAST) return Infinity;
    const cost = worth(found.way, found.pushes);
    if (ideally || cost >= least) return cost;
    if (!bounds.can(ut, found.way.first.dv)) return Infinity;
    best = found.way;
    least = cost;
    return cost;
  };
  /** Looks at all places and goes on from each that is better than its neighbours, as far as it reaches, to the best there is. */
  const refine = (kind: Kind, spots: readonly Spot[], ideally: boolean): void => {
    const costs = spots.map(({ at }) => take(kind, at, ideally));
    for (const [i, { at: start, reach }] of spots.entries()) {
      let cost = costs[i]!;
      if (cost === Infinity || cost > (costs[i - 1] ?? Infinity) || cost > (costs[i + 1] ?? Infinity)) continue;
      let at = start;
      for (let h = reach / 2; h > FINE; h /= 2) {
        for (const t of [at.ut - h, at.ut + h]) {
          const near = placeAt(own, t);
          const c = take(kind, near, ideally);
          if (c < cost) [at, cost] = [near, c];
        }
      }
      if (ideally) take(kind, at);
    }
  };
  // (Beside the best place a small push may point quite another way: a craft that is turned to the best one finds it only when it is
  // looked for as if every push could be made. One that comes too late for it finds the next best.)
  const search = (kind: Kind, spots: readonly Spot[]): void => {
    refine(kind, spots, true);
    const ahead = spots.filter(({ at }) => at.ut > bounds.from);
    refine(kind, [{ at: placeAt(own, bounds.from), reach: (ahead[0]?.at.ut ?? last) - bounds.from }, ...ahead], false);
  };

  // The places belong to the orbit and not to the moment: a craft that has coasted to a push must find that push again, and no other.
  // Evenly in the eccentric anomaly, for where it hangs; evenly round the body, for where it is fast; and where it is as far out as an
  // end of the wanted orbit, or of its own.
  const { conic } = own;
  const { e } = conic;
  const anomalies = [0, Math.PI, ...[to.rp, to.ra].flatMap((r) => conicRadiusCrossing(conic, r) ?? []).flatMap((nu) => [nu, -nu])];
  for (let i = 0; i < PLACES; i++) {
    const x = (2 * Math.PI * i) / PLACES - Math.PI;
    anomalies.push(x, 2 * Math.atan(Math.tan(x / 2) * Math.sqrt((1 + e) / (1 - e))));
  }
  const round = conic.tPeriapsis + period * Math.floor((bounds.from - conic.tPeriapsis) / period);
  const moments = anomalies
    .map((nu) => timeFromPeriapsis(e, conic.p, mu, nu))
    .flatMap((t) => [0, 1, 2].map((k) => round + t + k * period))
    .filter((ut) => ut < bounds.from + AHEAD * period);
  // (A crossing is as wide as the craft takes to leave the other plane: one just past may still do, and one that lies badly be good further on.)
  const crossings = nodes.flatMap((n) => {
    const ut = timeOfTrueAnomaly(own, conicTrueAnomaly(conic, n), bounds.from);
    if (ut === null) return [];
    const at = placeAt(own, ut);
    const step = Math.min(period / 8, (SAME_PLANE / Math.max(SAME_PLANE, Math.sin(turn))) * (at.r / at.level)) / ACROSS;
    return [ut - period, ut, ut + period].flatMap((t) => Array.from({ length: 2 * ACROSS + 1 }, (_, i) => t + (i - ACROSS) * step));
  });
  const spotsAt = (times: number[]): Spot[] =>
    times
      .sort((a, b) => a - b)
      .map((ut, i) => ({ ut, reach: Math.max(ut - (times[i - 1] ?? ut), (times[i + 1] ?? ut) - ut) }))
      .filter(({ ut, reach }) => ut > bounds.from - 2 * reach && ut <= last)
      .map(({ ut, reach }) => ({ at: placeAt(own, ut), reach }));
  const everywhere = spotsAt(moments);
  const soon = node === null ? everywhere : spotsAt([...moments, ...crossings]);
  const inPlane = (at: Place): boolean => Math.abs(beside(at.up, to.normal)) <= SAME_PLANE;

  const one: Kind = (at) => {
    const way = inPlane(at) ? byOnePush(mu, at, to, bounds.slack) : null;
    return way && { way, pushes: 1 };
  };
  search(one, soon);
  for (const r2 of [...ends, ...between]) search((at) => (inPlane(at) ? { way: byTwoPushes(mu, at, to, r2, bounds), pushes: 2 } : null), soon);
  if (node === null) return best;

  if (turn > LARGE_TURN) {
    for (const far of FAR.map((x) => x * Math.max(ra, to.ra)).filter((x) => x < bounds.ceiling)) {
      for (const r2 of ends) search((at) => (inPlane(at) ? { way: byWayOf(mu, at, to, far, r2), pushes: 3 } : null), soon);
    }
  }
  // The turn alone at a crossing of the planes, where the shape is right already.
  const turned: Kind = (at) => {
    if (!inPlane(at)) return null;
    const dv = v3.sub(velocity(at, planeOver(at, to.normal), at.climb, at.level), at.v);
    return { way: { first: { ut: at.ut, dv }, dv: v3.len(dv), end: at.ut }, pushes: 1 };
  };
  if (Math.abs(rp - to.rp) <= 2 * bounds.slack[0] && Math.abs(ra - to.ra) <= 2 * bounds.slack[1]) {
    search(turned, soon);
    return best;
  }
  // The shape at the best place for it and the turn at a crossing, the one or the other first.
  const flat = { ...to, normal: own.conic.W };
  const turnOf = (shape: { rp: number; ra: number }, low: Vec3): { dv: number; wait: number } => {
    const p = (2 * shape.rp * shape.ra) / (shape.rp + shape.ra);
    const ecc = (shape.ra - shape.rp) / (shape.ra + shape.rp);
    // (On the side where it is further out: there it is slower.)
    const r = p / (1 - ecc * Math.abs(v3.dot(low, node)));
    return { dv: 2 * levelSpeed(mu, shape.rp, shape.ra, r) * Math.sin(turn / 2), wait: Math.PI * Math.sqrt(((shape.rp + shape.ra) / 2) ** 3 / mu) };
  };
  const later = (way: Way, low: Vec3): Way => {
    const { dv, wait } = turnOf(to, low);
    return { first: way.first, dv: way.dv + dv, end: way.end + wait };
  };
  search((at) => {
    const way = byOnePush(mu, at, flat, bounds.slack);
    return way && { way: later(way, lowWay(mu, at, v3.add(at.v, way.first.dv))), pushes: 2 };
  }, everywhere);
  for (const r2 of ends) {
    const low = (at: Place): Vec3 => (r2 === to.ra ? at.up : v3.neg(at.up));
    search((at) => ({ way: later(byTwoPushes(mu, at, flat, r2, bounds), low(at)), pushes: 3 }), everywhere);
  }
  const shaping = toOrbit(own, flat, { ...bounds, can: () => true }, until);
  if (shaping !== null && rp >= bounds.floor) {
    search((at) => {
      const found = turned(at);
      return found && { way: { first: found.way.first, dv: found.way.dv + shaping.dv, end: at.ut + shaping.end - bounds.from }, pushes: 3 };
    }, soon);
  }
  return best;
}

/** How long the first moment is looked for at which a push can be made, s, and in what steps. */
const SOONEST = 7200;
const SOONEST_STEP = 20;
/** Past its low point it is caught on an orbit that leads at least this much further out than it is. */
const OUTWARD = 1.2;

/**
 * The push that keeps a craft which would fly off, or fall in on its way: at the low point into a closed orbit, before that a low point
 * worth having, after it whatever holds it. `far`: how far out the closed orbit leads when its plane is still to be turned. Null: too late.
 */
export function toStay(own: Orbit, to: Shape, bounds: Bounds, far: number): Way | null {
  const { mu, conic } = own;
  const { rp } = apsesOf(own);
  const way = (at: Place, dv: Vec3): Way | null => (bounds.can(at.ut, dv) ? { first: { ut: at.ut, dv }, dv: v3.len(dv), end: at.ut } : null);
  const comes = conic.tPeriapsis > bounds.from;
  if (comes && rp >= bounds.floor) {
    const at = placeAt(own, conic.tPeriapsis);
    const ra = Math.max(rp, to.ra, v3.angle(at.normal, to.normal) > SAME_PLANE ? far : 0);
    const caught = way(at, v3.sub(velocity(at, at.normal, 0, levelSpeed(mu, rp, ra, rp)), at.v));
    if (caught !== null) return caught;
  }
  for (let ut = bounds.from; ut < bounds.from + SOONEST; ut += SOONEST_STEP) {
    const at = placeAt(own, ut);
    let dv: Vec3;
    if (at.climb < 0 && at.r > to.rp && rp < bounds.floor) {
      const level = Math.sqrt(Math.max(0, (2 * mu * to.rp + to.rp * to.rp * (at.climb * at.climb - (2 * mu) / at.r)) / (at.r * at.r - to.rp * to.rp)));
      dv = v3.sub(velocity(at, at.normal, at.climb, level), at.v);
    } else {
      // (Near the edge of what the body holds that would lead out of it.)
      const ra = Math.max(far, to.ra, Math.min(OUTWARD * at.r, (at.r + bounds.ceiling) / 2));
      const flat = (at.level * at.level) / v3.lenSq(at.v);
      const speed = Math.sqrt((2 * mu * ra * (ra / at.r - 1)) / (ra * ra - at.r * at.r * flat));
      const low = lowEnd(mu, at.r, speed, Math.sqrt(flat));
      dv = low >= bounds.floor ? v3.scale(at.v, speed / v3.len(at.v) - 1) : onto(mu, at, { rp: Math.min(at.r, to.rp), ra, normal: at.normal });
    }
    const found = way(at, dv);
    if (found !== null) return found;
  }
  return null;
}

/** Low point of the orbit of a craft at `r` with this speed, of which the share `flat` is along the horizon. */
function lowEnd(mu: number, r: number, speed: number, flat: number): number {
  const p = (r * speed * flat) ** 2 / mu;
  return p / (1 + Math.sqrt(Math.max(0, 1 + p * ((speed * speed) / mu - 2 / r))));
}

// ------------------------------------------------------------------------------------------------ to a ship

/** Flight times looked at, as shares of the target's round, and in how many parts of it they and the departures are apart. */
const SHORTEST = 0.2;
const LONGEST = 0.96;
const PARTS = 24;
/** The same for a look at what a first push would do. */
const GLANCE = 12;
/** How long it may wait at least for the two to stand right, s and rounds of the target; and how many departures are looked at. */
const LONG = 1.5 * 86400;
const ROUNDS = 3;
const DEPARTURES = 400;
/** Dearer than the ideal by this share and this much, m/s: the two do not come to stand right in time, and a push changes that. */
const DEAR = 1.3;
const DEAR_BY = 30;
/** First pushes along the way, m/s. */
const NUDGES = [-120, -60, -30, -15, 15, 30, 60, 120, 200];

interface Trip {
  t1: number;
  t2: number;
  dv1: Vec3;
  dv2: Vec3;
  dv: number;
}

/** The cheapest arc from an orbit to where the target is when it ends. */
function trip(own: Orbit, target: Orbit, bounds: Bounds, latest: number, from: number, parts: number, worth: (dv: number, end: number) => number): Trip | null {
  const { mu } = own;
  const round = target.period ?? own.period ?? LONG;
  const cell = Math.max(round / parts, (latest - from) / DEPARTURES);
  const normal = target.conic.W;
  let best: Trip | null = null;
  let least = Infinity;
  const look = (t1: number, t2: number, s: { r: Vec3; v: Vec3 }, g: { r: Vec3; v: Vec3 }): void => {
    const arc = solveLambert(mu, s.r, g.r, t2 - t1, true, normal);
    if (arc === null) return;
    const dv1 = v3.sub(arc.v1, s.v);
    const dv2 = v3.sub(g.v, arc.v2);
    const dv = v3.len(dv1) + v3.len(dv2);
    const cost = worth(dv, t2);
    if (cost >= least || v3.len(dv1) < LEAST) return;
    // (An arc that never comes near its low point may have it anywhere.)
    if (v3.dot(s.r, arc.v1) < 0 || v3.dot(g.r, arc.v2) > 0) {
      const h2 = v3.lenSq(v3.cross(s.r, arc.v1));
      const e = Math.sqrt(Math.max(0, 1 + (h2 * (v3.lenSq(arc.v1) - (2 * mu) / v3.len(s.r))) / (mu * mu)));
      if (h2 / mu / (1 + e) < bounds.floor) return;
    }
    if (!bounds.can(t1, dv1)) return;
    best = { t1, t2, dv1, dv2, dv };
    least = cost;
  };
  const theirs: { r: Vec3; v: Vec3 }[] = [];
  const at = (k: number): { r: Vec3; v: Vec3 } => (theirs[k] ??= propagate(target, from + k * cell));
  const shortest = Math.max(1, Math.round((SHORTEST * round) / cell));
  for (let i = 0; from + (i + shortest) * cell <= latest; i++) {
    const t1 = from + i * cell;
    const s = propagate(own, t1);
    for (let j = shortest; j * cell <= LONGEST * round; j++) {
      if (from + (i + j) * cell <= latest) look(t1, t1 + j * cell, s, at(i + j));
    }
  }
  for (let h = cell / 2; best !== null && h > FINE; h /= 2) {
    const c: Trip = best;
    for (const a of [-h, 0, h]) {
      if (c.t1 + a < from) continue;
      const s = propagate(own, c.t1 + a);
      for (const b of [-h, 0, h]) if ((a !== 0 || b !== 0) && c.t2 + b > c.t1 + a) look(c.t1 + a, c.t2 + b, s, propagate(target, c.t2 + b));
    }
  }
  return best;
}

/** What two pushes would cost if the craft could wait for ever: half a turn from one end of its orbit to the target's, the turn of the plane in the cheaper one. */
export function idealTo(own: Orbit, to: Shape): number {
  const { mu } = own;
  const { rp, ra } = apsesOf(own);
  const turn = v3.angle(own.conic.W, to.normal);
  const ways = [[rp, ra], [ra, rp]].flatMap(([r1, other]) =>
    [[to.rp, to.ra], [to.ra, to.rp]].map(([r2, far]) => {
      const now = levelSpeed(mu, Math.min(r1!, other!), Math.max(r1!, other!), r1!);
      const away = levelSpeed(mu, Math.min(r1!, r2!), Math.max(r1!, r2!), r1!);
      const there = (away * r1!) / r2!;
      const wanted = levelSpeed(mu, Math.min(r2!, far!), Math.max(r2!, far!), r2!);
      return Math.min(gap(now, away, turn) + Math.abs(there - wanted), Math.abs(now - away) + gap(there, wanted, turn));
    }),
  );
  return Math.min(...ways);
}

export interface Meeting extends Way {
  /** The push that ends it: the craft then moves as the target does. The same as `first` when it comes by the target without another. */
  match: Push;
}

/** The round of the target ahead is looked at in so many parts. */
const GLIMPSES = 150;

/** The pushes that would end it beside the target where the path it is on leads within `slack` of it. */
function passes(own: Orbit, target: Orbit, { from, slack: [near] }: Bounds, latest: number): Push[] {
  const step = (AHEAD * (target.period ?? own.period ?? LONG)) / GLIMPSES;
  const apart = (ut: number): number => (ut < from || ut > latest ? Infinity : v3.dist(propagate(own, ut).r, propagate(target, ut).r));
  const all = Array.from({ length: GLIMPSES + 1 }, (_, i) => apart(from + i * step));
  return all.flatMap((far, i): Push[] => {
    if (far === Infinity || far > (all[i - 1] ?? Infinity) || far >= (all[i + 1] ?? Infinity)) return [];
    let [ut, least] = [from + i * step, far];
    for (let h = step / 2; h > FINE; h /= 2) for (const t of [ut - h, ut + h]) if (apart(t) < least) [ut, least] = [t, apart(t)];
    return least > near ? [] : [{ ut, dv: v3.sub(propagate(target, ut).v, propagate(own, ut).v) }];
  });
}

/**
 * The cheapest way to be where the target is, moving as it does, by `latest`. Where the two would not come to stand right in that time a
 * push along the way sets that right first. One that comes within `slack` of it as it flies needs only the last push. Whoever wants to arrive beside a ship aims at a point beside it on its orbit (`trailing`).
 */
export function toShip(own: Orbit, target: Orbit, bounds: Bounds, latest = bounds.from + Math.max(LONG, ROUNDS * (target.period ?? 0))): Meeting | null {
  const { from, patience } = bounds;
  const worth = (dv: number, end: number): number => dv + (patience * (end - from)) / HOUR;
  let best: Meeting | null = null;
  let least = Infinity;
  /** The trip from the orbit after a first push, or from the present one. */
  const consider = (nudge: Push | null, parts = PARTS): number => {
    const s = nudge && propagate(own, nudge.ut);
    const path = s && nudge ? after(own, s, nudge) : own;
    const before = 2 * PER_PUSH + (nudge ? v3.len(nudge.dv) + PER_PUSH : 0);
    if (nudge && apsesOf(path).rp < bounds.floor) return Infinity;
    const later = nudge ? { ...bounds, can: () => true } : bounds;
    const t = trip(path, target, later, latest, nudge?.ut ?? from, parts, worth);
    if (t === null) return Infinity;
    const cost = before + worth(t.dv, t.t2);
    if (cost < least) {
      least = cost;
      best = { first: nudge ?? { ut: t.t1, dv: t.dv1 }, dv: (nudge ? v3.len(nudge.dv) : 0) + t.dv, end: t.t2, match: { ut: t.t2, dv: t.dv2 } };
    }
    return cost;
  };
  for (const match of passes(own, target, bounds, latest)) {
    const dv = v3.len(match.dv);
    const cost = PER_PUSH + worth(dv, match.ut);
    if (cost >= least || !bounds.can(match.ut, match.dv)) continue;
    least = cost;
    best = { first: match, dv, end: match.ut, match };
  }
  consider(null);
  const { rp, ra } = apsesOf(target);
  if (own.period === null || !Number.isFinite(ra)) return best;
  const normal = target.conic.W;
  const line = v3.cross(own.conic.W, normal);
  if (v3.len(line) > 2 * SAME_PLANE) {
    for (const node of [unit(line), v3.neg(unit(line))]) {
      const ut = timeOfTrueAnomaly(own, conicTrueAnomaly(own.conic, node), from);
      if (ut === null) continue;
      const at = placeAt(own, ut);
      const dv = v3.sub(velocity(at, planeOver(at, normal), at.climb, at.level), at.v);
      if (bounds.can(ut, dv)) consider({ ut, dv });
    }
  }
  const ideal = idealTo(own, { rp, ra, normal });
  if (least <= DEAR * ideal + DEAR_BY) return best;
  // Now, or half a turn on; then finer about the best.
  let push: { ut: number; size: number } | null = null;
  const nudge = (ut: number, size: number): void => {
    const dv = v3.scale(unit(propagate(own, ut).v), size);
    if (!bounds.can(ut, dv)) return;
    const was = least;
    consider({ ut, dv }, GLANCE);
    if (least < was) push = { ut, size };
  };
  for (const size of NUDGES) {
    // (Each as soon as the craft can: one that has turned to a push finds it due, not a little later again.)
    let soon = from;
    while (!bounds.can(soon, v3.scale(unit(propagate(own, soon).v), size)) && soon < from + own.period) soon += SOONEST_STEP;
    for (let k = 0; k < 4; k++) nudge(soon + (k * own.period) / 4, size);
  }
  for (let width = 0.5; push !== null && width > 0.05; width /= 2) {
    const { ut, size }: { ut: number; size: number } = push;
    nudge(ut, size * (1 - width / 2));
    nudge(ut, size * (1 + width / 2));
  }
  return best;
}

const after = (own: Orbit, s: { r: Vec3; v: Vec3 }, push: Push): Orbit => makeOrbit(own.bodyId, own.mu, s.r, v3.add(s.v, push.dv), push.ut);

/** The point `distance` metres behind a ship on its orbit: it was there a moment ago. */
export function trailing(target: Orbit, distance: number, ut: number): Orbit {
  const s = propagate(target, ut);
  const back = propagate(target, ut - distance / v3.len(s.v));
  return makeOrbit(target.bodyId, target.mu, back.r, back.v, ut);
}

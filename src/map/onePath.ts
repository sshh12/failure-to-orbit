/**
 * THE PATH IN ONE FRAME. A trajectory past several bodies is a chain of legs, each a conic about its own body, and those bodies move
 * while the craft flies. Drawn each about where its body is now, the legs do not join, and the way to a moon ends beside the moon. So
 * the whole path is drawn as ONE body sees it, the home of the view: its own legs are their conics, and any other leg is the way the
 * craft makes as seen from there, past its body where that will be then.
 *
 * A leg that goes round once or more is a closed orbit to whoever looks at it. It keeps its conic, about the place its body has when
 * the leg begins, and once the craft is on it, about its body. A way are only one that goes on into another sphere of influence (from
 * where the leg before it ends) and one that begins near the home (its first time round: from there one sees the craft go, not the
 * orbit it goes on).
 *
 * Nothing is propagated here: the legs are the prediction's, and the places of the bodies follow from the orbits the snapshot states
 * and from the points where the prediction hands the craft from one body to another, is nearest to the body aimed at, or burns.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import type { CameraState } from '@/core/contracts/render';
import type { BodySnapshot, Marker, Patch, SimSnapshot } from '@/core/contracts/sim';
import { conicMaxTrueAnomaly, conicPosition, conicRadius, timeSincePeriapsis, type ConicElements } from '@/core/math/conic';
import { TWO_PI, wrapPi } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { isFullRevolution } from './anomalyTime';
import { mapFocusBodyId, viewExtentAt } from './bodyOrbits';

/**
 * The view goes over to the body above when the sphere of influence of its home fills less than this share of the picture's height. But
 * to the body above, the home moves while the craft crosses that sphere: not before that way fits the picture too, or the home's own
 * orbit nearly does (HOME_SHARE of its size).
 */
const SPHERE_SHARE = 1 / 3;
const HOME_SHARE = 0.3;
/** Most points of the way through one leg: a flight round the star, seen from a moon, goes round a thousand times with that. They go first where the way bends most. */
const MOST_POINTS = 800;
/** A leg about a body that the home itself goes round visits it when it comes this near, in shares of the sphere of influence. */
const NEAR_SHARE = 0.1;
/** Pieces a leg begins with for each time round; how far the middle of a piece may lie aside of its chord, and how long a piece may be, in shares of the chord and of the whole leg. */
const PIECES = 24;
const ASIDE = 0.004;
const LONGEST = 1 / 48;
const DEEPEST = 10;

/** The way of a craft past a moving body, as the home of the view sees it: places relative to the home's centre, by time. */
export interface Way {
  n: number;
  t: Float64Array;
  x: Float64Array;
  y: Float64Array;
  z: Float64Array;
}

/** The moment a leg is nearest to its body, how near it is (m from the centre), and where that body is then, relative to the home's centre. */
export interface Visit {
  ut: number;
  r: number;
  at: Vec3;
}

export interface Leg {
  /** Where the leg's conic stands: its body's place relative to the home's centre when the leg begins, or now once it has begun. */
  at: Vec3;
  /** Set when the leg is no conic to the home of the view. */
  way: Way | null;
  visit: Visit | null;
  /** Behind a flyby: a breath more or less before it sends the craft somewhere else. */
  behind: boolean;
  /** Behind a burn still to be made and a change of sphere after it: what is flown there comes near what is planned, and no nearer. */
  about: boolean;
}

/** The body whose view of the path is drawn: the map's focus, or, for a path that leaves its sphere, the body above it once the picture is much larger than that sphere. */
export function homeOf(s: SimSnapshot, defs: DefLibrary, camera: Pick<CameraState, 'positionRoot' | 'fovY' | 'focusBodyId' | 'focusVesselId'>): string {
  let home = mapFocusBodyId(s, camera);
  const within = (id: string, above: string): boolean => {
    for (let b: string | null = id, guard = 0; b !== null && guard < 16; b = defs.bodies[b]?.parent ?? null, guard++) if (b === above) return true;
    return false;
  };
  const lists = [s.patches.current, s.patches.planned];
  const leaves = (id: string): boolean => lists.some((l) => l.some((p) => !within(p.bodyId, id)));
  /** How long the craft takes to cross the sphere of a body, at the longest. */
  const crossing = (id: string): number => {
    let most = 0;
    for (const l of lists) l.forEach((p, i) => (most = within(p.bodyId, id) && l[i + 1] && !within(l[i + 1]!.bodyId, id) ? Math.max(most, p.tEnd - p.tStart) : most));
    return most;
  };
  for (let guard = 0; guard < 16; guard++) {
    const b = s.bodies.find((x) => x.id === home);
    const above = defs.bodies[home]?.parent ?? null;
    if (!b || !b.orbit || above === null || b.soiRadius === null || !leaves(home)) break;
    const size = b.orbit.p / Math.abs(1 - b.orbit.e * b.orbit.e);
    const moves = b.orbit.period === null ? 0 : (TWO_PI * size * crossing(home)) / b.orbit.period;
    if (!(viewExtentAt(camera, b.rRoot) > Math.max(b.soiRadius / SPHERE_SHARE, Math.min(moves, HOME_SHARE * size)))) break;
    home = above;
  }
  return home;
}

/** Place on a closed orbit at `ut`, relative to its body. (A body on an open one stays where it is.) */
function placeOn(c: ConicElements, ut: number): Vec3 | null {
  if (c.period === null) return null;
  const m = wrapPi((TWO_PI * (ut - c.tPeriapsis)) / c.period);
  let ecc = c.e < 0.8 ? m : Math.PI * Math.sign(m || 1);
  for (let i = 0; i < 20; i++) {
    const d = (ecc - c.e * Math.sin(ecc) - m) / (1 - c.e * Math.cos(ecc));
    ecc -= d;
    if (Math.abs(d) < 1e-12) break;
  }
  const a = c.p / (1 - c.e * c.e);
  return v3.addScaled(v3.scale(c.P, a * (Math.cos(ecc) - c.e)), c.Q, a * Math.sqrt(1 - c.e * c.e) * Math.sin(ecc));
}

/** Where a craft on the conic of `p` is at `ut`, relative to its body; null on a conic too near to a parabola or a line. */
export function positionAt(p: Patch, ut: number): Vec3 | null {
  const c = p.conic;
  if (!(c.p > 0)) return null;
  if (c.period !== null) return placeOn(c, ut);
  if (!(c.e > 1 + 1e-9)) return null;
  const a = c.p / (c.e * c.e - 1);
  const m = Math.sqrt(c.mu / (a * a * a)) * (ut - c.tPeriapsis);
  let h = Math.asinh(m / c.e);
  for (let i = 0; i < 30; i++) {
    const d = (c.e * Math.sinh(h) - h - m) / (c.e * Math.cosh(h) - 1);
    h -= d;
    if (Math.abs(d) < 1e-12) break;
  }
  return v3.addScaled(v3.scale(c.P, a * (c.e - Math.cosh(h))), c.Q, a * Math.sqrt(c.e * c.e - 1) * Math.sinh(h));
}

/**
 * Where a body truly is at `ut`, against the orbit stated of it now: `late` seconds further on it, and `off` beside that place (outward,
 * onward and across). Orbits turn and change slowly, and a craft that is handed over there lays the place down to a metre.
 */
interface Pin {
  ut: number;
  late: number;
  off: Vec3;
}

const between = (a: number, b: number, x: number): number => a + (b - a) * x;

/** Where the bodies of a snapshot will be, as its body `homeId` sees them. */
export class Places {
  private readonly bodies = new Map<string, BodySnapshot>();
  private readonly above = new Map<string, string | null>();
  /** What the stated orbits miss of the stated places now, by body: the path begins where the craft is. */
  private readonly off = new Map<string, Vec3>();
  private readonly pins = new Map<string, Pin[]>();

  constructor(
    s: SimSnapshot,
    defs: DefLibrary,
    readonly homeId: string,
  ) {
    for (const b of s.bodies) {
      this.bodies.set(b.id, b);
      this.above.set(b.id, defs.bodies[b.id]?.parent ?? null);
    }
    const home = this.bodies.get(homeId)?.rRoot ?? v3.zero();
    for (const b of s.bodies) this.off.set(b.id, v3.sub(v3.sub(b.rRoot, home), v3.sub(this.fromRoot(b.id, s.ut), this.fromRoot(homeId, s.ut))));
    for (const list of [s.patches.current, s.patches.planned, s.patches.kept ?? []]) {
      list.forEach((p, i) => {
        if (i > 0) this.handOver(list[i - 1]!, p, s.ut);
        for (const m of p.markers) if ((m.kind === 'closestApproach' || m.kind === 'maneuverNode') && m.otherBodyId !== undefined && m.otherR) this.pin(m.otherBodyId, m.ut, m.otherR, s.ut);
      });
    }
    for (const pins of this.pins.values()) pins.sort((a, b) => a.ut - b.ut);
  }

  /** Where the leg `a` ends the leg `b` begins, about another body: that says where the one body is from the other. */
  private handOver(a: Patch, b: Patch, now: number): void {
    const enters = a.endReason === 'soiEnter';
    if ((!enters && a.endReason !== 'soiExit') || a.nextBodyId !== b.bodyId || !(a.conic.p > 0) || !(b.conic.p > 0)) return;
    const apart = v3.sub(conicPosition(a.conic, a.nuEnd), conicPosition(b.conic, b.nuStart));
    this.pin(enters ? b.bodyId : a.bodyId, a.tEnd, enters ? apart : v3.neg(apart), now);
  }

  /** The prediction says that the body is `at` at `ut`, relative to the one above it. */
  private pin(id: string, ut: number, at: Vec3, now: number): void {
    const c = this.bodies.get(id)?.orbit;
    if (!c || c.period === null || ut < now + 1) return;
    const nu = Math.atan2(v3.dot(at, c.Q), v3.dot(at, c.P));
    const late = (c.period / TWO_PI) * wrapPi((TWO_PI * (c.tPeriapsis + timeSincePeriapsis(c, nu) - ut)) / c.period);
    const on = placeOn(c, ut + late)!;
    const miss = v3.sub(at, on);
    const up = v3.normalize(on);
    let pins = this.pins.get(id);
    if (!pins) this.pins.set(id, (pins = [{ ut: now, late: 0, off: v3.zero() }]));
    if (!pins.some((p) => Math.abs(p.ut - ut) < 1)) pins.push({ ut, late, off: { x: v3.dot(miss, up), y: v3.dot(miss, v3.cross(c.W, up)), z: v3.dot(miss, c.W) } });
  }

  /** Where the body is on its orbit about the one above it. */
  private onOrbit(id: string, ut: number): Vec3 | null {
    const orbit = this.bodies.get(id)?.orbit;
    const pins = this.pins.get(id);
    if (!orbit) return null;
    if (!pins || pins.length < 2 || ut <= pins[0]!.ut) return placeOn(orbit, ut);
    const next = pins.findIndex((p) => p.ut >= ut);
    const last = pins[pins.length - 1]!;
    // (Behind the last one it goes on being late at the same rate.)
    const [a, b] = next > 0 ? [pins[next - 1]!, pins[next]!] : [pins[0]!, last];
    const x = (ut - a.ut) / (b.ut - a.ut);
    const off = next > 0 ? v3.addScaled(a.off, v3.sub(b.off, a.off), x) : last.off;
    const at = placeOn(orbit, ut + between(a.late, b.late, x));
    if (!at) return null;
    const up = v3.normalize(at);
    return v3.addScaled(v3.addScaled(v3.addScaled(at, up, off.x), v3.cross(orbit.W, up), off.y), orbit.W, off.z);
  }

  private fromRoot(id: string, ut: number): Vec3 {
    let sum = v3.zero();
    for (let b: string | null | undefined = id, guard = 0; b != null && guard < 16; b = this.above.get(b), guard++) {
      const at = this.onOrbit(b, ut);
      if (at) sum = v3.add(sum, at);
    }
    return sum;
  }

  /** The centre of body `id` at `ut`, relative to that of the home then. */
  of(id: string, ut: number): Vec3 {
    if (id === this.homeId) return v3.zero();
    return v3.add(v3.sub(this.fromRoot(id, ut), this.fromRoot(this.homeId, ut)), this.off.get(id) ?? v3.zero());
  }

  /** Whether body `id` goes round the home, or round one that does. */
  isBelowHome(id: string): boolean {
    for (let b = this.above.get(id), guard = 0; b != null && guard < 16; b = this.above.get(b), guard++) if (b === this.homeId) return true;
    return false;
  }

  sphereOf(id: string): number | null {
    return this.bodies.get(id)?.soiRadius ?? null;
  }
}

/** UT at the unwrapped true anomaly `nu` of a leg. */
function timeAt(p: Patch, nu: number): number {
  const since = (x: number): number => {
    const turns = Math.round(x / TWO_PI);
    return timeSincePeriapsis(p.conic, x - TWO_PI * turns) + (p.conic.period !== null ? turns * p.conic.period : 0);
  };
  return p.tStart + since(nu) - since(p.nuStart);
}

function wayOf(p: Patch, places: Places): Way {
  const lim = p.conic.period === null ? conicMaxTrueAnomaly(p.conic) - 1e-7 : Infinity;
  const goesOn = p.endReason === 'soiEnter' || p.endReason === 'soiExit';
  const from = Math.max(-lim, Math.min(lim, p.nuStart));
  const to = Math.max(from, Math.min(lim, goesOn ? p.nuEnd : Math.min(p.nuEnd, from + TWO_PI)));
  /** A place of the way; `fine`: the piece that ends there needs no point between. */
  const at = (nu: number): { nu: number; t: number; r: Vec3; fine: boolean } => {
    const t = timeAt(p, nu);
    return { nu, t, r: v3.add(conicPosition(p.conic, nu), places.of(p.bodyId, t)), fine: false };
  };
  type At = ReturnType<typeof at>;
  const n = Math.max(4, Math.ceil((PIECES * (to - from)) / TWO_PI));
  const first: At[] = [];
  for (let i = 0; i <= n; i++) first.push(at(from + ((to - from) * i) / n));
  let size = 0;
  for (const x of first) size = Math.max(size, v3.dist(x.r, first[0]!.r));
  let left = MOST_POINTS - n;
  /** The place half way through a piece, when the way bends away from its chord or it is long: it is split there. */
  const middle = (a: At, b: At): At | null => {
    const long = v3.dist(a.r, b.r);
    if (!(long > 0)) return null;
    const m = at((a.nu + b.nu) / 2);
    const chord = v3.sub(b.r, a.r);
    const share = Math.max(0, Math.min(1, v3.dot(v3.sub(m.r, a.r), chord) / (long * long)));
    return long > LONGEST * size || v3.dist(m.r, v3.addScaled(a.r, chord, share)) > ASIDE * long ? m : null;
  };
  let out = first;
  for (let depth = 0; depth < DEEPEST && left > 0; depth++) {
    const finer = [out[0]!];
    for (let i = 1; i < out.length; i++) {
      const b = out[i]!;
      const m = b.fine || left <= 0 ? null : middle(out[i - 1]!, b);
      if (m) {
        finer.push(m);
        left--;
      } else b.fine = true;
      finer.push(b);
    }
    if (finer.length === out.length) break;
    out = finer;
  }
  const way: Way = { n: out.length, t: new Float64Array(out.length), x: new Float64Array(out.length), y: new Float64Array(out.length), z: new Float64Array(out.length) };
  out.forEach((x, i) => {
    way.t[i] = x.t;
    way.x[i] = x.r.x;
    way.y[i] = x.r.y;
    way.z[i] = x.r.z;
  });
  return way;
}

/** When a leg is nearest to its body, and how near. */
function nearest(p: Patch): { ut: number; r: number } {
  const turn = Math.ceil(p.nuStart / TWO_PI) * TWO_PI;
  if (turn <= p.nuEnd) return { ut: timeAt(p, turn), r: conicRadius(p.conic, 0) };
  const [a, b] = [conicRadius(p.conic, p.nuStart), conicRadius(p.conic, p.nuEnd)];
  return a <= b ? { ut: p.tStart, r: a } : { ut: p.tEnd, r: b };
}

/** The legs of one list of patches as the home of the view sees them. */
export function legsOf(list: readonly Patch[], places: Places): Leg[] {
  const near = (p: Patch): boolean => {
    const r = positionAt(p, p.tStart);
    return r !== null && v3.len(v3.add(places.of(p.bodyId, p.tStart), r)) < (places.sphereOf(places.homeId) ?? 0) / SPHERE_SHARE;
  };
  let node: string | undefined;
  let inside = false;
  let past = false;
  let about = false;
  const legs = list.map((p, i) => {
    const prev = list[i - 1];
    if (prev?.afterNodeId !== undefined && (prev.endReason === 'soiEnter' || prev.endReason === 'soiExit')) about = true;
    if (p.afterNodeId !== node) inside = past = false;
    else if (prev?.endReason === 'soiEnter') inside = true;
    else if (prev?.endReason === 'soiExit' && inside) past = true;
    node = p.afterNodeId;
    const leg: Leg = { at: places.of(p.bodyId, p.tStart), way: null, visit: null, behind: past, about };
    if (p.bodyId === places.homeId) return leg;
    const conic = p.conic.p > 0;
    const stays = conic && isFullRevolution(p) && p.endReason !== 'soiEnter' && p.endReason !== 'soiExit';
    const round = stays && !near(p);
    if (conic && !round) leg.way = wayOf(p, places);
    const sphere = places.sphereOf(p.bodyId);
    if (sphere === null) return leg;
    const below = places.isBelowHome(p.bodyId);
    // (Who goes into an orbit there is there from its first moment on.)
    const low = !conic ? { ut: p.tStart, r: 0 } : round || (stays && below) ? { ut: p.tStart, r: conicRadius(p.conic, 0) } : nearest(p);
    if (below || low.r < NEAR_SHARE * sphere || prev?.endReason === 'soiEnter') leg.visit = { ut: low.ut, r: low.r, at: places.of(p.bodyId, low.ut) };
    return leg;
  });
  // (Legs that only a burn parts are one visit, unless the craft goes round before it: where it comes nearest, or where it stays.)
  for (let i = legs.length - 1; i > 0; i--) {
    const [a, b, p] = [legs[i - 1]!, legs[i]!, list[i]!];
    if (!a.visit || !b.visit || list[i - 1]!.endReason !== 'maneuver' || list[i - 1]!.bodyId !== p.bodyId || isFullRevolution(list[i - 1]!)) continue;
    if (b.visit.r <= a.visit.r || (p.endReason !== 'soiEnter' && p.endReason !== 'soiExit')) a.visit = null;
    else b.visit = null;
  }
  return legs;
}

/** Where a mark of a leg is drawn, relative to the home's centre: on the leg, at its own time. */
export function placeOfMark(m: Marker, p: Patch, leg: Leg, places: Places): Vec3 {
  return v3.add(m.bodyId === p.bodyId && !leg.way ? leg.at : places.of(m.bodyId, m.ut), m.r);
}

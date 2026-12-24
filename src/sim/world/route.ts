/**
 * WHERE A SHIP ON A ROUTE IS: a closed line of great-circle straights joined by arcs, on the sphere of the sea, sailed at one speed.
 * A function of the tick alone, so the server and every page have her at the same place without a word, a hundred years from now too:
 * a lap is a whole number of ticks and nothing is added up. Heave and roll are the sea's and come on top.
 */
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { RouteDef } from '@/core/contracts/things';
import type { Motion } from '@/core/contracts/frames';
import { DEG } from '@/core/math/scalar';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { dirFromLatLon } from '../frames/bodyFrames';

/** A piece of a circle on the unit sphere; a straight is the widest there is. `c` + (`x` cos a + `y` sin a) is the direction at angle a from its beginning. */
interface Piece {
  /** Metres along the line where it begins. */
  from: number;
  c: Vec3;
  x: Vec3;
  y: Vec3;
  /** Of its circle, m. */
  radius: number;
  /** Heading to the left for each metre, rad/m. */
  bend: number;
}

export interface Route {
  id: string;
  body: string;
  /** Of the sea, m from the body's centre. */
  radius: number;
  /** Once round, m. */
  length: number;
  pieces: readonly Piece[];
}

/** A corner straighter than this has no arc. */
const STRAIGHT_ON = 1e-9;
const TAU = 2 * Math.PI;

/** The line of a route on a sea `radius` metres from the body's centre. The loader has seen to it that the turns fit between the corners. */
export function layRoute(def: RouteDef, radius: number): Route {
  const at = def.points.map((p) => dirFromLatLon(p.lat * DEG, p.lon * DEG));
  const n = at.length;
  // Poles of the straights: to the left of who sails along them. By the difference of the two corners: they are so near to each
  // other, seen from the middle of the body, that the product of the two themselves is micrometres off where a turn begins.
  const poles = at.map((a, i) => v3.normalize(v3.cross(a, v3.sub(at[(i + 1) % n]!, a))));
  const rho = def.turnRadius / radius;
  const turns = at.map((corner, i) => {
    const n1 = poles[(i + n - 1) % n]!;
    const n2 = poles[i]!;
    if (v3.angle(n1, n2) < STRAIGHT_ON) return { begin: corner, end: corner, arc: null };
    const left = Math.sign(v3.dot(v3.cross(n1, n2), corner));
    // The centre is `rho` from both straights, on the inner side of the corner.
    const across = v3.add(n1, n2);
    const k = (left * Math.sin(rho)) / (1 + v3.dot(n1, n2));
    const c = v3.normalize(v3.addScaled(v3.scale(across, k), corner, Math.sqrt(1 - k * k * v3.lenSq(across))));
    const touch = (pole: Vec3): Vec3 => v3.normalize(v3.reject(c, pole));
    const begin = touch(n1);
    const end = touch(n2);
    // Twice: what is left of `c` after the first time is nothing beside `c` and micrometres beside a turn.
    const x = v3.normalize(v3.reject(v3.normalize(v3.reject(begin, c)), c));
    const y = v3.scale(v3.cross(c, x), left);
    const angle = (Math.atan2(v3.dot(end, y), v3.dot(end, x)) + TAU) % TAU;
    return { begin, end, arc: { c, x, y, left, angle } };
  });
  const pieces: Piece[] = [];
  let length = 0;
  for (let i = 0; i < n; i++) {
    const { arc, end } = turns[i]!;
    if (arc) {
      const r = Math.sin(rho);
      pieces.push({ from: length, c: v3.scale(arc.c, Math.cos(rho)), x: v3.scale(arc.x, r), y: v3.scale(arc.y, r), radius: radius * r, bend: (arc.left * Math.cos(rho)) / (radius * r) });
      length += radius * r * arc.angle;
    }
    const pole = poles[i]!;
    const y = v3.cross(pole, end);
    const next = turns[(i + 1) % n]!.begin;
    pieces.push({ from: length, c: v3.zero(), x: end, y, radius, bend: 0 });
    length += radius * Math.max(0, Math.atan2(v3.dot(next, y), v3.dot(next, end)));
  }
  return { id: def.id, body: def.body, radius, length, pieces };
}

/** A route at a speed. `lap`: ticks of one round; `ahead`: ticks of its share of the lap ahead; `speed`: what the whole number of ticks makes of the one asked for, m/s. */
export interface Sailing {
  route: Route;
  lap: number;
  ahead: number;
  speed: number;
}

export function sailing(route: Route, speed: number, phase = 0): Sailing {
  const lap = Math.max(1, Math.round((TICKS_PER_SECOND * route.length) / speed));
  return { route, lap, ahead: Math.round(phase * lap), speed: (route.length * TICKS_PER_SECOND) / lap };
}

/** Where who sails it is at a tick, which may be a quarter of one: +y ahead, +x to starboard, +z up, the origin on still water. In the axes that turn with the body. */
export function sailingAt({ route, lap, ahead, speed }: Sailing, tick: number): Motion {
  // Ticks and quarters of them are exact in a float64, and so is the remainder.
  const into = (((tick % lap) + ahead) % lap + lap) % lap;
  const s = route.length * (into / lap);
  const { pieces } = route;
  let lo = 0;
  let hi = pieces.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (pieces[mid]!.from <= s) lo = mid;
    else hi = mid - 1;
  }
  const { c, x, y, from, radius, bend } = pieces[lo]!;
  const a = (s - from) / radius;
  const cos = Math.cos(a);
  const sin = Math.sin(a);
  const up = v3.normalize({ x: c.x + x.x * cos + y.x * sin, y: c.y + x.y * cos + y.y * sin, z: c.z + x.z * cos + y.z * sin });
  const forward = v3.normalize({ x: y.x * cos - x.x * sin, y: y.y * cos - x.y * sin, z: y.z * cos - x.z * sin });
  return {
    p: v3.scale(up, route.radius),
    q: quat.fromBasis(v3.cross(forward, up), forward, up),
    v: v3.scale(forward, speed),
    // The bow goes down with the curve of the sea and round with the curve of the line.
    w: { x: -speed / route.radius, y: 0, z: speed * bend },
  };
}

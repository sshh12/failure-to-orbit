/**
 * STRIPS: what is landed on, taxied along, parked on and driven along, as one shape, whether it is a runway of a site or the deck of a
 * ship. The files give outlines and earthworks; here they become lines with a width, in the axes of the part or in those that turn with
 * the body, and lanes that meet become one net. Read once, for everybody who plans or follows a way.
 */
import type { BodyDef, DefLibrary, EarthworkDef, LaunchSiteDef, PartDef } from '@/core/contracts/defs';
import type { DriveDef } from '@/core/contracts/form';
import type { Strip } from '@/core/contracts/plan';
import { padLocationOf, padsOf } from '@/core/defs/sites';
import { latLonToDir } from '@/core/geo/cubeSphere';
import { overPlane, roundedLine, tangentFrame } from '@/core/geo/tangentPlane';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';

/** Where a pilot aims, m, and how steeply they come down, where the data does not say. A deck is short and its wires are near its beginning. */
const ON_GROUND = { aim: 150, glideDeg: 3 };
const ON_DECK = { aim: 57, glideDeg: 3.5 };
/** Ends of lanes this near to each other are one place, m. */
const SAME = 1;
/** Two ways this far above each other do not meet: one is a bridge. */
const HEADROOM = 2.5;

export interface PartStrip extends Strip {
  /** Instance id of the part in whose axes it is. */
  part: string;
  /** Vehicle kinds that may use it; null = all. */
  accepts: readonly string[] | null;
}

export interface GroundStrip extends Strip {
  site: string;
  /** false: laid on the ground as it is, whose height is to be asked; the axis is at the level of its pad or site. */
  levelled: boolean;
}

/** The strips of a vehicle's parts that stand still on them: decks, stands, lanes, catapults, berths. */
export function stripsOfVehicle(defs: Pick<DefLibrary, 'vehicles' | 'parts'>, vehicle: string): PartStrip[] {
  const out: PartStrip[] = [];
  for (const { id: part, def } of defs.vehicles[vehicle]!.parts) {
    for (const d of (defs.parts[def] as PartDef).form?.drive ?? []) {
      if (d.role === undefined || (d.axis?.length ?? 0) < 2 || d.on !== undefined) continue;
      const axis = d.axis!.map(v3.fromTuple);
      const deck = d.role === 'landing' ? { aim: d.aim ?? ON_DECK.aim, glide: (d.glide ?? ON_DECK.glideDeg) * DEG } : { aim: 0, glide: 0 };
      out.push({ id: d.id, role: d.role, axis, width: widthOf(d, axis), ...deck, part, accepts: d.accepts ?? null });
    }
  }
  return out;
}

/**
 * The strips of a site: its works and those of its pads that have markings to follow, along the very line that is paved. A work of a
 * pad is known as `<pad>/<work>`: every pad has its first road.
 */
export function stripsOfSite(body: BodyDef, site: LaunchSiteDef): GroundStrip[] {
  const out: GroundStrip[] = [];
  /** `datum`: what stated heights are over. `level`: where a work without heights is taken to lie. */
  const add = (works: readonly EarthworkDef[] | undefined, latDeg: number, lonDeg: number, datum: number | null, level: number, prefix: string): void => {
    const plane = tangentFrame(latLonToDir(latDeg * DEG, lonDeg * DEG));
    for (const w of works ?? []) {
      const kind = w.markings?.kind;
      const role = kind === 'runway' ? 'landing' : kind === 'taxiway' || kind === 'road' ? 'lane' : null;
      if (role === null) continue;
      const line = lineOf(w);
      const axis = line.map(({ x, y, h }) => v3.scale(overPlane(plane, body.radius, x, y), body.radius + (h === null || datum === null ? level + (h ?? 0) : datum + h)));
      const down = role === 'landing' ? { aim: Math.min(ON_GROUND.aim, lengthOf(axis) / 4), glide: ON_GROUND.glideDeg * DEG } : { aim: 0, glide: 0 };
      out.push({ id: prefix + w.id, role, axis, width: w.width, ...down, site: site.id, levelled: datum !== null && line[0]!.h !== null });
    }
  };
  const { padElevation, latDeg, lonDeg } = site.location;
  const level = typeof padElevation === 'number' ? padElevation : 0;
  for (const pad of padsOf(site)) {
    const at = padLocationOf(site, pad.id);
    const own = typeof at.padElevation === 'number' ? at.padElevation : null;
    add(pad.earthworks, at.latDeg, at.lonDeg, own, own ?? level, `${pad.id}/`);
  }
  add(site.earthworks, latDeg, lonDeg, 0, level, '');
  return out;
}

/** The middle of a work, in the plane of its owner, with the heights it states. */
function lineOf(w: EarthworkDef): { x: number; y: number; h: number | null }[] {
  if (w.kind === 'area') {
    const x = (Math.sin(w.headingDeg * DEG) * w.length) / 2;
    const y = (Math.cos(w.headingDeg * DEG) * w.length) / 2;
    return [
      { x: w.east - x, y: w.north - y, h: w.heights?.[0] ?? null },
      { x: w.east + x, y: w.north + y, h: w.heights?.[1] ?? null },
    ];
  }
  const last = w.points.length - 1;
  return roundedLine(w.points, w.bend).map(({ x, y, knot }) => {
    const i = Math.min(Math.floor(knot), last - 1);
    const a = w.points[i]![2];
    const b = w.points[i + 1]![2];
    return { x, y, h: a === undefined || b === undefined ? null : a + (b - a) * (knot - i) };
  });
}

/** Twice the way from the line to the nearer edge of the outline, where it is narrowest. */
function widthOf(d: DriveDef, axis: readonly Vec3[]): number {
  const outline = d.outline.map(v3.fromTuple);
  let width = Infinity;
  for (let i = 0; i + 1 < axis.length; i++) {
    const t = v3.normalize(v3.sub(axis[i + 1]!, axis[i]!));
    const middle = v3.lerp(axis[i]!, axis[i + 1]!, 0.5);
    // Where the edges cross the plane square to the line at its middle.
    let nearest = Infinity;
    outline.forEach((a, k) => {
      const b = outline[(k + 1) % outline.length]!;
      const da = v3.dot(v3.sub(a, middle), t);
      const db = v3.dot(v3.sub(b, middle), t);
      if (da * db < 0 || (da === 0 && db !== 0)) nearest = Math.min(nearest, v3.dist(middle, v3.lerp(a, b, da / (da - db))));
    });
    width = Math.min(width, 2 * nearest);
  }
  return Number.isFinite(width) ? width : 0;
}

/** A strip used from its other end. */
export const directed = <S extends Strip>(strip: S, from: 'start' | 'end'): S => (from === 'start' ? strip : { ...strip, axis: [...strip.axis].reverse() });

export function lengthOf(axis: readonly Vec3[]): number {
  let l = 0;
  for (let i = 0; i + 1 < axis.length; i++) l += v3.dist(axis[i]!, axis[i + 1]!);
  return l;
}

/** The point `s` metres along a line, and the way it goes there. */
export function pointAt(axis: readonly Vec3[], s: number): { p: Vec3; ahead: Vec3 } {
  let i = 0;
  let rest = s;
  let l = v3.dist(axis[0]!, axis[1]!);
  while (rest > l && i + 2 < axis.length) {
    rest -= l;
    i++;
    l = v3.dist(axis[i]!, axis[i + 1]!);
  }
  const ahead = v3.normalize(v3.sub(axis[i + 1]!, axis[i]!));
  return { p: v3.addScaled(axis[i]!, ahead, Math.min(Math.max(rest, 0), l)), ahead };
}

/** The part of a line between two distances along it, both ends in it. */
function cut(axis: readonly Vec3[], from: number, to: number): Vec3[] {
  const out = [pointAt(axis, from).p];
  let s = 0;
  for (let i = 1; i + 1 < axis.length; i++) {
    s += v3.dist(axis[i - 1]!, axis[i]!);
    if (s > from + 1e-6 && s < to - 1e-6) out.push(axis[i]!);
  }
  out.push(pointAt(axis, to).p);
  return out;
}

/** Which way is up at a point: out of a deck, or out of the ground. */
export type Upward = (p: Vec3) => Vec3;
export const upFromGround: Upward = v3.normalize;

/** Metres between two points seen from above; null = there is room for a bridge between them. */
function apart(p: Vec3, q: Vec3, up: Vec3): number | null {
  const d = v3.sub(q, p);
  return Math.abs(v3.dot(d, up)) < HEADROOM ? v3.len(v3.reject(d, up)) : null;
}

/** The place of a line nearest to a point, seen from above, and metres along the line to it. */
function nearestOn(axis: readonly Vec3[], p: Vec3, up: Upward): { distance: number; at: number } | null {
  let best: { distance: number; at: number } | null = null;
  const n = up(p);
  let s = 0;
  for (let i = 0; i + 1 < axis.length; i++) {
    const leg = v3.sub(axis[i + 1]!, axis[i]!);
    const l = v3.len(leg);
    const flat = v3.reject(leg, n);
    const t = Math.min(1, Math.max(0, v3.dot(v3.sub(p, axis[i]!), flat) / v3.lenSq(flat)));
    const distance = apart(p, v3.addScaled(axis[i]!, leg, t), n);
    if (distance !== null && (!best || distance < best.distance)) best = { distance, at: s + t * l };
    s += l;
  }
  return best;
}

/** Where two lines cross, seen from above: metres along each. */
function crossings(a: readonly Vec3[], b: readonly Vec3[], up: Upward): [number, number][] {
  const out: [number, number][] = [];
  let sa = 0;
  for (let i = 0; i + 1 < a.length; i++) {
    const u = v3.sub(a[i + 1]!, a[i]!);
    const lu = v3.len(u);
    const n = up(a[i]!);
    let sb = 0;
    for (let k = 0; k + 1 < b.length; k++) {
      const v = v3.sub(b[k + 1]!, b[k]!);
      const lv = v3.len(v);
      const w = v3.sub(b[k]!, a[i]!);
      if (v3.len(w) <= lu + lv) {
        const turn = v3.dot(v3.cross(u, v), n);
        const s = v3.dot(v3.cross(w, v), n) / turn;
        const t = v3.dot(v3.cross(w, u), n) / turn;
        if (Math.abs(turn) > 1e-6 * lu * lv && s >= 0 && s <= 1 && t >= 0 && t <= 1 && apart(v3.addScaled(a[i]!, u, s), v3.addScaled(b[k]!, v, t), n) !== null) out.push([sa + s * lu, sb + t * lv]);
      }
      sb += lv;
    }
    sa += lu;
  }
  return out;
}

/** A stretch of a lane between two places where lanes meet. */
export interface Run {
  /** The lane it is of; null = from the end of a lane across the paving to the middle of the lane it ends on. */
  strip: string | null;
  /** Numbers of the places at its ends. */
  from: number;
  to: number;
  points: Vec3[];
  width: number;
  length: number;
}

/** Lanes that meet, as one net: the ways of a field, a harbour or a deck. */
export interface LaneNet {
  places: Vec3[];
  runs: Run[];
}

/** Lanes meet where their ends are together, where one ends on the paving of another, and where they cross. */
export function joinLanes(strips: readonly Strip[], up: Upward): LaneNet {
  const lanes = strips.filter((s) => s.role === 'lane');
  const lengths = lanes.map((l) => lengthOf(l.axis));
  /** Of every lane: metres along it where something meets it. */
  const stops = lengths.map((l) => [0, l]);
  const links: { a: number; sa: number; b: number; sb: number }[] = [];
  const stop = (lane: number, s: number): number => {
    const near = stops[lane]!.find((x) => Math.abs(x - s) < SAME);
    if (near !== undefined) return near;
    stops[lane]!.push(s);
    return s;
  };
  const link = (a: number, sa: number, b: number, sb: number): void => {
    links.push({ a, sa: stop(a, sa), b, sb: stop(b, sb) });
  };
  for (let a = 0; a < lanes.length; a++) {
    const la = lanes[a]!;
    for (let b = 0; b < lanes.length; b++) {
      if (a === b) continue;
      const lb = lanes[b]!;
      if (b > a) for (const [sa, sb] of crossings(la.axis, lb.axis, up)) link(a, sa, b, sb);
      for (const s of [0, lengths[a]!]) {
        const on = nearestOn(lb.axis, s === 0 ? la.axis[0]! : la.axis[la.axis.length - 1]!, up);
        if (on && on.distance <= Math.max(SAME, lb.width / 2)) link(a, s, b, on.at);
      }
    }
  }
  // Places are what the links hold together within a metre; a longer link is a run of its own, across the paving.
  const number = new Map<string, number>();
  const places: Vec3[] = [];
  const place = (lane: number, s: number): number => {
    const key = `${lane}/${s}`;
    let n = number.get(key);
    if (n === undefined) {
      const { p } = pointAt(lanes[lane]!.axis, s);
      n = places.findIndex((q) => (apart(p, q, up(p)) ?? SAME) < SAME);
      if (n < 0) n = places.push(p) - 1;
      number.set(key, n);
    }
    return n;
  };
  const runs: Run[] = [];
  lanes.forEach((l, i) => {
    const at = stops[i]!.sort((x, y) => x - y);
    for (let k = 0; k + 1 < at.length; k++) {
      runs.push({ strip: l.id, from: place(i, at[k]!), to: place(i, at[k + 1]!), points: cut(l.axis, at[k]!, at[k + 1]!), width: l.width, length: at[k + 1]! - at[k]! });
    }
  });
  const across = new Set<string>();
  for (const { a, sa, b, sb } of links) {
    const from = place(a, sa);
    const to = place(b, sb);
    const key = `${Math.min(from, to)}/${Math.max(from, to)}`;
    if (from === to || across.has(key)) continue;
    across.add(key);
    runs.push({ strip: null, from, to, points: [places[from]!, places[to]!], width: Math.min(lanes[a]!.width, lanes[b]!.width), length: v3.dist(places[from]!, places[to]!) });
  }
  return { places, runs };
}

/** Where a lane runs onto a strip that is landed on. */
export interface HoldShort {
  lane: string;
  strip: string;
  /** Which end of the lane is on the strip. */
  end: 'start' | 'end';
  /** Metres along the lane where whoever is on the way to the strip waits. */
  hold: number;
  /** Metres along the strip where the lane reaches it. */
  at: number;
}

/** The lines nobody passes while the strip is somebody's: the last points of the lanes that end on it that are `clear` metres off its edge. A lane that ends at the edge ends at its line. */
export function holdShortLines(strips: readonly Strip[], clear: number, up: Upward): HoldShort[] {
  const out: HoldShort[] = [];
  for (const strip of strips) {
    if (strip.role !== 'landing') continue;
    const edge = strip.width / 2;
    for (const lane of strips) {
      if (lane.role !== 'lane') continue;
      const length = lengthOf(lane.axis);
      for (const end of ['start', 'end'] as const) {
        const along = (back: number): number => (end === 'start' ? back : length - back);
        const from = (back: number): ReturnType<typeof nearestOn> => nearestOn(strip.axis, pointAt(lane.axis, along(back)).p, up);
        const on = from(0);
        if (!on || on.distance > edge + SAME) continue;
        let back = 0;
        while (back < length && (from(back)?.distance ?? Infinity) < edge + clear) back += SAME / 2;
        out.push({ lane: lane.id, strip: strip.id, end, hold: along(Math.min(back, length)), at: on.at });
      }
    }
  }
  return out;
}

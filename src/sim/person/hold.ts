/**
 * WHAT CARRIES SOMEBODY: a rung, a seat, a timed line. The holds are made here, for whoever judges that one may begin.
 *
 * `PersonHold` of a timed line: `item` names the line of the form, `then` where it leads. A station's path has its own id as `item` and
 * the station's in `then`, on the way in and, read backwards, on the way out. At a ladder both name the ladder, and `then.number` is the
 * end: 0 its foot, 1 its head. Without an item it is somebody getting up where they are, or going straight into a station.
 */
import type { FormDef, LadderDef, RailDef, StationDef } from '@/core/contracts/form';
import type { FrameRef } from '@/core/contracts/frames';
import type { PartKey } from '@/core/contracts/ids';
import type { Person, PersonHold, PersonRules } from '@/core/contracts/person';
import { v3, type Vec3 } from '@/core/math/vec3';
import { onFeet } from './afloat';

/** Seconds of getting up from the ground, and of climbing off a ladder. */
const GET_UP = 1.2;
const CLIMB_OFF = 0.8;
/** Between the climber's body and the rungs, m. */
const CLEAR = 0.05;

const NOWHERE: PartKey = { craft: '', part: '' };

const point = v3.fromTuple;

export const partFrame = (key: PartKey, joint?: string): FrameRef => ({ kind: 'part', craft: key.craft, part: key.part, ...(joint === undefined ? {} : { joint }) });
export const ladderOf = (form: FormDef | null, id: string): LadderDef | null => form?.ladders.find((l) => l.id === id) ?? null;
export const stationOf = (form: FormDef | null, id: string): StationDef | null => form?.stations.find((s) => s.id === id) ?? null;
export const lengthOfLadder = (l: LadderDef): number => v3.dist(point(l.from), point(l.to));

/** The soles of somebody `s` metres up. */
export function placeOn(l: LadderDef, s: number, rules: PersonRules): Vec3 {
  const from = point(l.from);
  const up = v3.normalize(v3.sub(point(l.to), from));
  return v3.addScaled(v3.addScaled(from, up, s), point(l.out), rules.size.r + CLEAR);
}

/** The place of a rail nearest to one in its axes, and how far along it that is. */
export function nearestOn(rail: RailDef, p: Vec3): { at: Vec3; s: number } {
  const points = rail.points.map(point);
  let best = { at: points[0]!, s: 0 };
  let s = 0;
  for (let i = 1; i < points.length; i++) {
    const [a, b] = [points[i - 1]!, points[i]!];
    const l = v3.dist(a, b);
    const k = l === 0 ? 0 : Math.min(1, Math.max(0, v3.dot(v3.sub(p, a), v3.sub(b, a)) / (l * l)));
    const at = v3.lerp(a, b, k);
    if (v3.dist(at, p) < v3.dist(best.at, p)) best = { at, s: s + k * l };
    s += l;
  }
  return best;
}

/** The points of a station's path, from outside to the seat. */
export const pathPoints = (station: StationDef | null, id: string): Vec3[] => station?.paths.find((x) => x.id === id)?.points.map(point) ?? [];

/** Nothing holds any more: falling, from here. */
export function letGo(p: Person): void {
  p.mode = 'air';
  p.hold = null;
  p.timers.coyote = 0;
}

/** Onto a timed line. The person is in the frame it is given in already. */
export function begin(p: Person, hold: PersonHold): void {
  onFeet(p);
  p.mode = 'path';
  p.hold = hold;
  p.v = v3.zero();
  p.timers.still = p.timers.tip = 0;
}

const lengthOf = (from: Vec3, line: readonly Vec3[]): number => line.reduce((l, x, i) => l + v3.dist(i === 0 ? from : line[i - 1]!, x), 0);

/** Seconds a way of `metres` takes; whoever runs is there in a part of it. */
const timeFor = (metres: number, rules: PersonRules, hurry: boolean): number => (rules.path.start + metres / rules.path.speed) / (hurry ? rules.path.hurry : 1);

/** The paths into a station and how far each begins from somebody at `from` (axes of the part), the nearest first. */
export const pathsFrom = (station: StationDef, from: Vec3): { path: StationDef['paths'][number]; reach: number }[] =>
  station.paths
    .filter((x) => x.points.length > 0)
    .map((path) => ({ path, reach: v3.dist(from, point(path.points[0]!)) }))
    .sort((a, b) => a.reach - b.reach);

/** The way into a station by one of its paths, for somebody at `from` (axes of the part). */
export function wayIn(station: StationDef, key: PartKey, number: number, pathId: string, from: Vec3, rules: PersonRules, hurry = false): PersonHold | null {
  const points = pathPoints(station, pathId);
  if (points.length === 0) return null;
  return { key, item: pathId, s: 0, then: { do: 'station', item: station.id, number }, length: timeFor(lengthOf(from, points), rules, hurry) };
}

/** The way out of a station by one of its paths. */
export function wayOut(station: StationDef, key: PartKey, pathId: string, rules: PersonRules, hurry = false): PersonHold | null {
  const points = pathPoints(station, pathId).reverse();
  if (points.length === 0) return null;
  return { key, item: pathId, s: 0, then: { do: 'stand', item: station.id, number: 0 }, length: timeFor(lengthOf(point(station.at), points), rules, hurry) };
}

/** Onto the end of a ladder that is nearer, for somebody at `from` (axes of what the ladder is on). */
export function wayOnto(ladder: LadderDef, key: PartKey, from: Vec3, rules: PersonRules): PersonHold {
  const [foot, head] = [placeOn(ladder, 0, rules), placeOn(ladder, lengthOfLadder(ladder), rules)];
  const number = v3.dist(from, head) < v3.dist(from, foot) ? 1 : 0;
  return { key, item: ladder.id, s: 0, then: { do: 'ladder', item: ladder.id, number }, length: timeFor(v3.dist(from, number === 1 ? head : foot), rules, false) };
}

/** Off a ladder at its foot (0) or head (1). */
export const wayOff = (ladder: LadderDef, key: PartKey, end: number): PersonHold => ({ key, item: ladder.id, s: 0, then: { do: 'stand', item: ladder.id, number: end }, length: CLIMB_OFF });

/** Up from the ground, or awake: `length` seconds of nothing else. */
export const gettingUp = (length = GET_UP): PersonHold => ({ key: NOWHERE, item: '', s: 0, then: { do: 'stand', item: '', number: 0 }, length });

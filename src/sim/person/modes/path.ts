/**
 * A TIMED LINE: into a seat and out of it, off a ladder's end, onto its first rung, up from the ground. It takes the time its length
 * says, whatever the hands do, so both sides know from the press when it ends.
 */
import type { FormDef } from '@/core/contracts/form';
import type { PersonHold, PersonRules } from '@/core/contracts/person';
import { v3, type Vec3 } from '@/core/math/vec3';
import { ladderOf, lengthOfLadder, letGo, pathPoints, placeOn, stationOf } from '../hold';
import type { Carried } from '../stride';
import { onLadder } from './ladder';
import { seatIn } from './station';

/** Sums of thirtieths are held against this. */
const TINY = 1e-9;
/** Somebody this near the line is on it, m. */
const ON_LINE = 1e-3;

/** Share of the way at a share of the time: it sets off and ends without a jerk. */
const eased = (u: number): number => u * u * u * (10 - u * (15 - 6 * u));

/** The points a path still has to go through, in the axes it is walked in. */
function lineOf(form: FormDef | null, hold: PersonHold, rules: PersonRules): Vec3[] {
  const to = hold.then!;
  if (form === null) return [];
  if (hold.item === '') {
    const station = to.do === 'station' ? stationOf(form, to.item) : null;
    return station === null ? [] : [v3.fromTuple(station.at)];
  }
  if (hold.item === to.item) {
    const ladder = ladderOf(form, hold.item);
    if (ladder === null) return [];
    if (to.do === 'ladder') return [placeOn(ladder, to.number === 0 ? 0 : lengthOfLadder(ladder), rules)];
    const end = to.number === 0 ? ladder.foot : ladder.head;
    return end === null ? [] : [v3.fromTuple(end)];
  }
  const points = pathPoints(stationOf(form, to.item), hold.item);
  return to.do === 'station' ? points : points.reverse();
}

/** Metres left from a place to the end. The first stretch leads from wherever one stood, so who is on none of the others is on that one. */
function left(at: Vec3, line: readonly Vec3[]): { on: number; way: number } {
  let rest = 0;
  for (let i = line.length - 1; i > 0; i--) {
    const [a, b] = [line[i - 1]!, line[i]!];
    const l = v3.dist(a, b);
    if (l < TINY) continue;
    const s = Math.min(l, Math.max(0, v3.dot(v3.sub(at, a), v3.sub(b, a)) / l));
    if (v3.dist(at, v3.lerp(a, b, s / l)) <= ON_LINE) return { on: i, way: rest + l - s };
    rest += l;
  }
  return { on: 0, way: rest + v3.dist(at, line[0]!) };
}

/** The place `way` metres before the end, for somebody who was on stretch `on` at `at`. */
function before(at: Vec3, line: readonly Vec3[], on: number, way: number): Vec3 {
  let rest = way;
  for (let i = line.length - 1; i > on; i--) {
    const l = v3.dist(line[i - 1]!, line[i]!);
    if (rest <= l) return l < TINY ? line[i]! : v3.lerp(line[i]!, line[i - 1]!, rest / l);
    rest -= l;
  }
  const l = v3.dist(at, line[on]!);
  return l < TINY ? line[on]! : v3.lerp(line[on]!, at, Math.min(1, rest / l));
}

export function path(c: Carried): void {
  const { p, rules, dt } = c;
  const hold = p.hold;
  const thing = hold === null || hold.key.craft === '' ? null : c.world.thing(hold.key);
  if (hold === null || hold.then === undefined || (hold.item !== '' && thing === null)) {
    letGo(p);
    return;
  }
  const line = lineOf(thing?.form ?? null, hold, rules);
  const T = hold.length ?? 0;
  const s = Math.min(T, hold.s + dt);
  const done = s >= T - TINY;
  if (line.length > 0) {
    const was = p.p;
    if (done) p.p = v3.clone(line[line.length - 1]!);
    else {
      const { on, way } = left(was, line);
      p.p = v3.clone(before(was, line, on, (way * (1 - eased(s / T))) / (1 - eased(hold.s / T))));
    }
    p.v = v3.scale(v3.sub(p.p, was), 1 / dt);
  } else p.v = v3.zero();
  hold.s = s;
  if (!done) return;
  p.v = v3.zero();
  const { then: to, key } = hold;
  if (to.do === 'station') seatIn(c, key, to.item);
  else if (to.do === 'ladder' && thing?.form) onLadder(p, thing.form, key, to.item, to.number === 0 ? 0 : Infinity, rules);
  else {
    p.mode = 'stand';
    p.hold = null;
  }
}

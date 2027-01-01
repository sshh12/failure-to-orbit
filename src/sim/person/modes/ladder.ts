/** ON A LADDER, OR ALONG A RAIL: hands hold the body to a line. It goes where the thing goes; the look stays free. */
import type { FormDef, LadderDef, RailDef } from '@/core/contracts/form';
import type { PartKey } from '@/core/contracts/ids';
import type { Person, PersonHold, PersonRules, SuitDef } from '@/core/contracts/person';
import { v3, type Vec3 } from '@/core/math/vec3';
import { faceAlong, setUp } from '../heading';
import { onFeet } from '../afloat';
import { begin, ladderOf, lengthOfLadder, letGo, nearestOn, partFrame, placeOn, wayOff } from '../hold';
import type { Carried } from '../stride';

const G = 9.80665;
/** A ladder goes on where the next one begins this near, m. */
const JOINED = 0.5;
/** Along a rail, m/s; how far under the hands the soles hang, share of the height. */
const RAIL_SPEED = 0.6;
const HANDS = 0.6;
/** Seconds of one step. */
const STEP = 1 / 30;

const point = v3.fromTuple;

const railOf = (form: FormDef, id: string): RailDef | null => form.rails.find((r) => r.id === id) ?? null;

/** Hands take hold `s` metres up; beyond its end is its end. */
export function onLadder(p: Person, form: FormDef, key: PartKey, item: string, s: number, rules: PersonRules): void {
  const l = ladderOf(form, item);
  if (l === null) return letGo(p);
  const at = Math.min(lengthOfLadder(l), Math.max(0, s));
  p.mode = 'ladder';
  p.hold = { key, item, s: at };
  p.frame = partFrame(key, l.on);
  p.v = v3.zero();
  p.q = null;
  p.p = placeOn(l, at, rules);
  setUp(p, v3.normalize(v3.sub(point(l.to), point(l.from))));
  faceAlong(p, v3.neg(point(l.out)));
}

/** Hands take hold of a rail `s` metres along it. The person is in its axes already, and is under it from here on: no step takes them there. */
export function onRail(p: Person, form: FormDef, key: PartKey, item: string, s: number, rules: PersonRules): void {
  const rail = railOf(form, item);
  if (rail === null) return letGo(p);
  onFeet(p);
  p.mode = 'ladder';
  p.hold = { key, item, s };
  p.p = placeUnder(rail, s, p.up, rules);
  p.v = v3.zero();
}

/** The soles of somebody who holds a rail `s` metres along it. */
function placeUnder(rail: RailDef, s: number, up: Vec3, rules: PersonRules): Vec3 {
  const points = rail.points.map(point);
  let rest = s;
  let hands = points[0]!;
  for (let i = 1; i < points.length; i++) {
    const l = v3.dist(points[i - 1]!, points[i]!);
    if (rest <= l || i === points.length - 1) {
      hands = v3.lerp(points[i - 1]!, points[i]!, l > 0 ? rest / l : 0);
      break;
    }
    rest -= l;
  }
  return v3.addScaled(hands, up, -HANDS * rules.size.h);
}

/** Somebody on a ladder or a rail is this near to where it has them, m. */
const ON_IT = 0.15;

/** The ladder that somebody is on whose soles are at `p`, in the axes of a part or of its joint, and how far up; `off`: from where it has them, m. */
export function ladderAt(form: FormDef, joint: string | undefined, p: Vec3, rules: PersonRules): { l: LadderDef; s: number; off: number } | null {
  let best: { l: LadderDef; s: number; off: number } | null = null;
  for (const l of form.ladders) {
    if ((l.on ?? '') !== (joint ?? '')) continue;
    const [foot, head] = [placeOn(l, 0, rules), placeOn(l, lengthOfLadder(l), rules)];
    const s = Math.min(lengthOfLadder(l), Math.max(0, v3.dot(v3.sub(p, foot), v3.normalize(v3.sub(head, foot)))));
    const off = v3.dist(p, placeOn(l, s, rules));
    if (off < (best?.off ?? ON_IT)) best = { l, s, off };
  }
  return best;
}

/** The same of a rail, for a body whose up is `up`. */
export function railAt(form: FormDef, joint: string | undefined, p: Vec3, up: Vec3, rules: PersonRules): { rail: RailDef; s: number; off: number } | null {
  let best: { rail: RailDef; s: number; off: number } | null = null;
  const hands = v3.addScaled(p, up, HANDS * rules.size.h);
  for (const rail of form.rails) {
    if (rail.points.length === 0 || (rail.on ?? '') !== (joint ?? '')) continue;
    const { at, s } = nearestOn(rail, hands);
    const off = v3.dist(at, hands);
    if (off < (best?.off ?? ON_IT)) best = { rail, s, off };
  }
  return best;
}

/** What comes at an end of a ladder, the foot (0) or the head (1), for somebody at `from`: the next one, or the way off. Null: it ends there. */
export function wayBeyond(form: FormDef, l: LadderDef, key: PartKey, end: 0 | 1, from: Vec3, rules: PersonRules): PersonHold | null {
  const next = nextOf(form, l, end);
  if (next === null) return (end === 1 ? l.head : l.foot) === null ? null : wayOff(l, key, end);
  const far = v3.dist(from, placeOn(next, end === 1 ? 0 : lengthOfLadder(next), rules));
  return { key, item: next.id, s: 0, then: { do: 'ladder', item: next.id, number: 1 - end }, length: far / rules.ladder.up + STEP };
}

export function ladder(c: Carried): void {
  const { p, input, rules, dt } = c;
  const hold = p.hold;
  const form = hold === null ? null : (c.world.thing(hold.key)?.form ?? null);
  const l = form === null ? null : ladderOf(form, hold!.item);
  const rail = form === null || l !== null ? null : railOf(form, hold!.item);
  // A jolt that tears hands off a rung, or the wish to be gone.
  if (form === null || hold === null || (l === null && rail === null) || input.jump || v3.len(c.pull) > rules.ladder.letGoG * G) return letGo(p);
  if (rail !== null) return along(c, rail, hold);
  const ladder = l!;
  const suit = p.body.suit === null ? null : (c.world.gear(p.body.suit) as SuitDef | null);
  const { up, down, slide } = rules.ladder;
  const pace = suit === null ? 1 : suit.speed.climb / up;
  const long = lengthOfLadder(ladder);
  const v = input.moveY > 0 ? up * input.moveY : (input.run ? slide : down) * input.moveY;
  const s = Math.min(long, Math.max(0, hold.s + v * pace * dt));
  const was = p.p;
  p.p = placeOn(ladder, s, rules);
  p.v = v3.scale(v3.sub(p.p, was), 1 / dt);
  hold.s = s;
  const end = input.moveY > 0 && s >= long ? 1 : input.moveY < 0 && s <= 0 ? 0 : null;
  if (end === null) return;
  const way = wayBeyond(form, ladder, hold.key, end, p.p, rules);
  if (way !== null) begin(p, way);
}

/** The ladder that goes on where this one ends. */
function nextOf(form: FormDef, l: LadderDef, end: 0 | 1): LadderDef | null {
  const top = (x: LadderDef): Vec3 => point(x.head ?? x.to);
  const bottom = (x: LadderDef): Vec3 => point(x.foot ?? x.from);
  for (const x of form.ladders) {
    if (x === l || (x.on ?? '') !== (l.on ?? '')) continue;
    if (v3.dist(end === 1 ? top(l) : bottom(l), end === 1 ? bottom(x) : top(x)) <= JOINED) return x;
  }
  return null;
}

function along(c: Carried, rail: RailDef, hold: NonNullable<Person['hold']>): void {
  const { p, input, rules, dt } = c;
  const long = rail.points.reduce((l, x, i) => (i === 0 ? 0 : l + v3.dist(point(rail.points[i - 1]!), point(x))), 0);
  hold.s = Math.min(long, Math.max(0, hold.s + RAIL_SPEED * input.moveY * dt));
  const was = p.p;
  p.p = placeUnder(rail, hold.s, p.up, rules);
  p.v = v3.scale(v3.sub(p.p, was), 1 / dt);
}

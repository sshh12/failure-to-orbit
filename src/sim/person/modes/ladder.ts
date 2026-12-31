/** ON A LADDER, OR ALONG A RAIL: hands hold the body to a line. It goes where the thing goes; the look stays free. */
import type { FormDef, LadderDef, RailDef } from '@/core/contracts/form';
import type { PartKey } from '@/core/contracts/ids';
import type { Person, PersonRules, SuitDef } from '@/core/contracts/person';
import { v3, type Vec3 } from '@/core/math/vec3';
import { faceAlong, setUp } from '../heading';
import { begin, ladderOf, lengthOfLadder, letGo, partFrame, placeOn, wayOff } from '../hold';
import type { Carried } from '../stride';

const G = 9.80665;
/** A ladder goes on where the next one begins this near, m. */
const JOINED = 0.5;
/** Along a rail, m/s; how far under the hands the soles hang, share of the height. */
const RAIL_SPEED = 0.6;
const HANDS = 0.6;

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

/** Hands take hold of a rail `s` metres along it. The person is in its axes already. */
export function onRail(p: Person, key: PartKey, item: string, s: number): void {
  p.mode = 'ladder';
  p.hold = { key, item, s };
  p.v = v3.zero();
  p.q = null;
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
  const next = nextOf(form, ladder, end);
  if (next !== null) {
    const far = v3.dist(p.p, placeOn(next, end === 1 ? 0 : lengthOfLadder(next), rules));
    return begin(p, { key: hold.key, item: next.id, s: 0, then: { do: 'ladder', item: next.id, number: 1 - end }, length: far / up + dt });
  }
  if ((end === 1 ? ladder.head : ladder.foot) !== null) begin(p, wayOff(ladder, hold.key, end));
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
  const points = rail.points.map(point);
  const parts = points.slice(1).map((x, i) => v3.dist(points[i]!, x));
  const long = parts.reduce((a, b) => a + b, 0);
  hold.s = Math.min(long, Math.max(0, hold.s + RAIL_SPEED * input.moveY * dt));
  let s = hold.s;
  let i = 0;
  while (i < parts.length - 1 && s > parts[i]!) s -= parts[i++]!;
  const hands = parts.length === 0 ? points[0]! : v3.lerp(points[i]!, points[i + 1]!, parts[i]! > 0 ? s / parts[i]! : 0);
  const was = p.p;
  p.p = v3.addScaled(hands, p.up, -HANDS * rules.size.h);
  p.v = v3.scale(v3.sub(p.p, was), 1 / dt);
}

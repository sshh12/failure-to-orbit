/**
 * WHAT THE OTHERS HOLD. A sample says that somebody climbs or is on a timed way, and where they are, but not which ladder, rail or way it is.
 * Of a seat the server tells when they set off to it or get out of it; everything else is read off the form they are on, by the rules that
 * the server moves them by. So they are drawn with their hands on the rungs, and turn to a seat as they go to it.
 */
import type { FormDef } from '@/core/contracts/form';
import type { FrameRef } from '@/core/contracts/frames';
import type { PartKey } from '@/core/contracts/ids';
import type { PersonHold, PersonMode, PersonRules } from '@/core/contracts/person';
import { v3, type Vec3 } from '@/core/math/vec3';
import { sameFrame } from '@/sim/person/frames';
import { gettingUp, lengthOfLadder, placeOn, stationOf, wayOnto, wayOut } from '@/sim/person/hold';
import { ladderAt, railAt, wayBeyond } from '@/sim/person/modes/ladder';
import { STEPS_PER_SECOND } from '@/sim/person/presence';

/** Two places told of one point are this near to each other, m. */
const SAME = 1e-3;
/** A way still counts so many steps after its end: its last place is told with the next message. */
const OVER = 3;
/** So many of those told of are kept: what is drawn is at most a third of a second behind them. */
const KEPT = 4;

/** Where somebody was told to be at a step. */
export interface Seen {
  presence: number;
  ref: FrameRef;
  mode: PersonMode;
  p: Vec3;
}

/** What they stand in, by the picture. */
export interface On {
  form: FormDef | null;
  up: Vec3;
  rules: PersonRules;
}

interface Way {
  /** The step it begins after. */
  from: number;
  hold: PersonHold;
}
/** Out of a seat, to a place: which way that is only the form of the seat says. */
interface Out {
  from: number;
  key: PartKey;
  item: string;
  to: Vec3;
}

const keyOf = (ref: Extract<FrameRef, { kind: 'part' }>): PartKey => ({ craft: ref.craft, part: ref.part });

export class Holds {
  private readonly told: (Way | Out)[] = [];
  /** The one they are drawn on, of which nothing was told. */
  private way: Way | null = null;

  /** They set off at a step on a way that the server tells of: to a seat, out of one, or up from where they woke. */
  begins(way: Way | Out): void {
    this.told.push(way);
    if (this.told.length > KEPT) this.told.shift();
  }

  /**
   * What holds them where they are drawn, at the step `at`, and what they do there; `marks`: what was told of them, the oldest first.
   * Null: nothing, or nobody can tell. A way is over when its length is, however late the next word comes.
   */
  of({ ref, mode, p }: Omit<Seen, 'presence'>, at: number, marks: readonly Seen[], on: On): { mode: PersonMode; hold: PersonHold | null } {
    if (mode !== 'path') {
      this.way = null;
      return { mode, hold: mode === 'ladder' ? heldAt(ref, p, on) : null };
    }
    const way = this.toldAt(at, on) ?? (this.way ??= foundAt(at, marks, on));
    if (way === null) return { mode, hold: null };
    const length = way.hold.length ?? 0;
    const s = Math.max(0, (at - way.from) / STEPS_PER_SECOND);
    const next = s < length ? undefined : marks.find((m) => m.presence > at);
    if (next !== undefined && (next.mode === 'stand' || next.mode === 'ladder') && sameFrame(next.ref, ref)) return { mode: next.mode, hold: next.mode === 'ladder' ? heldAt(ref, p, on) : null };
    return { mode, hold: { ...way.hold, s: Math.min(length, s) } };
  }

  private toldAt(at: number, on: On): Way | null {
    const last = this.told.findLast((x) => x.from <= at);
    if (last === undefined) return null;
    const way = 'hold' in last ? last : outOf(last, on);
    return way !== null && at <= way.from + (way.hold.length ?? 0) * STEPS_PER_SECOND + OVER ? way : null;
  }
}

function outOf({ from, key, item, to }: Out, { form, rules }: On): Way | null {
  const def = stationOf(form, item);
  const path = def?.paths.find((x) => x.points.length > 0 && v3.dist(v3.fromTuple(x.points[0]!), to) < SAME);
  const hold = def && path ? wayOut(def, key, path.id, rules) : null;
  return hold && { from, hold };
}

function heldAt(ref: FrameRef, p: Vec3, { form, up, rules }: On): PersonHold | null {
  if (ref.kind !== 'part' || form === null) return null;
  const ladder = ladderAt(form, ref.joint, p, rules);
  const rail = railAt(form, ref.joint, p, up, rules);
  if (ladder !== null && ladder.off <= (rail?.off ?? Infinity)) return { key: keyOf(ref), item: ladder.l.id, s: ladder.s };
  return rail && { key: keyOf(ref), item: rail.rail.id, s: rail.s };
}

/** The way somebody is on of whom nothing was told, by what they did before it. */
function foundAt(at: number, marks: readonly Seen[], on: On): Way | null {
  let i = Math.max(0, marks.findLastIndex((m) => m.presence <= at));
  while (i > 0 && marks[i - 1]!.mode === 'path') i--;
  const [before, first] = [marks[i - 1], marks[i]];
  if (before === undefined || first?.mode !== 'path') return null;
  const hold = before.mode === 'down' ? gettingUp() : byLadder(before, first, on);
  return hold && { from: first.presence - 1, hold };
}

/** Off the ladder they were on or from it to the next, else onto the nearest end of one. `p`: the first place told on the way, which begins so slowly that it is where they set off from. */
function byLadder(before: Seen, { ref, p }: Seen, { form, rules }: On): PersonHold | null {
  if (ref.kind !== 'part' || form === null) return null;
  const key = keyOf(ref);
  if (before.mode === 'ladder' && sameFrame(before.ref, ref)) {
    const was = ladderAt(form, ref.joint, before.p, rules);
    return was && wayBeyond(form, was.l, key, was.s > lengthOfLadder(was.l) / 2 ? 1 : 0, before.p, rules);
  }
  let best: { hold: PersonHold; far: number } | null = null;
  for (const l of form.ladders) {
    if ((l.on ?? '') !== (ref.joint ?? '')) continue;
    const hold = wayOnto(l, key, p, rules);
    const far = v3.dist(p, placeOn(l, hold.then!.number === 0 ? 0 : lengthOfLadder(l), rules));
    if (best === null || far < best.far) best = { hold, far };
  }
  return best?.hold ?? null;
}

/**
 * ONE'S OWN BODY ON FOOT, AS THIS PAGE CARRIES IT AHEAD OF THE SERVER. The replica's island steps it after the vessels, as the server's
 * does. What is kept here is what was shown: a second of steps, each in the frame it ended in. A ship that is put right takes whoever
 * stands on it along, to the millimetre where they stood on it; who is in the air goes on by themselves and is where the steps taken
 * again bring them. Else the body is put right only by the server's word on the body. The picture goes there without a jerk (`offset`).
 */
import type { FrameRef } from '@/core/contracts/frames';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { Person, PersonHold } from '@/core/contracts/person';
import type { PersonKeyMessage } from '@/core/contracts/wire';
import { sameFrame } from '@/core/form/frame';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { frameIn, nextGridTick, standPerson, walkPerson, type Island, type IslandDeps } from '@/sim/island';
import { clonePerson } from '@/sim/person/codec';
import { handOver } from '@/sim/person/frames';
import { headingOf } from '@/sim/person/heading';
import { STEP_ANGLE, TURN, turned } from '@/sim/person/turns';
import { FADE_MS, left } from './offsets';

export interface OwnBody {
  /** The island stands at `tick`, a control tick: the body took its step over what the vessels did. A replay says ticks again. */
  step(tick: number): void;
  /** The island was put back to `tick` and goes on from there: to a copy of the replica's own, or to what the server sent of it. */
  back(tick: number, sent: boolean): void;
  /** The server's word on the body at a tick; every input of the player stamped up to there has its answer. */
  judge(key: PersonKeyMessage): void;
}

/** What a body on foot stands in. */
export interface OwnBodyWorld {
  accountId: string;
  deps: IslandDeps;
  /** The island the replica holds now; null: none. */
  island(): Island | null;
}

/** Control ticks that are kept: further ahead of the server nobody is shown. */
const KEPT = 30;
/** Within these the server's word and what was shown are the same: m, m/s, and steps of heading (one degree). */
const NEAR = 0.02;
const NEAR_SPEED = 0.05;
const NEAR_TURN = TURN / 360;
/** Further than this, m, nobody is seen sliding: they are where they are. */
const JUMP = 1;
/** Less than this, m, is rounding. */
const TINY = 1e-3;

interface Kept {
  tick: number;
  person: Person;
}

/** What was drawn minus what is right: a way in the axes of the person's frame, and radians of heading. */
export interface BodyOffset {
  move: Vec3;
  turn: number;
}

const sameHold = (a: PersonHold | null, b: PersonHold | null): boolean =>
  a === null || b === null
    ? a === b
    : a.key.craft === b.key.craft && a.key.part === b.key.part && a.item === b.item && a.then?.do === b.then?.do && a.then?.item === b.then?.item && a.length === b.length;

const sameHands = (a: Person, b: Person): boolean => a.values.length === b.values.length && a.values.every((v, i) => v === b.values[i]);
/** Nothing has befallen them that no step does. */
const sameStory = (a: Person, b: Person): boolean => a.body.hurt === b.body.hurt && (a.mode === 'path') === (b.mode === 'path') && sameHold(a.hold, b.hold);

/** Nothing carries them: what a ship does under them is not done to them. */
const isLoose = ({ mode }: Person): boolean => mode === 'air' || mode === 'float';

const isNear = (a: Person, b: Person): boolean => v3.dist(a.p, b.p) <= NEAR && v3.dist(a.v, b.v) <= NEAR_SPEED && Math.abs(turned(headingOf(a), headingOf(b))) <= NEAR_TURN;

export class PersonRing implements OwnBody {
  /** The server's words held against what was shown; how often the body was put elsewhere, and the furthest, m, in its frame. */
  readonly stats = { judged: 0, corrections: 0, largest: 0 };
  private kept: Kept[] = [];
  /** What the picture last had, while the steps up to it are taken anew. */
  private shown: Kept | null = null;
  private fading: (BodyOffset & { frame: FrameRef; tick: number }) | null = null;

  constructor(private readonly world: OwnBodyWorld) {}

  /** What is drawn beside the place of the body at a tick, which may be between two; null: nothing, it is drawn where it is. */
  offset(tick: number): BodyOffset | null {
    const f = this.fading;
    const k = f === null ? 0 : left(((tick - f.tick) * 1000) / TICKS_PER_SECOND / FADE_MS);
    return f === null || k === 0 ? null : { move: v3.scale(f.move, k), turn: f.turn * k };
  }

  /** They as they were a step before the last one up to a tick; null: that is not kept. */
  before(tick: number): Person | null {
    return this.kept.filter((k) => k.tick <= tick).at(-2)?.person ?? null;
  }

  step(tick: number): void {
    this.stands(tick);
    this.fadeWith(this.at(tick)?.person.frame);
    if (this.shown === null || tick < this.shown.tick) return;
    const { shown } = this;
    this.shown = null;
    const now = this.at(tick);
    if (now !== undefined && shown.tick === tick) this.moved(shown.person, now.person, tick);
  }

  back(tick: number, sent: boolean): void {
    if (sent) {
      this.shown ??= this.kept.at(-1) ?? null;
      this.kept = [];
    }
    // (Where a copy has them is of before the last word on the body, and what is kept here is newer. What their hands took up since that
    // step, and what else is new about them, only the copy has.)
    const here = this.here();
    const had = here === null ? undefined : this.lastStep(here.island, tick);
    if (here !== null && had !== undefined && sameStory(had.person, here.person)) standPerson(here.island, { ...had.person, values: here.person.values, body: here.person.body });
  }

  judge(key: PersonKeyMessage): void {
    const here = this.here();
    // (The server makes its word at whatever tick its island stands at: between two steps nobody moves.)
    const had = here === null ? undefined : this.lastStep(here.island, key.tick);
    if (here === null || had === undefined || key.person.mode === 'station') return;
    this.stats.judged++;
    const { tick } = had;
    const start = this.putRight(here.island, had, key.person);
    if (start === null) return;
    const last = this.kept.at(-1)!;
    const steps = walkPerson(here.island, tick, start);
    if (steps === null) return;
    this.kept = [...this.kept.filter((k) => k.tick < tick), { tick, person: start }, ...steps];
    this.moved(last.person, this.kept.at(-1)!.person, last.tick);
  }

  // ----------------------------------------------------------------------------------------------------------------------------

  /** The player's person while they move by themselves; who sits is their craft's. */
  private here(): { island: Island; person: Person } | null {
    const island = this.world.island();
    const person = island?.person(this.world.accountId)?.person;
    return island === null || person === undefined || person.mode === 'station' ? null : { island, person: person as Person };
  }

  private readonly at = (tick: number): Kept | undefined => this.kept.find((k) => k.tick === tick);

  /** The step they have behind them at a tick; none when the next one is not kept, or no longer. */
  private lastStep(island: Island, tick: number): Kept | undefined {
    const had = this.kept.filter((k) => k.tick <= tick).at(-1);
    return had !== undefined && nextGridTick(had.tick, island.rate) > tick ? had : undefined;
  }

  /** The step to `tick` was taken: what was shown then holds, unless the hands or somebody's word say otherwise now. */
  private stands(tick: number): void {
    const here = this.here();
    if (here === null) {
      this.kept = [];
      this.shown = this.fading = null;
      return;
    }
    const { island, person } = here;
    const had = this.at(tick);
    if (had !== undefined && !isLoose(person) && !isLoose(had.person) && sameHands(had.person, person) && sameStory(had.person, person)) {
      had.person.body = { ...person.body };
      if (standPerson(island, had.person)) return;
    }
    const [first, last] = [this.kept[0], this.kept.at(-1)];
    // (A replay from further back than is kept: it comes to what was shown.)
    if (first !== undefined && tick < first.tick) return;
    if (last !== undefined && last.tick >= tick) {
      this.shown ??= last;
      this.kept = this.kept.filter((k) => k.tick < tick);
    }
    this.kept.push({ tick, person: clonePerson(person) });
    if (this.kept.length > KEPT) this.kept.shift();
  }

  /** What they were after a step, by the server's word on it, with the hands they had; null: as they were shown. */
  private putRight(island: Island, { tick, person: had }: Kept, theirs: Person): Person | null {
    let mine = had;
    if (!sameFrame(had.frame, theirs.frame)) {
      const [from, into] = [frameIn(island, had.frame, tick), frameIn(island, theirs.frame, tick)];
      if (into === null) return null;
      if (from !== null) handOver((mine = clonePerson(had)), { ...theirs.frame }, from, into);
    }
    if (!isNear(mine, theirs)) return { ...clonePerson(theirs), values: [...had.values] };
    if (mine === had && had.mode === theirs.mode) return null;
    return { ...clonePerson(mine), mode: theirs.mode, base: theirs.base, hold: theirs.hold && { ...theirs.hold } };
  }

  /** What is still drawn beside them is a way in the axes of their frame: another frame, other axes. */
  private fadeWith(frame: FrameRef | undefined): void {
    const f = this.fading;
    if (f === null || frame === undefined || sameFrame(f.frame, frame)) return;
    const island = this.world.island()!;
    const [from, into] = [frameIn(island, f.frame), frameIn(island, frame)];
    this.fading = from === null || into === null ? null : { ...f, frame, move: quat.rotateInv(into.r, quat.rotate(from.r, f.move)) };
  }

  /** The picture had them at `was` and has them at `now`, both at `tick`: the difference is drawn, and fades. */
  private moved(was: Person, now: Person, tick: number): void {
    const island = this.world.island()!;
    const [from, into] = sameFrame(was.frame, now.frame) ? [null, null] : [frameIn(island, was.frame), frameIn(island, now.frame)];
    const place = from === null || into === null ? was.p : quat.rotateInv(into.r, v3.add(v3.sub(from.o, into.o), quat.rotate(from.r, was.p)));
    const move = v3.sub(place, now.p);
    const turn = turned(headingOf(now), headingOf(was)) * STEP_ANGLE;
    const far = v3.len(move);
    if (far < TINY && Math.abs(turn) < STEP_ANGLE) return;
    if (far >= TINY) this.stats.corrections++;
    this.stats.largest = Math.max(this.stats.largest, far);
    this.fadeWith(now.frame);
    const rest = this.offset(tick);
    const known = sameFrame(was.frame, now.frame) || (from !== null && into !== null);
    this.fading = !known || far > JUMP ? null : { frame: now.frame, tick, move: rest === null ? move : v3.add(move, rest.move), turn: rest === null ? turn : turn + rest.turn };
  }
}

/** The body of a session's player; it is there whenever they are on their feet. */
export const ownBodyFor = (world: OwnBodyWorld): PersonRing => new PersonRing(world);

/**
 * THE OTHERS ON FOOT IN THE PAGE'S OWN ISLAND. People who stand in each other part (src/sim/person/modes/stand.ts), so one's own body is
 * foreseen only where the others are about it as the server has them. That is told of a step which the page has behind it: they are put
 * where they were then and go on from there, whoever stood by standing and whoever walked by walking the same way. Beside the player the
 * island takes their steps since then again, and walks them on (`Island.page`); further off they are only put.
 */
import type { ClockState } from '@/core/contracts/net';
import type { Person, SuitDef } from '@/core/contracts/person';
import { sameFrame } from '@/core/form/frame';
import { v3 } from '@/core/math/vec3';
import { controlProfiles } from '@/sim/control/stations';
import { cutStride, frameIn, standPerson, stoodAt, walkPerson, type Island, type IslandDeps } from '@/sim/island';
import { goAfloat, onFeet } from '@/sim/person/afloat';
import { clonePerson } from '@/sim/person/codec';
import { handOver } from '@/sim/person/frames';
import { goOn } from '@/sim/person/hands';
import { presenceAt, STEPS_PER_SECOND } from '@/sim/person/presence';
import { paceOf } from '@/sim/person/step';
import { TURN } from '@/sim/person/turns';
import type { Word } from './people';
import type { OwnBody } from './personRing';

export interface OthersWorld {
  accountId: string;
  deps: IslandDeps;
  /** The island the replica holds now; null: none. */
  island(): Island | null;
  /** The clock of that island; null: not told yet. */
  clock(): ClockState | null;
  /** The server's last word on where somebody is, of a step or before it (`presenceAt`). */
  word(id: string, presence: number): Word | null;
}

/** The island has them where the server says within this, m: a little more than a word is rounded to. */
const SAME = 0.005;
/** Steps that somebody goes on by after the last word of them. */
const ONWARD = 15;

/** Nobody is told of by where they are: a seat has them, or a timed way, or they fall with the clock. */
const carried = ({ mode, frame }: Pick<Person, 'mode' | 'frame'>): boolean => mode === 'station' || mode === 'path' || frame.kind === 'orbit';

export class OthersOnFoot implements Omit<OwnBody, 'judge'> {
  /** The word by which each is where the island has them. */
  private heeded = new Map<string, Word>();

  constructor(private readonly h: OthersWorld) {}

  /** More was said of them, or the island took a step. */
  step(): void {
    const island = this.h.island();
    const clock = this.h.clock();
    if (island === null || clock === null) return;
    const stride = cutStride(island.rate);
    const tick = Math.floor(island.tick / stride) * stride;
    const now = Math.round(presenceAt(clock, tick));
    for (const { person } of this.others(island)) {
      const word = this.h.word(person.id, now);
      if (word === null || word === this.heeded.get(person.id) || carried({ mode: word.mode, frame: word.ref })) continue;
      this.heeded.set(person.id, word);
      this.put(island, person as Person, word, now - word.presence, tick - (now - word.presence) * stride);
    }
  }

  /** The island was put back to `tick`, where it has them as they seemed to be before the last words. */
  back(tick: number): void {
    const island = this.h.island();
    this.heeded.clear();
    if (island === null) return;
    for (const { person } of this.others(island)) {
      const stood = stoodAt(island, person.account, tick);
      if (stood !== null && !carried(stood)) standPerson(island, stood);
    }
    this.step();
  }

  private others(island: Island): Island['persons'] {
    return island.persons.filter(({ person }) => person.account !== this.h.accountId && !carried(person));
  }

  /** `word` is `steps` old, and of `then`. */
  private put(island: Island, person: Person, word: Word, steps: number, then: number): void {
    // (Who stands has stood there since.)
    const stands = steps === 0 || (v3.lenSq(word.v) === 0 && v3.lenSq(person.v) === 0);
    const had = stands ? person : stoodAt(island, person.account, then);
    if (had !== null && had.mode === word.mode && sameFrame(had.frame, word.ref) && v3.dist(had.p, word.p) <= SAME) return;
    const start = this.asSaid(island, person, word);
    if (steps > 0 && had !== null && walkPerson(island, then, start, true) !== null) return;
    start.p = v3.addScaled(start.p, start.v, Math.min(ONWARD, steps) / STEPS_PER_SECOND);
    standPerson(island, start);
  }

  private asSaid(island: Island, person: Person, { ref, mode, p, v, looks }: Word): Person {
    const { defs, rules, system } = this.h.deps;
    const they = clonePerson(person);
    if (!sameFrame(they.frame, ref)) {
      const [from, into] = [frameIn(island, they.frame), frameIn(island, ref)];
      if (from !== null && into !== null) handOver(they, { ...ref }, from, into);
      else they.frame = { ...ref };
    }
    if (mode !== 'float') onFeet(they);
    else if (they.q === null) goAfloat(they);
    Object.assign(they, { mode, hold: null, p: { ...p }, v: { ...v } });
    if (looks !== null) they.base = (looks.heading - they.seenTurn + TURN) % TURN;
    const { mu, radius } = system.body(island.bodyId);
    const suit = (defs.gear?.[they.body.suit ?? ''] ?? null) as SuitDef | null;
    const profile = controlProfiles(defs).get(rules.person!.profile)!.def;
    goOn(profile, they, paceOf(suit, mu / (radius * radius) < rules.person!.low.below, rules.person!));
    return they;
  }
}

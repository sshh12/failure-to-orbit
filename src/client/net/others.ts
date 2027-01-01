/**
 * THE OTHERS ON FOOT IN THE PAGE'S OWN ISLAND. People who stand in each other part (src/sim/person/modes/stand.ts), so one's own body is
 * foreseen only where the others are about it as the server has them. That is told of a step which the page has behind it: they are put
 * where they were then and go on from there, whoever stood by standing and whoever walked by walking the same way. Beside the player the
 * island takes their steps since then again, and walks them on (`Island.page`). Whoever walks far off is put there when they stand.
 */
import type { FrameRef } from '@/core/contracts/frames';
import type { ClockState } from '@/core/contracts/net';
import type { Person, SuitDef } from '@/core/contracts/person';
import { sameFrame } from '@/core/form/frame';
import { v3, type Vec3 } from '@/core/math/vec3';
import { controlProfiles } from '@/sim/control/stations';
import { cutStride, frameIn, standPerson, stoodAt, walkPerson, type Island, type IslandDeps } from '@/sim/island';
import { goAfloat, onFeet } from '@/sim/person/afloat';
import { clonePerson } from '@/sim/person/codec';
import { handOver } from '@/sim/person/frames';
import { handsOfWalker, letGoOf } from '@/sim/person/hands';
import { PARTED, PARTING } from '@/sim/person/modes/stand';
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

/** The island has them where the server says within this, m: a little more than a word is rounded to; and they go as it says, m/s. */
const SAME = 0.005;
const ALIKE = 0.15;
/** Further from the player than this, m, nobody gets to them before the next word. */
const ABOUT = 10;
/** Steps that somebody goes on by after the last word of them. */
const ONWARD = 15;
/** Who stands so near to somebody, m, and goes no faster than that away from them is being shoved. */
const SHOVED = { within: PARTED + 0.1, speed: 1.1 * PARTING };

/** Nobody is told of by where they are: a seat has them, or a timed way, or they fall with the clock. */
const carried = ({ mode, frame }: Pick<Person, 'mode' | 'frame'>): boolean => mode === 'station' || mode === 'path' || frame.kind === 'orbit';

const isFar = (own: Pick<Person, 'frame' | 'p'>, ref: FrameRef, p: Vec3): boolean => sameFrame(own.frame, ref) && v3.dist(own.p, p) > ABOUT;

export class OthersOnFoot implements Omit<OwnBody, 'judge'> {
  /** The word by which each is where the island has them. */
  private readonly heeded = new Map<string, Word>();

  constructor(private readonly h: OthersWorld) {}

  /** More was said of them, or the island took a step. */
  step(): void {
    const island = this.h.island();
    const own = island?.person(this.h.accountId)?.person;
    const now = island && this.now(island);
    if (!island || !now || own === undefined || own.mode === 'station') return;
    for (const { person } of this.others(island)) {
      const word = this.h.word(person.id, now.presence);
      if (word === null || word === this.heeded.get(person.id) || carried({ mode: word.mode, frame: word.ref })) continue;
      if (v3.lenSq(word.v) > 0 && isFar(own, word.ref, word.p) && isFar(own, person.frame, person.p)) continue;
      this.heeded.set(person.id, word);
      const steps = now.presence - word.presence;
      this.put(island, person as Person, word, steps, now.tick - steps * cutStride(island.rate));
    }
  }

  /** The island was put back to `tick`: who was walked there is where the last words had them then, and the others are put there again. */
  back(tick: number): void {
    const island = this.h.island();
    const own = island?.person(this.h.accountId)?.person;
    const now = island && this.now(island);
    if (!island || !now || own === undefined) return this.heeded.clear();
    for (const { person } of this.others(island)) {
      // (Nobody was walked further off.)
      const stood = isFar(own, person.frame, person.p) ? null : stoodAt(island, person.account, tick);
      const word = this.h.word(person.id, now.presence);
      if (stood !== null && word !== null && !carried(stood) && standPerson(island, stood)) this.heeded.set(person.id, word);
      else this.heeded.delete(person.id);
    }
    this.step();
  }

  /** The last step of people that the island has behind it, and its count; null: nobody knows the time. */
  private now(island: Island): { tick: number; presence: number } | null {
    const clock = this.h.clock();
    const stride = cutStride(island.rate);
    const tick = Math.floor(island.tick / stride) * stride;
    return clock && { tick, presence: Math.round(presenceAt(clock, tick)) };
  }

  private others(island: Island): Island['persons'] {
    return island.persons.filter(({ person }) => person.account !== this.h.accountId && !carried(person));
  }

  /** `word` is `steps` old, and of `then`. */
  private put(island: Island, person: Person, word: Word, steps: number, then: number): void {
    // (Who stands has stood there since.)
    const stands = steps === 0 || (v3.lenSq(word.v) === 0 && v3.lenSq(person.v) === 0);
    const had = stands ? person : stoodAt(island, person.account, then);
    const isThere = had !== null && had.mode === word.mode && sameFrame(had.frame, word.ref);
    if (isThere && v3.dist(had.p, word.p) <= SAME) return;
    const start = this.asSaid(island, person, word);
    if (isThere && v3.dist(had.v, word.v) <= ALIKE) start.values = [...had.values];
    else this.giveHands(island, start, then);
    if (steps > 0 && had !== null && walkPerson(island, then, start, true) !== null) return;
    start.p = v3.addScaled(start.p, start.v, Math.min(ONWARD, steps) / STEPS_PER_SECOND);
    standPerson(island, start);
  }

  private asSaid(island: Island, person: Person, { ref, mode, p, v, looks }: Word): Person {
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
    return they;
  }

  /** What they hold is not said: it is what takes them on as they went, and nothing for who only gives way to somebody. */
  private giveHands(island: Island, they: Person, then: number): void {
    const { defs, rules, system } = this.h.deps;
    const person = rules.person!;
    const isShoved = v3.len(they.v) <= SHOVED.speed && island.persons.some(({ person: now }) => {
      const o = stoodAt(island, now.account, then) ?? now;
      const way = v3.sub(they.p, o.p);
      return now.account !== they.account && now.mode !== 'station' && sameFrame(o.frame, they.frame) && v3.len(way) <= SHOVED.within && v3.dot(way, they.v) > 0;
    });
    const { mu, radius } = system.body(island.bodyId);
    const suit = (defs.gear?.[they.body.suit ?? ''] ?? null) as SuitDef | null;
    const { def } = controlProfiles(defs).get(person.profile)!;
    they.values = isShoved ? letGoOf(def, they.values) : handsOfWalker(def, they, paceOf(suit, mu / (radius * radius) < person.low.below, person));
  }
}

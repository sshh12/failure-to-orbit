/**
 * A read never changes an island (second review, N5; hand-off 1.6). `encode()` and `hash()` write the island
 * as it stands: in the star's sphere, before its first advance, that is the body-centred states with no
 * reference orbit yet. They used to make the frame, so a checkpoint taken between two adds of a merge changed
 * the island it was taken of. Here: the three adds with `encode()` and `hash()` between them at every
 * position, an island restored from such a checkpoint, and seeded sequences of every mutating call with any
 * number of reads between any two of them.
 */
import { said } from '../../support/said';
import { beforeAll, describe, expect, it } from 'vitest';
import { Prng } from '@/core/math/hash';
import { v3 } from '@/core/math/vec3';
import { decodeIsland, type Island, type IslandInput } from '@/sim/island';
import type { Vessel } from '@/sim/vessel';
import { controls, islandAt, loadLibrary, loadLibraryOver, orbiter, PILOT, setup, type Setup, type Unstamped } from './helpers';

const AU = 149_597_870_700;

/** Every read of the island's interface, each of which must leave the island as it was. */
const READS: readonly ((i: Island) => unknown)[] = [
  (i) => i.encode(),
  (i) => i.hash(),
  (i) => i.members.map((m) => i.stateOf(m.vessel.id)),
  (i) => i.reach({ r: v3.zero(), v: v3.zero(), radius: 1 }),
  (i) => i.members.map((m) => [m.vessel.r.x, m.vessel.age, m.mode, m.tier]),
  (i) => i.nextEvent(),
  (i) => i.members.map((m) => [i.member(m.vessel.id), i.checksumOf(m.vessel.id), i.tierOf(m.vessel.id)]),
  (i) => (i.anchorId === null ? null : i.linkedTo(i.anchorId)),
  (i) => i.mustIntegrate(),
  (i) => i.encode({ names: false }),
  (i) => i.members.map((m) => [i.integrationCause(m.vessel.id), i.environmentOf(m.vessel.id)!.radius, i.terrainFinalUnder(m.vessel.id)]),
];

describe('reads change nothing', () => {
  let star: Setup;
  let earth: Setup;
  let starId: string;
  let muStar: number;
  let muEarth: number;
  beforeAll(async () => {
    star = setup(await loadLibraryOver());
    starId = star.system.starId;
    muStar = star.system.body(starId).mu;
    earth = setup(await loadLibrary());
    muEarth = earth.system.body('earth').mu;
  });

  for (const [name, dist] of [
    ['1 AU', AU],
    ['30 AU', 30 * AU],
  ] as const) {
    const members = (): [Vessel, object][] => [
      [orbiter(star.defs, 'charlie', 7, muStar, dist, { x: 0, y: -400, z: 40 }), {}],
      [orbiter(star.defs, 'bravo', 7, muStar, dist, { x: 0, y: 150, z: 0 }), { pilot: PILOT, attended: true }],
      [orbiter(star.defs, 'alpha', 7, muStar, dist), {}],
    ];

    it(`at ${name} the three adds with encode() and hash() between them at every position are the three adds alone, at once and through 600 steps`, () => {
      const plain = islandAt(star, starId);
      for (const [v, o] of members()) plain.add(v, o);
      plain.refreshMargins();
      const want = plain.hash();
      // Until its first advance the island has no reference orbit: the state it is in, and what its bytes say.
      expect(plain.reference).toBeNull();
      const islands: Island[] = [plain];
      // Every subset of the three positions (after the first, the second, the third add), with either read or both.
      for (let mask = 1; mask < 8; mask++) {
        for (const reads of [[READS[0]!], [READS[1]!], [READS[1]!, READS[0]!, READS[1]!]]) {
          const island = islandAt(star, starId);
          members().forEach(([v, o], k) => {
            island.add(v, o);
            if (mask & (1 << k)) for (const read of reads) read(island);
          });
          island.refreshMargins();
          expect(island.hash(), `reads at positions ${mask.toString(2)}`).toBe(want);
          islands.push(island);
        }
      }
      for (let k = 0; k < 600; k++) for (const i of islands) i.step();
      const after = plain.hash();
      expect(plain.reference).not.toBeNull();
      expect(plain.anchorId).toBe('bravo');
      for (const i of islands) expect(i.hash()).toBe(after);
    }, 60_000);

    it(`at ${name} an island restored from a checkpoint taken in the middle of the adds goes on as the island it was taken of`, () => {
      const plain = islandAt(star, starId);
      for (const [v, o] of members()) plain.add(v, o);
      plain.refreshMargins();
      for (let at = 1; at <= 3; at++) {
        let island = islandAt(star, starId);
        members().forEach(([v, o], k) => {
          island.add(v, o);
          if (k + 1 === at) island = decodeIsland(star.deps, island.encode());
        });
        island.refreshMargins();
        expect(island.hash(), `restored after add ${at}`).toBe(plain.hash());
        const twin = decodeIsland(star.deps, plain.encode());
        for (let k = 0; k < 240; k++) {
          island.step();
          twin.step();
        }
        expect(island.hash()).toBe(twin.hash());
        expect(island.reference).toEqual(twin.reference);
      }
    }, 60_000);
  }

  /** A seeded sequence of mutating calls on an island; `between` is called before each of them and after the last. */
  function run(s: Setup, bodyId: string, mu: number, radius: number, seed: number, between: (island: Island, at: number) => void): { hash: string; bytes: Uint8Array; calls: number } {
    const rng = new Prng(seed);
    const pick = (n: number): number => Math.min(n - 1, Math.floor(n * rng.next()));
    const island = islandAt(s, bodyId);
    let seq = 0;
    let calls = 0;
    let extra = 0;
    const stamped = (tick: number, body: Unstamped, accountId = PILOT): IslandInput => said({ ...body, tick, accountId, seq: seq++ });
    const call = (fn: () => unknown): void => {
      between(island, calls++);
      fn();
    };
    // The members: the piloted stack (it stages), a capsule 60 m from it (inside its margin), one 700 m off (it goes Armed).
    call(() => island.add(orbiter(s.defs, 'alpha', 4, mu, radius), { pilot: PILOT, attended: true }));
    call(() => island.add(orbiter(s.defs, 'bravo', 7, mu, radius, { x: 0, y: 700, z: 0 })));
    call(() => island.add(orbiter(s.defs, 'charlie', 7, mu, radius, { x: 0, y: -60, z: 5 })));
    call(() => island.refreshMargins());
    for (let n = 0; n < 70; n++) {
      const kind = pick(12);
      const later = island.tick + (rng.next() < 0.5 ? 0 : 1 + pick(40));
      const ids = island.members.map((m) => m.vessel.id);
      const some = ids[pick(ids.length)] ?? 'alpha';
      const helm = island.seatOf(PILOT)?.vesselId ?? 'alpha';
      switch (kind) {
        case 0:
        case 1:
        case 2: {
          const steps = 1 + pick(12);
          for (let k = 0; k < steps; k++) call(() => island.step());
          break;
        }
        case 3: {
          const to = island.tick + 40 + pick(6000);
          call(() => island.advanceTo(to));
          break;
        }
        case 4:
          call(() => island.applyInput(stamped(later, { kind: 'controls', vesselId: helm, controls: controls(rng.next() < 0.4 ? {} : { throttle: rng.next() < 0.5 ? 0.3 : 0, pitch: rng.next() - 0.5, translate: { x: 0, y: rng.next() < 0.5 ? 1 : 0, z: 0 } }), sasHold: null })));
          break;
        case 5: {
          const command = ([{ kind: 'rcs', on: rng.next() < 0.7 }, { kind: 'sas', on: rng.next() < 0.5 }, { kind: 'stage' }, { kind: 'lights' }] as const)[pick(4)]!;
          call(() => island.applyInput(stamped(later, { kind: 'command', vesselId: helm, command })));
          break;
        }
        case 6:
          if (extra < 3) {
            const id = `delta${extra++}`;
            const offset = { x: 30 * extra, y: 900 * (extra + 1) * (rng.next() < 0.5 ? 1 : -1), z: 20 * extra };
            call(() => island.add(orbiter(s.defs, id, 7, mu, radius, offset)));
          }
          break;
        case 7:
          if (ids.length > 2 && some !== helm) call(() => island.remove(some));
          break;
        case 8:
          call(() => island.settle(some));
          break;
        case 9:
          call(() => island.refreshMargins());
          break;
        case 10: {
          // A pose-only correction of a member, a millimetre off.
          const m = island.member(some);
          if (m) {
            const v = m.vessel;
            const op = { op: 'pose' as const, slot: m.slot, r: v3.add(v.r, { x: 1e-3, y: 0, z: 0 }), v: v3.clone(v.v), q: { ...v.q }, w: v3.clone(v.w) };
            call(() => island.applyOp(op));
          }
          break;
        }
        default:
          call(() => island.applyInput(stamped(later, { kind: 'seat', vesselId: some, aboard: rng.next() < 0.6 }, 'pilot-b')));
          break;
      }
    }
    between(island, calls);
    return { hash: island.hash(), bytes: island.encode(), calls };
  }

  it('seeded sequences of adds, removes, inputs, operations, steps and rails advances: any number of reads between any two of the calls never changes the final hash, about the Earth and about the star', () => {
    let positions = 0;
    for (let seed = 1; seed <= 10; seed++) {
      for (const [s, bodyId, mu, radius] of [
        [earth, 'earth', muEarth, earth.system.body('earth').radius + 400_000],
        [star, starId, muStar, AU],
      ] as const) {
        const plain = run(s, bodyId, mu, radius, seed, () => undefined);
        // Seeded reads: none, one or several of them at each position.
        const reads = new Prng(seed * 104_729);
        const some = run(s, bodyId, mu, radius, seed, (island) => {
          for (let n = Math.floor(4 * reads.next()); n > 0; n--) READS[Math.min(READS.length - 1, Math.floor(READS.length * reads.next()))]!(island);
        });
        // Every read at every position, twice.
        const all = run(s, bodyId, mu, radius, seed, (island) => {
          for (let n = 0; n < 2; n++) for (const read of READS) read(island);
        });
        expect(some.calls).toBe(plain.calls);
        expect(some.hash, `seed ${seed} about ${bodyId}`).toBe(plain.hash);
        expect(all.hash, `seed ${seed} about ${bodyId}`).toBe(plain.hash);
        expect(Buffer.from(all.bytes).equals(Buffer.from(plain.bytes))).toBe(true);
        positions += plain.calls;
      }
    }
    expect(positions).toBeGreaterThan(2000);
  }, 300_000);
});

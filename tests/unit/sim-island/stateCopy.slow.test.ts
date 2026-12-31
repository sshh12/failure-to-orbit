/**
 * THE ISLAND'S STATE COPY: `Island.saveState()` / `Island.restoreState()`.
 *
 * THE PROOF IS THE CODEC'S OWN: a `restoreState` of a `saveState` followed by N calls is the island that
 * `decodeIsland` makes of the bytes `encode` gave at the save, followed by the same calls: the same bytes right
 * after the restore, the same hash and the same report at every tick after it. Here:
 *  - THE NUMBERS OF A VESSEL: every numeric and boolean leaf of a vessel's own graph (`vesselLeaves`, which
 *    knows nothing of the copy's hand-written lists) and every string and null in it, changed on a second
 *    vessel of the same shape and put back by the copy: the two are one leaf for leaf, by the shape's mark and
 *    in the vessel codec's bytes. A field the copy forgot is a leaf that stays changed.
 *  - THE ISLAND'S ITEMS: seats, a released stick, queued inputs, the three pair lists, a pending merge, the rate.
 *  - A REPLICA ON A RING, in the predict mode: island-core's 40 seeded entries (capsules and stacks of 42 parts
 *    that break up in the air, stage commands at seeded ticks, the state form on every second seed) with a
 *    replica that keeps a state of every tick in a ring of reused states and is rolled back up to 12 ticks,
 *    in place where the island still has the state's shape and through the shape's bytes where a split or a
 *    destroy lies between, and replayed beside the island decoded from its bytes of that tick.
 *  - THE MISUSE: a state of another shape is refused and nothing is changed.
 * The authoritative lanes are in decoded.test.ts (the island's fuzz sequences on a ring); a contact and a soft
 * capture are in tests/unit/docking/stateCopy.test.ts.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { hashLibrary } from '@/core/defs/hash';
import { Prng } from '@/core/math/hash';
import { v3 } from '@/core/math/vec3';
import { holdOn } from '@/sim/support/hold';
import { decodeIsland, IslandStateError, sameIslandShape, type AppliedOp, type Island } from '@/sim/island';
import { assembleVessel, decodeVessel, encodeVessel, hasVesselShape, libraryResolver, readVesselState, seededCraftIds, StateBuffer, vesselShapeOf, writeVesselState, type Vessel } from '@/sim/vessel';
import { vesselLeaves } from '@/sim/vessel/leaves';
import { craft, FERRY, lowOrbit, STATION } from '../docking/scenes';
import { controls, input, islandAt, loadLibrary, orbiter, PILOT, replicaAgrees, setup, TICK0, VEHICLE, type Setup } from './helpers';
import { StateRing, type RingCopy } from './stateRing';

const EARTH_MU = 3.986004418e14;
const LEO = 6_371_000 + 400_000;

let s: Setup;
let defsHash: string;
beforeAll(async () => {
  s = setup(await loadLibrary());
  defsHash = hashLibrary(s.defs);
});

const bytesOf = (v: Vessel): Uint8Array => encodeVessel(v, { defsHash, labels: false });
const revive = (bytes: Uint8Array): Vessel => decodeVessel(bytes, { resolver: libraryResolver(s.defs) }).vessel;
const same = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

// ---------------------------------------------------------------------------------- the leaves, with their paths

interface Leaf {
  path: string;
  holder: Record<string | number, unknown>;
  key: string | number;
}

/** Every numeric and boolean leaf of a vessel's own graph with its path (the walk of `vesselLeaves`: the same members left out). */
function leavesOf(x: unknown, path: string, holder: Record<string | number, unknown>, key: string | number, out: Leaf[]): void {
  if (typeof x === 'number' || typeof x === 'boolean') out.push({ path, holder, key });
  else if (Array.isArray(x)) x.forEach((e, i) => leavesOf(e, `${path}.${i}`, x as unknown as Record<number, unknown>, i, out));
  else if (x !== null && typeof x === 'object') {
    for (const k of Object.keys(x).sort()) {
      if (k === 'def' || k === 'vehicle' || k === 'struct' || k === 'name') continue;
      leavesOf((x as Record<string, unknown>)[k], path === '' ? k : `${path}.${k}`, x as Record<string, unknown>, k, out);
    }
  }
}

/** The leaves that are a vessel's SHAPE (src/sim/vessel/state.ts): a state copy does not hold them, and they are not changed here. */
const SHAPE: readonly RegExp[] = [/^parts\.\d+\.(pos|rot|craft|parent|panel)(\.|$)/, /^parts\.\d+\.command\.(module|remote|sensorCamera|cockpit|cameraSeat|crew)(\.|$)/, /^links\./];
const isShape = (path: string): boolean => SHAPE.some((re) => re.test(path));

/** Change everything of `v` that a state copy holds: every leaf that is not shape, and every string and null it writes. */
function scramble(v: Vessel): number {
  const list: Leaf[] = [];
  leavesOf(v, '', {}, '', list);
  let changed = 0;
  for (const l of list) {
    if (isShape(l.path)) continue;
    const was = l.holder[l.key];
    l.holder[l.key] = typeof was === 'boolean' ? !was : (was as number) * 1.5 + 0.25;
    changed++;
  }
  // (The helm's account left the vessel's state with review 4's finding N4: who is at the helm is the island's.)
  v.sas.mode = v.sas.mode === 'prograde' ? 'stability' : 'prograde';
  v.sas.holdDir = v.sas.holdDir === null ? { x: 0.6, y: 0, z: 0.8 } : null;
  v.aero.liftDirVes = v.aero.liftDirVes === null ? { x: 0, y: 0, z: 1 } : null;
  v.hold = v.hold?.kind === 'asleep' ? null : holdOn('asleep', { kind: 'part', craft: 'another', part: 'deck' }, { x: 1, y: 2, z: 3 }, { x: 0, y: 0, z: 0, w: 1 }, { n: { x: 0, y: 1, z: 0 }, limit: 0.4 });
  v.surface = v.surface === 'landed' ? 'none' : 'landed';
  for (const c of v.crafts) {
    c.ownerId = c.ownerId === null ? 'another' : null;
    c.pending = c.pending.length > 0 ? [] : [{ action: { type: 'activateEngines', parts: [] } as never, timeLeft: 2, stageIndex: 1 }];
  }
  for (const p of v.parts) {
    for (const m of p.modules) {
      if (m.type === 'parachute') {
        m.state = m.state === 'stowed' ? 'reefed' : 'stowed';
        m.envelope = m.envelope === null ? 'risky' : null;
      } else if (m.type === 'dockingPort') {
        m.state = m.state === 'ready' ? 'soft' : 'ready';
        m.peer = m.peer === null ? { vesselId: 'x', partKey: 'y/z' } : null;
      } else if (m.type === 'engine') m.ignitionsLeft = m.ignitionsLeft === null ? 3 : null;
    }
  }
  return changed;
}

/** What differs between two vessels, leaf for leaf and by the mark of everything that is not a number. */
function differences(a: Vessel, b: Vessel): string[] {
  const la: Leaf[] = [];
  const lb: Leaf[] = [];
  leavesOf(a, '', {}, '', la);
  leavesOf(b, '', {}, '', lb);
  const out: string[] = [];
  if (la.length !== lb.length) out.push(`${la.length} leaves against ${lb.length}`);
  for (let i = 0; i < Math.min(la.length, lb.length); i++) {
    const x = la[i]!;
    const y = lb[i]!;
    if (x.path !== y.path) out.push(`${x.path} against ${y.path}`);
    else if (!Object.is(x.holder[x.key], y.holder[y.key])) out.push(`${x.path}: ${String(x.holder[x.key])} against ${String(y.holder[y.key])}`);
  }
  if (vesselLeaves(a, []) !== vesselLeaves(b, [])) out.push('the marks of the two shapes differ (a string, a null or a length)');
  return out.slice(0, 12);
}

describe('the numbers of a vessel (src/sim/vessel/state.ts)', () => {
  /** A vessel flown for a while in an island under the levers, and the same vessel as it was encoded before. */
  function flown(make: () => Vessel, ticks: number, pad = false): { now: Vessel; before: Vessel } {
    const island = islandAt(s, 'earth');
    const v = make();
    const before = revive(bytesOf(v));
    island.add(v, { pilot: PILOT, attended: true });
    if (!pad) {
      island.applyInput(input(island.tick, { kind: 'command', vesselId: v.id, command: { kind: 'rcs', on: true } }));
      island.applyInput(input(island.tick, { kind: 'controls', vesselId: v.id, controls: controls({ pitch: 0.4, roll: -0.2, throttle: 0.7, translate: { x: 0.3, y: 0, z: -1 } }), sasHold: { x: 0, y: 1, z: 0 } }));
    }
    for (let i = 0; i < ticks; i++) island.step();
    return { now: island.member(v.id)!.vessel, before };
  }

  const cases: [string, () => { now: Vessel; before: Vessel }][] = [
    ['the whole stack held by its clamps', () => flown(() => assembleVessel(s.defs, VEHICLE, { craft: { craftId: 'pad', joinedTick: TICK0, ids: seededCraftIds() } }), 30, true)],
    ['the upper stack in orbit, burning and turning', () => flown(() => orbiter(s.defs, 'alpha', 4, EARTH_MU, LEO), 240)],
    ['the capsule in orbit', () => flown(() => orbiter(s.defs, 'capsule', 7, EARTH_MU, LEO), 120)],
    ['a ferry with its docking port', () => flown(() => craft(s.defs, FERRY, 'ferry', lowOrbit(s.defs, 'earth', 400e3), v3.zero()), 120)],
    ['a station with its six ports', () => flown(() => craft(s.defs, STATION, 'station', lowOrbit(s.defs, 'earth', 400e3), v3.zero()), 60)],
  ];

  for (const [name, make] of cases) {
    it(`${name}: every leaf, string and null a copy holds is changed on a second vessel of the shape and put back: one vessel leaf for leaf and in the codec's bytes`, () => {
      const { now, before } = make();
      expect(hasVesselShape(before, vesselShapeOf(now)), 'the vessel kept its shape through the flight').toBe(true);
      // The vessel as it was before the flight differs; scrambled, it differs in everything.
      expect(differences(now, before).length).toBeGreaterThan(0);
      const changed = scramble(before);
      const b = new StateBuffer(8);
      for (;;) {
        b.n = 0;
        b.r = 0;
        writeVesselState(b, now);
        if (b.n <= b.num.length) break;
        b.reserve(b.n);
      }
      const numbers = b.n;
      b.n = 0;
      b.r = 0;
      const kept = readVesselState(b, before);
      expect(b.n).toBe(numbers);
      // (Another vessel object: the structure cache of the copy is not this vessel's.)
      expect(kept).toBe(false);
      expect(differences(now, before)).toEqual([]);
      expect(same(bytesOf(before), bytesOf(now))).toBe(true);
      // The copy is of the size of the leaves it holds - those of the vessel it is taken of: a number each, and a few lengths
      // and flags, one of them for every part (its stations). (The vessel before the flight was never stepped: since contact-docking builder 24 it holds no carried
      // state - a read writes none - and the copy makes the lists; its other leaves were all changed, `changed`.)
      const held: Leaf[] = [];
      leavesOf(now, '', {}, '', held);
      const holds = held.filter((l) => !isShape(l.path)).length;
      expect(changed).toBeGreaterThan(0);
      expect(numbers).toBeGreaterThan(holds * 0.9);
      expect(numbers).toBeLessThan(holds + now.parts.length + 64);
    });
  }

  it('a copy put back into the vessel it was taken of keeps the structure cache it was taken under, and drops one made since', () => {
    const { now } = flown(() => orbiter(s.defs, 'alpha', 4, EARTH_MU, LEO), 60);
    const b = new StateBuffer(4096);
    writeVesselState(b, now);
    const struct = now.struct;
    expect(struct).not.toBeNull();
    b.n = 0;
    b.r = 0;
    expect(readVesselState(b, now)).toBe(true);
    expect(now.struct).toBe(struct);
    // A crew lost replaces the cache (`invalidateStructure`): a copy from before it does not keep the new one.
    now.struct = { ...(struct as object) };
    b.n = 0;
    b.r = 0;
    expect(readVesselState(b, now)).toBe(false);
    expect(now.struct).toBeNull();
  });
});

describe('the island\'s state copy', () => {
  it('the island\'s own items (seats, queued inputs, the pair lists, a capture item, a pending merge, the rate) and every member are put back: the bytes of the save, and a state object written again', () => {
    const island = islandAt(s, 'earth');
    island.add(orbiter(s.defs, 'alpha', 4, EARTH_MU, LEO), { pilot: PILOT, attended: true });
    island.add(orbiter(s.defs, 'bravo', 7, EARTH_MU, LEO, { x: 0, y: 300, z: 0 }), { pilot: 'pilot-b', attended: true });
    island.add(orbiter(s.defs, 'charlie', 7, EARTH_MU, LEO, { x: 0, y: -4000, z: 0 }));
    island.applyInput(input(island.tick, { kind: 'controls', vesselId: 'alpha', controls: controls({ yaw: 0.5, throttle: 1 }), sasHold: { x: 0, y: 0, z: 1 } }));
    island.applyInput(input(island.tick, { kind: 'timer', vesselId: 'bravo', timer: 'handsOff' }, 'pilot-b'));
    island.applyInput(input(island.tick + 40, { kind: 'command', vesselId: 'alpha', command: { kind: 'sasMode', mode: 'prograde' } }));
    island.applyInput(input(island.tick + 20, { kind: 'rate', rate: 1 }));
    island.setNascent({ a: 'alpha', b: 'bravo' }, true);
    island.setClearing({ a: 'alpha', b: 'charlie' }, true);
    island.setCapture({ a: 'bravo', b: 'charlie', aPort: 2, bPort: 5, state: new Uint8Array([9, 8, 7, 6]), clampTicks: 3, ageTicks: 41, dwellTicks: 2 }, true);
    for (let i = 0; i < 10; i++) island.step();
    const bytes = island.encode();
    const state = island.saveState();
    expect(state.tick).toBe(island.tick);
    // Everything moves on: the levers, the seats, the lists, the queue's inputs applied.
    island.applyInput(input(island.tick, { kind: 'controls', vesselId: 'alpha', controls: controls({ pitch: -1 }), sasHold: null }));
    island.applyInput(input(island.tick, { kind: 'seat', vesselId: 'charlie', aboard: true }, 'pilot-c'));
    island.applyInput(input(island.tick, { kind: 'mergeAt', mergeTick: island.tick + 500 }));
    island.setNascent({ a: 'alpha', b: 'bravo' }, false);
    island.setClearing({ a: 'alpha', b: 'charlie' }, false);
    island.setCapture({ a: 'bravo', b: 'charlie' }, false);
    for (let i = 0; i < 45; i++) island.step();
    expect(same(island.encode(), bytes)).toBe(false);
    island.restoreState(state);
    expect(same(island.encode(), bytes)).toBe(true);
    // The state is not consumed, and its object is written again by a later save without growing.
    const twin = decodeIsland(s.deps, bytes);
    for (let i = 0; i < 60; i++) {
      island.step();
      twin.step();
      expect(island.hash(), `tick +${i}`).toBe(twin.hash());
    }
    island.restoreState(state);
    expect(same(island.encode(), bytes)).toBe(true);
    const numbers = state.numbers;
    for (let i = 0; i < 5; i++) island.step();
    expect(island.saveState(state)).toBe(state);
    expect(state.numbers).toBe(numbers);
    expect(state.tick).toBe(island.tick);
    // And the same object of the shape for as long as nothing structural was done.
    expect(island.saveState().shape).toBe(state.shape);
  });

  it('a state of another shape is refused and nothing is changed: across a staging, a member that left, a member that came; put onto the island decoded from the shape\'s bytes it holds', () => {
    const island = islandAt(s, 'earth');
    island.recordOps = true;
    island.add(orbiter(s.defs, 'alpha', 4, EARTH_MU, LEO), { pilot: PILOT, attended: true });
    island.add(orbiter(s.defs, 'bravo', 7, EARTH_MU, LEO, { x: 0, y: 300, z: 0 }));
    for (let i = 0; i < 8; i++) island.step();
    const before = island.saveState();
    const bytes = island.encode();
    // Stage commands until the stack sheds something (a split, a new member). One that only lights an engine is no
    // structural operation: the state of before it is put back in place.
    let presses = 0;
    while (island.members.length === 2 && presses < 8) {
      const receipt = island.applyInput(input(island.tick, { kind: 'command', vesselId: 'alpha', command: { kind: 'stage' } }));
      expect(receipt.accepted).toBe(true);
      presses++;
      for (let i = 0; i < 70; i++) island.step();
      if (island.members.length > 2) break;
      const here = island.encode();
      const mark = island.saveState();
      island.restoreState(before);
      expect(same(island.encode(), bytes)).toBe(true);
      island.restoreState(mark);
      expect(same(island.encode(), here)).toBe(true);
    }
    expect(island.members.length).toBeGreaterThan(2);
    const after = island.saveState();
    expect(after.shape).not.toBe(before.shape);
    expect(sameIslandShape(after.shape, before.shape)).toBe(false);
    const stood = island.hash();
    const refused = (fn: () => void): string => {
      try {
        fn();
      } catch (e) {
        if (e instanceof IslandStateError) return e.problem;
        throw e;
      }
      return 'taken';
    };
    expect(refused(() => island.restoreState(before))).toBe('structure');
    expect(island.hash()).toBe(stood);
    // The state of before the staging holds on the island decoded from the bytes of its shape, and not the later one.
    const base = decodeIsland(s.deps, bytes);
    for (let i = 0; i < 3; i++) base.step();
    expect(refused(() => base.restoreState(after))).toBe('structure');
    base.restoreState(before);
    expect(same(base.encode(), bytes)).toBe(true);
    // A member that left, and one that came with the same count.
    const gone = island.remove('bravo');
    expect(gone).not.toBeNull();
    expect(refused(() => island.restoreState(after))).toBe('structure');
    island.add(orbiter(s.defs, 'bravo2', 7, EARTH_MU, LEO, { x: 0, y: 300, z: 0 }));
    expect(island.members.length).toBe(after.shape.vessels.length);
    expect(refused(() => island.restoreState(after))).toBe('structure');
    // And what is no state of this module at all.
    expect(refused(() => island.restoreState({ tick: 0, shape: after.shape, numbers: 0 }))).toBe('foreign');
  });

  const DEPTH = 16;

  it('a replica on a ring, the predict mode, 40 seeded entries (20 capsules, 20 stacks of 42 parts, stage commands at seeded ticks): rolled back up to 12 ticks and replayed, it is at every tick the island decoded from its bytes of that tick', () => {
    const failures: string[] = [];
    const total = { rollbacks: 0, inPlace: 0, decoded: 0, bases: 0, ticks: 0, asFirst: 0, structural: 0 };
    for (const stages of [7, 4]) {
      for (let seed = 1; seed <= 20; seed++) {
        const rng = new Prng(seed);
        const server = islandAt(s, 'earth', 'authoritative');
        server.recordOps = true;
        server.compactOutcomes = seed % 2 === 0;
        server.add(orbiter(s.defs, 'alpha', stages, EARTH_MU, 6_371_000 + 35_000 + 25_000 * rng.next(), v3.zero(), { x: -2500 - 3500 * rng.next(), y: -4000 * rng.next(), z: 0 }), { pilot: PILOT, attended: true });
        let replica: Island = decodeIsland(s.deps, server.encode(), { mode: 'predict' });
        const plan = new Prng(seed * 7919);
        const first = 5 + Math.floor(60 * plan.next());
        const second = first + 5 + Math.floor(60 * plan.next());
        const pitch = controls({ pitch: 2 * plan.next() - 1 });
        for (const i of [server, replica]) i.applyInput(input(i.tick, { kind: 'controls', vesselId: 'alpha', controls: pitch, sasHold: null }));
        const ring = new StateRing(s.deps, 'predict');
        const roll = new Prng(seed * 104_729 + stages);
        const before: AppliedOp[][] = [];
        const after: AppliedOp[][] = [];
        const wants: string[] = [];
        const copies: RingCopy[] = [];
        const bytes: Uint8Array[] = [];
        /** One tick of a replica: the pilot's command of the tick, the server's operations stamped with it, the step, the operations stamped with the new tick. */
        const tick = (island: Island, k: number): string => {
          if (k === first || k === second) island.applyInput({ ...input(island.tick, { kind: 'command', vesselId: 'alpha', command: { kind: 'stage' } }), seq: k });
          for (const op of before[k]!) island.applyReported(op);
          const own = island.step();
          for (const op of after[k]!) island.applyReported(op);
          return `${own.events.map((e) => e.type).join()} / ${own.ops.map((o) => `${o.body.op}:${o.vesselId}`).join()} / ${island.members.length} / ${island.hash()}`;
        };
        let bad: string | null = null;
        try {
          for (let k = 0; k < 900 && server.members.length > 0 && bad === null; k++) {
            if (k === first || k === second) server.applyInput({ ...input(server.tick, { kind: 'command', vesselId: 'alpha', command: { kind: 'stage' } }), seq: k });
            const t0 = server.tick;
            const report = server.step();
            before[k] = report.ops.filter((o) => o.tick <= t0);
            after[k] = report.ops.filter((o) => o.tick > t0);
            if (after[k]!.some((o) => o.body.op === 'split' || o.body.op === 'destroy')) total.structural++;
            copies[k % DEPTH] = ring.save(replica, copies[k % DEPTH]);
            bytes[k % DEPTH] = replica.encode();
            wants[k] = tick(replica, k);
            if (server.tick % 4 === 0) {
              const wrong = replicaAgrees(server, replica);
              if (wrong !== null) bad = `step ${k}: ${wrong}`;
            }
            if (bad !== null || roll.next() > 0.25) continue;
            // A rollback: the state of `depth` ticks ago, and the ticks since again, beside the island decoded from the bytes of that tick.
            const depth = 1 + Math.floor(roll.next() * Math.min(12, k + 1));
            const m = k + 1 - depth;
            replica = ring.restore(copies[m % DEPTH]!, replica);
            total.rollbacks++;
            if (!same(replica.encode(), bytes[m % DEPTH]!)) bad = `step ${k}: restored to step ${m}, the island's bytes are not the bytes of that tick`;
            const twin = decodeIsland(s.deps, bytes[m % DEPTH]!, { mode: 'predict' });
            for (let j = m; j <= k && bad === null; j++) {
              const got = tick(replica, j);
              const want = tick(twin, j);
              total.ticks++;
              if (got === wants[j]) total.asFirst++;
              if (got !== want) bad = `step ${k}: restored to step ${m} and replayed, step ${j} is\n  ${got}\nwhere the island decoded there has\n  ${want}`;
            }
          }
        } catch (e) {
          bad = e instanceof Error ? e.message : String(e);
        }
        if (bad !== null) failures.push(`stages ${stages} seed ${seed}: ${bad}`);
        total.inPlace += ring.counts.inPlace;
        total.decoded += ring.counts.decoded;
        total.bases += ring.counts.bases;
      }
    }
    console.log(`a replica on a ring, 40 seeded entries: ${total.rollbacks} rollbacks (${total.inPlace} in place, ${total.decoded} through the bytes of the state's shape; ${total.bases} such bytes taken), ${total.ticks} ticks replayed beside the decoded island, ${total.asFirst} of them as the replica first had them; ${total.structural} steps with a split or a destroy`);
    expect(failures).toEqual([]);
    expect(total.rollbacks).toBeGreaterThan(2000);
    expect(total.decoded).toBeGreaterThan(50);
    expect(total.inPlace).toBeGreaterThan(total.decoded);
  }, 900_000);
});

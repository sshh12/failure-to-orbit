/**
 * THE ISLAND'S BYTES, VERSION 2 (the lead's order of 2026-12-03; request contact-docking-2, sections 1 and 3):
 *
 *  (a) EVERY PILOT LEAVES AN UNDOCK IN HER OWN CRAFT. A seat states the craft she sits in (`Island.seatOf(..).craftId`).
 *      Two piloted ferries dock: the base's pilot keeps the helm, the other is aboard. At the undock each leaves
 *      in her own craft, at its helm. (Until this version the one aboard stayed with the vessel object.)
 *  (b) AN ISSUED VESSEL ID IS NEVER ISSUED AGAIN FOR ANOTHER CRAFT. The id of a piece is a pure function of its
 *      craft (`<launched craft>~<root part>`); a part that roots a piece, is WELDED into another piece and breaks
 *      off again roots a new craft under the old vessel id. The island retires the id of a piece a weld ended
 *      (`Island.retiredIds`) and issues `<id>~<n>` where the derived id is retired.
 *
 * Each on the server and on a replica by hash, across the state copy's ring in both modes, and from a version-1
 * blob. A craft that a dock absorbed and that undocks alone bears its own id again (nothing is retired by a dock).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { UniverseRules } from '@/core/contracts/net';
import type { SimEvent } from '@/core/contracts/sim';
import { v3 } from '@/core/math/vec3';
import { createIsland, decodeIsland, IslandOpError, type AdvanceReport, type AppliedOp, type Island, type IslandDeps, type IslandInput, type IslandOp, type MergedFragment } from '@/sim/island';
import { encodeIsland, ISLAND_CODEC_VERSION } from '@/sim/island/codec';
import type { IslandImpl } from '@/sim/island/island';
import { hashLibrary } from '@/core/defs/hash';
import { cloneVessel, decodeVessel, defaultControlPart, encodeVessel, libraryResolver, rootedOf, vesselClearance, type Vessel } from '@/sim/vessel';
import { partKeyOf } from '@/sim/vessel/ids';
import { controls, input, islandAt, loadLibrary, orbiter, PILOT, replicaAgrees, setup, stepBoth, TICK0, type Setup } from '../sim-island/helpers';
import { ringProof } from '../sim-island/stateRing';
import { arm, meet, middle } from './dockScenes';
import { craft, FERRY, IN_ORBIT, lowOrbit } from './scenes';
import { debrisOf, EARTH_MU, LEO, shedPieces, wreckRules } from './wreckScenes';

const OTHER = 'pilot-b';

let s: Setup;
let pieces: Vessel[];
beforeAll(async () => {
  s = setup(await loadLibrary());
  pieces = shedPieces(s);
});

/** Who sits where, as text: account, vessel, craft; then each member with its pilot and its helm's craft. */
const seatsOf = (island: Island): string =>
  `${[PILOT, OTHER].map((a) => `${a}@${island.seatOf(a)?.vesselId ?? '-'}/${island.seatOf(a)?.craftId ?? '-'}`).join(' ')} | ${island.members.map((m) => `${m.vessel.id}:${m.pilot ?? '-'}:${m.attended ? 'attended' : 'alone'}:${m.vessel.crafts[m.vessel.helm.craft]?.craftId ?? '-'}`).join(' ')}`;

/** What a tick reported and left, as text. */
const told = (island: Island, r: AdvanceReport): string =>
  `${r.events.map((e) => e.type).join()} / ${r.ops.map((o) => `${o.body.op}:${o.vesselId}${o.body.op === 'outcome' ? `:${o.body.member.length}` : ''}`).join()} / ${(r.merged ?? []).map((m) => `${m.vesselId}>${m.intoVesselId}`).join()} / ${seatsOf(island)} / ${island.retiredIds().join()} / ${island.hash()}`;

const serving = (island: Island): Island => {
  island.recordOps = true;
  island.compactOutcomes = true;
  return island;
};

/**
 * Two ferries of one mass at each other's ports, in the middle of the capture envelope: `a-ferry` is the dock's
 * base (the lower id), `b-ferry` is absorbed. `b-ferry` is flown by OTHER; `a-ferry` by PILOT, or by nobody.
 */
function ferries(basePiloted: boolean, on: Setup = s): Island {
  const orbit = lowOrbit(on.defs, 'earth', 400e3);
  const island = islandAt(on, 'earth');
  const a = craft(on.defs, FERRY, 'a-ferry', orbit, v3.zero());
  const b = craft(on.defs, FERRY, 'b-ferry', orbit, { x: 0, y: 0, z: 40 });
  const pa = arm(a, 'sc-port');
  const pb = arm(b, 'sc-port');
  meet(a, pa, b, pb, middle(pa, pb));
  island.add(a, basePiloted ? { pilot: PILOT, attended: true } : {});
  island.add(b, { pilot: OTHER, attended: true });
  island.recordOps = true;
  return island;
}

const docks = (r: AdvanceReport): Extract<SimEvent, { type: 'docked' }> | undefined => r.events.find((e): e is Extract<SimEvent, { type: 'docked' }> => e.type === 'docked');

/** Fly a server and its replica to the hard dock; the replica is the server by the law of a contact's outcomes at every control tick. */
function toDock(server: Island, replica: Island, pending: AppliedOp[]): Extract<SimEvent, { type: 'docked' }> {
  for (let i = 0; i < 40 * 120; i++) {
    const both = stepBoth(server, replica, pending);
    const docked = docks(both.server);
    if (server.tick % 4 === 0) expect(replicaAgrees(server, replica), `control tick +${i}`).toBeNull();
    if (docked) return docked;
  }
  throw new Error('the two ports do not reach the hard dock');
}

const levers = (vesselId: string): Parameters<typeof input>[1] => ({ kind: 'controls', vesselId, controls: controls({ pitch: 0.25 }), sasHold: null });

describe('every pilot leaves an undock in her own craft', () => {
  it('two piloted ferries dock: one is at the helm, the other aboard; at the undock each leaves in her own craft, at its helm; a replica follows to the hash', () => {
    const server = ferries(true);
    const replica = decodeIsland(s.deps, server.encode(), { mode: 'predict' });
    const pending: AppliedOp[] = [];
    // Before the dock: each seat is in the craft she flies.
    expect(server.seatOf(PILOT)).toMatchObject({ vesselId: 'a-ferry', craftId: 'a-ferry' });
    expect(server.seatOf(OTHER)).toMatchObject({ vesselId: 'b-ferry', craftId: 'b-ferry' });
    const herPart = partKeyOf(server.member('b-ferry')!.vessel, server.member('b-ferry')!.vessel.helm.controlPart);
    const docked = toDock(server, replica, pending);
    expect(docked.absorbedVesselId).toBe('b-ferry');
    const assemblyId = docked.vesselId;
    for (const island of [server, replica]) {
      // ONE AT THE HELM, THE OTHER ABOARD: the base keeps its helm; the absorbed craft's pilot sits in the assembly, in her craft.
      expect(island.member(assemblyId)!.pilot).toBe(PILOT);
      expect(island.seatOf(PILOT)).toMatchObject({ vesselId: assemblyId, craftId: 'a-ferry' });
      expect(island.seatOf(OTHER)).toMatchObject({ vesselId: assemblyId, craftId: 'b-ferry' });
      // Her levers aboard are RECORDED for her seat and steer nothing (request contact-docking-16; until it, refused).
      expect(island.applyInput(input(island.tick, levers(assemblyId), OTHER)).accepted).toBe(true);
    }
    for (let i = 0; i < 16; i++) stepBoth(server, replica, pending);
    expect(replica.hash()).toBe(server.hash());
    // (The island decoded from its bytes holds the seats' craft: one hash.)
    const again = decodeIsland(s.deps, server.encode());
    expect(again.hash()).toBe(server.hash());
    expect(again.seatOf(OTHER)?.craftId).toBe('b-ferry');
    // THE UNDOCK, by the command of the pilot at the helm, on both (a command is applied by every holder of the island).
    for (const island of [server, replica]) {
      expect(island.applyInput(input(island.tick, { kind: 'command', vesselId: assemblyId, command: { kind: 'undock', portId: 'a-ferry/sc-port' } })).outcome).toMatchObject({ ok: true });
    }
    for (const island of [server, replica]) {
      expect(island.member(assemblyId)).toBeNull();
      // THE BASE'S PILOT in her ferry, as before.
      expect(island.seatOf(PILOT)).toMatchObject({ vesselId: 'a-ferry', craftId: 'a-ferry' });
      expect(island.member('a-ferry')).toMatchObject({ pilot: PILOT, attended: true });
      // THE ONE WHO WAS ABOARD LEAVES IN HER OWN CRAFT, AT ITS HELM: a vessel of her ferry's own id again, hers to fly.
      expect(island.seatOf(OTHER)).toMatchObject({ vesselId: 'b-ferry', craftId: 'b-ferry' });
      const hers = island.member('b-ferry')!;
      expect(hers).toMatchObject({ pilot: OTHER, attended: true });
      expect(hers.vessel.crafts[hers.vessel.helm.craft]!.craftId).toBe('b-ferry');
      expect(hers.vessel.helm.controlPart).toBe(defaultControlPart(hers.vessel, hers.vessel.helm.craft));
      expect(partKeyOf(hers.vessel, hers.vessel.helm.controlPart)).toBe(herPart);
      // (A dock retires nothing: each craft bears its own id again.)
      expect(island.retiredIds()).toEqual([]);
      // Each one's levers reach her own ferry and no other. A PILOT's INPUT IS ADDRESSED TO HER SEAT (request contact-docking-23):
      // levers naming the other's ferry are HERS - the stated id is her belief, it decides nothing - and are latched in her own
      // seat; the other's seat keeps what it had.
      const neutral = island.seatOf(PILOT)!.controls;
      expect(island.applyInput(input(island.tick, levers('b-ferry'), OTHER)).accepted).toBe(true);
      expect(island.applyInput(input(island.tick, levers('a-ferry'), OTHER)).accepted).toBe(true);
      expect([island.seatOf(OTHER)!.controls.pitch, island.seatOf(PILOT)!.controls]).toEqual([0.25, neutral]);
      expect(island.applyInput(input(island.tick, levers('a-ferry'))).accepted).toBe(true);
      expect(island.applyInput(input(island.tick, levers('b-ferry'))).accepted).toBe(true);
      expect([island.seatOf(PILOT)!.controls.pitch, island.seatOf(OTHER)!.controls.pitch]).toEqual([0.25, 0.25]);
    }
    for (let i = 0; i < 240; i++) {
      stepBoth(server, replica, pending);
      if (server.tick % 4 === 0) expect(replicaAgrees(server, replica), `after the undock, control tick +${i}`).toBeNull();
    }
    expect(seatsOf(replica)).toBe(seatsOf(server));
    console.log(`two piloted ferries, after the undock: ${seatsOf(server)}`);
  });

  it('a pilot who boards the base\'s craft by a seat input that names it: at the undock the helm\'s pilot leaves in her ferry, and the one aboard takes the helm of the craft she sits in', () => {
    const server = ferries(false);
    const replica = decodeIsland(s.deps, server.encode(), { mode: 'predict' });
    const pending: AppliedOp[] = [];
    const docked = toDock(server, replica, pending);
    const assemblyId = docked.vesselId;
    for (const island of [server, replica]) {
      // The base's helm was vacant: the absorbed craft's pilot flies the assembly, by the helm she had (e6726150).
      expect(island.member(assemblyId)!.pilot).toBe(OTHER);
      // A seat in a craft the vessel has not is refused; PILOT comes aboard in the base's craft.
      expect(island.applyInput(input(island.tick, { kind: 'seat', vesselId: assemblyId, aboard: true, craftId: 'c-ferry' })).accepted).toBe(false);
      expect(island.applyInput(input(island.tick, { kind: 'seat', vesselId: assemblyId, aboard: true, craftId: 'a-ferry' })).accepted).toBe(true);
      expect(island.seatOf(PILOT)).toMatchObject({ vesselId: assemblyId, craftId: 'a-ferry' });
      expect(island.member(assemblyId)!.pilot).toBe(OTHER);
    }
    for (let i = 0; i < 8; i++) stepBoth(server, replica, pending);
    expect(replica.hash()).toBe(server.hash());
    for (const island of [server, replica]) {
      expect(island.applyInput(input(island.tick, { kind: 'command', vesselId: assemblyId, command: { kind: 'undock', portId: 'b-ferry/sc-port' } }, OTHER)).outcome).toMatchObject({ ok: true });
    }
    for (const island of [server, replica]) {
      // The helm's pilot leaves in her ferry; the piece she left has a vacant helm, and the pilot seated in its craft takes it.
      expect(island.seatOf(OTHER)).toMatchObject({ vesselId: 'b-ferry', craftId: 'b-ferry' });
      expect(island.member('b-ferry')).toMatchObject({ pilot: OTHER, attended: true });
      expect(island.seatOf(PILOT)).toMatchObject({ vesselId: 'a-ferry', craftId: 'a-ferry' });
      const mine = island.member('a-ferry')!;
      expect(mine).toMatchObject({ pilot: PILOT, attended: true });
      expect(mine.vessel.crafts[mine.vessel.helm.craft]!.craftId).toBe('a-ferry');
      expect(mine.vessel.helm.controlPart).toBe(defaultControlPart(mine.vessel, mine.vessel.helm.craft));
      expect(island.applyInput(input(island.tick, levers('a-ferry'))).accepted).toBe(true);
    }
    for (let i = 0; i < 120; i++) {
      stepBoth(server, replica, pending);
      if (server.tick % 4 === 0) expect(replicaAgrees(server, replica), `after the undock, control tick +${i}`).toBeNull();
    }
    expect(seatsOf(replica)).toBe(seatsOf(server));
  });

  describe('ONE RULE FOR EVERY UNDOCK: a stage action that undocks, at the press and on its craft\'s timer', () => {
    /** The ferry's vehicle with one stage more, next after the stages it has fired in orbit: undock its port, at once or `delay` seconds after the press. */
    function staged(delay: number): Setup {
      const ferry = s.defs.vehicles[FERRY]!;
      const stages = ferry.stages.slice();
      stages.splice(IN_ORBIT, 0, { label: 'Undock', icon: 'decoupler', actions: [delay > 0 ? { kind: 'undock', part: 'sc-port', delay } : { kind: 'undock', part: 'sc-port' }] });
      return setup({ ...s.defs, vehicles: { ...s.defs.vehicles, [FERRY]: { ...ferry, stages } } });
    }

    for (const delay of [0, 0.5]) {
      it(`${delay === 0 ? 'at the press (the command\'s own division)' : `${delay} s after the press (the vessel's own step)`}: the pilot at the helm leaves in her ferry, the one aboard takes the helm of the craft she sits in; a replica makes the same undock by itself and is the server after it`, () => {
        const t = staged(delay);
        const server = ferries(false, t);
        const replica = decodeIsland(t.deps, server.encode(), { mode: 'predict' });
        const pending: AppliedOp[] = [];
        const assemblyId = toDock(server, replica, pending).vesselId;
        for (const island of [server, replica]) {
          expect(island.applyInput(input(island.tick, { kind: 'seat', vesselId: assemblyId, aboard: true, craftId: 'a-ferry' })).accepted).toBe(true);
          // The helm is the absorbed ferry's pilot's, of her craft: her stage press walks her craft's stack, whose next stage undocks.
          expect(island.applyInput(input(island.tick, { kind: 'command', vesselId: assemblyId, command: { kind: 'stage' } }, OTHER)).outcome).toMatchObject({ ok: true });
        }
        let events: SimEvent[] = [];
        for (let i = 0; i < Math.round(delay * 120) + 8; i++) events = events.concat(stepBoth(server, replica, pending).server.events);
        if (delay > 0) expect(events.filter((e) => e.type === 'undocked')).toHaveLength(1);
        for (const island of [server, replica]) {
          expect(island.member(assemblyId)).toBeNull();
          expect(island.seatOf(OTHER)).toMatchObject({ vesselId: 'b-ferry', craftId: 'b-ferry' });
          expect(island.member('b-ferry')).toMatchObject({ pilot: OTHER, attended: true });
          expect(island.seatOf(PILOT)).toMatchObject({ vesselId: 'a-ferry', craftId: 'a-ferry' });
          const mine = island.member('a-ferry')!;
          expect(mine).toMatchObject({ pilot: PILOT, attended: true });
          expect(mine.vessel.crafts[mine.vessel.helm.craft]!.craftId).toBe('a-ferry');
          expect(island.applyInput(input(island.tick, levers('b-ferry'), OTHER)).accepted).toBe(true);
          expect(island.applyInput(input(island.tick, levers('a-ferry'))).accepted).toBe(true);
        }
        for (let i = 0; i < 120; i++) {
          stepBoth(server, replica, pending);
          if (server.tick % 4 === 0) expect(replicaAgrees(server, replica), `after the undock, control tick +${i}`).toBeNull();
        }
        expect(seatsOf(replica)).toBe(seatsOf(server));
      });
    }
  });

  describe('the state copy\'s ring across the dock and the undock of two piloted ferries', () => {
    function plan(): { dockedAt: number; merged: string } {
      const island = ferries(true);
      for (let k = 0; k < 40 * 120; k++) {
        const docked = docks(island.step());
        if (docked) return { dockedAt: k, merged: docked.vesselId };
      }
      throw new Error('the scene does not dock');
    }
    /** The inputs of the flight, the same objects for every island that is given them: the levers of both, and the undock a second after the dock. */
    function script(p: { dockedAt: number; merged: string }): { undockAt: number; at: Map<number, IslandInput[]> } {
      const undockAt = p.dockedAt + 120;
      const at = new Map<number, IslandInput[]>();
      at.set(undockAt, [input(TICK0 + undockAt, { kind: 'command', vesselId: p.merged, command: { kind: 'undock', portId: 'a-ferry/sc-port' } })]);
      at.set(undockAt + 30, [input(TICK0 + undockAt + 30, levers('b-ferry'), OTHER), input(TICK0 + undockAt + 30, levers('a-ferry'))]);
      return { undockAt, at };
    }
    const across = (dockedAt: number, undockAt: number): Map<number, number> =>
      new Map([
        [dockedAt, 1],
        [dockedAt + 1, 4],
        [dockedAt + 3, 9],
        [undockAt, 1],
        [undockAt + 2, 5],
        [undockAt + 6, 12],
        [undockAt + 31, 3],
      ]);

    it('authoritative: rolled back across the dock and the undock from both sides and at seeded ticks, the island is the island decoded from its bytes of that tick (the seats and their craft among them)', () => {
      const p = plan();
      const sc = script(p);
      const proof = ringProof({
        deps: s.deps,
        mode: 'authoritative',
        island: serving(ferries(true)),
        dress: serving,
        ticks: sc.undockAt + 240,
        seed: 41,
        chance: 0.2,
        force: across(p.dockedAt, sc.undockAt),
        tick: (i, k) => {
          for (const x of sc.at.get(k) ?? []) i.applyInput(x);
          return told(i, i.step());
        },
      });
      expect(proof.failures).toEqual([]);
      expect(seatsOf(proof.island)).toBe(`${PILOT}@a-ferry/a-ferry ${OTHER}@b-ferry/b-ferry | a-ferry:${PILOT}:attended:a-ferry b-ferry:${OTHER}:attended:b-ferry`);
      expect(proof.decoded).toBeGreaterThanOrEqual(4);
      expect(proof.inPlace).toBeGreaterThan(proof.decoded);
      console.log(`the state copy, two piloted ferries through the dock and the undock (authoritative): hard dock at +${p.dockedAt}, ${proof.rollbacks} rollbacks (${proof.inPlace} in place, ${proof.decoded} through the bytes of the state's shape), ${proof.ticks} ticks flown again beside the decoded island`);
    });

    it('the same as a replica follows it, the predict mode: the server\'s operations and both pilots\' inputs taken again at their ticks', () => {
      const p = plan();
      const sc = script(p);
      const server = serving(ferries(true));
      const replica = decodeIsland(s.deps, server.encode(), { mode: 'predict' });
      const before: AppliedOp[][] = [];
      const after: AppliedOp[][] = [];
      const proof = ringProof({
        deps: s.deps,
        mode: 'predict',
        island: replica,
        ticks: 4 * Math.ceil((sc.undockAt + 240) / 4),
        seed: 42,
        chance: 0.2,
        force: across(p.dockedAt, sc.undockAt),
        before: (k) => {
          for (const x of sc.at.get(k) ?? []) server.applyInput(x);
          const t0 = server.tick;
          const r = server.step();
          before[k] = r.ops.filter((o) => o.tick <= t0);
          after[k] = r.ops.filter((o) => o.tick > t0);
        },
        tick: (i, k) => {
          for (const x of sc.at.get(k) ?? []) i.applyInput(x);
          for (const op of before[k]!) i.applyReported(op);
          const r = i.step();
          for (const op of after[k]!) i.applyReported(op);
          return told(i, r);
        },
      });
      expect(proof.failures).toEqual([]);
      expect(seatsOf(proof.island)).toBe(seatsOf(server));
      expect(replicaAgrees(server, proof.island)).toBeNull();
      expect(proof.decoded).toBeGreaterThanOrEqual(4);
      console.log(`the state copy, two piloted ferries on a replica: ${proof.rollbacks} rollbacks (${proof.inPlace} in place, ${proof.decoded} through the bytes of the state's shape), ${proof.ticks} ticks flown again`);
    });
  });
});

// ------------------------------------------------------------------------------ the retired vessel ids

describe('an issued vessel id is never issued again for another craft', () => {
  /** An escape tower of 3.8 t and an apex cover of 60 kg OF ONE WRECK, a metre apart and at rest to each other, under a vessel budget of ONE: the cover is welded into the tower at the first control tick. */
  const rules = (): UniverseRules => wreckRules({}, { islandVesselBudget: 1 });
  const deps = (): IslandDeps => ({ ...s.deps, rules: rules() });
  function wreck(): { island: Island; towerId: string; coverId: string; coverRoot: string } {
    const island = createIsland(deps(), { id: 'i-1', tick: TICK0 - 5, bodyId: 'earth' });
    const tower = debrisOf(pieces.find((p) => p.mp.mass > 3000 && p.mp.mass <= 5000)!, 'alpha', v3.zero());
    const cover = debrisOf(pieces[0]!, 'alpha', { x: 30, y: 0, z: 0 });
    cover.r.x -= vesselClearance(tower, cover) - 1;
    island.add(tower);
    island.add(cover);
    island.recordOps = true;
    return { island, towerId: tower.id, coverId: cover.id, coverRoot: cover.crafts[0]!.root };
  }
  /** The operation that breaks the welded cover off the tower again, stating the piece under `id`. */
  const breakOff = (island: Island, towerId: string, coverRoot: string, id: string): IslandOp => {
    const welded = island.member(towerId)!;
    return { op: 'split', slot: welded.slot, cutJoints: [welded.vessel.parts.findIndex((p) => p.instanceId === coverRoot)], newVesselIds: [id] };
  };
  const weldsOf = (reports: readonly AdvanceReport[]): MergedFragment[] => reports.flatMap((r) => r.merged ?? []);

  /** The count of the cover's part where it is now (src/sim/vessel/ident.ts): stated on it where its place does not say it. */
  const coverCount = (island: Island, vesselId: string, coverRoot: string): number => {
    const v = island.member(vesselId)!.vessel;
    return rootedOf(v, v.parts.find((p) => p.instanceId === coverRoot)!);
  };

  it('a piece is welded away and its root part breaks off again: the new craft is `<id>~2` (its root part\'s second piece: contact-docking-14), never the id that ended; welded and broken off once more, `~3`; a replica names the same from the same operations, to the hash', () => {
    const { island: server, towerId, coverId, coverRoot } = wreck();
    expect(coverId).toBe(`alpha~${coverRoot}`);
    const replica = decodeIsland(deps(), server.encode(), { mode: 'predict' });
    const pending: AppliedOp[] = [];
    const toWeld = (): MergedFragment[] => {
      const reports: AdvanceReport[] = [];
      do reports.push(stepBoth(server, replica, pending).server);
      while (server.tick % 4 !== 0);
      return weldsOf(reports);
    };
    // THE WELD: the cover's craft ends, its parts are the tower's - the cover's part with its count (1: it rooted one piece).
    expect(toWeld()).toMatchObject([{ vesselId: coverId, intoVesselId: towerId, craftId: `alpha.${coverRoot}`, rule: 'budget' }]);
    for (const island of [server, replica]) {
      expect(island.member(coverId)).toBeNull();
      expect(island.retiredIds()).toEqual([]);
      expect(coverCount(island, towerId, coverRoot)).toBe(1);
    }
    expect(replica.hash()).toBe(server.hash());
    // THE BREAK: the part that rooted the cover's piece leaves the tower as a NEW craft, its second piece. Not the id that ended ...
    const stale = decodeIsland(deps(), server.encode());
    let refused: unknown = null;
    try {
      stale.applyOp(breakOff(stale, towerId, coverRoot, coverId));
    } catch (e) {
      refused = e;
    }
    expect(refused).toBeInstanceOf(IslandOpError);
    expect((refused as IslandOpError).info.problem).toBe('ids');
    // ... its root part's next count. ITS CRAFT ID HANGS ON THE LINEAGE'S TOP (S4: not the first piece of that part, so
    // `<lineage>.<its solo id with @>`; the old rule's `alpha.<tower>.<cover>` was the same string at every re-break).
    const second = `${coverId}~2`;
    const op = breakOff(server, towerId, coverRoot, second);
    const checksum = server.applyOp(op);
    replica.applyReported({ tick: server.tick, vesselId: towerId, body: op, checksum });
    for (const island of [server, replica]) {
      const piece = island.member(second)!;
      expect(piece.vessel.crafts.map((c) => `${c.craftId} < ${c.parent}`)).toEqual([`alpha.alpha@${coverRoot}@2 < alpha.${server.member(towerId)!.vessel.crafts[0]!.root}`]);
      expect(island.member(coverId)).toBeNull();
      expect(coverCount(island, second, coverRoot)).toBe(2);
    }
    expect(replica.hash()).toBe(server.hash());
    // (The island decoded from its bytes is the same: the count is the part's, in its vessel's bytes.)
    const again = decodeIsland(deps(), server.encode());
    expect(coverCount(again, second, coverRoot)).toBe(2);
    expect(again.hash()).toBe(server.hash());
    // WELDED AGAIN at the next control tick (two members over a budget of one), and broken off again: the third id.
    expect(toWeld()).toMatchObject([{ vesselId: second, intoVesselId: towerId }]);
    for (const island of [server, replica]) expect(coverCount(island, towerId, coverRoot)).toBe(2);
    expect(replica.hash()).toBe(server.hash());
    const third = `${coverId}~3`;
    const op3 = breakOff(server, towerId, coverRoot, third);
    replica.applyReported({ tick: server.tick, vesselId: towerId, body: op3, checksum: server.applyOp(op3) });
    expect(server.member(third)!.vessel.crafts.map((c) => c.craftId)).toEqual([`alpha.alpha@${coverRoot}@3`]);
    expect(replica.hash()).toBe(server.hash());
    expect(server.idGuard + replica.idGuard).toBe(0);
    for (let i = 0; i < 3; i++) stepBoth(server, replica, pending);
    expect(replica.members.map((m) => m.vessel.id)).toEqual(server.members.map((m) => m.vessel.id));
  });

  it('THE COUNT GOES WITH THE PART (island codec 8, vessel codec 6): a welded piece moved to another island BY VALUE (its bytes, no word of the island it left) and broken off there is `~2`; the island it left keeps nothing; a checkpoint keeps the count; `Island.retire` reads ids of before into the counts of the parts they name', () => {
    const { island: from, towerId, coverId, coverRoot } = wreck();
    for (let k = 0; k < 4; k++) from.step();
    expect(from.retiredIds()).toEqual([]);
    // The cover's part is the tower's now, with its count: 1 (it rooted one piece).
    const welded = from.member(towerId)!.vessel;
    expect(coverCount(from, towerId, coverRoot)).toBe(1);
    // BY VALUE: the vessel's own bytes, decoded in another island that was told nothing else.
    const blob = encodeVessel(welded, { defsHash: hashLibrary(s.defs) });
    const there = createIsland(deps(), { id: 'i-2', tick: from.tick, bodyId: 'earth' });
    there.add(decodeVessel(blob, { resolver: libraryResolver(s.defs) }).vessel);
    expect(coverCount(there, towerId, coverRoot)).toBe(1);
    // Broken off there: never the id the weld ended.
    let refused: unknown = null;
    try {
      decodeIsland(deps(), there.encode()).applyOp(breakOff(there, towerId, coverRoot, coverId));
    } catch (e) {
      refused = e;
    }
    expect((refused as IslandOpError).info.problem).toBe('ids');
    there.applyOp(breakOff(there, towerId, coverRoot, `${coverId}~2`));
    expect(there.member(`${coverId}~2`)).not.toBeNull();
    // The piece's root part has rooted two pieces; a checkpoint of the island says so.
    expect(coverCount(there, `${coverId}~2`, coverRoot)).toBe(2);
    expect(coverCount(decodeIsland(deps(), there.encode()), `${coverId}~2`, coverRoot)).toBe(2);
    // `Island.retire` (rows of before): an id of a part a member holds raises its count; one that names no part, and a
    // launched craft's own, are dropped (returned).
    expect(there.retire([`alpha~${coverRoot}~3`, 'beta~apex-cover', 'gamma'])).toEqual(['beta~apex-cover', 'gamma']);
    expect(coverCount(there, `${coverId}~2`, coverRoot)).toBe(3);
    expect(there.retiredIds()).toEqual([]);
  });

  describe('the state copy\'s ring across a weld and the break that follows it', () => {
    /** The flight: the weld at the first control tick (the step of index 3), the break two ticks later, the second weld at the next control tick. */
    const BREAK_AT = 5;
    const force = new Map([
      [3, 1],
      [4, 3],
      [BREAK_AT, 1],
      [BREAK_AT + 1, 4],
      [BREAK_AT + 3, 8],
      [12, 11],
    ]);
    function op(): { towerId: string; coverRoot: string; body: IslandOp } {
      const w = wreck();
      for (let k = 0; k < BREAK_AT; k++) w.island.step();
      return { towerId: w.towerId, coverRoot: w.coverRoot, body: breakOff(w.island, w.towerId, w.coverRoot, `${w.coverId}~2`) };
    }
    const dressed = (island: Island): Island => serving(island);

    it('authoritative: rolled back across the weld, the break and the second weld, the island is the island decoded from its bytes of that tick (a state of a vessel whose parts state other counts is refused: the identity is of the shape)', () => {
      const o = op();
      const proof = ringProof({
        deps: deps(),
        mode: 'authoritative',
        island: dressed(wreck().island),
        dress: dressed,
        ticks: 40,
        seed: 51,
        chance: 0.4,
        force,
        tick: (i, k) => {
          if (k === BREAK_AT) i.applyOp(o.body);
          return told(i, i.step());
        },
      });
      expect(proof.failures).toEqual([]);
      expect(coverCount(proof.island, o.towerId, o.coverRoot)).toBe(2);
      expect(proof.decoded).toBeGreaterThanOrEqual(5);
      console.log(`the state copy across a weld, a break and a weld (authoritative): ${proof.rollbacks} rollbacks (${proof.inPlace} in place, ${proof.decoded} through the bytes of the state's shape), ${proof.ticks} ticks flown again beside the decoded island; the cover's count in the tower at the end: ${coverCount(proof.island, o.towerId, o.coverRoot)}`);
    });

    it('the same as a replica follows it, the predict mode: every `remove`, `replace` and `split` taken again at its stamp', () => {
      const o = op();
      const server = dressed(wreck().island);
      const replica = decodeIsland(deps(), server.encode(), { mode: 'predict' });
      const before: AppliedOp[][] = [];
      const after: AppliedOp[][] = [];
      const proof = ringProof({
        deps: deps(),
        mode: 'predict',
        island: replica,
        ticks: 40,
        seed: 52,
        chance: 0.4,
        force,
        before: (k) => {
          if (k === BREAK_AT) server.applyOp(o.body);
          const t0 = server.tick;
          const r = server.step();
          before[k] = r.ops.filter((x) => x.tick <= t0);
          after[k] = r.ops.filter((x) => x.tick > t0);
        },
        tick: (i, k) => {
          if (k === BREAK_AT) i.applyOp(o.body);
          for (const x of before[k]!) i.applyReported(x);
          const r = i.step();
          for (const x of after[k]!) i.applyReported(x);
          return told(i, r);
        },
      });
      expect(proof.failures).toEqual([]);
      expect(coverCount(proof.island, o.towerId, o.coverRoot)).toBe(coverCount(server, o.towerId, o.coverRoot));
      expect(proof.island.hash()).toBe(server.hash());
      expect(proof.decoded).toBeGreaterThanOrEqual(5);
    });
  });

  it('the universe\'s flight of request contact-docking-2, section 3, at the island\'s level (two spacecraft meet at 150 m/s under a vessel budget of six): no vessel id a weld ended is borne by a vessel again, no vessel id and no craft id names two craft, and a replica bears the server\'s ids', () => {
    const d: IslandDeps = { ...s.deps, rules: wreckRules({}, { islandVesselBudget: 6 }) };
    const server = createIsland(d, { id: 'i-1', tick: TICK0 - 5, bodyId: 'earth' });
    server.add(orbiter(s.defs, 'alpha', 4, EARTH_MU, LEO), { pilot: PILOT, attended: true });
    server.add(orbiter(s.defs, 'beta', 4, EARTH_MU, LEO, { x: 0, y: 60, z: 0 }, { x: 0, y: -150, z: 0 }));
    server.recordOps = true;
    const replica = decodeIsland(d, server.encode(), { mode: 'predict' });
    const pending: AppliedOp[] = [];
    const welds: MergedFragment[] = [];
    /** Every vessel id a weld ended, and every id a vessel was a member under after that. */
    const ended = new Set<string>();
    const again: string[] = [];
    const issued = new Set<string>();
    /** Every vessel id and every craft id borne in the flight, with the craft it named first (a vessel id: its craft ids; a craft id: its root part's origin). */
    const named = new Map<string, string>();
    const twice: string[] = [];
    const bear = (id: string, what: string, k: number): void => {
      const had = named.get(id);
      if (had === undefined) named.set(id, what);
      else if (had !== what) twice.push(`${id} named ${had} then ${what} at +${k}`);
    };
    let m3Named = 0;
    for (let k = 0; k < 8 * 120; k++) {
      const both = stepBoth(server, replica, pending);
      for (const m of both.server.merged ?? []) {
        welds.push(m);
        ended.add(m.vesselId);
      }
      for (const m of server.members) {
        if (ended.has(m.vessel.id)) again.push(`${m.vessel.id} at +${k}`);
        if (/~[1-9][0-9]*$/.test(m.vessel.id) && m.vessel.id.split('~').length === 3) issued.add(m.vessel.id);
        if (m.vessel.crafts.length === 1) bear(`vessel ${m.vessel.id}`, m.vessel.crafts[0]!.craftId, k);
        for (const c of m.vessel.crafts) bear(`craft ${c.craftId}`, `${c.parent} > ${c.root}`, k);
      }
      if (server.tick % 4 === 0) {
        expect(replica.members.map((m) => m.vessel.id), `control tick +${k}`).toEqual(server.members.map((m) => m.vessel.id));
        // (And it is the server by the law of a contact's outcomes: one hash, or the members in contact within the tolerances.)
        expect(replicaAgrees(server, replica), `control tick +${k}`).toBeNull();
        // THE NAME OF A PIECE TOLD WHOLE (builder 12): the third stage that a whole outcome named as its parent's vehicle.
        const m3 = replica.member('beta~m3')?.vessel;
        if (m3) {
          expect(m3.name, `control tick +${k}`).toBe('Meridian M-3 third stage');
          m3Named++;
        }
      }
    }
    expect(m3Named, 'the replica bore "beta~m3"').toBeGreaterThan(0);
    // (Not one hash at the end: pieces of the wreck still lie against each other, each within the tolerances.)
    const line = welds.map((w) => `${w.vesselId} -> ${w.intoVesselId} (${w.craftId} < ${w.parent})`);
    console.log(`the island's welds of the flight, in order:\n  ${line.join('\n  ')}\n  issued anew: ${[...issued].join(', ') || 'none'}`);
    expect(welds.length).toBeGreaterThan(3);
    // NO ID A WELD ENDED IS A VESSEL'S AGAIN, and no id is welded away twice; NO VESSEL ID AND NO CRAFT ID NAMED TWO CRAFT.
    expect(again).toEqual([]);
    expect(new Set(welds.map((w) => w.vesselId)).size).toBe(welds.length);
    expect(twice).toEqual([]);
    expect(server.retiredIds()).toEqual([]);
    expect(server.idGuard + replica.idGuard).toBe(0);
    // The flight is the one of the request: a part that rooted a welded piece broke off again, and bears its next count (its
    // first piece was welded away: a part roots again only once the craft it rooted has ended, and only a weld ends a craft).
    expect(issued.size).toBeGreaterThan(0);
    for (const id of issued) expect(ended.has(id.slice(0, id.lastIndexOf('~'))), id).toBe(true);
  }, 120_000);
});

// ------------------------------------------------------------------------------------- version 1

describe('a version-1 island blob', () => {
  it('is read by this build: nothing is retired, every seat is in the craft of the helm of the vessel she is in, and the pilot at the helm still leaves an undock in her ferry; written again it is of this build\'s version (9)', () => {
    expect(ISLAND_CODEC_VERSION).toBe(9);
    // A ferry's pilot at the helm of the assembly her ferry was absorbed into (the base nobody's), as a version-1 island held her.
    const server = ferries(false);
    let assemblyId: string | null = null;
    for (let i = 0; i < 40 * 120 && assemblyId === null; i++) assemblyId = docks(server.step())?.vesselId ?? null;
    expect(assemblyId).not.toBeNull();
    const one = encodeIsland(server as IslandImpl, true, 1);
    const now = server.encode();
    expect([one[4], one[5]]).toEqual([1, 0]);
    expect([now[4], now[5]]).toEqual([9, 0]);
    expect(now.length).toBeGreaterThan(one.length);
    const island = decodeIsland(s.deps, one);
    expect(island.retiredIds()).toEqual([]);
    expect(island.seatOf(OTHER)).toMatchObject({ vesselId: assemblyId, craftId: 'b-ferry' });
    // (What it says of everything else is what the bytes of this version say: written again, it is the island.)
    expect(island.hash()).toBe(server.hash());
    expect(island.applyInput(input(island.tick, { kind: 'command', vesselId: assemblyId!, command: { kind: 'undock', portId: 'b-ferry/sc-port' } }, OTHER)).outcome).toMatchObject({ ok: true });
    expect(island.seatOf(OTHER)).toMatchObject({ vesselId: 'b-ferry', craftId: 'b-ferry' });
    expect(island.member('b-ferry')).toMatchObject({ pilot: OTHER, attended: true });
    expect(island.member('a-ferry')).toMatchObject({ pilot: null, attended: false });
    for (let i = 0; i < 8; i++) island.step();
  });

  it('a version this build does not know is refused by its number', () => {
    const bytes = ferries(true).encode();
    bytes[4] = ISLAND_CODEC_VERSION + 1;
    let refused: unknown = null;
    try {
      decodeIsland(s.deps, bytes);
    } catch (e) {
      refused = e;
    }
    expect(refused).toBeInstanceOf(IslandOpError);
    expect((refused as IslandOpError).info.problem).toBe('version');
  });
});

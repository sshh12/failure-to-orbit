/**
 * THE WORD ABOUT A MEMBER IN THE ARMED TIER (the review of 791e4a8d, finding 4; the lead's first item of the fix
 * round). An Armed member is not stepped: its vessel stands at the tick it was last looked at until somebody asks
 * (`fresh` of src/sim/island/members.ts). Until this round an outcome written of such a member was that old state under the
 * island's stamp - a blob EVERY replica refuses (`IslandOpError` 'tick') - in two places:
 *
 *  1. `Island.outcomeLost` (A SENDER DID NOT DELIVER AN OUTCOME: the server's dropped-form path calls it, and the
 *     word comes over the gateway's link ticks after the form was let go): the member is due a whole outcome at
 *     once, and by then it may coast alone on its conic, Armed.
 *  2. A FOLLOWED MEMBER THAT IS ARMED INSIDE ITS FOLLOW TIME (`contactOutcomes`: the reviewer read it and could not
 *     produce it). WHEN IT HAPPENS: a member in a contact is integrated for good (`forceIntegrate`), so it is
 *     never Armed while it is followed; but A PIECE BORN OF A BREAK is followed from its birth for the rules'
 *     `outcomeFollowTime` and is free to go on its conic - it is Armed half a second later when NOTHING IS WITHIN
 *     THE ARMED MARGIN (200 m) OF IT: the vessel it broke off has left the island (here: the host removes the
 *     remains, as an expiry or a recovery does; the same when they are destroyed in that second). No blast and no
 *     collision parts two survivors by 200 m inside one second (a blast gives at most 60 m/s), so with its
 *     neighbours still there the piece stays in the Full tier: what the reviewer's scenes showed.
 *
 * THE CASES, each with a replica that takes every operation it is given by the rule of the stamps and refuses
 * none: the word 0 to 30 ticks late about a piece that coasts alone (1); the piece born of a break, Armed while
 * followed (2); and (2) with one of its outcomes NOT DELIVERED and the word 0 to 30 ticks late.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { v3 } from '@/core/math/vec3';
import { createIsland, decodeIsland, isStateOutcome, type AppliedOp, type Island, type IslandDeps } from '@/sim/island';
import { vesselClearance, type Vessel } from '@/sim/vessel';
import { applyStamped, loadLibrary, orbiter, PILOT, setup, TICK0, type Setup } from '../sim-island/helpers';
import { debrisOf, EARTH_MU, LEO, shedPieces, wreckRules } from './wreckScenes';

let s: Setup;
let pieces: Vessel[];
let deps: IslandDeps;
beforeAll(async () => {
  s = setup(await loadLibrary());
  pieces = shedPieces(s);
  deps = { ...s.deps, rules: wreckRules({ contactPairBudget: 1000 }) };
});

interface Pair {
  server: Island;
  replica: Island;
  pending: AppliedOp[];
  /** The outcomes the server reported of each member, in order: [tick, whole or state form, delivered]. */
  told: Map<string, { tick: number; whole: boolean; delivered: boolean }[]>;
  /** What the replica refused (never anything, by the law). */
  refused: string[];
}

function pairOf(server: Island): Pair {
  server.recordOps = true;
  server.compactOutcomes = true;
  return { server, replica: decodeIsland(deps, server.encode(), { mode: 'predict' }), pending: [], told: new Map(), refused: [] };
}

/** One tick of both; `drop(op)` true: that outcome is not delivered (the sender let it go). */
function tick(p: Pair, drop: (op: AppliedOp, nth: number) => boolean = () => false): void {
  const take = (): void => {
    // (`applyStamped` takes an operation off the list before it applies it: a refused one is gone, the rest follow.)
    for (;;) {
      try {
        applyStamped(p.replica, p.pending);
        return;
      } catch (e) {
        p.refused.push(e instanceof Error ? e.message : String(e));
      }
    }
  };
  for (const op of p.server.step().ops) {
    if (op.body.op === 'outcome') {
      let list = p.told.get(op.vesselId);
      if (!list) p.told.set(op.vesselId, (list = []));
      // (An outcome is stamped with the tick its step ended at: the tick of the state it states.)
      expect(op.tick, `the outcome of ${op.vesselId}`).toBe(p.server.tick);
      const delivered = !drop(op, list.length);
      list.push({ tick: op.tick, whole: !isStateOutcome(op.body.member), delivered });
      if (!delivered) continue;
    }
    p.pending.push(op);
  }
  take();
  p.replica.step();
  take();
}

/** A piloted capsule and, 2 km from it, an apex cover that coasts alone. */
function alone(): Pair & { id: string } {
  const server = createIsland(deps, { id: 'i-1', tick: TICK0 - 5, bodyId: 'earth' });
  server.add(orbiter(s.defs, 'alpha', 7, EARTH_MU, LEO, { x: 0, y: -2000, z: 0 }), { pilot: PILOT, attended: true });
  const cover = debrisOf(pieces[0]!, 'wreck-x', v3.zero());
  server.add(cover);
  return { ...pairOf(server), id: cover.id };
}

/**
 * A capsule adapter of 12 t (three parts) struck by an escape tower of 3.8 t at 150 m/s: the tower and the struck part are
 * destroyed (THE CRASH LAW of request contact-docking-15: the adapter meets the tower at 150 x 3.8 / 15.8 = 36 m/s; it met
 * the apex cover of 60 kg that struck it until the law at 0.75 m/s, and lost nothing), the engine that hung on it is a
 * piece of its own, born of the break and followed from its birth.
 * THE HOST THEN REMOVES WHAT IS LEFT OF BOTH WRECKS BUT THE PIECE (an operation each, as a recovery or an expiry is): the piece
 * is alone. (Until the law the striker was a 60 kg cover that the blow destroyed whole, and the adapter's remains were the
 * only neighbour to take away. A striker heavy enough to break a part off 12 t under the law is a wreck of its own: the
 * tower's `les` part is destroyed and its jettison motor flies on beside the piece at some 130 m/s, inside the Armed margin
 * (200 m) for about 140 ticks - longer than the follow time this case is about (builder 23, hand-off 28.3). The case's law is
 * "a piece whose neighbours are gone"; the scene now takes them all, and no number of the scene changed.)
 */
function bornAlone(): Pair & { id: string; removedAt: number } {
  const server = createIsland(deps, { id: 'i-1', tick: TICK0 - 5, bodyId: 'earth' });
  server.add(orbiter(s.defs, 'alpha', 7, EARTH_MU, LEO, { x: 0, y: -2000, z: 0 }), { pilot: PILOT, attended: true });
  const adapter = pieces.find((x) => x.id.endsWith('~capsule-adapter'))!;
  const a = debrisOf(adapter, 'wreck-a', v3.zero());
  server.add(a);
  const tower = pieces.find((x) => x.id.endsWith('~les'))!;
  const striker = debrisOf(tower, 'wreck-b', { x: 30, y: -3, z: 0 }, { x: -150, y: 0, z: 0 });
  for (let i = 0; i < 40 && Math.abs(vesselClearance(a, striker) - 1) > 1e-6; i++) striker.r.x -= vesselClearance(a, striker) - 1;
  server.add(striker);
  const p = pairOf(server);
  let piece: string | null = null;
  for (let k = 0; k < 40 && piece === null; k++) {
    tick(p);
    piece = server.members.map((m) => m.vessel.id).find((id) => id !== 'alpha' && id !== a.id && id.startsWith('wreck-a')) ?? null;
  }
  if (piece === null) throw new Error('the scene: no piece was born of the break');
  // (The host's own operations: it applies each to the island and sends it to every holder, stamped with this tick.)
  const rests = server.members.map((m) => m.vessel.id).filter((id) => id !== 'alpha' && id !== piece);
  if (!rests.includes(a.id)) throw new Error('the scene: the adapter is gone already');
  for (const island of [server, p.replica]) {
    for (const id of rests) {
      const rest = island.member(id);
      if (rest === null) throw new Error(`the scene: "${id}" is not a member of both`);
      island.applyOp({ op: 'remove', slot: rest.slot, reason: 'removed' });
    }
  }
  return { ...p, id: piece, removedAt: server.tick };
}

describe('the word about a member in the Armed tier', () => {
  it('a piece that coasts alone is Armed; `outcomeLost` of it, the word 0 to 30 ticks late: ONE whole outcome at the next control tick, of the island\'s tick, that a replica takes - the replica at the server\'s hash', () => {
    const phases = new Set<number>();
    for (let late = 0; late <= 30; late++) {
      const p = alone();
      for (let k = 0; k < 600 && p.server.tierOf(p.id) !== 'armed'; k++) tick(p);
      expect(p.server.tierOf(p.id)).toBe('armed');
      for (let k = 0; k < late; k++) tick(p);
      expect(p.replica.hash()).toBe(p.server.hash());
      phases.add(p.server.tick % 4);
      p.server.outcomeLost(p.id);
      expect(p.server.outcomePending(p.id)).toBe(true);
      do tick(p);
      while (p.server.tick % 4 !== 0);
      expect(p.refused, `the word ${late} ticks late`).toEqual([]);
      expect(p.told.get(p.id), `the word ${late} ticks late`).toEqual([{ tick: p.server.tick, whole: true, delivered: true }]);
      expect(p.server.outcomePending(p.id)).toBe(false);
      expect(p.replica.hash(), `the word ${late} ticks late`).toBe(p.server.hash());
      // The server's member was not touched by the word: still Armed, and so is the replica's.
      expect([p.server.tierOf(p.id), p.replica.tierOf(p.id)]).toEqual(['armed', 'armed']);
      for (let k = 0; k < 60; k++) tick(p);
      expect(p.told.get(p.id)!.length).toBe(1);
      expect(p.replica.hash()).toBe(p.server.hash());
    }
    // (The word fell on every phase of the control interval.)
    expect([...phases].sort()).toEqual([0, 1, 2, 3]);
  });

  it('A PIECE BORN OF A BREAK WHOSE NEIGHBOURS ARE GONE IS ARMED INSIDE ITS FOLLOW TIME: every outcome of it is of the island\'s tick and taken by the replica; the replica at the server\'s hash when the follow time is over', () => {
    const p = bornAlone();
    let armedAt = -1;
    for (let k = 0; k < 360; k++) {
      tick(p);
      if (armedAt < 0 && p.server.tierOf(p.id) === 'armed') armedAt = p.server.tick - p.removedAt;
    }
    const told = p.told.get(p.id) ?? [];
    const after = told.filter((o) => o.tick - p.removedAt > armedAt);
    console.log(`the piece ${p.id}: Armed ${armedAt} ticks after its neighbour left; ${told.length} outcomes of it (${told.filter((o) => o.whole).length} whole), ${after.length} of them written while it was Armed (the last ${told.length > 0 ? told[told.length - 1]!.tick - p.removedAt : '-'} ticks after); refused ${p.refused.length}`);
    // THE SCENE IS THE ONE THE FINDING NAMES: Armed inside the follow time (120 ticks), and told while Armed.
    expect(armedAt).toBeGreaterThan(0);
    expect(armedAt).toBeLessThan(120);
    expect(after.length).toBeGreaterThan(0);
    // HELD AGAINST ITS TWIN AS IT IS AT THE TICK: every word of it is of the island's tick - the replica refuses none
    // (read where it stood when it was Armed, as until the round of the finding, each was a state half a second old under
    // the island's stamp, and refused) - and NONE AFTER ITS FOLLOW TIME but the one exact word that ends it.
    // RESTATED UNDER THE CRASH LAW (builder 23, hand-off 28.3): the law asked "the one exact word, and no more", which the
    // scene of before met because its piece barely turned. Under the law the piece is an engine thrown by two blasts and
    // tumbling at 18.5 rad/s; its twin is integrated where the member and the replica's copy go on their conic in the Armed
    // tier, and it parts from them by the debris tolerance of angle within a control interval: the piece is told at each
    // control tick of its follow time, the replica's copy found the server's member TO THE BIT before every one of those
    // words (b23/lostword2.txt). Exact and bounded by the follow time; the count is no law of the island.
    const followTicks = Math.round(deps.rules.contact.outcomeFollowTime * 120);
    expect(told.every((o) => o.tick - p.removedAt <= followTicks + 4), `${told.map((o) => o.tick - p.removedAt).join(', ')}`).toBe(true);
    expect(p.refused).toEqual([]);
    expect(p.replica.hash()).toBe(p.server.hash());
    expect(p.server.outcomePending(p.id)).toBe(false);
  });

  it('... and with ONE OF ITS OUTCOMES NOT DELIVERED, the word 0 to 30 ticks late: nothing refused, told whole after the word, the replica at the server\'s hash', () => {
    // How many outcomes the piece has when everything is delivered: each of them is dropped in turn.
    const all = bornAlone();
    for (let k = 0; k < 360; k++) tick(all);
    const count = (all.told.get(all.id) ?? []).length;
    expect(count).toBeGreaterThan(1);
    let runs = 0;
    let wholeAfter = 0;
    for (let nth = 0; nth < count; nth++) {
      // The last outcome (the one that leaves the replica wrong for good) with every delay; the others with one each.
      const delays = nth === count - 1 ? Array.from({ length: 31 }, (_, i) => i) : [(7 * nth) % 31];
      for (const late of delays) {
        const p = bornAlone();
        let word = -1;
        let saidAt = -1;
        for (let k = 0; k < 480; k++) {
          if (word === 0) {
            p.server.outcomeLost(p.id);
            saidAt = p.server.tick;
          }
          if (word >= 0) word--;
          tick(p, (op, n) => {
            if (op.vesselId !== p.id || n !== nth) return false;
            word = late;
            return true;
          });
        }
        const told = p.told.get(p.id)!;
        expect(told[nth]!.delivered).toBe(false);
        expect(saidAt, `outcome ${nth}, ${late} ticks late`).toBeGreaterThan(0);
        expect(p.refused, `outcome ${nth}, ${late} ticks late`).toEqual([]);
        // After the word the piece is told WHOLE (never a state form against a state the replica did not get).
        const next = told.find((o) => o.tick > saidAt);
        expect(next?.whole, `outcome ${nth}, ${late} ticks late: the first outcome after the word`).toBe(true);
        if (next?.whole) wholeAfter++;
        expect(p.replica.hash(), `outcome ${nth}, ${late} ticks late`).toBe(p.server.hash());
        runs++;
      }
    }
    console.log(`the piece born of a break, one outcome of ${count} not delivered: ${runs} runs (each outcome in turn, the last with the word 0 to 30 ticks late), ${wholeAfter} told whole after the word, none refused, every run at the server's hash`);
  });
});

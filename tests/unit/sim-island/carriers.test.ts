/** What rides on something under way: craft at rest on a raft that turns in the swell, a crate that slides when it tips, and who is told what. */
import { beforeAll, describe, expect, it } from 'vitest';
import { v3 } from '@/core/math/vec3';
import { type AppliedOp, decodeIsland, type Island } from '@/sim/island';
import { quat } from '@/core/math/quat';
import { holdHere } from '@/sim/support/hold';
import { vesselClearance } from '@/sim/vessel';
import { box, DECK_TOP, floatingHull, heldHull, seenFrom, setDown, stackOn, yardSetup } from '../docking/stacks';
import { islandAt, loadLibrary, replicaAgrees, stepBoth, type Setup } from './helpers';
import { lander, siteOn } from './town';

let s: Setup;
beforeAll(async () => {
  s = yardSetup(await loadLibrary(), { crate: { mass: 1250, size: [2.5, 2.5, 1] }, engine: { mass: 4e6, size: [12, 12, 6] } });
});

const HULL = 'hull';
const run = (island: Island, seconds: number, each?: (report: ReturnType<Island['step']>) => void): void => {
  for (let i = 0; i < seconds * 120; i++) {
    const report = island.step();
    each?.(report);
  }
};
const holdOf = (island: Island, id: string) => island.member(id)!.vessel.hold;
/** The hull is pushed over about its long axis for four seconds and let go: it rolls to some thirty degrees and back. */
function tip(island: Island): void {
  for (let i = 0; i < 4 * 120; i++) {
    const hull = island.member(HULL)!.vessel;
    hull.w = v3.add(hull.w, { x: 0, y: 0.002, z: 0 });
    island.step();
  }
}

describe('craft at rest on a raft that turns in the swell', () => {
  it('twenty sleep on it, go where it goes, and send nothing', () => {
    const island = floatingHull(s, 20);
    const ids = Array.from({ length: 20 }, (_, k) => `c${String(k).padStart(2, '0')}`);
    ids.forEach((id, k) => setDown(s, island, 'crate', id, -15 + 10 * (k % 4), -100 + 50 * Math.floor(k / 4)));
    run(island, 4);
    expect(ids.map((id) => holdOf(island, id)?.kind)).toEqual(ids.map(() => 'asleep'));
    expect(holdOf(island, HULL)).toBeNull();
    island.recordOps = true;
    const lay = ids.map((id) => seenFrom(island, HULL, id));
    const over = v3.clone(island.member('c00')!.vessel.r);
    let ops = 0;
    run(island, 20, (r) => (ops += r.ops.length));
    expect(ops).toBe(0);
    expect(v3.dist(over, island.member('c00')!.vessel.r)).toBeGreaterThan(1000);
    ids.forEach((id, k) => expect(v3.dist(seenFrom(island, HULL, id), lay[k]!), id).toBeLessThan(1e-6));
    expect(ids.every((id) => holdOf(island, id)?.kind === 'asleep')).toBe(true);
  });

  it('a crate settles, slides when the raft tips, and lies still where it came to', () => {
    const island = floatingHull(s, 20);
    setDown(s, island, 'crate', 'crate', 8, 0);
    run(island, 4);
    expect(holdOf(island, 'crate')?.kind).toBe('asleep');
    const first = seenFrom(island, HULL, 'crate');
    expect(Math.hypot(first.x - 8, first.y)).toBeLessThan(0.02);
    tip(island);
    expect(holdOf(island, 'crate'), 'it is loose').toBeNull();
    run(island, 30);
    const lies = seenFrom(island, HULL, 'crate');
    expect(lies.x - first.x, 'how far it slid down the deck').toBeGreaterThan(3);
    expect(holdOf(island, 'crate')?.kind).toBe('asleep');
    expect(island.member(HULL)!.vessel.hold).toBeNull();
    expect(Math.abs(lies.z - (DECK_TOP + 0.5))).toBeLessThan(0.01);
    run(island, 20);
    expect(v3.dist(seenFrom(island, HULL, 'crate'), lies)).toBeLessThan(1e-6);
  });

  it('a page that follows has a crate come down on the deck where the server has it, and sleep when it does', () => {
    const server = floatingHull(s, 20);
    setDown(s, server, 'crate', 'crate', 5, 40);
    server.recordOps = true;
    const replica = decodeIsland(s.deps, server.encode(), { mode: 'predict' });
    const pending: AppliedOp[] = [];
    const told: string[] = [];
    for (let i = 0; i < 5 * 120; i++) {
      for (const o of stepBoth(server, replica, pending).server.ops) told.push(o.body.op === 'outcome' ? o.body.outcomes.join() : o.body.op);
      expect(v3.dist(server.member('crate')!.vessel.r, replica.member('crate')!.vessel.r), `+${i}`).toBeLessThan(1e-6);
      if (i % 4 === 3) expect(replicaAgrees(server, replica), `+${i}`).toBeNull();
    }
    expect(told).toEqual(['asleep']);
    expect(holdOf(replica, 'crate')?.kind).toBe('asleep');
  });

  it('a lander comes down on its legs, on the page as on the server, stands on them and sleeps', () => {
    const server = floatingHull(s, 20);
    const hull = server.member(HULL)!.vessel;
    const v = lander(s, siteOn(s, 'moon'), 0, 0, 0, v3.zero());
    v.q = quat.normalize(quat.mul(hull.q, quat.fromTo({ x: 0, y: 1, z: 0 }, { x: 0, y: 0, z: 1 })));
    const put = (z: number): void => {
      v.r = v3.add(hull.r, quat.rotate(hull.q, { x: 4, y: 30, z }));
    };
    put(DECK_TOP + 20);
    put(DECK_TOP + 20 - vesselClearance(hull, v) + 0.1);
    v.v = v3.add(hull.v, v3.cross(quat.rotate(hull.q, hull.w), v3.sub(v.r, hull.r)));
    v.w = quat.rotateInv(v.q, quat.rotate(hull.q, hull.w));
    server.add(v);
    server.recordOps = true;
    const replica = decodeIsland(s.deps, server.encode(), { mode: 'predict' });
    const pending: AppliedOp[] = [];
    const told: string[] = [];
    for (let i = 0; i < 8 * 120; i++) {
      for (const o of stepBoth(server, replica, pending).server.ops) told.push(o.body.op === 'outcome' ? o.body.outcomes.join() : o.body.op);
      if (i % 4 === 3) expect(replicaAgrees(server, replica), `+${i}`).toBeNull();
    }
    const { vessel } = server.member('lander')!;
    expect(told.filter((x) => x !== 'touchdown')).toEqual(['asleep']);
    expect(vessel.hold?.frame).toMatchObject({ kind: 'part', craft: HULL });
    const legs = vessel.parts.flatMap((p) => p.modules).find((m) => m.type === 'legs')!;
    expect(legs.contact).toEqual([true, true, true, true]);
    expect(vessel.surface).toBe('landed');
  });

  it('when the lowest of a pile is taken away the others come down on the deck and sleep again', () => {
    const island = floatingHull(s, 20);
    const ids = stackOn(s, 'earth', island, ['container', 'container', 'container']);
    run(island, 5);
    expect(ids.map((id) => holdOf(island, id)?.frame.kind)).toEqual(['part', 'part', 'part']);
    island.remove('s0', 'removed');
    expect(ids.slice(1).map((id) => holdOf(island, id))).toEqual([null, null]);
    run(island, 8);
    ids.slice(1).forEach((id, k) => {
      expect(Math.abs(seenFrom(island, HULL, id).z - (DECK_TOP + (k + 0.5) * 2.5)), id).toBeLessThan(0.02);
      expect(holdOf(island, id)?.kind, id).toBe('asleep');
    });
  });

  it('cargo asleep on a held ship stays on it when the ship is let go, and is on the ground with it when it rests', () => {
    const server = heldHull(s, 'earth');
    const ids = stackOn(s, 'earth', server, ['container', 'container']);
    run(server, 5);
    expect(ids.map((id) => holdOf(server, id)?.frame.kind)).toEqual(['body', 'body']);
    server.recordOps = true;
    const replica = decodeIsland(s.deps, server.encode(), { mode: 'predict' });
    const lay = ids.map((id) => seenFrom(server, HULL, id));
    const pending: AppliedOp[] = [];
    for (const island of [server, replica]) island.member(HULL)!.vessel.hold = null;
    for (let i = 0; i < 4; i++) stepBoth(server, replica, pending);
    for (const island of [server, replica]) expect(ids.map((id) => holdOf(island, id)?.frame.kind)).toEqual(['part', 'part']);
    for (let i = 0; i < 240; i++) stepBoth(server, replica, pending);
    ids.forEach((id, k) => expect(v3.dist(seenFrom(server, HULL, id), lay[k]!), id).toBeLessThan(1e-3));
    for (const island of [server, replica]) island.member(HULL)!.vessel.hold = holdHere('asleep');
    for (let i = 0; i < 4; i++) stepBoth(server, replica, pending);
    for (const island of [server, replica]) expect(ids.map((id) => holdOf(island, id)?.frame.kind)).toEqual(['body', 'body']);
  });

  it('a crate that slides while something heavy shakes the raft is where the server has it, on a page that heard no more than the last word of each', () => {
    const server = floatingHull(s, 20);
    server.recordOps = true;
    setDown(s, server, 'engine', 'engine', 0, -40);
    setDown(s, server, 'crate', 'crate', 5, 40);
    const [engine, crate] = [server.member('engine')!.vessel, server.member('crate')!.vessel];
    engine.v = v3.addScaled(engine.v, v3.normalize(engine.r), -1);
    crate.v = v3.add(crate.v, quat.rotate(server.member(HULL)!.vessel.q, { x: 0, y: 8, z: 0 }));
    const bytes = server.encode();
    const ops: AppliedOp[] = [];
    run(server, 1, (r) => ops.push(...r.ops));
    const last = new Map(ops.map((o) => [o.vesselId, o]));
    const replica = decodeIsland(s.deps, bytes, { mode: 'predict' });
    run(replica, 1, () => {
      for (const o of last.values()) if (o.tick === replica.tick) replica.applyReported(o);
    });
    expect(ops.filter((o) => o.vesselId === HULL).length).toBeGreaterThan(1);
    expect(holdOf(server, 'crate')).toBeNull();
    expect(v3.dist(crate.r, replica.member('crate')!.vessel.r)).toBeLessThan(1e-3);
  });

  it('a crate dropped on it from high up breaks, and the raft does not', () => {
    const island = floatingHull(s, 20);
    setDown(s, island, 'crate', 'crate', 5, 40);
    const { vessel } = island.member('crate')!;
    vessel.v = v3.addScaled(vessel.v, v3.normalize(vessel.r), -30);
    const seen: string[] = [];
    run(island, 1, (r) => seen.push(...r.events.map((e) => e.type)));
    expect(island.member('crate')).toBeNull();
    expect(island.member(HULL)).not.toBeNull();
    expect(seen).toContain('collision');
  });

  it('an island read from bytes goes on as the one that was never written', () => {
    const island = floatingHull(s, 20);
    setDown(s, island, 'crate', 'a', 5, 40);
    run(island, 4);
    setDown(s, island, 'crate', 'b', -5, 0);
    run(island, 0.5);
    const copy = decodeIsland(s.deps, island.encode());
    for (let i = 0; i < 4 * 120; i++) {
      island.step();
      copy.step();
      expect(copy.hash(), `+${i}`).toBe(island.hash());
    }
    expect(['a', 'b'].map((id) => holdOf(copy, id)?.kind)).toEqual(['asleep', 'asleep']);
  });

  it('what lay on it falls when it is gone', () => {
    const island = floatingHull(s, 20);
    setDown(s, island, 'crate', 'crate', 5, 40);
    run(island, 4);
    const at = v3.len(island.member('crate')!.vessel.r);
    island.remove(HULL, 'removed');
    run(island, 1);
    expect(holdOf(island, 'crate')).toBeNull();
    expect(at - v3.len(island.member('crate')!.vessel.r)).toBeGreaterThan(3);
  });

  it('a heavy engine asleep on it goes on pressing it down', () => {
    const island = floatingHull(s, 20);
    setDown(s, island, 'engine', 'engine', 0, 0);
    run(island, 20);
    const radius = s.system.body('earth').radius;
    const draught = (): number => {
      let sum = 0;
      run(island, 20, () => (sum += v3.len(island.member(HULL)!.vessel.r) - radius));
      return sum / 2400;
    };
    expect(holdOf(island, 'engine')?.kind).toBe('asleep');
    const laden = draught();
    island.remove('engine', 'removed');
    run(island, 20);
    expect(draught() - laden).toBeGreaterThan(0.2);
  });
});

describe('ships that touch in orbit', () => {
  it.each(['container', 'crate'])('a %s that drifts against a hull and leans on it has not landed, nor has the hull', (kind) => {
    const island = islandAt(s, 'earth');
    const hull = box(s, 'earth', 'hull', HULL, 400_000);
    hull.v = { x: 0, y: Math.sqrt(s.system.body('earth').mu / hull.r.x), z: 0 };
    hull.w = v3.zero();
    island.add(hull);
    const other = box(s, 'earth', kind, 'other', DECK_TOP + 1.5, hull);
    other.v = v3.add(other.v, { x: -0.3, y: 0, z: 0 });
    island.add(other);
    const said = new Set<string>();
    run(island, 8, () => [hull, other].forEach((v) => said.add(v.surface)));
    expect(v3.dist(other.v, hull.v), 'it was stopped').toBeLessThan(0.25);
    expect([...said]).toEqual(['none']);
    expect(other.hold).toBeNull();
  });
});

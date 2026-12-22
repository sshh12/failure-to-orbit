/**
 * Docking as OPERATIONS and as island state (ARCHITECTURE 7.5; island-core's hand-off 1.4, 1.6; work package
 * contact-docking): a replica that applies the server's `capture`, `release` and `merge` at their stamps and
 * the undock command at its tick follows a dock and an undock with the server's ids; a checkpoint in the
 * middle of a soft capture continues bit for bit; two craft at one port in one step are ordered by id, and the
 * second is told `occupied`, the same live and replayed.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { SimEvent } from '@/core/contracts/sim';
import { v3 } from '@/core/math/vec3';
import { decodeIsland, type AppliedOp, type Island } from '@/sim/island';
import { input, islandAt, loadLibrary, replicaAgrees, setup, stepBoth, type Setup } from '../sim-island/helpers';
import { arm, dockScene, meet, middle } from './dockScenes';
import { craft, FERRY, lowOrbit, STATION } from './scenes';

let defs: DefLibrary;
let s: Setup;
beforeAll(async () => {
  defs = await loadLibrary();
  s = setup(defs);
});

const kinds = (ops: readonly AppliedOp[]): string[] => ops.map((o) => o.body.op);

describe('docking as operations', () => {
  it('a replica follows capture, soft capture, hard dock and undock in low orbit: the server\'s ids, one hash again after each structural change, no member sent but the two in the capture', () => {
    const sc = dockScene(s, 'c', (pa, pb) => ({ ...middle(pa, pb), lateral: 0.1, angleDeg: 2, lateralSpeed: 0.03 }));
    const server = sc.island;
    server.recordOps = true;
    const replica = decodeIsland(s.deps, server.encode(), { mode: 'predict' });
    const pending: AppliedOp[] = [];
    const seen: string[] = [];
    const events: SimEvent[] = [];
    let outcomes = 0;
    let bytes = 0;
    let dockedAt = -1;
    let exactAfterDock = -1;
    for (let i = 0; i < 40 * 120 && exactAfterDock < 0; i++) {
      const both = stepBoth(server, replica, pending);
      for (const o of both.server.ops) {
        if (!seen.includes(o.body.op)) seen.push(o.body.op);
        if (o.body.op === 'outcome') {
          outcomes++;
          bytes += o.body.member.length;
        } else if (o.body.op === 'capture') bytes += o.body.state.length + 16;
      }
      for (const e of both.server.events) events.push(e);
      if (dockedAt < 0 && both.server.events.some((e) => e.type === 'docked')) dockedAt = i;
      // The replica holds the server's members by the server's ids at every tick.
      expect(replica.members.map((m) => m.vessel.id), `tick +${i}`).toEqual(server.members.map((m) => m.vessel.id));
      if (server.tick % 4 !== 0) continue;
      expect(replicaAgrees(server, replica), `control tick +${i}`).toBeNull();
      // The items between the ports are the server's on the replica (their timers too).
      expect(replica.captures, `control tick +${i}`).toEqual(server.captures);
      if (dockedAt >= 0 && replica.hash() === server.hash()) exactAfterDock = i;
    }
    expect(dockedAt).toBeGreaterThan(120);
    // The merged vessel is told whole at the control tick after the merge: one hash from there.
    expect(exactAfterDock - dockedAt).toBeLessThan(4);
    expect(seen).toContain('capture');
    expect(seen).toContain('merge');
    expect(server.members).toHaveLength(1);
    const merged = server.members[0]!.vessel.id;
    expect(replica.members[0]!.vessel.links).toHaveLength(1);
    console.log(`a dock in low orbit as a replica sees it: ${(dockedAt / 120).toFixed(2)} s from capture to hard dock, operations ${seen.join(', ')}; ${outcomes} outcomes, ${bytes} B in all (${(bytes / (dockedAt / 120)).toFixed(0)} B/s while it lasted)`);
    // THE UNDOCK is a command: both islands apply it at its tick and make the same pieces.
    const port = events.find((e): e is Extract<SimEvent, { type: 'docked' }> => e.type === 'docked')!.partId;
    for (const i of [server, replica]) {
      i.applyInput(input(i.tick, { kind: 'seat', vesselId: merged, aboard: true }));
      expect(i.applyInput(input(i.tick, { kind: 'command', vesselId: merged, command: { kind: 'undock', portId: port } })).outcome).toMatchObject({ ok: true });
    }
    expect(replica.members.map((m) => m.vessel.id)).toEqual(server.members.map((m) => m.vessel.id));
    expect(server.members).toHaveLength(2);
    expect(replica.hash()).toBe(server.hash());
    const later: string[] = [];
    for (let i = 0; i < 12 * 120; i++) {
      const both = stepBoth(server, replica, pending);
      for (const o of both.server.ops) later.push(o.body.op);
      if (server.tick % 4 === 0) expect(replicaAgrees(server, replica), `after the undock, control tick +${i}`).toBeNull();
    }
    // The cooldown's end is the server's to say (a `release`), and the two islands end in one state.
    expect(later).toContain('release');
    expect(server.captures).toEqual([]);
    expect(replica.captures).toEqual([]);
    expect(replica.hash()).toBe(server.hash());
  });

  it('a checkpoint in the middle of a soft capture continues bit for bit (the capture slot, its timers, the port states)', () => {
    const sc = dockScene(s, 'c', (pa, pb) => ({ ...middle(pa, pb), lateral: 0.12, angleDeg: 3, rollDeg: 4 }));
    const live = sc.island;
    let restored = 0;
    let docked = false;
    const copies: { from: number; island: Island }[] = [];
    for (let i = 0; i < 20 * 120 && !docked; i++) {
      // A restore point every 97 ticks of the capture (off the control grid), and the tick before the dock's dwell ends.
      if (i % 97 === 5 && copies.length < 8) {
        const bytes = live.encode();
        expect(live.captures).toHaveLength(1);
        copies.push({ from: i, island: decodeIsland(s.deps, bytes) });
        restored++;
      }
      const r = live.step();
      docked = r.events.some((e) => e.type === 'docked');
      for (const c of copies) {
        const cr = c.island.step();
        expect(c.island.hash(), `restored at +${c.from}, tick +${i}`).toBe(live.hash());
        expect(cr.events.map((e) => e.type)).toEqual(r.events.map((e) => e.type));
      }
    }
    expect(docked).toBe(true);
    expect(restored).toBeGreaterThanOrEqual(5);
    for (const c of copies) expect(c.island.members.map((m) => m.vessel.id)).toEqual(live.members.map((m) => m.vessel.id));
    // AND THE DOCKED ASSEMBLY ITSELF DECODES (request contact-docking-1: a hard-docked port names its peer, which the
    // vessel codec's fit check refused): restored from its bytes it goes on as the one that was never encoded.
    const assembly = decodeIsland(s.deps, live.encode());
    expect(assembly.members[0]!.vessel.links).toHaveLength(1);
    expect(assembly.members[0]!.vessel.parts.filter((p) => p.modules.some((m) => m.type === 'dockingPort' && m.state === 'hard' && m.peer !== null))).toHaveLength(2);
    for (let i = 0; i < 240; i++) {
      live.step();
      assembly.step();
      expect(assembly.hash(), `the assembly restored, tick +${i}`).toBe(live.hash());
    }
  });

  it('two craft at one port in one step: the one of the lower id is captured, the second is told `occupied` and cools down; the same in a replay from the bytes', () => {
    const build = (): { island: Island; ids: string[] } => {
      const orbit = lowOrbit(defs, 'earth', 400e3);
      const island = islandAt(s, 'earth');
      const station = craft(defs, STATION, 'station', orbit, v3.zero());
      const pa = arm(station, 'sc-c-port-1');
      const ids: string[] = [];
      island.add(station);
      // Two ferries at the same face, 12 cm either side of its axis (they stand in each other: only the first step is read).
      for (const [id, lateral] of [
        ['visitor-1', 0.12],
        ['visitor-2', -0.12],
      ] as const) {
        const f = craft(defs, FERRY, id, orbit, { x: 0, y: 0, z: 60 });
        const pb = arm(f, 'sc-port');
        meet(station, pa, f, pb, { ...middle(pa, pb), lateral });
        island.add(f);
        ids.push(id);
      }
      return { island, ids };
    };
    const live = build();
    const bytes = live.island.encode();
    const first = live.island.step();
    const captured = first.events.filter((e) => e.type === 'dockCapture').map((e) => e.vesselId).sort();
    const lost = first.events.filter((e): e is Extract<SimEvent, { type: 'captureLost' }> => e.type === 'captureLost');
    expect(captured).toEqual(['station', 'visitor-1']);
    expect(lost.map((e) => [e.vesselId, e.reason, e.otherVesselId])).toEqual([['visitor-2', 'occupied', 'station']]);
    expect(live.island.captures.map((c) => [c.a, c.b, c.state[0]])).toEqual([
      ['station', 'visitor-1', 0],
      ['station', 'visitor-2', 1],
    ]);
    // REPLAYED from the bytes of the tick before: the same events, the same state.
    const again = decodeIsland(s.deps, bytes);
    const replayed = again.step();
    expect(replayed.events).toEqual(first.events);
    expect(again.hash()).toBe(live.island.hash());
    // And in a second build of the same scene.
    const twin = build();
    expect(twin.island.step().events).toEqual(first.events);
    expect(twin.island.hash()).toBe(live.island.hash());
  });
});

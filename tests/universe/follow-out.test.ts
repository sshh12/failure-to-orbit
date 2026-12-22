/**
 * A PILOT WHOSE SHIP ENDED GOES ON WATCHING ITS ISLAND (`IslandStream.watched`).
 *
 *   the island ends too     everything the island said to its end reaches her session, the `destroy` of her craft and
 *                           the removal of what was left among it; then nothing.
 *   the island goes on      with the pilot of the craft that hit hers: her session is handed what his is, operations and
 *                           frames, until she leaves.
 *   a pilot who has left    is handed nothing more of the island of the craft she left: only the end of a ship leaves its
 *                           pilot watching.
 *
 * (A pilot whose vessel is merged into another by a dock is not gone, her row names the vessel that holds her:
 * that case stands with the docking cases.)
 */
import { describe, expect, it } from 'vitest';
import type { IslandOpMessage, ServerMessage } from '@/core/contracts/net';
import type { JournalRow } from '@/core/contracts/universe';
import type { AppliedOp } from '@/sim/island';
import type { HostMessages } from '@/universe/messages';
import { CAPSULE, FERRY, type HostRig } from './hostRig';
import { rigWithMessages } from './replica';

interface Flown {
  rg: HostRig;
  feed: HostMessages;
  /** THE ISLAND'S LOG as a session aboard is to be handed it: every operation its advances reported and every member the host took out, in order, as `<tick> <kind> <vessel>`. */
  said: string[];
  /** The operations each session was handed by `take`, in order, in the same words. */
  handed: Map<string, string[]>;
  /** The pass in which the pilot was first found without a vessel. */
  gone: number | null;
  /** The passes from that one on in which her session was handed any operation, and those in which it was given a frame. */
  passesAfter: number[];
  framesAfter: number[];
  /** The island was closed by the end, and in which pass (-1: not closed). */
  closed: boolean;
  closedPass: number;
}

const words = (tick: number, kind: string, vesselId: string): string => `${tick} ${kind} ${vesselId}`;

/**
 * `alpha` (ann's) coasts; `beta` (bob's when `watcher`, else nobody's) comes at it at `closing` m/s from 60 m.
 * Every pass: the executor, then `take` for each session. `leaves`: ann leaves before that pass. `watches`: `MessagesOptions.followOut`.
 */
async function meet(closing: number, watcher: boolean, passes: number, leaves: number | null = null, watches = true): Promise<Flown> {
  const { rg, feed } = await rigWithMessages(undefined, { followOut: watches });
  rg.parked('alpha', 'ann', 0, undefined, CAPSULE);
  rg.parked('beta', watcher ? 'bob' : null, 60, undefined, FERRY, -closing);
  const { islandId } = rg.seat('ann', 'alpha');
  if (watcher) rg.seat('bob', 'beta');
  const out: Flown = { rg, feed, said: [], handed: new Map(), gone: null, passesAfter: [], framesAfter: [], closed: false, closedPass: -1 };
  let current = -1;
  rg.host.taps.push({
    ops: (id: string, ops: readonly AppliedOp[]) => {
      if (id === islandId) for (const op of ops) out.said.push(words(op.tick, op.body.op, op.vesselId));
    },
    journal: (id: string, row: JournalRow) => {
      if (id !== islandId || row.kind !== 'remove') return;
      const island = rg.host.islands.get(id)!.island;
      const vesselId = (row.input as { vesselId: string }).vesselId;
      if (island.member(vesselId)) out.said.push(words(island.tick, 'remove', vesselId));
    },
    islandClosed: (id: string) => {
      if (id !== islandId) return;
      out.closed = true;
      out.closedPass = current;
    },
  });
  const sessions = watcher ? ['ann', 'bob'] : ['ann'];
  const take = (pass: number): void => {
    for (const accountId of sessions) {
      if (!rg.u.pilots.has(accountId)) continue;
      const messages: ServerMessage[] = feed.take(accountId);
      // (The operations: the step schedule and the inputs carried to the replicas are none of the island's report.)
      const ops = messages.filter((m): m is IslandOpMessage => m.type === 'islandOp' && m.body.op !== 'stepped' && m.body.op !== 'input').map((m) => words(m.tick, m.body.op, m.vesselId));
      let list = out.handed.get(accountId);
      if (!list) out.handed.set(accountId, (list = []));
      list.push(...ops);
      if (accountId !== 'ann' || out.gone === null) continue;
      if (ops.length > 0) out.passesAfter.push(pass);
      if (feed.key('ann') !== null) out.framesAfter.push(pass);
    }
  };
  take(-1);
  for (let pass = 0; pass < passes; pass++) {
    current = pass;
    if (leaves === pass) {
      rg.u.leave('ann');
      feed.leaves('ann');
    }
    rg.time.advance(pass % 3 === 2 ? 34 : 33);
    await rg.host.runAwaited({ upMs: rg.time.upMs() });
    if (out.gone === null && rg.u.pilots.get('ann')?.vesselId === null) out.gone = pass;
    take(pass);
  }
  return out;
}

describe('a pilot whose ship ended goes on watching its island', () => {
  it('her ship is destroyed whole and the island ends: she is handed everything the island said to its end, in its order, and then nothing', async () => {
    const f = await meet(300, false, 60);
    expect(f.gone).not.toBeNull();
    expect(f.rg.u.vessels.has('alpha')).toBe(false);
    expect(f.closed).toBe(true);
    expect(f.said.some((s) => / destroy alpha$/.test(s))).toBe(true);
    expect(f.said.at(-1)).toMatch(/ remove beta$/);
    expect(f.handed.get('ann')).toEqual(f.said);
    expect(f.passesAfter[0]).toBe(f.gone);
    expect(f.passesAfter.every((p) => p <= f.closedPass)).toBe(true);
    expect(f.framesAfter.every((p) => p < f.closedPass)).toBe(true);
    f.rg.host.dispose();
  }, 120_000);

  it('her ship is destroyed and the island goes on with the pilot who hit it: she is handed what he is, frames included, for as long as it flies', async () => {
    const f = await meet(300, true, 60);
    expect(f.rg.u.vessels.has('alpha')).toBe(false);
    expect(f.rg.u.vessels.get('beta')?.status).toBe('attended');
    expect(f.closed).toBe(false);
    expect(f.said.some((s) => / destroy alpha$/.test(s))).toBe(true);
    expect(f.handed.get('ann')).toEqual(f.said);
    expect(f.handed.get('bob')).toEqual(f.said);
    expect(f.framesAfter).toHaveLength(60 - f.gone!);
    f.rg.host.dispose();
  }, 120_000);

  it('once she leaves, she is handed nothing more of it', async () => {
    const f = await meet(300, true, 60, 40);
    expect(f.gone).toBeLessThan(40);
    expect(f.framesAfter.at(-1)).toBe(39);
    f.rg.host.dispose();
  }, 120_000);

  it('a pilot who leaves a ship that lives is handed nothing more of its island', async () => {
    const f = await meet(0, false, 30, 10);
    expect(f.gone).toBe(10);
    expect(f.rg.u.vessels.get('alpha')?.status).toBe('passive');
    expect(f.said.some((s) => / remove alpha$/.test(s))).toBe(true);
    expect(f.handed.get('ann')).toEqual([]);
    expect([f.passesAfter, f.framesAfter]).toEqual([[], []]);
    f.rg.host.dispose();
  }, 120_000);

  it('with the option off she is handed nothing from the pass in which her ship is gone', async () => {
    const f = await meet(300, true, 60, null, false);
    expect(f.gone).not.toBeNull();
    expect(f.handed.get('ann')).toEqual([]);
    expect(f.handed.get('bob')).toEqual(f.said);
    f.rg.host.dispose();
  }, 120_000);
});

/**
 * WHAT A DECODED ISLAND DOES NOT REPORT AGAIN, AGAINST WHAT A CRASH MAY UN-DO (island-core's hand-off 1.6, read
 * line by line against decision D66; builder F5; the table is in the hand-off, "F5"). One line of 1.6 was met by
 * nothing: ITEM 2, THE RECEIPTS BROUGHT FORWARD. An input given where the island stands applies, with itself,
 * whatever was still queued for that tick; what the queued ones did (a command's outcome, its events and
 * operations, a vessel born of it, one gone) the island holds for the report of its NEXT advance, and that is
 * in no bytes. A host that CHECKPOINTS the island between the two writes the effect of the queued command into the
 * checkpoint and its report into nothing: after a kill the restored island is the state after the command, and
 * nothing ever tells anybody what the command did. (The never-stopped universe is told at its next advance.)
 * `UniverseHost` writes no checkpoint of an island that carries such a report (`HostedIsland.carries`): the tail of its journal from the checkpoint before is replayed call by call, and the
 * island that results carries the report as the one that was killed did.
 *
 * Here: a pilot's stage command is stamped a tenth of a second ahead and queued; the island lands on that tick;
 * the directory gives the island an input of its own there (a timer), which
 * applies the queued command; the executor checkpoints every island (a graceful stop) and the process dies.
 * The command's own event (`stageFired`) is what the island carries; the separation it starts is timed, and
 * comes in the steps after (`decoupled`, with the piece that is born).
 */
import { describe, expect, it } from 'vitest';
import { v3 } from '@/core/math/vec3';
import { islandInput, stamp } from '@/universe/islands';
import { hostRig } from './hostRig';

async function flight(kill: boolean): Promise<{ carrying: string[]; islandId: string; rows: string[]; members: string[]; events: string[] }> {
  const rg = await hostRig(undefined, { padDuties: false });
  // (A stack with its last stage still on: the stage command parts it.)
  rg.ship('s', 'ann', v3.zero(), v3.zero(), 6);
  const islandId = rg.seat('ann', 's').islandId;
  rg.run(1);
  // (The island of a craft that coasts alone rests: a switch brings it to its clock's tick.)
  rg.host.input('ann', { kind: 'command', vesselId: 's', command: { kind: 'lights' } });
  const hosted = rg.host.islands.get(islandId)!;
  // (A tenth of a second on: the island will stand at its clock's tick there, and the directory stamps its own inputs with that tick.)
  const at = hosted.island.tick + 12;
  const queued = rg.host.input('ann', { kind: 'command', vesselId: 's', command: { kind: 'stage' } }, at);
  expect(queued.acceptance).toMatchObject({ accepted: true, appliedTick: at });
  // The island lands on the tick of the queued command (a rails advance lands there); nothing is applied yet.
  rg.wait(0.1);
  rg.host.advanceTo(islandId, at);
  expect(hosted.island.tick).toBe(at);
  // The directory's own input at that tick applies the queued command with itself. What
  // the command did is told to nobody yet: the island holds it for the report of its next advance.
  const told = rg.events.length;
  // (Any input of the directory's at that tick will do; this timer changes no state of the island.)
  const rec = rg.u.islandRec(islandId)!;
  islandInput(rg.u, rec, { ...stamp(rec, at), accountId: 'ann', kind: 'timer', timer: 'socketLost', vesselId: 's' });
  rg.host.settle();
  expect(hosted.island.tick).toBe(at);
  expect(rg.journal(islandId).slice(-3).map((r) => `${r.kind}@${r.tick - at}`)).toEqual(['input@-12', 'advance@0', 'input@0']);
  expect(rg.events.slice(told)).toEqual([]);
  // A GRACEFUL STOP: every island is checkpointed, the batch is written, the process dies.
  const carrying = rg.host.checkpointAll();
  rg.u.flush();
  if (kill) await rg.restore();
  // The universe goes on: its next advance reports what the queued command did; the separation follows.
  rg.run(1);
  const island = rg.host.islands.get(islandId)!.island;
  const out = {
    carrying,
    islandId,
    rows: [...rg.u.vessels.values()].filter((r) => r.status !== 'tombstone').map((r) => `${r.id}:${r.islandId ?? r.status}`).sort(),
    members: island.members.map((m) => m.vessel.id).sort(),
    events: rg.events.slice(told).map((e) => e.type),
  };
  rg.host.dispose();
  return out;
}

describe('a report an island carries for its next advance is not lost to a checkpoint (island-core 1.6, item 2; 15.4)', () => {
  it('a queued stage command applied by a directory input at its tick, then a checkpoint of every island and a kill: the island that carries the report is not checkpointed, its journal is replayed, and the restored universe is told what the command did exactly as the one that never stopped', async () => {
    const never = await flight(false);
    const restored = await flight(true);
    // The command's own event is told by the advance after it; the separation it started follows.
    expect(never.events).toContain('stageFired');
    expect(never.events).toContain('decoupled');
    expect(never.members.length).toBeGreaterThan(1);
    // The island that carried the report was not written: the executor is told which.
    expect(restored.carrying).toEqual([restored.islandId]);
    // The universe that was killed and restored is told the same, and holds the same vessels in the same hands.
    expect(restored.events).toEqual(never.events);
    expect(restored.members).toEqual(never.members);
    expect(restored.rows).toEqual(never.rows);
  }, 120_000);
});

/**
 * THE DIRECTORY RESTORED AFTER A RESTART (docs/ARCHITECTURE.md 15.4, 5.2, 5.9, U16, U19; review 1, finding 3):
 * what a store holds is the directory, and what a player is told at a restart is what the architecture says.
 *
 * (That every LATER DECISION of a restored directory is the decision of the one that never stopped is the
 * lane of `fuzz.test.ts`: both lanes killed and restored every few operations, everything said compared; and
 * `RESTORE_AUDIT=1` makes every rig of every suite compare itself with its restored self after every batch.)
 */
import { describe, expect, it } from 'vitest';
import type { StoredUniverse } from '@/core/contracts/universe';
import { padsOf } from '@/universe/pads';
import { ToldGate } from '@/universe/told';
import { HEAVY_FACTS, circular, fly, heavyCrowd, heavyRequest, pick, rig, rulesWith, ship, type Rig } from './fixtures';
import { restoredFrom, stateDiff } from './restore-audit';

/** The directory is killed at its last batch and comes back from its store, in the same rig. `downSeconds`: the universe was down that long (the wall clock moved, up-time did not). */
function killed(rg: Rig, downSeconds = 0): Rig {
  rg.u.flush();
  const r = restoredFrom(rg, rg.storage.read()!, rg.u.rules);
  r.time.down(Math.round(downSeconds * 1000));
  return { ...rg, u: r.u, time: r.time, storage: r.storage };
}

type Pads = { siteId: string; pads: string[] };
const launch = (rg: Rig, account: string, pad: Pads, reqId: number): ReturnType<Rig['u']['spawn']> => heavyRequest(rg, account, pad, reqId);
const intervalOf = (rg: Rig, pad: Pads, vesselId: string) => padsOf(rg.u).get(`${pad.siteId}/${pad.pads[0]!}`)!.timetable.intervals.find((i) => i.vesselId === vesselId) ?? null;

/** Every heavy pad of a site taken (ann on the first) and a queue of two behind them, a pilot in orbit, a parked ship of an owner who is away. */
async function crowd(rules = rulesWith({ pads: { reservationHold: 90, maxStay: 600, maxStayUpTime: 120, disconnectGrace: 20, safingTime: 5, meanCycle: 300 } })): Promise<{ rg: Rig; pad: Pads; seat: string }> {
  const rg = await rig(rules);
  const pad = heavyCrowd(rg, 'ann');
  expect(launch(rg, 'bob', pad, 2)).toMatchObject({ state: 'queued', position: 1 });
  expect(launch(rg, 'cat', pad, 3)).toMatchObject({ state: 'queued', position: 2 });
  ship(rg, 'orbiter', 'dan', circular(rg.mu, 7_200_000));
  rg.u.connect('dan');
  fly(rg, 'dan', 'orbiter');
  ship(rg, 'parked', 'eve', circular(rg.mu, 7_900_000, 0.3));
  rg.effects();
  return { rg, pad, seat: pad.seat };
}

describe('the directory restored from its store (15.4; review 1, finding 3)', () => {
  it('is the directory that wrote the store, member by member; restoring writes nothing; a restore of a restore is equal; the order of the store is not read', async () => {
    const { rg } = await crowd();
    rg.wait(7);
    rg.effects();
    rg.u.flush();
    const stored = rg.storage.read()!;
    const one = restoredFrom(rg, stored, rg.u.rules);
    expect(stateDiff(rg.u, one.u)).toEqual([]);
    // Nothing is decided, written or told by a restore.
    expect(one.u.drainEffects()).toEqual([]);
    one.u.flush();
    expect(one.storage.batches).toEqual([]);
    expect(one.u.writeSeq).toBe(stored.seq);
    // A restore of the restore.
    const two = restoredFrom({ defs: rg.defs, system: rg.system, time: one.time }, one.storage.read()!, one.u.rules);
    expect(stateDiff(rg.u, two.u)).toEqual([]);
    // The same store with every map in the opposite order.
    const backwards: StoredUniverse = {
      ...stored,
      vessels: new Map([...stored.vessels].reverse()),
      removed: new Map([...stored.removed].reverse()),
      rows: new Map([...stored.rows].reverse().map(([table, docs]) => [table, new Map([...docs].reverse())])),
    };
    expect(stateDiff(rg.u, restoredFrom(rg, backwards, rg.u.rules).u)).toEqual([]);
  });

  it('ids survive a restart: no island, clock, proposal, craft or queue number is issued twice', async () => {
    const { rg, pad } = await crowd();
    const before = { islands: new Set(rg.u.islands.keys()), clocks: new Set(rg.u.clocks.keys()), vessels: new Set(rg.u.vessels.keys()), queue: rg.u.queue.map((q) => q.seq) };
    expect(before.islands.size).toBeGreaterThan(0);
    const next = rg.u.nextNumber();
    const back = killed(rg);
    // The counter goes on above every number the store has seen.
    expect(back.u.nextNumber()).toBe(next + 1);
    ship(back, 'second', 'dan', circular(back.mu, 8_400_000, 0.2));
    back.u.connect('fay');
    ship(back, 'third', 'fay', circular(back.mu, 8_800_000, 0.1));
    const flown = fly(back, 'fay', 'third');
    expect(flown.islandId).not.toBeNull();
    expect(before.islands.has(flown.islandId!)).toBe(false);
    // A rate request makes a private clock: a new id.
    back.u.timeRequest('fay', back.u.liveTick(), { kind: 'setRate', warpIndex: 4 });
    const clockId = back.u.pilots.get('fay')!.clockId!;
    expect(before.clocks.has(clockId)).toBe(false);
    // A launch request: a new place number behind the two that wait, and (once seated) a craft id that was never issued.
    const q = launch(back, 'gus', pad, 9);
    expect(q).toMatchObject({ state: 'queued', position: 3 });
    const seqs = back.u.queue.map((e) => e.seq);
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(Math.min(...seqs.filter((s) => !before.queue.includes(s)))).toBeGreaterThan(Math.max(...before.queue));
    // A light launch is seated at once: its craft id was never issued (the heavy craft of before took `heavy-test`, `heavy-test-2`, ...).
    back.u.connect('hal');
    const light = [...padsOf(back.u).values()].filter((p) => p.class === 'light').sort((a, b) => (a.key < b.key ? -1 : 1))[0]!;
    const seated = back.u.spawn('hal', 10, { vehicleId: 'x', name: 'L', site: light.siteId, pad: light.padId, slot: { kind: 'live' } }, { ...HEAVY_FACTS, massKg: 40_000, diameter: 2 });
    expect(seated.state).toBe('seated');
    if (seated.state === 'seated') {
      expect(before.vessels.has(seated.vesselId)).toBe(false);
      expect(seated.vesselId).toBe(`heavy-test-${pad.pads.length + 1}`);
    }
  });

  it('a restart inside the resume window: the live clock did not advance and is held; every session is lost at the restart and one that resumes has its seat, its craft and its place in the queue', async () => {
    const { rg, pad, seat } = await crowd();
    rg.wait(5);
    rg.effects();
    const tickAtKill = rg.u.liveTick();
    const back = killed(rg, 40);
    const down = back.u.restarted(false);
    expect(down).toBe(40_000);
    // 5.2: the live clock stands where its stored mapping says and is held for the resume window.
    expect(back.u.liveTick()).toBe(tickAtKill);
    // Every session of before is lost at the restart (U16: the grace begins there, in up-time).
    for (const who of ['ann', 'bob', 'cat', 'dan']) expect(back.u.pilots.get(who)).toMatchObject({ connected: false });
    back.wait(10);
    back.effects();
    // ann, bob and dan resume 10 s after the restart: inside the reconnect grace and inside the pad's (20 s here).
    back.u.socketBack('ann');
    back.u.socketBack('bob');
    back.u.socketBack('dan');
    const fx = back.effects();
    expect(back.u.pilots.get('ann')).toMatchObject({ connected: true, vesselId: seat });
    expect(intervalOf(back, pad, seat)).toMatchObject({ phase: 'reserved', accountId: 'ann' });
    expect(back.u.pilots.get('dan')).toMatchObject({ connected: true, vesselId: 'orbiter' });
    expect(back.u.vessel('orbiter')).toMatchObject({ status: 'attended' });
    // The place in the queue is the session's: told again at the resume.
    expect(pick(fx, 'spawnQueued')).toContainEqual(expect.objectContaining({ accountId: 'bob', position: 1 }));
    expect(back.u.queue.map((q) => q.accountId)).toEqual(['bob', 'cat']);
    // The live clock is held for the whole resume window, then runs again from where it stood.
    back.wait(back.u.rules.time.resumeWindow - 11);
    expect(back.u.liveTick()).toBe(tickAtKill);
    back.wait(2);
    expect(back.u.liveTick()).toBeGreaterThan(tickAtKill);
    // The sessions that filled the other pads never come back: the pad's disconnect grace (20 s from the restart)
    // rolls their seats back, and THE QUEUE OF BEFORE THE RESTART IS SERVED IN ITS ORDER, FOR WHO IS THERE: bob.
    // cat has not resumed: it keeps its place and takes no pad (review 2, N7: the test below).
    const later = back.effects();
    const seated = pick(later, 'seatResult').filter((s) => s.ok);
    expect(seated.map((s) => [s.accountId, s.reqId])).toEqual([['bob', 2]]);
    expect(back.u.queue.map((q) => q.accountId)).toEqual(['cat']);
    // And the reconnect grace (from the restart) ends the sessions that did not resume, cat's request with its session.
    back.wait(back.u.rules.disconnect.reconnectGrace);
    expect(back.u.pilots.has('fill-1')).toBe(false);
    expect(back.u.pilots.has('cat')).toBe(false);
    expect(back.u.queue).toEqual([]);
    expect([...back.u.pilots.keys()].sort()).toEqual(['ann', 'bob', 'dan']);
  });

  // REVIEW 2, N7: THE QUEUE AFTER AN OUTAGE. The reviewer's restart: three restores in a row, the last after two
  // hours down, then `restarted`; q1 (bob) resumes, q2 (cat) never does. Seen then: a waiting request was told
  // `padOccupied, seconds: 7200` on an estimate of 140 s, and q2 was seated in its turn 60 s after the restart, its
  // pad held for a pilot who was not there until the grace rolled the seat back.
  it('the reviewer\'s restart (three restores, the last after two hours down; q1 resumes, q2 never does): q1 is told its place at once with an estimate that holds the rest of the resume window and nothing of the outage; a pad that frees seats q1; q2 keeps its place, is told nothing, takes NO pad, and its request ends with its session at the grace', async () => {
    const { rg, pad } = await crowd();
    rg.wait(5);
    rg.effects();
    const quotedUp = (r: Rig, who: string): number => r.u.queue.find((q) => q.accountId === who)!.toldReadyUpMs;
    const left = (quotedUp(rg, 'bob') - rg.time.upMs()) / 1000;
    expect(left).toBeGreaterThan(60);
    const catQuote = quotedUp(rg, 'cat');
    const back = killed(killed(killed(rg), 0), 7200);
    expect(back.u.restarted(false)).toBe(7_200_000);
    expect(back.u.queue.map((q) => [q.accountId, q.toldPosition])).toEqual([['bob', 1], ['cat', 2]]);
    // q1 resumes a second after the restart: its place again, at once, and the wait as it is: what was left of it
    // when the universe went down, and the 29 s the live clock is still held. No reason: nothing grew by a pad.
    back.wait(1);
    back.effects();
    back.u.socketBack('bob');
    const told = pick(back.effects(), 'spawnQueued');
    expect(told.map((q) => q.accountId)).toEqual(['bob']);
    expect(told[0]).toMatchObject({ position: 1, reason: null });
    expect(told[0]!.etaSeconds).toBeCloseTo(left + back.u.rules.time.resumeWindow - 1, 3);
    // The pads' disconnect grace (20 s of up-time from the restart) rolls back the seats of the sessions that did
    // not come back; the resume window ends at 30 s. Up to 45 s after the restart:
    back.wait(44);
    const fx = back.effects();
    // q1 is seated on a pad that freed.
    expect(pick(fx, 'seatResult').filter((s) => s.ok).map((s) => [s.accountId, s.reqId])).toEqual([['bob', 2]]);
    // q2 is not there: it keeps its place and its quote, is told nothing, and NO PAD IS HELD FOR IT: every pad of
    // the site but q1's is free.
    expect(back.u.queue.map((q) => q.accountId)).toEqual(['cat']);
    expect(quotedUp(back, 'cat')).toBe(catQuote);
    expect(pick(fx, 'spawnQueued').filter((q) => q.accountId === 'cat')).toEqual([]);
    const held = [...padsOf(back.u).values()].filter((p) => p.siteId === pad.siteId).flatMap((p) => p.timetable.intervals.filter((i) => i.phase !== 'done' && i.phase !== 'safing').map((i) => i.accountId));
    expect(held).toEqual(['bob']);
    expect([...back.u.vessels.values()].filter((v) => v.crafts.some((c) => c.ownerId === 'cat'))).toEqual([]);
    // Nobody was told a delay of the outage's length, at any moment.
    for (const q of [...told, ...pick(fx, 'spawnQueued')]) expect(q.reason?.seconds ?? 0).toBeLessThan(back.u.rules.time.resumeWindow);
    // The reconnect grace ends q2's session, and its request with it: refused, with the reason.
    back.wait(back.u.rules.disconnect.reconnectGrace);
    expect(back.u.pilots.has('cat')).toBe(false);
    expect(back.u.queue).toEqual([]);
    expect(pick(back.effects(), 'seatResult')).toContainEqual(expect.objectContaining({ accountId: 'cat', ok: false, reason: 'The session ended' }));
  });

  it('a request whose session comes back inside its grace AFTER a pad has freed is seated there and then, in its place', async () => {
    const { rg } = await crowd();
    rg.wait(5);
    const back = killed(rg, 40);
    back.u.restarted(false);
    back.wait(1);
    back.u.socketBack('cat');
    // 35 s after the restart: the fillers' seats are rolled back, the live clock runs. bob, FIRST in the queue, is
    // not back: cat, behind it, has a pad; bob still has the first place.
    back.wait(34);
    const fx = back.effects();
    expect(pick(fx, 'seatResult').filter((s) => s.ok).map((s) => s.accountId)).toEqual(['cat']);
    expect(back.u.queue.map((q) => q.accountId)).toEqual(['bob']);
    // bob is back 40 s after the restart, inside the reconnect grace: seated at once on a pad that stands free.
    back.wait(5);
    expect(back.u.pilots.get('bob')).toMatchObject({ connected: false });
    back.u.socketBack('bob');
    expect(pick(back.effects(), 'seatResult')).toContainEqual(expect.objectContaining({ accountId: 'bob', reqId: 2, ok: true }));
    expect(back.u.queue).toEqual([]);
  });

  it('a quote is a moment of up-time: the wall clock steps two hours while the universe is up (a corrected clock, a suspended host) and a request leaves the queue: who still waits is not told that its wait grew by 7,200 s for an occupied pad; its place moved, its estimate did not', async () => {
    const { rg } = await crowd();
    rg.wait(5);
    rg.effects();
    const cat = rg.u.queue.find((q) => q.accountId === 'cat')!;
    const quote = cat.toldReadyUpMs;
    rg.time.down(7_200_000);
    expect(rg.u.cancelSpawn('bob')).toBe(true);
    const told = pick(rg.effects(), 'spawnQueued');
    expect(told.map((q) => [q.accountId, q.position])).toEqual([['cat', 1]]);
    expect(told[0]!.reason?.seconds ?? 0).toBeLessThan(60);
    // (The estimate SHRANK: the launch ahead of it is gone.)
    expect(cat.toldReadyUpMs).toBeLessThanOrEqual(quote);
  });

  it('an outage longer than the resume window and the grace: a session that comes back late has lost its seat, and its craft is where it was, its own, with every date moved by the outage', async () => {
    const { rg } = await crowd();
    rg.wait(5);
    rg.u.sweep();
    rg.effects();
    const parkedDate = rg.u.vessel('parked')!.expiresWallMs;
    const eveSeen = rg.u.accounts.get('eve')!.lastSessionWallMs;
    expect(parkedDate).not.toBeNull();
    const hours = 3;
    const back = killed(rg, hours * 3600);
    expect(back.u.restarted(false)).toBe(hours * 3_600_000);
    // U19: nothing expires because the universe was down. Every date and every "last seen" moved by the outage.
    expect(back.u.accounts.get('eve')!.lastSessionWallMs).toBe(eveSeen + hours * 3_600_000);
    expect(back.u.vessel('parked')!.expiresWallMs).toBe(parkedDate! + hours * 3_600_000);
    expect(back.u.sweep().removed).toEqual([]);
    // Nobody resumes. The resume window and the grace pass (in up-time, from the restart).
    back.wait(back.u.rules.time.resumeWindow + back.u.rules.disconnect.reconnectGrace + 1);
    back.effects();
    expect(back.u.pilots.size).toBe(0);
    // dan's craft was flown by him when the universe went down: it is not removed; it coasts, his.
    const orbiter = back.u.vessel('orbiter')!;
    expect(orbiter.status).toBe('passive');
    expect(orbiter.crafts[0]!.ownerId).toBe('dan');
    // He comes back with a new session: nothing of his was removed while he was away, and he takes the seat again.
    back.u.connect('dan');
    expect(back.u.removedWhileAway('dan')).toEqual([]);
    expect(back.u.attach('dan', 'orbiter')).toMatchObject({ ok: true });
    // ann's seat on the pad was rolled back (the pad's disconnect grace): it is in the list she is told.
    back.u.connect('ann');
    expect(back.u.removedWhileAway('ann').map((r) => r.reason)).toEqual(['rolledBack']);
  });

  it('pad holds and the dwell cap count UP-TIME: a hold does not expire across an outage of 40 s, and neither it nor the cap of a stay is extended by the outage', async () => {
    const { rg, pad, seat } = await crowd();
    const hold = rg.u.rules.pads.reservationHold;
    rg.wait(10);
    const back = killed(rg, 40);
    back.u.restarted(false);
    back.u.socketBack('ann');
    back.effects();
    // 10 s of the hold had passed before the outage; 40 s of wall time passed in it. The hold is 90 s of up-time.
    back.wait(hold - 10 - 1);
    expect(intervalOf(back, pad, seat)).toMatchObject({ phase: 'reserved' });
    expect(back.u.vessel(seat)).not.toBeNull();
    back.wait(2);
    expect(back.u.vessel(seat)).toBeNull();
    expect(pick(back.effects(), 'padReleased')).toContainEqual(expect.objectContaining({ accountId: 'ann', reason: 'rolledBack' }));

    // The cap of a stay: 120 s of up-time from the moment the session flew to the craft.
    const again = await crowd();
    again.rg.u.flownTo('ann');
    const cap = again.rg.u.rules.pads.maxStayUpTime;
    again.rg.wait(30);
    const b = killed(again.rg, 40);
    b.u.restarted(false);
    b.u.socketBack('ann');
    b.effects();
    b.wait(cap - 30 - 1);
    expect(b.u.vessel(again.seat)).not.toBeNull();
    b.wait(2);
    expect(b.u.vessel(again.seat)).toBeNull();
  });

  it('a crash between two batches loses nothing that was told: what is not durable was not told, and what was told is in the restored directory', async () => {
    const { rg, pad } = await crowd();
    rg.u.flush();
    rg.storage.lag();
    const gate = new ToldGate<{ who: string; answer: ReturnType<Rig['u']['spawn']> }>(rg.u);
    // A launch request is decided: a place in the queue. Its batch is taken by the store and is not durable yet.
    gate.hold({ who: 'gus', answer: launch(rg, 'gus', pad, 7) });
    expect(gate.release()).toEqual([]);
    expect(rg.storage.durableSeq).toBeLessThan(rg.u.writeSeq);
    // THE CRASH, here. The directory that comes back never took the request, and nobody was told it did.
    const lost = restoredFrom(rg, rg.storage.read()!, rg.u.rules).u;
    expect(lost.queue.map((q) => q.accountId)).toEqual(['bob', 'cat']);
    expect(lost.pilots.has('gus')).toBe(false);
    // The store makes the batch durable: now it is told.
    rg.storage.settle();
    const told = gate.release();
    expect(told).toHaveLength(1);
    expect(told[0]!.answer).toMatchObject({ state: 'queued', position: 3 });
    // THE CRASH, after the telling: the place that was told is there.
    const kept = restoredFrom(rg, rg.storage.read()!, rg.u.rules).u;
    expect(kept.queue.map((q) => q.accountId)).toEqual(['bob', 'cat', 'gus']);
    expect(kept.queue.find((q) => q.accountId === 'gus')).toMatchObject({ reqId: 7, toldPosition: 3 });
    // A decision whose effects were not handed out when the batch was written: they are handed out by the restored directory.
    rg.u.cancelSpawn('bob');
    rg.u.flush();
    rg.storage.settle();
    const pending = rg.u.effects.map((e) => e.kind);
    expect(pending.length).toBeGreaterThan(0);
    const after = restoredFrom(rg, rg.storage.read()!, rg.u.rules).u;
    expect(after.drainEffects().map((e) => e.kind)).toEqual(pending);
  });
});

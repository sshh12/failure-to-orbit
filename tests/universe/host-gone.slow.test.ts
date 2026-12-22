/**
 * A HOST THAT IS GONE WHILE ITS DIRECTORY LIVES (ARCHITECTURE 15.4, "a worker isolate dying"; request
 * universe-directory-25, item 3; the lead's rule of 2026-12-03; src/universe/hostGone.ts has it whole). The
 * isolate that stepped an island ends; the directory, its records, its sessions and its store stand:
 *
 *   `Universe.hostGone(islandIds)`      the islands are FENCED (a new epoch: what the dead host still says is
 *                                       refused and journaled) and HELD, NOT ENDED (no plan steps them, a pilot
 *                                       aboard is on a clock of her own that stands, with the held text; what
 *                                       the dead host had written since the last batch is in no batch);
 *   `restoreHost(.., { islands })`      another host takes exactly those islands from the store, each as its
 *                                       last batch left it;
 *   its first look                      THE DIRECTORY FOLLOWS THE ISLAND BACK (its tick and its members' states,
 *                                       though earlier than the record's; a member with no row entered again;
 *                                       a row that is no member rolled back; the seats made one) and releases
 *                                       it: BEHIND ITS CLOCK BY THE OUTAGE. Its pilots' clock runs again, behind
 *                                       the one they were on, with the rejoin offered, never forced, and a
 *                                       notice in words; an island with nobody aboard catches up by itself.
 *
 * EVERY CASE IS FLOWN THREE WAYS: with the host in the directory's isolate, over a mirror (every word of the host
 * a message), and over a mirror with no directory beside the host (the stream of the sessions as two objects):
 * ./portRig.ts.
 */
import { describe, expect } from 'vitest';
import type { ServerMessage } from '@/core/contracts/net';
import { v3 } from '@/core/math/vec3';
import type { IslandInput } from '@/sim/island';
import type { HostMessages } from '@/universe/messages';
import { orbiter } from '../unit/sim-island/helpers';
import { TPS } from './fixtures';
import { CAPSULE, FERRY, hostRig, type HostRig } from './hostRig';
import { rule } from './mutation';
import { messagesOver, mirrorEnds, rehostOver, type PortKind } from './portRig';
import { wireExact } from './replica';

const KINDS: readonly PortKind[] = ['direct', 'mirror', 'mirror-split'];

interface Flight {
  rg: HostRig;
  feed: HostMessages;
  islandId: string;
  /** Everything ann's session was handed, in order. */
  told: ServerMessage[];
}

/** Ann at the levers of a ferry on the low orbit, on the live clock, her session's stream taken once. */
async function flight(kind: PortKind): Promise<Flight> {
  const rg = await hostRig(undefined, { recordOps: true, padDuties: false, port: kind });
  const feed = messagesOver(rg.host, rg.u);
  rg.ship('alpha', 'ann', v3.zero(), v3.zero(), FERRY);
  const seat = rg.seat('ann', 'alpha');
  const f: Flight = { rg, feed, islandId: seat.islandId, told: [] };
  take(f);
  return f;
}

function take(f: Flight): ServerMessage[] {
  const messages = f.feed.take('ann');
  f.told.push(...messages);
  return messages;
}

/** `n` control ticks of up-time, the executor's pass after each, and (unless `silent`) what ann is handed after each pass, which makes its batch. */
async function ticks(f: Flight, n: number, silent = false): Promise<void> {
  for (let k = 0; k < n; k++) {
    f.rg.time.advance(k % 3 === 2 ? 34 : 33);
    await f.rg.host.runAwaited({ upMs: f.rg.time.upMs() });
    if (!silent) take(f);
  }
}

const press = (f: Flight, throttle: number): ReturnType<HostRig['host']['input']> => f.rg.host.input('ann', { kind: 'controls', vesselId: 'alpha', controls: wireExact({ throttle }), sasHold: null });

/** Where the host holds the island: its tick, its hash, the throttle at ann's seat. */
function stands(f: Flight): { tick: number; hash: string; throttle: number } {
  const h = f.rg.host.islands.get(f.islandId)!;
  return { tick: h.island.tick, hash: h.island.hash(), throttle: h.island.seatOf('ann')?.controls.throttle ?? -1 };
}

/** What the dead host still says, with the epoch it held the island at: a report, as an exchange that was under way when its isolate ended. */
function lateReport(f: Flight, dead: HostRig['host'], epoch: number, tick: number): boolean {
  const ends = mirrorEnds(dead.u);
  if (!ends) return f.rg.u.holder.report(f.islandId, epoch, tick, []);
  return ends.endpoint.handle({ seq: 1_000_000, calls: [{ call: 'holder.report', args: [f.islandId, epoch, tick, [], false] }] }).answers[0] as boolean;
}

/** The rows of kind `refused` the store holds of the island's journal, as `call:epoch`. */
function refusals(f: Flight): string[] {
  const out: string[] = [];
  for (const w of f.rg.storage.writes('journal')) {
    if (w.row.islandId !== f.islandId || w.row.kind !== 'refused') continue;
    const said = w.row.input as { call: string; epoch: number };
    out.push(`${said.call}:${said.epoch}`);
  }
  return out;
}

const distance = (a: { x: number; y: number; z: number }, b: { x: number; y: number; z: number }): number => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

for (const kind of KINDS) {
  describe(`a host that is gone while its directory lives (15.4; the host ${kind === 'direct' ? 'in the directory\'s isolate' : kind === 'mirror' ? 'over a mirror' : 'over a mirror, the stream as two objects'})`, () => {
    rule(
      'hostGone.lostTimers',
      'THE PILOT\'S SOCKET IS LOST WHILE THE ISLAND IS HELD: her grace runs and no latch is armed while the flight stands, however long; where the island is released the latch\'s time begins: the flight flies on her last lever for those ten seconds and is latched then; her seat stands, and back inside her grace she has it',
      async () => {
        const f = await flight(kind);
        const { rg } = f;
        expect(press(f, 1).acceptance.accepted).toBe(true);
        await ticks(f, 30);
        rg.u.flush();
        const latchTime = rg.u.rules.disconnect.soloLatchTime;
        const { held } = rg.hostDies();
        f.feed.hostGone(rg.hostGone());
        // HER SOCKET IS LOST WHILE NO HOST FLIES HER ISLAND, and the outage is longer than the latch's time.
        rg.u.socketLost('ann');
        expect(rg.u.isArmed('grace:ann'), 'her grace runs').toBe(true);
        expect(rg.u.isArmed('latch:ann'), 'no latch of a flight that stands').toBe(false);
        rg.time.advance((latchTime + 5) * 1000);
        rg.u.run();
        rg.u.flush(true);
        expect(rg.u.isArmed('latch:ann')).toBe(false);
        expect(rg.u.pilots.get('ann')!.vesselId, 'her seat stands').toBe('alpha');
        // ANOTHER ISOLATE TAKES THE ISLAND. RELEASED: THE LATCH'S TIME BEGINS.
        await rg.restoreIslands(held);
        rehostOver(f.feed, rg.host);
        rg.host.settle();
        expect([...rg.u.islands.get(f.islandId)!.heldFor]).toEqual([]);
        expect(rg.u.isArmed('latch:ann'), 'the latch is armed where the island is released').toBe(true);
        const restored = stands(f).tick;
        // IT FLIES ON HER LAST LEVER for the latch's time less a second...
        await ticks(f, (latchTime - 1) * 30, true);
        expect(stands(f).throttle).toBe(1);
        expect(stands(f).tick - restored).toBeGreaterThan((latchTime - 2) * TPS);
        // ...AND IS LATCHED THEN.
        await ticks(f, 60, true);
        expect(stands(f).throttle).toBe(0);
        const timers = rg.host.journalOf(f.islandId).filter((r) => r.kind === 'input' && (r.input as { kind: string }).kind === 'timer').map((r) => [(r.input as { timer: string }).timer, r.tick > restored]);
        expect(timers.filter(([timer]) => timer === 'latchEnd'), 'one latch, at a tick the restored island flew').toEqual([['latchEnd', true]]);
        // BACK INSIDE HER GRACE: her seat, her craft.
        rg.u.socketBack('ann');
        rg.host.settle();
        await ticks(f, 3);
        expect(rg.u.pilots.get('ann')).toMatchObject({ vesselId: 'alpha', connected: true });
        expect(rg.u.isArmed('grace:ann')).toBe(false);
        rg.host.dispose();
      },
      300_000,
    );
    rule(
      ['hostGone.hold', 'hostGone.unbatched', 'hostGone.flyTo', 'hostGone.behind', 'U18.rejoin', 'hostGone.inputsTold'],
      'KILLED INSIDE A BATCH, A PILOT ABOARD: fenced and held, her clock stands with the held text and nobody else\'s moves; what the dead host wrote after its last batch is in none; the island comes back as that batch left it AND FLIES TO WHERE ITS DEAD HOST LAST REPORTED IT BEFORE IT REPORTS (the lever no batch held is lost with that host; no record goes back), and she is behind by the outage with the rejoin offered, told in words, never forced',
      async () => {
        const f = await flight(kind);
        const { rg } = f;
        expect(press(f, 1).acceptance.accepted).toBe(true);
        await ticks(f, 30);
        // A BATCH, AND THEN THREE CONTROL TICKS OF FLIGHT AND A LEVER THAT NO BATCH HOLDS.
        rg.u.flush();
        const saved = stands(f);
        expect(saved.throttle).toBe(1);
        const batches = rg.storage.batches.length;
        await ticks(f, 3, true);
        expect(press(f, 0.5).acceptance.accepted).toBe(true);
        expect(rg.storage.batches.length, 'nothing was handed to the store since the batch').toBe(batches);
        const record = rg.u.islands.get(f.islandId)!;
        const row = rg.u.vessels.get('alpha')!;
        const pilot = rg.u.pilots.get('ann')!;
        // (The record stands at the last control tick the host reported: two or three control ticks past the batch.)
        const reported = record.tick;
        expect(reported - saved.tick, 'the directory is ahead of the store by what the host reported since').toBeGreaterThanOrEqual(8);
        expect(row.headTick).toBe(reported);
        expect(pilot.clockId).toBe('live');
        const epoch = record.epoch;
        const live = { tick0: rg.u.live.tick0, anchorUpMs: rg.u.live.anchorUpMs, rate: rg.u.live.rate };

        // THE ISOLATE ENDS. THE SERVER NAMES ITS ISLANDS.
        const { dead, held } = rg.hostDies();
        expect(held).toEqual([f.islandId]);
        const gone = rg.hostGone();
        f.feed.hostGone(gone);
        expect(gone.held.map((g) => [g.islandId, g.epoch, g.pilots])).toEqual([[f.islandId, epoch + 1, ['ann']]]);
        expect(gone.withdrawn, 'the lever\'s journal row waited for a batch its host can no longer complete').toBeGreaterThanOrEqual(1);
        // FENCED AND HELD, NOT ENDED.
        expect(record.epoch).toBe(epoch + 1);
        expect([...record.heldFor]).toEqual(['host']);
        expect(rg.u.islands.has(f.islandId)).toBe(true);
        expect(pilot.vesselId, 'her seat stands').toBe('alpha');
        expect(pilot.connected).toBe(true);
        const plan = rg.u.plan({ upMs: rg.time.upMs() + 1000 }, () => ({ tick: record.tick, tau: null, thresholdWatch: false, inContact: false, terrainPending: false, mustIntegrate: true }))[0]!;
        expect(plan.heldFor).toContain('host');
        expect(plan.limitTick, 'no plan steps it').toBe(record.tick);
        // HER CLOCK IS HER OWN AND STANDS, WITH THE HELD TEXT; NOBODY ELSE'S MOVED.
        const own = rg.u.clocks.get(pilot.clockId!)!;
        expect(own.id).not.toBe('live');
        expect(own).toMatchObject({ kind: 'private', behind: true, behindOf: 'live', rate: 0 });
        expect(own.limitedBy).toMatchObject({ kind: 'held' });
        expect(own.limitedBy!.text).toMatch(/server .* failed.* restored/);
        expect({ tick0: rg.u.live.tick0, anchorUpMs: rg.u.live.anchorUpMs, rate: rg.u.live.rate }).toEqual(live);
        // ALL SHE IS TOLD: her clock, which stands.
        const during = take(f);
        expect(during.filter((m) => m.type === 'notice')).toEqual([]);
        const clockTold = during.filter((m) => m.type === 'clock' && m.role === 'own');
        expect(clockTold).toHaveLength(1);
        expect(clockTold[0]).toMatchObject({ clock: { rate: 0, limitedBy: { kind: 'held' } } });

        // THE OUTAGE: five seconds. The directory makes its batches; the island's record does not move; no grace runs.
        const liveBefore = rg.u.liveTick();
        rg.time.advance(5000);
        rg.u.run();
        rg.u.flush(true);
        expect(rg.u.liveTick() - liveBefore).toBe(5 * TPS);
        expect(record.tick).toBe(reported);
        expect(rg.u.isArmed('grace:ann')).toBe(false);
        expect(Math.floor(rg.u.tickOf(own)), 'her clock stood').toBe(reported);
        // THE STORE HOLDS THE ISLAND AS ITS LAST BATCH LEFT IT: the lever that no batch held is in none.
        const levers = rg.storage.writes('journal').filter((w) => w.row.islandId === f.islandId && w.row.kind === 'input' && (w.row.input as IslandInput).kind === 'controls');
        expect(levers.map((w) => (w.row.input as Extract<IslandInput, { kind: 'controls' }>).controls.throttle)).toEqual([1]);

        // ANOTHER ISOLATE TAKES THE ISLAND FROM THE STORE.
        await rg.restoreIslands(held);
        rehostOver(f.feed, rg.host);
        expect(stands(f), 'the island as its last batch left it').toEqual(saved);
        expect([...record.heldFor], 'the restore itself tells nothing').toEqual(['host']);
        rg.host.settle();
        // THE ISLAND FLEW TO THE DIRECTORY'S TICK BEFORE IT REPORTED (review 4's N2, the lead's law; `UniverseHost.flyTo`): the
        // record, and its member's head, stand where the dead host last reported them - nothing went back - and the row is
        // where the island holds the craft.
        expect(stands(f).tick, 'the island flew from the batch to where its dead host last reported it').toBe(reported);
        expect(record.tick).toBe(reported);
        expect(row.headTick).toBe(reported);
        const member = rg.host.islands.get(f.islandId)!.island.stateOf('alpha')!;
        expect(distance({ x: row.x, y: row.y, z: row.z }, member.r), 'the row is where the island holds the craft (twelve ticks of this orbit are 770 m)').toBeLessThan(60);
        // RELEASED: her clock runs again at 1x from where the island stands, behind the clock she was on by the outage.
        expect(record.heldFor.size).toBe(0);
        expect(record.gone).toBeUndefined();
        expect(pilot.clockId).toBe(own.id);
        expect(own).toMatchObject({ rate: 1, behind: true, behindOf: 'live', behindWhy: 'host' });
        expect(Math.floor(rg.u.tickOf(own))).toBe(reported);
        const behind = (rg.u.liveTick() - rg.u.tickOf(own)) / TPS;
        expect(behind).toBeGreaterThanOrEqual(5);
        expect(behind).toBeLessThan(5.05);
        // TOLD: the island anew, under its new epoch, and IN WORDS what happened and by how much she is behind.
        const after = take(f);
        const enter = after.filter((m) => m.type === 'islandEnter');
        expect(enter).toHaveLength(1);
        expect(enter[0]).toMatchObject({ islandId: f.islandId, epoch: epoch + 1, tick: reported });
        const notices = after.filter((m) => m.type === 'notice');
        expect(notices).toHaveLength(1);
        const text = (notices[0] as Extract<ServerMessage, { type: 'notice' }>).text;
        expect(text).toMatch(/^Flight restored: the server that flew it failed\. It stood for 5\.0 s, and its last 0\.1 s are flown again\. You are (\d+\.\d) s behind the clock you were on: REJOIN is offered/);
        // (Review 3, request -55, F9: the notice says that what she did in the lost seconds is gone - her lever of 0.5 was.)
        expect(text, 'the restore\'s notice says her inputs of the lost interval are gone').toMatch(/What you did in those 0\.1 s is lost with that server: the flight was flown again without it\.$/);
        expect((reported - saved.tick) / TPS).toBeLessThan(0.15);
        expect(Number(/You are (\d+\.\d) s behind/.exec(text)![1])).toBeCloseTo(behind, 1);
        // THE FLIGHT GOES ON under its pilot, at 1x, with the lever the store held (the one no batch held was lost with its host).
        await ticks(f, 30);
        expect(stands(f).tick - reported).toBeGreaterThanOrEqual(116);
        expect(stands(f).tick - reported).toBeLessThanOrEqual(120);
        expect(stands(f).throttle).toBe(1);
        // THE REJOIN IS HERS TO TAKE OR LEAVE. Under thrust it is not offered; coasting it is, and its key says what happened.
        expect(rg.u.rejoinOffer('ann')).toBeNull();
        expect(press(f, 0).acceptance.accepted).toBe(true);
        // (The engine runs down for a moment after the lever is closed.)
        for (let k = 0; k < 300 && row.integrated; k++) await ticks(f, 1);
        expect(row.integrated).toBe(false);
        const offer = rg.u.rejoinOffer('ann');
        expect(offer).toMatchObject({ kind: 'rejoin', toClockId: 'live' });
        expect(offer!.label).toMatch(/^REJOIN \(flight restored: \d+\.\d s behind\)$/);
        await ticks(f, 60);
        expect(pilot.clockId, 'two seconds on she is where she was: nothing took her back').toBe(own.id);
        expect(rg.u.rejoin('ann')).toMatchObject({ ok: true });
        rg.host.settle();
        expect(pilot.clockId).toBe('live');
        void dead;
        rg.host.dispose();
      },
      120_000,
    );

    rule(
      ['hostGone.fence', 'fence.writes'],
      'KILLED BETWEEN TWO BATCHES, AND THE DEAD HOST SPEAKS AFTER THE FENCE: the island comes back exactly as it was; a report and a journal row that carry the old epoch are refused and journaled, once each, and neither is in the store\'s journal of the island',
      async () => {
        const f = await flight(kind);
        const { rg } = f;
        press(f, 1);
        await ticks(f, 20);
        // (The take of the last pass made its batch: nothing waits. The store holds the island's steps to the tick it
        // stands at; the directory's record is the last control tick it reported, no later.)
        const saved = stands(f);
        const record = rg.u.islands.get(f.islandId)!;
        expect(record.tick).toBeLessThanOrEqual(saved.tick);
        const reported = record.tick;
        const epoch = record.epoch;
        const { dead, held } = rg.hostDies();
        const gone = rg.hostGone();
        f.feed.hostGone(gone);
        expect(gone.withdrawn).toBe(0);
        // THE DEAD HOST'S LAST WORDS: a report of four ticks on, and a row of its journal, with the epoch it held.
        expect(lateReport(f, dead, epoch, saved.tick + 4), 'a report with the old epoch').toBe(false);
        expect(record.tick).toBe(reported);
        const rows = (): number => rg.storage.read()!.islands.get(f.islandId)!.journal.length;
        const before = rows();
        // (A refusal is a row of the island's journal that is no call on the island: it has no place among the rows a restore replays.)
        const row = { islandId: f.islandId, epoch, kind: 'step' as const, tick: saved.tick + 4, input: null, seq: 9_999 };
        const ends = mirrorEnds(dead.u);
        if (ends) ends.endpoint.handle({ seq: 1_000_001, calls: [{ call: 'write', args: [{ kind: 'journal', row }] }] });
        else rg.u.write({ kind: 'journal', row });
        // (Said twice: journaled once.)
        expect(lateReport(f, dead, epoch, saved.tick + 8)).toBe(false);
        rg.time.advance(1000);
        rg.u.flush(true);
        expect(refusals(f).sort()).toEqual([`journal:${epoch}`, `report:${epoch}`]);
        expect(rows() - before, 'no row of the dead host is among the rows a restore replays').toBe(0);
        expect(rg.storage.writes('journal').some((w) => w.row.seq === 9_999)).toBe(false);
        // IT COMES BACK AS IT WAS, and the record has nothing to go back by.
        await rg.restoreIslands(held);
        rehostOver(f.feed, rg.host);
        expect(stands(f)).toEqual(saved);
        rg.host.settle();
        expect(record.tick).toBe(saved.tick);
        expect(record.heldFor.size).toBe(0);
        const notice = take(f).find((m) => m.type === 'notice') as Extract<ServerMessage, { type: 'notice' }> | undefined;
        expect(notice?.text).toMatch(/^Flight restored: the server that flew it failed\. It stood for 1\.0 s\. You are 1\.0 s behind/);
        await ticks(f, 30);
        expect(stands(f).tick - saved.tick).toBeGreaterThanOrEqual(116);
        rg.host.dispose();
      },
      120_000,
    );

    rule(
      ['hostGone.followBack', 'hostGone.rolledBack', 'hostGone.told'],
      'A ROW BORN AFTER THE BATCH, AND WHAT SHE WAS TOLD OF IT: a stage she fired in a batch the store never made durable is not in the island that comes back; the rows of its pieces are rolled back (tombstones that name no other, told removed `rolledBack`); what she was told `provisional` and does not happen again is told as rolled back, ONCE; and when she fires the stage again the same ids are borne again and taken',
      async () => {
        const f = await flight(kind);
        const { rg } = f;
        press(f, 1);
        await ticks(f, 20);
        const record = rg.u.islands.get(f.islandId)!;
        expect([...record.vessels]).toEqual(['alpha']);
        const saved = stands(f);
        // FROM HERE THE STORE TAKES BATCHES AND MAKES NONE DURABLE: what she is told of them is provisional.
        rg.storage.lag();
        const before = f.told.length;
        for (let n = 0; n < 3; n++) {
          expect(rg.host.input('ann', { kind: 'command', vesselId: 'alpha', command: { kind: 'stage' } }).acceptance.accepted).toBe(true);
          await ticks(f, 45);
        }
        const lost = f.told.slice(before).filter((m): m is Extract<ServerMessage, { type: 'event' }> => m.type === 'event' && m.epoch > 0);
        expect(lost.length).toBeGreaterThan(0);
        // (An event says `provisional` when its TICK is past what the store holds. The stage was applied where the island
        // stood, a tick the store holds, and its events do not say it, though the lever's own journal row is in a batch
        // that is not durable: what is kept for the roll-back is every event whose BATCH is not durable, `TakeJoin`.)
        expect(lost.map((m) => m.event.type)).toContain('stageFired');
        expect(lost.map((m) => m.event.type)).toContain('decoupled');
        const pieces = [...record.vessels].filter((id) => id !== 'alpha').sort();
        expect(pieces.length, 'the stages left pieces, with rows').toBeGreaterThan(0);
        // THE ISOLATE ENDS, AND THE STORE LOSES WHAT IT HAD NOT MADE DURABLE.
        const { held } = rg.hostDies();
        f.feed.hostGone(rg.hostGone());
        expect(rg.storage.lose()).toBeGreaterThan(0);
        rg.storage.lag(false);
        rg.time.advance(2000);
        await rg.restoreIslands(held);
        rehostOver(f.feed, rg.host);
        expect(stands(f)).toEqual(saved);
        const seen = rg.seen.length;
        rg.host.settle();
        // THE ROWS THAT ARE NO MEMBERS ARE ROLLED BACK.
        expect([...record.vessels]).toEqual(['alpha']);
        for (const id of pieces) expect(rg.u.vessels.get(id), id).toMatchObject({ status: 'tombstone', mergedInto: null, islandId: null });
        expect(rg.seen.slice(seen).filter((e) => e.kind === 'removed').map((e) => e.kind === 'removed' && `${e.vesselId}:${e.reason}`).sort()).toEqual(pieces.map((id) => `${id}:rolledBack`));
        expect(rg.host.islands.get(f.islandId)!.island.members.map((m) => m.vessel.id)).toEqual(['alpha']);
        // SHE IS TOLD, EACH THING ONCE, WHEN THE FLIGHT HAS PASSED WHERE IT HAPPENED AND IT HAS NOT HAPPENED AGAIN.
        const at = f.told.length;
        await ticks(f, 30 * 6);
        const after = f.told.slice(at);
        expect(after.filter((m) => m.type === 'islandEnter')).toHaveLength(1);
        const back = after.filter((m): m is Extract<ServerMessage, { type: 'notice' }> => m.type === 'notice' && m.kind === 'resync');
        expect(back.length).toBeGreaterThan(0);
        for (const m of back) expect(m.text).toMatch(/^Rolled back: .* (was|were) shown in the part of the flight that was lost when its server failed, and did not happen again in the flight as it was restored$/);
        // What the notices name, with how often: exactly what she was told of the lost batches and the island that came back did not say again.
        const named = new Map<string, number>();
        for (const m of back) {
          for (const item of m.text.slice('Rolled back: '.length, m.text.search(/ (was|were) shown in /)).split(', ')) {
            const times = / \((\d+) times\)$/.exec(item);
            const what = times ? item.slice(0, times.index) : item;
            named.set(what, (named.get(what) ?? 0) + (times ? Number(times[1]) : 1));
          }
        }
        const again = new Set(after.filter((m) => m.type === 'event').map((m) => (m.type === 'event' ? `${m.tick}|${m.event.type}|${m.event.vesselId}` : '')));
        const expected = new Map<string, number>();
        for (const m of lost) {
          if (again.has(`${m.tick}|${m.event.type}|${m.event.vesselId}`)) continue;
          const what = `${m.event.type} of ${m.event.vesselId}`;
          expected.set(what, (expected.get(what) ?? 0) + 1);
        }
        expect([...named].sort()).toEqual([...expected].sort());
        expect(named.get('stageFired of alpha')).toBe(3);
        expect(named.get('decoupled of alpha')).toBeGreaterThanOrEqual(1);
        const told = back.length;
        await ticks(f, 60);
        expect(f.told.slice(at).filter((m) => m.type === 'notice' && m.kind === 'resync'), 'nothing is told twice').toHaveLength(told);
        // WHAT THE ISLAND SAYS AGAIN IN THE SAME WORDS IS TAKEN: she fires the stages, and the same ids are borne again.
        for (let n = 0; n < 3; n++) {
          expect(rg.host.input('ann', { kind: 'command', vesselId: 'alpha', command: { kind: 'stage' } }).acceptance.accepted).toBe(true);
          await ticks(f, 45);
          for (const id of [...record.vessels]) if (pieces.includes(id)) expect(rg.u.vessels.get(id)!.status, id).toBe('unattended');
        }
        const borne = (): string[] => pieces.filter((id) => rg.u.vessels.get(id)?.status !== 'tombstone');
        for (let k = 0; k < 300 && borne().length < pieces.length; k++) await ticks(f, 1);
        expect(borne(), `the rows ${JSON.stringify([...rg.u.vessels.values()].map((r) => `${r.id}:${r.status}`))}`).toEqual(pieces);
        rg.host.dispose();
      },
      120_000,
    );

    rule(
      ['hostGone.entered'],
      'A CRAFT THE DEAD HOST REPORTED GONE AFTER ITS LAST BATCH IS BACK, AND SO IS ITS PILOT: the island comes back with the craft, its row is entered again under its id and its removal taken back, she is seated in it again, on a clock of her own behind the one she was on, and told in words; what the directory had decided for the island of before is carried out by nobody',
      async () => {
        // Two pilots in one island, 150 m apart: ann, whose craft will be reported gone, and bob.
        const rg = await hostRig(undefined, { recordOps: true, padDuties: false, port: kind });
        const feed = messagesOver(rg.host, rg.u);
        rg.ship('alpha', 'ann', v3.zero(), v3.zero(), FERRY);
        rg.ship('beta', 'bob', { x: 0, y: 150, z: 0 }, v3.zero(), FERRY);
        rg.seat('ann', 'alpha');
        rg.seat('bob', 'beta');
        const f: Flight = { rg, feed, islandId: '', told: [] };
        take(f);
        press(f, 1);
        await ticks(f, 20);
        f.islandId = rg.u.vessels.get('alpha')!.islandId!;
        const record = rg.u.islands.get(f.islandId)!;
        expect([...record.vessels].sort(), 'the two craft are in one island').toEqual(['alpha', 'beta']);
        const saved = stands(f);
        const pilot = rg.u.pilots.get('ann')!;
        // THE DEAD HOST'S LAST REPORT, AFTER THE BATCH: her craft is destroyed. The directory's row goes, and her seat with it.
        expect(rg.u.remove('alpha', 'destroyed', true)).toBe('removed');
        expect(rg.u.vessels.has('alpha')).toBe(false);
        expect(pilot.vesselId).toBeNull();
        expect(rg.u.islands.has(f.islandId), 'the island stands: bob is in it').toBe(true);
        expect(rg.u.effects.some((e) => e.kind === 'islandInput' && e.islandId === f.islandId), 'a stamped input waits for the host of the island').toBe(true);
        const { held } = rg.hostDies();
        const gone = rg.hostGone();
        f.feed.hostGone(gone);
        expect(gone.held.find((g) => g.islandId === f.islandId)!.pilots, 'bob is aboard; her craft is gone').toEqual(['bob']);
        expect(rg.u.effects.some((e) => e.kind === 'islandInput' && e.islandId === f.islandId), 'what was decided for the island of before is carried out by nobody').toBe(false);
        rg.time.advance(3000);
        rg.u.flush(true);
        await rg.restoreIslands(held);
        rehostOver(f.feed, rg.host);
        expect(stands(f)).toEqual(saved);
        rg.host.settle();
        // THE CRAFT IS BACK UNDER ITS ID, AND SHE IS IN IT.
        const row = rg.u.vessels.get('alpha');
        expect(row).toMatchObject({ status: 'attended', islandId: f.islandId, headTick: saved.tick });
        expect(rg.u.goneIds.has('alpha')).toBe(false);
        expect(record.vessels.has('alpha')).toBe(true);
        expect(pilot.vesselId).toBe('alpha');
        expect(rg.host.islands.get(f.islandId)!.island.member('alpha')!.pilot).toBe('ann');
        const own = rg.u.clocks.get(pilot.clockId!)!;
        expect(own).toMatchObject({ kind: 'private', rate: 1, behind: true, behindOf: 'live', behindWhy: 'host' });
        // NOT A SILENT REVERSAL: the island anew, and in words what happened.
        const after = take(f);
        expect(after.filter((m) => m.type === 'islandEnter')).toHaveLength(1);
        // (She is told what the directory had decided before the host was gone too, the loss of her craft: then that the flight was restored.)
        const notices = after.filter((m): m is Extract<ServerMessage, { type: 'notice' }> => m.type === 'notice').map((m) => m.text);
        expect(notices.filter((text) => /^Flight restored: the server that flew it failed\. It stood for 3\.0 s.*You are \d+\.\d s behind the clock you were on/.test(text)), notices.join(' | ')).toHaveLength(1);
        // AND SHE FLIES IT.
        await ticks(f, 30);
        expect(stands(f).tick - saved.tick).toBeGreaterThanOrEqual(116);
        expect(stands(f).throttle).toBe(1);
        rg.host.dispose();
      },
      120_000,
    );

    rule(
      ['U18.catchUp'],
      'AN ISLAND WITH NO PILOT ABOARD CATCHES UP BY ITSELF: a ship nobody attends that is flown through the air on the live clock stands for the outage; released, it stays on the live clock, is on no clock of its own, and its executor brings it on by the deferred lane\'s slice a pass until it stands at its clock\'s tick',
      async () => {
        const rg = await hostRig(undefined, { recordOps: true, padDuties: false, port: kind });
        // Ann's capsule, 160 km up and sinking: its coast meets the air some 100 s on. Ann has no session. Two pilots of other accounts fly far from it.
        const vessel = orbiter(rg.defs, 's', CAPSULE, rg.mu, rg.leo, { x: -240_000, y: 0, z: 0 }, { x: -200, y: 0, z: 0 });
        for (const c of vessel.crafts) c.ownerId = 'ann';
        rg.u.account('ann');
        rg.host.enter(vessel, rg.earth, rg.u.liveTick());
        rg.parked('b', 'bob', 3_000_000);
        rg.seat('bob', 'b');
        const rec = rg.u.vessels.get('s')!;
        for (let k = 0; k < 150 && rec.status === 'passive'; k++) await rg.fly(1);
        expect(rec.status).toBe('unattended');
        await rg.fly(2);
        const islandId = rec.islandId!;
        const record = rg.u.islands.get(islandId)!;
        expect(record.clockId).toBe('live');
        expect(rec.integrated).toBe(true);
        rg.u.flush();
        const tick = (): number => rg.host.islands.get(islandId)!.island.tick;
        const saved = tick();
        const clocks = rg.u.clocks.size;
        // THE ISOLATE ENDS; TEN SECONDS LATER ANOTHER HAS ITS ISLANDS.
        const { held } = rg.hostDies();
        const gone = rg.hostGone();
        expect(gone.held.find((g) => g.islandId === islandId)).toMatchObject({ pilots: [], clockId: 'live' });
        expect([...record.heldFor]).toEqual(['host']);
        rg.time.advance(10_000);
        rg.u.run();
        rg.u.flush(true);
        expect(record.tick, 'an unattended run waits').toBeLessThanOrEqual(saved);
        await rg.restoreIslands(held);
        rg.host.settle();
        // RELEASED: on the live clock still, on no clock of its own, ten seconds short of it.
        expect(record.heldFor.size).toBe(0);
        expect(record.clockId).toBe('live');
        expect(rec.clockId).toBe('live');
        // (The one clock more is bob's own: a pilot aboard is behind, with the rejoin. Nothing was made for the island nobody is aboard.)
        expect(rg.u.clocks.size).toBe(clocks + 1);
        expect(tick()).toBe(saved);
        expect(rg.u.liveTick() - tick()).toBeGreaterThanOrEqual(10 * TPS);
        // IT CATCHES UP BY ITSELF, a slice a pass: two seconds of its flight in a tenth of a second of the executor's.
        const slice = 2 * TPS;
        let passes = 0;
        for (; passes < 40 && rg.u.liveTick() - tick() > 12; passes++) {
          const from = tick();
          rg.time.advance(100);
          await rg.host.runAwaited({ upMs: rg.time.upMs() }, { deferredTicks: slice });
          expect(tick() - from, `pass ${passes}: no more than its slice`).toBeLessThanOrEqual(slice);
          expect(record.clockId).toBe('live');
          expect(rg.host.islands.get(islandId)!.behind).toBe(false);
        }
        expect(passes, 'it took several passes, and stands at its clock').toBeGreaterThan(3);
        expect(passes).toBeLessThan(12);
        expect(rg.u.liveTick() - tick()).toBeLessThanOrEqual(12);
        // FROM THERE IT FLIES AT ITS CLOCK'S RATE, measured as every island is.
        const from = tick();
        for (let k = 0; k < 10; k++) {
          rg.time.advance(100);
          await rg.host.runAwaited({ upMs: rg.time.upMs() }, { deferredTicks: slice });
        }
        expect(tick() - from).toBe(TPS);
        expect(rg.host.islands.get(islandId)!.catchUp ?? false).toBe(false);
        expect(rg.u.clocks.size).toBe(clocks + 1);
        rg.host.dispose();
      },
      300_000,
    );
  });
}

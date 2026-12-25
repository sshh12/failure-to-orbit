/**
 * NO POSE AHEAD OF AN OUTCOME, AND THE ORDER OF THE OUTCOMES (the lead's decision of 2026-12-03; src/net/session/
 * budget.ts "OUTCOMES AT A BREAK-UP", src/net/session/server.ts). THE TRACED SHAPE (the predicting client's
 * resyncs since contact between vessels is real: out/scratch/netcode-client/b6-seed0-order.ts): at a break-up the
 * shard reports some thirty `outcome` operations of one tick, the session's budget lets them out a few at a time,
 * and the frames did not wait: a key of the next tick stated the pose of a member AFTER a contact whose outcome
 * the session had not been sent. Held here on the REAL `ServerSession`:
 *
 *   - thirty outcomes of one tick, a key of the next, a budget that passes three: the key names no member whose
 *     outcome is unsent, the pilot's own craft's outcome is the first out, then the nearest members;
 *   - the deltas against that key never name a member the key left out; a member is back with the first key
 *     offered after its outcome has gone, and never before;
 *   - debris after every other member, whatever its distance; never by arrival;
 *   - the structure reserve pays the outcomes of a break-up at once, and not a byte of the bucket goes with them;
 *   - an operation that names a member still pins its waiting outcome before itself (protocol 4's rule), and a
 *     pose offered after a `replace` cannot leave before it (the order of the stream, protocol 7).
 */
import { said } from '../../support/said';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { IslandOpBody, ServerMessage } from '@/core/contracts/wire';
import { DEFAULT_UNIVERSE_RULES } from '@/core/contracts/net';
import { budgetClassOf, DownstreamBudget, type BudgetOptions } from '@/net/session/budget';
import { assembleFrame, decodeFrame, encodeMessage } from '@/net/codec/framing';
import { operationRole, randomMessage, supersedeKey } from '@/net/codec/messages';
import { Gen } from '@/net/codec/schema';
import { encodeIslandInput, type IslandInput } from '@/sim/island';
import { Sender } from '@/net/transport/sender';
import { NO_LOAN, TestGateway, type Sent } from './helpers/gateway';
import { NARROW, NARROW_RULES } from './helpers/narrow';
import { blobOf } from './helpers/onWire';
import { helm } from '@/net/testing/scenes';

type Key = Extract<ServerMessage, { type: 'islandKey' }>;
type Delta = Extract<ServerMessage, { type: 'islandDelta' }>;
type Op = Extract<ServerMessage, { type: 'islandOp' }>;

const decodeOne = (record: Uint8Array): ServerMessage => decodeFrame(assembleFrame([record]), { source: 'server' }).messages[0] as ServerMessage;

/**
 * A gateway session: no key and no delta states a member whose outcome waits.
 */
const withholding = (budget: BudgetOptions, onSent: (s: Sent) => void): TestGateway => new TestGateway(budget, onSent);

function sampleOf<T>(make: (g: Gen) => T | undefined): T {
  for (let seed = 1; seed < 500; seed++) {
    const v = make(new Gen(seed));
    if (v !== undefined) return v;
  }
  throw new Error('no random instance has what the test needs');
}
const keyVessel = { ...sampleOf((g) => randomMessage('islandKey', g).vessels[0]), frame: null, stations: [helm(0, [])] };
const pose = sampleOf((g) => randomMessage('islandDelta', g).vessels.find((v) => v.pose !== null)?.pose ?? undefined);

const MEMBERS = 30;
const ISLAND = 1;
/** Member k is the pilot's own craft for k = 0; the others stand `distanceOf(k)` metres from it: FARTHER for a lower slot, so the order of arrival (slot order) is the reverse of the order of distance. */
const distanceOf = (k: number): number => (k === 0 ? 0 : (MEMBERS - k) * 10);
const idOf = (k: number): string => (k === 0 ? 'craft' : `craft~piece-${k}`);
const key = (tick: number, members = MEMBERS): Key => ({ type: 'islandKey', island: ISLAND, tick, vessels: Array.from({ length: members }, (_, k) => ({ ...keyVessel, slot: k, acc: null, pos: { x: keyVessel.pos.x + distanceOf(k), y: keyVessel.pos.y, z: keyVessel.pos.z } })) });
const delta = (tick: number, keyTick: number, members = MEMBERS): Delta => ({ type: 'islandDelta', island: ISLAND, tick, keyTick, vessels: Array.from({ length: members }, (_, k) => ({ slot: k, pose, supported: null, stations: null, fast: null })) });
let opSeq = 0;
const op = (vesselId: string, tick: number, body: IslandOpBody): Op => ({ type: 'islandOp', island: ISLAND, epoch: 0, tick, seq: ++opSeq, vesselId, body, checksum: null });
/**
 * The whole member, 1,000 bytes of it: A POSITION (no kind that changes the member - request server-persistence-25, the lead's
 * decision of 2026-12-15: what only says where a member is now is latest-wins by these rules; what ends or changes what a
 * member is, is a RECORD that leaves by its own rule, tests/unit/net/records.test.ts). Until that decision these cases named
 * `partDestroyed`, and every whole outcome was latest-wins.
 */
const outcome = (k: number, tick: number, bytes = 1000): Op => op(idOf(k), tick, { op: 'outcome', slot: k, outcomes: [], whole: true, member: blobOf(new Uint8Array(bytes).fill(k + 1)) });

/** What left, in order, as text: `outcome:<slot>`, `key@<tick>[slots]`, `delta@<tick>[slots]`, `op:<kind>`. */
function names(sent: Sent[]): string[] {
  return sent.flatMap((s) => {
    const m = decodeOne(s.record);
    if (m.type === 'islandOp') return [m.body.op === 'outcome' ? `outcome:${m.body.slot}` : `op:${m.body.op}`];
    if (m.type === 'islandKey') return [`key@${m.tick}[${m.vessels.map((v) => v.slot).join(',')}]`];
    if (m.type === 'islandDelta') return [`delta@${m.tick}[${m.vessels.map((v) => v.slot).join(',')}]`];
    return [];
  });
}
const slotsOf = (name: string): number[] => {
  const inner = name.slice(name.indexOf('[') + 1, -1);
  return inner.length === 0 ? [] : inner.split(',').map(Number);
};

describe('no pose ahead of an outcome; the order of the outcomes under the budget', () => {
  it('THE TRACED SHAPE: thirty outcomes of one tick, a key of the next, a budget that passes three: the key names no member whose outcome is unsent; the own craft\'s outcome is the first out, then the nearest', () => {
    const sent: Sent[] = [];
    // No burst and no structure reserve: the outcomes have their floor share of the sustained rate and nothing else.
    const gw = withholding({ bytesPerSecond: 6000, burstSeconds: 0, ...NO_LOAN }, (s) => sent.push(s));
    gw.session.setOwnSlot(0);
    gw.at(1000);
    gw.push(key(120));
    gw.at(1033);
    expect(names(sent)).toEqual([`key@120[${Array.from({ length: MEMBERS }, (_, k) => k).join(',')}]`]);
    sent.length = 0;

    // THE BREAK-UP: thirty outcomes stamped at one tick, offered in slot order (the farthest piece first, the pilot's own craft among them at slot 0).
    for (let k = MEMBERS - 1; k >= 0; k--) gw.push(outcome(k, 124));
    // (An outcome waits for the flush of what follows it: none has left on its own arrival.)
    expect(names(sent)).toEqual([]);
    // THE KEY OF THE NEXT TICK, offered before any time has passed: and the deltas against it.
    gw.push(key(128));
    const first = names(sent);
    const outFirst = first.filter((n) => n.startsWith('outcome:')).map((n) => Number(n.slice(8)));
    // The budget passed a few of the thirty (its bucket), THE OWN CRAFT FIRST, THEN THE NEAREST (slot 29 at 10 m, 28 at 20 m ...).
    expect(outFirst.length).toBeGreaterThanOrEqual(1);
    expect(outFirst.length).toBeLessThanOrEqual(5);
    expect(outFirst[0]).toBe(0);
    expect(outFirst.slice(1)).toEqual(Array.from({ length: outFirst.length - 1 }, (_, i) => MEMBERS - 1 - i));
    for (let t = 1066; t <= 1500; t += 33) {
      gw.at(t);
      gw.push(delta(128 + Math.round((t - 1033) * 0.12), 128));
    }
    const all = names(sent);
    const gone = new Set<number>();
    let keySlots: number[] | null = null;
    for (const n of all) {
      if (n.startsWith('outcome:')) gone.add(Number(n.slice(8)));
      else if (n.startsWith('key@128')) {
        keySlots = slotsOf(n);
        // THE KEY NAMES NO MEMBER WHOSE OUTCOME IS UNSENT: exactly the members whose outcome had left when it was offered.
        expect(keySlots.sort((a, b) => a - b)).toEqual([...outFirst].sort((a, b) => a - b));
      } else if (n.startsWith('delta@')) {
        // A delta names only members its key holds (the others have no key state at the client), each with its outcome gone.
        expect(keySlots, 'a delta left before its key').not.toBeNull();
        for (const slot of slotsOf(n)) {
          expect(keySlots!).toContain(slot);
          expect(gone.has(slot), `a pose of slot ${slot} left before its outcome`).toBe(true);
        }
      }
    }
    expect(keySlots).not.toBeNull();
    // THE ORDER OF THE OUTCOMES OVER THE WHOLE BREAK-UP: the own craft, then by distance (29, 28, ... 1): never by arrival.
    for (let t = 1533; t <= 40_000; t += 33) gw.at(t);
    const order = names(sent).filter((n) => n.startsWith('outcome:')).map((n) => Number(n.slice(8)));
    expect(order).toEqual([0, ...Array.from({ length: MEMBERS - 1 }, (_, i) => MEMBERS - 1 - i)]);
    expect(gw.session.budget.outcomesWaiting).toBe(0);
    expect(gw.session.budget.stats.posesWithheld).toBeGreaterThan(0);

    // THE NEXT KEY, with every outcome gone, holds every member again, and so do its deltas.
    sent.length = 0;
    gw.push(key(4800));
    gw.at(40_100);
    gw.push(delta(4804, 4800));
    gw.at(40_200);
    const after = names(sent);
    expect(slotsOf(after.find((n) => n.startsWith('key@4800'))!)).toHaveLength(MEMBERS);
    expect(slotsOf(after.find((n) => n.startsWith('delta@4804'))!)).toHaveLength(MEMBERS);
  });

  it('a member a key left out stays out of the deltas against that key AFTER its outcome has gone, and is back with the next key', () => {
    const sent: Sent[] = [];
    // A quarter of the default budget and no burst, three members whose deltas take what the bucket has: the
    // outcome of slot 2 finds it empty and waits for bytes.
    const N = 3;
    const gw = withholding({ bytesPerSecond: 1500, burstSeconds: 0, ...NO_LOAN }, (s) => sent.push(s));
    gw.session.setOwnSlot(0);
    gw.at(1000);
    gw.push(key(120, N));
    for (let t = 1033; t < 3000; t += 33) {
      gw.at(t);
      gw.push(delta(120 + Math.round((t - 1000) * 0.12), 120, N));
    }
    gw.at(3000);
    sent.length = 0;
    gw.push(outcome(2, 364));
    gw.push(key(368, N));
    expect(gw.session.budget.outcomeWaits(`${ISLAND}:${idOf(2)}`)).toBe(true);
    for (let t = 3033; t <= 12_000; t += 33) {
      gw.at(t);
      gw.push(delta(368 + Math.round((t - 3000) * 0.12), 368, N));
    }
    const all = names(sent);
    const outAt = all.indexOf('outcome:2');
    expect(outAt, 'the outcome left').toBeGreaterThan(0);
    const keyOut = all.filter((n) => n.startsWith('key@368')).map(slotsOf);
    expect(keyOut).toHaveLength(1);
    expect(keyOut[0]).toContain(0);
    expect(keyOut[0]).not.toContain(2);
    const deltas = all.filter((n) => n.startsWith('delta@'));
    expect(deltas.length).toBeGreaterThan(10);
    // Before AND after the outcome: no delta against the key that left slot 2 out names it.
    for (const d of deltas) expect(slotsOf(d)).not.toContain(2);
    expect(all.slice(outAt + 1).some((n) => n.startsWith('delta@'))).toBe(true);
    // The next key holds it, and the deltas against that key do.
    sent.length = 0;
    gw.push(key(1500, N));
    for (let t = 12_033; t <= 16_000; t += 33) {
      gw.at(t);
      gw.push(delta(1504 + Math.round((t - 12_033) * 0.12), 1500, N));
    }
    const after = names(sent);
    expect(slotsOf(after.find((n) => n.startsWith('key@1500'))!)).toContain(2);
    const later = after.filter((n) => n.startsWith('delta@'));
    expect(later.length).toBeGreaterThan(0);
    for (const d of later) expect(slotsOf(d)).toContain(2);
  });

  it('DEBRIS LAST, whatever its distance; a newer outcome of a member takes the waiting one\'s place with its age and the rank stated now', () => {
    const sent: Sent[] = [];
    const gw = withholding({ bytesPerSecond: 600, burstSeconds: 0 }, (s) => sent.push(s));
    gw.session.setOwnSlot(0);
    gw.at(1000);
    gw.push(key(120, 6));
    for (let t = 1500; t <= 4000; t += 500) gw.at(t);
    sent.length = 0;
    // Slots 5 (10 m) and 4 (20 m) are debris; 3 (30 m), 2 (40 m), 1 (50 m) are craft. Offered nearest first.
    gw.session.setDebris([idOf(5), idOf(4)]);
    for (const k of [5, 4, 3, 2, 1]) gw.push(outcome(k, 480, 400));
    // The member at slot 1 breaks again while its outcome waits: one record, in its place.
    gw.push(outcome(1, 484, 400));
    for (let t = 4033; t <= 20_000; t += 33) gw.at(t);
    const order = names(sent).filter((n) => n.startsWith('outcome:')).map((n) => Number(n.slice(8)));
    expect(order).toEqual([3, 2, 1, 5, 4]);
    expect(gw.session.budget.stats.outcomes).toBe(5);
  });

  it('THE STRUCTURE RESERVE PAYS A BREAK-UP\'S OUTCOMES AT ONCE: thirty of them leave in the flush they were offered in, the bucket is not touched, and the key after them names every member', () => {
    const sent: Sent[] = [];
    // The default limits: 6 kB/s sustained, 24 kB/s for 60 s in 600, 5 % of that burst reserved for structure (54,000 bytes).
    const gw = withholding(NARROW, (s) => sent.push(s));
    gw.session.setOwnSlot(0);
    gw.at(1000);
    gw.push(key(120));
    gw.at(2000);
    sent.length = 0;
    const b = gw.session.budget;
    const reserve = b.structureLeft(2000);
    expect(reserve).toBe(54_000);
    // Thirty outcomes of 800 bytes: 24.6 kB, inside the half of the reserve the outcomes may draw (27 kB).
    for (let k = MEMBERS - 1; k >= 0; k--) gw.push(outcome(k, 240, 800));
    gw.push(key(244));
    gw.at(2033);
    const all = names(sent);
    const outs = all.filter((n) => n.startsWith('outcome:'));
    expect(outs).toHaveLength(MEMBERS);
    expect(b.stats.outcomesFromReserve).toBe(MEMBERS);
    expect(b.structureLeft(2033)).toBe(reserve - b.stats.outcomeReserveBytes);
    expect(b.stats.outcomeReserveBytes).toBeGreaterThan(MEMBERS * 800);
    expect(b.stats.outcomeReserveBytes).toBeLessThanOrEqual(reserve / 2);
    // Every outcome had left when the key was offered: it names every member, and nothing was withheld.
    expect(slotsOf(all.find((n) => n.startsWith('key@244'))!)).toHaveLength(MEMBERS);
    expect(b.stats.posesWithheld).toBe(0);
    expect(all.indexOf(all.find((n) => n.startsWith('key@244'))!)).toBeGreaterThan(all.lastIndexOf(outs[outs.length - 1]!));
    // A SECOND BREAK-UP IN THE WINDOW finds the outcomes' half of the reserve spent but for two or three: the rest
    // LEAVE IN THE SAME FLUSH ON THE STRUCTURAL LOAN (budget.ts: six seconds of the sustained budget, 30 kB of it
    // any record's; these are 24.6 kB), in rank order, the reserve never below its half; the key names every member.
    sent.length = 0;
    for (let k = MEMBERS - 1; k >= 0; k--) gw.push(outcome(k, 360, 800));
    gw.push(key(364));
    const second = names(sent);
    const lent = second.filter((n) => n.startsWith('outcome:')).map((n) => Number(n.slice(8)));
    expect(lent).toHaveLength(MEMBERS);
    expect(lent[0]).toBe(0);
    expect(b.outcomesWaiting).toBe(0);
    expect(b.stats.capHeld).toBe(0);
    expect(b.loan).toBeGreaterThan(18_000);
    expect(b.loan).toBeLessThanOrEqual(30_000);
    expect(b.structureLeft(2033)).toBeGreaterThanOrEqual(reserve / 2);
    expect(slotsOf(second.find((n) => n.startsWith('key@364'))!)).toHaveLength(MEMBERS);
    // A THIRD IN THE WINDOW finds the loan drawn as well: the own craft's first (the loan's last second is its
    // own), what the loan still lends the others, and the rest wait for the cap, for the bucket and their floor
    // share, in rank order, with their poses withheld; never below the half of the reserve.
    sent.length = 0;
    for (let k = MEMBERS - 1; k >= 0; k--) gw.push(outcome(k, 480, 800));
    gw.push(key(484));
    const third = names(sent);
    const paid = third.filter((n) => n.startsWith('outcome:')).map((n) => Number(n.slice(8)));
    expect(paid.length).toBeLessThan(MEMBERS);
    expect(paid[0]).toBe(0);
    expect(b.outcomesWaiting).toBe(MEMBERS - paid.length);
    expect(b.stats.capHeld).toBeGreaterThanOrEqual(1);
    expect(b.loan).toBeLessThanOrEqual(36_000);
    expect(b.structureLeft(2033)).toBeGreaterThanOrEqual(reserve / 2);
    expect(slotsOf(third.find((n) => n.startsWith('key@484'))!).sort((x, y) => x - y)).toEqual([...paid].sort((x, y) => x - y));
  });

  it('MEASURED: a watcher through a thirty-piece break-up at the default limits: bytes a second and the time until the last outcome has gone, with the structure reserve there and with it spent', () => {
    // The watcher's own craft is member 30, 2 km from the nearest piece (the pieces are FAR members to it: their
    // deltas are a part of their own); the thirty members that break are the capsule (2,200 bytes whole) and
    // twenty-nine pieces of 700 bytes (the sizes a real break-up journals: bandwidth.test.ts, "what a real
    // break-up costs"). A key a second and a delta at every control tick go on.
    const WATCHER = MEMBERS;
    const keyW = (tick: number): Key => ({ ...key(tick), vessels: [...key(tick).vessels, { ...keyVessel, slot: WATCHER, acc: null, pos: { x: keyVessel.pos.x - 2000, y: keyVessel.pos.y, z: keyVessel.pos.z } }] });
    const deltaW = (tick: number, keyTick: number): Delta => ({ ...delta(tick, keyTick), vessels: [...delta(tick, keyTick).vessels, { slot: WATCHER, pose, supported: null, stations: null, fast: null }] });
    const lines: string[] = [];
    for (const state of ['the structure reserve there', 'the structure reserve spent by a break-up a minute before'] as const) {
      const sent: Sent[] = [];
      const gw = withholding(NARROW, (s) => sent.push(s));
      gw.session.setOwnSlot(WATCHER);
      gw.session.setDebris(Array.from({ length: MEMBERS - 1 }, (_, i) => idOf(i + 1)));
      let keyTick = 0;
      const fly = (fromMs: number, toMs: number): void => {
        for (let t = fromMs; t < toMs; t += 33) {
          gw.at(t);
          const tick = Math.round(t * 0.12);
          if (Math.floor(t / 1000) !== Math.floor((t - 33) / 1000)) {
            keyTick = tick;
            gw.push(keyW(tick));
          } else gw.push(deltaW(tick, keyTick));
        }
      };
      const breakUp = (atMs: number): void => {
        const tick = Math.round(atMs * 0.12);
        for (let k = MEMBERS - 1; k >= 0; k--) gw.push(outcome(k, tick, k === 0 ? 2200 : 700));
      };
      let t0 = 5000;
      fly(1000, t0);
      if (state !== 'the structure reserve there') {
        breakUp(t0);
        fly(t0, t0 + 60_000);
        expect(gw.session.budget.outcomesWaiting).toBe(0);
        t0 += 60_000;
      }
      sent.length = 0;
      const withheldBefore = gw.session.budget.stats.posesWithheld;
      const reserveBefore = gw.session.budget.structureLeft(t0);
      breakUp(t0);
      fly(t0, t0 + 30_000);
      const outs = sent.filter((s) => s.type === 'islandOp');
      expect(outs).toHaveLength(MEMBERS);
      const lastGoneS = (Math.max(...outs.map((s) => s.atMs)) - t0) / 1000;
      const firstGoneS = (Math.min(...outs.map((s) => s.atMs)) - t0) / 1000;
      const perSecond = Array.from({ length: 10 }, (_, i) => sent.filter((s) => s.atMs >= t0 + i * 1000 && s.atMs < t0 + (i + 1) * 1000).reduce((n, s) => n + s.record.length, 0));
      const framesPerSecond = Array.from({ length: 10 }, (_, i) => sent.filter((s) => (s.key === `islandDelta:${ISLAND}` || s.type === 'islandKey') && s.atMs >= t0 + i * 1000 && s.atMs < t0 + (i + 1) * 1000).length);
      const first = decodeOne(outs[0]!.record) as Op;
      lines.push(`${state} (${reserveBefore} B of it): the first outcome after ${firstGoneS.toFixed(2)} s (slot ${first.body.op === 'outcome' ? first.body.slot : '?'}: the capsule, the one member that is no debris), THE LAST AFTER ${lastGoneS.toFixed(2)} s; bytes in each of the first ten seconds ${perSecond.join(', ')} (${Math.round(perSecond.reduce((a, b) => a + b, 0) / 10)} B/s over them); frames a second ${framesPerSecond.join(', ')}; poses withheld ${gw.session.budget.stats.posesWithheld - withheldBefore}; outcomes paid from the reserve ${gw.session.budget.stats.outcomesFromReserve}`);
      // The capsule (the one craft among debris) is the first out, the watcher sees its own craft anew ten times a second (a key says it as a delta does), and the last outcome has gone inside the stated time.
      expect(first.body.op === 'outcome' && first.body.slot).toBe(0);
      expect(Math.min(...framesPerSecond)).toBeGreaterThanOrEqual(10);
      expect(lastGoneS).toBeLessThanOrEqual(state === 'the structure reserve there' ? 0.1 : 20);
    }
    console.log(lines.join('\n'));
    // (The numbers, kept beside the run: out/scratch/server-persistence/breakup-watcher.txt of the tree the suite runs in.)
    const dir = process.env.SP_SCRATCH_DIR ?? path.join(process.cwd(), 'out', 'scratch', 'server-persistence');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'breakup-watcher.txt'), `${lines.join('\n')}\n`);
  });

  describe('the compact contact outcome: an `outcome` in the state form (docs/requests/server-persistence-9.md)', () => {
    /** The state form: the first byte 0, its version, then the bytes of the difference (230 bytes for a ferry at rest against a station). */
    const stateOutcome = (k: number, tick: number, bytes = 230): Op => op(idOf(k), tick, { op: 'outcome', slot: k, outcomes: [], whole: false, member: blobOf(new Uint8Array(bytes).map((_, i) => (i === 0 ? 0 : i === 1 ? 1 : (k + tick) & 0xff))) });
    const tickOf = (s: Sent): number => (decodeOne(s.record) as Op).tick;

    it('IT IS NEVER REPLACED AND NEVER DROPPED: five of one member at five ticks all arrive, in their order, ahead of the key offered after them, with the rule "no pose ahead of an outcome" OFF; a whole outcome of the member that still waited goes before the first of them', () => {
      const sent: Sent[] = [];
      const gw = withholding({ bytesPerSecond: 2000, burstSeconds: 0 }, (s) => sent.push(s));
      gw.session.setOwnSlot(0);
      gw.at(1000);
      gw.push(key(120, 3));
      for (let t = 1500; t <= 4000; t += 500) gw.at(t);
      sent.length = 0;
      // A whole outcome of the member at slot 2 (it waits for the flush of what follows it), then five state-form
      // outcomes of it and five of the member at slot 1, a control tick apart: 2,300 bytes of differences in a
      // sixth of a second against 2,000 a second.
      gw.push(outcome(2, 476, 700));
      for (let i = 0; i < 5; i++) {
        gw.push(stateOutcome(2, 480 + 4 * i));
        gw.push(stateOutcome(1, 480 + 4 * i));
        gw.at(4000 + 33 * (i + 1));
      }
      gw.push(key(500, 3));
      for (let t = 4200; t <= 20_000; t += 33) gw.at(t);
      const ops = sent.filter((s) => s.type === 'islandOp').map((s) => decodeOne(s.record) as Op);
      // Eleven outcomes: none replaced, none dropped.
      expect(ops).toHaveLength(11);
      expect(gw.session.budget.stats.stateOutcomes).toBe(10);
      expect(gw.session.budget.stats.stateOutcomesLost).toBe(0);
      expect(gw.replicasLost).toEqual([]);
      // Each member's in the order of their ticks; the whole one of slot 2 before its first difference.
      for (const k of [1, 2]) {
        const mine = ops.filter((o) => o.vesselId === idOf(k));
        expect(mine.map((o) => o.tick)).toEqual([...mine.map((o) => o.tick)].sort((a, b) => a - b));
      }
      const two = ops.filter((o) => o.vesselId === idOf(2));
      expect(two[0]!.body.op === 'outcome' && two[0]!.body.whole).toBe(true);
      expect(two.slice(1).every((o) => o.body.op === 'outcome' && !o.body.whole)).toBe(true);
      // The key offered after them left after the last of them, and names every member (nothing is withheld).
      const order = sent.map((s) => s.type);
      expect(order.lastIndexOf('islandOp')).toBeLessThan(order.indexOf('islandKey'));
      expect(slotsOf(names(sent).find((n) => n.startsWith('key@500'))!)).toEqual([0, 1, 2]);
    });

    it('THE OWN CRAFT\'S RECORDS WAIT NO PUMP (the traced shape of the client\'s seed 6): its three state forms of consecutive control ticks and its `destroy`, queued behind forty other members\' records under a starved budget, each leave in the flush of their own control tick, in order', () => {
      const sent: Sent[] = [];
      // STARVED: no burst, no structure reserve, 3 kB a second, and the key of forty-one members has just left: what
      // the bucket and its second of credit still hold is less than forty state forms of a hundred bytes. AND THE
      // STRUCTURAL LOAN IS ONE SECOND, which is the own craft's alone (budget.ts): the other members' records are
      // beyond the cap from the start and wait as the levels have them, the own craft's leave on its claim.
      const gw = withholding({ bytesPerSecond: 3000, burstSeconds: 0, structureBorrowSeconds: 1 }, (s) => sent.push(s));
      const OTHERS = 40;
      gw.session.setOwnSlot(0);
      gw.session.setKeyMembers(Array.from({ length: OTHERS + 1 }, (_, k) => idOf(k)));
      gw.at(1000);
      gw.push(key(120, OTHERS + 1));
      expect(sent.map((s) => s.type)).toContain('islandKey');
      sent.length = 0;
      // THE BREAK-UP AROUND THE PILOT: forty other members' state forms of one tick, then the frame of that tick.
      for (let k = OTHERS; k >= 1; k--) gw.push(stateOutcome(k, 124, 100));
      gw.push(delta(124, 120, OTHERS + 1));
      const first = sent.filter((s) => s.type === 'islandOp').length;
      // (The bucket and its second of credit carried some of them; the rest wait, and the budget is in debt.)
      expect(first).toBeGreaterThan(0);
      expect(first).toBeLessThan(OTHERS);
      // THE NEXT THREE CONTROL TICKS: a state form of the OWN craft at each, then a part of it destroyed.
      const left: { pump: number; what: string; tick: number }[] = [];
      const pump = (n: number, atMs: number, record: Op): void => {
        const from = sent.length;
        gw.at(atMs);
        gw.push(record);
        // (The frame of the control tick follows its operations: the flush of what follows an outcome.)
        gw.push(delta(124 + 4 * n, 120, OTHERS + 1));
        for (const s of sent.slice(from)) {
          if (s.type !== 'islandOp') continue;
          const o = decodeOne(s.record) as Op;
          if (o.vesselId === idOf(0)) left.push({ pump: n, what: o.body.op, tick: o.tick });
        }
      };
      // (Four control ticks later: the forty are an EARLIER ROUND of outcomes, and most of them still wait.)
      for (const t of [1033, 1066, 1100]) gw.at(t);
      pump(1, 1133, stateOutcome(0, 140));
      pump(2, 1166, stateOutcome(0, 144));
      pump(3, 1200, stateOutcome(0, 148));
      pump(4, 1233, op(idOf(0), 152, { op: 'destroy', slot: 0, parts: [1], cause: 'collision' }));
      // EACH IN ITS OWN PUMP, IN ORDER: none waited for the forty.
      expect(left).toEqual([
        { pump: 1, what: 'outcome', tick: 140 },
        { pump: 2, what: 'outcome', tick: 144 },
        { pump: 3, what: 'outcome', tick: 148 },
        { pump: 4, what: 'destroy', tick: 152 },
      ]);
      const stats = gw.session.budget.stats;
      // Each of the four went ahead of other members' outcomes that had been offered before it, and those the
      // ordinary rules could not pay (the bucket a second in debt, no reserve) left on the own craft's claim on the
      // loan; the others' records that waited for the cap are counted.
      expect(stats.ownAhead).toBe(4);
      expect(stats.loanBytes).toBeGreaterThan(0);
      expect(stats.loanBytes).toBeLessThan(4 * 400);
      expect(stats.loanPeakBytes).toBeLessThanOrEqual(3000);
      expect(stats.capHeld).toBeGreaterThanOrEqual(1);
      // THE OTHER MEMBERS' FORTY FORMS ARE MORE THAN THIS LINK CARRIES (5 kB against 3 kB a second and no burst):
      // those beyond what the flush of their offer paid and a quarter second of the link were LET GO AS THEY WERE
      // OFFERED, and the island was told of each of those members (its next outcome of them is whole); every other
      // one arrives, once. Never the own craft's.
      const before = sent.filter((s) => s.type === 'islandOp' && (decodeOne(s.record) as Op).vesselId !== idOf(0)).length;
      expect(before).toBeLessThan(OTHERS);
      for (let t = 1200; t <= 30_000; t += 33) gw.at(t);
      const others = sent.filter((s) => s.type === 'islandOp').map((s) => decodeOne(s.record) as Op).filter((o) => o.vesselId !== idOf(0));
      const letGo = new Set(gw.replicasLost.map((l) => l.vesselId));
      expect(letGo.size).toBeGreaterThan(0);
      expect(letGo.has(idOf(0))).toBe(false);
      expect(new Set(others.map((o) => o.vesselId)).size).toBe(others.length);
      for (const o of others) expect(letGo.has(o.vesselId)).toBe(false);
      expect(others.length + letGo.size).toBe(OTHERS);
      expect(stats.stateOutcomesLost).toBe(letGo.size);
      expect(gw.session.budget.waitingCount).toBe(0);
      // THE STREAM'S ORDER HOLDS: operations that are no outcome in increasing `seq` (there is one), and no pose of
      // the own craft's tick left before the own craft's record of that tick.
      const order = sent.map((s) => decodeOne(s.record));
      const destroyAt = order.findIndex((m) => m.type === 'islandOp' && m.body.op === 'destroy');
      const frameAfter = order.findIndex((m) => m.type === 'islandDelta' && m.tick === 124 + 4 * 4);
      expect(destroyAt).toBeGreaterThan(-1);
      expect(frameAfter).toBeGreaterThan(destroyAt);
    });

    /**
     * A KEY THAT WAITS FOR THE BUCKET WHEN THE OWN CRAFT'S STRUCTURAL OPERATION IS OFFERED is put into the
     * operations' lane AHEAD OF THE OPERATION (`framesBefore`: a frame made before an operation must not arrive
     * after it) and is nobody's to replace any more; only the bucket may pay a frame, never the structure reserve.
     * (Builder 9 read the client's seed 21 as this shape; the trace says otherwise, the cases below. It is the
     * second thing that held the lane in seed 450: `framesPinned` 3 while the bucket stood a second in debt.)
     * UNDER THE RULE the pinned key is part of the stream's structure and LEAVES ON THE LOAN with the operation
     * behind it: the split and the own craft's state form in the flush of their own control tick, the key before
     * the split, nothing counted as held.
     */
    it('THE OWN CRAFT\'S SPLIT BEHIND A KEY THAT WAITS FOR THE BUCKET: the key is pinned ahead of it and both leave in the flush of the split\'s control tick, the key ON THE LOAN, with the own craft\'s state form after them', () => {
      const sent: Sent[] = [];
      const gw = withholding({ bytesPerSecond: 3000, burstSeconds: 0 }, (s) => sent.push(s));
      const OTHERS = 40;
      const ids = Array.from({ length: OTHERS + 1 }, (_, k) => idOf(k));
      gw.session.setOwnSlot(0);
      gw.session.setKeyMembers(ids);
      gw.at(1000);
      gw.push(key(120, OTHERS + 1));
      for (let k = OTHERS; k >= 1; k--) gw.push(stateOutcome(k, 124, 100));
      gw.push(delta(124, 120, OTHERS + 1));
      // (The forty state forms left in the flush of their offer: what the bucket's second of credit did not carry, on the loan.)
      expect(sent.filter((s) => s.type === 'islandOp')).toHaveLength(OTHERS);
      for (const t of [1033, 1066, 1100]) gw.at(t);
      // THE NEXT KEY is offered with the bucket a second in debt: a frame, it waits for the bucket.
      gw.at(1133);
      gw.session.setKeyMembers(ids);
      gw.push(key(140, OTHERS + 1));
      expect(sent.some((s) => s.type === 'islandKey' && (decodeOne(s.record) as Key).tick === 140), 'the key waits for the bucket').toBe(false);
      // THE BLAST: the own craft splits, and its state form of the next tick follows.
      const from = sent.length;
      gw.at(1166);
      gw.push(op(idOf(0), 144, { op: 'split', slot: 0, cutJoints: [3], newVesselIds: ['craft~blasted'] }));
      gw.push(stateOutcome(0, 146));
      gw.push(delta(144, 140, OTHERS + 1));
      // (The key was put into the operations' lane ahead of the split.)
      const stats = gw.session.budget.stats;
      expect(stats.framesPinned).toBeGreaterThanOrEqual(1);
      const flush = sent.slice(from);
      const mine = flush.filter((s) => s.type === 'islandOp').map((s) => decodeOne(s.record) as Op).filter((o) => o.vesselId === idOf(0));
      // Both left in this flush, the split first, the key before the split.
      expect(mine.map((o) => o.body.op)).toEqual(['split', 'outcome']);
      const order = flush.map((s) => decodeOne(s.record));
      expect(order.findIndex((m) => m.type === 'islandKey' && m.tick === 140)).toBeGreaterThan(-1);
      expect(order.findIndex((m) => m.type === 'islandKey' && m.tick === 140)).toBeLessThan(order.findIndex((m) => m.type === 'islandOp' && m.body.op === 'split'));
      // WHAT THE LOAN CARRIED: the forty's rest, the key, the split and the state form; nothing waited for its cap.
      const keyBytes = flush.find((s) => s.type === 'islandKey')!.record.length;
      expect(stats.loanBytes).toBeGreaterThan(keyBytes);
      // (The rules' cap, six seconds of this session's 3 kB a second.)
      expect(stats.loanPeakBytes).toBeLessThanOrEqual(6 * 3000);
      expect(stats.capHeld).toBe(0);
    });

    /**
     * THE CLIENT'S SEEDS 21 AND 450 AS THEIR TRACES HAVE THEM (docs/requests/server-persistence-12.md and the same
     * tool with SEED=450: out/scratch/server-persistence/b10/split450.log). They REFUTE builder 9's reading: no
     * key stood before the own craft's split.
     *   SEED 21 (staging at 50 ms): at the offer of the split stamped +777 the account is a second of the sustained
     *   budget in debt (-6,052 B), the blast's EVENTS still wait in the control lane (13 records, 1,042 B), the
     *   operations', the island's and the outcomes' lanes are empty; then the split, 27 state forms of the other
     *   members behind it and the key of the tick. The split left two pumps, 67 ms and 8 ticks, later.
     *   SEED 450 (staging at 0 ms): the same at -6,016 B with 43 control records (3,413 B) waiting and more
     *   arriving (1,270 B in the next pump, 786 B in the one after); the split stamped +1216 left SEVEN pumps,
     *   233 ms and 28 ticks, later, with 63 records and 20 kB behind it; and three keys pinned ahead of later
     *   operations (`framesPinned`), which only the bucket may pay, held the lane again after that.
     * WHAT HELD THEM, by the budget's own arithmetic: `take` STOPPED AT THE CONTROL LANE. A control record goes
     * while the bucket is less than a second in debt; beyond it none goes, and a pump that left a control record
     * waiting returned before it looked at the operations' lane, where the structure reserve (53 kB left in both
     * traces) would have paid the split without a byte of the bucket. Each pump's refill (33.3 ms at the burst
     * rate: 800 B) let that much of the control lane out (seed 21: ten records of 829 B and the bucket at
     * -6,081 B, the trace's number to the byte). The own craft's allowance was never reached.
     * AND A CONTROL RECORD OFFERED BEFORE AN OPERATION MUST LEAVE BEFORE IT (the `handles` message that names a
     * split's new vessels is one): the rule pays the control lane ahead of the operation, never the operation
     * past it. Each shape is flown WITHOUT THE LOAN (the fault, as traced) and with the rules' loan (the rule).
     */
    /** A control record of exactly `bytes` (a command's answer with a sentence of the length that makes it so). */
    const controlOf = (bytes: number): ServerMessage => {
      for (let n = Math.max(0, bytes - 12); n <= bytes; n++) {
        const m: ServerMessage = { type: 'commandResult', cmdId: 1, ok: false, appliedTick: null, reason: 'x'.repeat(n), alternative: null };
        if (encodeMessage(m).length === bytes) return m;
      }
      throw new Error(`no command answer of ${bytes} bytes`);
    };
    interface Pump {
      control: number;
      controlBytes: number;
      /** Operations and outcomes that left, and which splits among them (by the vessel that split). */
      ops: number;
      splits: string[];
      keys: number;
    }
    /**
     * A session ten seconds into a flight with `pieces` members beside the own craft, ITS BUCKET A SECOND IN DEBT:
     * drawn down by the island's keys as far as a frame may borrow, and then, WITHOUT THE LOAN, by control records
     * to `bucketAt` bytes exactly (the trace's number: a control record on credit may pass the second by its own
     * size). With the loan a control record that the bucket does not hold leaves on the loan, so the bucket stands
     * where the frames left it.
     */
    const blasted = (budget: BudgetOptions, pieces: number, bucketAt: number): { gw: TestGateway; ids: string[]; bucket: () => number; pumps: Pump[]; note: () => void; sent: Sent[] } => {
      const sent: Sent[] = [];
      const gw = withholding({ ...NARROW, ...budget }, (s) => sent.push(s));
      const ids = Array.from({ length: pieces + 1 }, (_, k) => idOf(k));
      /** What the bucket holds, bytes: the account's balance with the loan left out. */
      const bucket = (): number => gw.session.budget.balance + gw.session.budget.loan;
      gw.session.setOwnSlot(0);
      gw.session.setKeyMembers(ids);
      gw.at(1000);
      gw.push(key(120, pieces + 1));
      for (let t = 2000; t <= 10_000; t += 1000) gw.at(t);
      // (Keys while one more still fits in the bucket's second of credit: none is left waiting, as in the traces.)
      const keyBytes = sent.find((s) => s.type === 'islandKey')!.record.length;
      for (let n = 1; bucket() - keyBytes >= -6000; n++) {
        gw.session.setKeyMembers(ids);
        gw.push(key(100 + (n % 20), pieces + 1));
      }
      expect(gw.session.budget.waitingCount).toBe(0);
      expect(bucket()).toBeLessThan(-4000);
      if (budget.structureBorrowSeconds === 0) {
        while (bucket() > bucketAt) gw.push(controlOf(bucket() - bucketAt > 110 ? 55 : bucket() - bucketAt));
        expect(bucket()).toBe(bucketAt);
      }
      const pumps: Pump[] = [];
      let from = sent.length;
      const note = (): void => {
        const left = sent.slice(from);
        from = sent.length;
        const control = left.filter((s) => s.type === 'commandResult');
        const ops = left.filter((s) => s.type === 'islandOp').map((s) => decodeOne(s.record) as Op);
        pumps.push({ control: control.length, controlBytes: control.reduce((n, s) => n + s.record.length, 0), ops: ops.length, splits: ops.filter((o) => o.body.op === 'split').map((o) => o.vesselId), keys: left.filter((s) => s.type === 'islandKey').length });
      };
      return { gw, ids, bucket, pumps, note, sent };
    };
    const PUMP_MS = 100 / 3;
    /** SEED 21's OFFERS: thirteen control records of 1,042 B (ten of 829 B, three of 213 B), the own craft's split, 27 state forms of nine pieces at three ticks, the key of the tick; then two pumps. */
    const seed21 = (budget: BudgetOptions): ReturnType<typeof blasted> => {
      const s = blasted(budget, 9, -6052);
      for (let i = 0; i < 9; i++) s.gw.push(controlOf(83));
      s.gw.push(controlOf(82));
      for (let i = 0; i < 3; i++) s.gw.push(controlOf(71));
      s.note();
      s.gw.push(op(idOf(0), 777, { op: 'split', slot: 0, cutJoints: [3], newVesselIds: [] }));
      for (const tick of [772, 776, 780]) for (let k = 9; k >= 1; k--) s.gw.push(stateOutcome(k, tick, 215));
      s.gw.session.setKeyMembers(s.ids);
      s.gw.push(key(780, 10));
      s.note();
      for (const n of [1, 2]) {
        s.gw.at(10_000 + n * PUMP_MS);
        s.note();
      }
      return s;
    };
    /**
     * SEED 450's OFFERS: 43 control records of 3,413 B, the own craft's split, 43 state forms and the key of the
     * tick; in the next pump 1,270 B of control records, twelve state forms, A PIECE'S SPLIT (the key that waits is
     * pinned ahead of it) and the next key; in the one after 786 B of control records; then seven pumps more.
     */
    const seed450 = (budget: BudgetOptions): ReturnType<typeof blasted> => {
      const PIECES = 14;
      const s = blasted(budget, PIECES, -6016);
      for (let i = 0; i < 42; i++) s.gw.push(controlOf(79));
      s.gw.push(controlOf(95));
      s.note();
      s.gw.push(op(idOf(0), 1216, { op: 'split', slot: 0, cutJoints: [3], newVesselIds: [] }));
      for (let i = 0; i < 43; i++) s.gw.push(stateOutcome(1 + (i % PIECES), 1212 + 4 * Math.floor(i / PIECES), 170));
      s.gw.session.setKeyMembers(s.ids);
      s.gw.push(key(1216, PIECES + 1));
      s.note();
      s.gw.at(10_000 + PUMP_MS);
      for (let i = 0; i < 15; i++) s.gw.push(controlOf(79));
      s.gw.push(controlOf(85));
      for (let i = 0; i < 12; i++) s.gw.push(stateOutcome(1 + i, 1224, 170));
      s.gw.push(op(idOf(3), 1224, { op: 'split', slot: 3, cutJoints: [1], newVesselIds: [] }));
      s.gw.session.setKeyMembers(s.ids);
      s.gw.push(key(1220, PIECES + 1));
      s.note();
      s.gw.at(10_000 + 2 * PUMP_MS);
      for (let i = 0; i < 9; i++) s.gw.push(controlOf(79));
      s.gw.push(controlOf(75));
      s.note();
      for (let n = 3; n <= 9; n++) {
        s.gw.at(10_000 + n * PUMP_MS);
        s.note();
      }
      return s;
    };

    it('SEED 21 WITHOUT THE LOAN, THE FAULT AS ITS TRACE HAS IT: the own craft\'s split offered with the account a second in debt and thirteen control records waiting leaves TWO PUMPS LATER, to the trace\'s byte', () => {
      const s = seed21(NO_LOAN);
      const stats = s.gw.session.budget.stats;
      // The thirteen control records wait, and THE PUMP OF THE OFFER lets nothing out (the trace: `sentBytes` unmoved).
      expect(s.pumps[0]).toMatchObject({ control: 0, ops: 0 });
      expect(s.pumps[1]).toMatchObject({ control: 0, ops: 0, splits: [] });
      // THE NEXT (33.3 ms, 800 B at the burst rate): ten control records, 829 B; nothing of the operations' lane.
      expect(s.pumps[2]).toMatchObject({ control: 10, controlBytes: 829, ops: 0, splits: [] });
      // THE THIRD: the control lane empties and all 28 records of the operations' lane leave together, the split among them.
      expect(s.pumps[3]).toMatchObject({ control: 3, controlBytes: 213, ops: 28, splits: [idOf(0)] });
      // (They were paid by the structure reserve, which held their bytes all along; the own craft's claim never ran.)
      expect(stats.structureReserveBytes).toBeGreaterThan(27 * 215);
      expect([stats.framesPinned, stats.ownForced, stats.ownForcedBytes, stats.ownAhead, stats.loanBytes]).toEqual([0, 0, 0, 0, 0]);
      expect(stats.capHeld).toBeGreaterThanOrEqual(1);
    });

    it('SEED 21 UNDER THE RULE: the thirteen control records leave at their offers ON THE LOAN, the own craft\'s split in the flush of its offer, the 27 state forms in the flush that follows them; not a byte of the bucket, nothing held for the cap; the key, a frame, waits for the bucket', () => {
      const s = seed21({});
      const stats = s.gw.session.budget.stats;
      expect(s.pumps[0]).toMatchObject({ control: 13, controlBytes: 1042 });
      expect(s.gw.session.budget.loan).toBe(1042);
      expect(s.pumps[1]).toMatchObject({ control: 0, ops: 28, splits: [idOf(0)], keys: 0 });
      // (The split and the state forms from the structure reserve, which holds their bytes: the loan carried the control records alone.)
      expect(stats.loanBytes).toBe(1042);
      expect(stats.capHeld).toBe(0);
      // The bucket was not touched by any of it: the frames repay, and the key leaves when the bucket has its bytes.
      expect(s.pumps[1]!.keys + s.pumps[2]!.keys + s.pumps[3]!.keys).toBe(1);
      expect(s.gw.session.budget.waitingCount).toBe(0);
    });

    /**
     * (ON THE SENDER AS IT WAS, these offers by their sizes: the own craft's split in pump 7, 233 ms after its
     * offer, which is the trace's number; the last control record in pump 7; the piece's split in pump 9. Flown
     * with the budget of commit 0ab05b85 by a scratch script, out/scratch/server-persistence/b10/old450.ts. This
     * case runs the present sender with no loan, where ONE THING OF THE RULE IS IN FORCE WHATEVER THE CAP: the own
     * craft's operation waits for the control records offered BEFORE it, not for the lane to be empty.)
     */
    it('SEED 450 WITHOUT THE LOAN: 43 control records wait and more arrive, the lane drains at the refill\'s 800 B a pump and is empty in pump 7; the own craft\'s split leaves in pump 5, when the control records offered before it are gone (the sender as it was: pump 7); the records behind it with the lane\'s last; a piece\'s split behind a pinned key in pump 9', () => {
      const s = seed450(NO_LOAN);
      const stats = s.gw.session.budget.stats;
      // (Pump 0 is the offer's: `pumps[1]`.)
      const pumpOf = (id: string): number => s.pumps.findIndex((p) => p.splits.includes(id)) - 1;
      expect(pumpOf(idOf(0))).toBe(5);
      expect(s.pumps[6]).toMatchObject({ ops: 1 });
      // The control lane is empty in pump 7 (the trace's 233 ms), and the 55 state forms leave then, from the structure reserve.
      expect(s.pumps[8]!.control).toBeGreaterThan(0);
      expect(s.pumps[8]).toMatchObject({ ops: 55 });
      expect(s.pumps.slice(9).every((p) => p.control === 0)).toBe(true);
      // The key pinned ahead of the piece's split is the bucket's alone to pay: two pumps more.
      expect(stats.framesPinned).toBe(1);
      expect(pumpOf(idOf(3))).toBe(9);
      expect(stats.loanBytes).toBe(0);
      expect(stats.capHeld).toBeGreaterThanOrEqual(1);
    });

    it('SEED 450 UNDER THE RULE: every control record, the own craft\'s split, the state forms, the key pinned ahead of a piece\'s split and that split leave in the flush of their offer; the loan stands at what the control records and the pinned key cost, under its cap', () => {
      const s = seed450({});
      const stats = s.gw.session.budget.stats;
      expect(s.pumps[0]).toMatchObject({ control: 43, controlBytes: 3413 });
      expect(s.pumps[1]).toMatchObject({ ops: 44, splits: [idOf(0)] });
      // The next pump's own offers in its own flushes: sixteen control records, twelve state forms, the pinned key and the piece's split.
      expect(s.pumps[2]).toMatchObject({ control: 16, controlBytes: 1270, ops: 13, splits: [idOf(3)] });
      expect(s.pumps[2]!.keys).toBeGreaterThanOrEqual(1);
      expect(s.pumps[3]).toMatchObject({ control: 10, controlBytes: 786 });
      expect(stats.framesPinned).toBe(1);
      expect(stats.capHeld).toBe(0);
      // (All the control records and the pinned keys: under the 30 kB any record may draw, and under the 18 kB of the cap's starting value of four seconds.)
      expect(stats.loanPeakBytes).toBeGreaterThanOrEqual(3413 + 1270 + 786);
      expect(stats.loanPeakBytes).toBeLessThan(18_000);
      // Nothing of the inelastic part waits when the pumps are over.
      expect(s.gw.session.budget.waitingBytes(0)).toBe(0);
      expect(s.gw.session.budget.outcomesWaiting).toBe(0);
    });

    /**
     * THE CAP'S SIZE (the lead's decision of 2026-12-03, on the measure of the largest blast of the client's
     * nineteen seeds, seed 363 of its zero-reversal line: 77.5 kB of inelastic records in its densest second, the
     * structure reserve drawn to 53,995 of its 54,000 B and 23,452 B MORE on the loan for records that are not the
     * own craft's). At the starting value of four seconds any record may draw 18 kB and four records of that blast
     * were held; at five seconds 24 kB, with half a kilobyte to spare; THE RULES SAY SIX: 36 kB at the default
     * rate, 30 kB of it any record's, the last second the own craft's alone.
     * The shape here is that blast's LOAN: the burst and the structure reserve are not there (`burstSeconds: 0`),
     * the bucket is a second in debt, and four control ticks offer 23.5 kB of other members' state forms.
     */
    const blast363 = (budget: BudgetOptions): ReturnType<typeof blasted> & { bytes: number; forms: number } => {
      const PIECES = 25;
      const s = blasted(budget, PIECES, 0);
      s.note();
      let bytes = 0;
      for (let n = 0; n < 4; n++) {
        s.gw.at(10_000 + n * PUMP_MS);
        for (let k = PIECES; k >= 1; k--) {
          const form = stateOutcome(k, 1212 + 4 * n, 201);
          bytes += encodeMessage(form).length;
          s.gw.push(form);
        }
        // (The key of the control tick follows its outcomes: the flush of what follows them.)
        s.gw.session.setKeyMembers(s.ids);
        s.gw.push(key(1212 + 4 * n, PIECES + 1));
        s.note();
      }
      return { ...s, bytes, forms: 4 * PIECES };
    };

    it('THE CAP IS SIX SECONDS OF THE SUSTAINED BUDGET (36 kB at the default rate: 30 kB any record\'s, the last second the own craft\'s): the loan of the largest blast of the client\'s nineteen seeds, 23.5 kB of other members\' state forms in four control ticks with the bucket a second in debt and no reserve, leaves in the flushes of its offers with NOTHING HELD FOR THE CAP; then the own craft\'s record leaves at its offer when the others\' 30 kB are drawn', () => {
      const limits = NARROW_RULES.limits;
      expect(limits.downstreamStructureBorrow).toBe(6);
      const RATE = limits.downstreamBytesPerSecond;
      const ANY = (limits.downstreamStructureBorrow - 1) * RATE;
      expect([limits.downstreamStructureBorrow * RATE, ANY]).toEqual([36_000, 30_000]);
      const s = blast363({ burstSeconds: 0 });
      const stats = s.gw.session.budget.stats;
      // The blast is seed 363's loan (23,452 B) and a little more, and it is ALL on the loan: more than four seconds lend any record, less than six do.
      expect(s.bytes).toBeGreaterThanOrEqual(23_452);
      expect(s.bytes).toBeLessThan(24_000);
      expect(s.pumps.slice(1).map((p) => p.ops)).toEqual([25, 25, 25, 25]);
      expect(stats.capHeld).toBe(0);
      expect(stats.stateOutcomesLost).toBe(0);
      expect(stats.loanPeakBytes).toBeGreaterThanOrEqual(23_452);
      expect(stats.loanPeakBytes).toBeLessThanOrEqual(ANY);
      // THE LAST SECOND IS THE OWN CRAFT'S: other members' state forms go on until one is held for the cap (the loan
      // within a record of 30 kB), and the own craft's state form offered then leaves in the flush of its offer.
      const budget = s.gw.session.budget;
      for (let n = 0; stats.capHeld === 0; n++) {
        expect(n).toBeLessThan(60);
        s.gw.push(stateOutcome(1 + (n % 25), 1232 + 4 * Math.floor(n / 25), 201));
        s.gw.session.setKeyMembers(s.ids);
        s.gw.push(key(1232 + 4 * Math.floor(n / 25), 26));
      }
      expect(budget.loan).toBeGreaterThan(ANY - 300);
      expect(budget.loan).toBeLessThanOrEqual(ANY);
      s.note();
      const from = s.sent.length;
      s.gw.push(stateOutcome(0, 1300, 240));
      s.gw.session.setKeyMembers(s.ids);
      s.gw.push(key(1300, 26));
      s.note();
      // (The own craft's left, the held one of another member did not: one record in this flush, on the loan's last second.)
      expect(s.pumps.at(-1)).toMatchObject({ ops: 1 });
      expect(s.sent.slice(from).filter((x) => x.type === 'islandOp').map((x) => (decodeOne(x.record) as Op).vesselId)).toEqual([idOf(0)]);
      expect(budget.loan).toBeGreaterThan(ANY);
      expect(budget.loan).toBeLessThanOrEqual(limits.downstreamStructureBorrow * RATE);
      expect(budget.waitingCount).toBeGreaterThan(0);
    });

    it('THE SAME BLAST AT THE CAP\'S STARTING VALUE OF FOUR SECONDS (18 kB for any record): records of it are HELD FOR THE CAP and leave in later flushes, none lost, each member\'s in its order: what seed 363 measured, and why the rules say six', () => {
      const s = blast363({ burstSeconds: 0, structureBorrowSeconds: 4 });
      const stats = s.gw.session.budget.stats;
      const inFlush = s.pumps.slice(1).reduce((n, p) => n + p.ops, 0);
      expect(inFlush).toBeLessThan(s.forms);
      expect(stats.capHeld).toBeGreaterThanOrEqual(1);
      expect(stats.loanPeakBytes).toBeLessThanOrEqual(18_000);
      expect(stats.loanPeakBytes).toBeGreaterThan(18_000 - 300);
      // WHAT IS BEYOND THE CAP MEETS THE BACKLOG RULE: a quarter second of this link (1.5 kB: no burst) may wait in
      // the lane, the forms beyond it are let go as they are offered and the island is told of their members. The
      // rest leave as the loan has room again; of every member the forms that arrive are its first ones, in order.
      for (let t = 10_200; t <= 40_000; t += 33) s.gw.at(t);
      s.note();
      const forms = s.sent.filter((x) => x.type === 'islandOp').map((x) => decodeOne(x.record) as Op);
      expect(stats.stateOutcomesLost).toBeGreaterThan(0);
      expect(forms.length + stats.stateOutcomesLost).toBe(s.forms);
      expect(s.gw.session.budget.waitingCount).toBe(0);
      const letGo = new Set(s.gw.replicasLost.map((l) => l.vesselId));
      expect(letGo.size).toBeGreaterThan(0);
      for (let k = 1; k <= 25; k++) {
        const ticks = forms.filter((o) => o.vesselId === idOf(k)).map((o) => o.tick);
        expect(ticks).toEqual([1212, 1216, 1220, 1224].slice(0, ticks.length));
        expect(ticks.length === 4).toBe(!letGo.has(idOf(k)));
      }
    });

    /**
     * THE CLIENT'S SEED 1116 AS ITS TRACE HAS IT (the client's review 1; out/scratch/server-persistence/b11/trace.ts
     * on a928d1eb): A WRECK THAT OFFERS MORE THAN THE LINK CARRIES. A staged stack whose pieces grind on one another:
     * 210 kB of inelastic records in five seconds (62.5 and 58.4 kB in its two densest), 162 kB of it state forms
     * of 300 to 420 bytes, six members at one every control tick for 1.2 to 2.5 s, the own craft among the
     * grinders; against a link of 24 kB a second at its burst. The structure reserve was gone in 1.3 s and THE LOAN
     * AT ITS CAP (107 records held for it); from there the lane held 20 to 27 kB and drained at the burst rate, so
     * EVERY RECORD BEHIND IT WAITED ABOUT A SECOND, the small as long as the large: a `destroy` of 48 bytes 1,000
     * ms, THE OWN CRAFT'S `destroy` 338 ms (its last second of the loan had gone to its own state forms), the one
     * state form of a piece that a blast had thrown 600 ms (the client: that piece put back 22 m where its bound
     * is 11, the own craft's break shown late). No lane stood unpaid (a control record waited 33 ms at the most)
     * and the host told nothing late. NO LOAN CURES IT: it is no debt that frames can repay (they were sent
     * nothing in that second). WHAT DOES: the backlog rule in the link's own time and by rank, and the own craft's
     * structural operation past the cap (budget.ts, "THE ONE WAY OUT", "THE OWN CRAFT'S CLAIM ON THE LOAN").
     * The shape here: six pieces of debris at a form of 330 bytes every control tick for four seconds (60 kB a
     * second), the own craft at one from the second second, a craft thrown by a blast (one form) at 2.5 s, the
     * own craft's `destroy` at 3 s.
     */
    it('SEED 1116\'s SHAPE, A WRECK THAT OFFERS 2.5 TIMES THE BURST RATE FOR FOUR SECONDS: the loan\'s cap is reached and the debris that grinds is let go to whole members (the island told), never the own craft nor the craft a blast threw; that craft\'s one state form leaves within a quarter of a second, THE OWN CRAFT\'S `destroy` IN THE FLUSH OF ITS OFFER, and no state form that is sent waited more than 0.4 s', () => {
      const sent: Sent[] = [];
      const gw = withholding(NARROW, (s) => sent.push(s));
      const N = 8;
      const DEBRIS = [2, 3, 4, 5, 6, 7];
      const ids = Array.from({ length: N }, (_, k) => idOf(k));
      gw.session.setOwnSlot(0);
      gw.session.setDebris(DEBRIS.map(idOf));
      gw.session.setKeyMembers(ids);
      gw.at(1000);
      gw.push(key(120, N));
      /** When each operation was handed to the session, by its `seq`, ms. */
      const offered = new Map<number, number>();
      const hand = (o: Op, atMs: number): void => {
        offered.set(o.seq, atMs);
        gw.push(o);
      };
      const T0 = 2000;
      let thrown = -1;
      let ownDestroy = -1;
      let offeredBytes = 0;
      for (let n = 0; n < 120; n++) {
        const atMs = T0 + (n * 100) / 3;
        const tick = 240 + 4 * n;
        gw.at(atMs);
        for (const k of [...DEBRIS].reverse()) {
          const form = stateOutcome(k, tick, 300);
          offeredBytes += encodeMessage(form).length;
          hand(form, atMs);
        }
        if (n >= 30) hand(stateOutcome(0, tick, 200), atMs);
        if (n === 75) {
          const form = stateOutcome(1, tick, 220);
          thrown = form.seq;
          hand(form, atMs);
        }
        if (n === 90) {
          const destroy = op(idOf(0), tick, { op: 'destroy', slot: 0, parts: [1], cause: 'collision' });
          ownDestroy = destroy.seq;
          hand(destroy, atMs);
        }
        // (The frame of the control tick follows its operations: a key a second, a delta between.)
        if (n % 30 === 0) {
          gw.session.setKeyMembers(ids);
          gw.push(key(tick, N));
        } else gw.push(delta(tick, 240 + 4 * (n - (n % 30)), N));
      }
      for (let t = T0 + 4000; t <= T0 + 30_000; t += 100 / 3) gw.at(t);
      const stats = gw.session.budget.stats;
      const waits = sent.filter((s) => s.type === 'islandOp').map((s) => {
        const o = decodeOne(s.record) as Op;
        return { o, wait: s.atMs - offered.get(o.seq)! };
      });
      const waitOf = (seq: number): number | null => waits.find((w) => w.o.seq === seq)?.wait ?? null;
      // MORE THAN THE LINK CARRIES: 2.5 times the burst rate for four seconds; the cap is reached, members are let go.
      expect(offeredBytes / 4).toBeGreaterThan(2.4 * NARROW_RULES.limits.downstreamBurstBytesPerSecond);
      expect(stats.capHeld).toBeGreaterThan(0);
      expect(stats.stateOutcomesLost).toBeGreaterThan(0);
      // WHO IS LET GO: debris, and nobody else: not the own craft, not the craft the blast threw.
      const letGo = new Set(gw.replicasLost.map((l) => l.vesselId));
      expect(letGo.size).toBeGreaterThan(0);
      for (const id of letGo) expect(DEBRIS.map(idOf)).toContain(id);
      // THE THROWN CRAFT'S ONE FORM: within a quarter of a second and a pump. THE OWN CRAFT'S DESTROY: in the flush of its offer.
      expect(waitOf(thrown)).not.toBeNull();
      expect(waitOf(thrown)!).toBeLessThanOrEqual(250 + 34);
      expect(waitOf(ownDestroy)).toBe(0);
      // Every one of the own craft's state forms arrives, in order, none later than the backlog rule's time and a pump.
      const own = waits.filter((w) => w.o.vesselId === idOf(0) && w.o.body.op === 'outcome');
      expect(own).toHaveLength(90);
      expect(own.map((w) => w.o.tick)).toEqual([...own.map((w) => w.o.tick)].sort((a, b) => a - b));
      expect(Math.max(...own.map((w) => w.wait))).toBeLessThanOrEqual(250 + 34);
      // NO STATE FORM THAT IS SENT WAITED MORE THAN 0.4 s (the lane is a quarter of a second deep, and the frames'
      // floors and the control records are paid beside it).
      expect(Math.max(...waits.map((w) => w.wait))).toBeLessThanOrEqual(400);
      // The loan is repaid when the wreck is over, and nothing waits.
      expect(gw.session.budget.loan).toBe(0);
      expect(gw.session.budget.waitingCount).toBe(0);
    });

    it('MEASURED: A THIRTY-PIECE BREAK-UP IN THE STATE FORM IS GONE IN THE FLUSH THAT FOLLOWS IT, with the structure reserve there and with its upper half and the burst spent; the own craft first, debris last', () => {
      const lines: string[] = [];
      for (const state of ['the structure reserve there', 'the reserve\'s upper half and the ordinary burst spent a minute before'] as const) {
        const sent: Sent[] = [];
        const gw = withholding(NARROW, (s) => sent.push(s));
        gw.session.setOwnSlot(0);
        gw.session.setDebris(Array.from({ length: MEMBERS - 1 }, (_, i) => idOf(i + 1)));
        let keyTick = 0;
        const fly = (fromMs: number, toMs: number): void => {
          for (let t = fromMs; t < toMs; t += 33) {
            gw.at(t);
            const tick = Math.round(t * 0.12);
            if (Math.floor(t / 1000) !== Math.floor((t - 33) / 1000)) {
              keyTick = tick;
              gw.push(key(tick));
            } else gw.push(delta(tick, keyTick));
          }
        };
        let t0 = 5000;
        fly(1000, t0);
        if (state !== 'the structure reserve there') {
          // A break-up of whole members a minute before (the capsule and twenty-nine pieces), then a minute of the island's frames.
          for (let k = MEMBERS - 1; k >= 0; k--) gw.push(outcome(k, Math.round(t0 * 0.12), k === 0 ? 2200 : 700));
          fly(t0, t0 + 60_000);
          t0 += 60_000;
        }
        sent.length = 0;
        for (let k = MEMBERS - 1; k >= 0; k--) gw.push(stateOutcome(k, Math.round(t0 * 0.12)));
        fly(t0, t0 + 5000);
        const outs = sent.filter((s) => s.type === 'islandOp');
        expect(outs).toHaveLength(MEMBERS);
        const bytes = outs.reduce((n, s) => n + s.record.length, 0);
        const lastS = (Math.max(...outs.map((s) => s.atMs)) - t0) / 1000;
        const order = outs.map((s) => (decodeOne(s.record) as Op).vesselId);
        lines.push(`the state form, ${state}: thirty outcomes, ${bytes} B in all (${Math.round(bytes / MEMBERS)} B each), THE LAST AFTER ${lastS.toFixed(2)} s (${Math.round(lastS * 30)} control ticks); the first out ${order[0]}, the last ${order[order.length - 1]}; none let go (${gw.session.budget.stats.stateOutcomesLost})`);
        // The own craft first; all gone within a few control ticks; none let go.
        expect(order[0]).toBe(idOf(0));
        expect(lastS).toBeLessThanOrEqual(0.2);
        expect(gw.replicasLost).toEqual([]);
        expect(tickOf(outs[0]!)).toBe(Math.round(t0 * 0.12));
      }
      const dir = process.env.SP_SCRATCH_DIR ?? path.join(process.cwd(), 'out', 'scratch', 'server-persistence');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'breakup-state-form.txt'), `${lines.join('\n')}\n`);
    });

    it('THE ONE WAY OUT: a member that journals differences faster than the link carries them has its waiting ones let go once two seconds of the budget wait, and THE HOST IS TOLD (`replicaLost`: the island reports the member whole next); the other records keep leaving', () => {
      const sent: Sent[] = [];
      const gw = withholding({ bytesPerSecond: 600, burstSeconds: 0 }, (s) => sent.push(s));
      gw.session.setOwnSlot(0);
      gw.at(1000);
      gw.push(key(120, 3));
      for (let t = 1500; t <= 4000; t += 500) gw.at(t);
      sent.length = 0;
      // 250 bytes at every control tick: 7.5 kB/s against 600.
      for (let i = 0; i < 90; i++) {
        gw.push(stateOutcome(1, 480 + 4 * i, 250));
        gw.at(4000 + 33 * (i + 1));
      }
      expect(gw.session.budget.stats.stateOutcomesLost).toBeGreaterThan(0);
      expect(gw.replicasLost.length).toBeGreaterThan(0);
      expect(gw.replicasLost.every((l) => l.island === ISLAND && l.vesselId === idOf(1))).toBe(true);
      // What waits is bounded by two seconds of the budget, so the socket is never a slow consumer's.
      expect(gw.session.budget.waitingBytes()).toBeLessThanOrEqual(2 * 600 + 300);
      // The island reports the member WHOLE after it was told: that one is latest-wins again, and arrives.
      gw.push(outcome(1, 900, 700));
      for (let t = 7100; t <= 20_000; t += 33) gw.at(t);
      const last = sent.filter((s) => s.type === 'islandOp').map((s) => decodeOne(s.record) as Op).at(-1)!;
      expect(last.tick).toBe(900);
      expect(gw.session.budget.waitingCount).toBe(0);
    });
  });

  it('THE ORDER LIVES IN THE SESSION LAYER (the lead\'s case of 2026-12-03): thirty whole-member outcomes queued by arrival with the own craft\'s LAST, a budget that passes a few a second: the own craft\'s is the first out, then the others by distance; with the rule off and the key\'s members named', () => {
    const sent: Sent[] = [];
    // 3 kB/s and no burst: a whole member of 1,000 bytes a few times a second (the outcomes' floor share and what is left).
    const gw = withholding({ bytesPerSecond: 3000, burstSeconds: 0 }, (s) => sent.push(s));
    gw.session.setOwnSlot(0);
    gw.at(1000);
    gw.session.setKeyMembers(Array.from({ length: MEMBERS }, (_, k) => idOf(k)));
    gw.push(key(120));
    for (let k = MEMBERS - 1; k >= 1; k--) gw.push(outcome(k, 128));
    gw.push(outcome(0, 128));
    sent.length = 0;
    for (let t = 1033; t <= 60_000; t += 33) gw.at(t);
    const order = names(sent).filter((n) => n.startsWith('outcome:')).map((n) => Number(n.slice(8)));
    expect(order).toHaveLength(MEMBERS);
    expect(order[0]).toBe(0);
    expect(order.slice(1)).toEqual(Array.from({ length: MEMBERS - 1 }, (_, i) => MEMBERS - 1 - i));
  });

  it('THE NEAREST POSITION FIRST (request server-persistence-25, the lead\'s line (c) of 2026-12-15): two members, the FAR one\'s position offered first, under a budget that binds - the NEAR one\'s leaves first (within a round, `OUTCOME_ROUND_MS`; a form offered a round earlier keeps its turn, so that no member waits behind nearer ones for ever: the lead\'s decision 1 (b) of 2026-12-01)', () => {
    const FAR = 300;
    const NEAR = 10;
    const three = (tick: number): Key => ({ type: 'islandKey', island: ISLAND, tick, vessels: [0, FAR, NEAR].map((dx, k) => ({ ...keyVessel, slot: k, acc: null, pos: { x: keyVessel.pos.x + dx, y: keyVessel.pos.y, z: keyVessel.pos.z } })) });
    // (The mechanics of "THE ORDER LIVES IN THE SESSION LAYER" below: 3 kB/s, no burst, two whole members of 2.5 kB each.)
    const sent: Sent[] = [];
    const gw = withholding({ bytesPerSecond: 3000, burstSeconds: 0 }, (s) => sent.push(s));
    gw.session.setOwnSlot(0);
    gw.at(1000);
    gw.session.setKeyMembers([idOf(0), idOf(1), idOf(2)]);
    gw.push(three(120));
    // THE FAR MEMBER's POSITION OFFERED FIRST, then the near one's.
    gw.push(outcome(1, 128, 2500));
    gw.push(outcome(2, 128, 2500));
    sent.length = 0;
    for (let t = 1033; t <= 20_000; t += 33) gw.at(t);
    expect(names(sent).filter((n) => n.startsWith('outcome:')).map((n) => Number(n.slice(8)))).toEqual([2, 1]);
    // (A form offered a ROUND earlier keeps its turn - "THE OWN CRAFT IS FIRST WHENEVER IT COMES" below shows a round's order.)
  });

  it('THE OWN CRAFT IS FIRST WHENEVER IT COMES (the client\'s measure: its own craft\'s outcome 85 ticks behind a backlog): twenty-nine pieces\' outcomes of EARLIER rounds wait under a budget that binds; the own craft\'s outcome, offered a second later, is the next one out, ahead of all of them; and a craft\'s goes before any debris\' of an earlier round', () => {
    const sent: Sent[] = [];
    const gw = withholding({ bytesPerSecond: 2000, burstSeconds: 0 }, (s) => sent.push(s));
    gw.session.setOwnSlot(0);
    gw.at(1000);
    gw.session.setKeyMembers(Array.from({ length: MEMBERS }, (_, k) => idOf(k)));
    gw.push(key(120));
    // Slots 2 to 29 are debris; slot 1 is another craft.
    gw.session.setDebris(Array.from({ length: MEMBERS - 2 }, (_, i) => idOf(i + 2)));
    // The debris journals over a second, a piece a control tick (twenty-eight rounds apart from one another's
    // first): 28 kB against 2 kB a second.
    for (let k = 2; k < MEMBERS; k++) {
      gw.push(outcome(k, 128 + 4 * k));
      gw.at(1000 + 33 * (k - 1));
    }
    const before = names(sent).filter((n) => n.startsWith('outcome:')).length;
    // (The loan lent ten of them their bytes: five of its six seconds at 2 kB a second. The rest wait for the cap.)
    expect(before).toBe(10);
    expect(gw.session.budget.outcomesWaiting).toBe(MEMBERS - 2 - before);
    // THE OWN CRAFT'S, and the other craft's, a second after the first debris.
    sent.length = 0;
    gw.push(outcome(1, 260));
    gw.push(outcome(0, 260));
    for (let t = 2000; t <= 60_000; t += 33) gw.at(t);
    const order = names(sent).filter((n) => n.startsWith('outcome:')).map((n) => Number(n.slice(8)));
    expect(order.slice(0, 2)).toEqual([0, 1]);
    expect(order).toHaveLength(MEMBERS - before);
    // (Among the debris an earlier round goes first: the piece that has waited longest is among the next three out.)
    const debris = order.slice(2);
    expect(debris.slice(0, 3)).toContain(Math.min(...debris));
  });

  it('AN ISLAND SENT WHOLE AT A TICK MAKES ITS OLDER OUTCOMES DEAD WEIGHT: three outcomes stamped five ticks before the enter still wait when it is offered: none goes out after it; one stamped after the enter does', () => {
    const sent: Sent[] = [];
    const gw = withholding({ bytesPerSecond: 600, burstSeconds: 0 }, (s) => sent.push(s));
    gw.session.setOwnSlot(0);
    gw.at(1000);
    gw.push(key(120, 4));
    for (let t = 1500; t <= 4000; t += 500) gw.at(t);
    sent.length = 0;
    for (const k of [1, 2, 3]) gw.push(outcome(k, 480, 700));
    expect(gw.session.budget.outcomesWaiting).toBe(3);
    // THE ISLAND WHOLE, at tick 485 (the client asked again, or the universe sent it anew).
    const enter = sampleOf((g) => randomMessage('islandEnter', g));
    gw.push({ ...enter, island: ISLAND, tick: 485, members: [0, 1, 2, 3].map(idOf) });
    expect(gw.session.budget.outcomesWaiting).toBe(0);
    expect(gw.session.budget.stats.outcomesDeadAtEnter).toBe(3);
    // A member touches again after it: that outcome is of the island the client holds now.
    gw.push(outcome(2, 492, 700));
    for (let t = 4033; t <= 20_000; t += 33) gw.at(t);
    const types = sent.map((s) => s.type);
    expect(types).toContain('islandEnter');
    const outcomes = sent.filter((s) => s.type === 'islandOp').map((s) => decodeOne(s.record) as Op);
    expect(outcomes.map((o) => o.tick)).toEqual([492]);
    expect(types.indexOf('islandEnter')).toBeLessThan(types.indexOf('islandOp'));
  });

  it('BY THE MEMBER\'S ID, NOT BY A SLOT THAT WENT STALE (request server-persistence-8): a member leaves the island by a `destroy` that leaves nothing of it, and the next key, whose members the host names, leaves out exactly the members whose outcomes are unsent, at the slots they have NOW; its deltas likewise; the own craft\'s outcome is first by its id', () => {
    const sent: Sent[] = [];
    const gw = withholding({ bytesPerSecond: 600, burstSeconds: 0, ...NO_LOAN }, (s) => sent.push(s));
    const ids = (slots: number[]): string[] => slots.map(idOf);
    gw.session.setOwnSlot(0);
    gw.at(1000);
    gw.session.setKeyMembers(ids([0, 1, 2, 3, 4]));
    gw.push(key(120, 5));
    for (let t = 1500; t <= 4000; t += 500) gw.at(t);
    sent.length = 0;
    // The pieces at slots 3 and 4 and the pilot's own craft journal an outcome each (the budget cannot pay them at
    // once); the piece at slot 1 is destroyed whole: it leaves the island, and every member behind it moves up.
    gw.push(outcome(3, 480, 400));
    gw.push(outcome(4, 480, 400));
    gw.push(outcome(0, 480, 400));
    gw.push(op(idOf(1), 484, { op: 'destroy', slot: 1, parts: [0], cause: 'collision' }));
    // THE HOST'S NEXT KEY: four members, the craft at slot 0, the pieces 2, 3 and 4 at slots 1, 2 and 3.
    gw.session.setKeyMembers(ids([0, 2, 3, 4]));
    gw.push(key(488, 4));
    const first = names(sent);
    // The own craft's outcome was the first out (by its id), and the key that follows it holds the craft and the
    // piece that has no outcome waiting (slots 0 and 1): NOT the pieces 3 and 4, which are at slots 2 and 3 now
    // (by the slots their outcomes named, 3 and 4, the key would have stated piece 3 at slot 2).
    expect(first[0]).toBe('op:destroy');
    expect(first.filter((n) => n.startsWith('outcome:'))[0]).toBe('outcome:0');
    for (let t = 4033; t <= 4400; t += 33) {
      gw.at(t);
      gw.push(delta(488 + Math.round((t - 4000) * 0.12), 488, 4));
    }
    const early = names(sent);
    const keyOut = early.find((n) => n.startsWith('key@488'))!;
    expect(slotsOf(keyOut)).toEqual([0, 1]);
    const gone = new Set<number>();
    for (const n of early) {
      if (n.startsWith('outcome:')) gone.add(Number(n.slice(8)));
      // A delta against that key names the craft and piece 2 only, whatever has gone meanwhile.
      if (n.startsWith('delta@')) for (const slot of slotsOf(n)) expect([0, 1]).toContain(slot);
    }
    // The outcomes of pieces 3 and 4 leave in time, and the next key names all four at their slots.
    for (let t = 4433; t <= 20_000; t += 33) gw.at(t);
    expect(names(sent).filter((n) => n.startsWith('outcome:')).map((n) => Number(n.slice(8))).sort()).toEqual([0, 3, 4]);
    sent.length = 0;
    gw.session.setKeyMembers(ids([0, 2, 3, 4]));
    gw.push(key(2400, 4));
    gw.at(20_100);
    expect(slotsOf(names(sent).find((n) => n.startsWith('key@2400'))!)).toEqual([0, 1, 2, 3]);
  });

  it('A CAPTURE, A RELEASE AND A MERGE ARE STRUCTURAL OPERATIONS (docking inside one island, contact-docking 505f6c08): never dropped, in the order offered, ahead of every frame offered after them; and the waiting outcome of BOTH members one names leaves before it, the second\'s too, which the message names by its slot alone', () => {
    const sent: Sent[] = [];
    const gw = withholding({ bytesPerSecond: 600, burstSeconds: 0, ...NO_LOAN }, (s) => sent.push(s));
    gw.session.setOwnSlot(0);
    gw.at(1000);
    gw.push(key(120, 4));
    for (let t = 1500; t <= 4000; t += 500) gw.at(t);
    sent.length = 0;
    // The members at slots 1 and 2 touch (an outcome each, which the budget cannot pay at once), then soft capture
    // between their ports, the hard dock (the merge takes slot 2 out), and a release of what was captured before.
    gw.push(outcome(1, 480, 700));
    gw.push(outcome(2, 480, 700));
    gw.push(outcome(3, 480, 700));
    gw.push(op(idOf(1), 484, { op: 'capture', a: 1, aPort: 0, b: 2, bPort: 0, state: new Uint8Array(40) }));
    gw.push(op(idOf(1), 488, { op: 'release', a: 1, aPort: 0, b: 2, bPort: 0 }));
    gw.push(op(idOf(1), 492, { op: 'merge', base: 1, other: 2, basePort: 0, otherPort: 0, rollStep: 0 }));
    // The key made after the merge: three members (the slot of the one that was merged away is gone; the member
    // that was at slot 3 is at slot 2 now, and its outcome still waits).
    gw.push(key(496, 3));
    for (let t = 4033; t <= 30_000; t += 33) gw.at(t);
    const all = names(sent);
    // BOTH outcomes before the capture, in the lane of the operations (in their rank's order: the member at slot 2
    // is the nearer); then the three operations in their order; the key after them, without the member whose
    // outcome still waits (slot 2 now); that outcome last.
    expect(all.slice(0, 5)).toEqual(['outcome:2', 'outcome:1', 'op:capture', 'op:release', 'op:merge']);
    expect(gw.session.budget.stats.pinned).toBe(2);
    const keyAt = all.findIndex((n) => n.startsWith('key@496'));
    expect(keyAt).toBe(5);
    expect(slotsOf(all[keyAt]!)).toEqual([0, 1]);
    expect(all.indexOf('outcome:3')).toBeGreaterThan(keyAt);
    expect(gw.session.budget.outcomesWaiting).toBe(0);
  });

  /**
   * A `stepped` RECORD (protocol 9, netcode-client's 520d1558; in the host's stream since universe-directory's
   * 261948cd: a run of ticks at which the authoritative island integrated, `vesselId` '' and no checksum; the law is
   * docs/requests/contact-docking-6.decision.md) IS, TO THE SENDER'S BUDGET, AN ISLAND OPERATION THAT NAMES NO MEMBER
   * (`operationRole`: no outcome, no names): a structural record, paid by the structure reserve and then by the loan,
   * never superseded, never held for the cap, never behind a frame. Its size is said.
   */
  it('A `stepped` RECORD IS A CONTROL RECORD OF A FEW BYTES THAT LEAVES AT ONCE: under a budget that binds (no burst, a delta of every pass waiting), each of sixty runs leaves in the flush it was offered in, ahead of the frames that wait, in its order, none dropped or joined, nothing held for the cap', () => {
    const sent: Sent[] = [];
    const gw = withholding({ bytesPerSecond: 600, burstSeconds: 0 }, (s) => sent.push(s));
    gw.session.setOwnSlot(0);
    gw.at(1000);
    gw.push(key(120, 3));
    for (let t = 1500; t <= 4000; t += 500) gw.at(t);
    sent.length = 0;
    const stepped = (first: number): Op => op('', first + 4, { op: 'stepped', first, count: 4 });
    const bytes = encodeMessage(stepped(124)).length;
    const offeredAt = new Map<number, number>();
    for (let k = 0; k < 60; k++) {
      const t = 4033 + 33 * k;
      gw.at(t);
      gw.push(delta(124 + 4 * k, 120, 3));
      offeredAt.set(124 + 4 * k, t);
      gw.push(stepped(124 + 4 * k));
    }
    for (let t = 6100; t <= 30_000; t += 33) gw.at(t);
    const out = sent.map((s) => ({ s, m: decodeOne(s.record) }));
    const runs = out.flatMap(({ s, m }) => (m.type === 'islandOp' && m.body.op === 'stepped' ? [{ first: m.body.first, count: m.body.count, atMs: s.atMs }] : []));
    const deltas = out.filter(({ m }) => m.type === 'islandDelta');
    const late = deltas.filter(({ s, m }) => s.atMs > (offeredAt.get((m as Delta).tick) ?? Infinity)).length;
    const stats = gw.session.budget.stats;
    console.log(`a stepped record of four ticks: ${bytes} B; 60 offered, ${runs.length} left, at once ${runs.filter((r) => r.atMs === offeredAt.get(r.first)).length}; deltas ${deltas.length} left of 60, ${late} of them later than offered; held for the cap ${stats.capHeld}, the loan ${Math.round(stats.loanBytes)} B, the structure reserve ${stats.structureReserveBytes} B`);
    // A FEW BYTES (26 on protocol 9: the operation's head with an empty vessel id, no checksum, two numbers).
    expect(bytes).toBeLessThanOrEqual(32);
    // THE BUDGET BINDS: frames waited or were superseded.
    expect(late + (60 - deltas.length)).toBeGreaterThan(0);
    // EVERY RUN, IN ITS ORDER, NONE JOINED OR DROPPED, EACH IN THE FLUSH IT WAS OFFERED IN.
    expect(runs.map((r) => [r.first, r.count])).toEqual(Array.from({ length: 60 }, (_, k) => [124 + 4 * k, 4]));
    for (const r of runs) expect(r.atMs, `the run from ${r.first}`).toBe(offeredAt.get(r.first));
    // ON THE STRUCTURAL LOAN, nothing held for the cap.
    expect(stats.loanBytes).toBeGreaterThan(0);
    expect(stats.capHeld).toBe(0);
  });

  /**
   * A CARRIED INPUT (protocol 10's `input` operation; request server-persistence-20: in the shard's stream since
   * `carryInputs: true`, server/shard/core.ts `streamOf`) IS A CONTROL RECORD: no outcome, sent at once, never
   * superseded, NEVER HELD FOR THE CAP (budget.ts, "CARRIED INPUTS"). The scene is the own craft's starved one (its
   * seed 6) with the inputs of OTHER members: forty state forms of an earlier round wait beyond the loan's cap; a
   * seat, a protect, another pilot's lights and a rate (no vessel) are offered at four control ticks, each leaves in
   * the flush of its offer; a `destroy` of another member offered then WAITS FOR THE CAP (the twin: a structural
   * operation that is no carried input), and the next carried input takes it out ahead of itself (the order of the
   * stream).
   */
  it('A CARRIED INPUT IS A CONTROL RECORD THAT IS NEVER HELD FOR THE CAP: forty state forms wait beyond the loan\'s cap, and a seat, a protect, another pilot\'s lights and a rate each leave in the flush of their offer, once, in order; a destroy of another member waits for the cap, and the next input takes it out ahead of itself', () => {
    const sent: Sent[] = [];
    const gw = withholding({ bytesPerSecond: 3000, burstSeconds: 0, structureBorrowSeconds: 1 }, (s) => sent.push(s));
    const OTHERS = 40;
    gw.session.setOwnSlot(0);
    gw.session.setKeyMembers(Array.from({ length: OTHERS + 1 }, (_, k) => idOf(k)));
    gw.at(1000);
    gw.push(key(120, OTHERS + 1));
    sent.length = 0;
    const form = (k: number, tick: number): Op => op(idOf(k), tick, { op: 'outcome', slot: k, outcomes: [], whole: false, member: blobOf(new Uint8Array(100).map((_, i) => (i === 0 ? 0 : i === 1 ? 1 : (k + tick) & 0xff))) });
    for (let k = OTHERS; k >= 1; k--) gw.push(form(k, 124));
    gw.push(delta(124, 120, OTHERS + 1));
    for (const t of [1033, 1066, 1100]) gw.at(t);
    // THE BUDGET IS AT ITS CAP: the forms still wait, and one of them is counted as held for it.
    expect(gw.session.budget.stats.capHeld).toBeGreaterThanOrEqual(1);
    // Inputs as the island encodes them (`encodeIslandInput`), stamped at their tick, of the kinds the shard's stream carries.
    const made: Record<number, IslandInput> = {};
    const input = (vesselId: string, tick: number, n: number): Op => {
      const base = { tick, accountId: 'directory', seq: n };
      const i: IslandInput = said(
        n === 1 ? { ...base, kind: 'seat', vesselId, aboard: true, craftId: vesselId }
        : n === 2 ? { ...base, kind: 'protect', vesselId, on: true }
        : n === 3 ? { ...base, accountId: 'bob', kind: 'command', vesselId, command: { kind: 'lights' } }
        : n === 4 ? { ...base, kind: 'rate', rate: 10 }
        : { ...base, kind: 'helm', vesselId, pilot: 'bob', craftId: null, controlPartKey: null },
      );
      made[n] = i;
      return op(vesselId, tick, { op: 'input', input: encodeIslandInput(i), ahead: 0 });
    };
    const offered: { pump: number; seq: number; what: string }[] = [];
    const left: { pump: number; seq: number; what: string }[] = [];
    const pump = (n: number, atMs: number, record: Op, what: string): void => {
      const from = sent.length;
      gw.at(atMs);
      // (THE WRECK GRINDS ON: ten more state forms a control tick, ten times what the link carries.)
      for (let k = 30; k >= 21; k--) gw.push(form(k, 124 + 4 * n));
      gw.push(record);
      offered.push({ pump: n, seq: record.seq, what });
      gw.push(delta(124 + 4 * n, 120, OTHERS + 1));
      for (const s of sent.slice(from)) {
        if (s.type !== 'islandOp') continue;
        const o = decodeOne(s.record) as Op;
        if (o.body.op !== 'outcome') left.push({ pump: n, seq: o.seq, what: offered.find((x) => x.seq === o.seq)?.what ?? o.body.op });
      }
    };
    pump(1, 1133, input(idOf(3), 140, 1), 'seat');
    pump(2, 1166, input(idOf(5), 144, 2), 'protect');
    pump(3, 1200, input(idOf(9), 148, 3), 'lights');
    pump(4, 1233, input('', 152, 4), 'rate');
    pump(5, 1266, op(idOf(11), 156, { op: 'destroy', slot: 11, parts: [1], cause: 'collision' }), 'destroy');
    const heldAfter5 = left.filter((l) => l.what === 'destroy').length;
    pump(6, 1300, input(idOf(13), 160, 5), 'helm');
    const stats = gw.session.budget.stats;
    console.log(`carried inputs under a budget at its cap: left ${JSON.stringify(left)}; held for the cap ${stats.capHeld}, carried forced ${stats.carriedForced} (${stats.carriedForcedBytes} B), the loan's peak ${Math.round(stats.loanPeakBytes)} B; the inputs' bytes ${Object.values(made).map((i) => encodeIslandInput(i).length).join(', ')}`);
    // EACH CARRIED INPUT IN THE FLUSH OF ITS OFFER, ONCE, IN ORDER; THE DESTROY WAITED FOR THE CAP AND LEFT AHEAD OF THE NEXT INPUT.
    expect(heldAfter5).toBe(0);
    expect(left).toEqual([
      { pump: 1, seq: offered[0]!.seq, what: 'seat' },
      { pump: 2, seq: offered[1]!.seq, what: 'protect' },
      { pump: 3, seq: offered[2]!.seq, what: 'lights' },
      { pump: 4, seq: offered[3]!.seq, what: 'rate' },
      { pump: 6, seq: offered[4]!.seq, what: 'destroy' },
      { pump: 6, seq: offered[5]!.seq, what: 'helm' },
    ]);
    // ON THE CARRIED INPUTS' CLAIM, beyond the cap: the records counted are the inputs and what had to precede them.
    expect(stats.carriedForced).toBeGreaterThanOrEqual(5);
    // NEVER SUPERSEDED: to the end of the stream each input arrives exactly once.
    for (let t = 1333; t <= 30_000; t += 33) gw.at(t);
    const inputs = sent.filter((s) => s.type === 'islandOp').map((s) => decodeOne(s.record) as Op).filter((o) => o.body.op === 'input');
    expect(inputs.map((o) => o.seq)).toEqual([0, 1, 2, 3, 5].map((i) => offered[i]!.seq));
  });

  it('an operation that names a member still pins its waiting outcome before itself, and a pose offered after it leaves after both', () => {
    const sent: Sent[] = [];
    const gw = withholding({ bytesPerSecond: 600, burstSeconds: 0 }, (s) => sent.push(s));
    gw.session.setOwnSlot(0);
    gw.at(1000);
    gw.push(key(120, 3));
    for (let t = 1500; t <= 4000; t += 500) gw.at(t);
    sent.length = 0;
    gw.push(outcome(2, 480));
    // A `replace` of the same member (the answer to a checksum mismatch): an operation that is no outcome.
    gw.push(op(idOf(2), 484, { op: 'replace', slot: 2, vessel: { encoding: 'raw', rawLength: 300, bytes: new Uint8Array(300) } }));
    // The key made after both: the outcome is pinned (it no longer waits for a turn), so the key holds the member,
    // and it cannot leave before the two operations (the order of the stream).
    gw.push(key(488, 3));
    for (let t = 4033; t <= 12_000; t += 33) gw.at(t);
    const all = names(sent);
    expect(all.slice(0, 3)).toEqual(['outcome:2', 'op:replace', 'key@488[0,1,2]']);
    expect(gw.session.budget.stats.pinned).toBe(1);
  });

  it('an operation pins the waiting outcome of a member it names before itself; a later outcome takes the waiting one\'s place and age; no other operation is ever dropped', () => {
    const about = (vesselId: string, tick: number, seq: number, body: IslandOpBody): Op => ({ type: 'islandOp', island: 1, epoch: 0, tick, seq, vesselId, body, checksum: null });
    const outcome = (vesselId: string, tick: number, seq: number) => about(vesselId, tick, seq, { op: 'outcome', slot: 0, outcomes: ['partDestroyed'], whole: true, member: blobOf(new Uint8Array(64).fill(seq)) });
    const destroy = (vesselId: string, tick: number, seq: number) => about(vesselId, tick, seq, { op: 'destroy', slot: 0, parts: [3], cause: 'overheat' });
    const split = (vesselId: string, tick: number, seq: number, made: string[]) => about(vesselId, tick, seq, { op: 'split', slot: 0, cutJoints: [2], newVesselIds: made });
    // What a queue is told of an operation.
    expect(operationRole(outcome('alpha', 4, 1))).toEqual({ outcomeOf: '1:alpha', names: ['1:alpha'] });
    expect(operationRole(destroy('alpha', 6, 2))).toEqual({ outcomeOf: null, names: ['1:alpha'] });
    expect(operationRole(split('alpha', 6, 2, ['alpha~s1', 'alpha']))).toEqual({ outcomeOf: null, names: ['1:alpha', '1:alpha~s1'] });
    expect(operationRole({ type: 'ping', seq: 1 })).toBeNull();
    // No operation has a supersede key: a queue that does not know the operations around an outcome never drops one.
    expect(supersedeKey(outcome('alpha', 4, 1))).toBeNull();

    const b = new DownstreamBudget({ ...NARROW, burstSeconds: 0, ...NO_LOAN });
    const offer = (m: ServerMessage, at: number) => b.offer(encodeMessage(m), budgetClassOf(m), supersedeKey(m), at, { op: operationRole(m) });
    const taken = (at: number) => b.take(at).map((x) => {
      const m = decodeOne(x.record) as Op;
      // An outcome that had its turn is a reliable record from there on: no key for a sender to replace it under.
      expect(x.key).toBeNull();
      return `${m.body.op} ${m.vesselId} #${m.seq}`;
    });
    // The bucket 5 kB in debt: outcomes wait for their bytes (their floor borrows half a second of budget at most), operations may borrow a second.
    b.take(0);
    b.offer(new Uint8Array(11_000), 1, null, 0);
    expect(b.take(0)).toHaveLength(1);
    offer(outcome('alpha', 4, 1), 0);
    offer(outcome('beta', 4, 2), 0);
    expect(taken(0)).toEqual([]);
    // (a) A destroy of alpha applies to the state alpha's waiting outcome establishes: that outcome goes first.
    offer(destroy('alpha', 6, 3), 10);
    expect(taken(10)).toEqual(['outcome alpha #1', 'destroy alpha #3']);
    expect(b.stats.pinned).toBe(1);
    // The next outcome of alpha is a new turn, BEHIND beta's.
    offer(outcome('alpha', 8, 4), 20);
    // (b) beta's later outcome takes beta's place (the head) and its age: it is no newcomer.
    offer(outcome('beta', 8, 5), 50);
    expect(b.stats.superseded[1]).toBe(1);
    expect(b.oldestLatestWaitMs(60)).toBe(60);
    expect(b.oldestWaitMs(60)).toBe(0);
    // An operation that names neither goes ahead of both, at once.
    offer(split('gamma', 9, 6, ['gamma~s1']), 60);
    expect(taken(60)).toEqual(['split gamma #6']);
    // Their turns come when the bytes are there: beta first, with its newest blob.
    expect(taken(3000)).toEqual(['outcome beta #5', 'outcome alpha #4']);
    expect(b.stats.outcomes).toBe(3);
    expect(b.waitingCount).toBe(0);
    // (a) again, with a split that MAKES a vessel whose outcome waits (an assembly's piece keeps the assembly's id).
    b.offer(new Uint8Array(11_000), 1, null, 3000);
    b.take(3000);
    offer(outcome('piece', 12, 7), 3000);
    offer(split('alpha', 13, 8, ['piece']), 3000);
    expect(taken(3000)).toEqual(['outcome piece #7', 'split alpha #8']);
    // A sender queue behind the budget never drops an operation, an outcome included.
    const queued: Uint8Array[] = [];
    const sender = new Sender({ kind: 'test', state: 'open', bufferedAmount: 0, setHandler: () => undefined, send: (f: Uint8Array) => void queued.push(f), close: () => undefined } as never);
    for (const m of [outcome('alpha', 4, 1), destroy('alpha', 6, 2), outcome('alpha', 8, 3), outcome('alpha', 12, 4)]) sender.push(m);
    expect(sender.queuedCount).toBe(4);
    sender.flush();
    expect((decodeFrame(queued[0]!, { source: 'server' }).messages as Op[]).map((m) => m.seq)).toEqual([1, 2, 3, 4]);
  });
});

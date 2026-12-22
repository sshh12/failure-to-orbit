/**
 * REVIEW 1's REST, IN THE UNIT RIG (docs/qa/v2/server-persistence.review-1.md; each finding's stack case, where it
 * has one, is named in the hand-off): finding 7, the census build's cost bounded per pass and per second; 10, the
 * sockets before their welcome; 11, the operator's door at the start; 12, flush-now from an island's advance to
 * the batch the writer is handed; 14, the isolate's report at once when it goes idle (what the process's watch
 * rests on) and the start check's durability settings (the stack's store suite); 15, the numbers that left server/.
 */
import { describe, expect, it } from 'vitest';
import type { CensusDocument } from '@/core/contracts/net';
import { settingsFromEnv } from '../../../server/config';
import { Gateway } from '../../../server/gate/gateway';
import type { Accounts } from '../../../server/gate/identity';
import type { CensusAnswer, FromShard } from '../../../server/link/messages';
import { Publisher, PUBLISHER_DEFAULTS, type DocumentSource } from '../../../server/pub/publisher';
import { DEFAULT_UNIVERSE_RULES } from '@/core/contracts/net';
import { encodeDocument } from '@/net';
import { loadLibrary } from '../session/fixtures';
import { makeRig } from './rig';

const ENV = { DATABASE_URL: 'postgres://x', LOBBY_EPOCH_TICK: '0' };

describe('review 1, finding 7: the census build is bounded', () => {
  it('ONE BUILD A PASS AND ONE SNAPSHOT A SECOND PER SPHERE: thirty requests with thirty unknown bases in one pass are one snapshot; a request for a second sphere in that pass waits for the next', async () => {
    const defs = await loadLibrary();
    const a = await makeRig(null, { rules: 'default' });
    const bodies = Object.keys(defs.bodies).sort();
    const [first, second] = [bodies[0]!, bodies[1]!];
    const answers = (): Extract<FromShard, { t: 'answer' }>[] => a.said.filter((m): m is Extract<FromShard, { t: 'answer' }> => m.t === 'answer');
    // Thirty readers, each with a base the book never had, and one for another sphere: all in one pass.
    for (let k = 0; k < 30; k++) a.tell({ t: 'ask', id: 100 + k, what: 'census', soi: first, since: 5000 + k });
    a.tell({ t: 'ask', id: 200, what: 'census', soi: second, since: null });
    // PASS 1: its one build is the look for the first unknown base (the book has no such base): nobody is answered yet.
    await a.core.pass();
    const thirty = (): Extract<FromShard, { t: 'answer' }>[] => answers().filter((m) => m.id >= 100 && m.id < 130);
    expect(thirty()).toHaveLength(0);
    // PASS 2: its one build is the sphere's snapshot, and it answers all thirty.
    await a.core.pass();
    const got = thirty();
    expect(got).toHaveLength(30);
    for (const m of got) expect((m.data as CensusAnswer).document!.type).toBe('censusSnapshot');
    // The other sphere's request was not answered in a pass that had made its build: PASS 3 answers it.
    expect(answers().find((m) => m.id === 200)).toBeUndefined();
    await a.core.pass();
    expect(answers().find((m) => m.id === 200), 'the second sphere is answered by the next pass').toBeDefined();
    const state1 = (await a.state()) as unknown as { census: { snapshots: number; deltas: number; fromKept: number; waited: number } };
    // Thirty-one requests, three passes, TWO snapshots (one a sphere) and no delta.
    expect(state1.census.snapshots).toBe(2);
    expect(state1.census.deltas).toBe(0);
    expect(state1.census.fromKept).toBe(29);
    expect(state1.census.waited).toBeGreaterThanOrEqual(31);
    // WITHIN THE SECOND every further request of the sphere, whatever its base, costs no build.
    const before = state1.census.snapshots;
    for (let k = 0; k < 50; k++) a.tell({ t: 'ask', id: 300 + k, what: 'census', soi: first, since: 9000 + k });
    await a.core.pass();
    const state2 = (await a.state()) as unknown as { census: { snapshots: number; fromKept: number } };
    expect(answers().filter((m) => m.id >= 300 && m.id < 350)).toHaveLength(50);
    expect(state2.census.snapshots).toBe(before);
    expect(state2.census.fromKept).toBeGreaterThanOrEqual(50);
    // A second later the sphere is looked at again: one snapshot more, however many ask.
    await a.run(1.1);
    for (let k = 0; k < 20; k++) a.tell({ t: 'ask', id: 400 + k, what: 'census', soi: first, since: null });
    await a.core.pass();
    const state3 = (await a.state()) as unknown as { census: { snapshots: number } };
    expect(state3.census.snapshots).toBe(before + 1);
    // And the answer states the bases the book keeps: a publisher asks for none outside them.
    const kept = (answers().find((m) => m.id === 400)!.data as CensusAnswer).kept!;
    const doc = (answers().find((m) => m.id === 400)!.data as CensusAnswer).document!;
    expect(kept.to).toBe(doc.seq);
    expect(kept.from).toBeLessThanOrEqual(doc.seq);
  });

  it('THE PUBLISHER asks for no base the directory no longer keeps, and encodes a snapshot once: two hundred distinct unknown bases in a second are one question and one encoding', async () => {
    let now = Date.UTC(2026, 11, 3, 12, 0, 0);
    let asked = 0;
    let encoded = 0;
    const snapshot = (): CensusDocument => ({ type: 'censusSnapshot', soi: 'earth', seq: 100, wallMs: Math.floor(now / 1000) * 1000, tick: 1, pollAfterS: 0, entries: [] });
    const source: DocumentSource = {
      live: () => Promise.reject(new Error('not asked here')),
      status: () => Promise.reject(new Error('not asked here')),
      census: (_soi, since) => {
        asked++;
        const document: CensusDocument = since !== null && since >= 36 && since <= 100 ? { type: 'censusDelta', soi: 'earth', seq: 100, baseSeq: since, wallMs: now, tick: 1, pollAfterS: 0, changed: [], removed: [] } : snapshot();
        return Promise.resolve({ document, kept: { from: 36, to: 100 } });
      },
    };
    const pub = new Publisher({
      settings: { ...PUBLISHER_DEFAULTS, requestBudget: 10_000 },
      now: () => now,
      source: () => source,
      state: () => 'open',
      lobby: () => ({ id: 'lobby', name: 'Public', region: 'local', kind: 'public', build: 'b', defsHash: 'h', tiles: {}, softCap: 20, timeModelSummary: '' }),
      liveSession: () => false,
      encodeCensus: (document) => (encoded++, encodeDocument(document)),
      sent: () => undefined,
    });
    const get = (since: number | null, k: number) => pub.handle({ method: 'GET', path: '/census/earth', since: since === null ? null : String(since), authorization: null, acceptsGzip: false, address: `10.0.${k >> 8}.${k & 255}` });
    // The first request teaches the publisher the kept range.
    expect((await get(null, 0))!.status).toBe(200);
    expect(asked).toBe(1);
    expect(encoded).toBe(1);
    // Two hundred distinct bases the book never had (above its newest and below its oldest), within the second.
    for (let k = 0; k < 200; k++) expect((await get(k % 2 === 0 ? 5000 + k : k % 30, k + 1))!.status).toBe(200);
    expect(asked).toBe(1);
    expect(encoded).toBe(1);
    expect(pub.stats.basesNotKept).toBe(200);
    // A base the book keeps is asked for, once.
    expect((await get(90, 300))!.status).toBe(200);
    expect((await get(90, 301))!.status).toBe(200);
    expect(asked).toBe(2);
    // The next second: the same snapshot (the same sequence number at another instant is another document; the same instant is not).
    now += 1100;
    expect((await get(7777, 400))!.status).toBe(200);
    expect(asked).toBe(3);
  });
});

describe('review 1, findings 10 and 11: the door', () => {
  const socket = () => ({ readyState: 1, bufferedAmount: 0, binaryType: 'nodebuffer', send: () => undefined, close: () => undefined, terminate: () => undefined, on: () => undefined });
  const gateway = (total: number, perAddress: number): Gateway =>
    new Gateway({ rules: DEFAULT_UNIVERSE_RULES, build: 'b', defsHash: 'd', serverId: 'lobby', accounts: {} as Accounts, toShard: () => undefined, kick: () => undefined, standby: () => false, upMs: () => 0, sent: () => undefined, log: () => undefined, socketsBeforeWelcome: { total, perAddress } });

  it('SOCKETS WITHOUT A WELCOME ARE BOUNDED in all and per address: one beyond either bound is refused before its upgrade, and counted', () => {
    const g = gateway(5, 2);
    expect(g.mayAccept('10.0.0.1')).toBe(true);
    g.accept(socket(), '10.0.0.1');
    g.accept(socket(), '10.0.0.1');
    expect(g.stats.beforeWelcome).toBe(2);
    // The address has its two: a third is refused; another address is not.
    expect(g.mayAccept('10.0.0.1')).toBe(false);
    expect(g.mayAccept('10.0.0.2')).toBe(true);
    g.accept(socket(), '10.0.0.2');
    g.accept(socket(), '10.0.0.3');
    g.accept(socket(), '10.0.0.4');
    // Five stand without a welcome: nobody else gets in.
    expect(g.mayAccept('10.0.0.9')).toBe(false);
    expect(g.stats).toMatchObject({ beforeWelcome: 5, refusedSockets: 1, refusedSocketsOfAddress: 1 });
  });

  it('THE OPERATOR\'S DOOR AT THE START: a token under sixteen characters is refused, no token closes the door, and the switch is refused where the environment names itself production', () => {
    expect(() => settingsFromEnv({ ...ENV, OPS_TOKEN: 'short' })).toThrow(/at least 16 characters/);
    expect(settingsFromEnv({ ...ENV }).opsToken).toBeNull();
    expect(settingsFromEnv({ ...ENV, OPS_TOKEN: '0123456789abcdef' }).opsToken).toBe('0123456789abcdef');
    expect(() => settingsFromEnv({ ...ENV, OPERATOR_SWITCH: 'on', RAILWAY_ENVIRONMENT_NAME: 'production' })).toThrow(/names itself "production"/);
    expect(() => settingsFromEnv({ ...ENV, OPERATOR_SWITCH: 'on', ENVIRONMENT: 'Production' })).toThrow(/names itself "production"/);
    expect(settingsFromEnv({ ...ENV, OPERATOR_SWITCH: 'on', RAILWAY_ENVIRONMENT_NAME: 'rehearsal' }).operatorSwitch).toBe(true);
    // (A production process also needs `TRUSTED_PROXIES` since review 2's finding 3, tests/unit/server/address.test.ts, and
    // its operator's token since finding 5, tests/unit/server/review2.test.ts.)
    expect(settingsFromEnv({ ...ENV, RAILWAY_ENVIRONMENT_NAME: 'production', TRUSTED_PROXIES: 'edge', OPS_TOKEN: '0123456789abcdef' }).operatorSwitch).toBe(false);
    // (Finding 15: what was a number in server/ is a setting of the deployment, with the value it had.)
    const s = settingsFromEnv({ ...ENV });
    expect([s.shipsEveryS, s.padGroundMarginM, s.admissionQueue.retryMs, s.socketsBeforeWelcome, s.socketsBeforeWelcomePerAddress, s.isolateSilenceMs, s.drainMaxS]).toEqual([10, 600, 5000, 256, 16, 5000, 40]);
  });
});

describe('review 1, findings 12 and 14: flush-now and the isolate\'s report', () => {
  it('FLUSH NOW: an island\'s advance that says so (a destructive outcome between two owners) makes the pass write its batch at once and mark it for the writer; no other batch is marked', async () => {
    // (IN ONE ISOLATE IN EITHER SHAPE OF THE RIG: the case says the island's word itself, by the listeners of the
    // core's host, and a core in a worker thread has no host this thread can reach.)
    const a = await makeRig(null, { rules: 'default', shape: 'one' });
    a.tell({ t: 'open', session: 1, accountId: 'acc-1', callsign: 'ANN', token: 'tok-1', resume: false });
    a.client(1, { type: 'spawn', reqId: 1, request: { vehicleId: 'meridian-lunar', site: 'ka-lae', pad: 'lc-1', slot: { kind: 'live' }, name: 'A' } });
    await a.run(0.5);
    const batches = (): Extract<FromShard, { t: 'batch' }>[] => a.said.filter((m): m is Extract<FromShard, { t: 'batch' }> => m.t === 'batch');
    expect(batches().length).toBeGreaterThan(0);
    expect(batches().some((b) => b.now)).toBe(false);
    // The island's report says FLUSH NOW (src/sim/island: a collision that destroyed a part or broke a joint between
    // vessels of two owners). The host tells every listener of an advance: this is the word the shard hears.
    const host = (a.core as unknown as { host: { taps: { advanced?: (islandId: string, report: { flushNow?: true }, landed: boolean) => void }[] } }).host;
    const before = batches().length;
    for (const tap of host.taps) tap.advanced?.('island-1', { flushNow: true }, false);
    await a.core.pass();
    const made = batches().slice(before);
    expect(made.length).toBeGreaterThanOrEqual(1);
    expect(made[made.length - 1]!.now).toBe(true);
    expect(made.filter((b) => b.now)).toHaveLength(1);
    // The pass after it marks nothing.
    const then = batches().length;
    await a.run(1.2);
    expect(batches().slice(then).some((b) => b.now)).toBe(false);
    expect(((await a.state()) as unknown as { flushNows: number }).flushNows).toBe(1);
  });

  it('THE ISOLATE SAYS AT ONCE WHEN IT GOES IDLE: the report that follows the last session\'s end says `idle` without waiting for its second (the process\'s watch takes silence after "not idle" for a fault)', async () => {
    const a = await makeRig(null, { rules: 'default' });
    a.tell({ t: 'open', session: 1, accountId: 'acc-1', callsign: 'ANN', token: 'tok-1', resume: false });
    await a.run(1.5);
    const metrics = (): Extract<FromShard, { t: 'metrics' }>[] => a.said.filter((m): m is Extract<FromShard, { t: 'metrics' }> => m.t === 'metrics');
    expect(metrics().at(-1)!.metrics.idle).toBe(false);
    const n = metrics().length;
    // The session ends; ONE pass later (a thirtieth of a second, not a second) the shard has said that it is idle.
    a.tell({ t: 'lost', session: 1, over: true });
    await a.core.pass();
    expect(metrics().length).toBe(n + 1);
    expect(metrics().at(-1)!.metrics.idle).toBe(true);
    // And every report carries how late its passes began and the long or late passes with what they carried.
    expect(metrics().at(-1)!.metrics.lateMax).toBeGreaterThanOrEqual(0);
    expect(Array.isArray(metrics().at(-1)!.metrics.slow)).toBe(true);
  });
});

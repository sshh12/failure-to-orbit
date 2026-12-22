/**
 * THE API AND THE ONE PUBLISHER ON THE HOST STACK (brief `server-persistence`; combined shape, one isolate; the
 * acceptance line AT STAGE-0 SIZE, not the load profile): the account's whole life over HTTP (create with its
 * recovery code, renew, recover on a new device key that then flies, rename, delete), the operator's routes
 * with the switch on, the metrics and the operator's page; then 500 POLLING MENU READERS against the real
 * publisher BESIDE A PILOT UNDER THRUST: `pollAfterS` stretches until the readers are back inside the request
 * budget, 429 beyond four times the budget and once the day's byte budget is spent, a request with the pilot's
 * session token still served, the pilot's frames and acknowledgements as before; and `usage_hour` written in
 * the normal batch and read back by the process that follows a restart, the spent budget with it.
 *
 * RUN (the day's budget and an address's share of it are made small, so that a suite can spend them):
 *   STACK_NAME=fto-server-persistence NET=1 STACK_GAME_ACCOUNTS_PER_ADDRESS_HOUR=1000 STACK_GAME_PUB_BYTES_PER_DAY=8000000 \
 *     STACK_GAME_PUB_PER_ADDRESS_BYTES_PER_DAY=300000 STACK_GAME_TRUSTED_PROXIES=127.0.0.1 npm run stack -- --fresh --rules=default -- npx vitest run tests/net/server/pub.test.ts
 *
 * (`TRUSTED_PROXIES`: the suite's readers name an address each by header, and a header is believed only from a
 * peer the deployment trusts, review 1, finding 4: here the test process is that proxy. The suite refuses a
 * stack without it. The production-like default, no header believed, is `switch.test.ts`'s.)
 * Numbers: out/scratch/server-persistence/pub.json. HOST NUMBERS: Windows host Node processes and the embedded
 * Postgres; the 500 readers are loops in this one test process on the same machine.
 */
import fs from 'node:fs';
import path from 'node:path';
import { webcrypto } from 'node:crypto';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { TICKS_PER_SECOND, type LiveDocument, type StatusDocument } from '@/core/contracts/net';
import { hashLibrary } from '@/core/defs/hash';
import { decodeDocument } from '@/net';
import { loadLibrary, repoRoot } from '../../../tools/sim/realWorld';
import { WireClient } from './client';
import { ops, recordScript, SCENARIO, ScriptPlayer } from './script';
import { control, endpoints, servedCommit, sleep, stackState, until } from './stack';

const READERS = 500;
const POLL_S = Number(process.env.PUB_POLL_SECONDS ?? 75);
const SCRIPT_S = 150;

interface Got {
  status: number;
  retryAfterS: number | null;
  json: unknown;
  bytes: Uint8Array;
}

interface OpsMore {
  budgets: { route: string; usedBytes: number; budgetBytes: number; refused: number }[];
  triggers: { name: string; value: number | null; threshold: number; met: boolean }[];
  cannotSee: string[];
  publisher: { requests: number; served: number; servedSession: number; builds: number; refusedRate: number; refusedBytes: number; refusedAddress: number; pollAfterS: number; readers: number; requestsPerS: number; stretchedForS: number; bytesAnonymous: number };
  usage: { month: { seconds: number; gbSeconds: number; vcpuSeconds: number; egressBytes: Record<string, number> }; rows: { written: number; restored: number } };
  cost: { total: number; projected: { total: number }; coveredHours: number };
  admission: { cap: number | null; operatorSwitch: boolean };
  accounts: Record<string, number>;
  memory: { billedSource: string };
}

const pub = (): string => endpoints().pub[0]!;
const api = (): string => endpoints().api[0]!;
const token = (): string => stackState().control!.token;

async function get(url: string, headers: Record<string, string> = {}): Promise<Got> {
  const res = await fetch(url, { headers });
  const bytes = new Uint8Array(await res.arrayBuffer());
  let json: unknown = null;
  if ((res.headers.get('content-type') ?? '').includes('json')) json = JSON.parse(Buffer.from(bytes).toString('utf8'));
  const retry = res.headers.get('retry-after');
  return { status: res.status, retryAfterS: retry === null ? null : Number(retry), json, bytes };
}

async function post(url: string, body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; retryAfterS: number | null; json: Record<string, unknown> }> {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const text = await res.text();
  const retry = res.headers.get('retry-after');
  return { status: res.status, retryAfterS: retry === null ? null : Number(retry), json: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
}

const more = async (): Promise<OpsMore> => (await ops()) as unknown as OpsMore;
const mean = (xs: number[]): number => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);

describe('the API and the publisher: combined shape, host stack, one isolate', () => {
  it('an account\'s life over the API; 500 polling readers beside a pilot under thrust; the budgets; usage_hour across a restart', async () => {
    const report: Record<string, unknown> = { where: 'host stack (Windows host Node processes, embedded Postgres 18), combined shape, one isolate; 500 readers in the test process', commit: servedCommit() };
    const file = path.join(repoRoot, 'out', 'scratch', 'server-persistence', 'pub.json');
    const write = (): void => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `${JSON.stringify(report, null, 1)}\n`);
    };
    const defs = await loadLibrary();
    const scenario = defs.scenarios[SCENARIO]!;
    const health = (await (await fetch(`${api()}/healthz`)).json()) as { buildId: string };
    await until('the game process active', async () => (await ops()).state === 'active', 60_000, 200);
    const first = await more();
    const defsHash = hashLibrary(defs);
    const documents = first.budgets.find((b) => b.route === 'documents')!;
    expect(documents.budgetBytes, 'this suite spends the day\'s budget: start the stack with STACK_GAME_PUB_BYTES_PER_DAY=8000000 STACK_GAME_PUB_PER_ADDRESS_BYTES_PER_DAY=300000').toBeLessThanOrEqual(50e6);
    expect(process.env.STACK_GAME_TRUSTED_PROXIES, 'this suite\'s readers name their addresses by header: start the stack with STACK_GAME_TRUSTED_PROXIES=127.0.0.1').toBe('127.0.0.1');
    expect(first.admission.operatorSwitch).toBe(true);
    const tag = String(Date.now() % 1_000_000);

    // ------------------------------------------------------------------ the documents, as announced
    const status = (await get(`${pub()}/status.json`)).json as StatusDocument;
    expect(status).toMatchObject({ pollAfterS: 4, state: 'open', build: health.buildId, defsHash, rulesId: 'default', softCap: 20 });
    const live0 = (await get(`${pub()}/live.json`)).json as LiveDocument;
    expect(Object.keys(live0).sort()).toEqual(['feed', 'lobbies', 'pads', 'pollAfterS', 'summary']);
    expect(live0.lobbies).toHaveLength(1);
    expect(live0.lobbies[0]).toMatchObject({ id: 'lobby', status: 'open', softCap: 20, rulesId: 'default' });
    expect(live0.pads.length).toBe(Object.values(defs.sites).reduce((n, s) => n + s.pads.length, 0));
    const pre = await fetch(`${pub()}/live.json`, { method: 'OPTIONS', headers: { origin: 'http://127.0.0.1:47200', 'access-control-request-method': 'GET', 'access-control-request-headers': 'authorization' } });
    expect(pre.status).toBe(204);
    expect(pre.headers.get('access-control-allow-headers')).toBe('authorization, content-type');
    const lobbies = (await get(`${api()}/api/lobbies`)).json as { lobbies: unknown[] };
    expect(lobbies.lobbies).toHaveLength(1);

    // ------------------------------------------------------------------ an account's life
    const ann = await WireClient.create(`ann${tag}`, health.buildId, defsHash);
    expect(ann.callsign).toBe(`ANN${tag}`);
    expect(ann.recoveryCode).toMatch(/^[0-9A-HJKMNP-TV-Z]{5}(-[0-9A-HJKMNP-TV-Z]{5}){3}$/);
    const newKey = async (): Promise<{ pair: webcrypto.CryptoKeyPair; publicKey: string }> => {
      const pair = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
      return { pair, publicKey: Buffer.from(await webcrypto.subtle.exportKey('raw', pair.publicKey)).toString('base64') };
    };
    // Callsigns are unique without regard to case; a reserved word is nobody's.
    expect((await post(`${api()}/api/account`, { callsign: `Ann${tag}`, publicKey: (await newKey()).publicKey })).status).toBe(409);
    expect((await post(`${api()}/api/account`, { callsign: 'operator', publicKey: (await newKey()).publicKey })).status).toBe(400);
    // A PROOF IS OVER A SENTENCE THAT ENDS WITH A NONCE OF THE SERVER'S, SPENT WHEN IT IS PRESENTED (review 1, finding 3).
    const challenge = async (): Promise<string> => {
      const res = await fetch(`${api()}/api/challenge`);
      expect(res.status).toBe(200);
      const c = (await res.json()) as { nonce: string; expiresInS: number };
      expect(c.expiresInS).toBe(120);
      return c.nonce;
    };
    // Renew: the device key signs the sentence; the code that was shown first is dead.
    const nonce1 = await challenge();
    const renewal = { accountId: ann.accountId, nonce: nonce1, proof: await ann.sign(`renew:${ann.accountId}:${nonce1}`) };
    const renewed = await post(`${api()}/api/recovery/renew`, renewal);
    expect(renewed.status).toBe(200);
    const code2 = renewed.json.recoveryCode as string;
    expect(code2).not.toBe(ann.recoveryCode);
    // THE REVIEWER'S REPLAY: the same request again, a second and a half later, from another address: REFUSED (it
    // was answered 200 with a second code, and that code bound a stranger's key to the account).
    await sleep(1500);
    const replay = await post(`${api()}/api/recovery/renew`, renewal, { 'x-real-ip': '10.9.8.7' });
    expect(replay).toMatchObject({ status: 401, json: { error: expect.stringMatching(/used already or has lapsed/) } });
    // The sentence of before (no nonce), a nonce the server never handed out, and another account's sentence: refused.
    expect((await post(`${api()}/api/recovery/renew`, { accountId: ann.accountId, proof: await ann.sign(`renew:${ann.accountId}`) })).status).toBe(400);
    expect((await post(`${api()}/api/recovery/renew`, { accountId: ann.accountId, nonce: 'bm90LW9mLXRoaXMtc2VydmVy', proof: await ann.sign(`renew:${ann.accountId}:bm90LW9mLXRoaXMtc2VydmVy`) })).status).toBe(401);
    const nonce2 = await challenge();
    expect((await post(`${api()}/api/recovery/renew`, { accountId: ann.accountId, nonce: nonce2, proof: await ann.sign(`renew:someone-else:${nonce2}`) })).status).toBe(401);
    // (A nonce is spent by a proof that did not verify too.)
    expect((await post(`${api()}/api/recovery/renew`, { accountId: ann.accountId, nonce: nonce2, proof: await ann.sign(`renew:${ann.accountId}:${nonce2}`) })).status).toBe(401);
    const device2 = await newKey();
    expect((await post(`${api()}/api/recover`, { code: ann.recoveryCode, publicKey: device2.publicKey })).status).toBe(401);
    // Recover on a new device, typed as people type: the account, a third code, and the second is dead.
    const recovered = await post(`${api()}/api/recover`, { code: code2.toLowerCase().replace(/-/g, ' '), publicKey: device2.publicKey });
    expect(recovered.status).toBe(200);
    expect(recovered.json).toMatchObject({ accountId: ann.accountId, callsign: ann.callsign });
    expect(recovered.json.recoveryCode).not.toBe(code2);
    expect((await post(`${api()}/api/recover`, { code: code2, publicKey: (await newKey()).publicKey })).status).toBe(401);
    // THE GATEWAY'S CHALLENGE AND THE API'S ACCOUNT ARE ONE ACCOUNT: the recovered device key opens a session of it.
    const ann2 = WireClient.of(ann.accountId, ann.callsign, device2.pair.privateKey, health.buildId, defsHash);
    ann2.connect();
    await ann2.untilOnline(15_000);
    expect(ann2.token).not.toBeNull();
    // Rename: once; the second inside thirty days is refused with its wait; a taken callsign is refused.
    const bob = await WireClient.create(`bob${tag}`, health.buildId, defsHash);
    const rename = async (callsign: string, signedCallsign: string): Promise<Awaited<ReturnType<typeof post>>> => {
      const nonce = await challenge();
      return post(`${api()}/api/account/rename`, { accountId: ann.accountId, callsign, nonce, proof: await ann.sign(`rename:${ann.accountId}:${signedCallsign}:${nonce}`) });
    };
    const taken = await rename(bob.callsign, bob.callsign);
    expect(taken.status).toBe(409);
    const renamed = await rename(`anna${tag}`, `ANNA${tag}`);
    expect(renamed).toMatchObject({ status: 200, json: { callsign: `ANNA${tag}` } });
    const again = await rename(`annb${tag}`, `ANNB${tag}`);
    expect(again.status).toBe(429);
    expect(again.retryAfterS).toBeGreaterThan(29 * 86_400);
    expect(again.json.retryAfterS).toBe(again.retryAfterS);
    // Delete: the account is gone, its callsign is free, and no key of it opens a session.
    ann2.stop();
    const nonce3 = await challenge();
    expect((await post(`${api()}/api/account/delete`, { accountId: bob.accountId, nonce: nonce3, proof: await ann.sign(`delete:${bob.accountId}:${nonce3}`) })).status).toBe(401);
    const nonce4 = await challenge();
    const deletion = { accountId: ann.accountId, nonce: nonce4, proof: await ann.sign(`delete:${ann.accountId}:${nonce4}`) };
    expect(await post(`${api()}/api/account/delete`, deletion)).toMatchObject({ status: 200, json: { deleted: true } });
    expect((await post(`${api()}/api/account/delete`, deletion)).status).toBe(401);
    const gone = WireClient.of(ann.accountId, ann.callsign, device2.pair.privateKey, health.buildId, defsHash);
    gone.connect();
    await until('the deleted account refused', () => gone.refusal !== null, 15_000, 50);
    expect(gone.refusal!.reason).toBe('auth');
    gone.stop();
    expect((await post(`${api()}/api/account`, { callsign: `anna${tag}`, publicKey: (await newKey()).publicKey })).status).toBe(201);

    // ------------------------------------------------------------------ the operator's routes (the switch is on here)
    expect((await get(`${api()}/metrics`)).status).toBe(404);
    expect((await get(`${api()}/ops`)).status).toBe(404);
    const bulk = await post(`${api()}/ops/accounts`, { accounts: await Promise.all([0, 1, 2].map(async (k) => ({ callsign: `bulk${k}x${tag}`, publicKey: (await newKey()).publicKey }))) }, { 'x-ops-token': token() });
    expect(bulk.status).toBe(200);
    expect((bulk.json.accounts as { accountId?: string }[]).filter((a) => a.accountId)).toHaveLength(3);
    const metrics = Buffer.from((await get(`${api()}/metrics`, { 'x-ops-token': token() })).bytes).toString('utf8');
    expect(metrics).toContain('fto_state{state="active"} 1');
    expect(metrics).toMatch(/fto_cost_usd\{line="total",span="projected"\} [0-9.e+-]+/);
    expect(metrics).toMatch(/fto_trigger_threshold\{name="main_thread_utilisation"\} 0\.5/);
    const page = Buffer.from((await get(`${api()}/ops`, { 'x-ops-token': token() })).bytes).toString('utf8');
    expect(page).toContain('WHAT THIS PAGE CANNOT SEE');
    for (const line of first.cannotSee) expect(page).toContain(line);
    expect(first.triggers.map((t) => t.name)).toEqual(expect.arrayContaining(['main_thread_utilisation', 'shard_busy', 'players_against_cap', 'publisher_stretched_s', 'passive_fill', 'database_bytes', 'projected_usd_plus_fee', 'egress_documents_today', 'egress_api_today']));
    for (const t of first.triggers) expect(typeof t.threshold).toBe('number');
    report.accounts = (await more()).accounts;

    // ------------------------------------------------------------------ a pilot under thrust
    const pilot = await WireClient.create(`pilot${tag}`, health.buildId, defsHash);
    pilot.connect();
    await pilot.untilOnline(15_000);
    const seat = await pilot.spawn({ vehicleId: scenario.vehicle, site: scenario.site, pad: scenario.pad!, slot: { kind: 'live' }, name: 'Pub 1' });
    expect(seat.ok, seat.ok ? '' : seat.reason).toBe(true);
    const start = Math.ceil((pilot.tickNow()! + 40 * TICKS_PER_SECOND) / 4) * 4;
    const reference = await recordScript(start, SCRIPT_S);
    expect(pilot.tickNow()!, 'the reference flight took longer than the start was set ahead').toBeLessThan(start - 2 * TICKS_PER_SECOND);
    const player = new ScriptPlayer(pilot, reference.script, start);
    const firstSeq = pilot.nextInputSeq();
    let playing = true;
    // The pilot's frames as they arrive: how many, and the longest time without one.
    const frames = { n: 0, last: performance.now(), gapMs: 0, tick: -1 };
    const pump = setInterval(() => {
      if (playing) player.play(SCRIPT_S * TICKS_PER_SECOND);
      if (pilot.frameTick !== frames.tick) {
        frames.tick = pilot.frameTick;
        frames.n++;
        frames.gapMs = Math.max(frames.gapMs, performance.now() - frames.last);
        frames.last = performance.now();
      }
    }, 5);
    const window = async (seconds: number): Promise<{ framesPerS: number; longestGapMs: number }> => {
      frames.n = 0;
      frames.gapMs = 0;
      frames.last = performance.now();
      await sleep(seconds * 1000);
      return { framesPerS: frames.n / seconds, longestGapMs: Math.round(frames.gapMs) };
    };
    let stopReaders = false;
    try {
      await until('the pilot at T+8 s', () => player.at(8 * TICKS_PER_SECOND), 120_000, 20);
      const before = await more();
      const baseline = await window(12);
      report.baseline = baseline;

      // ---------------------------------------------------------------- 500 polling menu readers
      const seconds: { requests: number; ok: number; busy: number; poll: number[] }[] = Array.from({ length: POLL_S + 40 }, () => ({ requests: 0, ok: 0, busy: 0, poll: [] }));
      const t0 = performance.now();
      const slot = (): { requests: number; ok: number; busy: number; poll: number[] } => seconds[Math.min(seconds.length - 1, Math.floor((performance.now() - t0) / 1000))]!;
      let seed = 987654321;
      const random = (): number => ((seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff), seed / 0x80000000);
      const reader = async (i: number): Promise<void> => {
        await sleep(random() * 4000);
        while (!stopReaders) {
          let wait = 4;
          const s = slot();
          s.requests++;
          try {
            const r = await get(`${pub()}/live.json`, { 'x-real-ip': `10.50.${i >> 8}.${i & 255}` });
            if (r.status === 200) {
              s.ok++;
              wait = (r.json as LiveDocument).pollAfterS;
              s.poll.push(wait);
            } else {
              s.busy++;
              wait = r.retryAfterS ?? 4;
            }
          } catch {
            s.busy++;
          }
          // (As the client's poller: the document's interval with a quarter of jitter; stopped in steps so that the suite ends.)
          const until = performance.now() + wait * 1000 * (1 + 0.25 * (2 * random() - 1));
          while (!stopReaders && performance.now() < until) await sleep(Math.min(250, until - performance.now()));
        }
      };
      const all = Promise.all(Array.from({ length: READERS }, (_, i) => reader(i)));
      await sleep((POLL_S - 40) * 1000);
      // A PLAYER IN FLIGHT asks for the census of its sphere with its session token: served, outside the anonymous budget.
      const mid = await more();
      const body = Object.keys(((await get(`${pub()}/live.json`, { authorization: `Bearer ${pilot.token}` })).json as LiveDocument).summary.byBody)[0]!;
      const census = await get(`${pub()}/census/${encodeURIComponent(body)}`, { authorization: `Bearer ${pilot.token}` });
      expect(census.status).toBe(200);
      const snapshot = decodeDocument(census.bytes);
      expect(snapshot.ok && snapshot.document.type === 'censusSnapshot' && snapshot.document.entries.some((e) => e.vesselId === (seat.ok ? seat.vesselId : ''))).toBe(true);
      const seq = snapshot.ok ? snapshot.document.seq : 0;
      const delta = decodeDocument((await get(`${pub()}/census/${encodeURIComponent(body)}?since=${seq}`, { authorization: `Bearer ${pilot.token}` })).bytes);
      expect(delta.ok && (delta.document.type === 'censusDelta' || delta.document.type === 'censusSnapshot')).toBe(true);
      const loaded = await window(40);
      report.underLoad = loaded;
      const after = await more();
      stopReaders = true;
      await all;

      const firstSeconds = seconds.slice(1, 4);
      const settled = seconds.slice(POLL_S - 30, POLL_S);
      const polls = settled.flatMap((s) => s.poll);
      report.readers = {
        readers: READERS,
        seconds: POLL_S,
        requestsPerSFirst: Math.round(mean(firstSeconds.map((s) => s.requests))),
        requestsPerSSettled: Math.round(mean(settled.map((s) => s.requests)) * 10) / 10,
        peakRequestsInASecondSettled: Math.max(...settled.map((s) => s.requests)),
        pollAfterSSettled: { mean: Math.round(mean(polls) * 10) / 10, min: Math.min(...polls), max: Math.max(...polls) },
        refused: seconds.reduce((n, s) => n + s.busy, 0),
        publisher: { readersEstimated: Math.round(after.publisher.readers), builds: after.publisher.builds - before.publisher.builds, served: after.publisher.served - before.publisher.served, stretchedForS: Math.round(after.publisher.stretchedForS), bytesAnonymous: after.publisher.bytesAnonymous - before.publisher.bytesAnonymous },
        bytesPerDocument: Math.round((after.publisher.bytesAnonymous - before.publisher.bytesAnonymous) / Math.max(1, after.publisher.served - before.publisher.served)),
      };
      write();
      // At 4 s five hundred readers are two and a half times the budget; `pollAfterS` STRETCHES and brings them back inside it.
      expect(mean(firstSeconds.map((s) => s.requests))).toBeGreaterThan(80);
      expect(mean(polls)).toBeGreaterThanOrEqual(8);
      expect(mean(polls)).toBeLessThanOrEqual(15);
      expect(mean(settled.map((s) => s.requests))).toBeLessThanOrEqual(60);
      // Nobody who obeys is refused; a document a second at most whatever asks.
      expect(seconds.reduce((n, s) => n + s.busy, 0)).toBe(0);
      expect(after.publisher.builds - before.publisher.builds).toBeLessThanOrEqual(POLL_S + 45);
      expect(after.publisher.readers).toBeGreaterThan(READERS * 0.8);
      expect(after.publisher.readers).toBeLessThan(READERS * 1.25);
      expect(after.publisher.stretchedForS).toBeGreaterThan(30);
      // The session's requests were served outside the anonymous budget.
      expect(after.publisher.servedSession).toBeGreaterThanOrEqual(3);
      expect(mid.budgets.find((b) => b.route === 'documents')!.usedBytes).toBeLessThan(documents.budgetBytes / 2);
      // SOCKET TRAFFIC UNAFFECTED: the pilot's frames arrive as before, and every lever sample sent so far is acknowledged or told dropped.
      expect(loaded.framesPerS).toBeGreaterThanOrEqual(baseline.framesPerS * 0.9);
      expect(loaded.longestGapMs).toBeLessThanOrEqual(Math.max(250, baseline.longestGapMs * 3));
      const upTo = pilot.nextInputSeq();
      await until('every lever sample answered', () => pilot.silent(firstSeq, upTo).length === 0, 10_000, 50);
      expect(pilot.connects).toBe(1);

      // ---------------------------------------------------------------- beyond four times the request budget
      await sleep(1100);
      const burst = await Promise.all(Array.from({ length: 400 }, (_, i) => get(`${pub()}/live.json`, { 'x-real-ip': `10.60.${i >> 8}.${i & 255}` })));
      const refused = burst.filter((r) => r.status === 429);
      const flying = await get(`${pub()}/live.json`, { authorization: `Bearer ${pilot.token}` });
      report.burst = { asked: burst.length, served: burst.filter((r) => r.status === 200).length, refused: refused.length, retryAfterS: refused[0]?.retryAfterS ?? null };
      expect(refused.length).toBeGreaterThan(50);
      expect(burst.filter((r) => r.status === 200).length).toBeGreaterThanOrEqual(150);
      expect(refused[0]!.retryAfterS).toBeGreaterThanOrEqual(4);
      expect(refused[0]!.json).toMatchObject({ error: expect.stringContaining('The lobby is busy'), retryAfterS: refused[0]!.retryAfterS });
      expect(flying.status).toBe(200);

      // ---------------------------------------------------------------- one live session's token past its own rate
      // THE REVIEWER'S CASE (review 1, finding 9): the pilot's token on 400 requests a second for three seconds, a new
      // address every request: it was 200 every time (2,425 of 2,425). Now the token's own rate holds: its burst and
      // five a second are served, the rest are 429 with a second to wait, and a second later the pilot is served again.
      await sleep(1100);
      const withToken: number[] = [];
      for (let s = 0; s < 3; s++) {
        const t = performance.now();
        const batch = await Promise.all(Array.from({ length: 400 }, (_, i) => get(`${pub()}/live.json`, { authorization: `Bearer ${pilot.token}`, 'x-real-ip': `10.65.${s}.${i & 255}` })));
        for (const r of batch) withToken.push(r.status);
        const last = batch.find((r) => r.status === 429);
        if (last) expect(last).toMatchObject({ retryAfterS: 1, json: { error: 'Too many requests at once: trying again in a second' } });
        await sleep(Math.max(0, 1000 - (performance.now() - t)));
      }
      const tokenServed = withToken.filter((s) => s === 200).length;
      expect(withToken.filter((s) => s === 200).length + withToken.filter((s) => s === 429).length).toBe(1200);
      expect(tokenServed, 'requests served to one token in three seconds').toBeLessThanOrEqual(20 + 5 * 4);
      expect(tokenServed).toBeGreaterThanOrEqual(20);
      await sleep(1500);
      expect((await get(`${pub()}/live.json`, { authorization: `Bearer ${pilot.token}` })).status).toBe(200);
      report.token = { asked: 1200, served: tokenServed, refused: 1200 - tokenServed, burst: 20, perS: 5 };

      // ---------------------------------------------------------------- one address past its share of the day
      await sleep(1100);
      const plainly = { 'accept-encoding': 'identity' };
      let one: Got = await get(`${pub()}/live.json`, { ...plainly, 'x-real-ip': '10.70.0.1' });
      let asked = 1;
      while (one.status === 200 && asked < 400) {
        // (Inside the rate of one address: it is the bytes that run out.)
        await sleep(105);
        one = await get(`${pub()}/live.json`, { ...plainly, 'x-real-ip': '10.70.0.1' });
        asked++;
      }
      expect(one.status).toBe(429);
      expect((one.json as { error: string }).error).toContain('Your network address has been sent all it may be in a day');
      expect((await get(`${pub()}/live.json`, { 'x-real-ip': '10.70.0.2' })).status).toBe(200);

      // ---------------------------------------------------------------- the day's byte budget spent
      let spent: Got | null = null;
      let n = 0;
      const tSpend = performance.now();
      while (!spent && n < 20_000) {
        // (Twenty requests of one address at a time, well inside its share, its rate and the request budget's refusal.)
        const batch = await Promise.all(Array.from({ length: 20 }, () => get(`${pub()}/live.json`, { ...plainly, 'x-real-ip': `10.80.${(n / 20) >> 8}.${(n / 20) & 255}` })));
        n += 20;
        spent = batch.find((r) => r.status === 429 && String((r.json as { error?: string } | null)?.error).includes('The game has sent out all it may in a day')) ?? null;
        await sleep(110);
      }
      expect(spent, `the day's budget of ${documents.budgetBytes} bytes was not spent by ${n} requests`).not.toBeNull();
      expect(spent!.retryAfterS).toBeGreaterThan(0);
      expect(spent!.retryAfterS).toBeLessThanOrEqual(3600);
      const atEnd = await more();
      const used = atEnd.budgets.find((b) => b.route === 'documents')!;
      expect(used.usedBytes).toBeGreaterThanOrEqual(documents.budgetBytes);
      expect(used.refused).toBeGreaterThan(0);
      expect(atEnd.triggers.find((t) => t.name === 'egress_documents_today')).toMatchObject({ met: true });
      expect((await get(`${pub()}/live.json`, { 'x-real-ip': '10.90.0.1' })).status).toBe(429);
      expect((await get(`${pub()}/status.json`, { 'x-real-ip': '10.90.0.1' })).status, 'a page cannot start without it').toBe(200);
      // A PLAYER IN FLIGHT STILL HAS ITS DOCUMENTS, told to come back as seldom as the publisher may.
      const still = await get(`${pub()}/live.json`, { authorization: `Bearer ${pilot.token}` });
      expect(still.status).toBe(200);
      expect((still.json as LiveDocument).pollAfterS).toBe(30);
      expect((await get(`${pub()}/census/${encodeURIComponent(body)}`, { authorization: `Bearer ${pilot.token}` })).status).toBe(200);
      report.budget = { bytesPerDay: documents.budgetBytes, usedBytes: used.usedBytes, requestsToSpendTheRest: n, secondsToSpend: Math.round((performance.now() - tSpend) / 100) / 10, refusedToday: used.refused, retryAfterS: spent!.retryAfterS };
      write();

      // ---------------------------------------------------------------- usage_hour, in the normal batch
      const c = new pg.Client({ connectionString: stackState().postgres.url });
      await c.connect();
      let rows: { service: string; seconds: number; gb_seconds: number; vcpu_seconds: number; egress_bytes: Record<string, number> }[] = [];
      let changeSeq = 0n;
      let u1 = await more();
      try {
        // (The hour's totals are written at most every thirty seconds: the row that holds the bytes just spent is the next one.)
        await until('the usage row that holds the spent budget', async () => {
          rows = (await c.query('select service, seconds, gb_seconds, vcpu_seconds, egress_bytes from lobby.usage_hour order by hour')).rows;
          return rows.reduce((n2, r) => n2 + (r.egress_bytes.documents ?? 0), 0) >= documents.budgetBytes * 0.95;
        }, 60_000, 1000);
        u1 = await more();
        changeSeq = BigInt((await c.query<{ value: string }>(`select value from lobby.meta where key = 'change_seq'`)).rows[0]!.value);
      } finally {
        await c.end();
      }
      expect(rows.length).toBeGreaterThanOrEqual(1);
      expect(rows.every((r) => r.service === 'game' && r.seconds > 0 && r.gb_seconds > 0 && r.vcpu_seconds > 0)).toBe(true);
      expect(rows.reduce((n2, r) => n2 + (r.egress_bytes.documents ?? 0), 0)).toBeGreaterThan(documents.budgetBytes / 2);
      expect(rows.reduce((n2, r) => n2 + (r.egress_bytes.sockets ?? 0), 0)).toBeGreaterThan(0);
      expect(u1.cost.total).toBeGreaterThan(0);
      expect(u1.memory.billedSource).toBe('rss');
      report.usage = { rows: rows.length, month: u1.usage.month, cost: u1.cost, billedSource: u1.memory.billedSource, changeSeq: changeSeq.toString() };

      // ---------------------------------------------------------------- read back at a start: neither the month nor the spent budget is reset
      playing = false;
      pilot.stop();
      expect((await control('stop', 'game')).ok).toBe(true);
      expect((await control('start', 'game')).ok).toBe(true);
      await until('the new game process active', async () => {
        try {
          const o = await ops();
          return o.state === 'active' && o.instance !== (first as unknown as { instance: string }).instance;
        } catch {
          return false;
        }
      }, 90_000, 200);
      const u2 = await more();
      expect(u2.usage.rows.restored).toBeGreaterThanOrEqual(1);
      expect(u2.usage.month.seconds).toBeGreaterThanOrEqual(u1.usage.month.seconds);
      expect(u2.usage.month.vcpuSeconds).toBeGreaterThanOrEqual(u1.usage.month.vcpuSeconds);
      expect(u2.usage.month.egressBytes.documents).toBeGreaterThanOrEqual(u1.usage.month.egressBytes.documents! * 0.99);
      expect(u2.budgets.find((b) => b.route === 'documents')!.usedBytes).toBeGreaterThanOrEqual(documents.budgetBytes);
      expect((await get(`${pub()}/live.json`, { 'x-real-ip': '10.90.0.2' })).status).toBe(429);
      report.afterRestart = { restoredRows: u2.usage.rows.restored, monthSeconds: [u1.usage.month.seconds, u2.usage.month.seconds], documentsUsedBytes: u2.budgets.find((b) => b.route === 'documents')!.usedBytes };
      write();
    } finally {
      stopReaders = true;
      clearInterval(pump);
      pilot.stop();
    }
  }, 900_000);
});

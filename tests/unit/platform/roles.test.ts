/**
 * The static roles in process (no stack needed): the egress meter, the shell's routes and budgets against the
 * bucket stand-in, the mirror in both modes, the dump role's decisions and retention, the role manifest.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startBucketStandIn, type StandIn } from '../../../deploy/local/bucketStandIn';
import { decide, dumpKey, intervalHours, parseDumpKey, retention, type DumpObject } from '../../../deploy/roles/dump';
import { bucketFromEnv, s3For } from '../../../deploy/packs/bucket';
import { EgressMeter, shellBudgetsFromEnv, variableOf } from '../../../deploy/roles/egress';
import { productionLocale } from '../../../deploy/roles/cluster';
import { admitPublic, HEALTHCHECK_HOST, PUBLIC_RESERVE_BYTES } from '../../../deploy/roles/http';
import { createLogger } from '../../../deploy/roles/log';
import { parseRoles } from '../../../deploy/roles/manifest';
import { createMirrorHandler } from '../../../deploy/roles/packs';
import shellRole, { HASHED_ASSET } from '../../../deploy/roles/shell';
import type { RoleContext, RouteHandler } from '../../../deploy/roles/types';
import { settingsFromEnv } from '../../../server/config';
import { encodeBootPack } from '../../../src/terrain/packIndex';

const DAY = 86_400_000;
const S2 = 2 * 1024 * 1024;
// THESE CASES PLAY THE PLATFORM's EDGE ON LOOPBACK: an address they mean by `X-Forwarded-For` is believed from a trusted proxy only (server/address.ts `requestAddress`, read once at the file's first request).
process.env['TRUSTED_PROXIES'] = '127.0.0.1';

describe('the egress meter', () => {
  it('stops a route at its budget and resets at 00:00 UTC', () => {
    let t = Date.UTC(2026, 10, 12, 23, 59, 0);
    const m = new EgressMeter({ budgets: { mirror: 1000 }, now: () => t });
    expect(m.open('mirror')).toBe(true);
    m.record('mirror', 999);
    expect(m.open('mirror')).toBe(true);
    m.record('mirror', 1);
    expect(m.open('mirror')).toBe(false);
    expect(m.secondsToReset()).toBe(60);
    t += 60_000;
    expect(m.open('mirror')).toBe(true);
    expect(m.snapshot().routes.mirror!.used).toBe(0);
  });

  it('admission reserves the length first: however many responses are admitted at once, the budget holds', () => {
    const m = new EgressMeter({ budgets: { mirror: 1000 }, now: () => Date.UTC(2026, 10, 12, 10, 0, 0) });
    // 100 admissions before any byte is sent (all in flight at once): only what fits is admitted.
    const admitted = Array.from({ length: 100 }, () => m.admit('mirror', 300, 'a')).filter((x) => x !== null);
    expect(admitted.length).toBe(3);
    expect(m.snapshot().routes.mirror!.used).toBe(900);
    expect(m.lastRefusal).toBe('budget');
    expect(m.snapshot().routes.mirror!.refused).toBe(97);
    // An aborted response gives back what it did not send; one that sent more than reserved is charged in full.
    admitted[0]!.settle(100);
    expect(m.snapshot().routes.mirror!.used).toBe(700);
    admitted[0]!.settle(0); // once only
    expect(m.snapshot().routes.mirror!.used).toBe(700);
    expect(m.admit('mirror', 300, 'b')).not.toBeNull();
    admitted[1]!.settle(350);
    expect(m.snapshot().routes.mirror!.used).toBe(1050);
    expect(m.admit('mirror', 1, 'c')).toBeNull();
  });

  it('caps the responses in flight per process and per address; a settled response frees its slot', () => {
    const m = new EgressMeter({ budgets: {}, streams: { mirror: { total: 3, perAddress: 2 } } });
    const a1 = m.admit('mirror', 1, 'a');
    const a2 = m.admit('mirror', 1, 'a');
    expect(m.admit('mirror', 1, 'a')).toBeNull();
    expect(m.lastRefusal).toBe('streams');
    const b1 = m.admit('mirror', 1, 'b');
    expect(b1).not.toBeNull();
    expect(m.admit('mirror', 1, 'c')).toBeNull(); // 3 in the process
    expect(m.inFlight('mirror')).toBe(3);
    a1!.settle(1);
    expect(m.admit('mirror', 1, 'c')).not.toBeNull();
    expect(m.admit('mirror', 1, 'a')).toBeNull(); // b1, a2 and c: the process is full
    a2!.settle(1);
    expect(m.admit('mirror', 1, 'a')).not.toBeNull();
    expect(m.inFlight('mirror')).toBe(3);
  });

  it('AN ADDRESS HAS ITS SHARE OF A DAY and no more, whatever it asks for at once; it opens again at 00:00 UTC', () => {
    let t = Date.UTC(2026, 10, 12, 10, 0, 0);
    const m = new EgressMeter({ budgets: { client: 1000 }, perAddress: { client: 300 }, now: () => t });
    const first = m.admit('client', 200, 'a')!;
    expect(m.admit('client', 200, 'a')).toBeNull();
    expect(m.lastRefusal).toBe('address');
    expect(m.refusal()).toEqual({ text: 'Your network address has been sent all it may be in a day. This opens again at 00:00 UTC, in 14 h.', retryAfterS: 14 * 3600 });
    expect(m.admit('client', 200, 'b')).not.toBeNull();
    // An answer that was broken off gives back what it did not send.
    first.settle(50);
    expect(m.admit('client', 200, 'a')).not.toBeNull();
    t += 13 * 3_600_000;
    expect(m.admit('client', 200, 'a')).toBeNull();
    t += 3_600_000;
    expect(m.admit('client', 200, 'a')).not.toBeNull();
  });

  it('WITH THE SHIPPED LIMITS one address cannot shut the page, its files or the mirror for others; a household of eight that comes five times on a day of updates gets in', () => {
    const at = { now: () => Date.UTC(2026, 11, 22, 10, 0, 0) };
    for (const [route, bytes] of [['client', 7.3e6], ['mirror', 2 * 1024 * 1024], ['public', PUBLIC_RESERVE_BYTES]] as const) {
      const m = new EgressMeter({ ...shellBudgetsFromEnv({}), ...at });
      let served = 0;
      for (let n = 0; n < 100_000; n++) {
        const a = m.admit(route, bytes, 'greedy');
        a?.settle(bytes);
        if (a) served++;
      }
      expect(served, route).toBeGreaterThan(0);
      expect(m.admit(route, bytes, 'somebody else'), route).not.toBeNull();
    }
    // The whole build (175 MB) each, then four more visits after deploys that changed the program (7.5 MB), and the page each time.
    const m = new EgressMeter({ ...shellBudgetsFromEnv({}), ...at });
    const take = (route: string, bytes: number): void => {
      for (let left = bytes; left > 0; left -= 1e6) {
        const a = m.admit(route, Math.min(left, 1e6), 'home');
        expect(a, `${route} after ${bytes - left} bytes`).not.toBeNull();
        a!.settle(Math.min(left, 1e6));
      }
    };
    for (let player = 0; player < 8; player++) {
      for (let visit = 0; visit < 5; visit++) {
        take('client', visit === 0 ? 175e6 : 7.5e6);
        take('public', 30e3);
      }
    }
  });

  it('A HUNDRED ADDRESSES THAT TAKE ALL THEY ARE GIVEN DO NOT SHUT THE PAGE for the others', () => {
    const m = new EgressMeter({ ...shellBudgetsFromEnv({}), now: () => Date.UTC(2026, 11, 22, 10, 0, 0) });
    const load = (address: string): boolean => {
      const a = m.admit('public', PUBLIC_RESERVE_BYTES, address);
      a?.settle(30e3);
      return a !== null;
    };
    let script = Array.from({ length: 100 }, (_, i) => `203.0.113.${i}`);
    while (script.length > 0) script = script.filter(load);
    for (let n = 0; n < 8 * 5; n++) expect(load('home')).toBe(true);
  });

  it('THE OPERATOR IS TOLD ONCE A DAY for each limit that turns players away, and which variable sets it', () => {
    let t = Date.UTC(2026, 10, 12, 10, 0, 0);
    const told: string[] = [];
    const m = new EgressMeter({ budgets: { client: 1000 }, perAddress: { client: 600 }, now: () => t, refusing: (route, limit, opensInS) => told.push(`${variableOf(route, limit)} ${opensInS}`) });
    m.admit('client', 600, 'a');
    for (let i = 0; i < 5; i++) m.admit('client', 100, 'a');
    m.admit('client', 400, 'b');
    for (let i = 0; i < 5; i++) m.admit('client', 100, 'c');
    expect(told).toEqual(['EGRESS_CLIENT_PER_ADDRESS_BYTES_PER_DAY 50400', 'EGRESS_CLIENT_BYTES_PER_DAY 50400']);
    t += DAY;
    m.admit('client', 1001, 'a');
    expect(told).toHaveLength(3);
    // The names are the variables that are read.
    for (const route of ['client', 'mirror', 'public']) {
      expect(shellBudgetsFromEnv({ [variableOf(route, 'budget')]: '7' }).budgets[route]).toBe(7);
      expect(shellBudgetsFromEnv({ [variableOf(route, 'address')]: '7' }).perAddress![route]).toBe(7);
    }
    expect(shellBudgetsFromEnv({ [variableOf('mirror', 'streams')]: '7' }).streams!.mirror!.total).toBe(7);
    expect(() => shellBudgetsFromEnv({ EGRESS_BOOT_BYTES_PER_DAY: 'lots' })).toThrow(/non-negative/);
  });

  it('all the daily limits together, spent in full for a month, stay inside what is left of 50 dollars beside five players', () => {
    const game = settingsFromEnv({ DATABASE_URL: 'postgres://x', LOBBY_EPOCH_TICK: '0' });
    const shell = Object.values(shellBudgetsFromEnv({}).budgets).reduce((a, b) => a + b, 0);
    const documents = [game.pub, game.api].reduce((a, b) => a + b.bytesPerDay + b.sessionBytesPerDay, 0);
    expect(((shell + documents) / 1e9) * 30 * game.prices.egressGb).toBeLessThanOrEqual(32);
  });
});

describe("the local cluster's refusal", () => {
  it('accepts only UTF8 with the built-in provider AND the C.UTF-8 locale (a built-in C cluster is refused)', () => {
    const f = { serverVersionNum: 180006, serverEncoding: 'UTF8', localeProvider: 'builtin', locale: 'C.UTF-8' };
    expect(productionLocale(f)).toBe(true);
    expect(productionLocale({ ...f, locale: 'C' })).toBe(false);
    expect(productionLocale({ ...f, localeProvider: 'libc' })).toBe(false);
    expect(productionLocale({ ...f, serverEncoding: 'SQL_ASCII' })).toBe(false);
    expect(productionLocale({ ...f, locale: null })).toBe(false);
  });
});

describe('the role manifest', () => {
  it('names every role and maps numbered shards to sim', () => {
    expect(parseRoles('shell, game')).toEqual([
      { name: 'shell', role: 'shell' },
      { name: 'game', role: 'game' },
    ]);
    expect(() => parseRoles('nope')).toThrow(/unknown role/);
    expect(() => parseRoles('')).toThrow(/ROLES is empty/);
  });
});

describe('the dump role', () => {
  const at = (iso: string): number => Date.parse(iso);
  const d = (iso: string, marker = '1', bytes = 1000): DumpObject => ({ key: dumpKey(at(iso), marker), at: at(iso), marker, bytes });

  it('names dumps by UTC time and change marker', () => {
    const k = dumpKey(at('2026-11-12T09:00:00Z'), '42');
    expect(k).toBe('dumps/20261112T090000Z-42.dump');
    expect(parseDumpKey(k, 5)).toEqual({ key: k, at: at('2026-11-12T09:00:00Z'), marker: '42', bytes: 5 });
    expect(parseDumpKey('packs/x', 5)).toBeNull();
  });

  it('skips when change_seq has not moved, keeps the interval and the daily upload budget', () => {
    const now = at('2026-11-12T12:00:00Z');
    expect(decide('5', [], now, 1.5e9).run).toBe(true);
    expect(decide('5', [d('2026-11-12T11:00:00Z', '5')], now, 1.5e9)).toMatchObject({ run: false });
    expect(decide('6', [d('2026-11-12T11:00:00Z', '5')], now, 1.5e9)).toMatchObject({ run: true });
    // 100 MB dumps: 24 a day would be 2.4 GB, so every 2 hours.
    expect(intervalHours(100e6, 1.5e9)).toBe(2);
    expect(intervalHours(20e6, 1.5e9)).toBe(1);
    expect(intervalHours(200e6, 1.5e9)).toBe(4);
    expect(decide('6', [d('2026-11-12T11:00:00Z', '5', 100e6)], now, 1.5e9)).toMatchObject({ run: false });
    expect(decide('6', [d('2026-11-12T10:00:00Z', '5', 100e6)], now, 1.5e9)).toMatchObject({ run: true });
    expect(decide(null, [d('2026-11-12T10:00:00Z', 'none')], now, 1.5e9)).toMatchObject({ run: true });
  });

  it('keeps 24 hourly, 14 daily and 8 weekly dumps and removes the rest', () => {
    const now = at('2026-11-12T12:30:00Z');
    const all: DumpObject[] = [];
    for (let h = 0; h < 24 * 90; h++) all.push(d(new Date(now - h * 3600_000).toISOString().replace(/\.\d+Z$/, 'Z'), String(h)));
    const { keep, remove } = retention(all, now);
    expect(keep.length + remove.length).toBe(all.length);
    // the newest 24 are all kept
    for (const k of all.slice(0, 24)) expect(keep.map((x) => x.key)).toContain(k.key);
    // one per day for 14 days, one per week for 8 weeks: at most 24 + 14 + 8 kept
    expect(keep.length).toBeLessThanOrEqual(24 + 14 + 8);
    // the newest 24 already hold the newest dumps of today and yesterday, and the daily ones those of this week
    expect(keep.length).toBeGreaterThanOrEqual(24 + 12 + 5);
    const oldest = Math.min(...keep.map((k) => k.at));
    expect((now - oldest) / DAY).toBeGreaterThan(7 * 6); // the newest of the 8th ISO week back, counting this one
    expect((now - oldest) / DAY).toBeLessThan(7 * 8 + 1);
  });
});

describe('the shell role against the bucket stand-in', () => {
  let tmp: string;
  let standIn: StandIn;
  let server: http.Server;
  let base: string;
  let t = Date.UTC(2026, 10, 12, 20, 0, 0);
  let egress: EgressMeter;
  let boot: Uint8Array;
  let bootHash: string;
  let packHash: string;
  let pack: Buffer;
  let health: () => { ok: boolean };

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fto-shell-'));
    const packs = path.join(tmp, 'packs');
    fs.mkdirSync(path.join(packs, 'boot'), { recursive: true });
    fs.mkdirSync(path.join(packs, 'set'), { recursive: true });
    boot = encodeBootPack([{ entry: { set: 'earth', path: 'manifest.json', o: 0, n: 0 }, bytes: new TextEncoder().encode('{"x":1}') }]);
    bootHash = createHash('sha256').update(boot).digest('hex').slice(0, 32);
    fs.writeFileSync(path.join(packs, 'boot', `${bootHash}.pack`), boot);
    pack = Buffer.alloc(5 * 1024 * 1024 + 123);
    for (let i = 0; i < pack.length; i++) pack[i] = (i * 31) & 0xff;
    packHash = createHash('sha256').update(pack).digest('hex').slice(0, 32);
    fs.writeFileSync(path.join(packs, 'set', `${packHash}.pack`), pack);
    const client = path.join(tmp, 'client');
    fs.mkdirSync(path.join(client, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(client, 'index.html'), '<!doctype html><script type="module" src="/assets/main-AbCdEf12.js"></script>');
    fs.writeFileSync(path.join(client, 'assets', 'main-AbCdEf12.js'), 'x'.repeat(1000));
    fs.writeFileSync(path.join(client, 'assets', 'main-AbCdEf12.js.map'), '{"sources":["private"]}');
    fs.writeFileSync(path.join(client, '.build-complete.json'), '{"hash":"clientbuild0001"}');
    fs.writeFileSync(path.join(tmp, 'boot-manifest.json'), JSON.stringify({ hash: bootHash, bytes: boot.length }));
    standIn = await startBucketStandIn({ packsDir: packs, bucket: 'packs', accessKeyId: 'k', secretAccessKey: 's' });
    egress = new EgressMeter({ budgets: { client: 3000, boot: boot.length * 2, mirror: 6 * 1024 * 1024 }, now: () => t });
    const handlers: RouteHandler[] = [];
    const ctx: RoleContext = {
      name: 'shell',
      env: {
        STATIC_DIR: client,
        PACK_DIR: path.join(tmp, 'held'),
        BOOT_MANIFEST: path.join(tmp, 'boot-manifest.json'),
        PACKS_BUCKET: 'packs',
        PACKS_ENDPOINT: standIn.url,
        PACKS_REGION: 'us-east-1',
        PACKS_ACCESS_KEY_ID: 'k',
        PACKS_SECRET_ACCESS_KEY: 's',
        PACKS_PATH_STYLE: '1',
        MIRROR_MODE: 'ranges',
        ENDPOINT_GATE: 'https://gate-a.example,https://gate-b.example',
        ENDPOINT_API: 'https://api.example',
        ENDPOINT_PUB: 'https://pub.example',
      },
      log: createLogger({}, () => undefined),
      egress,
      build: { buildId: 'test', nodeImageDigest: null, bundleHash: null, commit: null },
      http: { add: (h) => handlers.push(h), port: 0 },
      services: { packList: null },
    };
    const h = await shellRole.start(ctx);
    health = () => h.health();
    server = http.createServer(async (req, res) => {
      for (const fn of handlers) if (await fn(req, res)) return;
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    for (let i = 0; i < 100 && !health().ok; i++) await new Promise((r) => setTimeout(r, 50));
  });

  afterAll(async () => {
    server?.close();
    await standIn?.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('passes its health check once the boot pack is loaded and verified', () => {
    expect(health().ok).toBe(true);
  });

  it('serves the endpoint document no-cache with the candidates in order', async () => {
    const r = await fetch(`${base}/endpoints.json`);
    expect(r.headers.get('cache-control')).toBe('no-cache');
    expect(await r.json()).toEqual({
      v: 1,
      build: 'clientbuild0001',
      gate: ['https://gate-a.example', 'https://gate-b.example'],
      api: ['https://api.example'],
      pub: ['https://pub.example'],
      bootPack: { url: `/pack/${bootHash}.pack`, hash: bootHash, bytes: boot.length },
    });
  });

  it('hashed assets are immutable, the page is asked for again by every browser, both cross-origin isolated', async () => {
    const i = await fetch(`${base}/`);
    expect(i.headers.get('cache-control')).toMatch(/max-age=0, must-revalidate/);
    expect(i.headers.get('cross-origin-embedder-policy')).toBe('require-corp');
    expect(HASHED_ASSET.test('/assets/main-AbCdEf12.js')).toBe(true);
    const a = await fetch(`${base}/assets/main-AbCdEf12.js`);
    expect(a.headers.get('cache-control')).toContain('immutable');
    expect(a.headers.get('cross-origin-opener-policy')).toBe('same-origin');
  });

  it('a query string on a hashed route gets 404 with no body', async () => {
    for (const p of [`/assets/main-AbCdEf12.js?v=1`, `/pack/${bootHash}.pack?x`, `/p/${packHash}?a=1`, `/p/${packHash}/${S2}/0?b`]) {
      const r = await fetch(`${base}${p}`);
      expect(r.status, p).toBe(404);
      expect((await r.arrayBuffer()).byteLength, p).toBe(0);
    }
  });

  it('the mirror serves ranges and 2 MiB slices of the bucket object', async () => {
    const r = await fetch(`${base}/p/${packHash}`, { headers: { Range: 'bytes=100-199' } });
    expect(r.status).toBe(206);
    expect(Buffer.from(await r.arrayBuffer()).equals(pack.subarray(100, 200))).toBe(true);
    const s = await fetch(`${base}/p/${packHash}/${S2}/2`);
    expect(s.status).toBe(200);
    expect(s.headers.get('cache-control')).toContain('immutable');
    expect(Buffer.from(await s.arrayBuffer()).equals(pack.subarray(4 * 1024 * 1024))).toBe(true);
    expect((await fetch(`${base}/p/${packHash}/${S2}/3`)).status).toBe(404);
  });

  it('never serves a source map (the private sources) unless the local stack asks', async () => {
    const r = await fetch(`${base}/assets/main-AbCdEf12.js.map`);
    expect(r.status).toBe(404);
    expect((await r.arrayBuffer()).byteLength).toBe(0);
  });

  it('each route stops at its budget and says so: the files of the page and the mirror 429, the boot pack a redirect to the bucket; all reset at 00:00 UTC', async () => {
    // client build: 3000 bytes a day, 1000 per request (one was sent by an earlier test)
    let last = 0;
    for (let i = 0; i < 3; i++) last = (await fetch(`${base}/assets/main-AbCdEf12.js`)).status;
    expect(last).toBe(429);
    const after = await fetch(`${base}/assets/main-AbCdEf12.js`);
    expect(await after.json()).toEqual({ error: 'The game has sent out all it may in a day. This opens again at 00:00 UTC, in 4 h.', retryAfterS: 4 * 3600 });
    expect(Number(after.headers.get('retry-after'))).toBe(4 * 3600);
    expect((await fetch(`${base}/`)).status).toBe(200); // the page itself still answers
    // boot pack: two copies a day, then a redirect to a presigned bucket URL
    expect((await fetch(`${base}/pack/${bootHash}.pack`)).status).toBe(200);
    expect((await fetch(`${base}/pack/${bootHash}.pack`)).status).toBe(200);
    const redirect = await fetch(`${base}/pack/${bootHash}.pack`, { redirect: 'manual' });
    expect(redirect.status).toBe(302);
    const loc = redirect.headers.get('location')!;
    expect(loc).toContain('X-Amz-Signature=');
    const viaBucket = await fetch(loc);
    expect(viaBucket.status).toBe(200);
    expect(createHash('sha256').update(new Uint8Array(await viaBucket.arrayBuffer())).digest('hex').slice(0, 32)).toBe(bootHash);
    // mirror: 6 MiB a day, 1 MiB of it sent by the test above; two 2 MiB slices pass, the third is refused
    // (its length is reserved at admission, before a byte is sent)
    const get = async (p: string): Promise<number> => {
      const r = await fetch(`${base}${p}`);
      await r.arrayBuffer();
      return r.status;
    };
    expect(await get(`/p/${packHash}/${S2}/0`)).toBe(200);
    expect(await get(`/p/${packHash}/${S2}/1`)).toBe(200);
    const refused = await fetch(`${base}/p/${packHash}/${S2}/2`);
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
    t = Date.UTC(2026, 10, 13, 0, 0, 1);
    expect((await fetch(`${base}/p/${packHash}/${S2}/2`)).status).toBe(200);
    expect((await fetch(`${base}/assets/main-AbCdEf12.js`)).status).toBe(200);
    expect((await fetch(`${base}/pack/${bootHash}.pack`)).status).toBe(200);
    const snap = egress.snapshot();
    expect(snap.day).toBe('2026-11-13');
  });
});

describe('the shell refuses to be healthy without the right boot pack', () => {
  it('a manifest naming bytes the bucket does not hold keeps the health check failing', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fto-shell-bad-'));
    const packs = path.join(tmp, 'packs');
    fs.mkdirSync(path.join(packs, 'boot'), { recursive: true });
    const real = encodeBootPack([]);
    const hash = createHash('sha256').update(real).digest('hex').slice(0, 32);
    fs.writeFileSync(path.join(packs, 'boot', `${hash}.pack`), real);
    const standIn = await startBucketStandIn({ packsDir: packs, bucket: 'packs', accessKeyId: 'k', secretAccessKey: 's' });
    const env = { PACKS_BUCKET: 'packs', PACKS_ENDPOINT: standIn.url, PACKS_REGION: 'us-east-1', PACKS_ACCESS_KEY_ID: 'k', PACKS_SECRET_ACCESS_KEY: 's', PACKS_PATH_STYLE: '1' };
    const cases = [
      { name: 'missing pack', manifest: { hash: 'f'.repeat(32), bytes: 10 } },
      { name: 'wrong size', manifest: { hash, bytes: real.length + 1 } },
    ];
    try {
      for (const c of cases) {
        fs.writeFileSync(path.join(tmp, 'm.json'), JSON.stringify(c.manifest));
        const h = await shellRole.start({
          name: 'shell',
          env: { ...env, BOOT_MANIFEST: path.join(tmp, 'm.json') },
          log: createLogger({}, () => undefined),
          egress: new EgressMeter({ budgets: {} }),
          build: { buildId: 'test', nodeImageDigest: null, bundleHash: null, commit: null },
          http: { add: () => undefined, port: 0 },
          services: { packList: null },
        });
        await new Promise((r) => setTimeout(r, 400));
        expect(h.health().ok, c.name).toBe(false);
        await h.drain('test', Date.now());
      }
    } finally {
      await standIn.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('the mirror handler: hard bounds', () => {
  let tmp: string;
  let standIn: StandIn;
  let packHash: string;
  let pack: Buffer;
  const S = 64 * 1024;

  /** A server of one mirror handler with its own meter. */
  async function mirrorServer(mode: 'slices' | 'ranges', egress: EgressMeter): Promise<{ base: string; close: () => void }> {
    const bucket = bucketFromEnv('PACKS', { PACKS_BUCKET: 'packs', PACKS_ENDPOINT: standIn.url, PACKS_REGION: 'us-east-1', PACKS_ACCESS_KEY_ID: 'k', PACKS_SECRET_ACCESS_KEY: 's', PACKS_PATH_STYLE: '1' })!;
    const h = createMirrorHandler({ client: s3For(bucket), bucket, mode, maxRangeBytes: 1024 * 1024, egress, log: createLogger({}, () => undefined) });
    const server = http.createServer(async (req, res) => {
      if (!(await h(req, res))) res.writeHead(404).end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => server.close() };
  }

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fto-mirror-'));
    fs.mkdirSync(path.join(tmp, 'set'), { recursive: true });
    pack = Buffer.alloc(80 * S + 77);
    for (let i = 0; i < pack.length; i++) pack[i] = (i * 13) & 0xff;
    packHash = createHash('sha256').update(pack).digest('hex').slice(0, 32);
    fs.writeFileSync(path.join(tmp, 'set', `${packHash}.pack`), pack);
    standIn = await startBucketStandIn({ packsDir: tmp, bucket: 'packs', accessKeyId: 'k', secretAccessKey: 's' });
  });

  afterAll(async () => {
    await standIn?.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('in slices mode an unsliced GET is 404 (with or without a Range), as is a slice size that is not a power of two from 64 KiB to 4 MiB', async () => {
    const m = await mirrorServer('slices', new EgressMeter({ budgets: {} }));
    try {
      expect((await fetch(`${m.base}/p/${packHash}`)).status).toBe(404);
      expect((await fetch(`${m.base}/p/${packHash}`, { headers: { Range: 'bytes=0-99' } })).status).toBe(404);
      for (const bad of [100_000, 32 * 1024, 8 * 1024 * 1024]) expect((await fetch(`${m.base}/p/${packHash}/${bad}/0`)).status, String(bad)).toBe(404);
      const r = await fetch(`${m.base}/p/${packHash}/${S}/80`);
      expect(r.status).toBe(200);
      expect(Buffer.from(await r.arrayBuffer()).equals(pack.subarray(80 * S))).toBe(true);
      expect((await fetch(`${m.base}/p/${packHash}/${S}/81`)).status).toBe(404); // past the end
    } finally {
      m.close();
    }
  });

  it('in ranges mode only a closed range of at most the largest range is served: open-ended, missing, suffix, multiple and oversized ranges are 416', async () => {
    const m = await mirrorServer('ranges', new EgressMeter({ budgets: {} }));
    try {
      for (const range of [undefined, 'bytes=0-', 'bytes=-500', `bytes=0-${1024 * 1024}`, 'bytes=0-99,200-299']) {
        const r = await fetch(`${m.base}/p/${packHash}`, range ? { headers: { Range: range } } : {});
        expect(r.status, String(range)).toBe(416);
      }
      const ok = await fetch(`${m.base}/p/${packHash}`, { headers: { Range: `bytes=10-${1024 * 1024 + 9}` } });
      expect(ok.status).toBe(206);
      expect(Buffer.from(await ok.arrayBuffer()).equals(pack.subarray(10, 1024 * 1024 + 10))).toBe(true);
    } finally {
      m.close();
    }
  });

  it('64 slice requests at once against a budget of 10 slices: exactly 10 are served, never a byte past the budget', async () => {
    const budget = 10 * S + 1000;
    const egress = new EgressMeter({ budgets: { mirror: budget } });
    const m = await mirrorServer('slices', egress);
    try {
      const results = await Promise.all(
        Array.from({ length: 64 }, async (_, i) => {
          const r = await fetch(`${m.base}/p/${packHash}/${S}/${i}`, { headers: { 'X-Forwarded-For': `10.0.0.${i}` } });
          return { status: r.status, bytes: (await r.arrayBuffer()).byteLength };
        }),
      );
      const served = results.filter((r) => r.status === 200);
      expect(served.length).toBe(10);
      expect(results.filter((r) => r.status === 429).length).toBe(54);
      const sent = served.reduce((a, r) => a + r.bytes, 0);
      expect(sent).toBe(10 * S);
      expect(sent).toBeLessThanOrEqual(budget);
      await new Promise((r) => setTimeout(r, 50)); // settled at close: the meter holds what was sent
      expect(egress.snapshot().routes.mirror!.used).toBe(10 * S);
      expect(egress.inFlight('mirror')).toBe(0);
    } finally {
      m.close();
    }
  });

  it('an address past its share of the day gets 429 until 00:00 UTC; another address does not', async () => {
    const egress = new EgressMeter({ budgets: {}, perAddress: { mirror: 3 * S }, now: () => Date.UTC(2026, 11, 22, 23, 0, 0) });
    const m = await mirrorServer('slices', egress);
    try {
      const get = async (n: number, a: string): Promise<Response> => {
        const r = await fetch(`${m.base}/p/${packHash}/${S}/${n}`, { headers: { 'X-Forwarded-For': a } });
        await r.arrayBuffer();
        return r;
      };
      for (let n = 0; n < 3; n++) expect((await get(n, '192.0.2.1')).status).toBe(200);
      const refused = await get(3, '192.0.2.1');
      expect(refused.status).toBe(429);
      expect(refused.headers.get('retry-after')).toBe('3600');
      expect((await get(3, '192.0.2.2')).status).toBe(200);
    } finally {
      m.close();
    }
  });
});

describe('the public budget of the program entry', () => {
  it('ONE ADDRESS THAT ASKS FOR THE PAGE IN A LOOP shuts it for itself alone, and is shown why and until when', async () => {
    const egress = new EgressMeter({ budgets: { public: 1e9 }, perAddress: { public: PUBLIC_RESERVE_BYTES * 2 }, now: () => Date.UTC(2026, 11, 22, 19, 0, 0) });
    const page = 'x'.repeat(50_000);
    const server = http.createServer((req, res) => {
      if (!admitPublic(egress, req, res, (req.url ?? '/').split('?')[0]!)) return;
      res.writeHead(200, { 'Content-Type': 'text/html' }).end(page);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const get = (p: string, a: string): Promise<Response> => fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${p}`, { headers: { 'X-Forwarded-For': a } });
    try {
      let last = await get('/', '192.0.2.1');
      for (let n = 0; n < 5 && last.status === 200; n++) {
        await last.text();
        await new Promise((r) => setTimeout(r, 20)); // settled at close
        last = await get('/', '192.0.2.1');
      }
      expect(last.status).toBe(429);
      expect(last.headers.get('content-type')).toContain('text/html');
      expect(await last.text()).toContain('Your network address has been sent all it may be in a day. This opens again at 00:00 UTC, in 5 h.');
      expect(await (await get('/endpoints.json', '192.0.2.1')).json()).toMatchObject({ error: expect.stringContaining('00:00 UTC'), retryAfterS: 5 * 3600 });
      expect((await get('/', '192.0.2.2')).status).toBe(200);
    } finally {
      server.close();
    }
  });

  it('meters every response no role meters itself: 429 past the budget, except to Railway health checks of /healthz', async () => {
    const egress = new EgressMeter({ budgets: { public: PUBLIC_RESERVE_BYTES + 100 } });
    const server = http.createServer((req, res) => {
      const p = (req.url ?? '/').split('?')[0]!;
      if (!admitPublic(egress, req, res, p)) return;
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('x'.repeat(80));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;
    const get = (p: string, host?: string): Promise<{ status: number; retry: string | undefined }> =>
      new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, path: p, headers: host ? { host } : {} }, (res) => {
          res.resume();
          res.on('end', () => resolve({ status: res.statusCode!, retry: res.headers['retry-after'] }));
        });
        req.on('error', reject);
        req.end();
      });
    try {
      expect((await get('/readyz')).status).toBe(200);
      expect((await get('/readyz')).status).toBe(200);
      await new Promise((r) => setTimeout(r, 20));
      expect(egress.snapshot().routes.public!.used).toBe(160);
      const refused = await get('/packs.json');
      expect(refused.status).toBe(429);
      expect(Number(refused.retry)).toBeGreaterThan(0);
      expect((await get('/healthz')).status).toBe(429);
      expect((await get('/healthz', HEALTHCHECK_HOST)).status).toBe(200);
    } finally {
      server.close();
    }
  });
});

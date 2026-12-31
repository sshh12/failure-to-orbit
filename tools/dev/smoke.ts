/**
 * A deployment from outside, end to end: what a player's browser needs, then a flight as a player's.
 *
 *   npx tsx tools/dev/smoke.ts https://<shell domain>          the page, its documents, the boot pack, both ways to a
 *                                                              pack, the ground both sides stand on, and a flight
 *   npx tsx tools/dev/smoke.ts --game=http://127.0.0.1:8080    a game process alone (no shell): the server and a flight
 *
 *   --commit=<c>  the release that must be served, page and game (default: HEAD of this checkout; the local stack, whose
 *                 processes know no commit, then passes with any)
 *   --read-only   no account and no flight
 *   --wait=<s>    how long the page and the game may take to be that release and to serve (default 60)
 *
 * The flight: a new account, a pad, the launch, eight seconds of thrust as the server states it, then the craft is
 * abandoned and the account deleted, so nothing of it stays in the universe. One line per check; exit 1 at the first
 * that fails. Nothing here needs a credential.
 */
import { spawnSync } from 'node:child_process';
import { webcrypto } from 'node:crypto';
import { DEFAULT_UNIVERSE_RULES, TICKS_PER_SECOND, type ClockState, type LiveDocument, type StatusDocument } from '@/core/contracts/net';
import type { PackList } from '@/core/contracts/terrain';
import type { EnteredMessage, ServerMessage } from '@/core/contracts/wire';
import { MAX_CONTROLS_BYTES, packControls } from '@/core/controls/pack';
import { fetchDefSource } from '@/core/defs/fetchSource';
import { hashLibrary } from '@/core/defs/hash';
import { loadDefs } from '@/core/defs/loader';
import { parseEndpointDocument, type EndpointDocument } from '@/client/endpoints';
import { otherGround } from '@/client/ground';
import { ClientDriver, ClientSession, connectWebSocket, initialLead, leadParams, RealScheduler, stampTick } from '@/net';
import { clockTickAt } from '@/core/contracts/universe';
import { loadLibrary } from '../sim/realWorld';
import { NEUTRAL_CONTROLS } from '@/core/contracts/controls';
import { actOf, handOf, type SeatCommand } from '@/sim/island';

const VEHICLE = 'azimuth-pathfinder';
const THRUST_S = 8;

const args = process.argv.slice(2);
const option = (name: string): string | null => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? null;
const readOnly = args.includes('--read-only');
const waitMs = Number(option('wait') ?? 60) * 1000;
const shell = args.find((a) => !a.startsWith('--'))?.replace(/\/+$/, '') ?? null;
const gameUrl = option('game')?.replace(/\/+$/, '') ?? null;
const wanted = option('commit') ?? 'HEAD';
const commit = spawnSync('git', ['rev-parse', '--verify', `${wanted}^{commit}`], { encoding: 'utf8' }).stdout?.trim() || wanted;

const started = performance.now();
const passed = (what: string, detail = ''): void => console.log(`ok    ${((performance.now() - started) / 1000).toFixed(1).padStart(5)} s  ${what}${detail ? `: ${detail}` : ''}`);
const need: (ok: unknown, what: string) => asserts ok = (ok, what) => {
  if (!ok) throw new Error(what);
};
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const get = (url: string, headers: Record<string, string> = {}): Promise<Response> => fetch(url, { headers, signal: AbortSignal.timeout(20_000) });
async function until<T>(what: string | (() => string), ask: () => T | null | undefined | false | Promise<T | null | undefined | false>, timeoutMs: number, everyMs = 50): Promise<T> {
  for (const t0 = performance.now(); ; await sleep(everyMs)) {
    const got = await ask();
    if (got) return got;
    if (performance.now() - t0 > timeoutMs) throw new Error(`${typeof what === 'string' ? what : what()}: not within ${timeoutMs / 1000} s`);
  }
}

interface Release {
  buildId: string;
  commit: string | null;
}
const named = (r: Release): string => `commit ${r.commit ?? 'unknown'}, build ${r.buildId}`;
const isWanted = (r: Release): boolean => r.commit === commit || (option('commit') === null && r.buildId.startsWith('host-'));

interface Version extends Release {
  bootLoaded: boolean;
  bootStale: string[];
}

/** The shell: the page of the wanted release that a browser may isolate, its endpoint document, its boot pack. */
async function checkShell(base: string): Promise<{ endpoints: EndpointDocument; version: Version }> {
  let last = 'no answer';
  const version = await until(() => `the page of commit ${commit} (last: ${last})`, async () => {
    try {
      const v = (await (await get(`${base}/version.json`)).json()) as Version;
      last = named(v);
      return isWanted(v) ? v : null;
    } catch (err) {
      last = (err as Error).message;
      return null;
    }
  }, waitMs, 1000);
  const page = await get(`${base}/`);
  const html = await page.text();
  need(page.status === 200, `the page answered ${page.status}`);
  need(page.headers.get('cross-origin-opener-policy') === 'same-origin' && page.headers.get('cross-origin-embedder-policy') === 'require-corp', 'the page is not cross-origin isolated (COOP and COEP)');
  // (The page's own gate looks at the browser first and then loads the build's entry by its address.)
  const script = /\/assets\/main-[\w-]+\.js/.exec(html)?.[0];
  need(script, 'the page names no entry script of a build');
  const main = await get(new URL(script, `${base}/`).href);
  need(main.status === 200 && (main.headers.get('content-type') ?? '').includes('javascript'), `${script} answered ${main.status}`);
  await main.body?.cancel();
  need(version.bootLoaded, 'the shell has not loaded its boot pack');
  if (version.bootStale.length > 0) console.log(`note  the boot pack holds other tiles than the packs (${version.bootStale.join(', ')}): players wait longer for the first view`);
  passed('the page', named(version));
  const endpoints = parseEndpointDocument(await (await get(`${base}/endpoints.json`)).json());
  for (const name of ['gate', 'api', 'pub'] as const) need(endpoints[name].length > 0, `/endpoints.json names no ${name}`);
  if (base.startsWith('https:')) for (const url of [...endpoints.gate, ...endpoints.api, ...endpoints.pub]) need(/^(wss|https):/.test(url), `a secure page cannot use ${url}`);
  for (const url of endpoints.gate) need(/^wss?:/.test(url), `the gate ${url} is no WebSocket address`);
  const boot = await get(new URL(endpoints.bootPack.url, `${base}/`).href);
  // (It is sent whole; the first of it says enough.)
  const reader = boot.body?.getReader();
  const first = Buffer.from((await reader?.read())?.value ?? []).toString('latin1', 0, 4);
  await reader?.cancel();
  need(boot.status === 200 && first === 'FPB1', `the boot pack answered ${boot.status}`);
  passed('the endpoints and the boot pack', `gate ${endpoints.gate[0]}, boot pack ${(endpoints.bootPack.bytes / 1e6).toFixed(1)} MB`);
  return { endpoints, version };
}

/** The game serves and is of the wanted release. Its build (`build` is the page's) is the server's program alone: a release that changes only tiles keeps it, so the commit is asked too. */
async function checkGame(e: EndpointDocument, build: string | null): Promise<StatusDocument> {
  let last = 'no answer';
  const status = await until(() => `the game at ${e.api[0]} of commit ${commit}${build === null ? '' : ` and the page's build ${build}`}, open (last: ${last})`, async () => {
    try {
      // (Asked first: once a new process is ready the old one is gone, so the document read next is the new one's.)
      const ready = await get(`${e.api[0]}/readyz`);
      const release = (await ready.json()) as Release;
      last = `${named(release)}, /readyz ${ready.status}`;
      if (ready.status !== 200 || !isWanted(release) || (build !== null && release.buildId !== build)) return null;
      const doc = (await (await get(`${e.pub[0]}/status.json`)).json()) as StatusDocument;
      last = `${named(release)}, ${doc.state}`;
      return doc.state === 'open' ? doc : null;
    } catch (err) {
      last = (err as Error).message;
      return null;
    }
  }, waitMs, 1000);
  passed('the game serves', `${last}, ${status.online} online, cap ${status.softCap}`);
  return status;
}

/** Page and game must have the same definitions, or every visitor is told that the server runs another version. */
async function checkDefinitions(base: string, status: StatusDocument): Promise<void> {
  const own = hashLibrary(await loadDefs(fetchDefSource(`${base}/defs`)));
  need(own === status.defsHash, `the page has other definitions (${own}) than the game (${status.defsHash}): they are of different releases`);
  passed('one release', `page and game have the definitions ${own}`);
}

async function checkPacks(e: EndpointDocument, status: StatusDocument, origin: string | null): Promise<void> {
  const res = await get(`${e.api[0]}/packs.json`);
  if (res.status === 404 && origin === null) return passed('no pack list', `the server stands on tiles of its own (${Object.keys(status.tiles).join(', ')})`);
  need(res.status === 200, `/packs.json answered ${res.status}`);
  const list = (await res.json()) as PackList;
  const other = await otherGround(status.tiles, Object.keys(status.tiles), (set) => Promise.resolve(list.sets[set]?.contentHash ?? null));
  need(other.length === 0, `the ground is not one: ${other.join(', ')} in the packs is of another bake than the server stands on`);
  const { index } = list.sets['moon'] ?? Object.values(list.sets)[0]!;
  const heads: string[] = [];
  for (const m of list.mirrors) {
    const url = m.objects?.[index] ?? (m.mode === 'slices' ? `${m.base}${index}/${m.sliceBytes}/0` : `${m.base}${index}`);
    const r = await get(url, { ...(m.mode === 'ranges' ? { Range: 'bytes=0-1023' } : {}), ...(origin ? { Origin: origin } : {}) });
    need(r.status === (m.mode === 'ranges' ? 206 : 200), `the ${m.id} answered ${r.status} for a pack`);
    const allowed = r.headers.get('access-control-allow-origin');
    need(origin === null || allowed === '*' || allowed === origin, `the ${m.id} does not let a page of ${origin} read (CORS: ${allowed ?? 'no header'}); set it with: node deploy/railway/provision.mjs cors`);
    heads.push(Buffer.from(await r.arrayBuffer()).subarray(0, 1024).toString('hex'));
  }
  need(new Set(heads).size === 1, 'the mirrors answer different bytes for one object');
  passed('the packs', `${list.mirrors.map((m) => m.id).join(' and ')}; ${Object.keys(status.tiles).length} tile sets, earth ${status.tiles['earth']}, moon ${status.tiles['moon']}`);
}

async function fly(e: EndpointDocument, status: StatusDocument): Promise<void> {
  const api = e.api[0]!;
  const post = async (path: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> => {
    const r = await fetch(`${api}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(20_000) });
    return { status: r.status, body: (await r.json()) as Record<string, unknown> };
  };
  const key = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const sign = async (bytes: Uint8Array): Promise<Uint8Array> => new Uint8Array(await webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key.privateKey, bytes as Uint8Array<ArrayBuffer>));
  const publicKey = Buffer.from(await webcrypto.subtle.exportKey('raw', key.publicKey)).toString('base64');
  const made = await post('/api/account', { callsign: `SMOKE-${webcrypto.getRandomValues(new Uint32Array(1))[0]!.toString(36).toUpperCase()}`.slice(0, 14), publicKey });
  need(made.status === 201, `no account: ${made.status} ${String(made.body['error'])}`);
  const accountId = made.body['accountId'] as string;
  passed('an account', String(made.body['callsign']));

  const heard: ServerMessage[] = [];
  let clock: ClockState | null = null;
  let own = false;
  let thrustSince: number | null = null;
  let thrustTo = 0;
  const scheduler = new RealScheduler();
  const session = new ClientSession({ build: status.build, defsHash: status.defsHash, cpuScore: null, accountId, random: Math.random });
  const enc = new TextEncoder();
  const driver = new ClientDriver({
    session,
    scheduler,
    connect: () => connectWebSocket(e.gate[0]!),
    sign: (nonce, serverId, build) => sign(Buffer.concat([nonce, enc.encode(serverId), enc.encode(build)])),
    onError: (err) => {
      throw err;
    },
    onMessage: (m) => {
      // (The pilot's own clock, and the live one until there is one.)
      if (m.type === 'clock') {
        if (m.role === 'own' || !own) clock = m.clock;
        own ||= m.role === 'own';
      }
      else if (m.type === 'islandKey') {
        // (Only its own island is near a craft on a pad; what thrusts here is what was launched here.)
        if (m.vessels.some((v) => v.acc !== null && Math.hypot(v.acc.x, v.acc.y, v.acc.z) > 9.8)) {
          thrustSince ??= m.tick;
          thrustTo = m.tick;
        }
      } else if (m.type === 'entered' || m.type === 'commandResult' || m.type === 'ships' || m.type === 'refused') heard.push(m);
    },
  });
  const of = <T extends ServerMessage['type']>(type: T): Extract<ServerMessage, { type: T }>[] => heard.filter((m) => m.type === type) as Extract<ServerMessage, { type: T }>[];
  const tick = (): number => {
    need(clock && session.clock, 'the session has no clock');
    return stampTick(clockTickAt(clock, scheduler.now() + session.clock.upOffsetMs), initialLead(session.clock.rttMs, leadParams(DEFAULT_UNIVERSE_RULES)));
  };
  /** Asked again as a pilot would when the server found the stamp ahead (the clock estimate is a probe old). */
  const done = async (what: string, ask: (s: ClientSession) => number): Promise<void> => {
    for (let press = 1; ; press++) {
      let id = -1;
      driver.enter((s) => void (id = ask(s)));
      const r = await until(`the answer to "${what}"`, () => of('commandResult').find((m) => m.cmdId === id), 15_000);
      if (r.ok) return;
      need(press < 10 && r.reason?.includes('time window'), `"${what}" was refused: ${r.reason}`);
      console.log(`note  "${what}" was stamped ahead of the server's clock; pressed again`);
      await sleep(500);
    }
  };
  try {
    driver.start();
    await until(`a welcome from ${e.gate[0]}`, () => {
      need(of('refused').length === 0, `the gate refused: ${of('refused')[0]?.reason}`);
      return session.phase === 'online' && session.clock;
    }, 20_000);
    passed('the gate', `online, round trip ${Math.round(session.clock!.rttMs)} ms`);

    const live = (await (await get(`${e.pub[0]}/live.json`)).json()) as LiveDocument;
    const t0 = performance.now();
    let seat: EnteredMessage['result'] | null = null;
    for (const pad of live.pads.filter((p) => p.state === 'free')) {
      let id = -1;
      driver.enter((s) => void (id = s.enter({ kind: 'craft', vehicle: VEHICLE, site: pad.siteId, pad: pad.padId, slot: { kind: 'live' }, name: 'Smoke' })));
      seat = (await until('the answer to the launch', () => of('entered').find((m) => m.reqId === id), 60_000)).result;
      if (seat.ok) {
        passed('a pad', `${pad.siteId}/${pad.padId} in ${Math.round(performance.now() - t0)} ms`);
        break;
      }
    }
    need(seat !== null, 'no pad is free');
    need(seat.ok, `no pad took the craft: ${seat.ok ? '' : seat.reason}`);
    const { station, craft } = seat;
    const profile = (await loadLibrary()).controls?.[seat.profile];
    need(profile && craft, `the seat is of no craft, or its profile "${seat.profile}" is not known here`);
    const act = (command: SeatCommand): Promise<void> => {
      const press = actOf(profile, command);
      need(press, `the station has no "${command.kind}"`);
      return done(command.kind, (s) => s.act(tick(), station, press.action, press.arg));
    };
    const room = new Uint8Array(MAX_CONTROLS_BYTES);
    const full = room.slice(0, packControls(profile, handOf(profile, { ...NEUTRAL_CONTROLS, throttle: 1 }, null), room));
    const levers = setInterval(() => driver.enter((s) => void (session.phase === 'online' && s.input(station, full, tick()))), 100);
    try {
      await sleep(500);
      await act({ kind: 'stage' });
      // (Just after a deploy every flight stands until the pilots who flew are back, as long as the rules let it.)
      await until(`${THRUST_S} s of thrust`, () => thrustSince !== null && thrustTo - thrustSince >= THRUST_S * TICKS_PER_SECOND, (DEFAULT_UNIVERSE_RULES.time.resumeWindowBuildChange + 40) * 1000);
    } finally {
      clearInterval(levers);
    }
    passed('a launch', `${THRUST_S} s of thrust as the server states it`);
    await until('the craft in the account\'s ships', () => of('ships').at(-1)?.ships.some((s) => s.craftId === craft), 15_000);
    await done('scrap', (s) => s.manage({ kind: 'scrap', craft }));
    passed('left', 'the craft is scrapped');
  } finally {
    driver.stop();
    const { nonce } = (await (await get(`${api}/api/challenge`)).json()) as { nonce: string };
    const gone = await post('/api/account/delete', { accountId, nonce, proof: Buffer.from(await sign(enc.encode(`delete:${accountId}:${nonce}`))).toString('base64') });
    need(gone.status === 200, `the account was not deleted: ${gone.status} ${String(gone.body['error'])}`);
  }
}

async function main(): Promise<void> {
  if ((shell === null) === (gameUrl === null)) {
    console.error('usage: npx tsx tools/dev/smoke.ts <shell url> | --game=<game url> [--commit=<commit>] [--read-only] [--wait=<s>]');
    process.exit(2);
  }
  const page = shell ? await checkShell(shell) : null;
  const endpoints = page?.endpoints ?? { v: 1, build: '', gate: [gameUrl!.replace(/^http/, 'ws')], api: [gameUrl!], pub: [gameUrl!], bootPack: { url: '', hash: '', bytes: 0 } };
  const status = await checkGame(endpoints, page?.version.buildId ?? null);
  if (shell) await checkDefinitions(shell, status);
  await checkPacks(endpoints, status, shell ? new URL(shell).origin : null);
  if (!readOnly) await fly(endpoints, status);
  console.log('PASSED');
}

main().catch((e: unknown) => {
  console.error(`FAIL  ${(e as Error).message}`);
  process.exitCode = 1;
});

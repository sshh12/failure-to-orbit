/**
 * The page's link to the shared universe (src/app/universeLink.ts) over the in-process server, on a virtual clock:
 * what the player is told of the server, the account made at the first Play (by the server's own account routes), and
 * the ship after a server that came back as another build, another tab, and a page older than the server.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createUniverseLink, noUniverse, type UniverseLink, type UniversePlatform } from '@/app/universeLink';
import type { HttpResponse } from '@/client/endpoints';
import { DeviceIdentity, memoryStorage, pageCookie, type IdentityStorage } from '@/client/identity';
import { DEFAULT_UNIVERSE_RULES, TICKS_PER_SECOND, type StatusDocument } from '@/core/contracts/net';
import { hashLibrary } from '@/core/defs/hash';
import { createLoopbackPair, type Transport } from '@/net';
import { createSession } from '@/session';
import type { FlightEnd } from '@/shell';
import { library, seeded, World } from '../../net/client/harness/world';
import { TICKET_LIFE_S } from '../../../server/gate/identity';
import { AccountService } from '../client/accountService';
import { cookieHost, Jar, PAGE } from '../client/cookieHost';
import { flatTerrain, loadLibrary } from '../session/fixtures';

const SCENARIO = 'qa-powered-descent';

const answer = (status: number, body: unknown): HttpResponse => ({
  status,
  headers: { get: () => null },
  json: () => Promise.resolve(body),
  arrayBuffer: () => Promise.reject(new Error('JSON only')),
});

/** One server behind its HTTP documents, and any number of pages in front of it. */
class Site {
  up = true;
  /** The page the shell serves now. */
  shellBuild = 'page-build';
  /** What the status document states beyond a whole tick. */
  partOfTick = 0;
  /** What the limits of the server or of the page answer to a request for an address; empty: nothing is turned away. */
  readonly limits = new Map<string, string>();
  /** Why live.json is refused to a reader without a session; null: it is not. */
  strangersRefused: string | null = null;
  /** The accounts there are; another one: the universe was wiped. */
  service = new AccountService();
  /** The answer of this account route is under way until then; what it was asked for is done at once. */
  slow: { path: string; until: Promise<void> } | null = null;
  /** Requests that found no server. */
  missed = 0;
  /** The server's ground, and the page's. */
  ground: Record<string, string> = { earth: 'e1' };
  pageGround: Record<string, string> = { earth: 'e1' };
  /** What the status document states; the gateway checks the same two. */
  readonly runs: { build: string; defsHash: string };
  private readonly sockets = new Set<Transport>();
  private readonly links: UniverseLink[] = [];
  private readonly drawn = new Map<UniverseLink, NonNullable<UniverseLink['session']>>();
  /** Pages nobody sees: their displays ask for no frame. */
  private readonly unseen = new Set<UniverseLink>();

  private constructor(readonly world: World) {
    this.runs = world.server as unknown as { build: string; defsHash: string };
    this.runs.defsHash = hashLibrary(world.defs);
    const letIn = world.server.verifyAuth.bind(world.server);
    world.server.verifyAuth = (proof, driver) =>
      void this.service.accounts.verify(proof).then((known) => (known ? letIn(proof, driver) : driver.authResult({ ok: false, reason: 'auth', text: 'This device key is not known.' })));
  }

  static async open(): Promise<Site> {
    return new Site(await World.create({ scenario: SCENARIO, defs: await library() }));
  }

  private status(): StatusDocument {
    return { pollAfterS: 4, state: 'open', build: this.runs.build, defsHash: this.runs.defsHash, rulesId: DEFAULT_UNIVERSE_RULES.id, rulesVersion: DEFAULT_UNIVERSE_RULES.version, liveTick: this.world.server.u.liveTick() + this.partOfTick, online: 0, softCap: 20, tiles: this.ground };
  }

  private fetch = (url: string, init?: { body?: string | Uint8Array; headers?: Record<string, string> }): Promise<HttpResponse> => {
    const limit = this.limits.get(url) ?? (url === 'http://game/live.json' && !init?.headers?.['authorization'] ? this.strangersRefused : null) ?? undefined;
    if (limit !== undefined) return Promise.resolve({ ...answer(429, { error: limit, retryAfterS: 3600 }), headers: { get: () => '3600' } });
    if (url === 'http://page/endpoints.json') return Promise.resolve(answer(200, { v: 1, build: this.shellBuild, gate: ['ws://game'], api: ['api://a', 'api://b'], pub: ['http://game'], bootPack: { url: '', hash: '', bytes: 0 } }));
    if (!this.up) {
      this.missed++;
      return Promise.reject(new Error('unreachable'));
    }
    if (url === 'http://game/status.json') return Promise.resolve(answer(200, this.status()));
    if (url === 'http://game/live.json') return Promise.resolve(answer(200, { pollAfterS: 4, lobbies: [], summary: { online: 3, inFlight: 1, byBody: {} }, feed: [], pads: [] }));
    return url.startsWith('api:') ? this.service.fetch(url, init).then((a) => (this.slow && url.endsWith(this.slow.path) ? this.slow.until.then(() => a) : a)) : Promise.resolve(answer(404, {}));
  };

  /** A page of a browser that keeps `storage` and `tab` across its reloads; `apart`: of one whose installed pages have a storage and cookies of their own. */
  page(storage: IdentityStorage = memoryStorage(), tab: Map<string, string> = new Map(), apart: { installed: boolean; jar: Jar } | null = null): { link: UniverseLink; ends: FlightEnd[]; errors: string[]; reloads: () => number } {
    let reloads = 0;
    const ends: FlightEnd[] = [];
    const errors: string[] = [];
    const platform: UniversePlatform = {
      fetch: this.fetch,
      endpointsUrl: 'http://page/endpoints.json',
      openSocket: () => {
        if (!this.up) throw new Error('unreachable');
        const [a, b] = createLoopbackPair(this.world.scheduler);
        this.sockets.add(a);
        this.world.server.accept(b);
        return a;
      },
      scheduler: this.world.scheduler,
      random: seeded(7),
      openIdentity: (api) => DeviceIdentity.open({ storage, api, subtle: globalThis.crypto.subtle }),
      tab: { getItem: (k) => tab.get(k) ?? null, setItem: (k, v) => void tab.set(k, v) },
      reload: () => void reloads++,
      ...(apart ? { apart: { installed: apart.installed, cookie: pageCookie(cookieHost(apart.jar), PAGE) } } : {}),
    };
    const link = createUniverseLink({ defs: { hash: hashLibrary(this.world.defs), rules: this.world.defs.rules ?? {} }, platform, reportError: (m) => errors.push(m), onFlightEnd: (e) => ends.push(e) });
    void link.flightReady({ defs: this.world.defs, terrain: this.world.clientTerrain(), ground: { sets: ['earth'], bakeOf: (set) => Promise.resolve(this.pageGround[set] ?? null) } });
    this.links.push(link);
    return { link, ends, errors, reloads: () => reloads };
  }

  /** What the page of `link` draws from now on (null: its own scene). */
  show(link: UniverseLink, session: UniverseLink['session']): void {
    if (session) this.drawn.set(link, session);
    else this.drawn.delete(link);
    link.shown(session);
  }

  /** The page of `link` is put away, or taken out again. */
  hide(link: UniverseLink, on: boolean): void {
    if (on) this.unseen.add(link);
    else this.unseen.delete(link);
    link.setHidden(on);
  }

  /** Time passes, with the frames of every page as the game makes them, until `until`; false when it did not come. */
  async run(seconds: number, until?: () => boolean): Promise<boolean> {
    // Keys and signatures take real time: on a slow machine the virtual clock would run out before they are made.
    const realEnd = until ? performance.now() + 5000 : 0;
    for (let t = 0; t < seconds || performance.now() < realEnd; t += 1 / 30) {
      if (until?.()) return true;
      await this.world.run(1 / 30);
      // (WebCrypto and the JSON of a document answer outside the virtual clock.)
      await new Promise((resolve) => setImmediate(resolve));
      for (const l of this.links) {
        if (this.unseen.has(l)) continue;
        l.advance(1 / 30);
        const drawn = this.drawn.get(l);
        drawn?.advance(1 / 30);
        drawn?.snapshot();
      }
    }
    return until?.() ?? true;
  }

  /** What is under way comes to its end while the clock of every page stands still; false when `until` did not come. */
  async atOnce(until: () => boolean): Promise<boolean> {
    for (const end = performance.now() + 5000; !until() && performance.now() < end; ) await new Promise((resolve) => setImmediate(resolve));
    return until();
  }

  /** The server goes: its sockets end and nothing answers. */
  stop(): void {
    this.up = false;
    for (const s of this.sockets) s.close(1006, 'gone');
    this.sockets.clear();
  }

  dispose(): void {
    for (const l of this.links) l.dispose();
  }
}

let site: Site;
afterEach(() => site.dispose());

const state = (l: UniverseLink) => l.stores.link.get().state;

/** A page whose player made an account and sits in a craft of hers. */
async function inFlight(storage: IdentityStorage = memoryStorage()): Promise<ReturnType<Site['page']> & { vesselId: string }> {
  const p = site.page(storage);
  await site.run(5, () => state(p.link) === 'online');
  await p.link.identity.create('heron-1');
  expect(await site.run(5, () => p.link.session !== null && state(p.link) === 'online')).toBe(true);
  const { vesselId } = await site.world.server.addScenarioCraft(SCENARIO, site.service.tables.account[0]!.id, { seated: false });
  let seat: unknown = null;
  void p.link.universe.attach(vesselId).then((r) => (seat = r));
  await site.run(5, () => seat !== null);
  expect(seat).toMatchObject({ ok: true });
  p.link.fly({ vesselId, name: 'Kite' });
  expect(await site.run(5, () => p.link.seatedIn(vesselId) !== null)).toBe(true);
  site.show(p.link, p.link.session);
  return { ...p, vesselId };
}

describe('a server that answers or does not', () => {
  it.each([0, 0.87])('THE PAGE STARTS AT THE HOUR THE SERVER STATES, whatever moment after the answer its own session is made (the hour and %f of a tick)', async (partOfTick) => {
    site = await Site.open();
    site.partOfTick = partOfTick;
    const { link } = site.page();
    expect(await site.run(5, () => state(link) === 'online')).toBe(true);
    const defs = await loadLibrary();
    const terrain = flatTerrain(defs);
    const local = defs.scenarios['local-universe']!;
    for (let i = 0; i < 5; i++) {
      await site.world.run(0.0137);
      const startUt = link.liveUt()!;
      const own = createSession({ ...defs, scenarios: { ...defs.scenarios, [local.id]: { ...local, startUt } } }, local.id, { terrain });
      expect(own.peek().simUt).toBe(startUt);
      expect(Math.abs(startUt - site.world.server.u.liveTick() / TICKS_PER_SECOND)).toBeLessThan(0.1);
    }
  });

  it('A PAGE TURNED AWAY BY A LIMIT says which and until when, not that the server does not answer, and gets in when it ends', async () => {
    site = await Site.open();
    const why = 'Your network address has been sent all it may be in a day. This opens again at 00:00 UTC, in 5 h.';
    for (const url of ['http://page/endpoints.json', 'http://game/status.json']) {
      site.limits.set(url, why);
      const p = site.page();
      expect(await site.run(20, () => state(p.link) === 'offline'), url).toBe(true);
      expect(p.link.stores.link.get().reason, url).toBe(why);
      site.limits.clear();
      expect(await site.run(70, () => state(p.link) === 'online'), url).toBe(true);
    }
  });

  it('A PLAYER WHO WAS A STRANGER WHEN THE STRANGERS\' DAY WAS SPENT has the lobby and the pads as soon as she is in, not an hour later', async () => {
    site = await Site.open();
    const storage = memoryStorage();
    const first = site.page(storage);
    await site.run(5, () => state(first.link) === 'online');
    await first.link.identity.create('heron-1');
    // (Left open, it would sign in as well and take the seat of the page under test.)
    first.link.dispose();
    site.strangersRefused = 'The game has sent out all it may in a day. This opens again at 00:00 UTC, in 5 h.';
    const { link } = site.page(storage);
    expect(await site.run(5, () => state(link) === 'online')).toBe(true);
    await site.run(5);
    expect(link.stores.presence.get().summary.online).toBe(3);
  });

  it('is online for a visitor without an account, who then flies under the callsign she chose', async () => {
    site = await Site.open();
    const { link } = site.page();
    expect(state(link)).toBe('connecting');
    expect(await site.run(5, () => state(link) === 'online')).toBe(true);
    expect(link.session, 'no socket before there is an account').toBeNull();
    expect(link.identity.callsign()).toBeNull();
    expect(await link.identity.check('1x')).toMatchObject({ status: 'invalid' });
    expect(await link.identity.check(link.identity.generate())).toEqual({ status: 'available' });
    await link.identity.create('heron-1');
    expect(link.identity.callsign()).toBe('HERON-1');
    expect(await site.run(5, () => link.session !== null && state(link) === 'online')).toBe(true);
  });

  it('says in the server\'s own words why a callsign cannot be had, and takes the next one', async () => {
    site = await Site.open();
    const { link } = site.page();
    await site.run(5, () => state(link) === 'online');
    await expect(link.identity.create('ADMIN')).rejects.toThrow('That callsign is reserved');
    const other = site.page();
    await site.run(5, () => state(other.link) === 'online');
    await other.link.identity.create('HERON-1');
    await expect(link.identity.create('HERON-1')).rejects.toThrow('That callsign is taken');
    await link.identity.create('HERON-2');
    expect(link.identity.callsign()).toBe('HERON-2');
  });

  it('is said to be unreachable, and is joined when it answers', async () => {
    site = await Site.open();
    site.up = false;
    const { link } = site.page();
    expect(await site.run(3, () => state(link) === 'offline')).toBe(true);
    await expect(link.universe.attach('any')).rejects.toThrow();
    site.up = true;
    expect(await site.run(20, () => state(link) === 'online')).toBe(true);
  });

  it('knows a returning browser: the socket is opened without a question', async () => {
    site = await Site.open();
    const storage = memoryStorage();
    const first = site.page(storage);
    await site.run(5, () => state(first.link) === 'online');
    await first.link.identity.create('HERON-1');
    first.link.dispose();
    const again = site.page(storage);
    expect(await site.run(5, () => again.link.session !== null && state(again.link) === 'online')).toBe(true);
    expect(again.link.identity.callsign()).toBe('HERON-1');
    expect(site.service.tables.account).toHaveLength(1);
  });

  it('knows a returning browser no more after a wipe: she has her callsign again, also when the answer is lost on its way', async () => {
    site = await Site.open();
    const storage = memoryStorage();
    const before = site.page(storage);
    await site.run(5, () => state(before.link) === 'online');
    await before.link.identity.create('HERON-1');
    before.link.dispose();
    site.service = new AccountService();
    const { link, errors } = site.page(storage);
    expect(await site.run(5, () => errors.length > 0)).toBe(true);
    expect(link.identity.callsign()).toBeNull();
    site.service.loseAnswerOf = '/api/account';
    await expect(link.identity.create('HERON-1')).rejects.toThrow('The game server cannot be reached');
    await link.identity.create('HERON-1');
    expect(link.identity.callsign()).toBe('HERON-1');
    expect(await site.run(5, () => link.session !== null && state(link) === 'online')).toBe(true);
    expect(site.service.tables.account).toHaveLength(1);
  });
});

describe('a page installed from a browser that keeps its storage to itself', () => {
  /** A pilot in the browser, with the game in view and a ticket in its cookie. */
  async function playedIn(): Promise<{ link: UniverseLink; storage: IdentityStorage; jar: Jar }> {
    const browser = { storage: memoryStorage(), jar: new Jar() };
    const { link } = site.page(browser.storage, undefined, { installed: false, jar: browser.jar });
    await site.run(5, () => state(link) === 'online');
    await link.identity.create('HERON-1');
    expect(await site.run(5, () => browser.jar.header !== '')).toBe(true);
    return { link, ...browser };
  }
  /** Longer than a ticket lasts. */
  const LATE = TICKET_LIFE_S * 1000 + 3_600_000;
  /** The phone installs the page with the cookies of this moment, and the browser's page is closed. */
  async function installed(): Promise<{ browser: { storage: IdentityStorage; jar: Jar }; jar: Jar }> {
    const { link, ...browser } = await playedIn();
    link.dispose();
    return { browser, jar: browser.jar.copy() };
  }
  const ticketIsGood = (): boolean => site.service.tables.device_ticket.some((t) => t.expires > site.service.now);

  it('opens as the pilot of the browser, signed in, without a word from the player', async () => {
    site = await Site.open();
    const { jar } = await installed();
    const { link } = site.page(memoryStorage(), undefined, { installed: true, jar });
    expect(await site.run(5, () => link.session !== null && state(link) === 'online')).toBe(true);
    expect(link.identity.callsign()).toBe('HERON-1');
    expect(link.arrival.get()).toBe('none');
    expect(site.service.tables.account).toHaveLength(1);
  });

  it('opened too late it says where the pilot is, and has them when the player comes back from the browser', async () => {
    site = await Site.open();
    const { browser, jar } = await installed();
    site.service.now += LATE;
    const { link } = site.page(memoryStorage(), undefined, { installed: true, jar });
    expect(await site.run(5, () => link.arrival.get() === 'lapsed')).toBe(true);
    expect(await link.arrive()).toBe(false);
    link.setHidden(true);
    const there = site.page(browser.storage, undefined, { installed: false, jar: browser.jar });
    expect(await site.run(5, () => state(there.link) === 'online' && site.service.tables.device_ticket.some((t) => t.expires > site.service.now))).toBe(true);
    there.link.dispose();
    link.setHidden(false);
    expect(await site.run(5, () => link.session !== null && state(link) === 'online')).toBe(true);
    expect([link.identity.callsign(), link.arrival.get()]).toEqual(['HERON-1', 'none']);
  });

  // (The clock of a page may stand still while the phone sleeps: in these the server's goes on alone.)
  it('A PHONE THAT SLEPT with the game open in the browser: a look at it there is enough, for a page installed then and for one opened too late', async () => {
    site = await Site.open();
    const { link: safari, jar } = await playedIn();
    safari.setHidden(true);
    site.service.now += LATE;
    const { link: late } = site.page(memoryStorage(), undefined, { installed: true, jar: jar.copy() });
    expect(await site.atOnce(() => late.arrival.get() === 'lapsed')).toBe(true);
    late.setHidden(true);
    safari.setHidden(false);
    expect(await site.atOnce(ticketIsGood)).toBe(true);
    late.setHidden(false);
    expect(await site.atOnce(() => late.identity.callsign() === 'HERON-1')).toBe(true);
  });

  it('A PHONE THAT FELL ASLEEP while the browser was asking for its ticket: an answer from before the sleep is not taken for a fresh one', async () => {
    site = await Site.open();
    const { link: safari } = await playedIn();
    let arrive = (): void => undefined;
    site.slow = { path: '/api/ticket', until: new Promise((resolve) => (arrive = resolve)) };
    safari.setHidden(true);
    site.service.now += 60_000;
    safari.setHidden(false);
    expect(await site.atOnce(() => site.service.tables.device_ticket.some((t) => t.expires === site.service.now + TICKET_LIFE_S * 1000))).toBe(true);
    safari.setHidden(true);
    site.service.now += LATE;
    safari.setHidden(false);
    arrive();
    expect(await site.atOnce(ticketIsGood)).toBe(true);
  });

  it('installed again a minute after the first time it has its pilot too, once the browser was looked at in between', async () => {
    site = await Site.open();
    const { link: safari, jar } = await playedIn();
    for (let k = 0; k < 2; k++) {
      const { link } = site.page(memoryStorage(), undefined, { installed: true, jar: jar.copy() });
      safari.setHidden(true);
      expect(await site.atOnce(() => link.identity.callsign() === 'HERON-1')).toBe(true);
      link.dispose();
      site.service.now += 60_000;
      const spent = jar.header;
      safari.setHidden(false);
      expect(await site.atOnce(() => jar.header !== spent)).toBe(true);
    }
  });

  it('woken before the phone has its network back, the browser asks again within seconds', async () => {
    site = await Site.open();
    const { link: safari } = await playedIn();
    safari.setHidden(true);
    site.service.now += LATE;
    site.up = false;
    const { missed } = site;
    safari.setHidden(false);
    expect(await site.atOnce(() => site.missed > missed)).toBe(true);
    await site.run(1);
    site.up = true;
    const from = site.world.scheduler.now();
    expect(await site.run(60, ticketIsGood)).toBe(true);
    expect(site.world.scheduler.now() - from).toBeLessThan(30_000);
  });

  it('A PLAYER QUICKER THAN THEIR PILOT, who chooses a callsign while the server is being asked, goes on as that pilot', async () => {
    site = await Site.open();
    const { jar } = await installed();
    const { link } = site.page(memoryStorage(), undefined, { installed: true, jar });
    await site.run(5, () => link.arrival.get() === 'asking');
    await link.identity.create('OSPREY-2');
    expect(link.identity.callsign()).toBe('HERON-1');
    expect(site.service.tables.account).toHaveLength(1);
  });

  it('asks again until the server answers', async () => {
    site = await Site.open();
    const { jar } = await installed();
    site.up = false;
    const { link } = site.page(memoryStorage(), undefined, { installed: true, jar });
    await site.run(7);
    expect([link.arrival.get(), link.identity.callsign()]).toEqual(['asking', null]);
    site.up = true;
    expect(await site.run(20, () => link.identity.callsign() === 'HERON-1' && state(link) === 'online')).toBe(true);
  });

  it('without a ticket it says so, and a recovery code brings the pilot', async () => {
    site = await Site.open();
    const first = site.page();
    await site.run(5, () => state(first.link) === 'online');
    await first.link.identity.create('HERON-1');
    const code = await first.link.identity.renewRecoveryCode!();
    first.link.dispose();
    const { link } = site.page(memoryStorage(), undefined, { installed: true, jar: new Jar() });
    expect(await site.run(5, () => link.arrival.get() === 'absent')).toBe(true);
    expect(await link.identity.recover!(code.ok ? code.recoveryCode : '')).toMatchObject({ ok: true, callsign: 'HERON-1' });
    expect(await site.run(5, () => link.arrival.get() === 'none' && state(link) === 'online')).toBe(true);
  });
});

describe('a page and a server of different versions', () => {
  it('reloads the older page once for that server, then says so', async () => {
    site = await Site.open();
    site.runs.defsHash = 'another-library';
    const tab = new Map<string, string>();
    const first = site.page(memoryStorage(), tab);
    expect(await site.run(3, () => first.reloads() === 1)).toBe(true);
    first.link.dispose();
    const second = site.page(memoryStorage(), tab);
    expect(await site.run(3, () => state(second.link) === 'incompatible')).toBe(true);
    await site.run(30);
    expect(second.reloads()).toBe(0);
    expect(second.link.stores.link.get().reason).toMatch(/another version/);

    // The new page is served at last: whoever waits is given it without asking.
    site.shellBuild = 'page-next';
    expect(await site.run(90, () => second.reloads() === 1)).toBe(true);
  });

  it('reloads a page over other ground than the server\'s, and one that was flying when the server came back on other ground', async () => {
    site = await Site.open();
    site.pageGround = { earth: 'e0' };
    const tab = new Map<string, string>();
    const old = site.page(memoryStorage(), tab);
    expect(await site.run(3, () => old.reloads() === 1)).toBe(true);
    expect(state(old.link)).toBe('incompatible');
    old.link.dispose();

    site.pageGround = { earth: 'e1' };
    const p = await inFlight();
    site.stop();
    await site.run(3);
    site.ground = { earth: 'e2' };
    site.up = true;
    expect(await site.run(30, () => p.reloads() === 1)).toBe(true);
  });
});

describe('a pilot in flight', () => {
  it('is counted down while the server is gone, and has her ship again when it is back as a newer build', async () => {
    site = await Site.open();
    const p = await inFlight();
    const before = p.link.session;
    site.stop();
    expect(await site.run(5, () => p.link.stores.link.get().graceRemaining !== null)).toBe(true);
    const held = p.link.stores.link.get().graceRemaining!;
    await site.run(4);
    expect(state(p.link)).toBe('reconnecting');
    expect(p.link.stores.link.get().graceRemaining!).toBeLessThan(held - 2);
    site.runs.build = 'build-next';
    site.up = true;
    expect(await site.run(60, () => p.link.session !== before && p.link.seatedIn(p.vesselId) !== null)).toBe(true);
    expect(state(p.link)).toBe('online');
    expect(p.ends).toEqual([]);
    expect(p.reloads()).toBe(0);
    expect(p.link.session!.peek().activeVesselId).toBe(p.vesselId);
  });

  it('leaves the ship for the menu and takes it up again on the same page', async () => {
    site = await Site.open();
    const p = await inFlight();
    let left: unknown = null;
    void p.link.universe.detach().then((r) => (left = r));
    p.link.fly(null);
    site.show(p.link, null);
    expect(await site.run(5, () => left !== null)).toBe(true);
    let seat: unknown = null;
    void p.link.universe.attach(p.vesselId).then((r) => (seat = r));
    await site.run(5, () => seat !== null);
    expect(seat).toMatchObject({ ok: true });
    p.link.fly({ vesselId: p.vesselId, name: 'Kite' });
    expect(await site.run(5, () => p.link.seatedIn(p.vesselId) !== null)).toBe(true);
    expect(p.ends).toEqual([]);
  });

  it.each([
    ['pushes her ship toward a friend', { pitch: 0, yaw: 0, roll: 0, translate: { x: 0, y: 1, z: 0 } }],
    ['has let go and the ship still brakes', { pitch: 0, yaw: 0, roll: 0, translate: { x: 0.1, y: -1, z: -0.3 } }],
    ['turns her', { pitch: 1, yaw: -0.5, roll: 0.5, translate: { x: 0, y: 0, z: 0 } }],
  ])('PUTS THE PHONE AWAY while she %s: nothing pushes or turns the ship from then on, and the engine stays as she left it', async (_, sticks) => {
    site = await Site.open();
    const p = await inFlight();
    const atServer = () => site.world.server.host.islandOfMember(p.vesselId)!.island.seatOf(site.service.tables.account[0]!.id)!.controls;
    p.link.session!.setControls({ ...sticks, throttle: 0.4 });
    const held = (x: number): unknown => expect.closeTo(x, 1);
    const hers = { pitch: held(sticks.pitch), yaw: held(sticks.yaw), roll: held(sticks.roll), translate: { x: held(sticks.translate.x), y: held(sticks.translate.y), z: held(sticks.translate.z) }, throttle: held(0.4) };
    await site.run(1);
    expect(atServer()).toMatchObject(hers);
    site.hide(p.link, true);
    await site.run(1);
    expect(atServer()).toMatchObject({ pitch: 0, yaw: 0, roll: 0, translate: { x: 0, y: 0, z: 0 }, throttle: held(0.4) });
    await site.run(5);
    expect(atServer()).toMatchObject({ pitch: 0, yaw: 0, roll: 0, translate: { x: 0, y: 0, z: 0 }, throttle: held(0.4) });
    // Taken out again, the ship is hers as before.
    site.hide(p.link, false);
    p.link.session!.setControls({ ...sticks, throttle: 0.4 });
    await site.run(2);
    expect(atServer()).toMatchObject(hers);
    expect(p.ends).toEqual([]);
  });

  it('hears that another tab took the account over, and can take it back to the same ship', async () => {
    site = await Site.open();
    const storage = memoryStorage();
    const p = await inFlight(storage);
    const other = site.page(storage);
    expect(await site.run(5, () => state(p.link) === 'takenOver')).toBe(true);
    expect(p.ends).toEqual([{ cause: 'takenOver', craftName: 'Kite', reason: null }]);
    expect(await site.run(5, () => state(other.link) === 'online')).toBe(true);
    site.show(p.link, null);
    p.link.takeBack();
    expect(await site.run(5, () => state(p.link) === 'online')).toBe(true);
    let seat: unknown = null;
    void p.link.universe.attach(p.vesselId).then((r) => (seat = r));
    await site.run(5, () => seat !== null);
    expect(seat).toMatchObject({ ok: true });
  });
});

it('a page without a game server says so and refuses every command', async () => {
  site = await Site.open();
  const none = noUniverse();
  expect(none.stores.link.get()).toMatchObject({ state: 'offline', reason: expect.stringMatching(/no game server/) as string });
  await expect(none.universe.detach()).rejects.toThrow(/no game server/);
});

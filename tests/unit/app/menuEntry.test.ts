/** The menu before there is a game, on a page without `navigator.gpu`: its own chunk, the link's, the file of ships and places, and a server. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as linkEntry from '@/app/start/linkEntry';
import { openMenu, type MenuEntry, type MenuOptions, type MenuProgram, type MenuStage } from '@/app/start/menuEntry';
import { createUniverseLink, type UniverseLink } from '@/app/universeLink';
import { memoryStorage, pageCookie } from '@/client/identity';
import { DEFAULT_UNIVERSE_RULES, type ShipRecord } from '@/core/contracts/net';
import type { SimSnapshot } from '@/core/contracts/sim';
import { createFakeSim } from '@/core/fakes/fakeSim';
import type { MenuFacts } from '@/shell/facts';
import { menuFacts } from '../../../tools/server/menuFacts';
import { TICKET_LIFE_S } from '../../../server/gate/identity';
import { AccountService } from '../client/accountService';
import { cookieHost, Jar, PAGE } from '../client/cookieHost';
import { rigPlatform, until } from '../../net/client/harness/page';
import { ShardRig } from '../../net/client/harness/shard';
import { library, World } from '../../net/client/harness/world';
import { openPage, type Page } from './menuPage';

const TROUBLE = 'This browser has no WebGPU, so it cannot show the game.';

let world: World<ShardRig>;
let service: AccountService;
let page: Page;
let facts: MenuFacts;
const menus: MenuEntry[] = [];

beforeEach(async () => {
  service = new AccountService();
  const defs = await library();
  // (With the places people come in at, as the running game has them.)
  world = await World.on({ scenario: 'qa-leo', defs, rules: defs.rules![DEFAULT_UNIVERSE_RULES.id]! }, (context) => new ShardRig(context, service.accounts));
  await world.server.start();
  page = openPage();
  // (As the page gets it: a JSON document.)
  facts = JSON.parse(JSON.stringify(menuFacts(world.defs))) as MenuFacts;
});
afterEach(() => {
  for (const m of menus.splice(0)) {
    m.dispose();
    m.link?.dispose();
  }
  vi.unstubAllGlobals();
});

async function open(over: Partial<MenuOptions> = {}): Promise<MenuEntry> {
  const menu = await openMenu({
    canvas: document.createElement('canvas'),
    uiRoot: page.root,
    facts,
    link: linkEntry,
    platform: (reload) => rigPlatform(world, service, null, memoryStorage(), reload),
    opensAt: null,
    progress: () => ({ steps: [], pictureFinal: false }),
    trouble: TROUBLE,
    waiting: () => null,
    loadAnew: () => expect.unreachable('the page is no older than the server'),
    comeBack: { flight: null, taken: () => undefined } as unknown as MenuOptions['comeBack'],
    silent: true,
    mounting: () => undefined,
    reportError: (m) => expect.unreachable(m),
    reducedMotion: true,
    uiScale: null,
    ...over,
  });
  menus.push(menu);
  return menu;
}

/** The page is looked at until it says all of `words`. */
async function reads(...words: string[]): Promise<void> {
  await until(world, () => words.every((w) => page.text().includes(w)), 6, { each: () => page.frame(33) }).catch(() => undefined);
  for (const w of words) expect(page.text()).toContain(w);
}

/** The site the menu offers a first launch at. */
const site = (): MenuFacts['library']['sites'][string] => Object.values(facts.library.sites).sort((a, b) => a.name.localeCompare(b.name))[0]!;

/** The player's account, made; its id. */
async function signIn(menu: MenuEntry, callsign: string): Promise<string> {
  const online = (): boolean => menu.lobby.stores.link.get().state === 'online';
  await until(world, online, 5);
  const created = menu.link!.identity.create(callsign);
  await until(world, () => menu.link!.identity.callsign() !== null && online(), 5);
  await created;
  return service.tables.account.at(-1)!.id;
}

/** A friend's page: signed in, in the menu. */
async function friendOnline(callsign: string): Promise<UniverseLink> {
  const link = createUniverseLink({ defs: { hash: facts.defsHash, rules: facts.library.rules }, platform: rigPlatform(world, service), reportError: (m) => expect.unreachable(m), onFlightEnd: () => undefined });
  await until(world, () => link.stores.link.get().state === 'online', 5);
  const created = link.identity.create(callsign);
  await until(world, () => link.identity.callsign() !== null && link.stores.link.get().state === 'online', 5);
  await created;
  return link;
}

describe('the menu on a device that cannot draw the world', { timeout: 60_000 }, () => {
  it('says why, and all the same makes an account and shows the ships, the places and how many are online', async () => {
    expect('gpu' in navigator).toBe(false);
    const friend = await friendOnline('mira-1');
    const menu = await open();
    await reads(TROUBLE);
    page.key('Enter');
    await reads('Pick a craft and a pad', '1 online');
    page.press('launch');
    await reads('Before your first launch');
    page.type('callsign', 'heron-1');
    // (The menu waits 0.3 s for another letter before it asks for the name, by a real clock, which the world's outruns.)
    await new Promise((resolve) => setTimeout(resolve, 400));
    await reads('Fly as HERON-1');
    page.press('callsign-confirm');
    await reads('Choose a craft', 'Azimuth 1 / Pathfinder', 'Solstice / Kestrel');
    expect(page.text()).not.toContain('is on its way');
    const account = service.tables.account.find((a) => a.callsign === 'HERON-1')!;

    page.key('Enter');
    await reads('Choose a pad', site().name);
    page.key('Enter');
    await reads('Good to know', site().name);
    await until(world, () => menu.lobby.stores.link.get().state === 'online', 6, { each: () => page.frame(33) });
    // The launch is not made: a ship on this device would stand on its pad with nobody to fly it.
    page.key('Enter');
    await reads('This launch was refused', TROUBLE, ...Object.values(facts.library.sites).map((s) => s.name));
    expect(world.server.u.padStates(site().id).every((p) => p.accountId === null)).toBe(true);

    await world.server.addScenarioCraft('qa-leo', account.id, { seated: false });
    await until(world, () => menu.lobby.stores.ships.get().length > 0, 60);
    for (let k = 0; k < 2; k++) page.key('Escape');
    await reads('1 ship waiting');
    page.press('tab-ships');
    await reads('1 of 30 ships', 'In orbit · Earth');
    friend.dispose();
  });
});

describe('the first start of a page installed from the browser', { timeout: 60_000 }, () => {
  const storage = memoryStorage();
  const pageOf = (installed: boolean, jar: Jar, keys = memoryStorage()) => (reload: () => void) => ({ ...rigPlatform(world, service, null, keys, reload), apart: { installed, cookie: pageCookie(cookieHost(jar), PAGE) } });
  /** (A card that came by itself hears nobody for 0.4 s, by the clock on the wall.) */
  const cardListens = async (): Promise<void> => {
    await new Promise((resolve) => setTimeout(resolve, 500));
    page.frame(33);
  };
  const cardGone = () => until(world, () => page.root.querySelector('.sh-dialog') === null, 5, { each: () => page.frame(33) });

  it('asks a player whose pilot is still in the browser to look in there, and the card goes when the pilot comes', async () => {
    const jar = new Jar();
    const browser = createUniverseLink({ defs: { hash: facts.defsHash, rules: facts.library.rules }, platform: pageOf(false, jar, storage)(() => undefined), reportError: (m) => expect.unreachable(m), onFlightEnd: () => undefined });
    await until(world, () => browser.stores.link.get().state === 'online', 5);
    const created = browser.identity.create('heron-1');
    await until(world, () => jar.header !== '', 5);
    await created;
    const taken = jar.copy();
    service.now += TICKET_LIFE_S * 1000;

    const menu = await open({ platform: pageOf(true, taken) });
    await reads('Your pilot is in the browser', 'Look again', 'New pilot');
    await cardListens();
    page.press('modal-primary');
    await reads('Not here yet');
    // The game is looked at in the browser, and the player comes back.
    browser.dispose();
    const again = createUniverseLink({ defs: { hash: facts.defsHash, rules: facts.library.rules }, platform: pageOf(false, jar, storage)(() => undefined), reportError: (m) => expect.unreachable(m), onFlightEnd: () => undefined });
    await until(world, () => service.tables.device_ticket.some((t) => t.expires > service.now), 5);
    again.dispose();
    (document as unknown as { hear(type: string, e: unknown): void }).hear('visibilitychange', {});
    await cardGone();
    expect(menu.link!.identity.callsign()).toBe('HERON-1');
    page.key('Enter');
    await reads('HERON-1');
  });

  it('tells a page that brought no ticket where a pilot of before is, and leaves whoever is new alone', async () => {
    const menu = await open({ platform: pageOf(true, new Jar()) });
    await reads('A new pilot here', 'stays there', 'New pilot');
    await cardListens();
    page.press('modal-primary');
    await cardGone();
    page.key('Enter');
    await reads('Pick a craft and a pad');
    await signIn(menu, 'heron-1');
    await until(world, () => false, 3, { each: () => page.frame(33) }).catch(() => undefined);
    expect(page.root.querySelector('.sh-dialog')).toBeNull();
  });
});

describe('who may fly a ship, in the menu', { timeout: 60_000 }, () => {
  const focused = (id: string) => page.root.querySelector(`[data-focus="${id}"]`);

  it('is its owner alone, until they let anyone: then a stranger flies it, and it is theirs to take back', async () => {
    const stranger = await friendOnline('mira-1');
    const menu = await open({ trouble: null });
    page.key('Enter');
    const account = await signIn(menu, 'heron-1');
    const { vesselId: own } = await world.server.addScenarioCraft('qa-leo', account, { seated: false });
    const told = async <T,>(answer: Promise<T>): Promise<T> => {
      let got: { a: T } | null = null;
      void answer.then((a) => (got = { a }));
      await until(world, () => got !== null, 15, { each: () => page.frame(33) });
      return got!.a;
    };
    const chosen = (): string[] => ['lend-owner', 'lend-anyone'].filter((id) => focused(id)!.getAttribute('aria-pressed') === 'true');
    await until(world, () => menu.lobby.stores.ships.get().length > 0, 60, { each: () => page.frame(33) });
    page.press('tab-ships');
    await reads('1 of 30 ships', 'Who may fly it');
    expect(chosen()).toEqual(['lend-owner']);
    expect(await told(stranger.universe.attach(own))).toMatchObject({ ok: false });

    page.press('lend-anyone');
    await reads('Anyone may fly');
    await until(world, () => chosen()[0] === 'lend-anyone', 15, { each: () => page.frame(33) });
    expect(await told(stranger.universe.attach(own))).toMatchObject({ ok: true });
    await until(world, () => menu.lobby.stores.ships.get()[0]!.sessionState === 'flownByOther', 15, { each: () => page.frame(33) });
    await reads('flies it now. You can come aboard.');
    expect(page.text()).not.toContain('It is docked');
    // It is flown by another and as much the player's as before.
    await until(world, () => stranger.stores.borrowed!.get()?.vesselId === own, 15, { each: () => page.frame(33) });
    expect(stranger.stores.ships.get()).toEqual([]);
    expect(focused('ship-rename')!.closest('[hidden]')).toBeNull();
    await told(stranger.universe.detach());
    await until(world, () => stranger.stores.borrowed!.get() === null, 15, { each: () => page.frame(33) });

    page.press('lend-owner');
    await reads('Only you fly');
    expect(await told(stranger.universe.attach(own))).toMatchObject({ ok: false });
    expect(focused('ship-resume')!.getAttribute('aria-disabled')).toBe('false');
    stranger.dispose();
  });
});

/** The first launch the menu offers, with nothing but Enter from the title on, to the craft on its pad. */
async function toThePad(): Promise<void> {
  page.key('Enter');
  await reads('Pick a craft and a pad');
  for (const screen of ['Choose a craft', 'Choose a pad', 'Good to know', 'The craft is on its pad']) {
    page.key('Enter');
    await reads(screen);
  }
}

describe('the menu while the game is still loading', { timeout: 60_000 }, () => {
  /** A program that keeps what it is told, and a scene. */
  const program = () => ({ setContext: vi.fn(), capture: vi.fn(), captured: () => false, focusMoved: vi.fn(), takeSeat: vi.fn(), watch: vi.fn(), goingTo: vi.fn(), leaveSeat: vi.fn() }) satisfies MenuProgram;
  const scene = () => ({ snapshot: () => null, heroShown: () => ({ subject: 'earth', vehicleId: null, siteId: null, padId: null, arriving: null }) as const, project: () => null, projectGeo: () => null, publishScrim: vi.fn(), intent: vi.fn() }) satisfies MenuStage;

  it('holds the pad of a launch at once, and hands the scene the craft that stands on it', async () => {
    const menu = await open({ trouble: null });
    await signIn(menu, 'heron-1');
    await toThePad();
    expect(menu.waiting).toBe('launch');
    const flown = (): ShipRecord | undefined => menu.lobby.stores.ships.get().find((s) => s.sessionState === 'flownHere');
    await until(world, () => flown() !== undefined, 15, { each: () => page.frame(33) });
    const mine = flown()!;

    // The program arrives: it is told whose craft and which pad to load.
    const game = program();
    menu.join(game);
    expect(game.focusMoved).toHaveBeenLastCalledWith(mine.vehicleId, site().id, expect.any(String));
    expect(game.takeSeat).toHaveBeenLastCalledWith(mine.vesselId, mine.name);
    const { launch } = menu.enter(scene());
    expect(launch).toMatchObject({ vesselId: mine.vesselId, practice: false });
    expect(menu.waiting).toBeNull();
  });

  /** A browser whose server lists its universe. */
  const listed: MenuOptions['platform'] = (reload) => {
    const platform = rigPlatform(world, service, null, memoryStorage(), reload);
    const universe = { id: 'live', name: 'Live', kind: 'public', region: 'here', rttMs: null, online: 1, softCap: 20, flying: 0, shipsSaved: 0, stations: 0, liveTick: 1, rulesId: DEFAULT_UNIVERSE_RULES.id, rulesVersion: 1, timeModelSummary: '', status: 'open', position: null, etaSeconds: null };
    return {
      ...platform,
      async fetch(url, init) {
        const res = await platform.fetch(url, init);
        return url.endsWith('/live.json') ? { ...res, json: async () => ({ ...((await res.json()) as object), lobbies: [universe] }) } : res;
      },
    };
  };

  it('a player who only looks around is on a line that only watches, and the program is told what from until they turn back', async () => {
    const menu = await open({ trouble: null, platform: listed });
    await signIn(menu, 'heron-1');
    page.key('Enter');
    await reads('Look around');
    page.press('look-around');
    await until(world, () => menu.waiting === 'way', 5, { each: () => page.frame(33) });
    await reads('Opening the view');
    const online = (): boolean => menu.lobby.stores.link.get().state === 'online';
    const { stats } = world.server.gateway!;
    await until(world, () => online() && stats.watching === 1, 10, { each: () => page.frame(33) });

    const game = program();
    menu.join(game);
    expect(game.watch).toHaveBeenCalledWith({ site: site().id, pad: site().pads[0]!.id }, site().name);
    expect(game.takeSeat).not.toHaveBeenCalled();
    for (let t = 0; t < 30 && !page.text().includes('Back to the menu'); t += 0.1) menu.update(0.1);
    page.key('Escape');
    for (let i = 0; i < 90; i++) menu.update(0.033);
    expect(menu.waiting).toBeNull();
    expect(game.leaveSeat).toHaveBeenCalled();
  });

  it('whoever is here for the first time chooses a callsign on the way to looking around, and then looks around', async () => {
    const menu = await open({ trouble: null, platform: listed });
    await until(world, () => menu.lobby.stores.link.get().state === 'online', 5, { each: () => page.frame(33) });
    page.key('Enter');
    await reads('Look around');
    page.press('look-around');
    await reads('Choose a callsign');
    // (Turned back from, nothing is opened; asked for again, it is.)
    page.key('Escape');
    await until(world, () => false, 1, { each: () => page.frame(33) }).catch(() => undefined);
    expect(menu.waiting).toBeNull();
    page.press('look-around');
    await reads('Choose a callsign');
    page.type('callsign', 'heron-2');
    await new Promise((resolve) => setTimeout(resolve, 400));
    await reads('Fly as HERON-2');
    page.press('callsign-confirm');
    await until(world, () => menu.waiting === 'way' && world.server.gateway!.stats.watching === 1, 10, { each: () => page.frame(33) });
    await reads('Opening the view');
  });

  it('the menu over the picture tells whoever only looks on that they do, and speaks of no craft of theirs', async () => {
    const menu = await open({ trouble: null, platform: listed });
    await signIn(menu, 'heron-1');
    page.key('Enter');
    await reads('Look around');
    page.press('look-around');
    await until(world, () => menu.waiting === 'way' && page.text().includes('Opening the view'), 5, { each: () => page.frame(33) });
    const shown = createFakeSim(world.defs, { scene: 'pad' }).snapshot();
    const eye = { p: { x: 0, y: 0, z: 0 }, q: { x: 0, y: 0, z: 0, w: 1 } };
    const watched: SimSnapshot = { ...shown, activeVesselId: null, vessels: [], viewer: { mode: 'free', frame: { kind: 'body', body: 'earth' }, eye, eyeRoot: eye, personId: null, station: null, offers: [], person: null, next: null } };
    menu.join(program());
    menu.enter({ ...scene(), snapshot: () => watched });
    menu.shell.handOver();
    menu.shell.openFlightMenu();
    menu.update(0.1);
    await reads('You are only looking on', 'Back to the view', 'Back to the menu', 'If you leave now Nothing changes: you are not there yourself.');
    expect(page.text()).not.toMatch(/your craft|the flight/i);
  });

  it.each([
    ['notLetIn', 'You cannot go back there now'],
    ['takenOver', 'That session goes on from where you were'],
  ] as const)('whoever was on their feet when their time there ended (%s) reads nothing of a ship', async (cause, words) => {
    const menu = await open({ trouble: null, platform: listed });
    await signIn(menu, 'heron-1');
    page.key('Enter');
    menu.shell.flightEnded({ cause, craftName: null, reason: null });
    await reads(words);
    expect(page.root.querySelector('.sh-dialog')!.textContent).not.toMatch(/craft|ship|fl(y|ies|ew|ight)|throttle|parachute/i);
  });

  it('a player who turns back before the program is there is a pilot again, and one whose device draws nothing is told so', async () => {
    const menu = await open({ trouble: null, platform: listed });
    await signIn(menu, 'heron-1');
    page.key('Enter');
    await reads('Look around');
    page.press('look-around');
    const online = (): boolean => menu.lobby.stores.link.get().state === 'online';
    const { stats } = world.server.gateway!;
    await until(world, () => online() && stats.watching === 1 && page.text().includes('Back to the menu'), 10, { each: () => page.frame(100) });
    page.key('Escape');
    await until(world, () => menu.waiting === null && online() && stats.watching === 0, 10, { each: () => page.frame(33) });
    expect(menu.link!.identity.callsign()).toBe('HERON-1');

    expect(menu.cannotDraw(TROUBLE)).toBe(true);
    await reads('Look around');
    page.press('look-around');
    await reads(TROUBLE);
    expect(menu.waiting).toBeNull();
    expect(stats.watching).toBe(0);
  });

  it('gives the pad back when the player turns round before the scene is there', async () => {
    const menu = await open({ trouble: null });
    await signIn(menu, 'heron-1');
    await toThePad();
    await until(world, () => page.text().includes('Back to the menu'), 30, { each: () => page.frame(100) });
    page.key('Escape');
    await until(world, () => menu.waiting === null && menu.lobby.stores.ships.get().every((s) => s.sessionState !== 'flownHere'), 10, { each: () => page.frame(33) });
    expect(menu.enter(scene()).launch).toBeNull();
  });

  it('gives the pad back and lives on when the device turns out to draw nothing', async () => {
    const menu = await open({ trouble: null });
    await signIn(menu, 'heron-1');
    await toThePad();
    await until(world, () => menu.lobby.stores.ships.get().some((s) => s.sessionState === 'flownHere'), 15, { each: () => page.frame(33) });
    expect(menu.cannotDraw(TROUBLE)).toBe(true);
    await reads(TROUBLE);
    await until(world, () => menu.lobby.stores.ships.get().every((s) => s.sessionState !== 'flownHere'), 10, { each: () => page.frame(33) });
    expect(menu.waiting).toBeNull();
    expect(await menu.lobby.universe.attach('any')).toMatchObject({ ok: false, reason: TROUBLE });
  });

  it('calls a practice launch off and says why when the device turns out to draw nothing', async () => {
    const menu = await open({ trouble: null, platform: null });
    page.key('Enter');
    await reads('Your own pads, no network');
    page.press('practice');
    for (const screen of ['Choose a craft', 'Choose a pad', 'Good to know']) {
      await reads(screen);
      page.key('Enter');
    }
    await reads('waiting for the launch to be confirmed');
    expect(menu.waiting).toBe('launch');
    expect(menu.cannotDraw(TROUBLE)).toBe(true);
    await reads('This ship cannot be resumed now', TROUBLE);
    await until(world, () => !page.text().includes('Asking for the pad'), 6, { each: () => page.frame(33) });
    expect(menu.waiting).toBeNull();
  });

  it('takes the seat of a ship at once, and hands the scene the ship', async () => {
    const menu = await open({ trouble: null });
    const account = await signIn(menu, 'heron-1');
    const { vesselId } = await world.server.addScenarioCraft('qa-leo', account, { seated: false });
    await until(world, () => menu.lobby.stores.ships.get().some((s) => s.vesselId === vesselId), 60);
    expect(menu.shell.takeUp(vesselId, 'Curlew')).toBe(true);
    await until(world, () => menu.lobby.stores.ships.get().some((s) => s.vesselId === vesselId && s.sessionState === 'flownHere'), 5, { each: () => page.frame(33) });
    const { way } = menu.enter(scene());
    expect(way).toMatchObject({ vesselId, there: true });
    expect(await way!.answer).toMatchObject({ ok: true });
  });

  /** A place anyone may come in at, and a browser whose player has a callsign. */
  const place = (): string => Object.keys(facts.library.places).find((id) => 'body' in world.defs.world!.places[id]!.frame)!;
  async function returning(callsign: string): Promise<MenuOptions['platform']> {
    const keys = memoryStorage();
    const before = await open({ trouble: null, platform: (reload) => rigPlatform(world, service, null, keys, reload) });
    await signIn(before, callsign);
    before.dispose();
    before.link!.dispose();
    menus.splice(0);
    return (reload) => rigPlatform(world, service, null, keys, reload);
  }

  it('leads back to a ship of somebody else the player still sits in, whether the tab remembers the flight or not', async () => {
    const owner = await friendOnline('mira-1');
    const { vesselId } = await world.server.addScenarioCraft('qa-leo', service.tables.account.at(-1)!.id, { seated: false });
    await until(world, () => owner.stores.ships.get().length > 0, 60, { each: () => page.frame(33) });
    const { craftId, name, access } = owner.stores.ships.get()[0]!;
    const platform = await returning('heron-1');
    const before = await open({ trouble: null, platform });
    await until(world, () => before.link!.identity.callsign() !== null && before.lobby.stores.link.get().state === 'online', 5, { each: () => page.frame(33) });
    let seated = false;
    void owner.universe.setAccess(craftId, { ...access, take: 'anyone' }).then(() => before.lobby.universe.attach(vesselId)).then((r) => (seated = r.ok));
    await until(world, () => seated, 15, { each: () => page.frame(33) });

    const reload = async (flight: MenuOptions['comeBack']['flight']): Promise<MenuEntry> => {
      const last = menus.pop()!;
      last.dispose();
      last.link!.dispose();
      const comeBack = { flight, taken: () => void (comeBack.flight = null) };
      return open({ trouble: null, platform, comeBack: comeBack as unknown as MenuOptions['comeBack'] });
    };
    const remembers = await reload({ vesselId, name } as MenuOptions['comeBack']['flight']);
    await until(world, () => remembers.waiting === 'way', 20, { each: () => page.frame(33) });
    expect(remembers.enter(scene()).way).toMatchObject({ vesselId });

    const menu = await reload(null);
    page.key('Enter');
    await reads('You are still aboard', 'Return to', '0 ships waiting');
    page.press('return');
    await until(world, () => menu.waiting === 'way', 10, { each: () => page.frame(33) });
    expect(menu.enter(scene()).way).toMatchObject({ vesselId, name });
    owner.dispose();
  });

  it('a link to a place: one press from the title, and the player is there', async () => {
    const platform = await returning('heron-1');
    const menu = await open({ trouble: null, opensAt: place(), platform });
    await until(world, () => menu.link!.identity.callsign() !== null && menu.lobby.stores.link.get().state === 'online', 5, { each: () => page.frame(33) });
    // The ground there is on its way already; the player is not, until they ask for it.
    const game = program();
    menu.join(game);
    expect(game.goingTo).toHaveBeenCalledWith(place());
    for (let i = 0; i < 30; i++) menu.update(0.033);
    expect(menu.waiting).toBeNull();

    page.key('Enter');
    await until(world, () => game.takeSeat.mock.calls.length > 0, 10, { each: () => menu.update(0.033) });
    expect(game.takeSeat).toHaveBeenCalledWith(null, facts.library.places[place()]);
    expect(page.text()).toContain(facts.library.places[place()]!);
    expect(menu.enter(scene()).way).toMatchObject({ vesselId: null, place: place(), there: true });
  });

  it('a link to a place, on a first visit: the callsign, and then there, with its ground on the way before the program is here', async () => {
    const asked: string[] = [];
    vi.stubGlobal('fetch', (address: string) => (asked.push(address), Promise.resolve({ ok: false, status: 404 })));
    const menu = await open({ trouble: null, opensAt: place() });
    await until(world, () => menu.lobby.stores.link.get().state === 'online', 5, { each: () => page.frame(33) });
    page.key('Enter');
    await until(world, () => page.text().includes('Callsign'), 6, { each: () => page.frame(33) });
    page.type('callsign', 'heron-2');
    await new Promise((resolve) => setTimeout(resolve, 400));
    await reads('Fly as HERON-2');
    page.press('callsign-confirm');
    await until(world, () => menu.waiting === 'way', 10, { each: () => page.frame(33) });
    await reads('On the way to', facts.library.places[place()]!);
    expect(asked).toContain(`/pack/${facts.grounds[place()]}.pack`);
  });

  it('a link to a place while the universe cannot be reached: the menu they wait in has its pictures after a moment', async () => {
    vi.stubGlobal('fetch', (address: string) =>
      Promise.resolve({ ok: address.endsWith('cards.json'), json: () => Promise.resolve({ cards: ['hub-launch', 'hub-resume', 'hub-practice'].map((id) => ({ id, file: `${id}.jpg` })) }) }));
    const silent = (reload: () => void) => ({ ...rigPlatform(world, service, null, memoryStorage(), reload), fetch: () => new Promise<never>(() => undefined) });
    await open({ trouble: null, opensAt: place(), platform: silent });
    page.key('Enter');
    await reads('Connecting to the universe');
    const pictures = (): number => page.root.querySelectorAll('.sh-card-img').length;
    // (Nothing of them takes the line from the game of somebody who only passes.)
    expect(pictures()).toBe(0);
    await until(world, () => pictures() > 0, 6, { each: () => page.frame(33) });
    expect(pictures()).toBe(page.root.querySelectorAll('.sh-card').length);
  });

  it.each(['a ship', 'their feet'])('a page opened by such a link that had to load anew leads back to %s, not to the place of the link', async (into) => {
    const platform = await returning('heron-1');
    const vesselId = into === 'a ship' ? (await world.server.addScenarioCraft('qa-leo', service.tables.account.at(-1)!.id, { seated: false })).vesselId : null;
    const comeBack = { flight: { vesselId, name: 'Curlew' } as MenuOptions['comeBack']['flight'], taken: () => void (comeBack.flight = null) };
    const menu = await open({ trouble: null, opensAt: place(), platform, comeBack: comeBack as unknown as MenuOptions['comeBack'] });
    await until(world, () => menu.waiting === 'way', 20, { each: () => page.frame(33) });
    expect(comeBack.flight).toBeNull();
    expect(menu.enter(scene()).way).toMatchObject({ vesselId, place: null });
  });

  it('a link to a place that there is not opens the menu as any other page', async () => {
    const platform = await returning('heron-1');
    const menu = await open({ trouble: null, opensAt: 'no-such-place', platform });
    await until(world, () => menu.link!.identity.callsign() !== null && menu.lobby.stores.link.get().state === 'online', 5, { each: () => page.frame(33) });
    page.key('Enter');
    await reads('Pick a craft and a pad');
    expect(menu.waiting).toBeNull();
  });
});

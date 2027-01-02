/** The menu between flights: a launch the player goes back from lets its seat go, and a page that was loaded anew under a flight goes straight back into it. */
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { createComeBack } from '@/app/comeBack';
import type { MenuDeps, MenuHost } from '@/app/menuScene';
import { openMenu, type MenuEntry, type MenuOptions } from '@/app/start/menuEntry';
import type { DefLibrary } from '@/core/contracts/defs';
import type { FlightSession, SpawnRequest } from '@/core/contracts/session';
import { menuLibraryOf } from '@/shell/library';
import type { ShellIntent, ShellSession } from '@/shell';
import { MutableStore } from '@/client/net';
import type { LinkState, ShipRecord } from '@/core/contracts/net';
import { createLocalSession } from '@/session';
import { flatTerrain, loadLibrary } from '../session/fixtures';

/** The menu's host is the real one; of the shell (a page of its own) only its intents are played. */
const shell = vi.hoisted(() => ({ intent: null as ((i: unknown) => void) | null, state: 'hub', takenUp: [] as string[], told: [] as string[] }));
vi.mock('@/shell', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  loadShellFonts: () => ({ name: Promise.resolve(), all: Promise.resolve() }),
  createShell: (deps: { intent(i: unknown): void }) => {
    shell.intent = deps.intent;
    return { ask() {}, booted() {}, gatePassed() {}, transitStatus() {}, left() {}, handOver() {}, update() {}, flightEnded: (end: { cause: string }) => void shell.told.push(end.cause), takeUp: (_id: string, name: string) => (shell.takenUp.push(name), true), flyAgain() {}, openFlightMenu() {}, dispose() {}, hooks: () => ({}), machine: { state: () => ({ main: shell.state, side: [] }) } };
  },
}));

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadLibrary();
  vi.stubGlobal('window', { innerWidth: 1600, innerHeight: 900 });
  vi.stubGlobal('document', { hidden: false, addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal('requestAnimationFrame', () => 0);
  vi.stubGlobal('fetch', () => Promise.resolve({ ok: false }));
});

const free = { x0: 600, y0: 100, x1: 1600, y1: 800 };

/** The menu as it stands before the program, over this universe. */
async function entryOver(sim: FlightSession, lobby: ShellSession, comeBack = createComeBack(null, () => 0)): Promise<MenuEntry> {
  const link = { ...lobby, identity: null, fly() {}, setHidden() {}, takeBack() {}, arrival: { get: () => 'none', subscribe: () => () => undefined } };
  const entry = await openMenu({
    canvas: {},
    uiRoot: {},
    facts: { defsHash: '', library: menuLibraryOf(defs), capabilities: {}, padLimitTolerance: { massShare: 0, diameter: 0 } },
    link: { createUniverseLink: () => link, noUniverse: () => link },
    platform: () => ({}),
    invitedBy: null,
    progress: () => ({ steps: [], pictureFinal: false }),
    trouble: null,
    comeBack,
    silent: true,
    mounting() {},
    reportError: (m: string) => expect.unreachable(m),
    reducedMotion: false,
    uiScale: null,
  } as unknown as MenuOptions);
  entry.practice.follow(sim);
  return entry;
}

/** The menu's scene over a page whose picture is always ready, with the calls it makes of the game. */
async function menuOver(entry: MenuEntry, deps: Partial<MenuDeps> = {}): Promise<MenuHost> {
  const { createMenuHost } = await import('@/app/menuScene');
  return createMenuHost({
    defs,
    entry,
    takeSeat() {},
    seated: () => true,
    leaveSeat() {},
    terrain: () => null,
    renderer: () => ({ exposureInfo: () => ({ ev100: 14, targetEv100: 14 }), resources: { publish() {}, reset() {} } }),
    input: { context: 'menu', setContext() {}, fullscreen: false },
    reportError: (m: string) => expect.unreachable(m),
    gates: () => ({ ground: false, models: true }),
    stageArrival: () => ({ vesselsWaiting: 0, partsBuilding: 0, siteBuilding: 0, heightsAsked: 0, heightsAnswered: 0, mapsUnseen: 0, seaIn: true }),
    viewGround: () => ({ wanted: 0, resident: 0, settled: [true], scalesShown: 0, scalesNeeded: 0 }),
    flightCamera: () => null,
    handOver() {},
    autopilotFromPad() {},
    leaveFlight() {},
    ...deps,
  } as unknown as MenuDeps);
}

const frame = (screen: string, subject: 'earth' | 'site' | 'turntable', r: SpawnRequest): ShellIntent =>
  ({ kind: 'frame', screen, subject, vehicleId: subject === 'earth' ? null : r.vehicleId, siteId: subject === 'earth' ? null : r.site, padId: null, exploded: false, quiet: false, free }) as unknown as ShellIntent;

/** A shared launch seated and still waiting for the ground under its pad; then the player goes back and does `next`. What became of the seats, in order. */
async function goneBack(next: (intent: (i: ShellIntent) => void, request: SpawnRequest, frames: (seconds: number) => void | Promise<void>) => void | Promise<void>, deps: Partial<MenuDeps> = {}): Promise<string[]> {
  const sim = createLocalSession(defs, 'local-universe', { terrain: flatTerrain(defs, { earth: 21.62, moon: -1900 }) });
  await sim.ready;
  const seats: string[] = [];
  const universe = { ...sim.universe, attach: () => Promise.resolve({ ok: true, vesselId: 'v7' }) } as unknown as FlightSession['universe'];
  const host = await menuOver(await entryOver(sim, { stores: sim.stores, universe }), { takeSeat: (_id, name) => void seats.push(`takes ${name}`), leaveSeat: () => void seats.push('leaves'), seated: (id) => id !== 'v7', ...deps });
  const intent = shell.intent as (i: ShellIntent) => void;
  const frames = (seconds: number): void => {
    for (let t = 0; t < seconds; t += 1 / 30) {
      sim.advance(1 / 30);
      host.frame(host.present(sim.snapshot(), 1 / 30), 1 / 30, 33);
    }
  };
  const scenario = defs.scenarios['lunar-direct']!;
  const site = scenario.site!;
  const request = { vehicleId: scenario.vehicle, site, pad: defs.sites[site]!.pads.find((p) => p.class === 'heavy')!.id, slot: { kind: 'live' }, name: 'Kite' } as SpawnRequest;
  host.viewSettled();
  frames(1);
  intent({ kind: 'transit', request, practice: false, again: false } as ShellIntent);
  const seat = await sim.universe.spawn(request);
  if (!seat.ok) throw new Error(seat.reason);
  intent({ kind: 'spawnAcknowledged', vesselId: seat.vesselId });
  frames(20);
  intent({ kind: 'riseBack', reason: 'back' });
  await next(intent, request, frames);
  frames(6);
  sim.dispose();
  return seats;
}

describe('going back from a launch that waits above its pad', () => {
  it('lets the seat go when the pad list is drawn at once, as the menu does', async () => {
    expect(await goneBack((intent, r) => intent(frame('deploy/pad', 'site', r)))).toEqual(['takes Kite', 'leaves']);
  });

  it('lets the seat go before a Practice flight that is started while the view still rises', async () => {
    expect(await goneBack((intent, request) => intent({ kind: 'transit', request, practice: true, again: false } as ShellIntent))).toEqual(['takes Kite', 'leaves']);
  });

  it('lets the seat go when she goes on back through a craft screen whose ground has not come in', async () => {
    const back = goneBack(
      (intent, r, frames) => {
        for (const screen of [frame('deploy/pad', 'site', r), frame('deploy/vehicle', 'turntable', r), frame('hub/play', 'earth', r)]) {
          intent(screen);
          frames(0.5);
        }
      },
      { viewGround: () => ({ wanted: 0, resident: 0, settled: [false], scalesShown: 0, scalesNeeded: 0 }) },
    );
    expect(await back).toEqual(['takes Kite', 'leaves']);
  });

  it('lets it go before she takes up another ship, and not that one', async () => {
    const back = goneBack(async (intent, r, frames) => {
      intent(frame('hub/ships', 'earth', r));
      frames(0.2);
      intent({ kind: 'resume', vesselId: 'v7' } as ShellIntent);
      await Promise.resolve();
    });
    expect(await back).toEqual(['takes Kite', 'leaves', 'takes Your ship']);
  });
});

describe('a page loaded anew under a flight', () => {
  const ship = { vesselId: 'v7', name: 'Curlew' };
  /** What the tab remembers, and the menu of its next page: `seconds` of it with these ships listed. */
  async function nextPage(flight: 'practice' | typeof ship, link: 'connecting' | 'online', listed: string[], seconds = 1): Promise<{ menu(link: 'online', listed: string[]): void; left: unknown }> {
    const kept = new Map<string, string>();
    const tab = { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v) };
    createComeBack(tab, () => 0).remember(flight);
    const sim = createLocalSession(defs, 'local-universe', { terrain: flatTerrain(defs, { earth: 21.62, moon: -1900 }) });
    await sim.ready;
    const comeBack = createComeBack(tab, () => 1000);
    const stores = { ...sim.stores, link: new MutableStore({ state: link } as LinkState), ships: new MutableStore(listed.map((vesselId) => ({ vesselId }) as ShipRecord)) };
    const entry = await entryOver(sim, { stores, universe: sim.universe }, comeBack);
    Object.assign(shell, { state: 'title', takenUp: [], told: [] });
    const run = (): void => {
      for (let t = 0; t < seconds; t += 0.1) entry.update(0.1);
    };
    run();
    return {
      menu(state, ids) {
        stores.link.set({ state } as LinkState);
        stores.ships.set(ids.map((vesselId) => ({ vesselId }) as ShipRecord));
        run();
      },
      get left() {
        return createComeBack(tab, () => 2000).flight;
      },
    };
  }

  it('goes back into the ship by itself, once, as soon as the server lists it', async () => {
    const page = await nextPage(ship, 'connecting', []);
    expect(shell.takenUp).toEqual([]);
    page.menu('online', ['v1', 'v7']);
    expect(shell.takenUp).toEqual(['Curlew']);
    expect(page.left).toBeNull();
  });

  it('stays in the menu when the ship is gone', async () => {
    const page = await nextPage(ship, 'online', ['v1'], 30);
    page.menu('online', ['v1', 'v7']);
    expect(shell.takenUp).toEqual([]);
    expect(page.left).toBeNull();
  });

  it('does not take the player out of something she has begun herself', async () => {
    const page = await nextPage(ship, 'connecting', []);
    shell.state = 'deploy';
    page.menu('online', ['v7']);
    shell.state = 'hub';
    page.menu('online', ['v7']);
    expect(shell.takenUp).toEqual([]);
  });

  it('says that a practice flight is over', async () => {
    await nextPage('practice', 'connecting', []);
    expect(shell.told).toEqual(['practiceLost']);
  });
});

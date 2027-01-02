/** On a phone the title has one button and the page behind it another. What a launch needs before it can go is waited for, and nothing is launched that nobody asked for. */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { LinkState, LobbySummary, RosterEntry, ShipRecord, UniverseRules } from '@/core/contracts/net';
import type { SpawnRequest } from '@/core/contracts/session';
import { createMenuFixture, menuShipsFixture } from '@/core/fakes/menuStores';
import { MENU_BINDINGS, TRANSIT_BINDINGS } from '@/input';
import { createShell, menuLibraryOf, type ShellIntent } from '@/shell';
import { analyzeVehicle } from '@/sim/vessel/analyze';
import { DIAMETER_TOLERANCE, LIMIT_TOLERANCE } from '@/sim/vessel/validate';
import { formatApsis, formatDeltaV, formatDuration, formatMass, formatNumber } from '@/ui/format';
import { openPage, type HeadlessPage } from '../../support/headlessPage';
import { loadLibrary } from '../session/fixtures';

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadLibrary();
});
let page: HeadlessPage;
afterEach(() => page.close());

const known: Record<string, unknown> = {};
const NAMES = ['HERON-101', 'HERON-102', 'HERON-103'];
interface Phone {
  launches: SpawnRequest[];
  /** The ships that were gone back to. */
  resumed: string[];
  /** What was looked at. */
  watched: string[];
  /** The callsigns the server was asked for. */
  asked: string[];
  link(state: LinkState['state']): void;
  /** As many play as the lobby takes; or the server is being mended. */
  lobby(status: LobbySummary['status']): void;
  meets(entry: Partial<RosterEntry>): void;
  press(focus: string): Promise<void>;
  /** A finger on it, with everything a browser makes of that. */
  tap(focus: string): Promise<void>;
  /** The controls whose names begin so. */
  all(focus: string): string[];
  type(focus: string, text: string): void;
  wait(seconds: number): Promise<void>;
  button(): string;
}

/** The server says it. */
const put = (store: unknown, v: unknown): void => (store as { set(v: unknown): void }).set(v);

/** The menu on a phone, behind its title; the callsign is made as the game's own link makes it: the page is let in only after it. */
async function phone({ callsign = null as string | null, taken = [] as string[], friend = null as string | null, link = 'online' as LinkState['state'], ships = [] as ShipRecord[], kept = null as ShipRecord[] | null, padLoad = 'free' as 'free' | 'busy' } = {}): Promise<Phone> {
  page = openPage('', { width: 393, height: 660 });
  const media = (q: string): unknown => ({ matches: q.includes('coarse'), addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal('matchMedia', media);
  Object.assign(window, { matchMedia: media });
  const universe = createMenuFixture(defs, { rulesId: 'default', padLoad, ships, live: false, link });
  const launches: SpawnRequest[] = [];
  const resumed: string[] = [];
  const watched: string[] = [];
  const asked: string[] = [];
  let name = callsign;
  let next = 0;
  const shell = createShell({
    root: page.uiRoot,
    canvas: page.canvas,
    defs: menuLibraryOf(defs),
    format: { number: formatNumber, apsis: formatApsis, duration: formatDuration, deltaV: formatDeltaV, mass: formatMass },
    keys: { menu: MENU_BINDINGS, transit: TRANSIT_BINDINGS, flightMenu: [], pilotList: null, label: (code: string) => code, flightHelp: [] },
    lobby: universe,
    practice: createMenuFixture(defs, { rulesId: 'local', padLoad: 'free', link: 'local' }),
    spectate: true,
    friends: friend === null ? null : { join: friend, link: () => '', copy: () => Promise.resolve() },
    crews: null,
    publishScrim() {},
    boot: () => ({ steps: [], mayClick: true, pictureFinal: true, trouble: null }),
    heroShown: () => null,
    snapshot: () => null,
    warmAhead: false,
    padLimitTolerance: { massShare: LIMIT_TOLERANCE, diameter: DIAMETER_TOLERANCE },
    capabilities: (v: { id: string }, rules: UniverseRules) => (known[v.id] ??= analyzeVehicle(defs, defs.vehicles[v.id]!, { rules, reachCost: () => null })),
    settings: null,
    identity: {
      callsign: () => name,
      check: () => Promise.resolve({ status: 'available' }),
      generate: () => NAMES[next++]!,
      rule: () => 'letters and digits',
      recover: () => Promise.resolve({ ok: false, reason: 'No pilot has this code' }),
      create: async (wanted: string) => {
        asked.push(wanted);
        if (taken.includes(wanted)) throw new Error('That callsign is taken');
        name = wanted;
        universe.setLink('connecting');
      },
    },
    capacityReport: () => null,
    wallNow: () => 1_798_700_000_000,
    captured: () => false,
    reportError: (m: string) => expect.unreachable(m),
    intent: (i: ShellIntent) => void (i.kind === 'transit' ? launches.push(i.request) : i.kind === 'watch' ? watched.push(i.name) : i.kind === 'resume' && resumed.push(i.vesselId)),
    reducedMotion: true,
  } as unknown as Parameters<typeof createShell>[0]);
  shell.booted();
  shell.gatePassed();
  const wait = async (seconds: number): Promise<void> => {
    for (let t = 0; t < seconds; t += 1 / 30) {
      await page.frames(1, 1000 / 30);
      universe.advance(1 / 30);
      shell.update(1 / 30);
    }
  };
  const control = (focus: string) => page.uiRoot.querySelector(`[data-focus="${focus}"]`);
  await wait(0.3);
  return {
    launches,
    resumed,
    watched,
    asked,
    wait,
    // (Let in, the pilot is told of the ships there are.)
    link(state) {
      universe.setLink(state);
      if (state === 'online') put(universe.stores.ships, [...(kept ?? universe.stores.ships.get())]);
    },
    lobby: (status) => put(universe.stores.presence, { ...universe.stores.presence.get(), lobbies: universe.stores.presence.get().lobbies.map((l) => ({ ...l, status })) }),
    meets: (entry) => put(universe.stores.roster, [{ accountId: 'f', callsign: friend, place: 'pad', clockId: 'live', timeOffset: 0, siteId: null, ...entry }]),
    async press(focus) {
      const at = control(focus);
      expect(at, `the button ${focus}`).not.toBeNull();
      at!.click();
      await wait(0.3);
    },
    async tap(focus) {
      const at = control(focus)!;
      const finger = { pointerType: 'touch', button: 0, clientX: 100, clientY: 300 };
      for (const type of ['pointerdown', 'pointerup', 'mousedown', 'focusin', 'mouseup', 'click']) page.send(at, type, finger);
      await wait(0.3);
    },
    all: (focus) => page.uiRoot.querySelectorAll('[data-focus]').map((e) => e.getAttribute('data-focus')!).filter((f) => f.startsWith(focus)),
    type(focus, text) {
      const field = control(focus)!;
      field.value = text;
      page.send(field, 'input');
    },
    button: () => control('launch-commit')?.textContent ?? '',
  };
}

describe('the way to a flight on a phone', () => {
  it('is two presses for a new pilot, whom the server has to meet first', async () => {
    const p = await phone();
    await p.press('title-fly');
    await p.press('launch-commit');
    expect(p.asked).toEqual([NAMES[0]]);
    expect(p.launches).toEqual([]);
    expect(p.button()).toContain('Launching soon');
    p.link('online');
    await p.wait(0.5);
    expect(p.launches).toHaveLength(1);
  });

  it('takes a pilot who flew elsewhere to their recovery code, and launches nobody meanwhile', async () => {
    const p = await phone({ link: 'connecting' });
    await p.press('title-fly');
    await p.press('launch-commit');
    await p.press('have-pilot');
    expect(page.uiRoot.written()).toContain('Use a recovery code');
    p.link('online');
    await p.wait(0.5);
    // (Nor when they find that they have no code at hand.)
    page.uiRoot.querySelectorAll('button').find((b) => b.written().includes('Not now'))!.click();
    await p.wait(1);
    expect(page.uiRoot.written()).not.toContain('Use a recovery code');
    expect(p.asked).toEqual([]);
    expect(p.launches).toEqual([]);
  });

  it('is no longer when a suggested callsign turns out to be taken', async () => {
    const p = await phone({ taken: [NAMES[0]!] });
    await p.press('title-fly');
    await p.press('launch-commit');
    expect(p.asked).toEqual([NAMES[0], NAMES[1]]);
    p.link('online');
    await p.wait(0.5);
    expect(p.launches).toHaveLength(1);
  });

  it('waits for a server that is slow to wake, for as long as the player does', async () => {
    const p = await phone({ callsign: 'PLOVER-7', link: 'connecting' });
    await p.press('title-fly');
    await p.press('launch-commit');
    p.link('offline');
    await p.wait(0.5);
    expect(p.button()).toContain('Launching soon');
    p.link('online');
    await p.wait(0.5);
    expect(p.launches).toHaveLength(1);
  });

  it('is given up by a second press, and by going somewhere else', async () => {
    const stays = await phone({ callsign: 'PLOVER-7', link: 'connecting' });
    await stays.press('title-fly');
    await stays.press('launch-commit');
    await stays.press('launch-commit');
    stays.link('online');
    await stays.wait(0.5);
    expect(stays.launches).toEqual([]);
    page.close();

    const looks = await phone({ callsign: 'PLOVER-7', link: 'connecting' });
    await looks.press('title-fly');
    await looks.press('launch-commit');
    await looks.press('tab-hangar');
    looks.link('online');
    await looks.press('tab-play');
    await looks.wait(0.5);
    expect(looks.launches).toEqual([]);
  });

  it('is waited for while the server is being mended as well', async () => {
    const p = await phone({ callsign: 'PLOVER-7', link: 'connecting' });
    await p.press('title-fly');
    await p.press('launch-commit');
    p.link('maintenance');
    p.lobby('maintenance');
    await p.wait(0.5);
    // (That it is over is told a little after the pilot is let in.)
    p.link('online');
    await p.wait(1);
    expect(p.launches).toEqual([]);
    p.lobby('open');
    await p.wait(0.5);
    expect(p.launches).toHaveLength(1);
  });

  it('is not made of a callsign that was leafed on to since', async () => {
    const p = await phone({ link: 'connecting' });
    await p.press('title-fly');
    await p.press('callsign-change');
    await p.press('launch-commit');
    await p.press('callsign-generate');
    p.link('online');
    await p.wait(1);
    expect(p.asked).toEqual([]);
  });

  it('is open to a pilot who is in, also when the lobby is full with them', async () => {
    const p = await phone({ callsign: 'PLOVER-7' });
    p.lobby('queued');
    await p.press('title-fly');
    await p.press('launch-commit');
    expect(p.launches).toHaveLength(1);
  });

  it('puts a new pilot in line when the lobby is full, and goes when there is a place', async () => {
    const p = await phone();
    p.lobby('queued');
    await p.press('title-fly');
    expect(page.uiRoot.written()).not.toContain('You are in line');
    await p.press('launch-commit');
    expect(p.asked).toEqual([NAMES[0]]);
    p.link('queued');
    await p.wait(1);
    expect(p.launches).toEqual([]);
    expect(p.button()).toContain('When there is a place for you');
    p.link('online');
    await p.wait(0.5);
    expect(p.launches).toHaveLength(1);
  });

  it('keeps the pad that was picked, also one that others stand in line for', async () => {
    const p = await phone({ callsign: 'PLOVER-7', padLoad: 'busy' });
    await p.press('title-fly');
    await p.press('pad-change');
    // (The first pad of every site is taken; a site has its pads one below the other.)
    const [taken] = p.all('pad-').filter((f) => f !== 'pad-change');
    await p.press(taken!);
    await p.press('launch-commit');
    expect(p.launches.map((r) => `pad-${r.site}-${r.pad}`)).toEqual([taken]);
  });

  it('makes no account of a callsign that is still being typed', async () => {
    const p = await phone({ link: 'connecting' });
    await p.press('title-fly');
    await p.press('launch-commit');
    await p.press('callsign-change');
    p.type('callsign', 'MAV');
    p.link('online');
    await p.wait(1);
    expect(p.asked).toEqual([]);
    p.type('callsign', 'MAVERICK');
    await p.press('launch-commit');
    expect(p.asked).toEqual(['MAVERICK']);
    p.link('online');
    await p.wait(0.5);
    expect(p.launches).toHaveLength(1);
  });

  it('leads to the friend whose link was opened, once the server has said where they are', async () => {
    const p = await phone({ callsign: 'PLOVER-7', friend: 'MIRA', link: 'connecting' });
    await p.press('title-fly');
    await p.press('launch-commit');
    // However long the server took to wake.
    await p.wait(4);
    p.link('online');
    await p.wait(0.5);
    expect(p.launches).toEqual([]);
    const sites = Object.keys(defs.sites);
    const site = sites[sites.length - 1]!;
    p.meets({ siteId: site });
    await p.wait(0.5);
    expect(p.launches.map((r) => r.site)).toEqual([site]);
  });
});

describe('the way back to a ship on a phone', () => {
  const ships = (): ShipRecord[] => menuShipsFixture(defs, 1_798_700_000_000);

  it('is the first thing offered, with a new flight one press away as well', async () => {
    const p = await phone({ callsign: 'PLOVER-7', ships: ships() });
    await p.press('title-fly');
    await p.press('return');
    expect(p.resumed).toEqual(['ship-1']);
    page.close();

    const anew = await phone({ callsign: 'PLOVER-7', ships: ships() });
    await anew.press('title-fly');
    await anew.press('launch-commit');
    expect(anew.launches).toHaveLength(1);
    expect(anew.resumed).toEqual([]);
  });

  it('comes before a launch that was asked for when nobody could know of the ship', async () => {
    const p = await phone({ callsign: 'PLOVER-7', link: 'connecting', kept: ships() });
    await p.press('title-fly');
    await p.press('launch-commit');
    p.link('online');
    await p.wait(0.5);
    expect(p.launches).toEqual([]);
    await p.press('return');
    expect(p.resumed).toEqual(['ship-1']);
  });

  it('stays while the line is lost for a moment', async () => {
    const p = await phone({ callsign: 'PLOVER-7', ships: ships() });
    await p.press('title-fly');
    p.link('reconnecting');
    await p.wait(0.5);
    await p.press('return');
    p.link('online');
    await p.wait(0.5);
    expect([p.launches, p.resumed]).toEqual([[], []]);
    await p.press('return');
    expect(p.resumed).toEqual(['ship-1']);
  });

  it('and the friend whose link was opened is found again by who first flew alone', async () => {
    const p = await phone({ callsign: 'PLOVER-7', friend: 'MIRA' });
    await p.press('title-fly');
    await p.press('fly-alone');
    // (A pad of their own on the way does not keep them from the friend.)
    await p.press('pad-change');
    await p.press(p.all('pad-').filter((f) => f !== 'pad-change')[0]!);
    await p.press('fly-with');
    const site = Object.keys(defs.sites).pop()!;
    p.meets({ siteId: site });
    await p.wait(0.5);
    await p.press('launch-commit');
    expect(p.launches.map((r) => r.site)).toEqual([site]);
  });

  it('starts in the one universe from the pad it offers, whatever was picked in the other', async () => {
    const p = await phone({ callsign: 'PLOVER-7' });
    await p.tap('title-fly');
    await p.tap('practice');
    await p.tap('pad-change');
    const picked = p.all('pad-').filter((f) => f !== 'pad-change').pop()!;
    await p.tap(picked);
    await p.tap('leave-practice');
    // (Looking at the pads again picks none.)
    await p.tap('pad-change');
    await p.tap('to-briefing');
    await p.tap('launch-commit');
    expect(p.launches).toHaveLength(1);
    expect(p.launches.map((r) => `pad-${r.site}-${r.pad}`)).not.toEqual([picked]);
  });

  it('is there beside the friend whose link was opened', async () => {
    const p = await phone({ callsign: 'PLOVER-7', friend: 'MIRA', ships: ships() });
    await p.press('title-fly');
    await p.press('return');
    expect(p.resumed).toEqual(['ship-1']);
  });

  it('takes two taps on a ship in the list: the first one only shows it', async () => {
    const p = await phone({ callsign: 'PLOVER-7', ships: ships() });
    await p.press('title-ships');
    await p.tap('ship-ship-2');
    expect(p.resumed).toEqual([]);
    await p.tap('ship-ship-2');
    expect(p.resumed).toEqual(['ship-2']);
  });
});

describe('looking around on a phone', () => {
  it('is a button beside the launch, and launches nobody', async () => {
    const p = await phone({ callsign: 'PLOVER-7' });
    await p.press('title-fly');
    await p.press('look-around');
    expect(p.watched).toHaveLength(1);
    expect(p.launches).toEqual([]);
  });

  it('asks who is new for their callsign first, and goes on by itself once the server knows them', async () => {
    const p = await phone();
    await p.press('title-fly');
    await p.press('look-around');
    expect(p.watched).toEqual([]);
    await p.wait(0.5);
    await p.press('callsign-confirm');
    expect(p.asked).toEqual([NAMES[0]]);
    expect(p.watched).toEqual([]);
    p.link('online');
    await p.wait(0.5);
    expect(p.watched).toHaveLength(1);
    expect(p.launches).toEqual([]);
  });
});

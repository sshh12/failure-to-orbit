/**
 * The performance test on the whole game's page: from its row in the settings to the report, sent by a press and word for word what
 * stands there; a link that does it by itself; and what is left when it is broken off in the middle.
 */
import { readFileSync } from 'node:fs';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createGame, type Game } from '@/app/game';
import type { DefLibrary } from '@/core/contracts/defs';
import { readReport, type PerfReport } from '@/core/perf/report';
import { beginLinked, linkedBroke } from '@/perf/link';
import { flatTerrain, loadLibrary } from '../session/fixtures';
import { perfReport } from '../../support/perfReport';
import { gameDeps, type HeadlessGame } from '../../support/headlessGame';
import { openPage, type HeadlessPage } from '../../support/headlessPage';

vi.mock('@/terrain', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  createTerrainProvider: async (d: DefLibrary) => {
    const ground = flatTerrain(d, { earth: 21.62, moon: -1900 });
    const held = <T>(answer: Promise<T>): Promise<T> => (line.silent ? new Promise((resolve) => line.waiting.push(() => resolve(answer))) : answer);
    return { ...ground, loadDisc: (...a: Parameters<typeof ground.loadDisc>) => held(ground.loadDisc(...a)), ensureLoaded: (...a: Parameters<typeof ground.ensureLoaded>) => held(ground.ensureLoaded(...a)), diagnostics: () => ({ intake: null }) };
  },
}));

/** Ground that is asked for does not come as long as `silent`; `answer` brings what was asked. */
const line = vi.hoisted(() => ({ silent: false, waiting: [] as (() => void)[], answer() { for (const go of this.waiting.splice(0)) go(); } }));
const SCENES = readFileSync('data/defs/perf/scenes.json', 'utf8');
const KEY = '5.zzzzz.0123456789ab.aaaaaaaaaaaaaaaaaaaaaaaa';
const KEPT = 'fto.perf';

let defs: DefLibrary;
let page: HeadlessPage;
/** What the page posted, and what the server says to it. */
let posted: { path: string; body: string }[];
let server: { send: number; key: number };
beforeAll(async () => {
  defs = await loadLibrary();
});
afterEach(() => {
  line.silent = false;
  line.waiting.length = 0;
  page.close();
});

interface Played extends HeadlessGame {
  game: Game;
}

/** Opens the page at `query` and plays until the picture at its start is final. */
async function open(query = '', before: () => void = () => undefined): Promise<Played> {
  page = openPage(query);
  posted = [];
  server = { send: 201, key: 200 };
  vi.stubGlobal('fetch', async (url: string | URL, o?: RequestInit) => {
    const { pathname } = new URL(String(url), 'http://game.test');
    if (pathname === '/defs/perf/scenes.json') return new Response(SCENES);
    if (o?.method !== 'POST') throw new TypeError('no network here');
    posted.push({ path: pathname, body: o.body as string });
    const status = pathname === '/api/perf' ? server.send : server.key;
    return new Response(JSON.stringify(status < 300 ? {} : { error: 'Not now' }), { status });
  });
  before();
  const h = await gameDeps(page, defs, query);
  Object.assign(h.deps.delivery, { endpoints: { v: 1, build: 'build-7', gate: [], api: ['http://api.test'], pub: [] } });
  let game: Game | null = null;
  if (query.includes('perftest')) expect(await link(query)).toBe(true);
  const made = createGame(h.deps).then((g) => (game = g));
  await page.until(() => game !== null, 200);
  await made;
  await page.until(() => !game!.loading, 600);
  return Object.assign(h, { game: game! });
}
const link = (query: string): Promise<boolean> => beginLinked({ search: `?${query}`, page: 'http://game.test/', endpoints: async () => '{"v":1,"build":"build-7","api":["http://api.test"]}', storage: () => window.localStorage });

const box = () => page.body.querySelector('[data-testid="perf-test"]');
const words = (): string => box()?.written() ?? '';
const press = (text: string): void => {
  const b = box()?.querySelectorAll('button').find((x) => x.textContent === text);
  if (!b) throw new Error(`no button "${text}" in: ${words()}`);
  b.click();
};
const marked = () => ({ state: document.documentElement.dataset['perf'], id: document.documentElement.dataset['perfId'] });
const shown = (): PerfReport => {
  const read = readReport(JSON.parse(box()!.querySelector('textarea')!.value));
  if (!read.ok) throw new Error(read.why);
  return read.report;
};
/** The flight the last picture was of. */
const flight = (h: Played): string | undefined => h.picture.last?.snapshot.scenario?.id;
const over = (): boolean => !['running', 'sending', undefined].includes(marked().state);

/** From the title to the settings and the test's row in them. */
async function toSettings(): Promise<void> {
  await page.key('Enter');
  await page.frames(20);
  page.uiRoot.querySelector('[data-focus="tab-settings"]')!.click();
  await page.frames(20);
}

describe('the performance test on the page', () => {
  it('is a row of the settings, plays its scenes in place of the menu and says what it found; nothing is sent before the press, and then exactly what stands there', async () => {
    const h = await open();
    await toSettings();
    page.uiRoot.querySelector('[data-focus="sec-performance"]')!.click();
    await page.frames(2);
    expect(words()).toContain('nothing is sent by itself');
    const before = flight(h);
    press('Run performance test');
    await page.frames(5);
    const drawnFrom = h.picture.drawn.length;
    expect(await page.until(over, 12_000)).toBe(true);
    // The pictures were others than the menu's, and the menu has its own again.
    const places = new Set(h.picture.drawn.slice(drawnFrom).map((d) => d.snapshot.scenario?.id));
    expect(places.size).toBeGreaterThan(7);
    await page.frames(3);
    expect(flight(h)).toBe(before);

    expect(marked().state).toBe('finished');
    expect(posted).toEqual([]);
    const report = shown();
    expect(report).toMatchObject({ from: 'game', ended: 'whole', build: 'build-7', batch: null, run: null });
    expect(report.rounds[0]!.scenes.map((s) => s.id)).toEqual((JSON.parse(SCENES) as { scenes: { id: string }[] }).scenes.map((s) => s.id));
    expect(report.rounds[0]!.scenes.every((s) => s.frames > 100 && s.draws === 120 && s.gpu.by === 'timestamps')).toBe(true);
    expect(words()).toContain('The menu: 60 pictures a second, smooth');

    const text = box()!.querySelector('textarea')!.value;
    press('Send report');
    await page.frames(3);
    expect(posted).toEqual([{ path: '/api/perf', body: text }]);
    expect(marked()).toEqual({ state: 'sent', id: report.id });
    press('Close');
    expect(box()).toBeNull();
    expect(page.uiRoot.inert).toBe(false);
    expect(h.errors).toEqual([]);
    h.game.stop();
  }, 60_000);

  it('is over within a few frames when the player cancels; the menu is what it was, and no setting was written', async () => {
    const h = await open();
    const written = vi.spyOn(localStorage, 'setItem');
    await toSettings();
    written.mockClear();
    const scenario = flight(h);
    page.uiRoot.querySelector('[data-focus="sec-performance"]')!.click();
    press('Run performance test');
    expect(await page.until(() => flight(h) !== scenario, 3000)).toBe(true);
    await page.frames(30);
    press('Cancel');
    await page.frames(12);
    expect(marked().state).toBe('finished');
    expect(shown().ended).toBe('cancelled');
    expect(flight(h)).toBe(scenario);
    expect(new Set(written.mock.calls.map(([key]) => key))).toEqual(new Set([KEPT]));
    await page.key('Escape');
    expect(box()).toBeNull();
    expect(h.errors).toEqual([]);
    h.game.stop();
  }, 60_000);

  it('stops within a few frames also while the ground of a scene does not come, and what comes later is not drawn', async () => {
    const h = await open();
    await toSettings();
    const scenario = flight(h);
    page.uiRoot.querySelector('[data-focus="sec-performance"]')!.click();
    press('Run performance test');
    line.silent = true;
    expect(await page.until(() => words().includes('2 of'), 3000)).toBe(true);
    await page.frames(120);
    expect(line.waiting.length).toBeGreaterThan(0);
    press('Cancel');
    await page.frames(12);
    expect(marked().state).toBe('finished');
    expect(shown()).toMatchObject({ ended: 'cancelled', rounds: [{ scenes: [{ id: 'menu', cut: null }, { id: 'pad-day', cut: 'cancelled' }] }] });
    line.silent = false;
    line.answer();
    await page.frames(30);
    expect(flight(h)).toBe(scenario);
    expect(h.errors).toEqual([]);
    // (And the next test has its ground.)
    press('Close');
    page.uiRoot.querySelector('[data-focus="sec-performance"]')!.click();
    press('Run performance test');
    expect(await page.until(() => flight(h) === 'perf-pad-day', 3000)).toBe(true);
    h.game.stop();
  }, 60_000);

  it('goes on without the scenes whose ground does not come in time', async () => {
    const h = await open();
    await toSettings();
    page.uiRoot.querySelector('[data-focus="sec-performance"]')!.click();
    press('Run performance test');
    line.silent = true;
    expect(await page.until(over, 20_000)).toBe(true);
    const own = shown().rounds[0]!;
    expect(own.scenes.find((s) => s.id === 'pad-day')).toMatchObject({ cut: 'loading', frames: 0, loaded: null });
    expect(own.again!.frames).toBeGreaterThan(100);
    expect(words()).toContain('A ship on its pad by day: did not load in time');
    h.game.stop();
  }, 90_000);

  it('tries the other renderer when the player ticks it, and has the player\'s own again without writing the choice down', async () => {
    const h = await open();
    await toSettings();
    const own = h.picture.last!.by;
    const written = vi.spyOn(localStorage, 'setItem');
    page.uiRoot.querySelector('[data-focus="sec-performance"]')!.click();
    const tick = box()!.querySelector('input')!;
    tick.checked = true;
    page.send(tick, 'change');
    press('Run performance test');
    expect(await page.until(over, 40_000)).toBe(true);
    const report = shown();
    expect(report.said).toEqual([]);
    expect(report.rounds[0]).toMatchObject({ renderer: own, own: true });
    expect(new Set(report.rounds.map((r) => r.renderer))).toEqual(new Set(['full', 'lite']));
    expect(h.picture.last!.by).toBe(own);
    expect(h.picture.asked.filter((x) => x.startsWith('preset '))).toEqual(['preset low', 'preset medium', 'preset high', 'preset ultra']);
    expect(written.mock.calls.map(([key]) => key)).not.toContain('fto.graphics.tier');
    h.game.stop();
  }, 90_000);

  it('goes on to the report when the browser takes the graphics card, and the game comes back', async () => {
    const h = await open();
    await toSettings();
    const scenario = flight(h);
    page.uiRoot.querySelector('[data-focus="sec-performance"]')!.click();
    press('Run performance test');
    await page.until(() => flight(h) !== scenario, 3000);
    await page.frames(60);
    h.picture.loseDevice();
    expect(await page.until(over, 3000)).toBe(true);
    expect(shown()).toMatchObject({ ended: 'broken', said: expect.arrayContaining(['The browser lost the graphics card during the test.']) as string[] });
    const n = h.picture.drawn.length;
    await page.frames(60);
    expect(h.picture.drawn.length).toBeGreaterThan(n);
    expect(flight(h)).toBe(scenario);
    h.game.stop();
  }, 60_000);
});

describe('a link that tests by itself', () => {
  it('needs no press: it plays, sends with its key, and leaves a mark and an id for a script', async () => {
    const h = await open(`perftest=phones-1&key=${KEY}`);
    expect(marked().state).toBe('running');
    expect(await page.until(() => marked().state === 'sent', 12_000)).toBe(true);
    const sent = posted.find((p) => p.path === '/api/perf')!;
    expect(words()).not.toContain('Nothing is sent before');
    expect(JSON.parse(sent.body)).toMatchObject({ batch: 'phones-1', run: KEY, ended: 'whole', id: marked().id });
    expect(localStorage.getItem(KEPT)).toBeNull();
    h.game.stop();
  }, 60_000);

  it('waits for the press when it has no key, or one the server does not know', async () => {
    const h = await open(`perftest=phones-1&key=${KEY}`, () => (server.key = 403));
    expect(await page.until(over, 12_000)).toBe(true);
    await page.frames(60);
    expect(marked().state).toBe('finished');
    expect(posted.filter((p) => p.path === '/api/perf')).toEqual([]);
    expect(words()).toContain('Nothing is sent before you press the button');
    h.game.stop();
  }, 60_000);

  const dead = (batch: string): void => localStorage.setItem(KEPT, JSON.stringify({ ...perfReport(3), batch, at: 'Low over the sea', ended: null }));
  /** The server's answers; 0: it is not reached. */
  const bare = (answers = { send: 201, key: 200 }): void => {
    page = openPage('');
    posted = [];
    server = answers;
    vi.stubGlobal('fetch', async (url: string | URL, o: RequestInit) => {
      const { pathname } = new URL(String(url));
      posted.push({ path: pathname, body: o.body as string });
      const status = pathname === '/api/perf' ? server.send : server.key;
      if (status === 0) throw new TypeError('not reached');
      return new Response('{}', { status });
    });
  };

  it('sends what the last page had found when that one died, in place of the game; the next start tests again', async () => {
    bare();
    dead('phones-1');
    expect(await link(`perftest=phones-1&key=${KEY}`)).toBe(false);
    expect(marked()).toEqual({ state: 'sent', id: perfReport(3).id });
    expect(JSON.parse(posted.at(-1)!.body)).toMatchObject({ at: 'Low over the sea', rounds: [{ scenes: [{ id: 'menu' }, { id: 'pad' }] }] });
    expect(words()).toContain('The page ended before the test did');
    expect(await link(`perftest=phones-1&key=${KEY}`)).toBe(true);
  });

  it('keeps what a dead page had found while the server cannot take it, and brings it at the next start', async () => {
    for (const away of [{ send: 503, key: 200 }, { send: 201, key: 503 }, { send: 0, key: 0 }]) {
      bare({ ...away });
      dead('phones-1');
      expect(await link(`perftest=phones-1&key=${KEY}`)).toBe(false);
      expect(marked().state).not.toBe('sent');
      server = { send: 201, key: 200 };
      expect(await link(`perftest=phones-1&key=${KEY}`)).toBe(false);
      expect(marked()).toEqual({ state: 'sent', id: perfReport(3).id });
      expect([KEPT, 'fto.perf.missed'].map((k) => localStorage.getItem(k))).toEqual([null, null]);
      page.close();
    }
    bare();
  });

  it('tests again when the server never takes the old report, or refuses it for good', async () => {
    bare({ send: 503, key: 200 });
    dead('phones-1');
    const starts: boolean[] = [];
    for (let i = 0; i < 5 && starts.at(-1) !== true; i++) starts.push(await link(`perftest=phones-1&key=${KEY}`));
    expect(starts).toEqual([false, false, false, true]);
    page.close();
    bare({ send: 400, key: 200 });
    dead('phones-1');
    expect(await link(`perftest=phones-1&key=${KEY}`)).toBe(false);
    expect(await link(`perftest=phones-1&key=${KEY}`)).toBe(true);
  });

  it('leaves the report of another round alone, and begins its own with the page', async () => {
    bare();
    dead('phones-0');
    expect(await link(`perftest=phones-1&key=${KEY}`)).toBe(true);
    expect(JSON.parse(localStorage.getItem(KEPT)!)).toMatchObject({ batch: 'phones-1', at: 'loading the game' });
  });

  it('reports a page whose game never came', async () => {
    bare();
    expect(await link(`perftest=phones-1&key=${KEY}`)).toBe(true);
    linkedBroke('This browser has no WebGPU.');
    await vi.waitFor(() => expect(marked().state).toBe('sent'));
    expect(JSON.parse(posted.at(-1)!.body)).toMatchObject({ ended: 'broken', at: null, said: ['loading the game: This browser has no WebGPU.'] });
  });

  it('is a page like any other when the link names no round', async () => {
    bare();
    expect(await link('perftest=NOT%20A%20NAME')).toBe(true);
    expect(box()).toBeNull();
    expect(posted).toEqual([]);
  });
});

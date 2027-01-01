/** The page's own part when its network, its server or its screen goes away. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { deliveryAhead, endpointsOfPage } from '@/app/deliveryAhead';
import { serverAnswers } from '@/app/network';
import { createWakeLock } from '@/app/wakeLock';
import { wakeServer } from '@/gate/wake';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

describe('a page that opened without a network', () => {
  /** A window as far as `serverAnswers` looks. */
  function rig() {
    vi.useFakeTimers();
    const on = new Map<string, () => void>();
    const target = { addEventListener: (type: string, fn: () => void) => void on.set(type, fn), removeEventListener: (type: string) => void on.delete(type) };
    const document = { ...target, hidden: false };
    let up = false;
    let asked = 0;
    const get = (() => {
      asked++;
      return up ? Promise.resolve(new Response('{}')) : Promise.reject(new TypeError('Failed to fetch'));
    }) as typeof fetch;
    let here = false;
    void serverAnswers(get, { ...target, document, setInterval: (fn: () => void, ms: number) => setInterval(fn, ms), clearInterval: (t: number) => clearInterval(t) } as unknown as Window).then(() => (here = true));
    return { document, on, back: () => (up = true), here: () => here, asked: () => asked };
  }

  it('tries its server every five seconds, and at once when the browser is on a network again', async () => {
    const r = rig();
    await vi.advanceTimersByTimeAsync(11_000);
    expect([r.asked(), r.here()]).toEqual([3, false]);
    r.back();
    r.on.get('online')!();
    await settle();
    expect(r.here()).toBe(true);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(r.asked()).toBe(4);
  });

  it('is quiet while nobody looks at it, and tries at once when somebody does', async () => {
    const r = rig();
    await settle();
    r.document.hidden = true;
    r.back();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(r.asked()).toBe(1);
    r.document.hidden = false;
    r.on.get('visibilitychange')!();
    await settle();
    expect(r.here()).toBe(true);
  });
});

describe('a page that holds the endpoint document', () => {
  const doc = JSON.stringify({ v: 1, build: 'b', gate: [], api: ['https://api.example'], pub: ['https://pub.example'], bootPack: { url: '/pack/x.pack', hash: 'x', bytes: 1 } });

  it('wakes the game before anything else runs, and once', async () => {
    const asked: string[] = [];
    const get = ((url: string) => {
      asked.push(url);
      return Promise.resolve(new Response('{}'));
    }) as typeof fetch;
    const document = { getElementById: (id: string) => (id === 'fto-endpoints' ? { textContent: doc } : null) } as unknown as Document;
    vi.stubGlobal('document', document);
    vi.stubGlobal('location', new URL('https://page.example/'));
    vi.stubGlobal('fetch', get);
    wakeServer();
    expect(asked).toEqual(['https://api.example/wake']);
    const ahead = deliveryAhead(get, 'https://page.example/', { askEndpoints: true, bootPack: true, inPage: endpointsOfPage(document) });
    await ahead.issued;
    // The game's own documents follow without a round trip to the page's server.
    expect(asked).toEqual(['https://api.example/wake', 'https://api.example/packs.json', 'https://pub.example/status.json']);
    for (let reader = 0; reader < 2; reader++) expect(await (await ahead.fetch('/endpoints.json')).text()).toBe(doc);
    // (Whoever reads it later wants to know where the game is by then.)
    await ahead.fetch('/endpoints.json');
    expect(asked.at(-1)).toBe('/endpoints.json');
  });
});

it('the screen stays lit at the controls, also after the page was hidden, and goes dark by itself in the menu', async () => {
  const held: { released: boolean; release(): Promise<void> }[] = [];
  const request = (): Promise<WakeLockSentinel> => {
    const lock = { released: false, release: () => Promise.resolve(void (lock.released = true)) };
    held.push(lock);
    return Promise.resolve(lock as unknown as WakeLockSentinel);
  };
  let changed: () => void = () => undefined;
  const document = { hidden: false, addEventListener: (_: string, fn: () => void) => (changed = fn) };
  const keepLit = createWakeLock({ wakeLock: { request } }, document as unknown as Document);
  const lit = (): number => held.filter((l) => !l.released).length;
  keepLit(true);
  await settle();
  expect(lit()).toBe(1);
  // The browser lets go of it with the page.
  document.hidden = true;
  held[0]!.released = true;
  changed();
  await settle();
  expect(lit()).toBe(0);
  document.hidden = false;
  changed();
  await settle();
  expect(lit()).toBe(1);
  keepLit(false);
  await settle();
  expect(lit()).toBe(0);
  // Left before the browser had answered.
  keepLit(true);
  keepLit(false);
  await settle();
  expect(lit()).toBe(0);
});

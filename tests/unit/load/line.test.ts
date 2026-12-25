/** What the page loads and when, over a line with one narrow place (src/app/load): the pilot's ship answers, and the next place is in before one is there. */
import { describe, expect, it } from 'vitest';
import { createAhead, createLoadQueue, fetchInPieces, METERED_BYTES, type Candidate, type FileStore, type LoadQueue } from '@/app/load';
import { lineModel, type LineModel, type LineOptions } from './lineModel';

const DESK = { requests: 6, onWay: 4e6 };
const PHONE = { requests: 4, onWay: 1.5e6 };
const turns = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

/** More than a minute's worth of maps, and a reader with always more heights to read. */
function loadEverything(line: LineModel, queue: LoadQueue): void {
  const paths = Array.from({ length: 100 }, (_, i) => `/map-${i}`);
  const ask = line.server(Object.fromEntries(paths.map((p) => [p, 4e6])));
  paths.forEach((path, by) => void fetchInPieces(queue, { path, key: path, lane: 'better', by, kept: null, ask: (init) => ask(path, init) }));
  queue.carrier(line.reader());
}

describe('a pilot on a busy line', () => {
  it.each([
    ['at home', 50, 20, DESK],
    ['on a slow line', 20, 80, DESK],
    ['on a phone', 9, 170, PHONE],
    ['on a phone at the edge of its cell', 5, 100, PHONE],
  ])('%s: while maps and heights are loaded the ship answers within the round trip and 60 ms, and they still get on', async (_, mbit, rttMs, device) => {
    const { line, queue } = lineModel({ mbit, rttMs, socket: true }, (now) => createLoadQueue({ now, ...device }));
    // (The ship is flown before they begin: the round trip of the empty line is known.)
    await line.run(3);
    loadEverything(line, queue);
    const first = await line.run(1);
    expect(Math.max(...first)).toBeGreaterThan(rttMs + 200);
    await line.run(19);
    const before = line.carried;
    const answers = (await line.run(40)).sort((a, b) => a - b);
    expect(answers[Math.floor(0.95 * answers.length)]! - rttMs).toBeLessThanOrEqual(60);
    expect(((line.carried - before) * 8) / 40).toBeGreaterThan(0.6 * mbit * 1e6);
  });
});

describe('a line that is late for reasons of its own', () => {
  /** Mbit/s in each 10 s while everything is loaded. */
  async function rates(o: LineOptions, device: typeof DESK, tens: number): Promise<number[]> {
    const { line, queue } = lineModel(o, (now) => createLoadQueue({ now, ...device }));
    await line.run(3);
    loadEverything(line, queue);
    const all: number[] = [];
    for (let i = 0; i < tens; i++) {
      const before = line.carried;
      await line.run(10);
      all.push(((line.carried - before) * 8) / 10 / 1e6);
    }
    return all;
  }
  /** Lateness as a radio's: mostly short, now and then long; the same in each run. */
  const unrest = (meanMs: number): (() => number) => {
    let seed = 7;
    return () => -meanMs * Math.log(1 - (seed = (seed * 16807) % 2147483647) / 2147483647);
  };

  it.each([
    ['a desk', 100, 20, 0, DESK],
    ['a desk whose files come from far away', 100, 20, 100, DESK],
    ['a phone', 50, 60, 0, PHONE],
    ['a phone whose files come from far away', 50, 60, 100, PHONE],
  ])('%s: twelve seconds of it, and twenty seconds later loading is as fast as before', async (_, mbit, rttMs, serverMs, device) => {
    const all = await rates({ mbit, rttMs, serverMs, socket: true, late: (ms) => (ms >= 63_000 && ms < 75_000 ? 200 : 0) }, device, 12);
    const before = (all[3]! + all[4]! + all[5]!) / 3;
    expect((all[9]! + all[10]! + all[11]!) / 3).toBeGreaterThan(0.7 * before);
  });

  it.each([20, 30])('a phone whose round trips vary by %i ms keeps a fair part of its line, for minutes', async (meanMs) => {
    const all = await rates({ mbit: 50, rttMs: 60, socket: true, late: unrest(meanMs) }, PHONE, 18);
    for (const from of [3, 8, 13]) expect(all.slice(from, from + 5).reduce((a, b) => a + b) / 5).toBeGreaterThan(0.6 * 50);
  });

  it('a machine that draws four pictures a second, and hears its socket as often, loads at the speed of its line', async () => {
    const all = await rates({ mbit: 100, rttMs: 20, socket: true, frameMs: 250 }, DESK, 9);
    expect(Math.min(...all.slice(2))).toBeGreaterThan(80);
  });
});

describe('the next place of the journey', () => {
  it('a place of 3 MB, driven at over 9 Mbit/s at 15 m/s, is in 45 m before it can be seen, whatever else is loaded', async () => {
    const { line, queue } = lineModel({ mbit: 9, rttMs: 170, socket: true }, (now) => createLoadQueue({ now, ...PHONE }));
    const place = { key: 'the bay', bytes: 3e6, sight: 400, closing: 15 };
    const ask = line.server({ '/bay': place.bytes });
    let left = 1500;
    let inAt: number | null = null;
    const ahead = createAhead<Candidate>(
      (c, by) => void fetchInPieces(queue, { path: '/bay', key: c.key, lane: 'ahead', by, kept: null, ask: (init) => ask('/bay', init) }).then(() => (inAt = left)),
      () => expect.unreachable('it was given up on the way there'),
    );
    await line.run(3);
    loadEverything(line, queue);
    await line.run((left - place.sight) / place.closing, (ms) => {
      left -= 0.015 * place.closing;
      if (ms % 1005 === 0) ahead.step(queue.line.rate, [{ ...place, distance: left }]);
    });
    expect(inAt).not.toBeNull();
    expect(inAt! - place.sight).toBeGreaterThanOrEqual(45);
    // (And not from the other end of the world: a line that is asked for too much too soon has nothing left for what is here.)
    expect(inAt! - place.sight).toBeLessThan(600);
  });

  it('is asked for earlier the faster one comes and the slower the line, however far when the way leads there for certain, and let go when one has turned away', () => {
    const asked: string[] = [];
    const gone: string[] = [];
    const ahead = createAhead<Candidate>((c) => asked.push(c.key), (key) => gone.push(key));
    const at = (key: string, distance: number, closing: number, more: Partial<Candidate> = {}): Candidate => ({ key, bytes: 3e6, sight: 100, distance, closing, ...more });
    ahead.step(9e6, [at('walked to', 250, 1.5), at('driven to', 250, 15), at('jump', 5e7, 0, { announced: true })]);
    expect(asked).toEqual(['driven to', 'jump']);
    ahead.step(0.5e6, [at('walked to', 250, 1.5), at('driven to', 250, 15), at('jump', 5e7, 0, { announced: true })]);
    expect(asked).toEqual(['driven to', 'jump', 'walked to']);
    ahead.step(9e6, [at('walked to', 250, 1.5), at('driven to', 9000, -15), at('jump', 5e7, 0, { announced: true })]);
    expect(gone.sort()).toEqual(['driven to', 'walked to']);
    ahead.step(9e6, []);
    expect(gone).toEqual(['driven to', 'walked to', 'jump']);
  });
});

describe('the queue', () => {
  function page(more: Partial<Parameters<typeof createLoadQueue>[0]> = {}) {
    let now = 120_000;
    const queue = createLoadQueue({ now: () => now, requests: 4, onWay: 1.5e6, ...more });
    const sent: string[] = [];
    const answers = new Map<string, () => void>();
    const refused: string[] = [];
    return {
      queue,
      sent,
      refused,
      pass: (ms: number) => (now += ms),
      frame: (calm = true) => queue.step({ calm, line: null }),
      ask(key: string, lane: Parameters<LoadQueue['ask']>[0]['lane'], bytes: number, rest: object = {}) {
        queue
          .ask({ key, lane, bytes, by: 0, run: (signal) => (sent.push(key), signal.addEventListener('abort', () => refused.push(`${key} stopped`)), new Promise<void>((done) => answers.set(key, done))), ...rest })
          .catch(() => refused.push(key));
      },
      async answer(key: string) {
        answers.get(key)!();
        await turns();
      },
    };
  }

  it('sends what is needed here before what comes next, the sooner missed first, and no more than the line has room for', async () => {
    const p = page();
    p.ask('ground', 'place', 1e6);
    p.ask('craft', 'place', 1e6, { by: 5 });
    p.ask('pad', 'place', 1e6, { by: 2 });
    p.ask('next place', 'ahead', 0.2e6);
    expect(p.sent).toEqual(['ground']);
    await p.answer('ground');
    expect(p.sent).toEqual(['ground', 'pad']);
    await p.answer('pad');
    expect(p.sent).toEqual(['ground', 'pad', 'craft', 'next place']);
  });

  it('drops what is no longer near: unsent at once, under way only while less than half of it is in', async () => {
    const p = page({ requests: 2, onWay: 10e6, firstRate: 8e6 });
    p.ask('far', 'ahead', 4e6);
    p.ask('nearly in', 'ahead', 1e6);
    p.ask('waiting', 'ahead', 1e6);
    p.pass(800);
    p.queue.forget('waiting');
    p.queue.forget('far');
    p.queue.forget('nearly in');
    await turns();
    expect(p.refused).toEqual(['far stopped', 'waiting', 'far']);
    await p.answer('nearly in');
    expect(p.refused).toHaveLength(3);
  });

  it('spends no more than its share of a line that is paid for by the byte on what only makes things better, until the player asks for everything', async () => {
    const p = page({ metered: true });
    p.ask('sounds', 'better', METERED_BYTES - 1e6);
    p.frame();
    await p.answer('sounds');
    p.ask('maps', 'better', 5e6);
    p.ask('heights', 'idle', 50e6);
    p.frame();
    expect(p.sent).toEqual(['sounds']);
    p.ask('the bay', 'place', 50e6);
    expect(p.sent).toEqual(['sounds', 'the bay']);
    await p.answer('the bay');
    p.queue.everything();
    p.frame();
    expect(p.sent).toEqual(['sounds', 'the bay', 'maps']);
  });

  it('leaves out what would not fit in memory and goes on with what does', () => {
    const p = page({ fits: (bytes) => bytes < 100e6 });
    p.ask('heights of another body', 'better', 1e6, { holds: 140e6 });
    p.ask('sounds', 'better', 1e6, { holds: 20e6 });
    p.frame();
    expect(p.sent).toEqual(['sounds']);
  });
});

describe('a long file in pieces', () => {
  const bytes = Uint8Array.from({ length: 300_000 }, (_, i) => (i * 7) & 0xff);
  /** A server of one file, in the version it has now. */
  function served() {
    const state = { tag: '"a"', body: bytes, asked: [] as string[], sent: 0 };
    const ask = async (init: RequestInit): Promise<Response> => {
      const h = new Headers(init.headers);
      state.asked.push(h.get('range')!);
      if (h.get('if-none-match') === state.tag) return new Response(null, { status: 304 });
      const [from, to] = h.get('range')!.slice(6).split('-').map(Number) as [number, number];
      const whole = (h.get('if-range') ?? state.tag) !== state.tag;
      const body = whole ? state.body : state.body.slice(from, to + 1);
      state.sent += body.length;
      return new Response(body, { status: whole ? 200 : 206, headers: { ETag: state.tag, 'Content-Type': 'image/png', ...(whole ? {} : { 'Content-Range': `bytes ${from}-${from + body.length - 1}/${state.body.length}` }) } });
    };
    return { state, ask };
  }
  const read = async (ask: (init: RequestInit) => Promise<Response>, kept: FileStore | null): Promise<{ body: Uint8Array; type: string | null }> => {
    const queue = createLoadQueue({ now: () => 0, requests: 4, onWay: 400_000 });
    queue.step({ calm: true, line: null });
    const r = await fetchInPieces(queue, { path: '/steel.png', key: 'steel', lane: 'better', by: 0, kept, ask });
    return { body: new Uint8Array(await r.arrayBuffer()), type: r.headers.get('content-type') };
  };
  const store = (): FileStore => {
    const held = new Map<string, Response>();
    return { match: async (k) => held.get(String(k))?.clone(), put: async (k, r) => void held.set(String(k), r) };
  };

  it('is the file, asked for in pieces that fit the line', async () => {
    const { state, ask } = served();
    const got = await read(ask, null);
    expect(got.body).toEqual(bytes);
    expect(got.type).toBe('image/png');
    expect(state.asked).toEqual(['bytes=0-99999', 'bytes=100000-199999', 'bytes=200000-299999']);
  });

  it('is not sent again on the next visit unless it has changed', async () => {
    const { state, ask } = served();
    const kept = store();
    await read(ask, kept);
    state.sent = 0;
    expect((await read(ask, kept)).body).toEqual(bytes);
    expect(state.sent).toBe(0);
    Object.assign(state, { tag: '"b"', body: bytes.slice().reverse() });
    expect((await read(ask, kept)).body).toEqual(state.body);
  });

  it('that changes on the way comes whole in its new version, not half of each', async () => {
    const { state, ask } = served();
    const changed = bytes.slice().reverse();
    const got = await read(async (init) => {
      const r = await ask(init);
      Object.assign(state, { tag: '"b"', body: changed });
      return r;
    }, null);
    expect(got.body).toEqual(changed);
  });
});

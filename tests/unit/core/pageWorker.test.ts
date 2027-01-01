/** A worker whose file the network loses: whoever asked it for something is answered all the same, late. One whose file is no use says so. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startWorker } from '@/core/pageWorker';

/** What becomes of a worker's file, when a worker asked for it, and what the workers whose file came were given. */
let file: 'arrives' | 'is lost' | 'waits for a server that restarts' | 'is gone' | 'does not run';
let asked: number[];
let given: unknown[];
/** How long the page is at something else before it hears a worker, ms. */
let busy: number;

const ADDRESS = 'https://game.test/assets/worker-4f2a9c11.js';

/** A browser's worker: its file takes a while, and it answers `say:x` with `x` and cannot bear `bad`. */
class BrowserWorker {
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: object) => void) | null = null;
  private inbox: unknown[] | null = [];
  private ended = false;
  constructor(address: string) {
    expect(address).toBe(ADDRESS);
    asked.push(Date.now());
    setTimeout(() => {
      if (this.ended) return;
      if (file !== 'arrives') return this.tell(() => this.onerror?.({ type: 'error' }));
      const waiting = this.inbox!;
      this.inbox = null;
      this.tell(() => this.onmessage?.({ data: 'worker-arrived' }));
      for (const m of waiting) this.take(m);
    }, 10);
  }
  postMessage(message: unknown, transfer: Transferable[] = []): void {
    // (What is handed over is gone here, whether or not anybody receives it.)
    const crossed: unknown = structuredClone(message, { transfer });
    if (this.inbox) this.inbox.push(crossed);
    else this.take(crossed);
  }
  terminate(): void {
    this.ended = true;
  }
  private take(m: unknown): void {
    if (this.ended) return;
    given.push(m);
    if (m === 'bad') this.tell(() => this.onerror?.({ type: 'error', message: 'Uncaught Error: bad' }));
    else if (typeof m === 'string' && m.startsWith('say:')) this.tell(() => this.onmessage?.({ data: m.slice(4) }));
  }
  private tell(word: () => void): void {
    setTimeout(word, busy);
  }
}

const fetchFile = async (address: string): Promise<Response> => {
  expect(address).toBe(ADDRESS);
  if (file === 'is lost') throw new TypeError('Failed to fetch');
  return new Response('', { status: file === 'is gone' ? 404 : file === 'waits for a server that restarts' ? 503 : 200 });
};

const start = () => {
  const worker = startWorker((Worker) => new Worker(ADDRESS));
  const answers: unknown[] = [];
  const errors: string[] = [];
  worker.onmessage = (ev) => void answers.push(ev.data);
  worker.onerror = (ev) => void errors.push(ev.message);
  return { worker, answers, errors };
};

beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
  vi.stubGlobal('Worker', BrowserWorker);
  vi.stubGlobal('fetch', fetchFile);
  file = 'is lost';
  asked = [];
  given = [];
  busy = 0;
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('a worker whose file is lost on the way', () => {
  it('is given everything once and in order when the line is back, also what is handed over', async () => {
    const { worker, answers, errors } = start();
    const heights = new Float32Array([1, 2, 3]);
    worker.postMessage('say:first');
    worker.postMessage({ heights }, [heights.buffer]);
    worker.postMessage('say:second');
    await vi.advanceTimersByTimeAsync(20_000);
    worker.postMessage('say:third');
    expect(given).toEqual([]);
    file = 'arrives';
    await vi.advanceTimersByTimeAsync(5000);
    worker.postMessage('say:fourth');
    await vi.advanceTimersByTimeAsync(0);
    expect(given).toEqual(['say:first', { heights: new Float32Array([1, 2, 3]) }, 'say:second', 'say:third', 'say:fourth']);
    expect(answers).toEqual(['first', 'second', 'third', 'fourth']);
    expect(errors).toEqual([]);
  });

  it.each(['is lost', 'waits for a server that restarts'] as const)('is started for as long as its file %s, soon at first and every few seconds later', async (what) => {
    file = what;
    const { errors } = start();
    await vi.advanceTimersByTimeAsync(600_000);
    const pauses = asked.slice(1).map((at, i) => at - asked[i]!);
    expect(pauses[0]).toBeLessThan(500);
    expect(Math.max(...pauses)).toBeLessThan(5000);
    expect(pauses.length).toBeGreaterThan(100);
    expect(errors).toEqual([]);
  });

  it('is let go for good when nobody wants it any more: with its file on the way, just lost, and in a pause', async () => {
    busy = 40;
    for (const after of [5, 30, 100]) {
      const { worker, answers } = start();
      worker.postMessage('say:first');
      await vi.advanceTimersByTimeAsync(after);
      worker.terminate();
      const until = asked.length;
      file = 'arrives';
      await vi.advanceTimersByTimeAsync(60_000);
      expect(asked).toHaveLength(until);
      expect(answers).toEqual([]);
      file = 'is lost';
    }
  });
});

describe('a worker whose file will never do', () => {
  it.each(['is gone', 'does not run'] as const)('is reported within seconds and not started again, and whoever asks it something later hears so too: its file %s', async (what) => {
    file = what;
    const { worker, answers, errors } = start();
    worker.postMessage('say:first');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(errors).toHaveLength(1);
    const until = asked.length;
    file = 'arrives';
    await vi.advanceTimersByTimeAsync(600_000);
    expect(errors).toHaveLength(1);
    worker.postMessage('say:second');
    await vi.advanceTimersByTimeAsync(0);
    expect(errors).toHaveLength(2);
    expect(asked).toHaveLength(until);
    expect(answers).toEqual([]);
  });

  it('is reported after an outage too', async () => {
    const { errors } = start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(errors).toEqual([]);
    file = 'is gone';
    await vi.advanceTimersByTimeAsync(10_000);
    expect(errors).toHaveLength(1);
  });
});

describe('a worker whose file is here', () => {
  it('begins with what it was asked while the page is still busy', async () => {
    file = 'arrives';
    busy = 300;
    const { worker, answers } = start();
    worker.postMessage('say:first');
    await vi.advanceTimersByTimeAsync(10);
    expect(given).toEqual(['say:first']);
    await vi.advanceTimersByTimeAsync(300);
    expect(answers).toEqual(['first']);
  });

  it('that throws is reported each time and not started again, whether or not it has said anything', async () => {
    file = 'arrives';
    const { worker, answers, errors } = start();
    worker.postMessage('bad');
    await vi.advanceTimersByTimeAsync(10);
    worker.postMessage('bad');
    worker.postMessage('say:still here');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(errors).toEqual(['Uncaught Error: bad', 'Uncaught Error: bad']);
    expect(answers).toEqual(['still here']);
    expect(asked).toHaveLength(1);
  });
});

/** A worker whose file the network loses: whoever asked it for something is answered all the same, late. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startWorker } from '@/core/pageWorker';

/** Whether files arrive, when each was asked for, and what the workers whose file came were given. */
let line: 'up' | 'down';
let asked: number[];
let given: unknown[];
/** How long the page is at something else before it hears a worker, ms. */
let busy: number;

/** A browser's worker: its file takes a while, and it answers `say:x` with `x` and cannot bear `bad`. */
class BrowserWorker {
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: object) => void) | null = null;
  private inbox: unknown[] | null = [];
  private ended = false;
  constructor() {
    asked.push(Date.now());
    setTimeout(() => {
      if (this.ended) return;
      if (line === 'down') return this.tell(() => this.onerror?.({ type: 'error' }));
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

const start = () => {
  const worker = startWorker(() => new BrowserWorker() as unknown as Worker);
  const answers: unknown[] = [];
  const errors: string[] = [];
  worker.onmessage = (ev) => void answers.push(ev.data);
  worker.onerror = (ev) => void errors.push(ev.message);
  return { worker, answers, errors };
};

beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
  line = 'down';
  asked = [];
  given = [];
  busy = 0;
});
afterEach(() => void vi.useRealTimers());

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
    line = 'up';
    await vi.advanceTimersByTimeAsync(5000);
    worker.postMessage('say:fourth');
    await vi.advanceTimersByTimeAsync(0);
    expect(given).toEqual(['say:first', { heights: new Float32Array([1, 2, 3]) }, 'say:second', 'say:third', 'say:fourth']);
    expect(answers).toEqual(['first', 'second', 'third', 'fourth']);
    expect(errors).toEqual([]);
  });

  it('is asked for as long as the line is down, soon at first and every few seconds later', async () => {
    start();
    await vi.advanceTimersByTimeAsync(600_000);
    const pauses = asked.slice(1).map((at, i) => at - asked[i]!);
    expect(pauses[0]).toBeLessThan(500);
    expect(Math.max(...pauses)).toBeLessThan(5000);
    expect(asked.length).toBeLessThan(200);
  });

  it('is let go for good when nobody wants it any more: with its file on the way, just lost, and in a pause', async () => {
    busy = 40;
    for (const after of [5, 30, 100]) {
      const { worker, answers } = start();
      worker.postMessage('say:first');
      await vi.advanceTimersByTimeAsync(after);
      worker.terminate();
      const until = asked.length;
      line = 'up';
      await vi.advanceTimersByTimeAsync(60_000);
      expect(asked).toHaveLength(until);
      expect(answers).toEqual([]);
      line = 'down';
    }
  });
});

describe('a worker whose file is here', () => {
  it('begins with what it was asked while the page is still busy', async () => {
    line = 'up';
    busy = 300;
    const { worker, answers } = start();
    worker.postMessage('say:first');
    await vi.advanceTimersByTimeAsync(10);
    expect(given).toEqual(['say:first']);
    await vi.advanceTimersByTimeAsync(300);
    expect(answers).toEqual(['first']);
  });

  it('that throws is reported each time and not started again, whether or not it has said anything', async () => {
    line = 'up';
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

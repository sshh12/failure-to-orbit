/**
 * A worker of the page. Its file comes over the network like any other, but the browser asks for it once: if it, or a file it
 * imports, is lost on the way, the worker is dead, with all that was posted to it. Here it is then started anew, for as long as
 * the network is away, and given everything again. What a worker throws is a fault of the program: `onerror` hears of that alone.
 *
 * Until its first word a worker may be such a dead one, so what is posted before that is kept. A message that hands something
 * over (a port, a buffer) can be posted only once: it waits for that word, and what is posted after it waits behind it. Many
 * workers say nothing until they are asked, so each says `workerArrived()` as soon as its file runs.
 */
import { RETRY_FIRST_MS, RETRY_MOST_MS } from './pauses';

export interface PageWorker {
  onmessage: ((ev: MessageEvent) => void) | null;
  onerror: ((ev: ErrorEvent) => void) | null;
  postMessage(message: unknown, transfer?: Transferable[]): void;
  terminate(): void;
}

const ARRIVED = 'worker-arrived';

export function workerArrived(): void {
  self.postMessage(ARRIVED);
}

/** `make` spells out `new Worker(new URL('./x.ts', import.meta.url), { type: 'module' })`: by these words the bundler finds the file. */
export function startWorker(make: () => Worker): PageWorker {
  let worker: Worker;
  /** What was posted before the first word, and how many of it this start has been given. */
  let kept: { message: unknown; transfer: Transferable[] }[] | null = [];
  let given = 0;
  let pause = RETRY_FIRST_MS;
  let next: ReturnType<typeof setTimeout> | undefined;

  const give = (alive: boolean): void => {
    while (kept && given < kept.length && (alive || kept[given]!.transfer.length === 0)) {
      const { message, transfer } = kept[given++]!;
      worker.postMessage(message, transfer);
    }
  };
  const end = (): void => {
    worker.onmessage = worker.onerror = null;
    worker.terminate();
  };
  const start = (): void => {
    worker = make();
    worker.onmessage = (ev) => {
      give(true);
      kept = null;
      if (ev.data !== ARRIVED) its.onmessage?.(ev);
    };
    worker.onerror = (ev) => {
      // (What was thrown comes with a message, be it an empty one; the event of a file that did not come has none, in every browser.)
      if (!kept || ev.message !== undefined) return its.onerror?.(ev);
      end();
      next = setTimeout(start, pause);
      pause = Math.min(RETRY_MOST_MS, pause * 2);
    };
    given = 0;
    give(false);
  };
  const its: PageWorker = {
    onmessage: null,
    onerror: null,
    postMessage(message, transfer = []) {
      if (!kept) return worker.postMessage(message, transfer);
      kept.push({ message, transfer });
      give(false);
    },
    terminate() {
      clearTimeout(next);
      kept = null;
      end();
    },
  };
  start();
  return its;
}

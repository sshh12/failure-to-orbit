/**
 * A worker of the page. Its file comes over the network like any other, but the browser asks for it once: if it, or a file it
 * imports, is lost on the way, the worker is dead, with all that was posted to it. Here it is then started anew, for as long as
 * the network is away, and given everything again.
 *
 * The browser does not say why a worker did not start, so its file is then asked for by name. That tells a line that is down from
 * a file that will never do: the server has it no longer (the page is older than a deploy keeps files for), or it does not run.
 * No start follows then: `onerror` hears of it, and again for each later message, which nobody will answer. It also hears of what a
 * worker throws.
 *
 * Until its first word a worker may be such a dead one, so what is posted before that is kept. A message that hands something
 * over (a port, a buffer) can be posted only once: it waits for that word, and what is posted after it waits behind it. Many
 * workers say nothing until they are asked, so each says `workerArrived()` as soon as its file runs.
 */
import { askAgain, OutOfReach, refusal } from './patience';

export interface PageWorker {
  onmessage: ((ev: MessageEvent) => void) | null;
  onerror: ((ev: { message: string }) => void) | null;
  /** Leave the message as it is afterwards: it may be read later than now, and again. (A copy would cost the page as much as the posting does.) */
  postMessage(message: unknown, transfer?: Transferable[]): void;
  terminate(): void;
}

const ARRIVED = 'worker-arrived';

export function workerArrived(): void {
  self.postMessage(ARRIVED);
}

/** Its file is here, and the worker did not start: the line may have failed between the two, but not so many times. */
class NotStarted extends Error {}
const STARTS = 6;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * `make` spells out `new Worker(new URL('./x.ts', import.meta.url), { type: 'module' })`: by these words the bundler finds the file.
 * The `Worker` is the one it is handed, which notes the address: a browser's own does not tell it.
 */
export function startWorker(make: (Worker: typeof globalThis.Worker) => Worker): PageWorker {
  let worker: Worker;
  let address: string | URL;
  const Noting = class extends Worker {
    constructor(url: string | URL, options?: WorkerOptions) {
      super(url, options);
      address = url;
    }
  };
  /** What was posted before the first word, and how many of it this start has been given. Null: that word is here, or nobody waits for it. */
  let kept: { message: unknown; transfer: Transferable[] }[] | null = [];
  let given = 0;
  let starts = 0;
  let failed: { message: string } | null = null;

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
  /** Until its first word. */
  const start = (): Promise<void> =>
    new Promise((arrived, lost) => {
      worker = make(Noting);
      worker.onmessage = (ev) => {
        give(true);
        kept = null;
        arrived();
        if (ev.data !== ARRIVED) its.onmessage?.(ev);
      };
      worker.onerror = (ev) => {
        // (What was thrown comes with a message, be it an empty one; the event of a worker that did not start has none, in every browser.)
        if (!kept || ev.message !== undefined) return its.onerror?.(ev);
        end();
        lost();
      };
      given = 0;
      give(false);
    });
  const sayWhy = async (): Promise<never> => {
    const cut = (e: unknown): never => {
      throw new OutOfReach(String(e));
    };
    const res = await fetch(address).catch(cut);
    if (!res.ok) throw refusal("the worker's file", res);
    // (To the end, so that a browser that keeps it has it for the next start.)
    await res.arrayBuffer().catch(cut);
    throw new NotStarted("the worker's file came and does not run");
  };
  const its: PageWorker = {
    onmessage: null,
    onerror: null,
    postMessage(message, transfer = []) {
      if (failed) return queueMicrotask(() => failed && its.onerror?.(failed));
      if (!kept) return worker.postMessage(message, transfer);
      kept.push({ message, transfer });
      give(false);
    },
    terminate() {
      kept = failed = null;
      end();
    },
  };
  askAgain(
    async () => kept && start().catch(sayWhy),
    sleep,
    (e) => kept !== null && (e instanceof OutOfReach || (e instanceof NotStarted && ++starts < STARTS)),
  ).catch((e: Error) => {
    if (!kept) return;
    kept = null;
    failed = { message: e.message };
    its.onerror?.(failed);
  });
  return its;
}

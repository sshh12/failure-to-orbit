/**
 * THE KEEP-ALIVE FROM A WORKER (brief `netcode-client`: "hidden-tab keep-alive
 * from a worker"). A tab that is hidden gets no animation frame, and the timers of its page are throttled by
 * the browser (to once a second at once, to once a minute after some minutes). The session layer's pings,
 * its time sync and its loss timer run on the `Scheduler` it is given; on the page's own timers a hidden tab
 * would be declared lost (3 s without a frame, U16), its levers unlatched after ten seconds and its burn
 * ended. Timers in a dedicated worker are not throttled: `workerScheduler` is a `Scheduler` whose waits are
 * a worker's, the callbacks running on the page when the worker says the time has come.
 *
 * The worker is one line of code (`KEEP_ALIVE_WORKER_SOURCE`): the app makes it from a Blob URL
 * (`new Worker(URL.createObjectURL(new Blob([KEEP_ALIVE_WORKER_SOURCE])))`), so no file of the build has to
 * be a worker entry. In Node (the bots) the session is given a `RealScheduler`: nothing throttles it.
 */
import type { Scheduler, TimerHandle } from '@/net';

/**
 * The part of a `Worker` this module uses. (The handler's event is loosely typed so that a real `Worker`, whose
 * `onmessage` takes a `MessageEvent`, IS one: found when the first page passed one in; a handler reads `data`.)
 */
export interface WorkerLike {
  postMessage(message: unknown): void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  onmessage: ((this: any, event: any) => unknown) | null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  onerror?: ((this: any, event: any) => unknown) | null;
  terminate(): void;
}

/** The worker: it waits as it is told and says when a wait is over. */
export const KEEP_ALIVE_WORKER_SOURCE =
  'const t=new Map();onmessage=(e)=>{const m=e.data;if(m.clear){clearTimeout(t.get(m.id));t.delete(m.id);return}t.set(m.id,setTimeout(()=>{t.delete(m.id);postMessage({id:m.id})},m.delay))};';

/** A scheduler whose timers are a worker's. `now`: the page's clock (`performance.now`). `dispose` ends the worker; timers still waiting never fire. */
export function workerScheduler(worker: WorkerLike, now: () => number): Scheduler & { dispose(): void; readonly waiting: number } {
  const live = new Map<number, () => void>();
  let nextId = 1;
  worker.onmessage = (event: { data: unknown }) => {
    const id = (event.data as { id?: unknown } | null)?.id;
    if (typeof id !== 'number') return;
    const fn = live.get(id);
    if (!fn) return;
    live.delete(id);
    fn();
  };
  return {
    now,
    setTimer(delayMs: number, fn: () => void): TimerHandle {
      const id = nextId++;
      live.set(id, fn);
      worker.postMessage({ id, delay: Math.max(0, delayMs) });
      return { id };
    },
    clearTimer(handle: TimerHandle | null): void {
      if (!handle || !live.delete(handle.id)) return;
      worker.postMessage({ id: handle.id, clear: true });
    },
    dispose(): void {
      live.clear();
      worker.onmessage = null;
      worker.terminate();
    },
    get waiting(): number {
      return live.size;
    },
  };
}

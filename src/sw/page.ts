/**
 * The page's side of the service worker (sw.ts). It is registered when the game stands, never beside its start: what it
 * keeps is what the page has just loaded, and until then the line has better things to carry.
 */
import { OPEN, TAKE } from './take';

const WORKER = '/sw.js';
/** How often a page that is open for long looks whether it may let a waiting worker take over, ms. */
const LOOK_MS = 30_000;
/** A page that leaves for its newer version waits this long for the worker that has it, ms. */
const NEWEST_MS = 8000;

const workers = (): ServiceWorkerContainer | null => ('serviceWorker' in navigator ? navigator.serviceWorker : null);

/** Keep the game for the next visit; `mayChange`: whether a newer worker may take over now (not under a flight). */
export async function keepGame(mayChange: () => boolean): Promise<void> {
  const registration = await workers()?.register(WORKER, { updateViaCache: 'none' });
  if (!registration) return;
  const look = (): void => {
    if (registration.waiting && mayChange()) registration.waiting.postMessage(TAKE);
  };
  look();
  registration.addEventListener('updatefound', () => registration.installing?.addEventListener('statechange', look));
  setInterval(look, LOOK_MS);
}

/** The worker of the build that is up now, in charge: the next load of the page is of that build. Returns within NEWEST_MS, whatever became of it. */
export async function newestWorker(): Promise<void> {
  const container = workers();
  const registration = await container?.getRegistration();
  if (!container || !registration?.active) return;
  const taken = new Promise<void>((resolve) => container.addEventListener('controllerchange', () => resolve(), { once: true }));
  const work = async (): Promise<void> => {
    await registration.update();
    // (One that installs is newer than one that waits.)
    const next = registration.installing ?? registration.waiting;
    if (!next) return;
    if (next.state === 'installing') {
      await new Promise<void>((resolve) => next.addEventListener('statechange', () => resolve(), { once: true }));
    }
    if (next.state !== 'installed') return;
    next.postMessage(OPEN);
    next.postMessage(TAKE);
    await taken;
  };
  await Promise.race([work().catch(() => undefined), new Promise((resolve) => setTimeout(resolve, NEWEST_MS))]);
}

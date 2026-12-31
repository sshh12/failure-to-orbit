/**
 * The service worker, `/sw.js` of a built page (tools/server/swPlugin.ts puts the build in front of it). On a return visit the
 * game's files come from the device, and without a network the page still opens with its menu. Everything it decides is in
 * keeper.ts. A NEW WORKER WAITS until a page asks it to take over: nothing changes under a flight.
 */
import { createKeeper, type KeptBuild } from './keeper';
import { OPEN, TAKE } from './take';

/** (The types of a worker's own scope and those of a page's cannot be had in one program: here is what this file uses of them.) */
interface Extendable {
  waitUntil(work: Promise<unknown>): void;
}
interface WorkerScope {
  FTO_BUILD: KeptBuild;
  registration: { navigationPreload?: { enable(): Promise<void> } };
  clients: { claim(): Promise<void> };
  skipWaiting(): Promise<void>;
  addEventListener(type: 'install' | 'activate', on: (e: Extendable) => void): void;
  addEventListener(type: 'message', on: (e: Extendable & { data: unknown }) => void): void;
  addEventListener(type: 'fetch', on: (e: Extendable & { request: Request; preloadResponse?: Promise<Response | undefined>; respondWith(answer: Promise<Response>): void }) => void): void;
}
const scope = self as unknown as WorkerScope;

/** (Browsers give a site on a phone less room, and take all of it back when it asks for more.) */
const PACK_BYTES = /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent) ? 60e6 : 300e6;

const keeper = createKeeper({
  build: scope.FTO_BUILD,
  origin: location.origin,
  caches,
  fetch: (input, init) => fetch(input, init),
  wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
  hash: async (bytes) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes), 0, 16), (b) => b.toString(16).padStart(2, '0')).join(''),
  packBytes: PACK_BYTES,
});

scope.addEventListener('install', (e) => e.waitUntil(keeper.install()));
scope.addEventListener('activate', (e) => e.waitUntil(Promise.all([keeper.activate(), scope.clients.claim(), scope.registration.navigationPreload?.enable()])));
scope.addEventListener('message', (e) => {
  if (e.data === OPEN) keeper.openNext();
  if (e.data === TAKE) e.waitUntil(scope.skipWaiting());
});
scope.addEventListener('fetch', (e) => {
  const answer = keeper.answer(e.request, e.preloadResponse, (work) => e.waitUntil(work));
  if (answer) e.respondWith(answer);
});

/** What the universe link needs of a browser: its fetch, its socket, a clock a hidden tab does not slow, its key store, a worker for the plans. */
import { KEEP_ALIVE_WORKER_SOURCE, workerScheduler } from '@/client/net';
import { DeviceIdentity, indexedDbStorage, memoryStorage, type TabChannel } from '@/client/identity';
import { planBodiesOf, workerProvider } from '@/client/planning';
import type { DefLibrary } from '@/core/contracts/defs';
import { connectWebSocket } from '@/net';
import type { UniversePlatform } from './universeLink';

/** The tabs of this browser profile: they tell each other that the same account is open twice. */
function tabChannel(): TabChannel | null {
  if (typeof BroadcastChannel === 'undefined') return null;
  const bus = new BroadcastChannel('fto-identity');
  return { post: (m) => bus.postMessage(m), listen: (handler) => (bus.onmessage = (e) => handler(e.data)), close: () => bus.close() };
}

function tabStorage(): Storage | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

/** `fetchFn`: the platform's own `fetch`, bound. `reload`: how the page leaves for its newer version. */
export function browserPlatform(defs: DefLibrary, fetchFn: typeof fetch, endpointsUrl: string, reload: () => void): UniversePlatform {
  const timers = new Worker(URL.createObjectURL(new Blob([KEEP_ALIVE_WORKER_SOURCE], { type: 'text/javascript' })));
  const tabs = tabChannel();
  return {
    fetch: (url, init) => fetchFn(url, init as RequestInit),
    endpointsUrl,
    openSocket: connectWebSocket,
    scheduler: workerScheduler(timers, () => performance.now()),
    small: window.matchMedia('(pointer: coarse)').matches,
    random: Math.random,
    async openIdentity(api) {
      const open = (storage: ReturnType<typeof memoryStorage>): Promise<DeviceIdentity> => DeviceIdentity.open({ storage, api, subtle: crypto.subtle, ...(tabs ? { tabs } : {}) });
      try {
        return await open(indexedDbStorage(indexedDB, navigator.storage ?? null));
      } catch {
        // A browser without a key store (some private windows): the account lasts as long as the page.
        return open(memoryStorage());
      }
    },
    planner: () => workerProvider(new Worker(new URL('../client/planning/worker.ts', import.meta.url), { type: 'module' }), planBodiesOf(defs)),
    tab: tabStorage(),
    reload,
  };
}

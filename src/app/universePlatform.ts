/** What the universe link needs of a browser: its fetch, its socket, a clock a hidden tab does not slow, its key store. */
import { KEEP_ALIVE_WORKER_SOURCE, workerScheduler } from '@/client/net/keepAlive';
import { DeviceIdentity, indexedDbStorage, memoryStorage, pageCookie, type TabChannel } from '@/client/identity';
import { connectWebSocket } from '@/net';
import type { UniversePlatform } from './universeLink';

/** The tabs of this browser profile: they tell each other that the same account is open twice. */
function tabChannel(): TabChannel | null {
  if (typeof BroadcastChannel === 'undefined') return null;
  const bus = new BroadcastChannel('fto-identity');
  return { post: (m) => bus.postMessage(m), listen: (handler) => (bus.onmessage = (e) => handler(e.data)), close: () => bus.close() };
}

/**
 * Whether this is the page as it was installed (true) or the browser it may be installed from (false); null: one is the
 * other's window, with the same storage. Only Safari's engine keeps the two apart, and only it knows these events.
 */
function installedApart(): boolean | null {
  if (!('GestureEvent' in window)) return null;
  return (navigator as { standalone?: boolean }).standalone === true || window.matchMedia('(display-mode: standalone)').matches;
}

function tabStorage(): Storage | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

/** `fetchFn`: the platform's own `fetch`, bound. `reload`: how the page leaves for its newer version. */
export function browserPlatform(fetchFn: typeof fetch, endpointsUrl: string, reload: () => void): UniversePlatform {
  const timers = new Worker(URL.createObjectURL(new Blob([KEEP_ALIVE_WORKER_SOURCE], { type: 'text/javascript' })));
  const tabs = tabChannel();
  const get: UniversePlatform['fetch'] = (url, init) => fetchFn(url, init as RequestInit);
  const installed = installedApart();
  return {
    fetch: get,
    ...(installed !== null ? { apart: { installed, cookie: pageCookie(get, endpointsUrl) } } : {}),
    endpointsUrl,
    openSocket: connectWebSocket,
    scheduler: workerScheduler(timers, () => performance.now()),
    small: window.matchMedia('(pointer: coarse)').matches,
    random: Math.random,
    online: () => navigator.onLine,
    async openIdentity(api) {
      const open = (storage: ReturnType<typeof memoryStorage>): Promise<DeviceIdentity> => DeviceIdentity.open({ storage, api, subtle: crypto.subtle, ...(tabs ? { tabs } : {}) });
      try {
        return await open(indexedDbStorage(indexedDB, navigator.storage ?? null));
      } catch {
        // A browser without a key store (some private windows): the account lasts as long as the page.
        return open(memoryStorage());
      }
    },
    tab: tabStorage(),
    reload,
  };
}

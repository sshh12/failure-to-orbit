/**
 * A LINE OF A GIVEN SPEED AND WHAT CROSSES IT: Chrome's own emulation for the page, its workers and its service worker, with every
 * request counted.
 *
 * What the emulation does not do: each worker has the whole width of the line for itself, so what one fetches beside the page is as
 * if the line were wider; a service worker that is started again is found only after its first requests; a socket is held back in
 * time and width, its opening is not.
 */
import type { Browser, CDPSession, Page } from '@playwright/test';

export interface Line {
  /** Bits a second. */
  down: number;
  up: number;
  /** Of one request, ms. */
  latency: number;
}

export const LINES = {
  'slow 4G': { down: 1.6e6, up: 0.75e6, latency: 150 },
  '4G': { down: 9e6, up: 3e6, latency: 70 },
  home: { down: 50e6, up: 10e6, latency: 20 },
  office: { down: 300e6, up: 100e6, latency: 5 },
} as const satisfies Record<string, Line>;

export interface Crossing {
  /** The address without its origin; for a worker's the worker in front. */
  url: string;
  bytes: number;
  /** When it was asked for, had its first byte and was in, by this process's clock, ms; 0: not yet. */
  asked: number;
  first: number;
  done: number;
}

export interface Meter {
  files: Crossing[];
  /** From now on, as if nothing had crossed before. */
  reset(): void;
  kilobytes(): number;
}

interface Heard {
  method: string;
  params: {
    requestId: string;
    request?: { url: string };
    response?: { fromDiskCache?: boolean; fromServiceWorker?: boolean };
    dataLength?: number;
    encodedDataLength?: number;
  };
}

export async function emulate(page: Page, line: Line): Promise<Meter> {
  const conditions = { offline: false, downloadThroughput: line.down / 8, uploadThroughput: line.up / 8, latency: line.latency };
  let files = new Map<string, Crossing>();
  /** Of a source of requests: the page, or a worker of it. */
  const listen = (who: string) => ({ method, params }: Heard): void => {
    const key = `${who} ${params.requestId}`;
    if (method === 'Network.requestWillBeSent') {
      const url = params.request!.url;
      if (url.startsWith('http')) files.set(key, { url: who + new URL(url).pathname, bytes: 0, asked: Date.now(), first: 0, done: 0 });
      return;
    }
    const f = files.get(key);
    if (!f) return;
    // (What a cache or the service worker has crossed the line another time, or is counted as the worker's.)
    if (method === 'Network.requestServedFromCache' || params.response?.fromDiskCache || params.response?.fromServiceWorker) files.delete(key);
    else if (method === 'Network.responseReceived') f.first = Date.now();
    else if (method === 'Network.dataReceived') f.bytes += params.encodedDataLength ?? 0;
    else if (method === 'Network.loadingFinished') Object.assign(f, { bytes: Math.max(f.bytes, params.encodedDataLength ?? 0), done: Date.now() });
  };
  /** The workers that `cdp` is told of. Their sessions are Chrome's nested ones: Playwright has no handle for them. */
  const known = new Set<string>();
  const workersOf = (cdp: CDPSession): void => {
    const heard = new Map<string, (e: Heard) => void>();
    cdp.on('Target.attachedToTarget', ({ sessionId, targetInfo }) => {
      if (!/worker/.test(targetInfo.type)) return;
      // (The service worker's is told of twice: by the page's session and by the browser's.)
      if (!known.has(targetInfo.targetId)) heard.set(sessionId, listen(`${targetInfo.type === 'service_worker' ? 'kept' : targetInfo.title || 'worker'} `));
      known.add(targetInfo.targetId);
      ['Network.enable', 'Network.emulateNetworkConditions', 'Runtime.runIfWaitingForDebugger'].forEach((method, id) => {
        const message = JSON.stringify({ id, method, params: method.endsWith('Conditions') ? conditions : {} });
        cdp.send('Target.sendMessageToTarget', { sessionId, message }).catch(() => undefined);
      });
    });
    cdp.on('Target.receivedMessageFromTarget', ({ sessionId, message }) => {
      const said = JSON.parse(message) as Partial<Heard>;
      if (said.method?.startsWith('Network.')) heard.get(sessionId)?.(said as Heard);
    });
  };

  const cdp = await page.context().newCDPSession(page);
  const own = listen('');
  for (const method of ['requestWillBeSent', 'requestServedFromCache', 'responseReceived', 'dataReceived', 'loadingFinished'] as const) cdp.on(`Network.${method}`, (params) => own({ method: `Network.${method}`, params }));
  workersOf(cdp);
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions', conditions);
  await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: false });

  const all = await (page.context().browser() as Browser).newBrowserCDPSession();
  workersOf(all);
  all.on('Target.targetCreated', ({ targetInfo }) => {
    if (targetInfo.type === 'service_worker') all.send('Target.attachToTarget', { targetId: targetInfo.targetId, flatten: false }).catch(() => undefined);
  });
  await all.send('Target.setDiscoverTargets', { discover: true });

  return {
    get files() {
      return [...files.values()];
    },
    reset() {
      files = new Map();
    },
    kilobytes: () => [...files.values()].reduce((n, f) => n + f.bytes, 0) / 1000,
  };
}

/** What a page of the game has of its browser and its server, on a rig's virtual clock: HTTP documents, the account routes and the socket. */
import type { UniversePlatform } from '@/app/universeLink';
import { DeferredTransport, type HttpResponse } from '@/client/endpoints';
import { DeviceIdentity, memoryStorage, type IdentityStorage } from '@/client/identity';
import { DEFAULT_UNIVERSE_RULES } from '@/core/contracts/net';
import { createLoopbackPair, injectTransport, roundTripProfile } from '@/net';
import type { AccountService } from '../../../unit/client/accountService';
import type { ShardRig } from './shard';
import { seeded, type World } from './world';

export interface PageLine {
  rttMs: number;
  bytesPerMs: number;
}

const json = (status: number, body: unknown): HttpResponse => ({ status, headers: { get: () => null }, json: () => Promise.resolve(body), arrayBuffer: () => Promise.reject(new Error('JSON only')) });

/** `line`: what the player's line does to every request and to the socket; null: they are answered at once. */
export function rigPlatform(world: World<ShardRig>, service: AccountService, line: PageLine | null = null, storage: IdentityStorage = memoryStorage(), reload: () => void = () => undefined): UniversePlatform {
  const { scheduler, server } = world;
  const met = new Set(['https://page']);
  /** When the line is free for the next answer's bytes. */
  let free = 0;
  const later = (ms: number): Promise<void> => new Promise((resolve) => void scheduler.setTimer(ms, resolve));

  const answer = async (url: string, init?: Parameters<UniversePlatform['fetch']>[1]): Promise<HttpResponse> => {
    const { origin, pathname } = new URL(url);
    if (origin === 'https://page') return json(200, { v: 1, build: server.build, gate: ['wss://game'], api: ['https://game'], pub: ['https://pub'], bootPack: { url: 'https://pack', hash: 'h', bytes: 1 } });
    if (pathname === '/status.json')
      return json(200, { pollAfterS: 4, state: 'open', build: server.build, defsHash: server.defsHash, rulesId: DEFAULT_UNIVERSE_RULES.id, rulesVersion: DEFAULT_UNIVERSE_RULES.version, liveTick: server.u.liveTick(), online: 0, softCap: 20, tiles: {} });
    if (pathname === '/live.json') return json(200, { pollAfterS: 4, lobbies: [], summary: { online: 1, inFlight: 0, byBody: {} }, feed: [], pads: Object.keys(world.defs.sites).flatMap((site) => server.u.padStates(site)) });
    if (origin === 'https://game') return service.fetch(`api://a${pathname}`, init);
    return json(404, {});
  };
  /** One request: the connection where the host is new, the way there and back, and the bytes behind those already coming. */
  const slow = async (url: string, { rttMs, bytesPerMs }: PageLine, ask: () => Promise<HttpResponse>): Promise<HttpResponse> => {
    const { origin } = new URL(url);
    const greeting = met.has(origin) ? 0 : 2 * rttMs;
    met.add(origin);
    await later(greeting + rttMs / 2);
    const res = await ask();
    free = Math.max(free, scheduler.now()) + (400 + JSON.stringify(await res.json()).length) / bytesPerMs;
    await later(free - scheduler.now() + rttMs / 2);
    return res;
  };
  return {
    fetch: (url, init) => (line ? slow(url, line, () => answer(url, init)) : answer(url, init)),
    endpointsUrl: 'https://page/endpoints.json',
    openSocket: () =>
      new DeferredTransport(
        async () => {
          // (TCP, TLS and the upgrade are a round trip each; then the socket's own bytes.)
          if (line) await later(3 * line.rttMs);
          const [here, there] = createLoopbackPair(scheduler);
          server.accept(there);
          return line ? injectTransport(here, roundTripProfile(line.rttMs, { bytesPerSecond: line.bytesPerMs * 1000 }), scheduler) : here;
        },
        (fn) => void scheduler.setTimer(0, fn),
      ),
    scheduler,
    random: seeded(7),
    openIdentity: (api) => DeviceIdentity.open({ storage, api, subtle: globalThis.crypto.subtle }),
    tab: null,
    reload,
  };
}

/** What a step leaves for work outside the virtual clock, ms: stated, since a timer of 0 is 1 ms on one system and 15 on another. */
const REAL_MS = 10;
/**
 * Time passes until `done`; the seconds it took. Keys and signatures are made outside the virtual clock: it stands still
 * for them between two steps, and with the short step no time that counts passes while they are made.
 */
export async function until(world: World<ShardRig>, done: () => boolean, most: number, { step = 1 / 30, each }: { step?: number; each?: () => void } = {}): Promise<number> {
  const from = world.scheduler.now();
  while (!done()) {
    if (world.scheduler.now() - from > most * 1000) throw new Error(`it did not come within ${most} s`);
    for (let k = 0; k < (step < 0.01 ? 4 : 1); k++) await new Promise((resolve) => setTimeout(resolve, REAL_MS));
    await world.run(step);
    each?.();
  }
  return (world.scheduler.now() - from) / 1000;
}

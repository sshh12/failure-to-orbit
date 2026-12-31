/**
 * What a session is sent of what is near it: nothing of what is parked, once it was told; the craft it follows at the full rate
 * whatever else is about; the ship beside a pilot at the rate of the rules.
 *
 *   NET=1 npx vitest run tests/net/server/near.test.ts                                              the first two, in process
 *   npm run stack -- --fresh --rules=default -- npm run test:net -- tests/net/server/near.test.ts   all, over real sockets too
 */
import { webcrypto } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ClientLink, createNetStores, WATCH_RATES } from '@/client/link';
import { NetSession } from '@/client/net';
import type { DefLibrary } from '@/core/contracts/defs';
import { DEFAULT_UNIVERSE_RULES } from '@/core/contracts/net';
import type { SimSnapshot } from '@/core/contracts/sim';
import type { SessionRates, View } from '@/core/contracts/view';
import type { ServerMessage } from '@/core/contracts/wire';
import { homeMoonId } from '@/core/defs/home';
import { ClientDriver, ClientSession, connectWebSocket, createLoopbackPair, ManualScheduler, RealScheduler } from '@/net';
import { proofBytes } from '../../../server/gate/identity';
import { loadLibrary } from '../../../tools/sim/realWorld';
import type { SeedOrbit } from '../../../server/link/messages';
import { EPOCH } from '../../universe/fixtures';
import type { HostRig } from '../../universe/hostRig';
import { stand } from '../../universe/parked';
import { flatTerrain } from '../../unit/session/fixtures';
import { ShardRig } from '../client/harness/shard';
import { WireClient } from './client';
import { ops, SCENARIO, seed } from './script';
import { endpoints, sleep, until } from './stack';

const APART_M = 1500;
const ALTITUDE_M = 400_000;
const WATCH_S = 12;
const SHIP = { vehicleId: 'solstice-kestrel', stagesAlreadyFired: 4 };
const TIER: ReadonlySet<string> = new Set(['near', 'nearSet', 'nearOrigin', 'frames']);

const inOrbit = (bodyId: string, trueAnomalyDeg: number): SeedOrbit => ({ bodyId, periapsisAltitude: ALTITUDE_M, apoapsisAltitude: ALTITUDE_M, inclinationDeg: 20, lanDeg: 0, argPeDeg: 0, trueAnomalyDeg });
const siteBody = (defs: DefLibrary): string => defs.sites[defs.scenarios[SCENARIO]!.site]!.bodyId;
/** Degrees along the orbit that are `m` metres. */
const along = (defs: DefLibrary, bodyId: string, m: number): number => (m / (defs.bodies[bodyId]!.radius + ALTITUDE_M)) * (180 / Math.PI);

/** The product's shard behind the product's gateway on a clock the test moves, and sessions that only look. */
class Watched {
  readonly scheduler = new ManualScheduler();
  readonly server: ShardRig;
  private passes = 0;

  constructor(readonly defs: DefLibrary) {
    this.server = new ShardRig({ defs, rules: DEFAULT_UNIVERSE_RULES, scheduler: this.scheduler, epochTick: EPOCH });
  }

  /** Somebody who takes no seat. `heard`: each message with when it came, ms; `bytes`: of each frame. */
  look(accountId: string, view: View, rates: SessionRates): { heard: { ms: number; m: ServerMessage }[]; bytes: { ms: number; n: number }[] } {
    const heard: { ms: number; m: ServerMessage }[] = [];
    const bytes: { ms: number; n: number }[] = [];
    const session = new ClientSession({ build: this.server.build, defsHash: this.server.defsHash, cpuScore: null, accountId, random: () => 0.5, rates });
    session.view(view);
    new ClientDriver({
      session,
      scheduler: this.scheduler,
      connect: () => {
        const [here, there] = createLoopbackPair(this.scheduler);
        this.server.accept(there);
        const handled = here.setHandler.bind(here);
        here.setHandler = (h) =>
          handled(
            h && {
              ...h,
              frame: (b) => {
                bytes.push({ ms: this.scheduler.now(), n: b.byteLength });
                h.frame(b);
              },
            },
          );
        return here;
      },
      sign: async () => new Uint8Array(64),
      onMessage: (m) => heard.push({ ms: this.scheduler.now(), m }),
      onError: (e) => {
        throw e;
      },
    }).start();
    return { heard, bytes };
  }

  async run(seconds: number): Promise<void> {
    for (const until = this.passes + Math.round(seconds * 30); this.passes < until; ) {
      this.scheduler.advanceTo((++this.passes * 1000) / 30);
      for (let k = 0; k < 4; k++) await Promise.resolve();
      await this.server.pump();
    }
  }
}

describe('what is near somebody who looks', () => {
  it('a hundred parked craft are told once, within the first second, and cost nothing after it', async () => {
    const w = new Watched(await loadLibrary());
    await w.server.start();
    const { u, host } = w.server;
    const moon = homeMoonId(w.defs)!;
    const field = { defs: w.defs, system: u.system, u, host, moon } as unknown as HostRig;
    for (let i = 0; i < 100; i++) stand(field, `p-${i}`, 'owner', Math.floor(i / 10) * 200, (i % 10) * 200);
    await w.run(1);
    const { heard, bytes } = w.look('ann', { mode: 'follow', craft: 'p-55' }, { kind: 'play', budget: 60_000, islandHz: 30, nearHz: 20, peopleHz: 20 });
    await w.run(12);
    const tier = heard.filter(({ m }) => TIER.has(m.type));
    const first = tier[0]!.ms;
    const said = tier.flatMap(({ ms, m }) => (m.type === 'nearSet' ? m.entries.map((e) => ({ ms, e })) : []));
    expect(said.filter(({ e }) => e.is === 'came')).toHaveLength(100);
    expect(said.filter(({ e }) => e.is === 'rest')).toHaveLength(100);
    expect(tier.filter(({ m }) => m.type === 'near')).toEqual([]);
    expect(tier.filter(({ ms }) => ms > first + 1000)).toEqual([]);
    const after = bytes.filter(({ ms }) => ms > first + 1000).reduce((n, b) => n + b.n, 0) / ((w.scheduler.now() - first - 1000) / 1000);
    const told = bytes.filter(({ ms }) => ms <= first + 1000).reduce((n, b) => n + b.n, 0);
    console.log(`a hundred parked craft: ${told} bytes of everything in the first second, then ${after.toFixed(0)} a second on the socket, none of them of the craft`);
  });

  it('the craft that is followed comes twenty times a second at 8 kB a second, with thirty others flying about it', async () => {
    const defs = await loadLibrary();
    const w = new Watched(defs);
    await w.server.start();
    const bodyId = siteBody(defs);
    const { made } = await w.server.seed(...Array.from({ length: 31 }, (_, i) => ({ form: 'vehicles' as const, orbit: inOrbit(bodyId, i * along(defs, bodyId, APART_M)), crafts: [{ ...SHIP, ownerId: `acc-${i}`, name: `S${i}` }] })));
    const ships = made.map((m) => (m.ok ? m : (undefined as never)));
    const { u, host } = w.server;
    // (Each of the others is flown, so none may be told by its conic alone.)
    for (let i = 1; i < ships.length; i++) {
      u.connect(`acc-${i}`, `PILOT${i}`);
      expect(u.attach(`acc-${i}`, ships[i]!.vesselId, null)).toMatchObject({ ok: true });
    }
    host.settle();
    const rates: SessionRates = { kind: 'play', budget: 8000, islandHz: 10, nearHz: 20, peopleHz: 5 };
    const { heard, bytes } = w.look('ann', { mode: 'follow', craft: ships[0]!.craftIds[0]! }, rates);
    await w.run(5);
    const from = w.scheduler.now();
    await w.run(20);
    const since = heard.filter(({ ms }) => ms > from);
    const samplesOf = (id: string): number[] => since.filter(({ m }) => m.type === 'near' && m.vessels.some((v) => v.id === id)).map(({ ms }) => ms);
    const followed = samplesOf(ships[0]!.vesselId);
    const perSecond = bytes.filter(({ ms }) => ms > from).reduce((n, b) => n + b.n, 0) / 20;
    const gaps = ships.slice(1).map(({ vesselId }) => {
      const at = [from, ...samplesOf(vesselId), w.scheduler.now()];
      return Math.max(...at.slice(1).map((x, i) => x - at[i]!));
    });
    console.log(`followed: ${(followed.length / 20).toFixed(1)} samples a second in ${perSecond.toFixed(0)} bytes a second; of the thirty others none unheard for longer than ${(Math.max(...gaps) / 1000).toFixed(1)} s`);
    expect(followed.length / 20).toBeGreaterThan(19);
    expect(perSecond).toBeLessThan(8000);
    expect(Math.max(...gaps)).toBeLessThan(5000);
  });
});

/** Eve's page, which only looks on: the session of the game itself over a real socket, with an account and a key of its own. */
async function watching(defs: DefLibrary, build: string, defsHash: string): Promise<{ session: NetSession; frame(): SimSnapshot; close(): void }> {
  const key = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const publicKey = Buffer.from(await webcrypto.subtle.exportKey('raw', key.publicKey)).toString('base64');
  const res = await fetch(`${endpoints().api[0]}/api/account`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ callsign: `EVE${Date.now() % 100000}`, publicKey }) });
  const { accountId } = (await res.json()) as { accountId: string };
  const link = new ClientLink({
    scheduler: new RealScheduler(),
    connect: () => connectWebSocket(endpoints().gate[0]!),
    identity: { accountId, sign: async (nonce, serverId, signed) => new Uint8Array(await webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key.privateKey, proofBytes(nonce, serverId, signed))) },
    build,
    defsHash,
    random: Math.random,
    rates: WATCH_RATES,
    stores: createNetStores(),
  });
  const session = new NetSession({ link, defs, terrain: flatTerrain(defs) });
  link.start();
  return {
    session,
    frame: () => {
      session.advance(1 / 60);
      return session.snapshot();
    },
    close: () => {
      link.leave();
      session.dispose();
    },
  };
}

describe.skipIf(!process.env.STACK_ENDPOINTS)('over real sockets', () => {
  it('a page that only looks on sees the ship it follows fly, the last of those it steps through, and what is left when that one ends', async () => {
    const defs = await loadLibrary();
    const bodyId = siteBody(defs);
    const { buildId } = (await (await fetch(`${endpoints().api[0]}/healthz`)).json()) as { buildId: string };
    await until('the game process active', async () => (await ops()).state === 'active', 60_000, 200);
    const { defsHash } = await ops();
    const pilot = await WireClient.create(`SEEN${Date.now() % 100000}`, buildId, defsHash);
    const page = await watching(defs, buildId, defsHash);
    const watchers = async (): Promise<number> => ((await ops()) as unknown as { admission: { watching: number } }).admission.watching;
    try {
      pilot.connect();
      await pilot.untilOnline(20_000);
      // Six far apart, and one more close beside the last of them.
      const degrees = [0, 40, 80, 120, 160, 200, 200 + along(defs, bodyId, APART_M)];
      const ships = (await seed(degrees.map((at) => ({ form: 'vehicles', orbit: inOrbit(bodyId, at), crafts: [{ ...SHIP, ownerId: pilot.accountId, name: pilot.callsign }] })))).map((s) => s.vesselId);
      const [last, beside] = ships.slice(-2) as [string, string];
      // (Of these alone: whoever still sits in a ship of another suite is shown at any distance.)
      const drawn = (): string[] => page.frame().vessels.map((v) => v.id).filter((id) => ships.includes(id)).sort();
      page.session.look({ mode: 'follow', craft: ships[0]! });
      await until('the first ship in the picture', () => drawn().join() === ships[0], 20_000, 16);
      expect(await watchers()).toBe(1);
      expect((await ops()).gateway!.online).toBe(1);
      for (const craft of ships.slice(1, -1)) {
        page.session.look({ mode: 'follow', craft });
        page.frame();
        await sleep(30);
      }
      await until('the last ship in the picture, and the one beside it', () => drawn().join() === [last, beside].sort().join(), 10_000, 16);
      let without = 0;
      pilot.scrap(last);
      await until('the last ship gone', () => {
        const now = drawn();
        if (!now.includes(beside)) without++;
        return !now.includes(last);
      }, 20_000, 16);
      for (const end = Date.now() + 6000; Date.now() < end; await sleep(16)) if (!drawn().includes(beside)) without++;
      expect(without).toBe(0);
      page.session.away(true);
      await until('the page let go', async () => (await watchers()) === 0, 40_000, 200);
      expect(page.session.stores.link.get().state).not.toBe('online');
    } finally {
      pilot.stop();
      page.close();
    }
  });

  it('the ship beside a pilot is sampled at the rate of the rules, for both of them', async () => {
    const defs = await loadLibrary();
    const bodyId = siteBody(defs);
    const health = (await (await fetch(`${endpoints().api[0]}/healthz`)).json()) as { buildId: string };
    await until('the game process active', async () => (await ops()).state === 'active', 60_000, 200);
    const first = await ops();
    const clients: WireClient[] = [];
    try {
      for (const tag of ['NEARA', 'NEARB']) {
        const client = await WireClient.create(`${tag}${Date.now() % 100000}`, health.buildId, first.defsHash);
        clients.push(client);
        client.connect();
        await client.untilOnline(20_000);
      }
      const ships = await seed(clients.map((c, i) => ({ form: 'vehicles', orbit: inOrbit(bodyId, i * along(defs, bodyId, APART_M)), crafts: [{ ...SHIP, ownerId: c.accountId, name: c.callsign }] })));
      const told = [0, 0];
      for (const [i, client] of clients.entries()) {
        const seat = client.sendAttach(ships[i]!.vesselId);
        await until(`the seat of ${client.callsign}`, () => client.answerTo(seat) !== null, 20_000, 20);
        expect(client.answerTo(seat)).toMatchObject({ ok: true });
        const other = ships[1 - i]!.vesselId;
        client.onMessage = (m) => {
          if (m.type === 'near' && m.band === 'near' && m.vessels.some((v) => v.id === other)) told[i]!++;
        };
      }
      await until('both pilots to see the other ship', () => told.every((n) => n > 0), 10_000, 20);
      const before = [...told];
      await sleep(WATCH_S * 1000);
      const perSecond = told.map((n, i) => (n - before[i]!) / WATCH_S);
      console.log(`samples a second of the ship beside: ${perSecond.map((n) => n.toFixed(1)).join(' and ')}`);
      for (const n of perSecond) expect(n).toBeGreaterThan(DEFAULT_UNIVERSE_RULES.limits.nearRate * 0.8);
    } finally {
      for (const c of clients) c.stop();
    }
  });
});

/**
 * How often a pilot is told where the ship beside them is: two ships on one orbit, 1.5 km apart (each in an island of
 * its own), their pilots seated, over real sockets and on the server's real timers.
 *
 *   npm run stack -- --fresh --rules=default -- npm run test:net -- tests/net/server/near.test.ts
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_UNIVERSE_RULES } from '@/core/contracts/net';
import { loadLibrary } from '../../../tools/sim/realWorld';
import { WireClient } from './client';
import { ops, SCENARIO, seed } from './script';
import { endpoints, sleep, until } from './stack';

const APART_M = 1500;
const ALTITUDE_M = 400_000;
const WATCH_S = 12;

describe('the ship beside a pilot', () => {
  it('is sampled at the rate of the rules, for both of them', async () => {
    const defs = await loadLibrary();
    const bodyId = defs.sites[defs.scenarios[SCENARIO]!.site]!.bodyId;
    const health = (await (await fetch(`${endpoints().api[0]}/healthz`)).json()) as { buildId: string };
    await until('the game process active', async () => (await ops()).state === 'active', 60_000, 200);
    const first = await ops();
    const apartDeg = (APART_M / (defs.bodies[bodyId]!.radius + ALTITUDE_M)) * (180 / Math.PI);
    const clients: WireClient[] = [];
    try {
      for (const tag of ['NEARA', 'NEARB']) {
        const client = await WireClient.create(`${tag}${Date.now() % 100000}`, health.buildId, first.defsHash);
        clients.push(client);
        client.connect();
        await client.untilOnline(20_000);
      }
      const ships = await seed(
        clients.map((c, i) => ({
          form: 'vehicles',
          orbit: { bodyId, periapsisAltitude: ALTITUDE_M, apoapsisAltitude: ALTITUDE_M, inclinationDeg: 20, lanDeg: 0, argPeDeg: 0, trueAnomalyDeg: i * apartDeg },
          crafts: [{ vehicleId: 'solstice-kestrel', stagesAlreadyFired: 4, ownerId: c.accountId, name: c.callsign }],
        })),
      );
      const told = [0, 0];
      for (const [i, client] of clients.entries()) {
        const seat = client.sendAttach(ships[i]!.vesselId);
        await until(`the seat of ${client.callsign}`, () => client.answerTo(seat) !== null, 20_000, 20);
        expect(client.answerTo(seat)).toMatchObject({ ok: true });
        const other = ships[1 - i]!.vesselId;
        client.onMessage = (m) => {
          if (m.type === 'near' && m.band === 'near' && m.vessels.some((v) => v.vesselId === other)) told[i]!++;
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

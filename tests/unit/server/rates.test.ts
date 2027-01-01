/** What a device asked for is what its session is sent at (server/shard/out/near.ts), and what the welcome says is so. */
import { describe, expect, it } from 'vitest';
import { DEFAULT_UNIVERSE_RULES, wireLimits } from '@/core/contracts/net';
import type { ClientMessage, ServerMessage } from '@/core/contracts/wire';
import { FULL_RATES } from '@/net/session/client';
import { ratesInForce } from '@/net/session/server';
import { board } from '../../support/words';
import { loadLibrary } from '../session/fixtures';
import { makeRig } from './rig';

const limits = DEFAULT_UNIVERSE_RULES.limits;

describe('the rates of a session', () => {
  it('a phone is sent the ship beside it as often as it asked, a computer as often as the rules say, and neither is promised more', async () => {
    const bodyId = (await loadLibrary()).sites['ka-lae']!.bodyId;
    const phone = ratesInForce({ ...FULL_RATES, nearHz: 5 }, wireLimits(DEFAULT_UNIVERSE_RULES));
    const computer = ratesInForce(FULL_RATES, wireLimits(DEFAULT_UNIVERSE_RULES));
    expect(phone.nearHz).toBe(5);
    expect(computer.nearHz).toBe(limits.nearRate);

    const a = await makeRig(null);
    for (const n of [1, 2]) a.tell({ t: 'open', session: n, accountId: `acc-${n}`, callsign: `PILOT-${n}`, token: `tok-${n}`, resume: false });
    await a.run(0.2);
    const { made } = await a.seed(...[0, 0.01].map((deg, i) => ({ form: 'vehicles' as const, orbit: { bodyId, periapsisAltitude: 400_000, apoapsisAltitude: 400_000, inclinationDeg: 20, lanDeg: 0, argPeDeg: 0, trueAnomalyDeg: 60 + deg }, crafts: [{ vehicleId: 'solstice-kestrel', stagesAlreadyFired: 4, ownerId: `acc-${i + 1}`, name: `S${i}` }] })));
    const ships = made.map((m) => (m.ok ? m.vesselId : ''));
    const say = (n: number, m: ClientMessage): void => a.client(n, m);
    for (const [i, rates] of [phone, computer].entries()) {
      say(i + 1, { type: 'rates', rates });
      say(i + 1, board(1, ships[i]!));
    }
    await a.run(2);
    const beside = (n: number): number => a.messages.get(n)!.filter((m) => m.type === 'near' && m.vessels.some((v) => v.id === ships[2 - n])).length;
    const before = [beside(1), beside(2)];
    // The orbit its samples are told against, and whose it is, come before the first of them.
    for (const n of [1, 2]) {
      const got = a.messages.get(n)!;
      const other = ships[2 - n]!;
      const first = got.findIndex((m) => m.type === 'near' && m.vessels.some((v) => v.id === other));
      const sample = (got[first] as Extract<ServerMessage, { type: 'near' }>).vessels.find((v) => v.id === other)!;
      const origin = got.findIndex((m) => m.type === 'nearOrigin' && m.island === sample.arc!.island);
      const came = got.findIndex((m) => m.type === 'nearSet' && m.entries.some((e) => e.is === 'came' && e.id === other));
      for (const at of [origin, came]) {
        expect(at).toBeGreaterThanOrEqual(0);
        expect(at).toBeLessThan(first);
      }
    }
    await a.run(6);
    expect((beside(1) - before[0]!) / 6).toBeCloseTo(phone.nearHz, 0);
    expect((beside(2) - before[1]!) / 6).toBeCloseTo(computer.nearHz, 0);
  }, 120_000);
});

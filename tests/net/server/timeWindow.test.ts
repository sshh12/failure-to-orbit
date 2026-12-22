/**
 * REQUEST server-persistence-27 ON THE STACK: THE TWO SESSION LAYERS' TIME-REQUEST WINDOW COUNTS WHAT THE DIRECTORY COUNTS
 * (the lead's law F2 of request universe-directory-55: WHAT SLOWS OR STOPS TIME IS NEVER REFUSED FOR RATE). A wire-level
 * client - the product's client session in front of the product's game process - seated on a pad presses the warp ladder
 * up seven times in about three seconds, then STOP and HOLD: NOT ONE OF THEM IS REFUSED FOR RATE, by its own session, by the
 * gateway's or by the directory (the universe may refuse a rate for what it is - inside the launch range, say - and that is
 * said apart). The unit case: tests/unit/net/timeWindow.test.ts.
 *
 *   STACK_NAME=fto-server-persistence NET=1 npm run stack -- --fresh --rules=default -- node tools/dev/at-head.mjs -- npx vitest run tests/net/server/timeWindow.test.ts
 */
import { describe, expect, it } from 'vitest';
import { hashLibrary } from '@/core/defs/hash';
import { loadLibrary } from '../../../tools/sim/realWorld';
import { WireClient } from './client';
import { ops, SCENARIO } from './script';
import { endpoints, sleep, until } from './stack';

describe('the time-request window on the stack (request server-persistence-27)', () => {
  it('SEVEN PRESSES UP THE LADDER, THEN A STOP AND A HOLD: every one answered, none refused for rate', async () => {
    const defs = await loadLibrary();
    const scenario = defs.scenarios[SCENARIO]!;
    const health = (await (await fetch(`${endpoints().api[0]}/healthz`)).json()) as { buildId: string };
    await until('the game process active', async () => (await ops()).state === 'active', 60_000, 200);
    const client = await WireClient.create('LADDER', health.buildId, hashLibrary(defs));
    // (Connected and welcomed before anything is asked: until builder 23 the case sent its spawn into a session that never
    // connected, and waited 20 s for an answer nobody could give - its red on 46aac77a was that, not the server.)
    client.connect();
    await client.untilOnline(20_000);
    try {
      const seat = await client.spawn({ vehicleId: scenario.vehicle, site: scenario.site, pad: scenario.pad!, slot: { kind: 'live' }, name: 'Ladder' });
      expect(seat.ok, JSON.stringify(seat)).toBe(true);
      const ids: { what: string; id: number }[] = [];
      for (let i = 1; i <= 7; i++) {
        ids.push({ what: `setRate ${i}`, id: client.time(client.tickNow()!, { kind: 'setRate', warpIndex: i }) });
        await sleep(450);
      }
      ids.push({ what: 'STOP (setRate 0)', id: client.time(client.tickNow()!, { kind: 'setRate', warpIndex: 0 }) });
      await sleep(100);
      ids.push({ what: 'HOLD', id: client.time(client.tickNow()!, { kind: 'hold', on: true }) });
      await until('every time request answered', () => ids.every((x) => client.resultOf(x.id) !== null), 20_000, 50);
      const answers = ids.map((x) => ({ ...x, ...client.resultOf(x.id)! }));
      console.log(`request -27 on the stack: ${answers.map((a) => `${a.what}: ${a.ok ? 'ok' : `refused (${a.reason})`}`).join('; ')}`);
      const forRate = answers.filter((a) => !a.ok && /too many/i.test(a.reason ?? ''));
      // (What the universe answers each for what it asks - a raise on the pad inside the launch range, say - is the line printed above.)
      expect(forRate, JSON.stringify(forRate)).toEqual([]);
    } finally {
      client.stop();
    }
  }, 180_000);
});

/** Two friends in one universe, over the shard's core in process (./rig.ts): what each of them sees and hears of the other. */
import { describe, expect, it } from 'vitest';
import type { ServerMessage } from '@/core/contracts/net';
import { makeRig, type Rig } from './rig';

async function seated(rig: Rig, n: number, pad: string): Promise<string> {
  rig.tell({ t: 'open', session: n, accountId: `acc-${n}`, callsign: `PILOT-${n}`, token: `tok-${n}`, resume: false });
  rig.client(n, { type: 'spawn', reqId: 1, request: { vehicleId: 'meridian-lunar', site: 'ka-lae', pad, slot: { kind: 'live' }, name: `Ship ${n}` } });
  await rig.run(0.5);
  const seat = rig.seat(n)?.result;
  if (!seat?.ok) throw new Error(`pilot ${n} has no seat: ${JSON.stringify(seat)}`);
  return seat.vesselId;
}

async function liftOff(rig: Rig, n: number): Promise<void> {
  const tick = (await rig.liveTick()) + 12;
  rig.client(n, { type: 'input', samples: [{ seq: 1, applyTick: tick, sasHold: null, throttle: 255, pitch: 0, yaw: 0, roll: 0, tx: 0, ty: 0, tz: 0 }] }, { type: 'command', cmdId: 7, tick, command: { kind: 'stage' } });
}

/** The ids a session's relevant set holds after each message that changed it. */
function relevantAfterEach(messages: readonly ServerMessage[]): Set<string>[] {
  const held = new Set<string>();
  const out: Set<string>[] = [];
  for (const m of messages) {
    if (m.type === 'relevantFull') {
      held.clear();
      for (const e of m.entries) held.add(e.vesselId);
    } else if (m.type === 'relevantDelta') {
      for (const e of m.changed) held.add(e.vesselId);
      for (const id of m.removed) held.delete(id);
    } else continue;
    out.push(new Set(held));
  }
  return out;
}

describe('two friends in one universe', () => {
  it('a pilot who climbs through the atmosphere never loses sight of the other ships, on the pad or climbing beside it', async () => {
    const rig = await makeRig(null);
    const ships = [await seated(rig, 1, 'lc-1'), await seated(rig, 2, 'lc-2')];
    await rig.run(1.5);
    await liftOff(rig, 1);
    await rig.run(10);
    await liftOff(rig, 2);
    // (Passes that are late by a few ticks, as on a busy host: the clock then stands past the ships' heads.)
    for (let i = 0; i < 400; i++) await rig.jump((i % 3 === 0 ? 41 : 29) / 1000);
    for (const [n, other] of [[1, ships[1]!], [2, ships[0]!]] as const) {
      const sets = relevantAfterEach(rig.messages.get(n)!);
      const from = sets.findIndex((s) => s.has(other));
      expect(from).toBeGreaterThanOrEqual(0);
      expect(sets.length - from).toBeGreaterThan(15);
      expect(sets.slice(from).filter((s) => !s.has(other)).length, `updates of pilot ${n} without the other ship`).toBe(0);
    }
  }, 120_000);
});

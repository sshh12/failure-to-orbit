/** Two friends in one universe, over the shard's core in process (./rig.ts): what each of them sees and hears of the other. */
import { describe, expect, it } from 'vitest';
import { QUICK_PHRASES, type ServerMessage } from '@/core/contracts/net';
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

  it('a phrase reaches everybody online and its sender, or the one pilot it is for; one that is no phrase reaches nobody', async () => {
    const rig = await makeRig(null);
    for (const n of [1, 2, 3]) rig.tell({ t: 'open', session: n, accountId: `acc-${n}`, callsign: `PILOT-${n}`, token: `tok-${n}`, resume: false });
    await rig.run(0.2);
    const said = (n: number): string[] =>
      (rig.messages.get(n) ?? []).flatMap((m) => (m.type === 'feed' ? m.events.filter((e) => e.kind === 'quick').map((e) => `${e.callsigns.join()}: ${e.text}`) : []));
    rig.client(1, { type: 'quick', phrase: 'hello', toAccountId: null });
    rig.client(1, { type: 'quick', phrase: 'buy-at-example.com', toAccountId: null });
    rig.client(1, { type: 'quick', phrase: 'constructor', toAccountId: null });
    await rig.run(0.2);
    for (const n of [1, 2, 3]) expect(said(n)).toEqual([`PILOT-1: ${QUICK_PHRASES.hello}`]);
    rig.client(2, { type: 'quick', phrase: 'dock', toAccountId: 'acc-1' });
    rig.client(3, { type: 'quick', phrase: 'dock', toAccountId: 'acc-9' });
    await rig.run(0.2);
    expect(said(1)).toEqual([`PILOT-1: ${QUICK_PHRASES.hello}`, `PILOT-2: ${QUICK_PHRASES.dock}`]);
    expect(said(2)).toEqual(said(1));
    expect(said(3)).toEqual([`PILOT-1: ${QUICK_PHRASES.hello}`]);
    expect(rig.messages.get(3)!.some((m) => m.type === 'notice' && m.text === 'That pilot is not online.')).toBe(true);
  }, 60_000);

  it('after a restart a pilot who was burning is waited for, ten seconds at most; then everybody flies, her ship too, and she finds it there', async () => {
    const a = await makeRig(null);
    const ship = await seated(a, 1, 'lc-1');
    await liftOff(a, 1);
    await a.run(6);
    a.tell({ t: 'freeze', reason: 'drain' });
    await a.run(0.1);
    const held = a.last('frozen')!.islands[0]!.tick;

    const b = await a.restart(15);
    await seated(b, 2, 'lc-2');
    const before = await b.liveTick();
    await b.run(11);
    expect(await b.liveTick(), 'the live clock runs').toBeGreaterThan(before);
    const tickOf = async (): Promise<number> => (await b.islands()).find((i) => i.members.includes(ship))!.tick;
    const flown = await tickOf();
    expect(flown).toBeGreaterThan(held);
    expect(Math.abs(flown - (await b.liveTick()))).toBeLessThan(60);
    b.tell({ t: 'open', session: 3, accountId: 'acc-1', callsign: 'PILOT-1', token: 'tok-1', resume: true });
    await b.run(2);
    expect(b.last('opened')).toMatchObject({ ok: true, seat: { vesselId: ship } });
    expect(await tickOf()).toBeGreaterThan(flown + 200);
  }, 60_000);

  it('through a commit of two seconds a flight goes on and its pilot sees it; only what waits for the commit is told later', async () => {
    const rig = await makeRig(null);
    const ship = await seated(rig, 1, 'lc-1');
    await liftOff(rig, 1);
    await rig.run(3);
    const messages = rig.messages.get(1)!;
    const told = (type: ServerMessage['type']): number => messages.filter((m) => m.type === type).length;
    const tickOf = async (): Promise<number> => (await rig.islands()).find((i) => i.members.includes(ship))!.tick;
    const acked = (): number => rig.said.filter((m) => m.t === 'ack' && m.session === 1).length;
    rig.commitMs = 2000;
    await rig.run(0.1);
    const [tick, frames, acks] = [await tickOf(), told('islandDelta') + told('islandKey'), acked()];
    const reqId = 71;
    rig.tell({ t: 'open', session: 2, accountId: 'acc-2', callsign: 'PILOT-2', token: 'tok-2', resume: false });
    rig.client(1, { type: 'input', samples: [{ seq: 90, applyTick: tick + 12, sasHold: null, throttle: 200, pitch: 0, yaw: 0, roll: 0, tx: 0, ty: 0, tz: 0 }] });
    rig.client(2, { type: 'spawn', reqId, request: { vehicleId: 'meridian-lunar', site: 'ka-lae', pad: 'lc-2', slot: { kind: 'live' }, name: 'Two' } });
    await rig.run(1.8);
    expect(await tickOf()).toBeGreaterThan(tick + 200);
    expect(told('islandDelta') + told('islandKey')).toBeGreaterThan(frames + 10);
    expect(acked(), 'nothing is acknowledged before it is durable').toBe(acks);
    expect(rig.seat(2, reqId)).toBeUndefined();
    await rig.run(4);
    expect(acked()).toBeGreaterThan(acks);
    expect(rig.seat(2, reqId)).toMatchObject({ result: { ok: true } });
  }, 60_000);

  it('after a restart with nobody in powered flight the live clock runs at once', async () => {
    const a = await makeRig(null);
    a.tell({ t: 'open', session: 1, accountId: 'acc-1', callsign: 'PILOT-1', token: 'tok-1', resume: false });
    await a.run(1);
    const b = await a.restart(15);
    const before = await b.liveTick();
    await b.run(2);
    expect((await b.liveTick()) - before).toBeGreaterThan(200);
  }, 60_000);
});

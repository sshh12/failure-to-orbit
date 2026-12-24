/**
 * The hands of a session and the station they are at (server/shard/core.ts): what was meant for the seat before moves nothing at the
 * one after, and whoever sent it is told.
 */
import { describe, expect, it } from 'vitest';
import { board, input, launch, levers, press } from '../../support/words';
import { loadLibrary } from '../session/fixtures';
import { makeRig, type Rig } from './rig';

/** Ann in a ship on the pad, at her first station. */
async function onThePad(): Promise<Rig> {
  const a = await makeRig(null);
  a.tell({ t: 'open', session: 1, accountId: 'acc-1', callsign: 'ANN', token: 'tok-1', resume: false });
  a.client(1, launch(1, { vehicleId: 'meridian-lunar', site: 'ka-lae', pad: 'lc-1', slot: { kind: 'live' }, name: 'A' }));
  await a.run(1);
  return a;
}

/** The same ship on a low orbit, and Ann at its helm. */
async function inOrbit(): Promise<{ a: Rig; ship: string }> {
  const bodyId = (await loadLibrary()).sites['ka-lae']!.bodyId;
  const a = await makeRig(null);
  a.tell({ t: 'open', session: 1, accountId: 'acc-1', callsign: 'ANN', token: 'tok-1', resume: false });
  await a.run(0.2);
  const { made } = await a.seed({ form: 'vehicles', orbit: { bodyId, periapsisAltitude: 400_000, apoapsisAltitude: 400_000, inclinationDeg: 20, lanDeg: 0, argPeDeg: 0, trueAnomalyDeg: 60 }, crafts: [{ vehicleId: 'solstice-kestrel', stagesAlreadyFired: 4, ownerId: 'acc-1', name: 'A' }] });
  const ship = made[0]!;
  if (!ship.ok) throw new Error(ship.error);
  a.client(1, board(1, ship.vesselId));
  await a.run(1);
  return { a, ship: ship.vesselId };
}

const stationOf = (a: Rig, reqId: number): number => {
  const r = a.seat(1, reqId)!.result;
  if (!r.ok) throw new Error(r.reason);
  return r.station;
};

/** The levers of the helm as the last key of the island stated them. */
const hand = (a: Rig): number[] => {
  const key = a.messages.get(1)!.filter((m) => m.type === 'islandKey').at(-1)!;
  return [...key.vessels[0]!.stations[0]!.controls];
};

describe('a hand and its station', () => {
  it("a sample with the last station's number moves nothing and is answered", async () => {
    const { a, ship } = await inOrbit();
    const first = stationOf(a, 1);
    a.client(1, { type: 'exit', reqId: 2 });
    await a.run(0.2);
    a.client(1, board(3, ship));
    await a.run(2);
    const now = stationOf(a, 3);
    expect(now).not.toBe(first);

    const before = hand(a);
    const t0 = await a.liveTick();
    a.client(1, input(levers(1, t0 + 12, 0, 0, 0, first), levers(2, t0 + 16, 255, 127, 0, first)));
    a.client(1, press(7, t0 + 12, { kind: 'stage' }, first));
    await a.run(2);
    expect(a.said.filter((m) => m.t === 'drop')).toEqual([1, 2].map((seq) => ({ t: 'drop', session: 1, seq, reason: 'station' })));
    expect(a.said.filter((m) => m.t === 'ack')).toEqual([]);
    expect(a.said.find((m) => m.t === 'cmd' && m.cmdId === 7)).toMatchObject({ ok: false, reason: 'Of another station' });
    expect(hand(a)).toEqual(before);

    const t1 = await a.liveTick();
    a.client(1, input(levers(3, t1 + 12, 0, 0, 0, now), levers(4, t1 + 16, 255, 127, 0, now)));
    await a.run(2);
    expect(a.said.filter((m) => m.t === 'drop')).toHaveLength(2);
    expect(a.said.filter((m) => m.t === 'ack').length).toBeGreaterThan(0);
    expect(hand(a)).not.toEqual(before);
  }, 120_000);

  it('a sample that is no hand of this station is refused while its sender still waits for the answer', async () => {
    const { a } = await inOrbit();
    const before = hand(a);
    const t = await a.liveTick();
    a.client(1, input({ seq: 1, applyTick: t + 12, station: 1, controls: new Uint8Array([255, 255, 255]) }, { seq: 2, applyTick: t + 13, station: 1, controls: new Uint8Array() }));
    await a.run(1);
    expect(a.said.filter((m) => m.t === 'drop')).toEqual([1, 2].map((seq) => ({ t: 'drop', session: 1, seq, reason: 'refused' })));
    expect(a.said.filter((m) => m.t === 'ack')).toEqual([]);
    expect(hand(a)).toEqual(before);
  }, 120_000);

  it('a minute of steering costs the database one row of the pilot in a batch at most', async () => {
    const a = await onThePad();
    const from = a.said.length;
    let seq = 0;
    for (let s = 0; s < 60; s++) {
      const t = await a.liveTick();
      a.client(1, input(...Array.from({ length: 30 }, (_, k) => levers(++seq, t + 12 + k * 4, 0, (seq * 7) % 127))));
      await a.run(1);
    }
    const batches = a.said.slice(from).flatMap((m) => (m.t === 'batch' ? [m] : []));
    const rows = batches.map((b) => (b.inputs ?? []).length);
    expect(Math.max(...rows)).toBe(1);
    expect(a.inputs.get('acc-1')).toMatchObject({ session: 'tok-1' });
    expect(a.inputs.get('acc-1')!.seq).toBeGreaterThan(seq - 60);
  }, 120_000);
});

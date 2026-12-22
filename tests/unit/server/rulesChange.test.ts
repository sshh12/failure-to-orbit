/** A deploy that brings other rules and keeps the universe: they are in force from its first second, for every pilot and in every check. */
import { expect, it } from 'vitest';
import { DEFAULT_UNIVERSE_RULES } from '@/core/contracts/net';
import { makeRig, type Rig } from './rig';

it('a rule changed by a deploy is told and applied without a wipe, and the flight in progress goes on', async () => {
  const launch = (reqId: number, pad: string) => ({ type: 'spawn', reqId, request: { vehicleId: 'meridian-lunar', site: 'ka-lae', pad, slot: { kind: 'live' }, name: `Ship ${reqId}` } }) as const;
  const slotsTold = (r: Rig, session: number): number | undefined => {
    const told = (r.messages.get(session) ?? []).findLast((m) => m.type === 'rules');
    return told?.type === 'rules' ? told.rules.expiry.shipSlots : undefined;
  };
  const before = structuredClone(DEFAULT_UNIVERSE_RULES);
  const a = await makeRig(null, { rulesDoc: before });
  a.tell({ t: 'open', session: 1, accountId: 'acc-1', callsign: 'ANN', token: 'tok-1', resume: false });
  // A ship of hers parked in orbit: with two slots or more she may launch another, with one she may not.
  await a.seed({ form: 'vehicles', orbit: { bodyId: 'earth', periapsisAltitude: 400_000, apoapsisAltitude: 400_000, inclinationDeg: 20, lanDeg: 0, argPeDeg: 0, trueAnomalyDeg: 0 }, crafts: [{ vehicleId: 'solstice-kestrel', stagesAlreadyFired: 4, ownerId: 'acc-1', name: 'Parked' }] });
  a.client(1, launch(1, 'lc-1'));
  await a.run(1);
  const t0 = await a.liveTick();
  a.client(1, { type: 'input', samples: [{ seq: 1, applyTick: t0 + 12, sasHold: null, throttle: 255, pitch: 0, yaw: 0, roll: 0, tx: 0, ty: 0, tz: 0 }] }, { type: 'command', cmdId: 7, tick: t0 + 12, command: { kind: 'stage' } });
  await a.run(3);
  const [flown] = await a.islands();
  a.tell({ t: 'freeze', reason: 'drain' });
  await a.run(0.2);

  const after = structuredClone(before);
  after.expiry.shipSlots = 1;
  const b = await a.restart(30, { rulesDoc: after });
  expect((await b.islands()).map((i) => i.members)).toEqual([flown!.members]);
  b.tell({ t: 'open', session: 2, accountId: 'acc-1', callsign: 'ANN', token: 'tok-1', resume: true });
  await b.run(1);
  expect(slotsTold(b, 2)).toBe(1);
  b.client(2, { type: 'detach', reqId: 3 }, launch(2, 'lc-2'));
  await b.run(1);
  expect(b.seat(2, 2)?.result).toMatchObject({ ok: false, reason: expect.stringContaining('slot') });
  expect(b.logged.filter((l) => l.event === 'rules-changed')).toHaveLength(1);

  // The same rules again are no change.
  const c = await b.restart(30);
  expect(c.logged.filter((l) => l.event === 'rules-changed')).toEqual([]);
});

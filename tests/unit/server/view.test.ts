/** Somebody who flies nothing looks at a craft on its pilot's own clock: they are told that clock, and the craft as it stands there. */
import { expect, it } from 'vitest';
import type { ServerMessage } from '@/core/contracts/wire';
import { board } from '../../support/words';
import { loadLibrary } from '../session/fixtures';
import { makeRig } from './rig';

it('a craft on another clock is shown on that clock, and a view of no such place is refused', async () => {
  const bodyId = (await loadLibrary()).sites['ka-lae']!.bodyId;
  const a = await makeRig(null);
  for (const n of [1, 2]) a.tell({ t: 'open', session: n, accountId: `acc-${n}`, callsign: `PILOT-${n}`, token: `tok-${n}`, resume: false });
  await a.run(0.2);
  const { made } = await a.seed({ form: 'vehicles', orbit: { bodyId, periapsisAltitude: 400_000, apoapsisAltitude: 400_000, inclinationDeg: 20, lanDeg: 0, argPeDeg: 0, trueAnomalyDeg: 60 }, crafts: [{ vehicleId: 'solstice-kestrel', stagesAlreadyFired: 4, ownerId: 'acc-2', name: 'S' }] });
  const ship = made[0]!.ok ? made[0]!.vesselId : '';
  a.client(2, board(1, ship));
  await a.run(1);
  a.client(2, { type: 'time', cmdId: 7, tick: await a.liveTick(), request: { kind: 'setRate', warpIndex: 3 } });
  await a.run(5);
  const seat = (await a.state()).pilots.find((p) => p.accountId === 'acc-2')!;
  const live = await a.liveTick();

  a.client(1, { type: 'view', seq: 1, view: { mode: 'follow', craft: ship } });
  await a.run(1);
  const got = a.messages.get(1)!;
  const clocks = got.filter((m): m is Extract<ServerMessage, { type: 'clock' }> => m.type === 'clock' && m.role === 'own');
  expect(clocks.at(-1)!.clock.id).toBe(seat.clockId);
  expect(clocks.at(-1)!.clock.id).not.toBe('live');
  const seen = got.filter((m): m is Extract<ServerMessage, { type: 'near' }> => m.type === 'near' && m.vessels.some((v) => v.id === ship));
  expect(seen.length).toBeGreaterThan(15);
  expect(seen[0]!.tick).toBeGreaterThan(live + 120);

  a.client(1, { type: 'view', seq: 2, view: { mode: 'free', clock: 'c-none', frame: { kind: 'body', body: bodyId }, pos: [0, 0, 0], vel: [0, 0, 0] } });
  a.client(1, { type: 'view', seq: 3, view: { mode: 'free', clock: seat.clockId!, frame: { kind: 'orbit', body: bodyId }, pos: [1e308, 1e308, 0], vel: [0, 0, 0] } });
  const before = a.logged.length;
  await a.run(1);
  const refused = JSON.stringify(a.logged.slice(before));
  expect(refused).toContain('No such clock');
  // (What they looked at before is still in view.)
  expect(got.slice(-3).some((m) => m.type === 'near')).toBe(true);
}, 60_000);

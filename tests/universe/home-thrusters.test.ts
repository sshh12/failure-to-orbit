/**
 * COMING HOME FROM BESIDE ANOTHER CRAFT (src/universe/homecoming.ts): a ship that has used its thrusters there is, on the live
 * clock, on the orbit they have put it on, and not on the one it was on before.
 */
import { expect, it } from 'vitest';
import { NEUTRAL_CONTROLS } from '@/core/contracts/controls';
import { v3, type Vec3 } from '@/core/math/vec3';
import { comStateOf, setFromCom } from '@/sim/island';
import { makeOrbit, propagate } from '@/sim/orbit';
import { orbiter } from '../unit/sim-island/helpers';
import { DAY, rulesWith, TPS } from './fixtures';
import { CAPSULE, FERRY, hostRig } from './hostRig';

it('a ship that somebody is in the way of changes its orbit with its thrusters, beside another craft, and comes home on that orbit', async () => {
  const rg = await hostRig(rulesWith({ expiry: { craftRetention: 1e9 } }), { shared: true });
  const H = rg.u.liveTick() + DAY;
  const { rec } = rg.parked('tug', 'ann', 0, H, FERRY);
  rg.parked('pod', 'ann', 60, H, FERRY);
  // Bob's ship is, in the present, where hers would be.
  const there = propagate(makeOrbit(rec.bodyId, rg.mu, { x: rec.x, y: rec.y, z: rec.z }, { x: rec.vx, y: rec.vy, z: rec.vz }, H / TPS), rg.u.liveTick() / TPS);
  const his = orbiter(rg.defs, 'bob-1', CAPSULE, rg.mu, rg.leo);
  setFromCom(his, v3.add(there.r, v3.scale(v3.normalize(there.v), 40)), there.v);
  for (const c of his.crafts) c.ownerId = 'bob';
  rg.u.account('bob');
  rg.host.enter(his, rec.bodyId, rg.u.liveTick());
  const { clockId } = rg.seat('ann', 'tug');
  const tick = (): number => rg.u.tickOf(rg.u.clocks.get(clockId)!);
  const home = (): ReturnType<typeof rg.u.timeRequest> => rg.u.timeRequest('ann', tick(), { kind: 'home' });
  const push = (translate: Vec3): void => void rg.host.input('ann', { kind: 'controls', vesselId: 'tug', controls: { ...NEUTRAL_CONTROLS, translate }, sasHold: null });
  rg.host.input('ann', { kind: 'command', vesselId: 'tug', command: { kind: 'rcs', on: true } });
  await rg.fly(1);
  expect(home()).toMatchObject({ ok: false, why: 'blocked', reason: expect.stringContaining('change your orbit') });

  push({ x: 0, y: 1, z: 0 });
  await rg.fly(10);
  push(v3.zero());
  await rg.fly(1);
  // (She asks when her clock stands past the last word of where she is.)
  for (let k = 0; k < 6 && rg.u.vessel('tug')!.headTick === tick(); k++) await rg.fly(1 / TPS);
  const flown = comStateOf(rg.host.vesselOf('tug')!.vessel);
  const own = makeOrbit(rec.bodyId, rg.mu, flown.r, flown.v, rg.island('tug')!.tick / TPS);
  expect(home(), 'nobody is in the way of the orbit she is on now').toMatchObject({ ok: true });
  const now = rg.u.vessel('tug')!;
  expect(v3.dist(propagate(own, now.headTick / TPS).r, { x: now.x, y: now.y, z: now.z })).toBeLessThan(1);
});

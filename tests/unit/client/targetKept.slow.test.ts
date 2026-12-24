/** A ship that is in view and targeted stays the target, however few samples of it the session's budget has room for. */
import { expect, it } from 'vitest';
import { DEFAULT_UNIVERSE_RULES } from '@/core/contracts/net';
import type { NearMessage } from '@/core/contracts/wire';
import { library } from '../../net/client/harness/world';
import { KESTREL, meet, STILL } from './meetScene';

it('a friend 1.5 km off is sampled at the floor rate only: the target and the ball that shows it stand', async () => {
  const { world, ann, bob } = await meet(await library(), { ann: KESTREL, bob: KESTREL }, { gap: 1500 });
  // (The link lets a sample through when the floor's period is over, and the next one is a little late.)
  const tier = (ann.bot.session as unknown as { near: { band(m: NearMessage, nowMs: number, ...rest: unknown[]): unknown[] } }).near;
  const whole = tier.band.bind(tier);
  let last = -Infinity;
  tier.band = (m, nowMs, ...rest) => {
    if (nowMs - last <= 1000 / DEFAULT_UNIVERSE_RULES.limits.deltaFarRateFloor) return [];
    last = nowMs;
    return whole(m, nowMs, ...rest);
  };
  let aimed = false;
  const without: number[] = [];
  ann.bot.pilot = (s, commands) => {
    if (!aimed && s.vessels.some((v) => v.id === bob.vesselId)) aimed = commands.setTarget({ kind: 'vessel', id: bob.vesselId }).ok && commands.setNavballMode('target').ok;
    else if (aimed && (s.readouts.target === null || s.navball.mode !== 'target')) without.push(s.simUt);
    return STILL;
  };
  await world.run(12);
  expect(aimed).toBe(true);
  expect(without).toEqual([]);
  ann.bot.session.dispose();
  bob.bot.session.dispose();
}, 120_000);

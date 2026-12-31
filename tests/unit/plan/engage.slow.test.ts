import { beforeAll, expect, it } from 'vitest';
import { NEUTRAL_CONTROLS } from '@/core/contracts/controls';
import type { DefLibrary } from '@/core/contracts/defs';
import { apsidesOf, floorOf } from '@/plan/body';
import { loadLibrary } from '../session/fixtures';
import { LOW, Player } from './player';

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadLibrary();
});

it('Auto climbs from the pad, gives the turning to a hand on the stick, lets go when the hand does, and once it is pressed again arrives in orbit', async () => {
  const p = await Player.onPad(defs);
  p.auto(LOW);
  await p.plays(30);
  p.hands = { ...NEUTRAL_CONTROLS, yaw: 0.6 };
  await p.plays(1.5);
  expect(p.goal.leg!.say).toBe('You turn, I hold the thrust.');
  p.hands = NEUTRAL_CONTROLS;
  await p.plays(10);
  expect(p.goal.state).toBe('held');
  p.goals.ask({ kind: 'resume', id: p.goal.id });
  await p.plays(3000, p.over);
  expect(p.goal).toMatchObject({ state: 'done', reason: null });
  const { active, system } = p.session;
  const body = system.body('earth');
  expect(apsidesOf(active!, body).pe).toBeGreaterThan(floorOf(body.def));
  expect(active!.throttle).toBe(0);
  p.session.dispose();
});

it('keeps a stage that still burns while a hand turns the ship round, and climbs on with it afterwards', async () => {
  const p = await Player.onPad(defs, 'meridian-lunar');
  p.auto(LOW);
  const stage = (): number => p.session.active!.crafts[0]!.nextStage;
  await p.plays(300);
  const upper = stage();
  p.hands = { ...NEUTRAL_CONTROLS, yaw: 0.35 };
  await p.plays(30, () => p.goal.state !== 'flying');
  expect(stage()).toBe(upper);
  p.hands = NEUTRAL_CONTROLS;
  await p.plays(10, () => p.goal.state !== 'flying');
  expect(p.goal).toMatchObject({ state: 'held', heldBy: 'hand' });
  p.goals.ask({ kind: 'resume', id: p.goal.id });
  await p.plays(60);
  expect(p.goal).toMatchObject({ state: 'flying', leg: { say: 'Climbing to orbit' } });
  expect(stage()).toBe(upper);
  p.session.dispose();
});

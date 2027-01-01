/** What Auto needs is a file of its own: a line that is lost for a moment does not take it from the player. */
import { afterEach, expect, it, vi } from 'vitest';
import { createGoalDesk } from '@/app/goalDesk';
import type { GameFrame, GameScene } from '@/app/gamePart';

const line = vi.hoisted(() => ({ up: false, asked: 0 }));
vi.mock('@/app/goalPicker', () => ({
  get createGoalPicker() {
    line.asked++;
    if (!line.up) throw new TypeError('Failed to fetch dynamically imported module');
    return () => ({ button: { on: false, label: 'Auto', title: '' }, frame: () => undefined });
  },
}));
afterEach(() => void Object.assign(line, { up: false, asked: 0 }));

it('is asked for again until it is there, ever less often, and the trouble is reported once', async () => {
  const errors: string[] = [];
  const home = {};
  const scene = { deps: { defs: {}, settings: { pilot: null, pilotWarp: true }, reportError: (m: string) => errors.push(m) }, sim: { active: home }, home, scenario: null, snapshot: () => ({ activeVesselId: 'v' }), notify: () => undefined };
  const desk = createGoalDesk(scene as unknown as GameScene);
  const flies = async (seconds: number): Promise<void> => {
    for (let i = 0; i < seconds; i++) {
      desk.frame({ realDt: 1, menuCamera: null } as unknown as GameFrame);
      await vi.dynamicImportSettled();
    }
  };
  await flies(200);
  expect(desk.goals).toBeNull();
  expect(line.asked).toBeGreaterThan(4);
  expect(line.asked).toBeLessThan(12);
  expect(errors).toHaveLength(1);

  line.up = true;
  await flies(65);
  expect(desk.goals?.button?.label).toBe('Auto');
  const { asked } = line;
  await flies(200);
  expect(line.asked).toBe(asked);
});

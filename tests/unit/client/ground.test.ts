import { expect, it } from 'vitest';
import { otherGround } from '@/client/ground';

it('a page whose tiles are of another bake than the server\'s is told which, a set the server lacks among them', async () => {
  const mine: Record<string, string> = { earth: 'e1', moon: 'm1', mars: 'r1' };
  const bakeOf = (set: string): Promise<string | null> => Promise.resolve(mine[set] ?? null);
  expect(await otherGround({ earth: 'e1', moon: 'm1' }, ['earth', 'moon'], bakeOf)).toEqual([]);
  expect(await otherGround({ earth: 'e2', moon: 'm1' }, ['earth', 'moon', 'mars'], bakeOf)).toEqual(['earth', 'mars']);
});

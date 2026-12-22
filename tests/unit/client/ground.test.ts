import { expect, it } from 'vitest';
import type { TileManifest } from '@/core/contracts/terrain';
import { otherGround } from '@/client/ground';

it('a page whose tiles are of another bake than the server\'s is told which, a set the server lacks among them', async () => {
  const mine: Record<string, string> = { earth: 'e1', moon: 'm1', mars: 'r1' };
  const source = { manifest: (set: string) => Promise.resolve({ contentHash: mine[set] } as TileManifest) };
  expect(await otherGround({ earth: 'e1', moon: 'm1' }, ['earth', 'moon'], source)).toEqual([]);
  expect(await otherGround({ earth: 'e2', moon: 'm1' }, ['earth', 'moon', 'mars'], source)).toEqual(['earth', 'mars']);
});

/** The short form of tests/net/client/riders.test.ts: a few seconds on the deck of a ship at sea, over a line that holds up what hands do. */
import { expect, it } from 'vitest';
import { AT_ONCE, Riders, RIDERS, share } from '../../net/client/harness/riders';

it('on a deck at sea nobody who walks, drives or taxis is put elsewhere under their own hands, and no lever waits', async () => {
  const scene = await Riders.begin(3, { looks: false, settles: 1 });
  await scene.board(5, 1);
  await scene.ride(4);
  for (const r of RIDERS) expect(scene.went.get(r), r).toBeGreaterThan(3);
  expect(scene.late).toBeGreaterThan(0);
  for (const r of RIDERS) expect(scene.put(r).largest, r).toBeLessThan(0.001);
  for (const r of ['car', 'jet'] as const) {
    expect(scene.lag[r].length, r).toBeGreaterThan(8);
    expect(Math.max(...scene.lag[r]), r).toBeLessThan(AT_ONCE);
  }
  for (const viewer of ['car', 'jet'] as const) expect(scene.off(viewer, 'walker').length, viewer).toBeGreaterThan(100);
  for (const viewer of ['car', 'jet'] as const) expect(share(scene.off(viewer, 'walker'), 0.99), viewer).toBeLessThan(0.005);
}, 600_000);

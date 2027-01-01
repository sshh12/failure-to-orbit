/**
 * Somebody on foot, a car and a jet on the deck of a ship at sea for a minute, each on a page over a line of 150 ms that shakes and loses
 * two messages in a hundred, and somebody who looks on from another ship. How far two who ride on ONE deck see each other's craft from
 * where it was is not held to anything here: a page carries those ahead with the hands it last heard of.
 *
 *   NET=1 npx vitest run tests/net/client/riders.test.ts
 */
import { expect, it } from 'vitest';
import { Riders, RIDERS, share } from './harness/riders';

it('a minute on deck: nobody is put elsewhere under their own hands, no lever waits, and car and jet are seen from the other ship where they were', async () => {
  const scene = await Riders.begin(3);
  await scene.board(5);
  await scene.ride(60);
  // They did go about, and the line did hold up what they did.
  for (const r of RIDERS) expect(scene.went.get(r), r).toBeGreaterThan(40);
  expect(scene.late).toBeGreaterThan(60);
  for (const r of RIDERS) expect(scene.put(r).largest, r).toBeLessThan(0.001);
  expect(Math.max(...scene.lag)).toBeLessThanOrEqual(8);
  for (const r of ['car', 'jet'] as const) expect(share(scene.off('looker', r), 0.99), r).toBeLessThan(0.005);
  for (const viewer of ['car', 'jet'] as const) expect(share(scene.off(viewer, 'walker'), 0.99), viewer).toBeLessThan(0.005);
}, 2_400_000);

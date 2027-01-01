/**
 * Somebody on foot, a car and a jet on the deck of a ship at sea for a minute, each on a page over a line of 150 ms that shakes and loses
 * two messages in a hundred, and somebody who looks on from another ship.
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
  for (const r of ['car', 'jet'] as const) {
    expect(scene.lag[r].length, r).toBeGreaterThan(200);
    expect(Math.max(...scene.lag[r]), r).toBeLessThanOrEqual(8);
  }
  for (const r of ['car', 'jet'] as const) expect(share(scene.off('looker', r), 0.99), r).toBeLessThan(0.005);
  for (const viewer of ['car', 'jet'] as const) expect(share(scene.off(viewer, 'walker'), 0.99), viewer).toBeLessThan(0.005);
  // (Who rides on the SAME deck has the others' craft ahead of the server too, with the hands last heard of: a turn of the wheel is seen late.)
  for (const [viewer, r] of [['walker', 'car'], ['walker', 'jet'], ['car', 'jet'], ['jet', 'car']] as const) expect(share(scene.off(viewer, r), 0.99), `${viewer} sees ${r}`).toBeLessThan(0.5);
}, 2_400_000);

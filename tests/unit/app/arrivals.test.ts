/**
 * What the page asks for, and when (src/app/arrivals.ts): what a ship needs first, what only makes the picture better
 * afterwards and one at a time, large things out of the first minute, and nothing beside a player who waits for a ship.
 */
import { describe, expect, it } from 'vitest';
import { createArrivals, LARGE_BYTES, type Arrival } from '@/app/arrivals';
import { createLoadQueue, FIRST_MINUTE_MS } from '@/app/load';
import type { PictureFeatures } from '@/app/picture';

function page() {
  let now = 0;
  const asked: string[] = [];
  const answers = new Map<string, () => void>();
  const row = (what: string, moment: Arrival['moment'], bytes = 1e6, more: Partial<Arrival> = {}): Arrival => ({
    what,
    moment,
    bytes,
    ask: () => (asked.push(what), new Promise<void>((resolve) => answers.set(what, resolve))),
    ...more,
  });
  const queue = createLoadQueue({ now: () => now, requests: 6, onWay: 4e6 });
  const arrivals = createArrivals(queue, () => now);
  return {
    arrivals,
    queue,
    asked,
    row,
    at: (ms: number) => (now = ms),
    async answer(what: string) {
      answers.get(what)!();
      for (let i = 0; i < 5; i++) await Promise.resolve();
    },
  };
}
const CALM = { scene: true, calm: true };

describe("the page's table", () => {
  it('asks for what a ship needs at once, for what only the scene can take when it is there, and for the rest one by one behind both', async () => {
    const p = page();
    p.arrivals.add(p.row('music', 'better'), p.row('maps', 'better'), p.row('ground', 'controllable'), p.row('craft', 'controllable', 1e6, { needsScene: true }));
    expect(p.asked).toEqual(['ground']);
    p.arrivals.step({ scene: false, calm: true });
    expect(p.asked).toEqual(['ground']);
    p.arrivals.step(CALM);
    expect(p.asked).toEqual(['ground', 'craft']);
    await p.answer('ground');
    p.arrivals.step(CALM);
    expect(p.asked).toHaveLength(2);
    await p.answer('craft');
    p.arrivals.step(CALM);
    p.arrivals.step(CALM);
    expect(p.asked).toEqual(['ground', 'craft', 'music']);
    await p.answer('music');
    p.arrivals.step(CALM);
    expect(p.asked).toEqual(['ground', 'craft', 'music', 'maps']);
  });

  it('keeps what is large out of the first minute, behind everything small', async () => {
    const p = page();
    p.arrivals.add(p.row('clouds', 'better', 2 * LARGE_BYTES), p.row('sounds', 'better'));
    p.arrivals.step(CALM);
    await p.answer('sounds');
    p.at(FIRST_MINUTE_MS - 1);
    p.arrivals.step(CALM);
    expect(p.asked).toEqual(['sounds']);
    p.at(FIRST_MINUTE_MS);
    p.arrivals.step(CALM);
    expect(p.asked).toEqual(['sounds', 'clouds']);
  });

  it('gives the link to a player who waits for a ship: nothing better is begun, and what is on its way in pieces stands back', async () => {
    const p = page();
    const had: number[] = [];
    const piece = (n: number): Promise<void> => p.queue.ask({ key: `maps ${n}`, lane: 'better', bytes: 1e5, by: n, part: true, run: async () => void had.push(n) });
    p.arrivals.add(p.row('maps', 'better', 1e6), p.row('sounds', 'better'));
    p.arrivals.step(CALM);
    void piece(1);
    p.arrivals.step({ scene: true, calm: false });
    void piece(2);
    p.arrivals.add(p.row('the ground of another pad', 'controllable'));
    expect(p.asked).toEqual(['maps', 'the ground of another pad']);
    p.arrivals.step(CALM);
    expect(had).toEqual([1]);
    await p.answer('the ground of another pad');
    p.arrivals.step(CALM);
    expect(had).toEqual([1, 2]);
  });

  it('asks once for one thing, sooner when it turns out to be needed sooner, and goes on behind one that fails', async () => {
    const p = page();
    p.arrivals.add(p.row('the whole body', 'better', 2 * LARGE_BYTES), { what: 'broken', moment: 'controllable', bytes: 1, ask: () => Promise.reject(new Error('gone')) });
    p.arrivals.add(p.row('the whole body', 'controllable', 2 * LARGE_BYTES));
    p.arrivals.add(p.row('the whole body', 'better', 2 * LARGE_BYTES), p.row('sounds', 'better'));
    expect(p.asked).toEqual(['the whole body']);
    await p.answer('the whole body');
    p.arrivals.step(CALM);
    expect(p.asked).toEqual(['the whole body', 'sounds']);
    expect(p.arrivals.isIn('the whole body')).toBe(true);
  });

  it('asks a renderer that is made unseen for the place the player is at, also one chosen meanwhile, and for the other places once it is seen', async () => {
    const p = page();
    const coming = {} as PictureFeatures;
    const ofComing: string[] = [];
    const drawn = (what: string, ofPicture: Arrival['ofPicture'] = 'behind'): Arrival => ({ what, moment: 'controllable', bytes: 1, needsScene: true, ofPicture, ask: async (of) => void (of === coming && ofComing.push(what)) });
    const steps = async (): Promise<void> => {
      for (let i = 0; i < 8; i++) {
        p.arrivals.step(CALM);
        await Promise.resolve();
      }
    };
    p.arrivals.add(drawn('the fleet'), drawn('the cabin'), drawn('the ground', 'before'));
    p.arrivals.goTo(drawn('pad 1'));
    await steps();
    p.arrivals.goTo(drawn('pad 2'));
    await steps();
    p.arrivals.nextPicture(coming);
    await steps();
    expect(ofComing).toEqual(['pad 2', 'the ground']);
    p.arrivals.goTo(drawn('pad 3'));
    expect(p.arrivals.nextPictureReady()).toBe(false);
    await steps();
    expect(ofComing).toEqual(['pad 2', 'the ground', 'pad 3']);
    expect(p.arrivals.nextPictureReady()).toBe(true);
    p.arrivals.nextPicture(coming, true);
    await steps();
    expect(ofComing).toEqual(['pad 2', 'the ground', 'pad 3', 'the fleet', 'the cabin', 'pad 1']);
    p.arrivals.nextPicture(null);
    p.arrivals.goTo(drawn('pad 4'));
    await steps();
    expect(ofComing).toHaveLength(6);
  });
});

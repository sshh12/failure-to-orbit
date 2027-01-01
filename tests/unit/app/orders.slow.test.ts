/** A goal the server flew on while nobody looked, and its player back in the burn: who holds which lever. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { aboard, act, begins, type Browser, CARD, kept, loadsAnew, on, PANEL, picks, shuts, world } from './ordersPage';

beforeEach(begins);
afterEach(shuts);

/** Given to Auto, and the player gone until its first burn has begun; then they are back on a new page, in their seat. */
async function backInABurn(km = 300): Promise<Browser> {
  const { b, vesselId } = await aboard();
  await picks(b, km);
  await b.reads(PANEL, 'Raise the orbit');
  await b.taps(on('auto'));
  await b.reads(CARD, 'Coasting');
  shuts();
  for (let s = 0; s < 400 && kept()[0]?.leg?.kind !== 'burn'; s += 5) await world.run(5);
  return loadsAnew(vesselId);
}

describe('a goal that was flown on while nobody looked', { timeout: 120_000 }, () => {
  it('has gone on by the time its player is back, shares the stick, lets go with the engines as they run, and takes the ship back', async () => {
    const b = await backInABurn(30_000);
    expect(await b.runs(200, () => b.throttle > 0)).toBe(true);
    /** The least the engines gave for so long. */
    const least = async (seconds: number): Promise<number> => {
      let least = 1;
      for (let t = 0; t < seconds; t += 0.1) {
        await b.runs(0.1);
        least = Math.min(least, b.throttle);
      }
      return least;
    };
    expect(await least(2)).toBe(1);
    b.hold = { ...b.hold, pitch: 0.4 };
    expect(await least(0.5)).toBe(1);
    expect(b.sees(CARD)).toContain('You turn, I hold the thrust.');
    b.hold = { ...b.hold, pitch: 0 };
    await b.taps(act('takeOver'));
    expect(await least(1)).toBe(1);
    expect(kept()).toMatchObject([{ state: 'held', heldBy: 'owner' }]);
    expect(b.sees(CARD)).toMatch(/^YOU /);
    b.hold = { ...b.hold, throttle: 0 };
    expect(await b.runs(3, () => b.throttle === 0)).toBe(true);

    await b.auto();
    await b.reads(CARD, /^AUTO /);
    expect(kept()).toMatchObject([{ state: 'flying' }]);
    await b.runs(1);

    // Whoever pushes the lever has the ship, with the lever where they have pushed it.
    b.hold = { ...b.hold, throttle: 0.3 };
    expect(await b.runs(5, () => kept()[0]!.state === 'held')).toBe(true);
    expect(await least(1)).toBeCloseTo(0.3, 2);
  });
});

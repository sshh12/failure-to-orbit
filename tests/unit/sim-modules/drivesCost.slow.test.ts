/** While a lift is under way its ship looks thirty times a second who is in the way, and a full deck stands around it. */
import { expect } from 'vitest';
import { driveFor } from '@/sim/modules/drive';
import { holdHere } from '@/sim/support/hold';
import { box, yardSetup } from '../docking/stacks';
import { input, islandAt, loadLibrary } from '../sim-island/helpers';
import { onDeck, onLegs } from './decks';
import { timed } from '../../support/speed';

timed('two lifts of a carrier with fourteen jets on deck cost it less than 0.4 ms a tick', async () => {
  const s = yardSetup(await loadLibrary(), { jet: onLegs(15_750, [5, 7, 1.5]) });
  const island = islandAt(s, 'earth');
  const ship = box(s, 'earth', 'fleet-carrier', 'ship', 0);
  ship.hold = holdHere('fixed');
  ship.surface = 'landed';
  island.add(ship);
  for (let k = 0; k < 14; k++) {
    // Two on the first lift, the others in three rows beside it.
    const at = k < 2 ? { x: 22 + 10 * k, y: 49 } : { x: -14 + 11 * (k % 3), y: -40 + 18 * Math.floor(k / 3) };
    // (The deck is 19.5 m up.)
    const jet = onDeck(s, 'jet', `jet-${k}`, ship, { ...at, z: 19.5 + 1.5 + 0.1 });
    jet.hold = holdHere('asleep');
    jet.surface = 'landed';
    island.add(jet);
  }
  for (let i = 0; i < 240; i++) island.step();
  const asleep = (): number => island.members.filter((m) => m.vessel.hold?.kind === 'asleep').length;
  expect(asleep()).toBe(14);
  // The least of many short runs: what else the machine does only adds to it.
  const least = (): number => {
    let best = Infinity;
    for (let n = 0; n < 60; n++) {
      const t = performance.now();
      for (let k = 0; k < 16; k++) island.step();
      best = Math.min(best, (performance.now() - t) / 16);
    }
    return best;
  };
  least();
  const still = least();
  const part = ship.parts.find((p) => driveFor(p, 'lift-1') !== null)!.instanceId;
  for (const joint of ['lift-1', 'lift-2']) expect(island.applyInput(input(island.tick, { kind: 'joint', key: { craft: 'ship', part }, joint, to: 11 } as never))).toMatchObject({ accepted: true });
  const ms = least() - still;
  expect(island.members.some((m) => m.vessel.hold?.frame.kind === 'part'), 'the lift is still on its way').toBe(true);
  expect(asleep()).toBe(14);
  expect(ms, `${ms.toFixed(2)} ms`).toBeLessThan(0.4);
});

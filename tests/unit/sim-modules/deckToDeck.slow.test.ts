/**
 * A JET GOES FROM ONE SHIP TO ANOTHER, both under way on the sea of the game: on to the catapult, off it, twenty kilometres over the water,
 * round behind the other, into a wire of hers between what stands on her deck, and there it stays while she goes on. Flown in one go by
 * somebody with a player's controls and a player's eyes (./deckPilot.ts).
 */
import { expect, it } from 'vitest';
import type { HookModuleState } from '@/core/contracts/machines';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { Island } from '@/sim/island';
import { loadLibrary } from '../sim-island/helpers';
import { DeckPilot } from './deckPilot';
import { deckOf, onFoot, openSea, seatIn, seenIn, spotsOf, standing, underWay } from './twoShips';

const KM = 1000;
const STANDS = 120;

/** Where a craft is on a ship, in the ship's axes. */
function aboard(island: Island, ship: string, id: string): Vec3 {
  const on = island.member(ship)!.vessel;
  return quat.rotateInv(on.q, v3.sub(island.member(id)!.vessel.r, on.r));
}

it('a jet that is shot off one ship takes a wire of another, and nobody and nothing on their decks is moved by it', async () => {
  const defs = await loadLibrary();
  const sea = openSea(defs);
  const island = underWay(sea, { a: { x: 0, y: 0, heading: 200 * DEG, speed: 10 }, b: { x: -6.8 * KM, y: -18.8 * KM, heading: 20 * DEG, speed: 8 } });
  island.add(standing(sea, island, 'jet', 'a', -17, -48, -4 * DEG, 0.5), { pilot: 'ann', attended: true });
  const parked = spotsOf(defs).map(({ id, x, y, heading }) => {
    island.add(standing(sea, island, id, 'b', x, y, heading));
    return id;
  });
  // (One beside the track a step out of the reach of the wings, one where the crew of the wires stands.)
  onFoot(sea, island, 'eve', 'a', -12.8, 0);
  onFoot(sea, island, 'ivo', 'b', -27, -105);
  const decks = { a: deckOf(defs, 3), b: deckOf(defs) };
  const pilot = new DeckPilot(seatIn(sea, island, 'ann'), { from: 'a', to: 'b', approach: 70 });
  const people = new Map<string, Vec3>();
  const places = new Map<string, Vec3>();
  let worst = 0;
  let cleanUp = false;
  let stoppedAt: Vec3 | null = null;
  let stood = 0;
  for (let k = 0; stood < STANDS && k < 700 * 120; k++) {
    island.step();
    if (pilot.stage === 'stands') stood += 1 / 120;
    if (k % 2) continue;
    const seen = seenIn(sea, island, 'jet', decks);
    pilot.see(seen);
    worst = Math.max(worst, island.member('jet')!.vessel.gLoad);
    if (pilot.stage === 'transit' && !seen.gear && seen.flaps === 0) cleanUp = true;
    if (k === 10 * 120) {
      for (const { person } of island.persons) people.set(person.account, { ...person.p });
      for (const id of parked) places.set(id, aboard(island, 'b', id));
    }
    if (pilot.stage === 'stands') stoppedAt ??= aboard(island, 'b', 'jet');
  }
  const told = pilot.log.map(({ t, what }) => `${t.toFixed(0)} ${what}`).join('\n');
  expect(pilot.stage, told).toBe('stands');
  expect(pilot.passes, told).toEqual([{ kind: 'wire', why: '' }]);
  expect(cleanUp).toBe(true);
  expect(worst).toBeLessThan(5);
  const hook = island.member('jet')!.vessel.parts.flatMap((p) => p.modules).find((m): m is HookModuleState => m.type === 'hook')!;
  expect(hook).toMatchObject({ down: false, engaged: null });
  expect(v3.dist(aboard(island, 'b', 'jet'), stoppedAt!)).toBeLessThan(0.05);
  expect(people.size).toBe(2);
  for (const { person } of island.persons) expect(v3.dist(person.p, people.get(person.account)!), person.account).toBeLessThan(1e-3);
  for (const [id, was] of places) expect(v3.dist(aboard(island, 'b', id), was), id).toBeLessThan(0.02);
}, 300_000);

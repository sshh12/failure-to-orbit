/** What takes long at sea: the greatest ship in a rough one with cargo on her deck, every ship from afar to a berth, and ten minutes on a course. */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { quat } from '@/core/math/quat';
import { DEG, TWO_PI } from '@/core/math/scalar';
import { v3 } from '@/core/math/vec3';
import type { Island } from '@/sim/island';
import { assembleVessel, computeMassProps, seededCraftIds } from '@/sim/vessel';
import { withBoxes } from '../docking/stacks';
import { loadLibrary, TICK0 } from '../sim-island/helpers';
import { act, berthAndLeave, board, follow, hands, harbour, holdOf, run, seaAt, seen, ship, watch, waves, way } from './harbour';

let defs: DefLibrary;
let own: number;
beforeAll(async () => {
  defs = withBoxes(await loadLibrary(), { crate: { mass: 1250, size: [2.5, 2.5, 1] } });
  own = waves(defs);
});

const CARRIER = 'fleet-carrier';
const PILOT = 'pilot';
const BOW = [CARRIER, { x: 20, y: 150, z: 19.5 }] as const;
const STERN = [CARRIER, { x: -20, y: -150, z: 19.5 }] as const;

/** A crate let down on to the flight deck, `x` across and `y` along it. */
function crate(island: Island, x: number, y: number): void {
  const deck = island.member(CARRIER)!.vessel;
  const v = assembleVessel(defs, 'crate', { stagesAlreadyFired: 0, craft: { craftId: 'crate', ownerId: 'o', joinedTick: TICK0, ids: seededCraftIds() } });
  computeMassProps(v);
  v.surface = 'none';
  v.hold = null;
  const at = { x, y, z: 19.5 + 0.5 + 0.02 };
  v.q = quat.clone(deck.q);
  v.w = v3.clone(deck.w);
  v.r = v3.add(deck.r, quat.rotate(deck.q, at));
  v.v = v3.add(deck.v, quat.rotate(deck.q, v3.cross(deck.w, at)));
  island.add(v);
}

describe('a great ship at anchor', () => {
  it('lies to it in a rough sea and is taken again, and neither she nor what stands on her deck jumps by a millimetre', () => {
    const h = harbour(defs, 3.2 / own, 60, false);
    const island = seaAt(h, 'authoritative', false);
    island.add(ship(h, CARRIER, CARRIER, { x: 2000, y: 0, heading: 0.6 }));
    run(island, 60);
    crate(island, 10, 100);
    run(island, 5);
    board(island, CARRIER, PILOT);
    const at = watch(h, island, [BOW, STERN, ['crate', v3.zero()]]);
    const { page, told, run: go } = follow(h, island);
    go(4, at.look);
    expect(holdOf(island, CARRIER)).toBeUndefined();
    act(h, island, PILOT, 'anchor');
    go(60, at.look);
    expect(holdOf(island, CARRIER)).toBe('moored');
    expect(holdOf(page, CARRIER), 'and the page knows').toBe('moored');
    const lay = seen(h, island, CARRIER).p;
    let low = Infinity;
    let high = -Infinity;
    const words = told.length;
    go(60, () => {
      at.look();
      const { z } = seen(h, island, CARRIER, BOW[1]).p;
      [low, high] = [Math.min(low, z), Math.max(high, z)];
    });
    expect(high - low, 'she goes on with the swell').toBeGreaterThan(0.3);
    const lies = seen(h, island, CARRIER).p;
    expect(Math.hypot(lies.x - lay.x, lies.y - lay.y), 'and stays where she is').toBeLessThan(0.5);
    expect(told.length, 'which nobody has to be told').toBe(words);
    // Taken again: the anchor comes up and the screws turn.
    act(h, island, PILOT, 'anchor');
    hands(h, island, PILOT, { bells: 0.4 });
    go(60, at.look);
    expect(holdOf(island, CARRIER)).toBeUndefined();
    expect(way(h, island, CARRIER).y).toBeGreaterThan(0.5);
    expect(at.most).toBeLessThan(1e-3);
  });
});

describe('a ship under way', () => {
  it.each([0, 2.2])('keeps a heading within half a degree for ten minutes in sea state 4 (%d rad to the waves)', (from) => {
    const h = harbour(defs, 1.9 / own, 4000, false);
    const island = seaAt(h, 'authoritative', false);
    island.add(ship(h, CARRIER, CARRIER, { x: 5000, y: 0, heading: from, speed: 8 }));
    board(island, CARRIER, PILOT);
    hands(h, island, PILOT, { bells: 0.5 });
    const wanted = from + 20 * DEG;
    act(h, island, PILOT, 'heading', wanted);
    run(island, 180);
    let off = 0;
    run(island, 600, () => {
      const by = seen(h, island, CARRIER).heading - wanted;
      off = Math.max(off, Math.abs(by - TWO_PI * Math.round(by / TWO_PI)));
    });
    expect(off / DEG).toBeLessThan(0.5);
  });

  it.each([[CARRIER, 200, 4], ['harbour-tug', 60, 6], ['rescue-boat', 60, -15], ['rescue-boat', 40, 170]] as const)('%s comes to a berth from %d m off, %d degrees askew', (id, gap, askew) => berthAndLeave(harbour(defs), id, gap, askew * DEG, 330));
});

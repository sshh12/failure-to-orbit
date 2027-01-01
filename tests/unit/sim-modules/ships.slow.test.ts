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
import { act, berthAndLeave, board, FACE, follow, hands, harbour, helm, holdOf, pointAt, run, seaAt, seen, ship, spanAt, watch, waves, way } from './harbour';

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

  it.each(['harbour-tug', 'rescue-boat'])('small as she is (%s) lies half a degree off her heading at most on average, and three as the waves take her', (id) => {
    const h = harbour(defs, 1.9 / own, 4000, false);
    const island = seaAt(h, 'authoritative', false);
    const wanted = 1.1;
    island.add(ship(h, id, id, { x: 5000, y: 0, heading: wanted, speed: 5 }));
    board(island, id, PILOT);
    act(h, island, PILOT, 'heading', wanted);
    act(h, island, PILOT, 'cruise', 5);
    run(island, 60);
    let most = 0;
    let sum = 0;
    run(island, 600, () => {
      const by = seen(h, island, id).heading - wanted;
      most = Math.max(most, Math.abs(by));
      sum += by;
    });
    expect(Math.abs(sum / 72_000) / DEG).toBeLessThan(0.5);
    expect(most / DEG).toBeLessThan(3);
  });

  it.each([['harbour-tug', 60, 16, 90, 1, 0], ['rescue-boat', 60, 160, 170, 2, 0.3], [CARRIER, 60, -300, 5, 0, 0]] as const)(
    '%s, %d m off at %d m along the pier, %d degrees askew with %d m/s on, is laid by the span she is told and stays there',
    (id, gap, y, askew, speed, bells) => {
      const h = harbour(defs);
      const { beam, length } = h.defs.vehicles[id]!.handling! as { beam: number; length: number };
      const island = seaAt(h);
      island.add(ship(h, id, id, { x: FACE + beam / 2 + gap + (length / 2) * Math.abs(Math.sin(askew * DEG)), y, heading: askew * DEG, speed }));
      board(island, id, PILOT);
      // (Her bells stand where they stood.)
      hands(h, island, PILOT, { bells });
      run(island, 1);
      act(h, island, PILOT, 'berth', spanAt(16));
      for (let t = 0; t < 420 && holdOf(island, id) === undefined; t += 5) run(island, 5);
      run(island, 30);
      expect(holdOf(island, id)).toBe('moored');
      expect(Math.abs(seen(h, island, id).p.y - 16)).toBeLessThan(length / 2 + 16);
    },
  );

  it('is not pushed on for ever where something is in the way of her berth', () => {
    const h = harbour(defs, 0);
    const island = seaAt(h);
    // On the wrong side of the pier.
    island.add(ship(h, 'harbour-tug', 'tug', { x: -30, y: 16 }));
    board(island, 'tug', PILOT);
    act(h, island, PILOT, 'berth', spanAt(16));
    run(island, 30);
    expect(pointAt(helm(island, 'tug'), 'berth')).toBeDefined();
    run(island, 240);
    expect(pointAt(helm(island, 'tug'), 'berth')).toBeUndefined();
    expect(helm(island, 'tug').applied.every((x) => x === 0), 'and the tugs have let go').toBe(true);
  });

  it.each([CARRIER, 'harbour-tug', 'rescue-boat'])('%s is made fast wherever along the pier she comes to it, on either side', (id) => {
    const h = harbour(defs);
    const { beam } = h.defs.vehicles[id]!.handling! as { beam: number };
    const left: string[] = [];
    for (const heading of [0, Math.PI]) {
      for (const y of [0, 14, 28]) {
        const island = seaAt(h);
        island.add(ship(h, id, id, { x: FACE + beam / 2 + 9, y, heading }));
        board(island, id, PILOT);
        act(h, island, PILOT, 'berth', spanAt(16));
        for (let t = 0; t < 120 && holdOf(island, id) === undefined; t += 5) run(island, 5);
        if (holdOf(island, id) !== 'moored') left.push(`${heading === 0 ? 'port' : 'starboard'} side at ${y} m, ${(seen(h, island, id).p.x - FACE - beam / 2).toFixed(1)} m off`);
      }
    }
    expect(left).toEqual([]);
  });
});

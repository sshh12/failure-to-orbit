/** Ships in the game's own sea: at anchor, along a pier with the harbour's help and away from it, and on a course that is kept. */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { DEG } from '@/core/math/scalar';
import { parkedOf, readDocument, VESSEL_DOCUMENT, vesselOf, writeDocument } from '@/universe/documents';
import { loadLibrary, TICK0 } from '../sim-island/helpers';
import { act, berthAndLeave, board, FACE, follow, hands, harbour, helm, holdOf, pointAt, run, SEA, seaAt, seen, ship, spanAt, watch, way } from './harbour';

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadLibrary();
});

const PILOT = 'pilot';
const beamOf = (id: string): number => defs.vehicles[id]!.handling!['beam']!;

describe('a ship at anchor', () => {
  it('lies to it without a jump, and a page that follows has her where the server has', () => {
    const h = harbour(defs, 1, 60, false);
    const island = seaAt(h, 'authoritative', false);
    island.add(ship(h, 'rescue-boat', 'boat', { x: 2000, y: 0, heading: 0.6 }));
    run(island, 5);
    board(island, 'boat', PILOT);
    const at = watch(h, island, [['boat', { x: 0, y: 12, z: 2 }]]);
    const { page, run: go } = follow(h, island);
    act(h, island, PILOT, 'anchor');
    go(20, at.look);
    expect(holdOf(island, 'boat')).toBe('moored');
    expect(holdOf(page, 'boat')).toBe('moored');
    act(h, island, PILOT, 'anchor');
    hands(h, island, PILOT, { bells: 0.5 });
    go(15, at.look);
    expect(holdOf(island, 'boat')).toBeUndefined();
    expect(way(h, island, 'boat').y).toBeGreaterThan(2);
    expect(at.most).toBeLessThan(1e-3);
  });

  it('is written down and built again, and lies where she would have been, to the bit', () => {
    const h = harbour(defs, 1, 60, false);
    const island = seaAt(h, 'authoritative', false);
    island.add(ship(h, 'rescue-boat', 'boat', { x: 2000, y: 0 }));
    run(island, 2);
    board(island, 'boat', PILOT);
    act(h, island, PILOT, 'anchor');
    run(island, 5);
    const { vessel } = island.member('boat')!;
    const written = readDocument(VESSEL_DOCUMENT, writeDocument(VESSEL_DOCUMENT, parkedOf(vessel, { defs, body: SEA, tick: island.tick, born: TICK0, batch: 0 })!));
    if (!written.ok) throw new Error(written.error);
    const built = vesselOf(written.doc, defs).vessel;
    const later = seaAt(h, 'authoritative', false);
    run(later, 7);
    built.r = vessel.r;
    later.add(built);
    for (const i of [island, later]) run(i, 5);
    expect(holdOf(later, 'boat')).toBe('moored');
    expect(seen(h, later, 'boat')).toEqual(seen(h, island, 'boat'));
  });

  it('has none that reaches the ground of the open ocean', () => {
    const h = harbour(defs, 0, 4000, false);
    const island = seaAt(h, 'authoritative', false);
    island.add(ship(h, 'rescue-boat', 'boat', { x: 2000, y: 0 }));
    run(island, 1);
    board(island, 'boat', PILOT);
    act(h, island, PILOT, 'anchor');
    run(island, 10);
    expect(holdOf(island, 'boat')).toBeUndefined();
  });
});

describe('a ship and a pier', () => {
  it('is laid along it, touches gently, is made fast, and is taken off again without a jump', () => berthAndLeave(harbour(defs), 'harbour-tug', 8, 3 * DEG, 100));

  it('is moved sideways by the harbour\'s tugs, and by nobody out at sea', () => {
    const h = harbour(defs, 0);
    const [near, far] = [300, 9000].map((x) => {
      const island = seaAt(h);
      island.add(ship(h, 'rescue-boat', 'boat', { x, y: 0 }));
      board(island, 'boat', PILOT);
      hands(h, island, PILOT, { sway: 1 });
      run(island, 30);
      return seen(h, island, 'boat').p.x - x;
    });
    expect(near).toBeGreaterThan(5);
    expect(Math.abs(far!)).toBeLessThan(0.1);
  });

  it('lets a moored ship go to somebody who puts her screws to work, and does not take her back while she leaves', () => {
    const h = harbour(defs);
    const island = seaAt(h);
    island.add(ship(h, 'harbour-tug', 'tug', { x: FACE + beamOf('harbour-tug') / 2 + 0.3, y: 16 }));
    run(island, 30);
    expect(holdOf(island, 'tug'), 'one that lies still along it is made fast by itself').toBe('moored');
    board(island, 'tug', PILOT);
    hands(h, island, PILOT, { bells: 0.5 });
    let back = false;
    let loose = false;
    run(island, 60, () => {
      const held = holdOf(island, 'tug') !== undefined;
      if (loose && held) back = true;
      loose ||= !held;
    });
    expect(loose).toBe(true);
    expect(back).toBe(false);
    expect(seen(h, island, 'tug').p.y - 16).toBeGreaterThan(50);
  });

  it('keeps no hold of one whose screws have only nudged her, until she is asked back on to it', () => {
    const h = harbour(defs);
    const island = seaAt(h);
    island.add(ship(h, 'harbour-tug', 'tug', { x: FACE + beamOf('harbour-tug') / 2 + 0.3, y: 16 }));
    run(island, 30);
    board(island, 'tug', PILOT);
    hands(h, island, PILOT, { bells: 0.2 });
    run(island, 3);
    hands(h, island, PILOT, {});
    let held = false;
    run(island, 30, () => (held ||= holdOf(island, 'tug') !== undefined));
    expect(held).toBe(false);
    expect(seen(h, island, 'tug').p.x - FACE - beamOf('harbour-tug') / 2, 'though she lies at it still').toBeLessThan(1);
    act(h, island, PILOT, 'berth', spanAt(16));
    run(island, 30);
    expect(holdOf(island, 'tug')).toBe('moored');
  });
});

describe('a ship under way', () => {
  it('turns out when the wheel is let go, keeps the heading she comes to, and goes as fast as she is told', () => {
    const h = harbour(defs, 0.2, 4000, false);
    const island = seaAt(h, 'authoritative', false);
    island.add(ship(h, 'rescue-boat', 'boat', { x: 5000, y: 0, speed: 7 }));
    board(island, 'boat', PILOT);
    hands(h, island, PILOT, { bells: 0.5, rudder: 0.4 });
    run(island, 20);
    hands(h, island, PILOT, { bells: 0.5 });
    const bow = (): number => seen(h, island, 'boat').heading / DEG;
    const from = bow();
    let far = -Infinity;
    run(island, 40, () => (far = Math.max(far, bow())));
    const kept = bow();
    expect(kept, 'on in the turn she was in').toBeGreaterThan(from + 5);
    expect(far - kept, 'and not back again').toBeLessThan(5);
    act(h, island, PILOT, 'cruise', 10);
    run(island, 120);
    expect(Math.abs(bow() - kept)).toBeLessThan(1);
    expect(Math.abs(way(h, island, 'boat').y - 10)).toBeLessThan(0.2);
  });

  it('sails on at her speed when the way to a berth is taken away from her', () => {
    const h = harbour(defs, 0.2);
    const island = seaAt(h);
    island.add(ship(h, 'rescue-boat', 'boat', { x: 400, y: 0, speed: 5 }));
    board(island, 'boat', PILOT);
    act(h, island, PILOT, 'berth', spanAt(16));
    run(island, 1);
    act(h, island, PILOT, 'cruise', 5);
    act(h, island, PILOT, 'berth');
    run(island, 60);
    expect(pointAt(helm(island, 'boat'), 'berth')).toBeUndefined();
    expect(Math.abs(way(h, island, 'boat').y - 5)).toBeLessThan(0.2);
  });

  it('comes to her heading while she is brought to a stop, though her drives push the other way then', () => {
    const h = harbour(defs, 0.2, 4000, false);
    const island = seaAt(h, 'authoritative', false);
    island.add(ship(h, 'harbour-tug', 'tug', { x: 5000, y: 0, heading: 5 * DEG, speed: 6 }));
    board(island, 'tug', PILOT);
    act(h, island, PILOT, 'heading', 0);
    act(h, island, PILOT, 'cruise', 0);
    let off = 0;
    run(island, 60, () => (off = Math.max(off, Math.abs(seen(h, island, 'tug').heading) / DEG)));
    expect(Math.abs(way(h, island, 'tug').y)).toBeLessThan(0.3);
    expect(off, 'no farther off than she was').toBeLessThan(6);
  });
});

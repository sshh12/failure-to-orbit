import { describe, expect, it } from 'vitest';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { CART_HEIGHT, DECK, DEG, HUBS, R, SEA, hillside, lab, labDefs, plan, turn, type Lab } from './lab';

const NOW = 26 * 365 * 86_400 * TICKS_PER_SECOND + 77;
const heightOf = (p: Vec3): number => v3.len(p) - R;

describe('what stands on a ship at home', () => {
  it('rides her: it keeps its stand, goes with her and turns with her, all the way round', () => {
    const { roster } = lab();
    const h = 4;
    for (let i = 0; i < 60; i++) {
      const tick = NOW + i * 5009;
      const ship = roster.homeInBody('ferry-1', 0, tick)!;
      for (let k = 0; k < 3; k++) {
        const cart = roster.homeInBody('carts-aboard', k, tick)!;
        const before = roster.homeInBody('carts-aboard', k, tick - h)!;
        const after = roster.homeInBody('carts-aboard', k, tick + h)!;
        expect(v3.dist(v3.scale(v3.sub(after.p, before.p), TICKS_PER_SECOND / (2 * h)), cart.v)).toBeLessThan(5e-3);
        const rate = v3.scale(quat.toRotVec(quat.mul(quat.conj(before.q), after.q)), TICKS_PER_SECOND / (2 * h));
        expect(v3.dist(rate, cart.w)).toBeLessThan(6e-3);
        expect(v3.dist(cart.p, ship.p)).toBeLessThan(110);
      }
    }
  });

  it('stands with its wheels on the deck, at the end of the stand, looking along it', () => {
    const { roster } = lab();
    const [first, second, bow] = [0, 1, 2].map((k) => roster.homePose('carts-aboard', k, NOW)!);
    expect(first!.frame).toEqual({ kind: 'part', craft: 'ferry-1#0', part: 'hull' });
    expect(v3.dist(first!.p, { x: 13, y: 30, z: DECK + CART_HEIGHT })).toBeLessThan(1e-9);
    expect(v3.dist(turn(first!.q, 0, 1, 0), v3.unitY())).toBeLessThan(1e-9);
    expect(v3.dist(turn(second!.q, 0, 1, 0), v3.normalize({ x: -5, y: 8, z: 0 }))).toBeLessThan(1e-9);
    // On the bow, which is bolted on turned to starboard: its stand looks to starboard of the ship.
    expect(bow!.frame).toEqual({ kind: 'part', craft: 'ferry-1#0', part: 'bow' });
    const ship = roster.homeInBody('ferry-1', 0, NOW)!;
    const at = roster.homeInBody('carts-aboard', 2, NOW)!;
    expect(v3.dist(turn(at.q, 0, 1, 0), turn(ship.q, 1, 0, 0))).toBeLessThan(1e-9);
    expect(v3.dist(quat.rotateInv(ship.q, v3.sub(at.p, ship.p)), { x: 4, y: 104, z: DECK + 1 + CART_HEIGHT })).toBeLessThan(1e-6);
  });

  it('notices nothing when somebody takes the ship to sea, and has no place when she is lost, until there is another', () => {
    const l = lab();
    const before = l.roster.homePose('carts-aboard', 1, NOW)!;
    const slot = { entry: 'ferry-1', k: 0, n: 0, state: 'out' as const, sinceUpMs: 5 };
    l.slots.set('ferry-1/0', slot);
    expect(l.roster.homePose('carts-aboard', 1, NOW + 9000)).toEqual(before);
    // Only the vessel knows where she is now.
    expect(l.roster.homeInBody('carts-aboard', 1, NOW)).toBeNull();
    l.slots.set('ferry-1/0', { ...slot, state: 'away', n: 1 });
    expect(l.roster.homePose('carts-aboard', 1, NOW)).toBeNull();
    l.slots.set('ferry-1/0', { ...slot, state: 'home', n: 1 });
    expect(l.roster.homePose('carts-aboard', 1, NOW)!.frame).toMatchObject({ craft: 'ferry-1#1' });
  });
});

describe('what stands ashore', () => {
  /** Of the tread of a wheel over the ground right under it. */
  const wheelsOver = (l: Lab, k: number): number[] => {
    const cart = l.roster.homePose('carts-ashore', k, NOW)!;
    return HUBS.map(([x, y]) => {
      const tread = v3.add(cart.p, turn(cart.q, x!, y!, -CART_HEIGHT));
      return heightOf(tread) - hillside(v3.normalize(tread));
    });
  };

  it('has all its wheels on the ground, whatever the slope', () => {
    const l = lab();
    for (const k of [0, 1]) for (const over of wheelsOver(l, k)) expect(Math.abs(over)).toBeLessThan(5e-3);
  });

  it('looks the way its place does, the next one to its right', () => {
    const { roster } = lab();
    const [a, b] = [0, 1].map((k) => roster.homePose('carts-ashore', k, NOW)!);
    const from = plan(v3.normalize(a!.p));
    const ahead = plan(v3.normalize(v3.add(a!.p, turn(a!.q, 0, 100, 0))));
    expect(Math.atan2(ahead.e - from.e, ahead.n - from.n) / DEG).toBeCloseTo(20, 2);
    const next = plan(v3.normalize(b!.p));
    expect(Math.hypot(next.e - from.e, next.n - from.n)).toBeCloseTo(5, 1);
    expect(Math.atan2(next.e - from.e, next.n - from.n) / DEG).toBeCloseTo(110, 0);
  });

  it('floats at its waterline where the sea covers the ground', () => {
    const boat = lab().roster.homePose('dinghy-1', 0, NOW)!;
    expect(hillside(v3.normalize(boat.p))).toBeLessThan(SEA);
    expect(heightOf(boat.p)).toBeCloseTo(SEA, 6);
    expect(v3.angle(turn(boat.q, 0, 0, 1), boat.p)).toBeLessThan(1e-9);
  });

  it('stands upright on its tail when it is made to lift off', () => {
    const hopper = lab().roster.homePose('hopper-1', 0, NOW)!;
    expect(v3.angle(turn(hopper.q, 0, 1, 0), hopper.p)).toBeLessThan(1e-9);
    expect(heightOf(hopper.p) - hillside(v3.normalize(hopper.p))).toBeCloseTo(3.1, 2);
  });

  it('stands on its floor when it is a module or a hut', () => {
    const hut = lab(labDefs((_f, lib) => void (lib.vehicles['hopper']!.kind = 'structure'))).roster.homePose('hopper-1', 0, NOW)!;
    expect(v3.angle(turn(hut.q, 0, 0, 1), hut.p) / DEG).toBeLessThan(5);
    expect(v3.angle(turn(hut.q, 0, 1, 0), hut.p) / DEG).toBeGreaterThan(85);
  });

  it('is nowhere before its ground is loaded, and then where it belongs', () => {
    const l = lab();
    const { ground } = l;
    l.ground = null;
    expect(l.roster.homePose('carts-ashore', 0, NOW)).toBeNull();
    expect(l.roster.near('home', v3.scale(v3.normalize({ x: 1, y: 1, z: 1 }), R), 1e9, NOW).map((t) => t.entry)).not.toContain('carts-ashore');
    l.ground = ground;
    for (const over of wheelsOver(l, 0)) expect(Math.abs(over)).toBeLessThan(5e-3);
  });
});

describe('who asks what is near', () => {
  it('hears of what is at home within reach, the nearest first, and not of what is out', () => {
    const l = lab();
    const cart = l.roster.homeInBody('carts-aboard', 0, NOW)!;
    const aboard = l.roster.near('home', cart.p, 60, NOW);
    expect(aboard[0]!.distance).toBe(0);
    expect(new Set(aboard.map((t) => t.craft))).toEqual(new Set(['ferry-1#0', 'carts-aboard#0', 'carts-aboard#1']));
    expect(l.roster.near('home', cart.p, 100_000, NOW).map((t) => t.distance)).toEqual(l.roster.near('home', cart.p, 100_000, NOW).map((t) => t.distance).sort((a, b) => a - b));
    expect(l.roster.near('home', cart.p, 100_000, NOW)).toHaveLength(8);
    expect(l.roster.near('dry', cart.p, 1e9, NOW)).toHaveLength(0);
    l.slots.set('carts-aboard/1', { entry: 'carts-aboard', k: 1, n: 1, state: 'out', sinceUpMs: 0 });
    expect(l.roster.near('home', cart.p, 60, NOW).map((t) => t.craft)).not.toContain('carts-aboard#1');
  });

  it('is told whose a craft is by its name, also when it is the third of its stand', () => {
    const l = lab();
    expect(l.roster.find('carts-aboard#2')).toMatchObject({ entry: 'carts-aboard', k: 2, state: 'home' });
    l.slots.set('carts-aboard/2', { entry: 'carts-aboard', k: 2, n: 7, state: 'out', sinceUpMs: 0 });
    expect(l.roster.find('carts-aboard#7')).toMatchObject({ k: 2, state: 'out' });
    const others = ['carts-aboard#', 'carts-aboard#01', 'carts-aboard#0x1', 'carts-aboard# 1', 'carts-aboard#1e0', 'carts-aboard#1#1', 'constructor#0', '__proto__#0', 'toString#1', '#', ''];
    for (const none of ['carts-aboard#2', 'carts-aboard#8', 'carts-aboard', 'nobody#0', 'ferry-1-3', '#0', ...others]) expect(l.roster.find(none), none).toBeNull();
  });
});

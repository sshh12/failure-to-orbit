/** CARGO STACKS FOR FIVE MINUTES: nothing creeps, on a deck that is held, on the ground, and on a 100,000 t hull that rolls in the swell all the while. */
import { beforeAll, describe, expect, it } from 'vitest';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import type { Island } from '@/sim/island';
import { islandAt, loadLibrary, setup, type Setup } from '../sim-island/helpers';
import { box, DECK_TOP, floatingHull, heldHull, leanOf, seenFrom, stackOn, yardSetup } from './stacks';

let s: Setup;
beforeAll(async () => {
  s = yardSetup(await loadLibrary(), { feather: { mass: 1250, size: [2.5, 2.5, 2.5] }, half: { mass: 500, size: [2.5, 6, 0.5] }, light: { mass: 250, size: [2.5, 6, 0.5] }, thin: { mass: 125, size: [2.5, 6, 0.5] } });
});

const MINUTES = 5;
const FOUR = ['container', 'container', 'container', 'container'];

/** The farthest each box ever is from where it stood after two seconds, m, and the most it leans, rad. */
function watch(island: Island, base: string, ids: readonly string[]): { shift: number; lean: number } {
  for (let i = 0; i < 240; i++) island.step();
  const at = ids.map((id) => seenFrom(island, base, id));
  let shift = 0;
  let lean = 0;
  for (let i = 0; i < MINUTES * 60 * 120; i++) {
    island.step();
    if (i % 12 !== 0) continue;
    ids.forEach((id, k) => {
      shift = Math.max(shift, v3.dist(at[k]!, seenFrom(island, base, id)));
      lean = Math.max(lean, leanOf(island, base, id));
    });
  }
  return { shift, lean };
}

describe('20 t containers on light pallets for five minutes', () => {
  const C = 'container';
  for (const [name, kinds] of Object.entries({ 'two layers on 500 kg': ['half', C, 'half', C], 'three layers on 250 kg': ['light', C, 'light', C, 'light', C], 'five layers on 250 kg': ['light', C, 'light', C, 'light', C, 'light', C, 'light', C], 'four on one of 125 kg': ['thin', C, C, C, C] })) {
    it.each(['held', 'afloat'] as const)(`${name}, on a deck that is %s: put, and asleep where the deck rests`, (deck) => {
      const island = deck === 'held' ? heldHull(s, 'earth') : floatingHull(s, 20);
      const ids = stackOn(s, 'earth', island, kinds);
      const r = watch(island, 'hull', ids);
      expect(r.shift).toBeLessThan(0.005);
      expect(r.lean).toBeLessThan(0.002);
      if (deck === 'held') for (const id of ids) expect(island.member(id)!.vessel.hold?.kind, id).toBe('asleep');
    }, 120_000);
  }
});

describe('a stack of four 20 t containers for five minutes', () => {
  it('on a held deck: put, and asleep', () => {
    for (const body of ['moon', 'earth']) {
      const island = heldHull(s, body);
      const ids = stackOn(s, body, island, FOUR);
      const r = watch(island, 'hull', ids);
      expect(r.shift, body).toBeLessThan(0.005);
      expect(r.lean, body).toBeLessThan(0.001);
      for (const id of ids) expect(island.member(id)!.vessel.hold?.kind).toBe('asleep');
    }
  });

  it('on the ground: put, and asleep', () => {
    const land = { ...s, deps: { ...s.deps, terrain: setup(s.defs).deps.terrain } };
    const island = islandAt(land, 'earth');
    const ids = FOUR.map((_, k) => `s${k}`);
    ids.forEach((id, k) => void island.add(box(land, 'earth', 'container', id, 1.25 + 0.17 + k * 2.52)));
    const r = watch(island, 's0', ids);
    expect(r.shift).toBeLessThan(0.005);
    for (const id of ids) expect(island.member(id)!.vessel.hold?.kind).toBe('asleep');
  });

  it('on a 100,000 t hull that rolls in the swell: put, though it never rests', () => {
    const island = floatingHull(s);
    const ids = stackOn(s, 'earth', island, FOUR);
    const hull = island.member('hull')!.vessel;
    let least = Infinity;
    let most = 0;
    const tilt = (): void => {
      const t = Math.acos(Math.min(1, v3.dot(quat.rotate(hull.q, { x: 0, y: 0, z: 1 }), v3.normalize(hull.r))));
      least = Math.min(least, t);
      most = Math.max(most, t);
    };
    tilt();
    const r = watch(island, 'hull', ids);
    tilt();
    console.log(`five minutes afloat: farthest from its place ${(r.shift * 1000).toFixed(2)} mm, leaning at most ${((r.lean * 180) / Math.PI).toFixed(3)} deg; the hull at ${((least * 180) / Math.PI).toFixed(2)} and ${((most * 180) / Math.PI).toFixed(2)} deg`);
    expect(r.shift).toBeLessThan(0.01);
    expect(r.lean).toBeLessThan(0.001);
    for (const id of ids) expect(seenFrom(island, 'hull', id).z).toBeGreaterThan(DECK_TOP + 1.2);
  });

  it('1,250 kg on the 100,000 t hull: put', () => {
    const island = floatingHull(s);
    const r = watch(island, 'hull', stackOn(s, 'earth', island, ['feather']));
    expect(r.shift).toBeLessThan(0.01);
    expect(r.lean).toBeLessThan(0.001);
  });
});

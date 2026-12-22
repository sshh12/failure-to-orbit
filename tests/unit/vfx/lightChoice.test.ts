/**
 * THE EFFECTS' LIGHTS ARE CHOSEN WITH A MEMORY (src/render/vfx/lightChoice.ts; round picture-stability 3, B11 at
 * night). At a night lift-off the pad's twelve floodlights leave the plume four of the frame's sixteen
 * places; chosen afresh each frame by power, two candidates of nearly the same power traded the last place on
 * alternate frames and a patch of the apron came and went (period 2). The cases below are made like that: candidates
 * whose powers cross each other every frame by a few per cent.
 */
import { describe, expect, it } from 'vitest';
import type { LocalLight } from '@/core/contracts/render';
import { LIGHT_FADE_SECONDS, LIGHT_HYSTERESIS, StableLightChoice, lightScore, type KeyedLight } from '@/render/vfx/lightChoice';

const DT = 1 / 60;
const light = (power: number, x = 10000): LocalLight => ({ kind: 'point', posRelCam: { x, y: 0, z: 0 }, intensity: [power, power, power], range: 2000, radius: 5 });
const keyed = (key: string, power: number, x?: number): KeyedLight => ({ key, light: light(power, x), power });

/** The plume's six candidates at frame i of a night lift-off: three lines along the flame, three ground points, two of them crossing each other by 2 % a frame. */
function plume(i: number): KeyedLight[] {
  const wobble = i % 2 === 0 ? 1.02 : 0.98;
  return [keyed('line2', 7e5), keyed('line1', 2.75e5 * wobble), keyed('ground0', 2.7e5 / wobble), keyed('ground1', 2.0e5), keyed('ground2', 1.9e5), keyed('line0', 2.5e4)];
}

/** The choice as it was: sorted by power, the first places. */
const oldChoice = (c: KeyedLight[], places: number): string[] => [...c].sort((a, b) => b.power! - a.power!).slice(0, places).map((k) => k.key);

describe('the effects choose the frame\'s lights with a memory', () => {
  it('B11 AT NIGHT: two candidates crossing each other by 2 % every frame - the old choice changed its lights on every frame, this one never', () => {
    const choice = new StableLightChoice();
    let oldChanges = 0;
    let changes = 0;
    let lastOld = '';
    let last = '';
    for (let i = 0; i < 600; i++) {
      const c = plume(i);
      const o = oldChoice(c, 2).sort().join(',');
      if (i > 0 && o !== lastOld) oldChanges++;
      lastOld = o;
      const now = choice.choose(c, 2, DT).map((l) => l.key).sort().join(',');
      if (i > 0 && now !== last) changes++;
      last = now;
    }
    expect(oldChanges).toBe(599);
    expect(changes).toBe(0);
  });

  it('with room for all, every candidate is taken at once and whole, strongest first (as before)', () => {
    const choice = new StableLightChoice();
    const c = plume(0);
    const got = choice.choose(c, 8, DT);
    expect(got.map((l) => l.key)).toEqual(oldChoice(c, 8));
    for (const l of got) expect(l.weight).toBe(1);
    // (Whole: the very light objects of the candidates.)
    expect(got[0]!.light).toBe(c.find((k) => k.key === got[0]!.key)!.light);
  });

  it('a newcomer LIGHT_HYSTERESIS times the weakest held light displaces it: that one FADES OUT over LIGHT_FADE_SECONDS (never a step to nothing between two frames), then the newcomer fades in', () => {
    const choice = new StableLightChoice();
    choice.choose([keyed('a', 1000), keyed('b', 500)], 2, DT);
    // A newcomer just under the bound does nothing.
    const under = choice.choose([keyed('a', 1000), keyed('b', 500), keyed('c', 500 * LIGHT_HYSTERESIS * 0.99)], 2, DT);
    expect(under.map((l) => l.key).sort()).toEqual(['a', 'b']);
    // Over it: b fades.
    const weightsB: number[] = [];
    const weightsC: number[] = [];
    for (let i = 0; i < 60; i++) {
      const got = choice.choose([keyed('a', 1000), keyed('b', 500), keyed('c', 500 * LIGHT_HYSTERESIS * 1.01)], 2, DT);
      expect(got.length).toBeLessThanOrEqual(2);
      weightsB.push(got.find((l) => l.key === 'b')?.weight ?? 0);
      weightsC.push(got.find((l) => l.key === 'c')?.weight ?? 0);
      // The intensity drawn is the light's times its weight.
      for (const l of got) expect(l.light.intensity[0]).toBeCloseTo((l.key === 'a' ? 1000 : l.key === 'b' ? 500 : 500 * LIGHT_HYSTERESIS * 1.01) * l.weight, 9);
    }
    const step = DT / LIGHT_FADE_SECONDS;
    for (let i = 1; i < 60; i++) {
      expect(weightsB[i - 1]! - weightsB[i]!).toBeLessThanOrEqual(step + 1e-12);
      expect(weightsC[i]! - weightsC[i - 1]!).toBeLessThanOrEqual(step + 1e-12);
    }
    expect(weightsB[0]).toBeGreaterThan(0.9);
    expect(weightsB[59]).toBe(0);
    expect(weightsC[59]).toBe(1);
    // About LIGHT_FADE_SECONDS out, then as long in.
    const outFrames = weightsB.findIndex((w) => w === 0);
    expect(outFrames).toBeGreaterThanOrEqual(Math.floor(LIGHT_FADE_SECONDS / DT) - 1);
    expect(outFrames).toBeLessThanOrEqual(Math.ceil(LIGHT_FADE_SECONDS / DT) + 1);
  });

  it('a light whose candidate is gone fades out with its last light; with the clock standing still nothing changes (a held picture, a frame-exact capture)', () => {
    const choice = new StableLightChoice();
    choice.choose([keyed('a', 1000), keyed('b', 500)], 4, DT);
    const still1 = choice.choose([keyed('a', 1000)], 4, 0);
    const still2 = choice.choose([keyed('a', 1000)], 4, 0);
    expect(still2).toEqual(still1);
    expect(still1.find((l) => l.key === 'b')!.weight).toBe(1);
    const w: number[] = [];
    for (let i = 0; i < 30; i++) w.push(choice.choose([keyed('a', 1000)], 4, DT).find((l) => l.key === 'b')?.weight ?? 0);
    expect(w[0]).toBeCloseTo(1 - DT / LIGHT_FADE_SECONDS, 12);
    expect(w[29]).toBe(0);
    for (let i = 1; i < 30; i++) expect(w[i - 1]! - w[i]!).toBeLessThanOrEqual(DT / LIGHT_FADE_SECONDS + 1e-12);
  });

  it('fewer places than lights held: the weakest go at once (the only way a light leaves without its fade)', () => {
    const choice = new StableLightChoice();
    choice.choose([keyed('a', 1000), keyed('b', 500), keyed('c', 300)], 3, DT);
    expect(choice.choose([keyed('a', 1000), keyed('b', 500), keyed('c', 300)], 2, DT).map((l) => l.key)).toEqual(['a', 'b']);
  });

  it('scores a light by its contribution to what the camera sees: intensity over the square of its distance from the eye, no nearer than its radius', () => {
    expect(lightScore(light(1000, 100))).toBeCloseTo(1000 / 1e4, 12);
    expect(lightScore(light(1000, 200))).toBeCloseTo(lightScore(light(1000, 100)) / 4, 12);
    expect(lightScore(light(1000, 1))).toBeCloseTo(1000 / 25, 12);
    // (A near weak light can outrank a far strong one.)
    expect(lightScore(light(100, 100))).toBeGreaterThan(lightScore(light(1000, 1000)));
  });
});

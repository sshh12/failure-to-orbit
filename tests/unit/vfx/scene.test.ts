/**
 * The scene the effects belong to: what the old scene emitted is gone when the
 * page draws another one, and what lives in the effect domain goes on ageing while no vessel is in focus.
 *
 *  - `SceneClock`: a snapshot continues the scene of the frame before by its clock and its scenario;
 *  - `EffectDomain.coast`: without a focus vessel the domain stays where it is (a surface domain on its body, a
 *    space domain in its free fall); it is dropped when its body leaves the snapshot, and `clear` drops it.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { createFakeSim } from '@/core/fakes/fakeSim';
import { v3 } from '@/core/math/vec3';
import { loadVfxData } from '@/render/vfx';
import { EffectDomain } from '@/render/vfx/domain';
import { SceneClock } from '@/render/vfx/scene';

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadDefs(fsDefSource());
});

describe('the scene the effects belong to', () => {
  it('a clock that goes on continues the scene: frame after frame, paused, and under warp up to the gap', () => {
    const scene = new SceneClock(320);
    expect(scene.changed({ ut: 1000, scenario: 'a' }), 'the first frame has no scene before it').toBe(false);
    expect(scene.changed({ ut: 1000 + 1 / 60, scenario: 'a' })).toBe(false);
    expect(scene.changed({ ut: 1000 + 1 / 60, scenario: 'a' }), 'a clock that stands (a pause, a frame-exact capture)').toBe(false);
    expect(scene.changed({ ut: 1017, scenario: 'a' }), 'a frame of a coast at warp 1000').toBe(false);
    expect(scene.changed({ ut: 1337, scenario: 'a' }), 'exactly the gap').toBe(false);
  });

  it('a clock that steps back is another scene: a new flight on the same pad', () => {
    const scene = new SceneClock(320);
    scene.changed({ ut: 5000, scenario: 'pad' });
    scene.changed({ ut: 5012, scenario: 'pad' });
    expect(scene.changed({ ut: 5000, scenario: 'pad' })).toBe(true);
    // ... and from there the new scene is the scene.
    expect(scene.changed({ ut: 5000.02, scenario: 'pad' })).toBe(false);
  });

  it('a clock that jumps past the longest life is another scene: the menu after a shot, a shot of another hour', () => {
    const scene = new SceneClock(320);
    scene.changed({ ut: 5000, scenario: 'pad' });
    expect(scene.changed({ ut: 5320.5, scenario: 'pad' })).toBe(true);
    expect(scene.changed({ ut: 9.1e8, scenario: 'pad' })).toBe(true);
  });

  it('another scenario is another scene, whatever its clock says', () => {
    const scene = new SceneClock(320);
    scene.changed({ ut: 5000, scenario: 'liftoff' });
    expect(scene.changed({ ut: 5000.02, scenario: 'pad-dawn' })).toBe(true);
    expect(scene.changed({ ut: 5000.04, scenario: null }), 'a session without a scenario (the menu, a lobby)').toBe(true);
    expect(scene.changed({ ut: 5000.06, scenario: null })).toBe(false);
  });

  it('the gap the feature uses is the longest life in the data: the pad cloud and the trails, minutes; no particle lives longer', () => {
    const data = loadVfxData(defs);
    const gap = Math.max(data.padSmoke.linger, data.trail.smokeLifetime, data.trail.contrailLifetime);
    const p = data.particles;
    const lives = [p.dust.life, p.ice.life, p.gas.life, p.sparks.life, p.debris.life, p.spray.life, p.ablation.life].map((r) => r[1]);
    expect(gap).toBeGreaterThanOrEqual(Math.max(...lives));
    expect(gap).toBeGreaterThanOrEqual(data.reentry.trail.trainLifetime);
  });
});

describe('the effect domain without a focus vessel', () => {
  it('before any vessel there is no domain to coast in', () => {
    const snap = createFakeSim(defs, { scene: 'pad' }).peek();
    expect(new EffectDomain().coast(defs, snap, 0.1)).toBeNull();
  });

  it('a surface domain stays on its body: the same origin, no reset, no rebase, frame after frame', () => {
    const sim = createFakeSim(defs, { scene: 'pad' });
    const domain = new EffectDomain();
    const snap = sim.peek();
    const first = domain.update(defs, snap, snap.vessels[0]!, 0);
    expect(first.state.kind).toBe('surface');
    const origin = v3.clone(first.state.origin);
    for (let i = 0; i < 30; i++) {
      sim.advance(0.1);
      const frame = domain.coast(defs, sim.peek(), 0.1)!;
      expect(frame).not.toBeNull();
      expect(frame.reset).toBe(false);
      expect(frame.rebase).toBeNull();
      expect(frame.state.kind).toBe('surface');
      expect(v3.dist(frame.state.origin, origin)).toBe(0);
      expect(frame.gravity).toBeGreaterThan(9);
    }
  });

  it('a space domain goes on in its free fall, as it does under a focus vessel that coasts', () => {
    const snap = createFakeSim(defs, { scene: 'lowOrbit' }).peek();
    const withFocus = new EffectDomain();
    const without = new EffectDomain();
    const a = withFocus.update(defs, snap, snap.vessels[0]!, 0);
    without.update(defs, snap, snap.vessels[0]!, 0);
    expect(a.state.kind).toBe('space');
    // (The same snapshot again and again: the vessel stands in it while both origins fall a tenth of a second,
    // some 800 m, which is short of the distance at which the focused domain is put back on its vessel.)
    let b = a;
    let c = a;
    for (let i = 0; i < 10; i++) {
      b = withFocus.update(defs, snap, snap.vessels[0]!, 0.01);
      expect(b.rebase).toBeNull();
      c = without.coast(defs, snap, 0.01)!;
    }
    expect(v3.dist(c.state.origin, b.state.origin)).toBe(0);
    expect(v3.dist(c.state.velocity, b.state.velocity)).toBe(0);
    expect(v3.dist(c.state.origin, snap.vessels[0]!.r)).toBeGreaterThan(500);
  });

  it('a domain whose body has left the snapshot is dropped, and so is a cleared one: the next vessel starts one (reset)', () => {
    const snap = createFakeSim(defs, { scene: 'pad' }).peek();
    const domain = new EffectDomain();
    domain.update(defs, snap, snap.vessels[0]!, 0);
    const bodyId = snap.vessels[0]!.bodyId;
    expect(domain.coast(defs, { ...snap, bodies: snap.bodies.filter((b) => b.id !== bodyId) }, 0.1)).toBeNull();
    expect(domain.current).toBeNull();
    expect(domain.update(defs, snap, snap.vessels[0]!, 0).reset).toBe(true);
    domain.clear();
    expect(domain.current).toBeNull();
    expect(domain.coast(defs, snap, 0.1)).toBeNull();
    expect(domain.update(defs, snap, snap.vessels[0]!, 0).reset).toBe(true);
  });
});

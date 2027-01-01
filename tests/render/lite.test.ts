import { describe, expect, it } from 'vitest';
import type { PartSnapshot } from '@/core/contracts/sim';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { sceneOf, type Scene } from './liteScenes';
import { D, defs, fourScenes, GROUND, PLAIN, stage } from './liteStage';

describe.skipIf(!D)('what a phone draws', () => {
  it('a pad, an orbit, the Moon and forty craft are inside a frame\'s cost', () => fourScenes(PLAIN), 120_000);

  it('a craft that separates is two, one that is gone or behind the camera is none, and nothing is asked of the device that it refuses', async () => {
    const s = await stage(PLAIN);
    const scene = sceneOf(defs, 'orbit');
    await s.settle(scene);
    const { stats } = s.craft.vessels;
    expect(stats.things).toBe(1);
    const whole = stats.triangles;

    const [v] = scene.snapshot.vessels;
    const low = v!.parts.filter((p) => p.localPos.y < 0);
    const high = v!.parts.filter((p) => p.localPos.y >= 0);
    expect(Math.min(low.length, high.length)).toBeGreaterThan(0);
    const left = low.map((p) => ({ ...p, craftId: 'left' }));
    const two = { ...scene.snapshot, revision: 2, vessels: [{ ...v!, parts: high }, { ...v!, id: 'left', name: 'left', crafts: [{ ...v!.crafts[0]!, id: 'left' }], parts: left }] };
    await s.frame({ ...scene, snapshot: two });
    // (No frame without the ship: what it is made of is in already.)
    expect(stats.triangles).toBeGreaterThan(whole / 3);
    await s.settle({ ...scene, snapshot: two });
    expect(stats.things).toBe(2);

    const back = { ...scene.camera, qViewToRoot: quat.mul(scene.camera.qViewToRoot, quat.fromAxisAngle({ x: 0, y: 1, z: 0 }, Math.PI)) };
    await s.frame({ snapshot: two, camera: back });
    expect(stats.triangles).toBe(0);

    const empty = { ...scene, snapshot: { ...two, revision: 3, vessels: [] } };
    await s.settle(empty);
    expect(stats.things).toBe(0);
    expect(s.errors.map((e) => e.split('\n')[0])).toEqual([]);
    expect(s.said()).toEqual([]);
  }, 120_000);

  it('the renderer that takes the place of one whose card is gone shows the ship and its pad at once', async () => {
    const scene = sceneOf(defs, 'pad', () => GROUND);
    const before = await stage(PLAIN);
    await before.settle(scene);
    const next = await stage(PLAIN);
    for (let i = 0; i < 4; i++) await next.frame(scene, 1 / 60);
    expect(next.craft.vessels.stats.things).toBe(1);
    expect(next.craft.vessels.stats.triangles).toBeGreaterThan(before.craft.vessels.stats.triangles / 3);
    expect(next.craft.site.stats.things).toBeGreaterThan(0);
    expect(next.errors).toEqual([]);
  }, 120_000);

  it('a craft the eye comes to in one step, from so far that most of it was too small to be seen, is whole in the first picture of it', async () => {
    const s = await stage(PLAIN);
    const scene = sceneOf(defs, 'pad', () => GROUND);
    const [v] = scene.snapshot.vessels;
    await s.settle(scene);
    const { stats } = s.craft.vessels;
    let revision = 1;
    let least = Infinity;
    for (const km of [3, 6, 10, 17, 25]) {
      const id = `from ${km} km`;
      const snapshot = { ...scene.snapshot, revision: ++revision, vessels: [{ ...v!, id, crafts: v!.crafts.map((c) => ({ ...c, id })), parts: v!.parts.map((p) => ({ ...p, craftId: id })) }] };
      const far = { ...scene.camera, positionRoot: v3.addScaled(scene.camera.positionRoot, quat.rotate(scene.camera.qViewToRoot, { x: 0, y: 0, z: 1 }), km * 1000) };
      for (let i = 0; i < 2; i++) {
        await s.frame({ snapshot, camera: far });
        if (stats.parts > 0) least = Math.min(least, stats.parts);
      }
      do await s.frame({ snapshot, camera: scene.camera });
      while (stats.waiting > 0);
      expect(stats.parts, id).toBe(v!.parts.length);
    }
    expect(least).toBeLessThan(v!.parts.length);
    expect(s.errors.map((e) => e.split('\n')[0])).toEqual([]);
  }, 120_000);

  it('every craft is drawn where the memory is full, coarser, and as finely as ever once there is room', async () => {
    const s = await stage(PLAIN);
    const { memory } = s.r;
    const { stats } = s.craft.vessels;
    const empty = sceneOf(defs, 'moon', () => GROUND);
    await s.settle({ ...empty, snapshot: { ...empty.snapshot, vessels: [] } });
    memory.buffer('others', memory.budget - memory.bytes, GPUBufferUsage.VERTEX);
    await s.settle(empty);
    const coarse = stats.triangles;
    expect(coarse).toBeGreaterThan(0);
    expect(stats.shadowTriangles).toBeGreaterThan(0);
    memory.free('others');
    await s.settle(empty);
    expect(stats.triangles).toBeGreaterThan(coarse * 2);

    const forty = sceneOf(defs, 'forty', () => GROUND);
    memory.buffer('others', memory.budget - memory.bytes, GPUBufferUsage.VERTEX);
    await s.settle(forty);
    const least = stats.triangles;
    memory.free('others');
    await s.settle(forty);
    expect(least).toBeGreaterThan(stats.triangles / 10);
    expect(s.errors.map((e) => e.split('\n')[0])).toEqual([]);
  }, 120_000);

  it('a craft that loses a part that moved is drawn with all it has left, however the camera goes', async () => {
    const { snapshot, camera } = sceneOf(defs, 'orbit');
    const [v] = snapshot.vessels;
    const engine = v!.parts.findIndex((p) => p.modules.some((m) => m.type === 'engine'));
    expect(engine).toBeLessThan(v!.parts.length - 1);
    let revision = 1;
    const seen = (parts: PartSnapshot[], back: number): Scene => ({ snapshot: { ...snapshot, revision: ++revision, vessels: [{ ...v!, parts }] }, camera: { ...camera, positionRoot: v3.addScaled(camera.positionRoot, quat.rotate(camera.qViewToRoot, { x: 0, y: 0, z: 1 }), back) } });
    const swung = (i: number): PartSnapshot[] => v!.parts.map((p, k) => (k === engine ? { ...p, modules: p.modules.map((m) => (m.type === 'engine' ? { ...m, gimbal: [0.03 * Math.sin(i / 5), 0.03 * Math.cos(i / 5)] as [number, number] } : m)) } : p));
    const left = v!.parts.filter((_, k) => k !== engine);
    const FAR = 40;

    const s = await stage(PLAIN);
    await s.settle(seen(v!.parts, 0));
    for (let i = 0; i < 160; i++) await s.frame(seen(swung(i), i < 60 ? 0 : FAR));
    for (let i = 0; i < 20; i++) await s.frame(seen(left, FAR));
    for (let i = 0; i < 60; i++) await s.frame(seen(left, 0));
    await s.settle(seen(left, FAR));
    const { triangles } = s.craft.vessels.stats;
    const other = await stage(PLAIN);
    await other.settle(seen(left, FAR));
    expect(triangles).toBe(other.craft.vessels.stats.triangles);
  }, 120_000);
});

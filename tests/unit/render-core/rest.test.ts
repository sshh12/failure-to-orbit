/** A craft that stands still on its body is a shadow caster like a structure: which craft that is, and what the cascades make of it. */
import { describe, expect, it } from 'vitest';
import type { SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import { quat, v3 } from '@/core/math';
import { RestTracker } from '@/render/core/frame/rest';
import { planCascades, type PlanInput, type PlanVessel } from '@/render/core/shadows/cascadeMath';

const RADIUS = 6.37e6;
const spin = (ut: number) => quat.fromAxisAngle({ x: 0, y: 0, z: 1 }, 7.29e-5 * ut);

/** The body turns under the stars and moves along its orbit; the craft stands on it, `up` metres off the ground. */
function scene(ut: number, up: number, mode: VesselSnapshot['translationMode'] = 'landed'): SimSnapshot {
  const body = { id: 'b', rRoot: { x: 1.5e11 + 3e4 * ut, y: 0, z: 0 }, qFixedToRoot: spin(ut) };
  const q = quat.mul(spin(ut), quat.fromAxisAngle({ x: 0, y: 1, z: 0 }, 0.3));
  const craft = { id: 'c', bodyId: 'b', translationMode: mode, boundingRadius: 30, rRoot: v3.add(body.rRoot, quat.rotate(spin(ut), { x: RADIUS + up, y: 0, z: 0 })), q };
  return { bodies: [body], vessels: [craft] } as unknown as SimSnapshot;
}

describe('a craft at rest', () => {
  it('rests on a turning, travelling body after a few frames, moves with the first centimetre, and never rests in flight', () => {
    const rest = new RestTracker();
    const seen = Array.from({ length: 8 }, (_, i) => rest.update(scene(1000 + i / 60, 0)).has('c'));
    expect(seen[0]).toBe(false);
    expect(seen.slice(4)).toEqual([true, true, true, true]);
    expect(rest.update(scene(1001, 0.02)).has('c')).toBe(false);
    for (let i = 0; i < 8; i++) expect(new RestTracker().update(scene(1002 + i, 0, 'integrated')).has('c')).toBe(false);
  });

  it('a creep of a millimetre a frame is movement', () => {
    const rest = new RestTracker();
    let resting = 0;
    for (let i = 0; i < 60; i++) if (rest.update(scene(1000 + i / 60, i * 0.002)).has('c')) resting++;
    expect(resting).toBeLessThan(10);
  });

  it('asks for no cascade every frame but the nearest two; the ones a moving craft would have captured every frame keep their footprint (its shadow does not change as it lifts off)', () => {
    const at = (atRest: boolean) => {
      const craft: PlanVessel = { id: 'c', originRelCam: { x: 0, y: 200, z: 0 }, q: quat.identity(), boundingRadius: 30, atRest };
      const input: PlanInput = {
        frame: 0,
        bodies: [{ id: 'b', radius: RADIUS, maxElevation: 8000, hasTerrain: true, centerRelCam: { x: -RADIUS - 20, y: 0, z: 0 }, qFixedToRoot: quat.identity(), sunDirRoot: { x: 1, y: 0, z: 0 } }],
        vessels: [craft],
        insideVesselId: null,
        fovY: 1,
        renderHeight: 1440,
        mapSize: 2048,
        sunDirRoot: { x: 1, y: 0, z: 0 },
        sunAngularRadius: 0.00465,
        shine: [],
      };
      const plan = planCascades(input);
      return { everyFrame: plan.filter((c) => c.everyFrame).map((c) => c.key), onCraft: plan.filter((c) => c.onCraft).map((c) => c.key) };
    };
    const resting = at(true);
    const moving = at(false);
    expect(resting.everyFrame).toEqual(['cam:0', 'cam:1']);
    expect(moving.everyFrame.length).toBeGreaterThan(2);
    expect([...resting.everyFrame, ...resting.onCraft]).toEqual(moving.everyFrame);
    expect(moving.onCraft).toEqual([]);
  });
});

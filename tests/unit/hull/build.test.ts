import { describe, expect, it } from 'vitest';
import type { HullModuleDef } from '@/core/contracts/machines';
import { buildHull, hullFault } from '@/sim/hull/build';
import { hullFile, SEA_WATER, SHIPS } from './ship';

const changed = (name: string, change: (d: HullModuleDef) => void): string | null => {
  const { def, mass } = hullFile(name);
  const copy = structuredClone(def);
  change(copy);
  return hullFault(copy, { mass }, SEA_WATER);
};

describe('a hull\'s file', () => {
  it.each(SHIPS)('of the %s is accepted', (name) => {
    const { def, mass } = hullFile(name);
    expect(hullFault(def, { mass }, SEA_WATER)).toBeNull();
  });

  it('is refused with a reason when her mass alone would swing slower than it says', () => {
    expect(changed('fleet-carrier', (d) => (d.period.heave = 6))).toMatch(/heave period of 6 s: at least 6\.\d s/);
    expect(changed('fleet-carrier', (d) => (d.period.pitch = 6))).toMatch(/pitch period of 6 s: at least 6\.\d s/);
    const { def, mass } = hullFile('fleet-carrier');
    // The mass of her parts lies farther out than her roll allows.
    expect(hullFault(def, { mass, inertia: { x: 6e11, y: 1e11, z: 6e11 } }, SEA_WATER)).toMatch(/roll period of 21 s: at least \d+\.\d s/);
    expect(() => buildHull({ ...def, gm: -0.5 }, { mass }, SEA_WATER)).toThrow(/turns over/);
  });

  it('is refused when its lines cannot be', () => {
    expect(changed('patrol-boat', (d) => (d.waterline.depth = 1))).toMatch(/depth over the draught/);
    expect(changed('patrol-boat', (d) => (d.waterline.cwp = 1))).toMatch(/waterplane/);
    expect(changed('patrol-boat', (d) => (d.kg = 5))).toMatch(/over the keel/);
    expect(changed('patrol-boat', (d) => (d.columns = [1, 4]))).toMatch(/columns/);
  });

  it('is refused when the water would push her on instead of slowing her', () => {
    expect(changed('patrol-boat', (d) => (d.damping.heave = -1))).toMatch(/damping in heave, pitch and roll/);
    expect(changed('patrol-boat', (d) => (d.damping.roll = 0))).toMatch(/damping in heave, pitch and roll/);
    expect(changed('patrol-boat', (d) => (d.damping.rollQuadratic = -2))).toMatch(/growth of its roll damping/);
    expect(changed('patrol-boat', (d) => (d.hullForce.crossFlowCd = -0.8))).toMatch(/cross-flow drag/);
    expect(changed('patrol-boat', (d) => (d.yawRadius = 0))).toMatch(/yaw radius of 0/);
    expect(changed('patrol-boat', (d) => (d.residuary = []))).toMatch(/wave drag is empty/);
    expect(changed('patrol-boat', (d) => d.residuary.reverse())).toMatch(/rising Froude numbers/);
  });

  it('gives the same ship whether her inertia comes from her lines or from her parts', () => {
    const { def, mass } = hullFile('fleet-carrier');
    const lines = buildHull(def, { mass }, SEA_WATER);
    const own = { x: 7e11, y: 2.5e10, z: 7e11 };
    const parts = buildHull(def, { mass, inertia: own }, SEA_WATER);
    // Ship and water together keep the stated periods.
    expect(parts.added.angular.x + own.x).toBeCloseTo(lines.added.angular.x + mass * (0.25 * 317) ** 2, -3);
    expect(parts.damping.pitch).toBe(lines.damping.pitch);
  });
});

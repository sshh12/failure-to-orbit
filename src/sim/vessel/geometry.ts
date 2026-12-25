/** Points and directions of a part in the vessel frame, and the probes a structure is made of: what the module kinds and the structure share. */
import { quat } from '@/core/math/quat';
import type { Vec3 } from '@/core/math/vec3';
import type { Probe } from './structure';
import type { PartRuntime, ProbeState } from './types';

export function partPoint(p: PartRuntime, t: readonly [number, number, number]): Vec3 {
  const r = quat.rotate(p.rot, { x: t[0], y: t[1], z: t[2] });
  return { x: r.x + p.pos.x, y: r.y + p.pos.y, z: r.z + p.pos.z };
}

export function partDir(p: PartRuntime, t: readonly [number, number, number]): Vec3 {
  return quat.rotate(p.rot, { x: t[0], y: t[1], z: t[2] });
}

/**
 * Crash tolerance of probes the engine synthesises (bounds-derived probes, leg hinges, fairing panels), m/s. (What is left
 * of a collapsed leg is judged by its pad's own tolerance: dynamics/contact.ts.)
 */
export const STRUCTURAL_CRASH_TOLERANCE = 6;

export const freeProbe = (): ProbeState => ({ inContact: false, wet: false, hasAnchor: false, ax: 0, ay: 0, az: 0 });

export function newProbe(part: number, pos: Vec3, radius: number, k: number, c: number, mu: number, crash: number, crashWater: number): Probe {
  return {
    part,
    x: pos.x,
    y: pos.y,
    z: pos.z,
    radius,
    k,
    c,
    mu,
    crash,
    crashWater,
    legs: null,
    leg: -1,
    near: false,
    water: -Infinity,
    floor: false,
    s: freeProbe(),
    nx: 0,
    ny: 0,
    nz: 0,
    hasNormal: false,
  };
}

/**
 * The long waves of the sea for the vertex stage: the very sum ships ride (core/geo/oceanSwell.ts). A phase counts millions of
 * metres; it is worked out at the eye, in full, and the vertices add their short way from there.
 */
import type { BodyDef } from '@/core/contracts/defs';
import type { BodyPose } from '@/core/contracts/render';
import type { Calm } from '@/core/geo/oceanSwell';
import { quat, v3 } from '@/core/math';
import { TWO_PI } from '@/core/math/scalar';
import { f32ToF16 } from '../../core/util/gpu';

/** Waves and sheltered places a frame carries. */
export const WAVES = 8;
export const CALMS = 2;
/** Texels: a wave one, a calm two. */
export const WAVE_TEXELS = WAVES + 2 * CALMS;

/** The texels for an eye at a time `ut`. */
export function waveRows(def: BodyDef, calms: readonly Calm[], pose: BodyPose, ut: number): ArrayBuffer {
  const out = new ArrayBuffer(WAVE_TEXELS * 16);
  const f = new Float32Array(out);
  const half = new Uint16Array(out);
  const eye = pose.cameraFixed;
  const n = v3.normalize(eye);
  const swell = def.ocean?.swell ?? [];
  // (Of more waves than there are rows, the highest.)
  const waves = swell.length <= WAVES ? swell : [...swell].sort((a, b) => b.amplitude - a.amplitude).slice(0, WAVES);
  waves.forEach((w, i) => {
    const d = { x: w.dir[0], y: w.dir[1], z: w.dir[2] };
    const k = TWO_PI / w.wavelength;
    const turns = (k * v3.dot(d, eye) - Math.sqrt((def.mu / def.radius ** 2) * k) * ut + w.phase) / TWO_PI;
    const s = Math.min(1, Math.max(0, (Math.sqrt(Math.max(0, 1 - v3.dot(d, n) ** 2)) - 0.15) / 0.35));
    const along = quat.rotate(pose.qFixedToRoot, v3.scale(d, k));
    f.set([along.x, along.y, along.z], i * 4);
    half[i * 8 + 6] = f32ToF16(w.amplitude * s * s * (3 - 2 * s));
    half[i * 8 + 7] = f32ToF16((turns - Math.round(turns)) * TWO_PI);
  });
  [...calms]
    .map((c) => ({ c, at: v3.sub(v3.scale(c.dir, def.radius), eye) }))
    .sort((a, b) => v3.lenSq(a.at) - v3.lenSq(b.at))
    .slice(0, CALMS)
    .forEach(({ c, at }, i) => {
      const p = quat.rotate(pose.qFixedToRoot, at);
      f.set([p.x, p.y, p.z, 1 - c.factor, c.inner, c.outer], (WAVES + 2 * i) * 4);
    });
  return out;
}

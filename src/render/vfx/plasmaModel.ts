/**
 * What the plasma of an entry is, without how it is drawn (plasma.ts draws it in full, the lite renderer in its own way): the
 * shape proxy of the vessel in it, its colour and luminance, and what a window shows of it.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import type { VesselSnapshot } from '@/core/contracts/sim';
import { quat, v3, type Vec3, type Vec3Tuple } from '@/core/math';
import type { VfxData } from './data';

/**
 * Emission of the base flow behind the back shell (the recirculating gas inside the sheath) per shoulder
 * radius of path, relative to the luminance of the shock layer, at plasmaIntensity 1 (it goes with its square).
 */
export const BASE_GLOW = 0.05;

export interface ReentryProxy {
  /** Centre of the shoulder plane (where the windward cap meets the afterbody) and the unit axis from the cap towards the lee end, vessel frame. */
  centreVes: Vec3;
  axisVes: Vec3;
  /** Radius at the shoulder, nose radius of the windward cap, length and end radius of the afterbody, m. */
  radius: number;
  noseRadius: number;
  afterLength: number;
  tipRadius: number;
  /** True when the windward part carries a PartVisualDef.reentryShape. */
  shaped: boolean;
}

/** Height of a spherical cap of radius `nose` over a base of radius `base`. */
export function capHeight(nose: number, base: number): number {
  return nose > base ? nose - Math.sqrt(nose * nose - base * base) : base;
}

/**
 * Shape proxy of a vessel for the shock layer. `windVes` = unit direction the air flows in, vessel frame.
 * The windward part is the one that reaches furthest upstream. With a reentryShape the proxy is that shape
 * (its blunt face is the part's thermal surface with an explicit normal, else its -Y end), lengthened to
 * hold the rest of the vessel; without one it is the cylinder of the parts' bounds about the vessel's long
 * axis with a cap of the windward part's thermal nose radius turned into the wind.
 */
export function reentryProxy(defs: DefLibrary, vessel: VesselSnapshot, windVes: Vec3): ReentryProxy {
  let yMin = Infinity;
  let yMax = -Infinity;
  let radius = 0.3;
  let upstream = Infinity;
  let lead: { part: VesselSnapshot['parts'][number]; axis: Vec3 } | null = null;
  for (const part of vessel.parts) {
    const def = defs.parts[part.def];
    if (!def) continue;
    const axis = quat.rotate(part.localRot, v3.unitY());
    for (const y of [def.bounds.yMin, def.bounds.yMax]) {
      const p = v3.addScaled(part.localPos, axis, y);
      // The stack stands along the vessel's +Y: extent along it, radius about it.
      yMin = Math.min(yMin, p.y);
      yMax = Math.max(yMax, p.y);
      radius = Math.max(radius, Math.hypot(p.x, p.z) + def.bounds.radius * Math.abs(axis.y));
      const reach = v3.dot(p, windVes) - def.bounds.radius * Math.sqrt(Math.max(0, 1 - v3.dot(axis, windVes) ** 2));
      if (reach < upstream) {
        upstream = reach;
        lead = { part, axis };
      }
    }
  }
  if (!Number.isFinite(yMin) || !lead) {
    yMin = -vessel.boundingRadius;
    yMax = vessel.boundingRadius;
  }
  const leadDef = lead ? defs.parts[lead.part.def] : undefined;
  const shape = leadDef?.visual?.reentryShape;
  if (lead && leadDef && shape) {
    // The blunt face: the thermal surface with an explicit normal (the heat shield), else the part's -Y end.
    let faceY = -1;
    for (const s of leadDef.thermal.surfaces) if (Array.isArray(s.normal) && Math.abs(s.normal[1]) > 0.5) faceY = Math.sign(s.normal[1]);
    const axisVes = v3.scale(lead.axis, -faceY);
    const base = shape.baseRadius;
    const nose = Math.max(shape.noseRadius, base);
    const sag = capHeight(nose, base);
    const apex = v3.addScaled(lead.part.localPos, lead.axis, faceY < 0 ? leadDef.bounds.yMin : leadDef.bounds.yMax);
    const centreVes = v3.addScaled(apex, axisVes, sag);
    // What else the vessel carries behind the shield lengthens and widens the afterbody.
    let after = Math.max(shape.length - sag, 0.1);
    let tip = 0.2 * base;
    for (const part of vessel.parts) {
      const def = defs.parts[part.def];
      if (!def || part === lead.part) continue;
      const axis = quat.rotate(part.localRot, v3.unitY());
      for (const y of [def.bounds.yMin, def.bounds.yMax]) {
        const along = v3.dot(v3.sub(v3.addScaled(part.localPos, axis, y), centreVes), axisVes);
        if (along > after) {
          after = along;
          tip = Math.max(tip, def.bounds.radius);
        }
      }
    }
    return { centreVes, axisVes, radius: base, noseRadius: nose, afterLength: after, tipRadius: tip, shaped: true };
  }
  let thermal = 0;
  if (leadDef) for (const s of leadDef.thermal.surfaces) thermal = Math.max(thermal, s.noseRadius);
  const nose = Math.max(thermal > 0 ? thermal : 2.5 * radius, 1.02 * radius);
  const sag = capHeight(nose, radius);
  const down = windVes.y >= 0 ? 1 : -1;
  const axisVes = { x: 0, y: down, z: 0 };
  const length = Math.max(yMax - yMin, 0.4);
  return {
    centreVes: { x: 0, y: (down > 0 ? yMin : yMax) + down * Math.min(sag, 0.5 * length), z: 0 },
    axisVes,
    radius,
    noseRadius: nose,
    afterLength: Math.max(length - Math.min(sag, 0.5 * length), 0.1),
    tipRadius: radius,
    shaped: false,
  };
}

/** Colour of the plasma for an air speed (m/s): orange, pink, white-violet. */
export function plasmaColor(data: VfxData['reentry'], speed: number): Vec3Tuple {
  const [s0, s1, s2] = data.colorSpeeds;
  const [c0, c1, c2] = data.colors;
  const mix = (a: Vec3Tuple, b: Vec3Tuple, t: number): Vec3Tuple => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
  if (speed <= s1) return mix(c0, c1, Math.min(1, Math.max(0, (speed - s0) / (s1 - s0))));
  return mix(c1, c2, Math.min(1, (speed - s1) / (s2 - s1)));
}

/** Luminance (cd/m^2) of the shock layer for a stagnation heat flux (W/m^2) and plasma intensity 0..1. */
export function plasmaLuminance(data: VfxData['reentry'], heatFlux: number, intensity: number): number {
  const flux = Math.max(heatFlux, intensity * data.referenceFlux * 0.05);
  return data.luminance * Math.pow(flux / data.referenceFlux, data.fluxExponent) * Math.min(1, intensity / Math.max(data.minIntensity * 2, 1e-3));
}

/**
 * What a camera in the cabin sees through a window on the lee side (the afterbody about one shoulder radius
 * behind the shoulder): the sheath streaming past, as the shader draws it there, averaged over its streaks
 * and its flicker. Luminance in cd/m^2 and a colour of unit luminance; for the light the windows throw into
 * the cabin. `speed` = air speed (m/s).
 */
export function plasmaWindowRadiance(data: VfxData['reentry'], heatFlux: number, intensity: number, speed: number): { luminance: number; color: Vec3Tuple } {
  const k = Math.min(1, Math.max(0, intensity));
  if (k < data.minIntensity) return { luminance: 0, color: plasmaColor(data, speed) };
  // The shader at x = 1 shoulder radius: a ray from the hull crosses the skirt once (a Gaussian shell at
  // Rw = (0.28 + 0.8 e^(-1/1.3)) 1.012 = 0.659 radii, width 0.14 Rw + 0.04 = 0.132 radii, emission 0.9 x 0.3
  // per radius, e^-1 of its strength at the shoulder, as hot as the lee shoulder: 0.3 + 2.4 x 0.05^2), whose
  // glow has fallen most of the way to the wake's (smoothstep from -0.3 to 1.6 radii: 0.764 of the way) and
  // along the wake by 0.75 e^-0.5 plus a quarter at 1/34 of its e-folding length.
  const wS = 0.14 * (0.28 + 0.8 * Math.exp(-1 / 1.3)) * 1.012 + 0.04;
  const across = 0.9 * 0.3 * Math.sqrt(Math.PI) * wS * Math.exp(-1) * (0.3 + 2.4 * 0.05 * 0.05);
  const gain = 1 - 0.764 * (1 - data.wakeGain);
  const fade = 0.75 * Math.exp(-0.5) + 0.25 * Math.exp(-1 / (data.wakeLengthRadii * (0.3 + 0.7 * k)));
  // ... and half a radius of the base flow between the hull and the skirt (BASE_GLOW k^2 per radius, e^(-1/1.2)
  // of it one radius behind the shoulder, its streamers at their mean of 0.99).
  const base = BASE_GLOW * k * k * 0.5 * Math.exp(-1 / 1.2) * 0.99;
  const c = plasmaColor(data, speed);
  const cl = 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  return { luminance: plasmaLuminance(data, heatFlux, k) * cl * (across * gain * fade + base), color: [c[0] / cl, c[1] / cl, c[2] / cl] };
}

/**
 * THE SOURCE BRIGHTNESS OF EACH PART OF THE GAS (cd/m^2; round 3 of 2026-12-15, the lead's law: an emitting volume is never
 * brighter seen from inside than its brightest part seen from outside). For each part - the shock layer, the skirt, the
 * wake's core - what its hottest gas shows straight across as a thin glow (the shader's emission integrated across it:
 * the layer at the stagnation point, the skirt at the windward shoulder, the core where it has formed behind the body),
 * over `opticalDepth`, the depth the part has there: a gas that deep shows that across, and no view of it - its limb,
 * its ring from behind, its length from inside - shows more than its source. `lumC` = the luminance of the gas's colour
 * times the layer's luminance (cd/m^2), `k` = the plasma intensity 0..1.
 */
export function plasmaSources(data: VfxData['reentry'], lumC: number, k: number): { layer: number; skirt: number; core: number } {
  const d = Math.max(data.opticalDepth, 1e-3);
  // Layer: profile across 1.056; white-hot by heat = 0.35 + 0.65 k at the stagnation point; (0.55 + 0.45 k).
  const heat = Math.min(1, 0.35 + 0.65 * k);
  const layer = 1.056 * lumC * (1 + 0.2298 * heat) * (0.55 + 0.45 * k);
  // Skirt at the windward shoulder (0.2 radii behind it): shell 0.82, heat 1.2, the wake's gain not yet taken (0.85),
  // streamers 0.85, along 0.93, 0.3 / Rb, across sqrt(pi) wS = 0.311 Rb; a little whiter by 0.26 k.
  const skirt = 0.0555 * lumC * (1 + 0.06 * k);
  // Core where it has formed (1.6 radii behind): the wake's gain, streamers 0.85, along 0.582, 0.3 / Rb, across
  // sqrt(pi) 0.62 Rw = 0.576 Rb.
  const core = data.wakeGain * 0.0855 * lumC;
  return { layer: layer / d, skirt: skirt / d, core: Math.max(core, 1e-6 * lumC) / d };
}

/**
 * CPU mirror of the WGSL `OceanUniforms` block (shaders/waves.ts): float64 inputs, float32 payload. Every
 * planet-scale quantity is reduced here (phases modulo 2 pi, cascade origins modulo the patch length,
 * positions relative to the camera) so the shaders only ever add small numbers.
 */
import { FOAM_LEVELS, type FoamSea } from './foamCriterion';
import type { FoamLevelFrame } from './foamMap';
import { MAX_RIPPLES, MAX_VESSELS, OCEAN_UNIFORM_VEC4 } from './shaders/waves';
import { MAX_SWELL, type PreparedSwell } from './swell';
import { CASCADE_COUNT, CASCADE_MIPS, type CascadeSpectrum } from './spectrum';
import { WAKE_STACKS, type WakeWindows } from './wakeMap';
import type { Vec3 } from '@/core/math';

export interface OceanVesselZone {
  /** Middle of the box about the craft, plane offset from the reference point, m; from there to the middle of its bow. */
  x: number;
  y: number;
  bow: [number, number];
  halfBreadth: number;
  /** Its highest point over the still sea, m. */
  top: number;
  /** The water is quiet about the box's middle to 1.3 of this radius (m) and as rough as elsewhere from 2 on; 0 = nowhere. How quiet, 0..1. */
  quiet: number;
  strength: number;
}

export interface OceanRippleSource {
  x: number;
  y: number;
  age: number;
  amplitude: number;
}

export interface OceanFrameData {
  cHat: Vec3;
  seaRadius: number;
  e: Vec3;
  f: Vec3;
  /** 1 / (R |q_c|). */
  invQR: number;
  cameraHeight: number;
  /** Body-fixed -> ROOT rotation columns, this and the previous frame (9 numbers each, column-major). */
  rot: number[];
  prevRot: number[];
  refRel: Vec3;
  refRelPrev: Vec3;
  prevValid: boolean;
  bodyIndex: number;
  fadeStart: number;
  fadeEnd: number;
  detailRadius: number;
  /** Factor on the wave detail from the camera's height (1 low, 0 from where the far-wave bank alone is drawn). */
  detailScale: number;
  /** Profiling: terms of the near pass switched off (bits, OCEAN_PROFILE_SKIP; 0 = the normal pass). */
  profileSkip: number;
  bandLift: number;
  windSpeed: number;
  coxMunk: number;
  subVariance: number;
  choppiness: number;
  tau: number;
  tauPrev: number;
  repeatPeriod: number;
  dt: number;
  /** Reactive-mask value inside the sun's glitter path. */
  glintReactive: number;
  /** Slope variance left to the lobe below every wave layer (the shortest capillaries). */
  unresolvedFloor: number;
  shoreFoamDepth: number;
  refractionDistortion: number;
  chromaticOffset: number;
  /** Threshold of the whitecaps' criterion for a pixel without the foam map (foamCriterion.ts FoamSea.seen). */
  breakingSeen: number;
  /** The whitecaps read off the waves of a pixel without the foam map (foamCriterion.ts foamRead). */
  capRead: FoamSea['read'];
  swell: PreparedSwell;
  swellPrevPhase: Float32Array;
  /** Reference point / L modulo 1, per cascade. */
  cascadeOrigin: [number, number][];
  cascades: readonly CascadeSpectrum[];
  cascadeResidual: readonly number[];
  vessels: readonly OceanVesselZone[];
  /** Something in the air may throw its shadow on the sea far from every craft in the water. */
  aloft: boolean;
  /** A hull's image in the water is made of four mirrored rays instead of seven. */
  fewRays: boolean;
  ripples: readonly OceanRippleSource[];
  ripple: { k: number; lifetime: number; groupSpeed: number; omega: number };
  /** Ring-wave height at the hull's radius as a fraction of that radius; lifetime (s) and spread (hull radii) of an impact's foam. */
  rippleAmplitude: number;
  splashFoamTime: number;
  splashFoamSpread: number;
  wakes: WakeWindows;
  seaLevel: number;
  waveBound: number;
  /** FFT chop scale (1 = data; a debug hook for the swell-agreement views). */
  chopScale: number;
  /** Largest value written to the TAA reactive mask (0 = none). */
  taaReactive: number;
  /** Debug view: 0 = normal shading; see OCEAN_DEBUG_VIEWS. */
  debugView: number;
  /** Wave layers updated this frame (bit c = layer c of the wave arrays). */
  layerMask: number;

  /** Capillary detail layers: compression, rotation (rad), slope amplitude, origin (texture coordinates mod 1). */
  detail: { scale: number; angle: number; amplitude: number; origin: [number, number] }[];
  /** Roughness-field texture: plane offset of its centre from the reference point (m), extent (m). */
  field: { x: number; y: number; extent: number };
  /** Long-wave normals layer: its spectrum and, per copy, the rotation (rad) and origin (texture coordinates mod 1). */
  long: { spectrum: CascadeSpectrum; copies: { angle: number; origin: [number, number] }[] };
  /** Share of the residual foam's density that shows; albedo of the thinnest lace relative to fresh foam. */
  foamResidualDensity: number;
  foamLaceAlbedo: number;
  /** Surf: depth where the swell breaks (m), bore phase per sqrt(m) of depth, bores per repeat period. */
  surf: { breakDepth: number; phasePerSqrtDepth: number; boresPerPeriod: number };
  /** The foam map's levels this frame. */
  foamLevels: readonly FoamLevelFrame[];
  /**
   * The foam's wind streaks (surfaceWgsl.ts `oceanFoamStreaks`): the downwind direction in the plane axes (sin, cos
   * of the compass direction), and the reference point's coordinates along and across it modulo FOAM_STREAK_PERIOD
   * (float64 on the CPU, so the streaks are fixed to the planet and continuous wherever the reference point moves).
   */
  streak: { sin: number; cos: number; along: number; across: number };
}

/** Write OceanUniforms into `f` (Float32Array of OCEAN_UNIFORM_VEC4 * 4) / `u` (Uint32Array view of the same buffer). */
export function packOceanUniforms(d: OceanFrameData, f: Float32Array, u: Uint32Array): void {
  f.fill(0);
  let o = 0;
  const v4 = (a: number, b: number, c: number, w: number): void => {
    f[o] = a;
    f[o + 1] = b;
    f[o + 2] = c;
    f[o + 3] = w;
    o += 4;
  };
  v4(d.cHat.x, d.cHat.y, d.cHat.z, d.seaRadius);
  v4(d.e.x, d.e.y, d.e.z, d.invQR);
  v4(d.f.x, d.f.y, d.f.z, d.cameraHeight);
  for (let c = 0; c < 3; c++) v4(d.rot[c * 3]!, d.rot[c * 3 + 1]!, d.rot[c * 3 + 2]!, 0);
  for (let c = 0; c < 3; c++) v4(d.prevRot[c * 3]!, d.prevRot[c * 3 + 1]!, d.prevRot[c * 3 + 2]!, 0);
  v4(d.refRel.x, d.refRel.y, d.refRel.z, d.bodyIndex);
  v4(d.refRelPrev.x, d.refRelPrev.y, d.refRelPrev.z, d.prevValid ? 1 : 0);
  v4(d.fadeStart, d.fadeEnd, d.detailRadius, d.bandLift);
  v4(d.windSpeed, d.coxMunk, d.subVariance, d.choppiness);
  v4(d.tau, d.tauPrev, d.repeatPeriod, d.dt);
  v4(d.glintReactive, d.unresolvedFloor, d.detailScale, d.profileSkip);
  v4(d.shoreFoamDepth, d.refractionDistortion, d.chromaticOffset, d.breakingSeen);
  u[o] = d.swell.count;
  u[o + 1] = Math.min(d.vessels.length, MAX_VESSELS);
  u[o + 2] = Math.min(d.ripples.length, MAX_RIPPLES);
  u[o + 3] = ((d.debugView & 15) << 8) | ((d.layerMask & 31) << 16) | (d.fewRays ? 4 : 0) | (d.aloft ? 2 : 0) | (d.wakes.arms ? 1 : 0);
  o += 4;
  WAKE_STACKS.forEach((levels, s) => {
    const stack = d.wakes.stacks[s];
    for (let l = 0; l < levels; l++) {
      if (stack) v4(stack.levels[l]!.x, stack.levels[l]!.y, 1 / (stack.texel * 2 ** l), d.wakes.size);
      else v4(0, 0, 1, 0);
    }
  });
  WAKE_STACKS.forEach((_, s) => {
    const stack = d.wakes.stacks[s];
    if (stack) v4(stack.x, stack.y, 1 / stack.texel, stack.finer);
    else v4(0, 0, 0, 0);
  });
  for (let i = 0; i < MAX_SWELL; i++) v4(d.swell.dirK[i * 4]!, d.swell.dirK[i * 4 + 1]!, d.swell.dirK[i * 4 + 2]!, d.swell.dirK[i * 4 + 3]!);
  for (let i = 0; i < MAX_SWELL; i++) v4(d.swell.ampPhase[i * 4]!, d.swell.ampPhase[i * 4 + 1]!, d.swell.ampPhase[i * 4 + 2]!, d.swellPrevPhase[i]!);
  if (CASCADE_MIPS < 9) throw new Error('ocean: filtered-variance table expects 9 mips');
  const cascade = (cs: CascadeSpectrum, ox: number, oy: number, residual: number): void => {
    const L = cs.band.length;
    v4(L, 1 / L, ox, oy);
    const ff = cs.filteredSlopeFraction;
    v4(ff[0]!, ff[1]!, ff[2]!, ff[3]!);
    v4(ff[4]!, ff[5]!, ff[6]!, ff[7]!);
    v4(cs.slopeVariance, Math.sqrt(cs.heightVariance), cs.meanOmega, residual);
  };
  for (let c = 0; c < CASCADE_COUNT; c++) cascade(d.cascades[c]!, d.cascadeOrigin[c]![0], d.cascadeOrigin[c]![1], d.cascadeResidual[c]!);
  for (let i = 0; i < MAX_VESSELS; i++) {
    const z = d.vessels[i];
    if (z) {
      v4(z.x, z.y, z.bow[0], z.bow[1]);
      v4(z.halfBreadth, z.top, z.quiet, z.strength);
    } else {
      v4(0, 0, 0, 0);
      v4(0, 0, 0, 0);
    }
  }
  for (let i = 0; i < MAX_RIPPLES; i++) {
    const r = d.ripples[i];
    if (r) v4(r.x, r.y, r.age, r.amplitude);
    else v4(0, 0, 0, 0);
  }
  v4(d.ripple.k, d.ripple.lifetime, d.ripple.groupSpeed, d.ripple.omega);
  v4(d.seaLevel, d.waveBound, d.chopScale, d.taaReactive);
  for (let k = 0; k < 2; k++) {
    const l = d.detail[k]!;
    v4(l.scale, Math.cos(l.angle), Math.sin(l.angle), l.amplitude);
  }
  v4(d.detail[0]!.origin[0], d.detail[0]!.origin[1], d.detail[1]!.origin[0], d.detail[1]!.origin[1]);
  v4(d.field.x, d.field.y, d.field.extent, d.field.extent > 0 ? 1 / d.field.extent : 0);
  cascade(d.long.spectrum, 0, 0, 0);
  const [c0, c1] = d.long.copies;
  v4(Math.cos(c0!.angle), Math.sin(c0!.angle), Math.cos(c1!.angle), Math.sin(c1!.angle));
  v4(c0!.origin[0], c0!.origin[1], c1!.origin[0], c1!.origin[1]);
  v4(d.foamResidualDensity, d.foamLaceAlbedo, d.rippleAmplitude, d.splashFoamTime);
  v4(d.surf.breakDepth, d.surf.phasePerSqrtDepth, d.surf.boresPerPeriod, d.splashFoamSpread);
  for (let l = 0; l < FOAM_LEVELS; l++) {
    const lv = d.foamLevels[l];
    if (lv) v4(lv.x, lv.y, lv.texel, lv.valid ? 1 : 0);
    else v4(0, 0, 1, 0);
  }
  v4(d.streak.sin, d.streak.cos, d.streak.along, d.streak.across);
  v4(1 / d.capRead.sigma, 1 / d.capRead.sigmaAlong, d.capRead.threshold, d.capRead.roller);
  v4(d.capRead.decay, d.capRead.residualDecay, d.capRead.gain, 0);

  if (o !== OCEAN_UNIFORM_VEC4 * 4) throw new Error(`ocean: uniform packing wrote ${o / 4} vec4, expected ${OCEAN_UNIFORM_VEC4}`);
}

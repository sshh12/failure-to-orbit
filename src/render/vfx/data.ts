/**
 * The vfx data section: data/defs/visuals/plumes.json, read through `getSection(defs, 'visuals/plumes')`
 * and validated here against a schema (every error names the file and the JSON path).
 *
 * Nothing in src/render/vfx names an engine, a vehicle or a site: engines refer to their look by the
 * `plume` id of their module, sites to their flame trench by a structure model id listed in this file.
 */
import type { DefLibrary, ModuleDef } from '@/core/contracts/defs';
import { DefError, getSection } from '@/core/defs/loader';
import type { Vec3Tuple } from '@/core/math';

export const VFX_SECTION = 'visuals/plumes';
const FILE = `${VFX_SECTION}.json`;

export type Range = [number, number];

/** One engine look (keyed by the `plume` id of engine modules). */
export interface PlumeLookDef {
  /** Ratio of specific heats of the exhaust gas. */
  gamma: number;
  /** Wall angle of the nozzle at its exit, deg (added to the Prandtl-Meyer turn at the lip). */
  nozzleHalfAngleDeg: number;
  /** Largest expansion half-angle of the luminous jet, deg (85 for gas; less where particles carry the light). */
  maxExpansionDeg: number;
  core: {
    color: Vec3Tuple;
    /** Luminance of the jet seen side-on through the exit diameter at full throttle, cd/m^2. */
    luminance: number;
    /** e-folding length of the core emission in the atmosphere / in vacuum, exit radii. */
    lengthRe: number;
    vacuumLengthRe: number;
    /**
     * Core luminance far from the nozzle in vacuum as a fraction of `luminance` (thin gas radiates little;
     * blended by the vacuum factor), and the distance from the exit over which it falls to that, exit radii:
     * at the exit the gas is as dense and bright as at sea level.
     */
    vacuumGain: number;
    vacuumCoreRe: number;
    /** Radius of the luminous core as a fraction of the jet boundary. */
    radius: number;
    /** Emission ~ (relative gas density)^exponent. */
    densityExponent: number;
  };
  /** Shock cells: colour shift towards `color` and emission gain at a Mach disc, e-folding count of cells. */
  diamonds: { color: Vec3Tuple; gain: number; cells: number };
  /** Afterburning mixing layer at the jet boundary (needs ambient air: scaled by pressure). */
  shear: { color: Vec3Tuple; luminance: number; lengthRe: number };
  /** Turbulent flame brush downstream of the potential core (needs ambient air). */
  afterburn: { color: Vec3Tuple; luminance: number; lengthRe: number };
  /**
   * Particulates: optical depth across the exit diameter (extinction, and the part that scatters sunlight),
   * the share of them spread over the whole cross-section of the jet out to its boundary (the rest follows the
   * core: a condensing thruster puff is a filled cone, the soot of a booster a core), and their e-folding
   * length along the jet in exit radii.
   */
  smoke: {
    extinction: number;
    albedo: Vec3Tuple;
    sunScatter: number;
    halo: number;
    lengthRe: number;
    /**
     * Incandescent particulates (solid motors): the luminance of an opaque column of them at the exit, cd/m^2
     * (0: the particulates do not glow), its colour there, and the e-folding length over which they cool from
     * that colour through orange to dark, exit radii.
     */
    glow: number;
    glowColor: Vec3Tuple;
    glowLengthRe: number;
    /** Exponent with which the particulates thin as the jet widens: 2 for soot that rides with the gas, about 1 for the smoke of a solid motor, which stays opaque. */
    dilution: number;
  };
  /**
   * The free expansion of the jet at high altitude and in vacuum: density ~ cos^exponent of the scaled angle
   * from the axis (about 2 / (gamma - 1) for gas, less for a short thruster nozzle), the optical depth of
   * condensed exhaust that scatters sunlight across the exit diameter, and the strength 0..1 of the faint
   * radial striations in the fan.
   */
  farField: { exponent: number; scatter: number; striation: number };
  /** Turbulent break-up: feature size in exit radii, convection speed m/s, strength 0..1. */
  noise: { scaleRe: number; speed: number; amount: number };
  /**
   * Start-up: speed of the front that lights the jet, and the puff of burning propellant at the nozzle: its
   * gain over the core luminance, colour, life (s; gone after it) and the radius it may reach at sea level
   * and in vacuum, exit radii.
   */
  ignition: { frontSpeed: number; flash: number; flashColor: Vec3Tuple; flashTime: number; reachRe: Range };
  shutdown: { fadeTime: number };
  /** Local light: luminous intensity per newton of thrust (cd/N) and colour. */
  /**
   * The light the plume casts: luminous intensity per newton of thrust (cd/N) where its flame burns with the
   * air, its colour, and the share of that light that is left in vacuum (`vacuum`, 0..1: a liquid engine's
   * light at the pad is its afterburning flame, which a vacuum has none of; a solid motor's glowing
   * particulates shine at any height).
   */
  light: { efficacy: number; color: Vec3Tuple; vacuum: number };
  /** What the exhaust leaves behind in air: particulate smoke and condensation, 0..1 each. */
  trail: { smoke: number; contrail: number };
  /** Surface interaction weights: pad smoke source and dust erosion. */
  ground: { smoke: number; dust: number };
}

export interface CanopyStyleDef {
  gores: number;
  rings: number;
  /** Open fraction of each ring's width (slots between rings / crescent gaps of the sails). */
  slotFraction: number;
  /** Vent radius as a fraction of the gore length. */
  ventFraction: number;
  /** Gore length (vent to skirt along the cloth) over the inflated projected radius. */
  goreLengthRatio: number;
  /** Part of ParachuteDef.lineLength taken by the suspension lines (the rest is the riser). */
  suspensionFraction: number;
  /** Suspension line diameter, m, and the colour of the cord. */
  lineWidth: number;
  lineColor: Vec3Tuple;
  colors: Vec3Tuple[];
  /** Index into `colors` per gore, repeated around the canopy. */
  pattern: number[];
  bandColor: Vec3Tuple;
  translucency: number;
  roughness: number;
  /** Distance between neighbouring canopy axes in a cluster, in inflated diameters. */
  clusterGap: number;
  /** Radius of the streaming (not yet inflated) canopy as a fraction of the inflated radius. */
  streamRadius: number;
}

export interface VfxData {
  version: number;
  plumes: Record<string, PlumeLookDef>;
  rcs: { plume: string; exitDiameterPerSqrtNewton: number; exitPressure: number; chamberPressure: number; minLevel: number };
  lights: { maxLights: number; rangeIlluminance: number; maxRange: number; minIntensity: number };
  trail: {
    maxNodes: number;
    maxTrails: number;
    nodeInterval: number;
    nodeMinSpacing: number;
    initialRadiusRe: number;
    /** Length over which an exhaust trail fades in behind the plume, in its initial radii. */
    taperRadii: number;
    expansionSpeed: number;
    expansionTime: number;
    diffusivity: number;
    smokeLifetime: number;
    contrailLifetime: number;
    contrailTemperature: Range;
    contrailPressure: Range;
    minPressure: number;
    smokeOpticalDepth: number;
    contrailOpticalDepth: number;
    smokeAlbedo: Vec3Tuple;
    contrailAlbedo: Vec3Tuple;
    glowLifetime: number;
    noiseScale: number;
    noiseAmount: number;
  };
  padSmoke: {
    trenchModels: string[];
    activationRange: number;
    plumeReach: number;
    grid: Vec3Tuple;
    halfExtent: number;
    height: number;
    centerCell: number;
    bottomCell: number;
    jetSpeed: number;
    jetRadius: number;
    trenchFocus: number;
    trenchLength: number;
    buoyancy: number;
    /** The free jet between the vehicle and the pad: gas speed (m/s), entrainment coefficient, radius gained per metre. */
    jet: { speed: number; entrainment: number; spread: number };
    /** Strength 0..1 of the cloud's shadow on the opaque scene under it. */
    groundShadow: number;
    cooling: number;
    turbulence: number;
    wind: { headingDeg: number; speed: number };
    dissipation: number;
    /** Seconds the volume lives on after the last source. */
    linger: number;
    deluge: { duration: number; ramp: number };
    /** Extinction cross-section produced per kilogram of exhaust reaching the pad, m^2/kg. */
    smoke: { albedo: Vec3Tuple; yield: number };
    steam: { albedo: Vec3Tuple; yield: number };
    /** Glow of gas fresh from the plume. */
    glow: { color: Vec3Tuple; luminance: number };
    steps: number;
    erosion: number;
    erosionScale: number;
  };
  particles: {
    pool: number;
    maxSpawnPerFrame: number;
    dust: {
      /**
       * HOW HARD A JET WORKS THE GROUND (round 3 of 2026-12-15, by the Apollo descent films): the jet's pressure on the
       * ground, its thrust over 2 pi h^2 at the height h it meets the ground (Pa), against `onsetPressure`, the pressure
       * at which the loose grains begin to fly (Apollo's lunar module, some 13 kN at the end of its descent, began to
       * raise dust from about 30 m: 2.3 Pa). The work is sqrt(q / onset) - 1 (none under the onset).
       */
      onsetPressure: number;
      /** In air the jet mixes and spends itself: the work falls as (1 - h / (airReachRe x the exit radius))^2 to none at that height. */
      airReachRe: number;
      /** Grains thrown a second per unit of the work (the particles: the brightest of the grains), at most `rateMaxWork` units. */
      rate: number;
      rateMaxWork: number;
      speed: Range;
      elevationDeg: Range;
      life: Range;
      size: Range;
      albedo: Vec3Tuple;
      opacity: number;
      /**
       * The sheet of dust between the grains (vacuum only): its optical depth seen from above at the edge of the scoured
       * spot is `sheetDepthPerWork` x the work, at most `sheetMaxDepth` (by 10 m the ground is seen through a streaming
       * veil, in the last metres it is hidden); outwards it thins as the grains spread over a growing ring (1 / r) and
       * leave the sheet (e^(-r / sheetFall), m); it is drawn as far as its depth is over `sheetMinDepth`, at most
       * `sheetMaxReach` m - so its reach grows as the jet comes down. The speed its streaks stream outwards at (m/s)
       * and the stretches marched per ray.
       */
      sheetDepthPerWork: number;
      sheetMaxDepth: number;
      sheetFall: number;
      sheetMinDepth: number;
      sheetMaxReach: number;
      sheetSpeed: number;
      sheetSteps: number;
    };
    ice: { liftoffCount: number; stagingCount: number; sheddingRate: number; sheddingTime: number; size: Range; life: Range; speed: Range; albedo: Vec3Tuple };
    gas: { count: number; speed: Range; size: Range; life: Range; color: Vec3Tuple; opacity: number };
    sparks: { count: number; speed: Range; size: Range; life: Range; temperature: Range };
    debris: { count: number; speed: Range; size: Range; life: Range; albedo: Vec3Tuple };
    /**
     * A LIFT-OFF FROM AIRLESS GROUND (round 3 of 2026-12-15, the Apollo 15 to 17 lift-off films): where a stage separates
     * within `maxHeight` metres of the ground with no air about it, the stage that leaves fires into the one it leaves,
     * and the blast flings the foil of its deck (gold and silver scraps, mirrors in the sun: `glint`) and the dust about
     * it flat outward. `count` scraps, `dustCount` grains.
     */
    foil: { count: number; dustCount: number; maxHeight: number; speed: Range; size: Range; life: Range; gold: Vec3Tuple; silver: Vec3Tuple; glint: Range };
    spray: { count: number; mistCount: number; size: Range; mistSize: Range; life: Range; albedo: Vec3Tuple; opacity: number };
    ablation: { rate: number; speed: Range; size: Range; life: Range; temperature: Range };
  };
  frost: { resources: string[]; vibrationThrottle: number };
  staging: { flashIntensity: number; flashTime: number; flashColor: Vec3Tuple; puffSpeed: number };
  reentry: {
    standoff: number;
    luminance: number;
    referenceFlux: number;
    fluxExponent: number;
    minIntensity: number;
    wakeLengthRadii: number;
    /**
     * Emission of the wake relative to the shock layer (0..1). The gas cools by thousands of kelvin as it
     * expands round the shoulder, and what air radiates falls far faster than its temperature: the wake is a
     * dim, coloured stream behind a white-hot head, not a second head.
     */
    wakeGain: number;
    /**
     * THE GAS SATURATES (round 3 of 2026-12-15, the lead's law: an emitting volume is never brighter seen from inside than
     * its brightest part seen from outside): the optical depth, in its own lines, of each part of the gas (the shock
     * layer, the skirt, the wake's core) straight across its HOTTEST gas - the part's source brightness is what that gas
     * shows across as a thin glow over this depth (plasmaModel.ts `plasmaSources`), its depth goes with its emission, and its
     * radiance along any longer path (the layer's limb, the skirt's ring, the wake seen from inside it) saturates at that
     * source. `lineShare`: the share of the visible band its lines take, so what lies behind the gas (the capsule seen
     * through its own wake) is hidden as e^(-lineShare x the depth in the lines).
     */
    opticalDepth: number;
    lineShare: number;
    /** Speed at which the streaks of the wake stream away, m/s (what the eye can follow; the gas is far faster). */
    streakSpeed: number;
    colorSpeeds: Vec3Tuple;
    colors: [Vec3Tuple, Vec3Tuple, Vec3Tuple];
    flicker: { lowHz: number; highHz: number; amount: number };
    /** The layer's light (efficacy: cd per cd/m^2 of the layer and m^2 of the shield) and the sheath's along the flanks (its share of that). */
    light: { efficacy: number; range: number; sheath: number };
    /** The trail of a reentry: the hot glow at the head (cd/m^2, e-folding time s), the faint persistent train behind it, radius in body radii, smoke. */
    trail: { luminance: number; lifetime: number; radiusScale: number; smoke: number; trainLuminance: number; trainLifetime: number };
    steps: number;
  };
  explosion: {
    radiusPerCbrtJoule: number;
    minRadius: number;
    maxRadius: number;
    durationPerCbrtJoule: number;
    minDuration: number;
    luminance: number;
    flashEfficacy: number;
    flashTime: number;
    /** Luminous intensity of a burning fireball per unit of luminance x cross-section. */
    lightEfficacy: number;
    color: Vec3Tuple;
    smokeAlbedo: Vec3Tuple;
    partBurst: { energy: number; sparks: number; debris: number };
    /** An explosion event: smaller fireballs that follow the first, burning fragments it throws out. */
    secondaries: number;
    fragments: number;
    /** Seconds a fragment burns, the smoke it leaves (optical depth across its trail at birth) and the glow of that trail (cd/m^2). */
    fragmentBurn: Range;
    /** Speed of the fastest fragments in units of the speed at which the fireball grows. */
    fragmentSpeed: number;
    fragmentSmoke: number;
    fragmentGlow: number;
    steps: number;
  };
  parachutes: {
    drogue: CanopyStyleDef;
    main: CanopyStyleDef;
    cutDrift: { fadeTime: number; collapseTime: number; sinkSpeed: number };
    shred: { time: number; pieces: number };
  };
  splash: {
    crownSpeedFactor: number;
    crownAngleDeg: Range;
    minSpeed: number;
    foamRadiusFactor: number;
    foamTime: number;
    foamAlbedo: Vec3Tuple;
    /** Half height of the band of water levels around the entry level in which the foam follows the surface (swell), m. */
    foamSwell: number;
    /**
     * 0..1: strength of the vfx foam decal at an entry point. 1 while the ocean draws no foam of its own there;
     * 0 once it does (ring waves and a foam patch at an impact are the ocean's).
     */
    foamDecal: number;
    /**
     * The crown sheet: its rim rises at `rise` x the droplet speed; its foot spreads by `spread` body radii;
     * `thickness` in body radii at the foot; optical depth across the sheet at the foot; how far it tears
     * apart by the time it has fallen back (0..1); march steps. The light of all of it: sprayLight.ts.
     */
    crown: {
      albedo: Vec3Tuple;
      rise: number;
      spread: number;
      thickness: number;
      opticalDepth: number;
      breakup: number;
      steps: number;
      /** Optical depth across the body of mist the crown leaves in the air. */
      mist: number;
      /** Asymmetry g of the sheet's water (Henyey-Greenstein, 0..1: how far it throws the sun's light forward). */
      asymmetry: number;
      /** The same of the fine spray: the crown's mist, its drops and the mist particles (smaller drops, more forward). */
      sprayAsymmetry: number;
    };
  };
}

// ------------------------------------------------------------------------------------------- schema

/**
 * Schema notation: 'n' finite number, 'p' number > 0, 'u' number in [0, 1], 'i' positive integer,
 * 'c' linear colour (3 numbers >= 0), 'r' ascending pair of numbers, 'n3' three numbers, 's' string,
 * 'ss' non-empty string array, 'is' array of non-negative integers, 'cs' non-empty array of colours,
 * an object = nested fields (all required).
 */
type Schema = string | { [key: string]: Schema };

const LOOK: Schema = {
  gamma: 'p',
  nozzleHalfAngleDeg: 'n',
  maxExpansionDeg: 'p',
  core: { color: 'c', luminance: 'n', lengthRe: 'p', vacuumLengthRe: 'p', vacuumGain: 'u', vacuumCoreRe: 'p', radius: 'p', densityExponent: 'p' },
  diamonds: { color: 'c', gain: 'n', cells: 'p' },
  shear: { color: 'c', luminance: 'n', lengthRe: 'p' },
  afterburn: { color: 'c', luminance: 'n', lengthRe: 'p' },
  smoke: { extinction: 'n', albedo: 'c', sunScatter: 'n', halo: 'u', lengthRe: 'p', glow: 'n', glowColor: 'c', glowLengthRe: 'p', dilution: 'p' },
  farField: { exponent: 'p', scatter: 'n', striation: 'u' },
  noise: { scaleRe: 'p', speed: 'n', amount: 'u' },
  ignition: { frontSpeed: 'p', flash: 'n', flashColor: 'c', flashTime: 'p', reachRe: 'r' },
  shutdown: { fadeTime: 'p' },
  light: { efficacy: 'n', color: 'c', vacuum: 'u' },
  trail: { smoke: 'u', contrail: 'u' },
  ground: { smoke: 'u', dust: 'u' },
};

const CANOPY: Schema = {
  gores: 'i',
  rings: 'i',
  slotFraction: 'u',
  ventFraction: 'u',
  goreLengthRatio: 'p',
  suspensionFraction: 'u',
  lineWidth: 'p',
  lineColor: 'c',
  colors: 'cs',
  pattern: 'is',
  bandColor: 'c',
  translucency: 'u',
  roughness: 'u',
  clusterGap: 'p',
  streamRadius: 'p',
};

const ROOT: Schema = {
  version: 'i',
  rcs: { plume: 's', exitDiameterPerSqrtNewton: 'p', exitPressure: 'p', chamberPressure: 'p', minLevel: 'u' },
  lights: { maxLights: 'i', rangeIlluminance: 'p', maxRange: 'p', minIntensity: 'n' },
  trail: {
    maxNodes: 'i',
    maxTrails: 'i',
    nodeInterval: 'p',
    nodeMinSpacing: 'p',
    initialRadiusRe: 'p',
    taperRadii: 'p',
    expansionSpeed: 'n',
    expansionTime: 'p',
    diffusivity: 'p',
    smokeLifetime: 'p',
    contrailLifetime: 'p',
    contrailTemperature: 'r',
    contrailPressure: 'r',
    minPressure: 'n',
    smokeOpticalDepth: 'n',
    contrailOpticalDepth: 'n',
    smokeAlbedo: 'c',
    contrailAlbedo: 'c',
    glowLifetime: 'p',
    noiseScale: 'p',
    noiseAmount: 'u',
  },
  padSmoke: {
    trenchModels: 'ss',
    activationRange: 'p',
    plumeReach: 'p',
    grid: 'n3',
    halfExtent: 'p',
    height: 'p',
    centerCell: 'p',
    bottomCell: 'p',
    jetSpeed: 'p',
    jetRadius: 'p',
    trenchFocus: 'u',
    trenchLength: 'p',
    buoyancy: 'n',
    jet: { speed: 'p', entrainment: 'n', spread: 'n' },
    groundShadow: 'u',
    cooling: 'p',
    turbulence: 'n',
    wind: { headingDeg: 'n', speed: 'n' },
    dissipation: 'n',
    linger: 'p',
    deluge: { duration: 'p', ramp: 'p' },
    smoke: { albedo: 'c', yield: 'n' },
    steam: { albedo: 'c', yield: 'n' },
    glow: { color: 'c', luminance: 'n' },
    steps: 'i',
    erosion: 'u',
    erosionScale: 'p',
  },
  particles: {
    pool: 'i',
    maxSpawnPerFrame: 'i',
    dust: {
      onsetPressure: 'p',
      airReachRe: 'p',
      rate: 'n',
      rateMaxWork: 'p',
      speed: 'r',
      elevationDeg: 'r',
      life: 'r',
      size: 'r',
      albedo: 'c',
      opacity: 'u',
      sheetDepthPerWork: 'n',
      sheetMaxDepth: 'p',
      sheetFall: 'p',
      sheetMinDepth: 'p',
      sheetMaxReach: 'p',
      sheetSpeed: 'n',
      sheetSteps: 'i',
    },
    ice: { liftoffCount: 'n', stagingCount: 'n', sheddingRate: 'n', sheddingTime: 'p', size: 'r', life: 'r', speed: 'r', albedo: 'c' },
    gas: { count: 'n', speed: 'r', size: 'r', life: 'r', color: 'c', opacity: 'u' },
    sparks: { count: 'n', speed: 'r', size: 'r', life: 'r', temperature: 'r' },
    debris: { count: 'n', speed: 'r', size: 'r', life: 'r', albedo: 'c' },
    foil: { count: 'n', dustCount: 'n', maxHeight: 'p', speed: 'r', size: 'r', life: 'r', gold: 'c', silver: 'c', glint: 'r' },
    spray: { count: 'n', mistCount: 'n', size: 'r', mistSize: 'r', life: 'r', albedo: 'c', opacity: 'u' },
    ablation: { rate: 'n', speed: 'r', size: 'r', life: 'r', temperature: 'r' },
  },
  frost: { resources: 'ss', vibrationThrottle: 'u' },
  staging: { flashIntensity: 'n', flashTime: 'p', flashColor: 'c', puffSpeed: 'n' },
  reentry: {
    standoff: 'p',
    luminance: 'n',
    referenceFlux: 'p',
    fluxExponent: 'p',
    minIntensity: 'u',
    wakeLengthRadii: 'p',
    wakeGain: 'u',
    opticalDepth: 'p',
    lineShare: 'u',
    streakSpeed: 'n',
    colorSpeeds: 'n3',
    colors: 'cs',
    flicker: { lowHz: 'p', highHz: 'p', amount: 'u' },
    light: { efficacy: 'n', range: 'p', sheath: 'n' },
    trail: { luminance: 'n', lifetime: 'p', radiusScale: 'p', smoke: 'n', trainLuminance: 'n', trainLifetime: 'p' },
    steps: 'i',
  },
  explosion: {
    radiusPerCbrtJoule: 'p',
    minRadius: 'p',
    maxRadius: 'p',
    durationPerCbrtJoule: 'p',
    minDuration: 'p',
    luminance: 'n',
    flashEfficacy: 'n',
    flashTime: 'p',
    lightEfficacy: 'n',
    color: 'c',
    smokeAlbedo: 'c',
    partBurst: { energy: 'p', sparks: 'n', debris: 'n' },
    secondaries: 'n',
    fragments: 'n',
    fragmentBurn: 'r',
    fragmentSpeed: 'p',
    fragmentSmoke: 'n',
    fragmentGlow: 'n',
    steps: 'i',
  },
  parachutes: { drogue: CANOPY, main: CANOPY, cutDrift: { fadeTime: 'p', collapseTime: 'p', sinkSpeed: 'n' }, shred: { time: 'p', pieces: 'n' } },
  splash: {
    crownSpeedFactor: 'p',
    crownAngleDeg: 'r',
    minSpeed: 'n',
    foamRadiusFactor: 'p',
    foamTime: 'p',
    foamAlbedo: 'c',
    foamSwell: 'p',
    foamDecal: 'u',
    crown: { albedo: 'c', rise: 'p', spread: 'n', thickness: 'p', opticalDepth: 'n', breakup: 'u', steps: 'i', mist: 'n', asymmetry: 'u', sprayAsymmetry: 'u' },
  },
};

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const numArray = (v: unknown, n: number | null): v is number[] => Array.isArray(v) && (n === null || v.length === n) && v.every(isNum);

function fail(path: string, message: string): never {
  throw new DefError(FILE, `${path}: ${message}`);
}

function check(value: unknown, schema: Schema, path: string): void {
  if (typeof schema !== 'string') {
    if (!isObject(value)) fail(path, 'expected an object');
    for (const key of Object.keys(schema)) {
      if (!(key in value)) fail(`${path}.${key}`, 'missing');
      check(value[key], schema[key]!, `${path}.${key}`);
    }
    for (const key of Object.keys(value)) if (!(key in schema)) fail(`${path}.${key}`, 'unknown field');
    return;
  }
  switch (schema) {
    case 'n':
      if (!isNum(value)) fail(path, 'expected a finite number');
      return;
    case 'p':
      if (!isNum(value) || value <= 0) fail(path, 'expected a number > 0');
      return;
    case 'u':
      if (!isNum(value) || value < 0 || value > 1) fail(path, 'expected a number in [0, 1]');
      return;
    case 'i':
      if (!isNum(value) || !Number.isInteger(value) || value <= 0) fail(path, 'expected a positive integer');
      return;
    case 'c':
      if (!numArray(value, 3) || value.some((x) => x < 0)) fail(path, 'expected a colour [r, g, b] with components >= 0');
      return;
    case 'n3':
      if (!numArray(value, 3)) fail(path, 'expected three numbers');
      return;
    case 'r':
      if (!numArray(value, 2) || value[0]! > value[1]!) fail(path, 'expected [min, max] with min <= max');
      return;
    case 's':
      if (typeof value !== 'string' || value === '') fail(path, 'expected a non-empty string');
      return;
    case 'ss':
      if (!Array.isArray(value) || value.length === 0 || value.some((x) => typeof x !== 'string' || x === '')) fail(path, 'expected a non-empty array of strings');
      return;
    case 'is':
      if (!numArray(value, null) || value.length === 0 || value.some((x) => !Number.isInteger(x) || x < 0)) fail(path, 'expected a non-empty array of non-negative integers');
      return;
    case 'cs':
      if (!Array.isArray(value) || value.length === 0) fail(path, 'expected a non-empty array of colours');
      value.forEach((c, k) => check(c, 'c', `${path}[${k}]`));
      return;
    default:
      fail(path, `internal: unknown schema type "${schema}"`);
  }
}

/** Validate a parsed plumes.json. Throws a DefError naming the file and the JSON path of the first problem. */
export function validateVfxData(raw: unknown): VfxData {
  if (!isObject(raw)) fail('$', 'expected an object');
  const { plumes, ...rest } = raw;
  check(rest, ROOT, '$');
  if (!isObject(plumes) || Object.keys(plumes).length === 0) fail('$.plumes', 'expected a non-empty object of plume looks keyed by plume id');
  for (const [id, look] of Object.entries(plumes)) {
    check(look, LOOK, `$.plumes["${id}"]`);
    const l = look as PlumeLookDef;
    if (l.gamma <= 1 || l.gamma >= 1.67) fail(`$.plumes["${id}"].gamma`, 'expected a ratio of specific heats in (1, 1.67)');
  }
  const data = raw as unknown as VfxData;
  if (!(data.rcs.plume in data.plumes)) fail('$.rcs.plume', `unknown plume look "${data.rcs.plume}"`);
  if (data.reentry.colors.length !== 3) fail('$.reentry.colors', 'expected exactly three colours (slow, medium, fast)');
  if (!(data.reentry.colorSpeeds[0] < data.reentry.colorSpeeds[1] && data.reentry.colorSpeeds[1] < data.reentry.colorSpeeds[2])) fail('$.reentry.colorSpeeds', 'expected three ascending speeds');
  for (const kind of ['drogue', 'main'] as const) {
    const c = data.parachutes[kind];
    if (c.pattern.some((k) => k >= c.colors.length)) fail(`$.parachutes.${kind}.pattern`, 'index outside "colors"');
    if (c.gores < 6) fail(`$.parachutes.${kind}.gores`, 'expected at least 6 gores');
  }
  if (data.particles.pool > 1 << 20) fail('$.particles.pool', 'expected at most 1048576 particles');
  if (data.trail.maxNodes < 4 || data.trail.maxNodes > 256) fail('$.trail.maxNodes', 'expected 4..256');
  for (const k of [0, 1, 2] as const) if (!Number.isInteger(data.padSmoke.grid[k]) || data.padSmoke.grid[k] < 16 || data.padSmoke.grid[k] > 256) fail(`$.padSmoke.grid[${k}]`, 'expected an integer in 16..256');
  return data;
}

/**
 * Load and validate the vfx section of a definition library, and check that every engine module in the
 * library names a plume look that exists (the error names the part file).
 */
export function loadVfxData(defs: DefLibrary): VfxData {
  const data = validateVfxData(getSection<unknown>(defs, VFX_SECTION));
  for (const part of Object.values(defs.parts)) {
    part.modules.forEach((m: ModuleDef, i: number) => {
      const [field, look] = m.type === 'engine' ? ['plume', m.plume] : m.type === 'airEngine' ? ['nozzle.look', m.nozzle?.look] : [];
      if (look !== undefined && !(look in data.plumes)) {
        throw new DefError(`parts/${part.id}.json`, `modules[${i}].${field} "${look}" has no entry in ${FILE} ($.plumes)`);
      }
    });
  }
  return data;
}

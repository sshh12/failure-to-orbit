/**
 * Data-driven definitions: the JSON schemas under data/defs/**.
 *
 * Rules:
 *  - SI units; angles in DEGREES in data files (field names end in `Deg`), radians everywhere in code.
 *  - Ids are lower-kebab strings. Cross references are by id and resolved after all files are loaded.
 *  - Nothing in the engine may reference a specific body, vehicle, part or site id. Adding a planet,
 *    moon, vehicle or launch site means adding files under data/defs (and baked tiles), never engine code.
 *  - A value of the form { "$ref": "relative/path.json", "optional"?: true } is replaced by that file's
 *    content at load (see src/core/defs/loader.ts). This lets one definition be assembled from sections
 *    with different owners (e.g. a body's physical constants vs. its atmosphere look).
 *
 * v2. Every v2 addition is an optional field or a
 * new union member, so every existing file still loads. The single pad of a v1 site file (`pad`,
 * `padAzimuthDeg`, `structures`) left the contract at the tighten step after sub-wave 3.2.
 */
import type { Access } from './assembly';
import type { ControlProfile, ControlScheme } from './control';
import type { FormDef, ImpactZoneDef, LookDef, TensorInertia } from './form';
import type { SwellComponent } from '../geo/oceanSwell';
import type { Vec3Tuple } from '../math/vec3';
import type { ModuleAction, ModuleDef } from './modules';
import type { PadClass, UniverseRules } from './net';
import type { GearDef } from './person';
import type { MaterialIdName } from './render';
import type { WorldDefs } from './things';
import type { TownPlan } from './townPlan';

export type { DockingPortModuleDef, ModuleDef, ModuleType } from './modules';

export type BodyId = string;
export type PartDefId = string;
export type VehicleId = string;
export type SiteId = string;
export type ResourceId = string;
export type ScenarioId = string;

// ----------------------------------------------------------------------------------------------- bodies

export interface KeplerOrbitDef {
  kind: 'kepler';
  /**
   * Reference plane of the elements. 'ecliptic' elements are rotated by the J2000 obliquity at load;
   * 'parentEquator' is the plane normal to the parent's spin pole. v2: `{ pole }` is an explicit plane given
   * by its normal in ICRF (right ascension and declination, degrees): the Laplace plane of a satellite, and
   * the POSITIVE pole for a parent whose IAU spin pole is retrograde.
   */
  frame: 'ecliptic' | 'parentEquator' | { pole: { raDeg: number; decDeg: number } };
  a: number;
  e: number;
  iDeg: number;
  lanDeg: number;
  argPeDeg: number;
  meanAnomalyDeg: number;
  epochUt: number;
  /**
   * v2: secular rates per Julian century (36525 days), applied as element(ut) = element0 + rate x (ut -
   * epochUt): semi-major axis (m), eccentricity, and the three angles (degrees). Absent members are 0; an
   * orbit without `rates` is a frozen ellipse (the Moon keeps its frozen ellipse so the lunar mission's
   * windows are unchanged).
   */
  rates?: { a?: number; e?: number; iDeg?: number; lanDeg?: number; argPeDeg?: number };
  /**
   * v2: rate of the mean anomaly, degrees per day (the fitted mean motion of the source table, with the
   * periapsis rate already taken out). Absent = sqrt(mu_parent / a^3).
   */
  meanMotionDegPerDay?: number;
}
/**
 * Astronomical Almanac low-precision Sun: direction and distance of the star seen from this body. No gravity
 * by itself. v2: `inverted: true` on a planet whose parent is the star means "this body's heliocentric
 * position is minus the Almanac Sun vector": Earth keeps the formula, inverted, when the system is rooted at
 * the Sun, so the lunar mission's lighting and windows are unchanged.
 */
export interface SunLowPrecisionOrbitDef {
  kind: 'sunLowPrecision';
  inverted?: boolean;
}
export type OrbitDef = KeplerOrbitDef | SunLowPrecisionOrbitDef;

export type RotationDef =
  | { mode: 'fixedRate'; poleRaDeg: number; poleDecDeg: number; w0Deg: number; rateDegPerDay: number; epochUt: number }
  | { mode: 'tidalLock'; poleRaDeg: number; poleDecDeg: number }
  | { mode: 'none' };

export interface AtmosphereHeatingDef {
  /** Sutton-Graves constant k in q = k sqrt(rho / Rn) V^3 (SI). */
  kConv: number;
  /**
   * Tauber-Sutton style radiative heating; null disables.
   *   q_rad = kRad * c * Rn^a * rho^rhoExp * f(V)   [W/m^2],   zero below vMin
   *   a = min(aMax, aCoef * V^aVExp * rho^aRhoExp);  f(V) by linear interpolation of fTable ([V m/s, f]).
   */
  radiative: null | {
    c: number;
    rhoExp: number;
    kRad: number;
    vMin: number;
    aCoef: number;
    aVExp: number;
    aRhoExp: number;
    aMax: number;
    fTable: [number, number][];
  };
}

/** Physical atmosphere used by the simulation (drag, heating, engine back-pressure, sound). */
export interface AtmosphereDef {
  model: 'ussa76' | 'table' | 'exponential';
  /** model 'table': rows of altitude km, density kg/m^3, pressure Pa, temperature K. */
  table?: { hKm: number; rho: number; p: number; T: number }[];
  /** model 'exponential'. */
  rho0?: number;
  p0?: number;
  scaleHeight?: number;
  temperature?: number;
  /** Altitude (m) above which the vessel may go on rails; density is faded to zero just below it. */
  simTop: number;
  /**
   * v2: on a body without a surface (`BodyDef.surface: 'none'`), the altitude above the reference surface
   * below which a vessel is destroyed (about the 10 bar level of a giant; may be negative). Unused on a
   * body with a solid surface.
   */
  floorAltitude?: number;
  gamma: number;
  /** Specific gas constant, J/(kg K). */
  gasConstant: number;
  /** Mole fraction of oxygen; absent = 0. Engines that breathe ask for its pressure. */
  oxygen?: number;
  heating: AtmosphereHeatingDef;
}

export interface OceanDef {
  /** kg/m^3 */
  density: number;
  /** Sea surface height above the reference radius, m. */
  seaLevel: number;
  /** Long-wave swell shared by buoyancy physics and the renderer (src/core/geo/oceanSwell.ts). */
  swell: SwellComponent[];
}

export type TerrainModifier =
  | {
      kind: 'flattenDisc';
      latDeg: number;
      lonDeg: number;
      /** Inside this radius (m) the height equals `elevation`. */
      flatRadius: number;
      /** Smoothstep back to natural terrain between flatRadius and blendRadius (m). */
      blendRadius: number;
      /** Metres above the reference radius, or 'sample' = natural terrain height at the disc centre. */
      elevation: number | 'sample';
    }
  /** Earthworks that belong to no launch site, in the east/north frame of a point of the body; heights above the reference radius. */
  | { kind: 'earthworks'; latDeg: number; lonDeg: number; works: EarthworkDef[] };

// ------------------------------------------------------------------------------------------- earthworks

/** How a surface class is drawn. 'natural' = nothing is drawn over the ground's own material. */
export type SurfaceLook = 'natural' | 'concrete' | 'asphalt' | 'gravel' | 'soil' | 'rock';

/** What a wheel, a leg or a keel meets (data/defs/surfaces.json). */
export interface SurfaceDef {
  id: string;
  name: string;
  /** Coulomb friction of a tyre or a foot on it. */
  friction: number;
  /** Rolling resistance of a wheel: force over load. */
  rollingResistance: number;
  look: SurfaceLook;
  /** Coulomb friction when wet. */
  frictionWet: number;
  /** What a sliding tyre keeps of the friction, 0..1. */
  slide: number;
  /** Ground that gives way under a wheel (Bekker-Wong): cohesion Pa, friction angle rad, shear length m, stiffness N/m^3. Absent = hard. */
  soft?: { c: number; phi: number; k: number; kEq: number };
  /** What a step or a tyre on it sounds like: an entry of data/defs/audio. */
  sound: string;
  /** Magnets hold to it. */
  magnetic?: boolean;
  /** What a slipping wheel or a jet raises: linear colour, amount 0..1, grain m. Null = nothing. */
  dust: { colour: Vec3Tuple; amount: number; grain: number } | null;
}

/** A tyre, or a wheel of mesh, of whatever vehicle mounts it (data/defs/tyres/<id>.json). */
export interface TyreDef {
  id: string;
  /** Without load, and the width of the tread, m. */
  radius: number;
  width: number;
  /** Of its give under the wheel's load, N/m. */
  stiffness: number;
  /** The load it is made for, N: a heavier one grips less than in proportion. */
  load: number;
  /** Its own share of the surface's friction, near 1. */
  grip: number;
  /** Force along or across over load, for each unit of slip while slip is small. */
  slipStiffness: number;
  /** Way it rolls while such a force builds up, m. */
  relaxation: number;
  /** About its axle, with all that turns with it, kg m^2. */
  inertia: number;
}

export interface SurfaceLibrary {
  /** The class of ground nothing says more about. */
  default: string;
  classes: Record<string, SurfaceDef>;
}

/** Surface classes of a body's natural ground. */
export interface BodyGroundDef {
  default: string;
  /** Solid ground below the sea level of a body with an ocean; absent = `default`. */
  seaFloor?: string;
  /** By land-cover class name (LANDCOVER_CLASS, contracts/terrain.ts); a class not named = `default`. */
  landcover?: Record<string, string>;
}

export interface EarthworkMarkingsDef {
  /**
   * 'road': edge lines and a broken centre line. 'taxiway': a yellow centre line and double edge lines.
   * 'runway': thresholds, centre line, edge lines, aiming points, touchdown zones and the designators.
   * 'launch': none, but the soot and scorch of launches towards the middle of a slab.
   */
  kind: 'road' | 'taxiway' | 'runway' | 'launch';
  /** The runway's two designators, at the start and at the far end, as a pilot landing towards the other end reads them. */
  designators?: [string, string];
}

/** Lamps along both edges, and across the ends of a runway. */
export interface EarthworkLightsDef {
  /** Metres between the lamps of an edge. */
  spacing: number;
  /** Linear RGB, brightest channel 1. */
  colour: Vec3Tuple;
  candela: number;
  /** Lamps across each end: the colour an approaching pilot sees, and the colour seen from over the paving. */
  ends?: { count: number; approach: Vec3Tuple; over: Vec3Tuple };
}

interface EarthworkBase {
  id: string;
  /** Paved width, m (across the heading of an area, across the line of a ribbon). */
  width: number;
  /** Surface class of the paving (SurfaceLibrary.classes). */
  surface: string;
  /** A strip of another surface along every edge, at the paving's own height; it lies under any paving it meets. */
  shoulder?: { width: number; surface: string };
  /** Metres over which a levelled work returns to the ground around it, from the outer edge of the shoulder. */
  blend?: number;
  /** 'cut' only lowers ground (a dredged channel), 'fill' only raises it; absent = both. */
  mode?: 'cut' | 'fill';
  markings?: EarthworkMarkingsDef;
  lights?: EarthworkLightsDef;
}

/** A turned rectangle: a runway, an apron, a berth. */
export interface AreaEarthworkDef extends EarthworkBase {
  kind: 'area';
  /** Its centre, m, and its length along `headingDeg` (compass). */
  east: number;
  north: number;
  length: number;
  headingDeg: number;
  /** Height at the start and at the far end (along the heading), m. Absent = the surface alone, laid on the ground as it is. */
  heights?: [number, number];
}

/** A strip along a line: a road, a taxiway, a channel. */
export interface RibbonEarthworkDef extends EarthworkBase {
  kind: 'ribbon';
  /** [east, north, height] of the line's points, m; the heights run smoothly through them. All of them without a height = the surface alone. */
  points: [number, number, number?][];
  /** Radius of the plan's corners, m (less where two corners are too close for it). */
  bend: number;
}

/**
 * Shaped or surfaced ground, in the east/north plane of its owner: a site's reference point (heights above the
 * reference radius), a pad (heights above the pad's surface) or a point of a body. Works are laid in their order,
 * each on what the ones before it left, so where two meet the later one's level and surface hold.
 */
export type EarthworkDef = AreaEarthworkDef | RibbonEarthworkDef;

/** Procedural amplification below data resolution. `model` selects a registered generator in src/terrain. */
export interface TerrainAmplificationDef {
  model: string;
  seed: number;
  params: Record<string, number>;
}

export interface BodyTerrainDef {
  /** Tile set id: tiles live under /tiles/{tileset}/ with /tiles/{tileset}/manifest.json. */
  tileset: string;
  maxElevation: number;
  minElevation: number;
  /** Deepest quadtree level the renderer subdivides to (beyond data: procedural). */
  maxRenderLevel: number;
  /**
   * v2: a cap on the coarse levels of this body's height
   * pyramid that stay resident while the body is resident (for impact prediction, far views and the idle
   * state's warm level). The provider keeps levels 0 .. min(`TileManifest.residentHeightLevel`,
   * `residentLevel`) resident, lazily per body. Absent = no cap: the manifest's level, as today, so every
   * existing terrain section stays valid. Rule for generated bodies: 3 (levels 0-3 are at most 510 tiles per
   * layer, the size of Earth's resident pyramid); a body whose pyramid is shallower is resident whole.
   * Honoured by the provider from the lazy-residency change of wave 4.1c; until then the manifest's level
   * alone applies, which is the same or deeper.
   */
  residentLevel?: number;
  modifiers: TerrainModifier[];
  /** Absent = the library's default surface everywhere. */
  ground?: BodyGroundDef;
  surfaceFriction: number;
  amplification: TerrainAmplificationDef;
}

/** Light source parameters for a star. */
export interface StarEmissionDef {
  /** Photosphere radius, m. */
  radius: number;
  /** Illuminance (lux) received at `refDistance` metres. */
  illuminance: number;
  refDistance: number;
  /** Linear-sRGB colour normalised to luminance 1. */
  color: Vec3Tuple;
  /** Per-channel linear limb-darkening coefficients u in I(mu) = 1 - u (1 - mu). */
  limbDarkening: Vec3Tuple;
}

// Render-side body sections (opaque to the simulation). Each is its own file referenced by $ref.

export interface AtmosphereRenderDef {
  /** Top of the scattering shell above the reference radius, m. */
  topAltitude: number;
  rayleighScattering: Vec3Tuple;
  rayleighScaleHeight: number;
  mieScattering: number;
  mieAbsorption: number;
  mieScaleHeight: number;
  miePhaseG: number;
  /**
   * The model's one ABSORBING LAYER (approved 2026-12-08; was `ozone*`): absorption per metre
   * (linear sRGB) at the peak of a tent profile max(0, 1 - |h - centre| / halfWidth) - the Earth's ozone, the methane
   * of Uranus and Neptune, the blue absorption of Jupiter's and Saturn's hazes.
   */
  absorberAbsorption: Vec3Tuple;
  absorberCenterAltitude: number;
  absorberHalfWidth: number;
  groundAlbedo: number;
  /** Airglow layers; absent = none. */
  airglow?: AirglowLayerDef[];
}

/** One optically thin emitting layer of the upper atmosphere (airglow). */
export interface AirglowLayerDef {
  /** Altitude of the emission peak above the reference radius, m. */
  altitude: number;
  /** Full width at half maximum of the (Gaussian) emission profile, m. */
  thickness: number;
  /** Luminance seen straight up from under the layer, cd/m^2. */
  zenithLuminance: number;
  /** Linear sRGB, any scale (the renderer normalises it to unit luminance). */
  color: Vec3Tuple;
}

export interface CloudRenderDef {
  /** Global maps under the tile set's `globals` (see TileManifest.globals). */
  coverageMap: string;
  bottomAltitude: number;
  topAltitude: number;
  /** Free-form tunables owned by the cloud renderer. */
  params: Record<string, number>;
}

export interface OceanRenderDef {
  /** Wind speed at 10 m, m/s (drives the FFT spectrum and the Cox-Munk glint width). */
  windSpeed: number;
  windDirDeg: number;
  /** Absorption per metre, linear RGB. */
  absorption: Vec3Tuple;
  params: Record<string, number>;
}

export interface SurfaceRenderDef {
  brdf: 'terrain' | 'hapke';
  /** Hapke parameters when brdf = 'hapke'. */
  hapke?: { b0: number; hS: number; bP: number; cP: number };
  /** Detail material set id (assets under public/assets/terrain/{materialSet}/). */
  materialSet: string;
  nightLights: boolean;
  params: Record<string, number>;
}

/**
 * The cloud deck of a body without a surface (approved 2026-12-08; ARCHITECTURE 18.6 as amended on
 * 2026-12-08): the giants feature (src/render/giants) draws it into the G-buffer as the ellipsoid of `BodyDef.shape`.
 */
export interface DeckRenderDef {
  /** The map descriptor file under render/ (the planet bake's) and the cloud-top map's key in it. */
  maps: string;
  map: string;
  /** Eastward wind relative to the rotation model (m/s) by latitude, -90 to 90 degrees; 0 at the poles. */
  zonalWind: { latitude: 'planetographic' | 'planetocentric'; latitudeDeg: number[]; eastwardMps: number[] };
  /** Period of the deck's two-phase flow, hours of universe time. */
  flowPeriodHours: number;
  /**
   * The deck's albedo (planet-render round 2, decision D1; round 4, the lead's request planet-render-2 ruling 1, which
   * replaced the knee): the cloud-top map UN-PRINTED by one transform per channel, albedo_c = k_c s_c ^ gamma_c, fitted
   * at load to the light, the contrast and the ceiling (src/render/giants/photometry.ts). Looks only.
   */
  photometry: {
    /** Published I/F at the disc's centre at zero phase, 650 / 550 / 444 nm: the light the fit keeps. */
    discCentreIF: Vec3Tuple;
    /** Dimensionless, in (0, 1): no texel of the deck's albedo passes it. */
    albedoCeiling: number;
    /** I/F per band, each in [0, 1): the shell's light at the disc's centre that the renderer draws beyond the fit's single-scattering model, measured on a picture (the data file says which). */
    multipleScatteringIF: Vec3Tuple;
    unprint: {
      /** What of the map is the planet's light: its three channels ('rgb', a print of its colours) or its luminance alone ('luminance', a false-colour composite). */
      channels: 'rgb' | 'luminance';
      /** The contrast aimed at, per channel in (0, 1]: the true-colour photograph's darkest over brightest zonal row (the data file cites it); null: the map's own. */
      beltZone: Vec3Tuple | null;
      /** The zones' hue: the brightest row's I/F (through the shell) red over green, > 0; null: the centre's colour is the table's in every band. */
      zoneRedOverGreen: number | null;
      /** A texel whose luminance stands this far over its latitude's mean (> 1) is a white cloud (its channels drawn to its brightest from 1 up to this); null: none. */
      whiteClouds: number | null;
      /** No texel's I/F at the disc's centre through the shell (the fit's model) has blue over this share of its red (> 0); null: no such bound. */
      maxBlueOverRed: number | null;
    };
  };
  /**
   * The deck's detail below its map (planet-render round 3, item 1; request lead-27, granted 2026-12-15;
   * src/render/giants/detail.ts). Looks only.
   */
  detail: {
    /** km, > 0: the finest scale at which the cloud-top map holds the planet's own structure (its source's resolution; the data file cites it). */
    resolvedKm: number;
    /**
     * THE DECK CLOSE UP IS WEATHER (round 4, the lead's request planet-render-2 ruling 2; src/render/giants/weather.ts),
     * BEGINNING WHERE THE MAP ENDS (round 5, planet-render-3 ruling A): the lookup displaced by a divergence-free flow of
     * octaves from `largestKm` (km, > 0; its wavelength at most four of the map's texels, which the giants feature checks)
     * down by halves, each moving it by `share` (0..2) of its scale where the zonal wind shears hardest and `calm` (0..1)
     * of that at its jets, never folding; the noise of the coarsest octave renewed every `turnoverHours` (> 0, hours of
     * universe time), finer ones faster.
     */
    largestKm: number;
    share: number;
    calm: number;
    turnoverHours: number;
    /** Dimensionless, 0..1: THE RELIEF (the lead's word on round 4) - the cloud tops' height from the same flow, relief x A x the octave's scale an octave, whose slope tilts the deck's normal (0: none). */
    relief: number;
    /** Integer >= 0: the body's place in the shared noise volume and the seed of its procedural vortices. */
    seed: number;
    /**
     * Vortices: `named` where the map holds them (centre in the map's planetocentric latitude and longitude, deg;
     * semi-axes east and north, km; `turns` the interior's turn over one flow period, an angle that returns with the
     * flow's phases, > 0 anticlockwise seen from outside, north up), and per band of `bands`
     * `count` seeded ones (semi-axis east-west in `radiusKm`, north-south by `aspect`; the core drawn from the band's
     * lightest or reddest zonal row).
     */
    vortices: {
      named: { name: string; latDeg: number; lonDeg: number; semiAxesKm: [number, number]; turns: number }[];
      bands: { latDeg: number; count: number; radiusKm: [number, number]; aspect: number; turns: number; core: 'light' | 'red' }[];
    };
  };
}

/** The render data of `BodyDef.rings[0]` (approved 2026-12-08): drawn by the giants feature. */
export interface RingRenderDef {
  /** The map descriptor file under render/ and the radial strip's key in it (colour, opacity by radius). */
  maps: string;
  map: string;
  /** A ring particle's phase function: two Henyey-Greenstein lobes. */
  phase: { backwardG: number; forwardG: number; forwardShare: number };
  /**
   * The ring's NORMAL optical depth by radius for the frame's sun visibility (the rings' shadow):
   * entry i at inner + (i + 0.5) / n x (outer - inner) of `BodyDef.rings[0]`, n a power of two; each entry the
   * optical depth of the mean transmittance over its span of the strip.
   */
  opticalDepth: number[];
  /**
   * The ring's sunlit face from published photometry (planet-render round 3, item 3; request lead-27, granted
   * 2026-12-15; src/render/giants/rings.ts ringColours): per region, the I/F the rings' own law must give at the
   * published geometry (phase `phaseDeg`, eye and Sun at one elevation, each of `elevationsDeg`), or another region's
   * opaque I/F times a factor; within a region the opaque I/F goes as (tau / the region's mean tau)^`tauExponent`.
   * The data file cites every number (Salo & French 2010 table 5; NSSDC's ring fact sheet). Looks only.
   */
  photometry: {
    /** Degrees: the phase angle of the published I/F. */
    phaseDeg: number;
    /** Degrees, 0..90: the ring openings (eye and Sun at one elevation) the published I/F are given at. */
    elevationsDeg: number[];
    /** Dimensionless, 0..1: the exponent of the opaque I/F on the optical depth within a region. */
    tauExponent: number;
    regions: {
      name: string;
      /** km from the planet's centre: the region's edges, and the published sample's (default the edges). */
      fromKm: number;
      toKm: number;
      sampleFromKm?: number;
      sampleToKm?: number;
      /** I/F (650 / 550 / 444 nm), one triple per entry of `elevationsDeg`. */
      iF?: Vec3Tuple[];
      /** Instead of `iF`: this region's opaque I/F is that region's times `factor`. */
      scaleOf?: { region: string; factor: number };
    }[];
  };
  /**
   * The lit face's I/F where opaque by radius, per channel (650 / 550 / 444 nm): entry i at inner + (i + 0.5) / n x
   * (outer - inner) of `BodyDef.rings[0]`, n as `opticalDepth`'s (planet-render round 3; request lead-27 and core-18:
   * the core's ringshine reads it beside `opticalDepth`). WRITTEN BY THE BODY GENERATOR from `photometry` and the strip
   * (tools/bodies/lib/ringLit.mjs, into render/<id>.rings-lit.json, a $ref of the ring file), never by hand.
   */
  litIF: Vec3Tuple[];
}

export interface BodyRenderDef {
  /** Mean visible colour of the lit disc (linear sRGB albedo); used for planetshine and far impostors. */
  meanColor: Vec3Tuple;
  /** Geometric albedo for planetshine. */
  geometricAlbedo: number;
  surface: SurfaceRenderDef | null;
  atmosphere: AtmosphereRenderDef | null;
  clouds: CloudRenderDef | null;
  ocean: OceanRenderDef | null;
  /** A body with `surface: 'none'`: its cloud deck (a $ref to render/<id>.deck.json). */
  deck?: DeckRenderDef;
  /** A body with `BodyDef.rings`: their render data. */
  rings?: RingRenderDef;
}

/** One ring of a body (v2; render-only). */
export interface RingDef {
  /** Inner and outer radius in the body's equatorial plane, m. */
  innerRadius: number;
  outerRadius: number;
  /** Radial colour and opacity strip (asset id under the body's render assets). */
  texture: string;
  /** Scale applied to the optical depth read from the texture. */
  opticalDepthScale: number;
}

export interface BodyDef {
  id: BodyId;
  name: string;
  /**
   * How a craft on a shield goes down through its air. periapsis: m, the low point its path would have without any; beyond: from the farthest
   * bodies it comes down between so many degrees after that point; after: about so many seconds after it. Absent: no entry is planned here.
   */
  entry?: { periapsis: number; beyond: [number, number]; after: number };
  /** Parent body id; null for the root body of the system. */
  parent: BodyId | null;
  /** m^3/s^2 */
  mu: number;
  /** Reference (datum) sphere radius, m. */
  radius: number;
  /**
   * Sphere of influence radius in metres, null for the root body. 'auto' = a (m/M)^(2/5) in v1; in v2
   * (from the body-system change of wave 4) 'auto' = min(Hill radius, max(a (m/M)^(2/5), 2.5 x radius)), so
   * the smallest moons keep a usable sphere.
   */
  soiRadius: number | 'auto' | null;
  orbit: OrbitDef | null;
  rotation: RotationDef;
  /**
   * 'attractor' bodies take part in patched conics; 'lightOnly' bodies only illuminate. In v2 the star is
   * the root attractor; 'lightOnly' stays valid and is unused by the shipped library.
   */
  gravityRole: 'attractor' | 'lightOnly';
  /**
   * v2: oblate spheroid (m). One `surfaceRadius(body, dirFixed)` in src/sim/bodies is used by altitude,
   * atmosphere sampling, warp limits and the bake. Absent = a sphere of `radius`.
   */
  shape?: { equatorialRadius: number; polarRadius: number };
  /** v2: 'none' = a giant with no surface (a vessel below `atmosphere.floorAltitude` is destroyed). Absent = 'solid'. */
  surface?: 'solid' | 'none';
  /** v2: rings, inner first (render-only). Absent = none. */
  rings?: RingDef[];
  emission: StarEmissionDef | null;
  atmosphere: AtmosphereDef | null;
  ocean: OceanDef | null;
  terrain: BodyTerrainDef | null;
  /**
   * Lowest allowed altitude (m) for each rails warp level, from the lowest (5x) up (see WARP_LEVELS). OPTIONAL
   * since the table has nine rails levels: an absent list is the default from the radius and the atmosphere
   * top, and a list shorter than RAILS_WARP_LEVEL_COUNT is completed by that default for the levels it does
   * not state (`warpAltitudeLimitsOf`, src/sim/bodies/shape.ts); a longer one is refused. The shipped Earth
   * and Moon state seven.
   */
  warpAltitudeLimits?: number[];
  /** Navball switches between surface and orbit mode when crossing this altitude, m. */
  navballSwitchAltitude: number;
  render: BodyRenderDef;
}

// ------------------------------------------------------------------------------------------ launch sites

export interface SiteLocationDef {
  latDeg: number;
  lonDeg: number;
  /** Pad surface elevation above the reference radius, m; 'terrain' = natural height at the pad centre. */
  padElevation: number | 'terrain';
  /**
   * v2: resolved location of each pad of the site, by pad id (written by the site-resolve bake tool, like
   * the fields above, which stay the site's reference point and are the location of the first pad).
   */
  pads?: Record<string, { latDeg: number; lonDeg: number; padElevation: number | 'terrain' }>;
}

/**
 * How the height authority levels a launch site. Without it the site is one disc:
 * flat at the pad elevation out to `pad.flatRadius`, blended back to natural terrain by `pad.blendRadius`.
 * With it the ground is EXACTLY flat only inside `coreRadius` and on the `areas` (the slabs that need level
 * ground); elsewhere inside `pad.flatRadius` the natural relief keeps the share `reliefShare` (0 = flat,
 * 1 = natural), returning fully by `pad.blendRadius`. Every blend (core, areas, the disc) has a ragged edge:
 * its far end moves in by up to the fraction `edgeNoise.amplitude` with band-limited noise of
 * `edgeNoise.wavelength` metres, so no edge is a circle or a straight line. Nothing reaches beyond
 * `pad.blendRadius`; the collision surface stays the rendered surface.
 */
export interface SitePadShapeDef {
  /** Exactly flat disc about the pad centre (the hardstand), m, and the width of its ragged blend, m. */
  coreRadius: number;
  coreBlend: number;
  /** Share of the natural relief kept inside `pad.flatRadius` outside the core and the areas, 0..1. */
  reliefShare: number;
  /**
   * Exactly flat rectangles in the pad's east/north frame (m): centre, half extents along east and north
   * before the turn, turned clockwise by `headingDeg` (compass), and the width of their ragged blend (m).
   */
  areas: { east: number; north: number; halfEast: number; halfNorth: number; headingDeg: number; blend: number }[];
  edgeNoise: { amplitude: number; wavelength: number };
}

/** A static structure of a pad: procedural model generator id + placement in the pad's east/north/up frame (m). */
export interface SiteStructureDef {
  model: string;
  offsetEnu: Vec3Tuple;
  headingDeg: number;
  params?: Record<string, number | string>;
}

/** One launch pad of a site (v2). The pad count is the capacity dial of the launch complex. */
export interface PadDef {
  id: string;
  name: string;
  /** Metres east / north of the site's reference point (`LaunchSiteDef.location`); the resolved coordinates are in `location.pads`. */
  offsetEnu: [number, number];
  /** Compass direction (deg, clockwise from north) that the vessel's ventral side (-Z) faces on this pad. */
  azimuthDeg: number;
  /** A pad hosts its class and anything smaller. */
  class: PadClass;
  /**
   * Largest lift-off mass (kg) and stack diameter (m) this pad takes, when they differ from the limits of
   * its class: overrides of `UniverseRules.pads.classLimits[class]` (contracts/net.ts), each on its own.
   * Absent = the class limit. A stated value is a positive finite number: there is no pad without a limit,
   * so `Infinity` appears nowhere, neither in a file (JSON has none) nor in memory.
   */
  maxLiftoffMass?: number;
  maxDiameter?: number;
  /** The flatten disc of the pad: flat inside `flatRadius`, blended back to natural terrain by `blendRadius` (m); `shape` refines it as for the single pad. */
  flatRadius: number;
  blendRadius: number;
  shape?: SitePadShapeDef;
  /** The pad's paving, roads and stone beds, about the pad's centre; heights above the pad's surface. */
  earthworks?: EarthworkDef[];
  /** Height of the launch mount above the pad surface, m (v1: `pad.clampHeight`). */
  mountHeight: number;
  /** Nothing unheld may be inside this radius at a spawn, and wreckage inside it is removed at safing, m. Absent = the rules' value for the class. */
  keepOutRadius?: number;
  /**
   * Where the range puts what it tows off this pad: a row of stands from `offsetEnu` (m east and north OF THE PAD) along
   * `rowDeg` (compass), `spacing` m apart. The first `slots` lie on the pad's flat
   * ground outside every tow radius; a full row goes on in its direction. Absent = nothing is towed off this pad.
   */
  parking?: { offsetEnu: [number, number]; rowDeg: number; spacing: number; slots: number };
  structures: SiteStructureDef[];
}

export interface LaunchSiteDef {
  id: SiteId;
  name: string;
  bodyId: BodyId;
  /** Resolved coordinates (written by the site-resolve bake tool so the pad sits on real, flat, dry terrain). */
  location: SiteLocationDef;
  /**
   * v2: the pads of the site, at least one. A scenario names its pad (`ScenarioDef.pad`; absent = the
   * first). Flatten-disc terrain modifiers are derived from the pads at load. v1's single pad (`pad`,
   * `padAzimuthDeg`, `structures` of the site) is gone since the tighten step after sub-wave 3.2: a site
   * file that still states it is refused by name.
   */
  pads: PadDef[];
  /** Works of the site as a whole (runways, roads between the pads, dredged berths), about `location`; heights above the reference radius. */
  earthworks?: EarthworkDef[];
  /** Vehicles the site itself keeps ready on a pad, for anybody who comes by; the next one rolls out after a launch. */
  standing?: { pad: string; vehicle: VehicleId }[];
  /** Calm water behind a pier: the swell times `factor` within `inner` m, untouched beyond `outer` (at least 300 m further out). At most 4 near one viewer. */
  calms?: { latDeg: number; lonDeg: number; inner: number; outer: number; factor: number }[];
  recoveryZones: { name: string; latDeg: number; lonDeg: number; radiusKm: number }[];
}

// --------------------------------------------------------------------------------------------- resources

export interface ResourceDef {
  id: ResourceId;
  name: string;
  /** kg/m^3 */
  density: number;
}

// ------------------------------------------------------------------------------------------------- parts

export type MachTable = [number, number][];

export type AeroElementDef =
  | {
      kind: 'axisymBody';
      refArea: number;
      length: number;
      diameter: number;
      cdAxialFwd: MachTable;
      cdAxialAft: MachTable;
      cdCross: number;
      cpFraction: number;
    }
  | { kind: 'bluntCapsule'; refArea: number; diameter: number; cdTable: MachTable; cn: number; cmAlpha: number; cmq: number; refPoint: Vec3Tuple }
  | { kind: 'flatPlate'; area: number; normal: Vec3Tuple; pos: Vec3Tuple }
  | AeroSurfaceDef
  | AeroPodDef;

/** A wing, a tail or a fin. All surfaces of a vessel, of whatever part, make one airframe: they push air on each other. */
export interface AeroSurfaceDef {
  kind: 'surface';
  id: string;
  /** A joint (a folding wing): no force unless it rests at 0. */
  on?: string;
  /** Quarter-chord points, right side; chords; whole span; strips a side. */
  root: Vec3Tuple;
  tip: Vec3Tuple;
  cr: number;
  ct: number;
  span: number;
  n: number;
  AR?: number;
  e: number;
  incidence?: number;
  mirror?: boolean;
  vertical?: boolean;
  downwash?: boolean;
  airfoil: { a0: number; clmax: number; clmin?: number; cd0: number; cm0: number; tc: number; kA: number; soft?: number };
  /** `ch`: published channel of a `surface` module of the same craft. */
  flaps?: { ch: string; from: number; to: number; frac: number; max: number; min?: number; anti?: boolean; slotted?: boolean; le?: boolean; all?: boolean; clm?: number; mix?: number }[];
}

/** A body in the wind that lifts little: fuselage, tank, gear, whatever `channel` puts out into the air. */
export interface AeroPodDef {
  kind: 'pod';
  at: Vec3Tuple;
  cda: number;
  wave?: number;
  ld?: number;
  vol?: number;
  channel?: string;
}

export interface ThermalSurfaceDef {
  area: number;
  normal: Vec3Tuple | 'axisym';
  noseRadius: number;
  emissivity: number;
  /** J/(m^2 K) */
  arealHeatCapacity: number;
  /** K */
  maxTemp: number;
}

/**
 * A contact probe of a part (part frame). On a part with a `legs` module, `PartDef.contactPoints[i]`
 * describes the FOOT PAD of leg `i` (`radius`, `mu`, `crashTolerance`; `pos` repeats that leg's
 * `footDeployed`) and is not a structural probe: the engine adds one probe at each leg hinge itself. A
 * foot pad has no sideways limit of its own: it is judged by the one crash law (how fast it is driven into
 * the ground) and worn by sliding like every part. On every other part the points are
 * structural probes; where they are missing, empty, or leave an end face of `PartDef.bounds` uncovered, the
 * engine derives probes from `bounds` there.
 */
export interface ContactPointDef {
  pos: Vec3Tuple;
  radius: number;
  k?: number;
  c?: number;
  mu?: number;
  /**
   * m/s: the speed along the surface's normal at which the point meets the ground or the sea at its first contact,
   * the surface's own motion taken off, above which the part is destroyed. It is also how well the part stands
   * sliding: the friction work that wears it through goes with its square.
   */
  crashTolerance: number;
  /** Separate tolerance for water entry, m/s. */
  crashToleranceWater?: number;
}

export interface NozzleDef {
  pos: Vec3Tuple;
  /** Unit exhaust direction in the part frame (thrust acts opposite). */
  dir: Vec3Tuple;
  exitDiameter: number;
  /** Nozzle exit static pressure at full throttle, Pa. */
  exitPressure: number;
}

export interface ParachuteEnvelope {
  maxAlt?: number;
  maxMach?: number;
  maxSpeed?: number;
  maxQ: number;
}

/** What a stage does: what its modules do by themselves (`ModuleKinds`), and what takes the vessel apart. */
export type StageAction =
  | ModuleAction
  | { kind: 'releaseClamps'; parts: string[]; minThrustToWeight?: number }
  /** Cuts the joint between the named part (instance id; it carries a `decoupler` module) and its PARENT. */
  | { kind: 'decouple'; part: string }
  | { kind: 'jettisonFairing'; part: string }
  /** Cuts the joint between the named part (the escape tower, with its `decoupler` module) and its PARENT. */
  | { kind: 'jettisonLES'; part: string }
  /** v2: releases the docked joint of the named port part (instance id), so a pre-mated pair can be released from a stage stack. */
  | { kind: 'undock'; part: string };

export type TimedStageAction = StageAction & { delay?: number };


/**
 * Outer mould line and openings of a crew capsule, shared by the simulation part (bounds, seats, hatch),
 * the exterior model (which cuts the openings) and the cockpit interior (which frames them). ONE file per
 * capsule under data/defs/visuals/shared/, owned by the lead; nobody else restates these numbers.
 * All coordinates are in the capsule part frame (+Y nose, +X starboard, +Z dorsal), metres.
 * Azimuth is measured about +Y from +Z (dorsal) toward +X (starboard), degrees.
 */
export interface CapsuleMouldLineDef {
  /** Lathe profile of the outer surface about the Y axis as [radius, y] pairs, from the shield apex upward. */
  profile: [number, number][];
  heatShield: { maxDiameter: number; maxDiameterY: number; apexY: number; radiusOfCurvature: number; shoulderRadius: number };
  /** Half-angle of the conical back shell from the Y axis, degrees, and its y range. */
  cone: { halfAngleDeg: number; yBottom: number; yTop: number; radiusTop: number };
  apexTunnel: { radius: number; yBottom: number; yTop: number };
  /** Pressure-wall + insulation thickness measured normal to the mould line, and the cabin floor height. */
  wallThickness: number;
  cabinFloorY: number;
  /** Openings on the cone: centre given by azimuth and y on the mould line; width is tangential, height along the slope. */
  windows: { id: string; azimuthDeg: number; y: number; shape: 'rect' | 'round'; width: number; height: number; cornerRadius: number }[];
  hatch: { azimuthDeg: number; y: number; width: number; height: number; cornerRadius: number; window: { radius: number } };
  /** Eye points of the seats; must equal the seats of the capsule's `command` module. */
  seats: { id: string; pos: Vec3Tuple; lookDir: Vec3Tuple; upDir: Vec3Tuple }[];
}

/** Render/audio-facing description of a part. Owned by the vehicle model team; null until authored. */
export interface PartVisualDef {
  /** Procedural mesh generator id registered in src/render/vehicle. */
  generator: string;
  params: Record<string, number | string | boolean>;
  /** Reentry shock-layer proxy: nose radius and bluntness seen by the plasma effect. */
  reentryShape?: { noseRadius: number; baseRadius: number; length: number };
}

/** A convex collision piece of a part, in the part frame (v2). */
export type CollisionShapeDef =
  | { kind: 'cylinder'; radius: number; yMin: number; yMax: number }
  /** A cone frustum about the Y axis (capsule side wall, engine bell). */
  | { kind: 'frustum'; r0: number; y0: number; r1: number; y1: number }
  /** A swept sphere between two points (struts, legs, booms). */
  | { kind: 'capsule'; a: Vec3Tuple; b: Vec3Tuple; radius: number }
  | { kind: 'box'; centre: Vec3Tuple; size: Vec3Tuple; rotationDeg?: Vec3Tuple }
  /** Convex hull of at most 32 points. */
  | { kind: 'hull'; points: Vec3Tuple[] }
  /** A hollow ring about the Y axis, expanded into `segments` wedges (interstages, adapters). */
  | { kind: 'shell'; rInner: number; rOuter: number; yMin: number; yMax: number; segments: number };

export interface PartDef {
  id: PartDefId;
  name: string;
  /** What sort of part it is, for lists and for the drawing's defaults. A whole vehicle of one part is 'vehicle'. */
  category: 'command' | 'tank' | 'engine' | 'structural' | 'decoupler' | 'aero' | 'utility' | 'legs' | 'chute' | 'dock' | 'habitat' | 'vehicle';
  dryMass: number;
  comOffset: Vec3Tuple;
  inertiaShape: { kind: 'solidCylinder' | 'shellCylinder' | 'cone' | 'sphere' | 'box'; r?: number; h?: number; size?: Vec3Tuple } | TensorInertia;
  /** Overall envelope used for default probes, culling and LOD: cylinder radius and y-extent in the part frame. */
  bounds: { radius: number; yMin: number; yMax: number };
  /**
   * Attach nodes. `size` is the interface diameter, m. v2: `kind` (default 'stack'; 'mount' = an engine or
   * utility mount inside a parent; 'dock' = the mating face of a docking port) and `rollStepDeg` (builder
   * snapping; 0 or absent = free).
   */
  attachNodes: { id: string; pos: Vec3Tuple; dir: Vec3Tuple; size: number; kind?: 'stack' | 'mount' | 'dock'; rollStepDeg?: number }[];
  /**
   * v2: radial attachment. `attachable`: this part may sit on another part's skin, touching it at `pos` with
   * outward direction `dir` (part frame); `accepts`: other parts may sit on this part's skin.
   */
  surfaceAttach?: { attachable: boolean; pos: Vec3Tuple; dir: Vec3Tuple; accepts: boolean };
  /** v2: builder hint only (how many radial copies make sense; whether a mirrored pair does). */
  symmetry?: { maxRadial: number; mirror: boolean };
  /** v2: authored collision pieces, only where the `bounds` cylinder is badly wrong. Absent = derived from `bounds` (and from the legs and fairing data) as the clearance query does. */
  collision?: CollisionShapeDef[];
  /** v2: propellant may flow through this part between its neighbours. Absent = true; false on decouplers and docking ports. */
  crossfeed?: boolean;
  /** v2: the speed (m/s) at which the part meets another vessel above which the contact destroys it: its own vessel's change of velocity in an inelastic meeting, |v_rel| x m_other / (m_own + m_other), |v_rel| the whole relative speed of the two contact points. Absent = the lowest `crashTolerance` of its contact points; a part with neither takes the rules' `contact.defaultCrashTolerance`. */
  crashTolerance?: number;
  /** How deep the part crushes in stopping itself at its crash tolerance, m: the deeper, the gentler it stops what it meets and what it carries. Absent = a fortieth of its size. */
  crushDepth?: number;
  /** Tanks. v2: `transferable` (absent = true) is false for resources that cannot be pumped (ablator, solid propellant). */
  resources?: { resource: ResourceId; capacity: number; tankBottomY: number; tankHeight: number; transferable?: boolean }[];
  aero?: AeroElementDef[];
  thermal: { surfaces: ThermalSurfaceDef[] };
  contactPoints?: ContactPointDef[];
  buoyancy?: { pos: Vec3Tuple; radius: number }[];
  /**
   * Strength of the joint to the parent: `maxAccelG` in g; `maxQAlpha` = dynamic pressure x the angle of the
   * wind to the stack, from its nose or its tail, that the joint survives, in Pa rad (the launch stack's weakest
   * joint carries about 3 500: 6 deg at 33 kPa).
   */
  joint: { maxAccelG: number; maxQAlpha?: number };
  modules: ModuleDef[];
  visual: PartVisualDef | null;
  /** Its shape as people, wheels, doors and the drawing know it: solids, floors, rooms, seats, joints. Absent = nothing of it can be entered or stood on. */
  form?: FormDef | null;
  /** How it is drawn and heard, over the form. Absent = `visual`. */
  look?: LookDef | null;
  /** How its zones take blows. Absent = one zone from `crashTolerance`. */
  zones?: ImpactZoneDef[];
}

// ---------------------------------------------------------------------------------------------- vehicles

export interface VehiclePartPlacement {
  /**
   * Instance id, unique within the vehicle (referenced by stage actions). It may contain none of '/', '~'
   * and '.': '/' is the separator of the part key `craftId/instanceId`, '~' that of derived vessel ids and
   * '.' that of the id of a craft that left another as a piece (contracts/sim.ts, "Ids"). The same holds for
   * a vehicle id and for the prefixed ids of a sub-assembly (`VehicleUseDef.prefix`); the loader refuses
   * an id that contains one.
   */
  id: string;
  def: PartDefId;
  parent: string | null;
  /** Attach node on the parent and on this part that are mated. */
  parentNode?: string;
  node?: string;
  /** Explicit placement for radial parts, in the parent part frame. */
  position?: Vec3Tuple;
  rotationDeg?: Vec3Tuple;
  /** Initial resource amounts in kg (default: full). */
  resources?: Record<ResourceId, number>;
  /** Propellant-flow group (parts between the same decoupler boundaries). */
  stageGroup: string;
  /** v2: builder metadata only (each instance is still listed with its own pose). */
  symmetry?: { group: string; index: number; count: number; mode: 'radial' | 'mirror' };
}

/** A sub-assembly include of a vehicle (v2), flattened into `parts` / `stages` by the loader. */
export interface VehicleUseDef {
  /** Id of data/defs/assemblies/<id>.json. */
  assembly: string;
  /** Instance ids of its parts become '<prefix>-<id>'. */
  prefix: string;
  /** Where the assembly's root part attaches (instance id after prefixing, or null for the vehicle's root). */
  parent: string | null;
  parentNode?: string;
  node?: string;
  /** Per-part load overrides (off-loaded tanks), kg: prefixed instance id -> resource id -> kg. */
  resources?: Record<string, Record<ResourceId, number>>;
}

/**
 * A launcher or spacecraft sub-assembly (v2; data/defs/assemblies/<id>.json): the same fields as a vehicle.
 * The loader concatenates the stage stacks in the order of `VehicleDef.uses` (launcher first), prefixes
 * ids, checks uniqueness and hands the simulation an ordinary flat VehicleDef.
 */
export interface AssemblyDef {
  id: string;
  name: string;
  parts: VehiclePartPlacement[];
  stageGroups: { id: string; label: string }[];
  stages: { label: string; icon: string; actions: TimedStageAction[] }[];
  abort: TimedStageAction[];
  actionGroups: Record<string, StageAction[]>;
}

/**
 * What a vehicle is, for every rule that treats vehicles differently (pads, retention, quotas): 'launcher' stands on a
 * launch pad and flies from it; 'spacecraft' lives in space or on another world and is brought there; 'structure' is
 * built to stay (a station, a module, a habitat); the others move over ground, water and air.
 */
export type VehicleKind = 'launcher' | 'spacecraft' | 'aircraft' | 'ground' | 'sea' | 'structure';

export interface VehicleDef {
  id: VehicleId;
  name: string;
  /** PRESENTATION AND RULES: outside the simulation projection of a vehicle, as the cameras are. */
  kind: VehicleKind;
  /**
   * The flat part graph: the only thing the simulation reads. Two docking ports may be mated in the file
   * (`node` and `parentNode` both of kind 'dock'): the assembler records that joint as a dock link, so the
   * craft can undock it in flight.
   */
  parts: VehiclePartPlacement[];
  /** v2: sub-assemblies, flattened into `parts`, `stageGroups` and `stages` by the loader. */
  uses?: VehicleUseDef[];
  /** v2: what a pad needs to know: the class, the umbilical heights (y in the root part frame, m, with the stack radius there) and the crew arm. */
  padInterface?: { class: PadClass; umbilicals: { y: number; radius: number }[]; crewArm?: { y: number; reach: number } };
  stageGroups: { id: string; label: string }[];
  /** The stage stack, fired in order by the player (index 0 first). */
  stages: { label: string; icon: string; actions: TimedStageAction[] }[];
  abort: TimedStageAction[];
  actionGroups: Record<string, StageAction[]>;
  crew: { seat: string; name: string }[];
  cameras: {
    /**
     * Instance id of the command part and seat id the cockpit camera sits in: an authoring convenience
     * that the snapshot resolves per craft (`CraftSnapshot.cockpit`), which is what consumers read. Optional:
     * an uncrewed vehicle has none. PRESENTATION: it is outside the simulation projection of a vehicle
     * (src/core/defs/simProjection.ts), so it is neither in a vehicle reference nor in the state hash, and
     * may change without touching a save.
     */
    cockpit?: { part: string; seat: string };
    chase: { defaultDistance: number; minDistance: number; maxDistance: number };
  };
  /**
   * Cockpit interior layout id (src/render/cockpit registry); null = vehicle has no cockpit view. v2: an
   * authoring convenience copied onto the command part (`command.cockpit`), which is what consumers read.
   */
  cockpit: string | null;
  /** Class name that a plan's slot and a carrier's bay compare. */
  slotClass?: string;
  /** Measured numbers a law or a plan needs, by name: approach speed, turn diameter, stall. Written by the vehicle trials. */
  handling?: Record<string, number>;
  /** Places for loads: the port part that holds one, and what fits. */
  bays?: {
    id: string;
    port: string;
    join: 'latch' | 'mated';
    /** `box`: in the axes of this vehicle, from the face that holds. All three count the load with everything it carries itself. */
    takes: { slotClass: string[] | null; maxKg: number; box: { min: Vec3Tuple; max: Vec3Tuple } };
  }[];
  /** Who may use, take and change one of these. Absent = the default of its kind (DEFAULT_ACCESS, ./things.ts). */
  access?: Access;
}

// --------------------------------------------------------------------------------------------- scenarios

export type ScenarioStart =
  | { kind: 'pad' }
  | { kind: 'orbit'; bodyId: BodyId; periapsisAltitude: number; apoapsisAltitude: number; inclinationDeg: number; lanDeg: number; argPeDeg: number; trueAnomalyDeg: number }
  | { kind: 'landed'; bodyId: BodyId; latDeg: number; lonDeg: number }
  | { kind: 'state'; bodyId: BodyId; r: Vec3Tuple; v: Vec3Tuple; attitude?: 'prograde' | 'retrograde' | 'radialOut' }
  /**
   * THE SCENARIO ENTERS NO CRAFT (lead decision of 2026-12-03): a universe with nobody in it at `startUt`, the
   * clock running: nobody is seated, every pad of its sites is free. It is what a menu holds for its life, and
   * a craft comes into it by `UniverseCommands.spawn` (with its objectives, when the request names a
   * `mission`). Such a scenario has no craft to describe: `stagesAlreadyFired` is 0, `resources` is absent and
   * `milestones` is empty (the loader checks all three); `vehicle` and `pad` are still named and nothing is
   * assembled of them; `site` is the site whose pads the session watches until it is told otherwise.
   */
  | { kind: 'none' };

/**
 * Generic, mission-independent milestone triggers. The simulation evaluates them against the ACTIVE vessel
 * with one generic evaluator; it has no knowledge of any particular mission. A new mission is a scenario
 * file listing rules; a new kind of trigger is a new member here plus its evaluator.
 */
export type MilestoneTrigger =
  /** The vessel leaves the 'prelaunch' situation (launch clamps released). */
  | { kind: 'liftoff' }
  /** Dynamic pressure has passed its maximum during the first ascent (recorded with the peak value). */
  | { kind: 'maxQ' }
  /** Stage-stack entry `stageIndex` (0-based) has fired. */
  | { kind: 'stageFired'; stageIndex: number }
  /** Engines off, on rails or coasting, in a closed orbit about `bodyId` within the given bounds. */
  | { kind: 'orbit'; bodyId: BodyId; minPeriapsisAltitude: number; maxApoapsisAltitude?: number; maxEccentricity?: number }
  /** Engines off and the node-free predicted trajectory enters the SOI of `bodyId`. */
  | { kind: 'encounterPredicted'; bodyId: BodyId }
  | { kind: 'soiEnter'; bodyId: BodyId }
  | { kind: 'soiExit'; bodyId: BodyId }
  /** At rest on `bodyId` (landed or splashed) for `settleTime` seconds after first contact. */
  | { kind: 'touchdown'; bodyId: BodyId; surface: 'land' | 'water' | 'any'; settleTime: number }
  /** Was landed on `bodyId` and has climbed above `minAltitude` radar altitude under thrust. */
  | { kind: 'liftoffFromSurface'; bodyId: BodyId; minAltitude: number }
  /** Engines off and the predicted trajectory has a vacuum periapsis about `bodyId` within the band. */
  | { kind: 'predictedPeriapsis'; bodyId: BodyId; minAltitude: number; maxAltitude: number }
  /** Altitude above the reference radius of `bodyId` crossed in the given direction. */
  | { kind: 'altitudeCrossing'; bodyId: BodyId; altitude: number; direction: 'ascending' | 'descending' }
  | { kind: 'chuteDeployed'; mode: 'drogue' | 'main' };

export interface MilestoneRuleDef {
  /** Free-form id recorded in MilestoneRecord.id, unique within the scenario. */
  id: string;
  /**
   * What the HUD announces when the milestone is reached, in the scenario author's words ("TLI complete");
   * absent = worded from the trigger and the definitions' names. Non-empty when present.
   */
  title?: string;
  trigger: MilestoneTrigger;
  /** Ids that must already be recorded before this rule is armed (default: none). Each rule fires once. */
  after?: string[];
}

/**
 * A scenario places a vehicle in the world. Only `start.kind === 'pad'` with `stagesAlreadyFired === 0`
 * is a valid basis for the mission acceptance run; the other start kinds exist for training scenarios,
 * labs and visual QA and are reported in SimSnapshot.scenario so tests can tell them apart.
 *
 * v2: a scenario is a SPAWN RECIPE (vehicle, site and pad, start kind, stages already
 * fired) plus an OPTIONAL list of objectives (`milestones`), attached to one craft and evaluated by the
 * universe's milestone observer. A local scenario also fixes the local universe's epoch (`startUt`). No
 * vehicle is tied to a mission.
 */
export interface ScenarioDef {
  id: ScenarioId;
  name: string;
  vehicle: VehicleId;
  site: SiteId;
  /** v2: id of the pad of `site` the vehicle starts on (`PadDef.id`). Absent = the site's first pad. */
  pad?: string;
  /** Seconds since J2000.0. v2: on the tick grid (a whole number of 1/120 s) from MIGRATION_V2 step 3.1. */
  startUt: number;
  start: ScenarioStart;
  /** Number of stage-stack entries considered already fired (their dropped parts are not spawned). */
  stagesAlreadyFired: number;
  /**
   * Resource amounts at the start, kg: part instance id (VehicleDef.parts[].id) -> resource id -> kg.
   * Overrides the vehicle's own amounts (VehiclePartPlacement.resources, default full) for the parts and
   * resources listed; everything not listed keeps the vehicle's amount. Entries for parts that
   * `stagesAlreadyFired` has already dropped are ignored. The loader checks that every part is one of the
   * scenario's vehicle, that it holds the resource, and that 0 <= kg <= capacity.
   */
  resources?: Record<string, Record<ResourceId, number>>;
  target: BodyId | null;
  /** Landing target: becomes the SurfaceTarget of kind 'landing' (HUD, map, landingTarget readout). */
  suggestedLanding: { bodyId: BodyId; latDeg: number; lonDeg: number; name: string } | null;
  /** Milestone rules, evaluated generically by the simulation (may be empty). */
  milestones: MilestoneRuleDef[];
}

// ----------------------------------------------------------------------------------------------- library

/** Everything under data/defs, loaded and cross-validated. Keys are ids. */
export interface DefLibrary {
  bodies: Record<BodyId, BodyDef>;
  /** Id of the root body (the one with parent === null and gravityRole === 'attractor'). */
  rootBodyId: BodyId;
  sites: Record<SiteId, LaunchSiteDef>;
  resources: Record<ResourceId, ResourceDef>;
  surfaces: SurfaceLibrary;
  parts: Record<PartDefId, PartDef>;
  vehicles: Record<VehicleId, VehicleDef>;
  /** v2: sub-assemblies by id (data/defs/assemblies). Optional until the loader fills it (wave 4, with `VehicleDef.uses`); absent = none. */
  assemblies?: Record<string, AssemblyDef>;
  /**
   * v2: rules documents by id (data/defs/rules: 'default', 'staging', 'local'), each COMPLETE: a file is
   * stored as overrides of the default document and the loader holds the default with the file's values over
   * it (contracts/net.ts, `UniverseRules`). Optional until the loader fills it;
   * absent = none.
   */
  rules?: Record<string, UniverseRules>;
  /**
   * What hands can do at a station, how keys, pad and thumbs do it, what people wear and hold. Absent = none. Read a scheme with
   * `schemeOf` (src/core/defs/controls.ts): here it is without what all schemes share.
   */
  controls?: Record<string, ControlProfile>;
  schemes?: Record<string, ControlScheme>;
  gear?: Record<string, GearDef>;
  scenarios: Record<ScenarioId, ScenarioDef>;
  /** Layouts of towns and stations by id (data/defs/plans). Absent = none. */
  plans?: Record<string, TownPlan>;
  /** Ships on their routes, vehicles on their stands, places to begin. Absent = none. */
  world?: WorldDefs;
  /**
   * Every JSON file under the section directories `audio/` and `visuals/` (with $refs resolved), keyed by
   * its path relative to data/defs without the extension, e.g. 'audio/engines', 'visuals/plumes',
   * 'visuals/cockpits/kestrel', 'visuals/shared/kestrel-mouldline'. This is how presentation packages get
   * their own data: read with getSection()/listSections() from src/core/defs/loader.ts and validate there.
   * Nobody fetches /defs/... on their own.
   */
  sections: Record<string, unknown>;
  /** What things are drawn with (data/defs/render/materials). Pictures only: a page and a server may differ in it. Absent = no table yet. */
  materials?: MaterialLibrary;
}

export interface MaterialLibrary {
  materials: Record<string, MaterialDef>;
  /** Colours an owner may give a thing of theirs. */
  paints: Record<string, PaintDef>;
}

/** A surface as the eye knows it. Colours are linear. Maps are names of files of public/assets/vehicle. */
export interface MaterialDef {
  id: string;
  color: Vec3Tuple;
  metallic: number;
  roughness: number;
  /** Metres one map covers, u and v; 0 = the mesh gives the map's own coordinates. */
  tile?: [number, number];
  /** Colour, normal, shade-roughness-metal, glow. */
  tex?: { a?: string; n?: string; o?: string; e?: string };
  clearcoat?: number;
  clearcoatRoughness?: number;
  anisotropy?: number;
  emissive?: Vec3Tuple;
  doubleSided?: boolean;
  shading?: MaterialIdName;
  /** Texels whose alpha is under this are open. */
  alphaCutoff?: number;
  /** Layer of the small renderer's arrays of colour maps and of normal maps; -1 = none. */
  lite: [map: number, normal: number];
}

export interface PaintDef {
  id: string;
  name: string;
  color: Vec3Tuple;
}

/**
 * Warp table shared by sim, UI and pilot. Indices 0..3 are physics warp; 4.. are rails warp (nine levels).
 *
 * The two levels of decision 40, 1,000,000x and 10,000,000x, are in.1c
 * (2026-11-24). They were made together with the body system's default of the limits (a body states one
 * `warpAltitudeLimits` entry per rails level, fewer, or none; the shipped bodies state seven), never alone.
 * Code uses RAILS_WARP_LEVEL_COUNT and `WARP_LEVELS.length`, never a literal count.
 */
export const WARP_LEVELS = [1, 2, 3, 4, 5, 10, 50, 100, 1000, 10000, 100000, 1e6, 1e7] as const;
export const MAX_PHYSICS_WARP_INDEX = 3;
/** Number of rails warp levels (entries of an attractor's `warpAltitudeLimits`). */
export const RAILS_WARP_LEVEL_COUNT = WARP_LEVELS.length - MAX_PHYSICS_WARP_INDEX - 1;
/** Fixed physics step, seconds. */
export const PHYSICS_DT = 1 / 120;

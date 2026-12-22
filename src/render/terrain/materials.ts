/**
 * Detail material sets (public/assets/terrain/{set}/set.json + texture layers), the per-body material
 * uniform built from the set and the surface tunables, and the periodic noise volume of the orbital detail.
 */
import type { SurfaceRenderDef } from '@/core/contracts/defs';
import type { RenderContext } from '@/core/contracts/render';
import { COVERAGE_BLEND_TILES, LANDCOVER_CLASS, type TileLayerManifest } from '@/core/contracts/terrain';
import { CUBE_FACES, dirToFaceSt, latLonToDir, type FaceId } from '@/core/geo/cubeSphere';
import { DEG, hash4, hashToUnit, type Vec3 } from '@/core/math';
import { coreOf, mipCount } from '@/render/core';
import type { CoverDef } from './cover';
import { DETAIL_SCALES, MATERIAL_UNIFORM_FLOATS, MAX_CLASSES, MAX_MATERIALS, MAX_REGIONS, NOISE_GRADIENT_RANGE, NOISE_PERIOD, REGION_TABLE_VEC4S } from './shaders/surface';
import { MAX_SITES, MAX_SITE_SHAPES, packSiteShapes, type SitePlan } from './sitePlan';
import { IMAGE_DECODE_OPTIONS } from './workerProtocol';

/** One texture layer of a material: its content at one detail scale. */
export interface MaterialLayerManifest {
  /** RGBA image: rgb = sRGB albedo, a = height (0..1 over `reliefM`). */
  albedoHeight: string;
  /** RGBA image: rg = tangent-space normal xy (0.5 = flat; true slopes at the layer's ground size), b = perceptual roughness, a = ambient occlusion. */
  normalRoughAo: string;
  /** Mean linear albedo of the albedo image as decoded (the imagery is multiplied by albedo / mean). */
  meanAlbedo: [number, number, number];
  meanRoughness: number;
  /** Height range of the height channel, m. */
  reliefM: number;
  /** Mean of the height channel, 0..1 (heights are measured from it). */
  meanHeight: number;
}

/** public/assets/terrain/{set}/set.json (written by tools/terrain/gen_materials.py). */
export interface MaterialSetManifest {
  formatVersion: 2;
  id: string;
  /** Edge of the near layers and of the mid / far / aerial layers, texels. */
  nearSize: number;
  wideSize: number;
  /** Ground size the near, mid, far and aerial layers were made for, m (the tunables detailScale0M..3M tile them). */
  scalesM: [number, number, number, number];
  materials: {
    id: string;
    /** Near, mid, far and aerial layer: different content, each of the sizes its scale shows. */
    layers: [MaterialLayerManifest, MaterialLayerManifest, MaterialLayerManifest, MaterialLayerManifest];
  }[];
  /** Material weights per land-cover class name (keys of LANDCOVER_CLASS); "unknown" is the default row. */
  classWeights: Record<string, Record<string, number>>;
  /** Per class: orbital albedo amplitude, orbital relief amplitude (slope per unit noise gradient). */
  classOrbital: Record<string, [number, number]>;
  /**
   * Per class (default [1, 0]): what the class looks like from where the canopy over its ground is no longer
   * drawn (beyond the ground cover's range), relative to the ground itself: brightness, and how far the
   * colour goes to leaf green. A forest from the air is its crowns, darker and greener than the grass under them.
   */
  classTone: Record<string, [number, number]>;
  /** Weight added per unit of the bake's material channel (rockiness on Earth, crater freshness on the Moon). */
  channelGain: Record<string, number>;
  /** Weight added on steep ground. */
  slopeGain: Record<string, number>;
  /** Weight added per unit of macro noise (-1..1). */
  noiseGain: Record<string, number>;
  /**
   * Weight added by the colour of the imagery: per unit of darkness (1 = black, 0 = albedo 0.12 or more), of
   * saturation (0 below 0.25, 1 above 0.6 of (max - min) / max) and of greenness ((g - max(r, b)) / max).
   */
  albedoGain: Record<string, [number, number, number]>;
  /**
   * The hexagon pattern that hides the repetition blends three copies of a layer; a copy's weight is
   * multiplied by 2^(hexBlend[0] x height above the layer's mean) and 2^(hexBlend[1] x depth below it)
   * (heights 0..1). [6, -6]: the higher surface wins (stones stay whole, gaps give way); [8, 8]: whatever
   * stands out from the mean wins (stones and pits stay whole).
   */
  hexBlend: [number, number];
  /**
   * Share (0..1) of the relief of the far and aerial layers that the terrain's own normal map replaces once
   * it resolves their sizes: 1 where the layers hold what the height function also holds (craters), near 0
   * where they hold what it does not (bushes, tussocks).
   */
  terrainRelief: number;
  /** Weight added on low, level ground at the water's edge (beaches). */
  shoreGain: Record<string, number>;
  /**
   * Roughness factor of what stands above a layer's mean height, per material (default 1): the crests of
   * ropy lava are glassy, the hollows between them are not.
   */
  gloss: Record<string, number>;
  /** Share of a material's colour variation kept where the ground takes its albedo (default 1): rock is grey, growth is not. */
  chroma: Record<string, number>;
  /**
   * Albedo the ground takes where a material covers it and the imagery is calibrated (linear rgb), per
   * material; default: the mean of its near layer. Lets a set state what its ground is (olive, dry grass)
   * where the photographs its layers were made from are not (a watered lawn).
   */
  anchorAlbedo: Record<string, [number, number, number]>;
  /**
   * How far above its albedo the brightness of the imagery may lift the ground of a material (default 1.1):
   * rock is as dark as it is wherever the mosaic is pale; dry grass and soil vary.
   */
  toneMax: Record<string, number>;
  /** Material of launch-pad aprons, or null. */
  apronMaterial: string | null;
  /** Material whose layers the compacted gravel of a launch site carries (with the body's gravel albedo), or null. */
  gravelMaterial: string | null;
  /** Material whose near layer the rock meshes carry. */
  rockMaterial: string;
  /** What stands up from the ground by land-cover class (cover.ts), or null for bare ground. */
  cover: CoverDef | null;
  /**
   * The ground of other places made of the same texture layers (at most one table: the uniform holds one): the
   * region of the body's imagery that holds the point (latDeg, lonDeg) takes its weights, albedos and
   * calibration from its table instead of the set's (by the share of the region's feather). Absent: none.
   */
  regions?: MaterialRegionTable[];
}

/**
 * A region's own material table (set.json `regions`): what ITS land-cover classes, slopes, shores and imagery
 * make of the set's materials. Every record names materials of the set; a material a record leaves out has the
 * set's value (albedo, chroma, toneMax, gloss) or no weight (gains, class weights).
 */
export interface MaterialRegionTable {
  id: string;
  /** A point inside the region (one of the imagery's regional rectangles: `materialRegions`). */
  latDeg: number;
  lonDeg: number;
  /**
   * The region's imagery, as the set's surface parameters state the body's: the share of its saturation kept,
   * its usual land luminance (the tone factor is (luminance / refLuminance)^contrast), the share of the
   * material's own hue where a pixel is a few metres (anchorNear) and tens of metres (anchorFar).
   */
  imagery: { saturation: number; refLuminance: number; contrast: number; anchorNear: number; anchorFar: number };
  /** Width of the transition between two land-cover classes, m (0 = the set's boundary rule). */
  classBandM: number;
  classWeights: Record<string, Record<string, number>>;
  classOrbital: Record<string, [number, number]>;
  classTone: Record<string, [number, number]>;
  channelGain: Record<string, number>;
  slopeGain: Record<string, number>;
  noiseGain: Record<string, number>;
  albedoGain: Record<string, [number, number, number]>;
  shoreGain: Record<string, number>;
  anchorAlbedo: Record<string, [number, number, number]>;
  chroma: Record<string, number>;
  toneMax: Record<string, number>;
  gloss: Record<string, number>;
  /** Cover kinds (of the set's `cover.kinds`) per class there, as `cover.classDensity` (cover.ts). */
  coverDensity: Record<string, Record<string, number>>;
  /** Albedo of a launch site's compacted gravel there (linear rgb; the body's is `gravelAlbedo*` of the surface parameters). */
  gravelAlbedo: [number, number, number];
}

/** Required numeric tunables of render/*.surface.json `params` (every key must be present). */
export const SURFACE_PARAM_KEYS = [
  'detailFadeDistanceM',
  'detailScale0M',
  'detailScale1M',
  'detailScale2M',
  'detailScale3M',
  'detailAlbedoStrength',
  'detailNormalStrength',
  'detailHeightContrast',
  'detailAoStrength',
  'detailChroma',
  'macroNoiseWavelengthM',
  'baseRoughness',
  'toksvigGain',
  'orbitalWavelengthM',
  'orbitalOctaves',
  'orbitalAlbedoStrength',
  'orbitalReliefStrength',
  'slopeLo',
  'slopeHi',
  'freshAlbedoBoost',
  'nightLuminance',
  'nightOnCos',
  'nightOffCos',
  'nightTintR',
  'nightTintG',
  'nightTintB',
  'nightMinMip',
  'nightClusterM',
  'nightClusterStrength',
  'deepWaterSrgbR',
  'deepWaterSrgbG',
  'deepWaterSrgbB',
  'deepWaterDepthM',
  'apronRadiusM',
  'apronMarginM',
  'apronJointM',
  'apronShoulderM',
  'gravelAlbedoR',
  'gravelAlbedoG',
  'gravelAlbedoB',
  'imageryCalibrationLevel',
  'imagerySaturation',
  'imagerySaturationGlobal',
  'classBandM',
  'imageryRefLuminance',
  'imageryContrast',
  'anchorNear',
  'anchorFar',
  'reliefShadow',
  'reliefShadowTaps',
  'reliefShadowFar',
  'slabDetailScales',
  'shoreReachM',
  'lakeDepthM',
  'shoreWetnessHeightM',
  'rockRangeM',
  'rockMinPixels',
  'rockMinRadiusM',
  'rockAlbedoScale',
  'rockRoughness',
] as const;
export type SurfaceParamKey = (typeof SURFACE_PARAM_KEYS)[number];
export type SurfaceParams = Record<SurfaceParamKey, number>;

export function readSurfaceParams(bodyId: string, surface: SurfaceRenderDef): SurfaceParams {
  const out = {} as SurfaceParams;
  for (const key of SURFACE_PARAM_KEYS) {
    const v = surface.params[key];
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`body "${bodyId}": render surface params lack "${key}" (data/defs/render/*.surface.json)`);
    out[key] = v;
  }
  return out;
}

export interface MaterialSet {
  manifest: MaterialSetManifest;
  /** Near layers (layer = material): rgba8unorm-srgb albedo + height, rgba8unorm normal xy + roughness + AO. */
  nearA: GPUTexture;
  nearB: GPUTexture;
  /** Mid, far and aerial layers (layer = 3 x material + scale - 1). */
  wideA: GPUTexture;
  wideB: GPUTexture;
  viewNearA: GPUTextureView;
  viewNearB: GPUTextureView;
  viewWideA: GPUTextureView;
  viewWideB: GPUTextureView;
  index: Map<string, number>;
  /** Bytes of the four arrays with their mip chains. */
  bytes: number;
  /**
   * THE LAYERS ARRIVE BY SCALE, COARSE FIRST, WHEN THEY ARE ASKED FOR (`loadMaterialSet` reads `set.json` alone).
   * `scalesIn` = how many of the detail scales are in the textures, counted from the coarsest (0 = none: the
   * arrays are there and empty; 1 = the aerial layers; .. DETAIL_SCALES = all, the near layers last).
   * `scalesAsked` = how many were asked for. A scale is in when every one of its layers is in its array and
   * the array's mips are made; the arrays and their views are the same objects throughout.
   */
  readonly scalesIn: number;
  readonly scalesAsked: number;
  /** Ask for the `count` coarsest scales (no effect for a count already asked for). Their files are read at once, coarse first. */
  request(count: number): void;
  /**
   * Once a frame: put layers that are decoded and waiting into their arrays, at most `maxLayers` of them
   * (a 1024 x 1024 copy is main-thread time: a scale goes in over the frames it has layers), coarse first.
   * True while a scale that was asked for is not in.
   */
  pump(maxLayers: number): boolean;
  /** The first failure of a read or a decode, or null: a set with one stays short of what was asked for. */
  readonly failure: string | null;
  /** Bytes read so far (set.json and layers), and files. */
  readonly read: { files: number; bytes: number };
}

/**
 * How many of a body's detail scales (counted from the coarsest) the view of a camera can show, and how many
 * to ask for ahead of that. A scale is drawn where one of its repeats spans more than 8 pixels and no further
 * than `detailFadeDistanceM` (terrainDetail in shaders/surface.ts: `smoothstep(8, 24, period / footprint)`,
 * `dist < fadeEnd`), so nothing of it is on screen while the nearest ground is further than
 *   reach(scale) = min(detailFadeDistanceM, detailScale / (8 x pixelAngle)).
 * `nearest` = a lower bound of the distance from the camera to the body's ground, m (the camera's height over
 * the top of the body's elevation range); `pixelAngle` = 2 tan(fovY / 2) / render height, the angle of a
 * pixel. `groundReachM` = distances within which something else needs a scale: [the mid layers, the far ones
 * (the ground cover's leaf atlas goes with them), ... ] by scale index, 0 where nothing does (the rock field
 * carries the near layers at any size on screen: its range stands for scale 0).
 * `asked` looks ASK_AHEAD times as far, so that a scale is in before the camera can see it.
 */
export function materialScalesFor(nearest: number, pixelAngle: number, p: Pick<SurfaceParams, 'detailFadeDistanceM' | 'detailScale0M' | 'detailScale1M' | 'detailScale2M' | 'detailScale3M'>, groundReachM: readonly number[] = []): { needed: number; asked: number } {
  const periods = [p.detailScale0M, p.detailScale1M, p.detailScale2M, p.detailScale3M];
  let needed = 0;
  let asked = 0;
  for (let s = 0; s < DETAIL_SCALES; s++) {
    const reach = Math.max(Math.min(p.detailFadeDistanceM, periods[s]! / (8 * pixelAngle)), groundReachM[s] ?? 0);
    // Counted from the coarsest: a finer scale that is needed takes every coarser one with it.
    if (nearest < reach) needed = Math.max(needed, DETAIL_SCALES - s);
    if (nearest < ASK_AHEAD * reach) asked = Math.max(asked, DETAIL_SCALES - s);
  }
  return { needed, asked };
}

/** A scale is asked for when the camera is within this many times the distance at which it begins to show. */
export const ASK_AHEAD = 1.5;

/** The file set of the packs that holds the material sets, as `terrain/<set id>/<file>` (deploy/pack-sets.json: `assets`). */
export const ASSETS_FILE_SET = 'assets';

/**
 * The bytes of one file of a material set (`set.json`, a layer's image), by its name inside the set's directory.
 * `packMaterialFiles` reads the pack reader's file set; without one the set is read from the client build's
 * plain files under `RenderContext.assetsUrl`.
 *
 * THE FEATURE READS THE CLIENT BUILD'S FILES (it passes no `files`), and that is the delivery a material set
 * should have: a set is made WITH the program - `set.json` carries what
 * the shader's uniforms read, and a set of another day draws another ground or does not load - so it must be of
 * the build, which only the build's own files are by construction. The packs' `assets` set of 2026-11-12 shows
 * it: 54 of its 143 terrain and vehicle files differ from today's and ten of today's are not in it. The pack
 * path is here for a pack list that is made per build.
 */
export type MaterialFiles = (setId: string, file: string) => Promise<Uint8Array>;

/** A material set's files from the file set `assets` of a pack reader (the page's one reader: a tile source on packs). */
export function packMaterialFiles(source: { file(set: string, relPath: string): Promise<Uint8Array> }): MaterialFiles {
  return (setId, file) => source.file(ASSETS_FILE_SET, `terrain/${setId}/${file}`);
}

/**
 * A material set from its `set.json` ALONE: the manifest (what the material uniform, the rock field and the
 * ground cover read) and the four texture arrays, empty. The layers, 29 MB over the two sets of the game, are
 * read when a view needs them (`MaterialSet.request`, `materialScalesFor`): from orbit no detail scale is on
 * screen and the picture is the same without them.
 */
export async function loadMaterialSet(ctx: RenderContext, setId: string, files?: MaterialFiles): Promise<MaterialSet> {
  const base = `${ctx.assetsUrl}/terrain/${setId}`;
  const counted = { files: 0, bytes: 0 };
  const read = async (file: string): Promise<Uint8Array> => {
    let bytes: Uint8Array;
    if (files) bytes = await files(setId, file);
    else {
      const r = await fetch(`${base}/${file}`);
      if (!r.ok) throw new Error(`terrain material set "${setId}": ${file} HTTP ${r.status}`);
      bytes = new Uint8Array(await r.arrayBuffer());
    }
    counted.files++;
    counted.bytes += bytes.byteLength;
    return bytes;
  };
  const manifest = JSON.parse(new TextDecoder().decode(await read('set.json'))) as MaterialSetManifest;
  if (manifest.formatVersion !== 2 || !Array.isArray(manifest.materials) || manifest.materials.length === 0) throw new Error(`terrain material set "${setId}": bad set.json (formatVersion 2 expected)`);
  if (manifest.materials.length > MAX_MATERIALS) throw new Error(`terrain material set "${setId}": ${manifest.materials.length} materials, at most ${MAX_MATERIALS}`);
  if (manifest.materials.some((m) => m.layers.length !== DETAIL_SCALES)) throw new Error(`terrain material set "${setId}": every material needs ${DETAIL_SCALES} layers`);
  if (!Array.isArray(manifest.hexBlend) || manifest.hexBlend.length !== 2 || typeof manifest.terrainRelief !== 'number') throw new Error(`terrain material set "${setId}": set.json lacks hexBlend or terrainRelief`);
  if (typeof manifest.shoreGain !== 'object' || typeof manifest.gloss !== 'object' || typeof manifest.chroma !== 'object' || typeof manifest.anchorAlbedo !== 'object' || typeof manifest.toneMax !== 'object' || typeof manifest.classTone !== 'object' || manifest.gravelMaterial === undefined || manifest.cover === undefined) throw new Error(`terrain material set "${setId}": set.json lacks shoreGain, gloss, toneMax, classTone or gravelMaterial (rebuild it: tools/terrain/gen_materials.py --manifest-only)`);
  if ((manifest.regions?.length ?? 0) > 1) throw new Error(`terrain material set "${setId}": ${manifest.regions!.length} region tables, at most 1`);
  const core = coreOf(ctx);
  const count = manifest.materials.length;
  const usage = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT;
  let bytes = 0;
  const mk = (label: string, format: GPUTextureFormat, size: number, layers: number): GPUTexture => {
    bytes += Math.round((size * size * layers * 4 * 4) / 3);
    return core.createTextureChecked({ label, format, size: [size, size, layers], mipLevelCount: mipCount(size, size), usage });
  };
  const nearA = mk(`terrain.detailA.${setId}`, 'rgba8unorm-srgb', manifest.nearSize, count);
  const nearB = mk(`terrain.detailB.${setId}`, 'rgba8unorm', manifest.nearSize, count);
  const wide = DETAIL_SCALES - 1;
  const wideA = mk(`terrain.detailWideA.${setId}`, 'rgba8unorm-srgb', manifest.wideSize, count * wide);
  const wideB = mk(`terrain.detailWideB.${setId}`, 'rgba8unorm', manifest.wideSize, count * wide);
  // The layers of one scale: where each file goes (scale 0 = the near arrays; 1..3 = the wide ones).
  const layersOf = (s: number): { file: string; texture: GPUTexture; layer: number }[] =>
    manifest.materials.flatMap((m, i) => {
      const l = m.layers[s]!;
      return s === 0
        ? [
            { file: l.albedoHeight, texture: nearA, layer: i },
            { file: l.normalRoughAo, texture: nearB, layer: i },
          ]
        : [
            { file: l.albedoHeight, texture: wideA, layer: wide * i + s - 1 },
            { file: l.normalRoughAo, texture: wideB, layer: wide * i + s - 1 },
          ];
    });
  let scalesAsked = 0;
  let scalesIn = 0;
  let failure: string | null = null;
  // The mips of the arrays are made by the core's generator: its pipelines of their two formats are made ahead
  // (a scale that came in created one on the spot, in whatever frame it came in), and no scale is in before
  // they exist.
  let mipsAhead = false;
  void Promise.all([core.mips.prepare('rgba8unorm-srgb'), core.mips.prepare('rgba8unorm')]).then(() => {
    mipsAhead = true;
  });
  // Layers of a scale that are not in their array yet (being read, being decoded, or waiting below), per scale.
  const outstanding = new Array<number>(DETAIL_SCALES).fill(0);
  const waiting: { bitmap: ImageBitmap; texture: GPUTexture; layer: number; scale: number }[] = [];
  const fetchScale = (s: number): void => {
    for (const { file, texture, layer } of layersOf(s)) {
      outstanding[s]!++;
      read(file)
        .then((bytes) => createImageBitmap(new Blob([bytes as Uint8Array<ArrayBuffer>]), IMAGE_DECODE_OPTIONS))
        .then((bitmap) => {
          if (bitmap.width !== texture.width || bitmap.height !== texture.height) {
            const size = `${bitmap.width} x ${bitmap.height}`;
            bitmap.close();
            throw new Error(`${file} is ${size}, expected ${texture.width}`);
          }
          waiting.push({ bitmap, texture, layer, scale: s });
        })
        .catch((e: unknown) => {
          failure ??= `terrain material set "${setId}": ${e instanceof Error ? e.message : String(e)}`;
        });
    }
  };
  return {
    manifest,
    nearA,
    nearB,
    wideA,
    wideB,
    viewNearA: nearA.createView({ dimension: '2d-array' }),
    viewNearB: nearB.createView({ dimension: '2d-array' }),
    viewWideA: wideA.createView({ dimension: '2d-array' }),
    viewWideB: wideB.createView({ dimension: '2d-array' }),
    index: new Map(manifest.materials.map((m, i) => [m.id, i])),
    bytes,
    get scalesIn() {
      return scalesIn;
    },
    get scalesAsked() {
      return scalesAsked;
    },
    get failure() {
      return failure;
    },
    get read() {
      return { ...counted };
    },
    request(count: number): void {
      // Coarse first: the aerial layers (the last scale), then towards the near ones.
      while (scalesAsked < Math.min(count, DETAIL_SCALES)) fetchScale(DETAIL_SCALES - 1 - scalesAsked++);
    },
    pump(maxLayers: number): boolean {
      for (let n = 0; n < maxLayers && waiting.length > 0; n++) {
        // The coarsest scale that waits goes first.
        let at = 0;
        for (let i = 1; i < waiting.length; i++) if (waiting[i]!.scale > waiting[at]!.scale) at = i;
        const w = waiting.splice(at, 1)[0]!;
        ctx.device.queue.copyExternalImageToTexture({ source: w.bitmap }, { texture: w.texture, origin: [0, 0, w.layer], premultipliedAlpha: false }, [w.texture.width, w.texture.height]);
        w.bitmap.close();
        outstanding[w.scale]!--;
      }
      // A scale is in when all its layers are, and the coarser scales before it: the mips of its two arrays
      // are made then (of the whole arrays: the layers of the other scales come out as they were).
      while (mipsAhead && scalesIn < scalesAsked && outstanding[DETAIL_SCALES - 1 - scalesIn] === 0 && failure === null) {
        const s = DETAIL_SCALES - 1 - scalesIn;
        for (const t of s === 0 ? [nearA, nearB] : [wideA, wideB]) core.mips.generate(t);
        scalesIn++;
      }
      return scalesIn < scalesAsked;
    },
  };
}

/** A launch site as the material uniform holds it: its ground plan and the east and north unit vectors at the pad (body-fixed). */
export interface SiteGroundPlan {
  plan: SitePlan;
  east: [number, number, number];
  north: [number, number, number];
}

/**
 * A region of a body whose ground takes the albedo of its materials: a rectangle in the coordinates of a cube
 * face (s, t in -1..1), with the width of the feather inside its edge.
 */
export interface MaterialRegion {
  face: FaceId;
  s0: number;
  t0: number;
  s1: number;
  t1: number;
  feather: number;
}

/**
 * The regions of a body: the rectangles of the imagery layer's first level above `calibrationLevel` (where
 * regional imagery, and the ground the material set was made for, begin), feathered over the width the
 * bakes blend regional data into the body-wide data over. None when the level is negative (the whole body is
 * one region) or the layer has no such level.
 */
export function materialRegions(layer: TileLayerManifest, calibrationLevel: number): MaterialRegion[] {
  if (calibrationLevel < 0) return [];
  const level = Math.round(calibrationLevel) + 1;
  const n = 2 ** level;
  return (layer.coverage[String(level)] ?? []).slice(0, MAX_REGIONS).map((r) => ({
    face: r.face,
    s0: -1 + (2 * r.x0) / n,
    t0: -1 + (2 * r.y0) / n,
    s1: -1 + (2 * (r.x1 + 1)) / n,
    t1: -1 + (2 * (r.y1 + 1)) / n,
    feather: (2 * COVERAGE_BLEND_TILES) / n,
  }));
}

/**
 * The set's region table and the index of the region (of `regions`, the material regions of the body) that holds
 * its point, or null: a set without a table, or a table whose point lies in none of the regions.
 */
export function regionTableOf(manifest: MaterialSetManifest, regions: readonly MaterialRegion[]): { table: MaterialRegionTable; region: number } | null {
  const table = manifest.regions?.[0];
  if (!table) return null;
  const { face, s, t } = dirToFaceSt(latLonToDir(table.latDeg * DEG, table.lonDeg * DEG));
  const region = regions.findIndex((r) => r.face === face && s >= r.s0 && s <= r.s1 && t >= r.t0 && t <= r.t1);
  return region < 0 ? null : { table, region };
}

/** A region table with the rectangle of its region: what the rock field and the ground cover look up by place. */
export interface GroundTable {
  table: MaterialRegionTable;
  region: MaterialRegion;
}

/** Share (0 .. 1) of a direction (body-fixed, unit) in a material region: the shader's regionShares, the same feather. */
export function regionShareAt(r: MaterialRegion, dir: Vec3): number {
  const f = CUBE_FACES[r.face]!;
  const dn = dir.x * f.n[0] + dir.y * f.n[1] + dir.z * f.n[2];
  if (dn <= 0) return 0;
  const s = (dir.x * f.u[0] + dir.y * f.u[1] + dir.z * f.u[2]) / dn;
  const t = (dir.x * f.v[0] + dir.y * f.v[1] + dir.z * f.v[2]) / dn;
  const d = Math.min(s - r.s0, r.s1 - s, t - r.t0, r.t1 - t);
  const x = Math.min(1, Math.max(0, d / r.feather));
  return x * x * (3 - 2 * x);
}

/**
 * Float index, in the material uniform, of the number of detail scales that are SHOWN, counted from the
 * coarsest (`mat.p2.z` of the shader: scale s has the weight saturate(p2.z - (DETAIL_SCALES - 1 - s)), so 0
 * shows none, DETAIL_SCALES all of them at their full weight, and a fraction lets the next one in). The
 * feature writes it as the layers of the set arrive (feature.ts).
 */
export const MATERIAL_SCALES_FLOAT = MAX_CLASSES * 12 + MAX_MATERIALS * DETAIL_SCALES * 8 + 48 + 10;

/**
 * The TerrainMaterial uniform (shaders/surface.ts) of a body. `sites`: at most MAX_SITES, in the order of their index.
 * `table`: the set's region table and its region (`regionTableOf`), or null (the uniform says "no table").
 */
export function buildMaterialUniform(set: MaterialSet, p: SurfaceParams, sites: readonly SiteGroundPlan[] = [], regions: readonly MaterialRegion[] = [], table: { table: MaterialRegionTable; region: number } | null = null): Float32Array<ArrayBuffer> {
  const f = new Float32Array(MATERIAL_UNIFORM_FLOATS);
  const m = set.manifest;
  const idx = (id: string): number => {
    const i = set.index.get(id);
    if (i === undefined) throw new Error(`terrain material set "${m.id}": unknown material "${id}"`);
    return i;
  };
  const classNames = Object.keys(LANDCOVER_CLASS) as (keyof typeof LANDCOVER_CLASS)[];
  const defaultW = m.classWeights.unknown;
  const defaultOrb = m.classOrbital.unknown;
  if (!defaultW || !defaultOrb) throw new Error(`terrain material set "${m.id}": classWeights.unknown and classOrbital.unknown are required`);
  const orbBase = MAX_CLASSES * 2 * 4;
  for (let c = 0; c < MAX_CLASSES; c++) {
    const name = classNames.find((n) => LANDCOVER_CLASS[n] === c);
    const w = (name && m.classWeights[name]) || defaultW;
    for (const [id, value] of Object.entries(w)) f[c * 8 + idx(id)] = value;
    const orb = (name && m.classOrbital[name]) || defaultOrb;
    f[orbBase + c * 4] = orb[0];
    f[orbBase + c * 4 + 1] = orb[1];
    const tone = (name && m.classTone[name]) || [1, 0];
    f[orbBase + c * 4 + 2] = tone[0]!;
    f[orbBase + c * 4 + 3] = tone[1]!;
  }
  let o = orbBase + MAX_CLASSES * 4;
  m.materials.forEach((mt, i) => mt.layers.forEach((l, s) => f.set([l.meanAlbedo[0], l.meanAlbedo[1], l.meanAlbedo[2], l.reliefM], o + (i * DETAIL_SCALES + s) * 4)));
  o += MAX_MATERIALS * DETAIL_SCALES * 4;
  m.materials.forEach((mt, i) => mt.layers.forEach((l, s) => f.set([l.meanHeight, m.gloss[mt.id] ?? 1, m.chroma[mt.id] ?? 1, m.toneMax[mt.id] ?? 1.1], o + (i * DETAIL_SCALES + s) * 4)));
  o += MAX_MATERIALS * DETAIL_SCALES * 4;
  const gains = (table: Record<string, number>, at: number): void => {
    for (const [id, value] of Object.entries(table)) f[at + idx(id)] = value;
  };
  gains(m.channelGain, o);
  gains(m.slopeGain, o + 8);
  gains(m.noiseGain, o + 16);
  for (const [id, g] of Object.entries(m.albedoGain)) g.forEach((value, feature) => (f[o + 24 + feature * 8 + idx(id)] = value));
  o += 48;
  // The macro noise shares the orbital lattice, so its wavelength is the base wavelength over an integer.
  const macroRatio = Math.max(1, Math.round(p.orbitalWavelengthM / p.macroNoiseWavelengthM));
  f.set([p.slopeLo, p.slopeHi, m.apronMaterial ? idx(m.apronMaterial) : -1, m.materials.length], o);
  f.set([p.detailAlbedoStrength, p.detailNormalStrength, p.detailHeightContrast, p.orbitalWavelengthM / macroRatio], o + 4);
  // p2.z = how many detail scales are shown (MATERIAL_SCALES_FLOAT): none until the feature says so, as the
  // layers of the set arrive.
  if (o + 10 !== MATERIAL_SCALES_FLOAT) throw new Error('terrain: MATERIAL_SCALES_FLOAT does not name p2.z of the material uniform');
  f.set([p.baseRoughness, p.toksvigGain, 0, p.lakeDepthM], o + 8);
  f.set([p.shoreWetnessHeightM, p.freshAlbedoBoost, p.detailAoStrength, p.detailChroma], o + 12);
  f.set([p.detailScale0M / m.nearSize, p.detailScale1M / m.wideSize, p.detailScale2M / m.wideSize, p.detailScale3M / m.wideSize], o + 16);
  f.set([m.hexBlend[0], m.hexBlend[1], m.terrainRelief, Math.max(p.apronShoulderM, 1e-3)], o + 20);
  o += 24;
  gains(m.shoreGain, o);
  o += 8;
  f.set([p.imageryCalibrationLevel, p.imagerySaturation, Math.max(p.imageryRefLuminance, 1e-4), p.imageryContrast], o);
  f.set([p.anchorNear, p.anchorFar, Math.max(p.apronJointM, 0.5), m.gravelMaterial ? idx(m.gravelMaterial) : -1], o + 4);
  f.set([p.gravelAlbedoR, p.gravelAlbedoG, p.gravelAlbedoB, p.reliefShadow], o + 8);
  if (regions.length > MAX_REGIONS) throw new Error(`terrain material set "${m.id}": ${regions.length} regions, at most ${MAX_REGIONS}`);
  f.set([Math.max(p.shoreReachM, 1e-3), Math.max(p.shoreWetnessHeightM, 1e-3), regions.length, Math.max(2, Math.round(p.reliefShadowTaps))], o + 12);
  f.set([p.imagerySaturationGlobal, Math.max(0, p.classBandM), p.reliefShadowFar, Math.min(4, Math.max(1, Math.round(p.slabDetailScales)))], o + 16);
  o += 20;
  m.materials.forEach((mt, i) => f.set(m.anchorAlbedo[mt.id] ?? mt.layers[0].meanAlbedo, o + i * 4));
  o += MAX_MATERIALS * 4;
  if (sites.length > MAX_SITES) throw new Error(`terrain: ${sites.length} launch sites on one body, at most ${MAX_SITES}`);
  let shape = 0;
  sites.forEach((site, i) => {
    const count = Math.min(site.plan.shapes.length, MAX_SITE_SHAPES - shape);
    f.set([site.east[0], site.east[1], site.east[2], shape, site.north[0], site.north[1], site.north[2], count], o + i * 8);
    packSiteShapes({ ...site.plan, shapes: site.plan.shapes.slice(0, count) }, f, o + MAX_SITES * 8 + shape * 8);
    shape += count;
  });
  o += MAX_SITES * 8 + MAX_SITE_SHAPES * 8;
  regions.forEach((r, i) => {
    const face = CUBE_FACES[r.face]!;
    f.set([face.n[0], face.n[1], face.n[2], r.s0, face.u[0], face.u[1], face.u[2], r.t0, face.v[0], face.v[1], face.v[2], r.s1, r.t1, r.feather, 0, 0], o + i * 16);
  });
  o += MAX_REGIONS * 16;
  writeRegionTable(f, o, set, table);
  return f;
}

/** Floats of the region table's block, from its first (shaders/surface.ts `altClassW` .. `altQ`). */
export const REGION_TABLE_FLOATS = REGION_TABLE_VEC4S * 4;
/** Float index of the region table's block (its region index is the block's float REGION_TABLE_FLOATS - 12: `altP.x`). */
export const REGION_TABLE_FLOAT = MATERIAL_UNIFORM_FLOATS - REGION_TABLE_FLOATS;

function writeRegionTable(f: Float32Array, at: number, set: MaterialSet, entry: { table: MaterialRegionTable; region: number } | null): void {
  if (at !== REGION_TABLE_FLOAT) throw new Error('terrain: the region table is not at the end of the material uniform');
  const altP = at + REGION_TABLE_FLOATS - 12;
  if (!entry) {
    f[altP] = -1;
    return;
  }
  const m = set.manifest;
  const t = entry.table;
  const idx = (id: string): number => {
    const i = set.index.get(id);
    if (i === undefined) throw new Error(`terrain material set "${m.id}", region table "${t.id}": unknown material "${id}"`);
    return i;
  };
  const classNames = Object.keys(LANDCOVER_CLASS) as (keyof typeof LANDCOVER_CLASS)[];
  const defaultW = t.classWeights.unknown;
  const defaultOrb = t.classOrbital.unknown;
  if (!defaultW || !defaultOrb) throw new Error(`terrain material set "${m.id}", region table "${t.id}": classWeights.unknown and classOrbital.unknown are required`);
  const orbAt = at + MAX_CLASSES * 8;
  for (let c = 0; c < MAX_CLASSES; c++) {
    const name = classNames.find((n) => LANDCOVER_CLASS[n] === c);
    const w = (name && t.classWeights[name]) || defaultW;
    for (const [id, value] of Object.entries(w)) f[at + c * 8 + idx(id)] = value;
    const orb = (name && t.classOrbital[name]) || defaultOrb;
    const tone = (name && t.classTone[name]) || [1, 0];
    f.set([orb[0], orb[1], tone[0], tone[1]], orbAt + c * 4);
  }
  const gainAt = orbAt + MAX_CLASSES * 4;
  const gains = (table: Record<string, number>, o: number): void => {
    for (const [id, value] of Object.entries(table)) f[o + idx(id)] = value;
  };
  gains(t.channelGain, gainAt);
  gains(t.slopeGain, gainAt + 8);
  gains(t.noiseGain, gainAt + 16);
  for (const [id, g] of Object.entries(t.albedoGain)) g.forEach((value, feature) => (f[gainAt + 24 + feature * 8 + idx(id)] = value));
  gains(t.shoreGain, gainAt + 48);
  const anchorAt = gainAt + 56;
  const lookAt = anchorAt + MAX_MATERIALS * 4;
  m.materials.forEach((mt, i) => {
    f.set(t.anchorAlbedo[mt.id] ?? m.anchorAlbedo[mt.id] ?? mt.layers[0].meanAlbedo, anchorAt + i * 4);
    f.set([t.chroma[mt.id] ?? m.chroma[mt.id] ?? 1, t.toneMax[mt.id] ?? m.toneMax[mt.id] ?? 1.1, t.gloss[mt.id] ?? m.gloss[mt.id] ?? 1, 0], lookAt + i * 4);
  });
  // A record that names a material the set does not have is an error, not a silent default.
  for (const record of [t.anchorAlbedo, t.chroma, t.toneMax, t.gloss]) for (const id of Object.keys(record)) idx(id);
  const im = t.imagery;
  f.set([entry.region, im.saturation, Math.max(im.refLuminance, 1e-4), im.contrast], altP);
  f.set([im.anchorNear, im.anchorFar, Math.max(0, t.classBandM), 0], altP + 4);
  f.set([t.gravelAlbedo[0], t.gravelAlbedo[1], t.gravelAlbedo[2], 0], altP + 8);
}

/** Texels of the noise volume per side, and per lattice cell. */
export const NOISE_SIZE = 64;
const NOISE_TEXELS_PER_CELL = NOISE_SIZE / NOISE_PERIOD;

/**
 * Periodic gradient noise, NOISE_SIZE^3 rgba8unorm: rgb = gradient per lattice cell / NOISE_GRADIENT_RANGE,
 * a = value, each as x * 0.5 + 0.5. Period NOISE_PERIOD cells in every axis.
 */
export function buildNoiseVolume(seed: number): Uint8Array<ArrayBuffer> {
  const steps = noiseVolumeSteps(seed);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/**
 * `buildNoiseVolume` in steps: one slab of the volume at a time (128 steps of a quarter of a millisecond; the
 * whole is 30 to 40 ms of computation, which the feature's start does not hold the thread for in one piece).
 */
function* noiseVolumeSteps(seed: number): Generator<void, Uint8Array<ArrayBuffer>, void> {
  const n = NOISE_SIZE;
  const period = NOISE_PERIOD;
  const grad = new Float32Array(period * period * period * 3);
  for (let z = 0; z < period; z++) {
    for (let y = 0; y < period; y++) {
      for (let x = 0; x < period; x++) {
        const h = hash4(x, y, z, seed);
        const cz = hashToUnit(h) * 2 - 1;
        const a = hashToUnit(hash4(z, x, y, seed + 1)) * 2 * Math.PI;
        const r = Math.sqrt(Math.max(0, 1 - cz * cz));
        grad.set([r * Math.cos(a), r * Math.sin(a), cz], ((z * period + y) * period + x) * 3);
      }
    }
  }
  const fade = (t: number): number => t * t * t * (t * (t * 6 - 15) + 10);
  const value = new Float32Array(n * n * n);
  for (let k = 0; k < n; k++) {
    const pz = (k + 0.5) / NOISE_TEXELS_PER_CELL;
    const iz = Math.floor(pz);
    const fz = pz - iz;
    for (let j = 0; j < n; j++) {
      const py = (j + 0.5) / NOISE_TEXELS_PER_CELL;
      const iy = Math.floor(py);
      const fy = py - iy;
      for (let i = 0; i < n; i++) {
        const px = (i + 0.5) / NOISE_TEXELS_PER_CELL;
        const ix = Math.floor(px);
        const fx = px - ix;
        let v = 0;
        for (let c = 0; c < 8; c++) {
          const ox = c & 1;
          const oy = (c >> 1) & 1;
          const oz = c >> 2;
          const g = ((((iz + oz) % period) * period + ((iy + oy) % period)) * period + ((ix + ox) % period)) * 3;
          const d = grad[g]! * (fx - ox) + grad[g + 1]! * (fy - oy) + grad[g + 2]! * (fz - oz);
          v += d * (ox ? fade(fx) : 1 - fade(fx)) * (oy ? fade(fy) : 1 - fade(fy)) * (oz ? fade(fz) : 1 - fade(fz));
        }
        value[(k * n + j) * n + i] = v * 1.6;
      }
    }
    yield;
  }
  const out = new Uint8Array(n * n * n * 4);
  const at = (i: number, j: number, k: number): number => value[((((k + n) % n) * n + ((j + n) % n)) * n + ((i + n) % n))]!;
  const enc = (x: number): number => Math.max(0, Math.min(255, Math.round((x * 0.5 + 0.5) * 255)));
  // Central differences over two texels, converted to "per lattice cell".
  const gs = NOISE_TEXELS_PER_CELL / 2 / NOISE_GRADIENT_RANGE;
  for (let k = 0; k < n; k++) {
    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++) {
        const o = ((k * n + j) * n + i) * 4;
        out[o] = enc((at(i + 1, j, k) - at(i - 1, j, k)) * gs);
        out[o + 1] = enc((at(i, j + 1, k) - at(i, j - 1, k)) * gs);
        out[o + 2] = enc((at(i, j, k + 1) - at(i, j, k - 1)) * gs);
        out[o + 3] = enc(at(i, j, k));
      }
    }
    yield;
  }
  return out;
}

/**
 * The noise volume as a texture. Its bytes are computed slab by slab with `between` awaited after each (the
 * feature's start gives the thread away between two when it has held it for a while); they are in the texture
 * when the promise resolves.
 */
export async function createNoiseTexture(ctx: RenderContext, between: () => Promise<void>): Promise<GPUTexture> {
  const tex = coreOf(ctx).createTextureChecked({
    label: 'terrain.noise',
    format: 'rgba8unorm',
    dimension: '3d',
    size: [NOISE_SIZE, NOISE_SIZE, NOISE_SIZE],
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  const steps = noiseVolumeSteps(0x51ed270b);
  let step = steps.next();
  while (!step.done) {
    await between();
    step = steps.next();
  }
  ctx.device.queue.writeTexture({ texture: tex }, step.value, { bytesPerRow: NOISE_SIZE * 4, rowsPerImage: NOISE_SIZE }, [NOISE_SIZE, NOISE_SIZE, NOISE_SIZE]);
  return tex;
}

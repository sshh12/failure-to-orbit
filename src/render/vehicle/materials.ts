/**
 * The materials of vehicles, things and launch complexes: `data/defs/render/materials`, as the renderers want them.
 *
 * Textures are tileable maps baked by tools/vehicle/bake-textures.ts into public/assets/vehicle/ (albedo
 * sRGB, tangent-space normal with +Y up, ORM = AO / roughness factor / metallic factor) and the decal atlas
 * baked by tools/vehicle/bake-decals.ts. `uvScale` is tiles per metre: meshes carry UVs in metres.
 *
 * Anisotropy: mesh tangents run ALONG the brushing / crinkle direction, and the lobe is widest across it,
 * so brushed and foil materials use a NEGATIVE anisotropy (the render core stretches the highlight along
 * the tangent for positive values).
 */
import type { MaterialDef, PaintDef } from '@/core/contracts/defs';
import type { PbrMaterialDef } from '@/core/contracts/render';
import type { Vec3Tuple } from '@/core/math';
import base from '../../../data/defs/render/materials/base.json';
import paints from '../../../data/defs/render/materials/paints.json';
import people from '../../../data/defs/render/materials/people.json';
import rockets from '../../../data/defs/render/materials/rockets.json';
import { isLaid, PAINTED, unlaid } from '../shared/paint';

const T = (name: string): string => `vehicle/${name}.png`;

/** The library by name. A renderer needs it before the definitions are there and in its worker, so it is part of the program; the loader reads the same files. */
const LIBRARY: ReadonlyMap<string, MaterialDef> = new Map([rockets, base, people].flatMap((of) => of as unknown as MaterialDef[]).map((m) => [m.id, m]));

/** Name of a material of the library; `@slot`: a face in the colour its owner chooses; or `paint/<colour>`: a face that has it. */
export type MatId = string;

/** What a paint slot is drawn with: white, times a colour of paints.json. */
const SLOT_MATERIAL = 'paint';
const COLOURS: ReadonlyMap<string, MaterialDef> = new Map((paints as unknown as PaintDef[]).map((p) => [`${PAINTED}${p.id}`, { ...LIBRARY.get(SLOT_MATERIAL)!, id: `${PAINTED}${p.id}`, color: p.color }]));

/** Glass one looks through. A renderer that cannot show what is behind it draws it as a dark mirror, and not at all to an eye inside. */
export const isPane = (id: MatId): boolean => id === 'glass-clear' || id === 'glass-tint';

function specOf(name: MatId): MaterialDef {
  const id = unlaid(name);
  const spec = LIBRARY.get(id.startsWith('@') ? SLOT_MATERIAL : id) ?? COLOURS.get(id);
  if (!spec) throw new Error(`vehicle materials: unknown material "${id}"`);
  return spec;
}

/** The four ways of drawing a marking (./decals.ts): plate, plate on metal film, cut-out ink, on the ground. */
export type DecalMatKind = 'decal' | 'decal-foil' | 'decal-cut' | 'decal-ground';

/** The material of a kind that samples a page of the decal sheet: the kind itself on page 0, `<kind>-p<page>` after it. */
export function decalMat(kind: DecalMatKind, page: number): MatId {
  const id = page === 0 ? kind : `${kind}-p${page}`;
  if (!isMatId(id)) throw new Error(`vehicle materials: no material "${id}" for page ${page} of the decal sheet`);
  return id;
}

/** The kind of a decal material and its page (null: not a decal material). */
export function decalMatKind(id: MatId): { kind: DecalMatKind; page: number } | null {
  const m = /^(decal|decal-foil|decal-cut|decal-ground)(?:-p(\d+))?$/.exec(id);
  return m ? { kind: m[1] as DecalMatKind, page: m[2] === undefined ? 0 : Number(m[2]) } : null;
}

/**
 * The materials of a launch site's STONE (its earthworks: ./site/groundTone.ts), drawn from the gravel texture
 * under a tint: in a region whose ground has a tone of its own the tint is that region's.
 */
export const STONE_MATERIALS = ['gravel', 'gravel-fill'] as const;

/**
 * The mean linear albedo of the gravel texture (public/assets/vehicle/gravel_albedo.png, every texel decoded from
 * sRGB; tests/unit/vehicle/groundTone.test.ts holds it to the file): a stone material's average albedo is its tint
 * times this.
 */
export const GRAVEL_ALBEDO_MEAN: Vec3Tuple = [0.2352, 0.1937, 0.1435];

const cache = new Map<string, PbrMaterialDef>();

export function isMatId(id: string): boolean {
  return LIBRARY.has(id) || COLOURS.has(id);
}

/** The PbrMaterialDef of a library material (one shared object per id). */
export function materialDef(id: MatId): PbrMaterialDef {
  let def = cache.get(id);
  if (def) return def;
  const s = specOf(id);
  def = {
    name: id,
    shading: s.shading ?? 'standard',
    baseColor: s.color,
    metallic: s.metallic,
    roughness: s.roughness,
    ...(s.emissive ? { emissive: s.emissive } : {}),
    ...(s.clearcoat !== undefined ? { clearcoat: s.clearcoat, clearcoatRoughness: s.clearcoatRoughness ?? 0.1 } : {}),
    ...(s.anisotropy !== undefined ? { anisotropy: s.anisotropy } : {}),
    ...(s.doubleSided ? { doubleSided: true } : {}),
    ...(s.alphaCutoff !== undefined ? { alphaCutoff: s.alphaCutoff } : {}),
    ...(isLaid(id) ? { laid: true } : {}),
    ...(s.tex
      ? {
          textures: {
            ...(s.tex.a ? { baseColor: T(s.tex.a) } : {}),
            ...(s.tex.n ? { normal: T(s.tex.n) } : {}),
            ...(s.tex.o ? { orm: T(s.tex.o) } : {}),
            ...(s.tex.e ? { emissive: T(s.tex.e) } : {}),
          },
        }
      : {}),
    uvScale: s.tile && s.tile[0] > 0 ? [1 / s.tile[0], 1 / s.tile[1]] : [1, 1],
  };
  cache.set(id, def);
  return def;
}

/**
 * The mean of every map of colour (linear) and of every ORM map (occlusion, roughness, metalness) that a craft's
 * materials name: what a map is to a craft too far away to show it (./farModel.ts).
 */
export const MAP_MEANS: Readonly<Record<string, Vec3Tuple>> = {
  paint_orm: [1, 0.922, 1],
  skin_albedo: [0.778, 0.763, 0.746],
  skin_orm: [1, 0.837, 1],
  brushed_orm: [1, 0.787, 1],
  cast_orm: [0.972, 0.91, 0.948],
  heat_albedo: [0.196, 0.174, 0.162],
  galv_albedo: [0.396, 0.409, 0.423],
  galv_orm: [1, 0.937, 0.949],
  grate_albedo: [0.091, 0.094, 0.097],
  grate_orm: [0.449, 0.902, 0.265],
  chainlink_albedo: [0.077, 0.08, 0.082],
  carbon_albedo: [0.048, 0.048, 0.051],
  carbon_orm: [0.975, 0.95, 1],
  foam_albedo: [0.448, 0.187, 0.047],
  foam_orm: [0.957, 0.95, 1],
  foamwhite_albedo: [0.74, 0.718, 0.653],
  cork_albedo: [0.407, 0.302, 0.19],
  cork_orm: [0.838, 1, 1],
  shield_albedo: [0.144, 0.125, 0.098],
  shield_orm: [0.967, 0.95, 1],
  shieldchar_albedo: [0.025, 0.02, 0.016],
  shieldchar_orm: [0.957, 0.915, 1],
  shell_albedo: [0.535, 0.574, 0.604],
  shell_orm: [0.992, 0.88, 0.993],
  mligold_albedo: [0.755, 0.313, 0.052],
  mli_orm: [0.999, 0.856, 1],
  quilt_orm: [0.994, 0.94, 1],
  basepanel_albedo: [0.25, 0.231, 0.21],
  basepanel_orm: [0.996, 0.855, 0.478],
  frost_albedo: [0.819, 0.848, 0.867],
  frost_orm: [0.974, 0.931, 1],
  concrete_albedo: [0.281, 0.272, 0.251],
  concrete_orm: [0.991, 0.93, 1],
  tile_albedo: [0.656, 0.631, 0.592],
  tile_orm: [0.994, 0.893, 1],
  gravel_albedo: [0.235, 0.194, 0.144],
  gravel_orm: [0.959, 1, 1],
  asphalt_albedo: [0.056, 0.055, 0.053],
  asphalt_orm: [0.956, 0.918, 1],
  deck_albedo: [0.1, 0.101, 0.104],
  deck_orm: [0.983, 0.778, 1],
  nonskid_albedo: [0.05, 0.051, 0.053],
  nonskid_orm: [0.996, 0.912, 1],
  floor_albedo: [0.213, 0.22, 0.224],
  floor_orm: [0.997, 0.926, 1],
  solar_albedo: [0.094, 0.099, 0.122],
  solar_orm: [1, 0.526, 0.854],
  leaf_albedo: [0.063, 0.152, 0.03],
};

const means = new Map<MatId, PbrMaterialDef>();

/** A library material without its maps: their means in its numbers. It emits nothing (a lit lens is drawn for itself). */
export function meanMaterialDef(id: MatId): PbrMaterialDef {
  let def = means.get(id);
  if (def) return def;
  const s = specOf(id);
  const albedo = s.tex?.a ? MAP_MEANS[s.tex.a] : ([1, 1, 1] as const);
  const orm = s.tex?.o ? MAP_MEANS[s.tex.o] : ([1, 1, 1] as const);
  if (!albedo || !orm) throw new Error(`vehicle materials: no mean of a map of "${id}"`);
  def = {
    name: `${id}.mean`,
    shading: s.shading ?? 'standard',
    baseColor: [s.color[0] * albedo[0], s.color[1] * albedo[1], s.color[2] * albedo[2]],
    roughness: s.roughness * orm[1],
    metallic: s.metallic * orm[2],
    ...(s.clearcoat !== undefined ? { clearcoat: s.clearcoat, clearcoatRoughness: s.clearcoatRoughness ?? 0.1 } : {}),
    ...(s.doubleSided ? { doubleSided: true } : {}),
  };
  means.set(id, def);
  return def;
}

/** Texture tiles per metre along u for a material (1 for untextured and decal materials). */
export function uTilesPerMetre(id: MatId): number {
  const s = specOf(id);
  return s.tile && s.tile[0] > 0 ? 1 / s.tile[0] : 0;
}

export const MATERIAL_IDS: readonly MatId[] = [...LIBRARY.keys(), ...COLOURS.keys()];

/** Every texture file the library refers to (relative to the assets base URL). */
export function materialTextureFiles(): string[] {
  const out = new Set<string>();
  for (const id of MATERIAL_IDS) {
    const t = materialDef(id).textures;
    if (t) for (const f of Object.values(t)) if (f) out.add(f);
  }
  return [...out].sort();
}

/**
 * The reduced copy of every library texture: the same map with a quarter of the side,
 * each texel the mean of 4 x 4 of the full map's, written beside it by the bakes (tools/vehicle/coarse.ts). A
 * craft or a pad that enters the scene is drawn from the reduced copies first and the full maps replace them
 * in place.
 */
export const COARSE_TEXTURE_DIVISOR = 4;

/** The reduced copy of a library texture file (relative to the assets base URL, like the file). */
export function coarseTextureFile(file: string): string {
  const at = file.lastIndexOf('/');
  return `${file.slice(0, at)}/coarse${file.slice(at)}`;
}

/**
 * Which library textures hold colour (sampled as sRGB: base colour and emissive maps) and which hold numbers
 * (normals, ORM): a reduced copy averages colour in linear light, as the mip chain of the full map does.
 */
export function materialTextureColour(): Map<string, boolean> {
  const out = new Map<string, boolean>();
  for (const id of MATERIAL_IDS) {
    const t = materialDef(id).textures;
    if (!t) continue;
    for (const [role, f] of Object.entries(t)) {
      if (!f) continue;
      const colour = role === 'baseColor' || role === 'emissive';
      const known = out.get(f);
      if (known !== undefined && known !== colour) throw new Error(`vehicle materials: "${f}" is used both as a colour map and as a data map`);
      out.set(f, colour);
    }
  }
  return out;
}

/**
 * Tell the mesh store the reduced copy of every library texture (once per feature that draws library
 * materials; the store keeps one entry a file).
 */
export function registerCoarseTextures(meshes: { registerCoarseTexture(idOrUrl: string, coarse: string): void }): void {
  for (const f of materialTextureFiles()) meshes.registerCoarseTexture(f, coarseTextureFile(f));
}

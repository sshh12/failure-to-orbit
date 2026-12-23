/**
 * Shared PBR material library of the vehicle and the launch complex.
 *
 * Textures are tileable maps baked by tools/vehicle/bake-textures.ts into public/assets/vehicle/ (albedo
 * sRGB, tangent-space normal with +Y up, ORM = AO / roughness factor / metallic factor) and the decal atlas
 * baked by tools/vehicle/bake-decals.ts. `uvScale` is tiles per metre: meshes carry UVs in metres.
 *
 * Anisotropy: mesh tangents run ALONG the brushing / crinkle direction, and the lobe is widest across it,
 * so brushed and foil materials use a NEGATIVE anisotropy (the render core stretches the highlight along
 * the tangent for positive values).
 */
import type { PbrMaterialDef } from '@/core/contracts/render';
import type { Vec3Tuple } from '@/core/math';

const T = (name: string): string => `vehicle/${name}.png`;

interface Spec {
  color: Vec3Tuple;
  metallic: number;
  roughness: number;
  /** Tile size in metres (u, v); 0 = the UVs are already texture coordinates (decals). */
  tile?: [number, number];
  tex?: { a?: string; n?: string; o?: string; e?: string };
  clearcoat?: number;
  clearcoatRoughness?: number;
  anisotropy?: number;
  emissive?: Vec3Tuple;
  doubleSided?: boolean;
  shading?: PbrMaterialDef['shading'];
  /** Cut-out: texels whose base-colour alpha is under this are open (bar grating). */
  alphaCutoff?: number;
}

const paint = (color: Vec3Tuple, roughness = 0.46, clearcoat = 1, clearcoatRoughness = 0.14): Spec => ({
  color,
  metallic: 0,
  roughness,
  clearcoat,
  clearcoatRoughness,
  tile: [0.6, 0.6],
  tex: { n: 'paint_n', o: 'paint_orm' },
});

const SPECS = {
  // ---- painted aluminium-lithium, orange-peel clearcoat
  'paint-white': paint([0.8, 0.8, 0.78]),
  'paint-white-b': paint([0.77, 0.775, 0.76], 0.52, 1, 0.2),
  /**
   * The painted skin of a stage at vehicle scale (tile 12.8 m): tone drift, run marks, touched-up patches and
   * stencils in the albedo, the waviness of the sheet in the normal map. A flown white, not a showroom one;
   * the second is the next ring's batch of paint.
   */
  'skin-white': { color: [0.71, 0.71, 0.69], metallic: 0, roughness: 0.52, clearcoat: 0.9, clearcoatRoughness: 0.2, tile: [12.8, 12.8], tex: { a: 'skin_albedo', n: 'skin_n', o: 'skin_orm' } },
  /**
   * Light grey paint of the cryogenic tank barrels (the grey of a working launcher, not a show white): under
   * it frost is what it is on real hardware, the brightest thing on the stage.
   */
  'skin-grey': { color: [0.4, 0.41, 0.42], metallic: 0, roughness: 0.55, clearcoat: 0.7, clearcoatRoughness: 0.28, tile: [12.8, 12.8], tex: { a: 'skin_albedo', n: 'skin_n', o: 'skin_orm' } },
  'skin-grey-b': { color: [0.36, 0.37, 0.385], metallic: 0, roughness: 0.6, clearcoat: 0.6, clearcoatRoughness: 0.32, tile: [12.8, 12.8], tex: { a: 'skin_albedo', n: 'skin_n', o: 'skin_orm' } },
  'skin-white-b': { color: [0.66, 0.665, 0.65], metallic: 0, roughness: 0.58, clearcoat: 0.8, clearcoatRoughness: 0.26, tile: [12.8, 12.8], tex: { a: 'skin_albedo', n: 'skin_n', o: 'skin_orm' } },
  'paint-black': paint([0.022, 0.022, 0.025], 0.42, 0.9, 0.16),
  'paint-navy': paint([0.012, 0.035, 0.11], 0.42, 1, 0.14),
  'paint-red': paint([0.52, 0.035, 0.02], 0.45, 1, 0.16),
  'paint-grey': paint([0.33, 0.35, 0.37], 0.5, 0.7, 0.25),
  'paint-yellow': paint([0.72, 0.5, 0.03], 0.5, 0.8, 0.22),
  /** Weathered white paint on the jackets of cross-country propellant lines: chalky, hardly any gloss left. */
  'paint-pipe': paint([0.66, 0.66, 0.63], 0.68, 0.25, 0.4),
  /** Zinc-chromate style primer on internal structure. */
  primer: { color: [0.36, 0.42, 0.2], metallic: 0, roughness: 0.62, tile: [0.6, 0.6], tex: { n: 'paint_n', o: 'paint_orm' } },
  // ---- metals
  'steel-brushed': { color: [0.6, 0.6, 0.59], metallic: 1, roughness: 0.36, anisotropy: -0.6, tile: [1.6, 1.6], tex: { n: 'brushed_n', o: 'brushed_orm' } },
  'steel-bare': { color: [0.57, 0.57, 0.56], metallic: 1, roughness: 0.3, anisotropy: -0.35, tile: [1.6, 1.6], tex: { n: 'brushed_n', o: 'brushed_orm' } },
  'steel-dark': { color: [0.19, 0.19, 0.2], metallic: 1, roughness: 0.5, tile: [0.3, 0.3], tex: { n: 'cast_n', o: 'cast_orm' } },
  'alu-machined': { color: [0.86, 0.87, 0.88], metallic: 1, roughness: 0.38, anisotropy: -0.3, tile: [1.6, 1.6], tex: { n: 'brushed_n', o: 'brushed_orm' } },
  /** Hard-anodised fittings (window retainers, latches): dark, satin, the same under any sky. */
  anodised: { color: [0.11, 0.115, 0.125], metallic: 0.55, roughness: 0.5, tile: [0.3, 0.3], tex: { n: 'cast_n', o: 'cast_orm' } },
  'alu-cast': { color: [0.62, 0.63, 0.64], metallic: 1, roughness: 0.55, tile: [0.3, 0.3], tex: { n: 'cast_n', o: 'cast_orm' } },
  /** Nickel alloy with oxide heat tint: albedo map runs straw -> purple -> blue along v (v = 0 hot end). */
  inconel: { color: [1, 1, 1], metallic: 1, roughness: 0.42, tile: [0.5, 1], tex: { a: 'heat_albedo', n: 'tubewall_n', o: 'cast_orm' } },
  /** Brazed tube-wall / milled-channel nozzle: vertical channel ridges in the normal map. */
  'nozzle-wall': { color: [0.52, 0.5, 0.47], metallic: 1, roughness: 0.38, anisotropy: 0.4, tile: [0.25, 1], tex: { n: 'tubewall_n', o: 'cast_orm' } },
  /** Gas side of a regeneratively cooled bell: the same channel wall, heat-stained dark nickel. */
  'nozzle-hot': { color: [0.3, 0.285, 0.27], metallic: 0.9, roughness: 0.5, tile: [0.25, 1], tex: { n: 'tubewall_n', o: 'cast_orm' } },
  /** Radiatively cooled nozzle extension (niobium / carbon-carbon look). */
  'nozzle-ext': { color: [0.2, 0.19, 0.185], metallic: 0.85, roughness: 0.48, tile: [0.4, 0.4], tex: { n: 'cast_n', o: 'cast_orm' } },
  /** The same wall with a broad, faint oxide tint: stiffener rings and weld lands of an extension. */
  'nozzle-ext-b': { color: [0.26, 0.24, 0.225], metallic: 0.85, roughness: 0.44, tile: [0.4, 0.4], tex: { n: 'cast_n', o: 'cast_orm' } },
  copper: { color: [0.86, 0.5, 0.33], metallic: 1, roughness: 0.38, tile: [0.3, 0.3], tex: { n: 'cast_n', o: 'cast_orm' } },
  /** Hot-dip galvanised steel after a few years outdoors: the zinc has gone to a dull grey patina, more oxide than metal. */
  galvanised: { color: [1, 1, 1], metallic: 0.45, roughness: 0.6, tile: [0.8, 0.8], tex: { a: 'galv_albedo', n: 'galv_n', o: 'galv_orm' } },
  grating: { color: [1, 1, 1], metallic: 0.9, roughness: 0.6, tile: [0.5, 0.5], tex: { a: 'grate_albedo', n: 'grate_n', o: 'grate_orm' }, doubleSided: true, alphaCutoff: 0.5 },
  /** Chain-link fence fabric: 50 mm diamonds of galvanised wire, cut out (far away it thins to a grey veil). */
  chainlink: { color: [1, 1, 1], metallic: 0.5, roughness: 0.6, tile: [0.6, 0.6], tex: { a: 'chainlink_albedo', n: 'chainlink_n', o: 'galv_orm' }, doubleSided: true, alphaCutoff: 0.5 },
  // ---- composites, insulation, thermal protection
  carbon: { color: [1, 1, 1], metallic: 0, roughness: 0.42, clearcoat: 0.7, clearcoatRoughness: 0.18, tile: [0.25, 0.25], tex: { a: 'carbon_albedo', n: 'carbon_n', o: 'carbon_orm' } },
  'foam-orange': { color: [1, 1, 1], metallic: 0, roughness: 0.92, tile: [9.6, 9.6], tex: { a: 'foam_albedo', n: 'foam_n', o: 'foam_orm' } },
  /** The same foam where it is hand-sprayed over structure (intertanks, close-outs): darker and browner. */
  'foam-aged': { color: [0.8, 0.7, 0.6], metallic: 0, roughness: 0.92, tile: [9.6, 9.6], tex: { a: 'foam_albedo', n: 'foam_n', o: 'foam_orm' } },
  'foam-white': { color: [1, 1, 1], metallic: 0, roughness: 0.74, tile: [9.6, 9.6], tex: { a: 'foamwhite_albedo', n: 'foamfine_n', o: 'paint_orm' } },
  'foam-white-b': { color: [0.93, 0.92, 0.9], metallic: 0, roughness: 0.8, tile: [9.6, 9.6], tex: { a: 'foamwhite_albedo', n: 'foamfine_n', o: 'paint_orm' } },
  cork: { color: [1, 1, 1], metallic: 0, roughness: 0.94, tile: [0.7, 0.7], tex: { a: 'cork_albedo', n: 'cork_n', o: 'cork_orm' } },
  /**
   * Ablative heat shield: one picture of the whole face (UVs are 0..1 across 1.04 shield diameters, see the
   * `shield` recipe of the texture bake). The emissive map is the entry glow, scaled per instance.
   */
  ablator: { color: [1, 1, 1], metallic: 0, roughness: 0.9, tile: [1, 1], tex: { a: 'shield_albedo', n: 'shield_n', o: 'shield_orm', e: 'shield_glow' }, emissive: [1, 1, 1] },
  /** The same shield after an entry: charred, pitted, streaked from the stagnation point. */
  'ablator-char': { color: [1, 1, 1], metallic: 0, roughness: 0.92, tile: [1, 1], tex: { a: 'shieldchar_albedo', n: 'shieldchar_n', o: 'shieldchar_orm', e: 'shield_glow' }, emissive: [1, 1, 1] },
  /** Back-shell tiles closed out with aluminised polyimide tape: silver film with a faint thin-film tint. */
  'shell-tape': { color: [1, 1, 1], metallic: 0.82, roughness: 0.42, tile: [1.44, 1.68], tex: { a: 'shell_albedo', n: 'shell_n', o: 'shell_orm' } },
  /** Smooth taped close-out panels of the back shell (window surrounds, forward bay gores, thruster fairings). */
  'shell-panel': { color: [0.83, 0.85, 0.87], metallic: 0.82, roughness: 0.34, tile: [0.6, 0.6], tex: { n: 'paint_n', o: 'paint_orm' } },
  /** Reflective tape strips over panel joints. */
  'tape-silver': { color: [0.9, 0.91, 0.92], metallic: 1, roughness: 0.24, tile: [0.6, 0.6], tex: { n: 'paint_n', o: 'paint_orm' } },
  /** Amber polyimide tape (blanket seams of the lander). */
  'tape-kapton': { color: [0.78, 0.47, 0.12], metallic: 0.7, roughness: 0.36, tile: [0.6, 0.6], tex: { n: 'paint_n', o: 'paint_orm' } },
  'mli-gold': { color: [1, 1, 1], metallic: 0.88, roughness: 0.5, anisotropy: -0.4, tile: [1.2, 1.2], tex: { a: 'mligold_albedo', n: 'mli_n', o: 'mli_orm' }, doubleSided: true },
  'mli-silver': { color: [0.8, 0.81, 0.82], metallic: 0.92, roughness: 0.56, anisotropy: -0.4, tile: [1.2, 1.2], tex: { n: 'mlisilver_n', o: 'mli_orm' }, doubleSided: true },
  'mli-black': { color: [0.03, 0.03, 0.033], metallic: 0, roughness: 0.46, tile: [1.2, 1.2], tex: { n: 'mli_n', o: 'mli_orm' }, doubleSided: true },
  /** Quilted beta-cloth / acoustic blanket. */
  blanket: { color: [0.74, 0.72, 0.66], metallic: 0, roughness: 0.86, tile: [0.8, 0.8], tex: { n: 'quilt_n', o: 'quilt_orm' } },
  /** Flexible heat-shield boot of an engine: aluminised cloth gone grey with heat and handling. */
  boot: { color: [0.15, 0.145, 0.14], metallic: 0, roughness: 0.88, tile: [0.3, 0.3], tex: { n: 'cast_n', o: 'cast_orm' } },
  /** Insulated duct wrap (aluminised cloth, quilted). */
  'blanket-silver': { color: [0.7, 0.71, 0.72], metallic: 0.9, roughness: 0.5, tile: [0.8, 0.8], tex: { n: 'quilt_n', o: 'quilt_orm' } },
  /**
   * Base close-out of a stage or a lander: hand-laid blanket panels with laced and taped seams, dull
   * aluminised cloth (tile 3.2 m, for PLANAR texture coordinates in metres).
   */
  'blanket-base': { color: [1, 1, 1], metallic: 0.75, roughness: 0.74, tile: [3.2, 3.2], tex: { a: 'basepanel_albedo', n: 'basepanel_n', o: 'basepanel_orm' } },
  /** Rime on cryogenic lines and hoses: a matte, granular white sleeve (tank skins frost through the mesh shader's frost term). */
  frost: { color: [1, 1, 1], metallic: 0, roughness: 0.88, tile: [4.8, 4.8], tex: { a: 'frost_albedo', n: 'frost_n', o: 'frost_orm' } },
  rubber: { color: [0.02, 0.02, 0.022], metallic: 0, roughness: 0.82, tile: [0.3, 0.3], tex: { n: 'cast_n' } },
  /** Carbon-phenolic solid-motor nozzles and throat inserts. */
  phenolic: { color: [0.035, 0.03, 0.028], metallic: 0, roughness: 0.7, tile: [0.3, 0.3], tex: { n: 'cast_n', o: 'cast_orm' } },
  /**
   * Window pane seen from outside: a dark mirror. Opaque (the mesh system has no transparent materials), with
   * a tinted reflection of a fifth to a quarter of what faces it, so the pane shows the planet, the sky or
   * the sun's glint, and is black only when it faces empty space.
   */
  glass: { color: [0.2, 0.22, 0.26], metallic: 1, roughness: 0.03 },
  /** Lamp lens: luminance set per instance through emissiveScale (0 = off). */
  lamp: { color: [0.75, 0.76, 0.78], metallic: 0, roughness: 0.25, emissive: [1, 0.97, 0.9] },
  /** Red obstruction light on masts. */
  'lamp-red': { color: [0.35, 0.02, 0.02], metallic: 0, roughness: 0.3, emissive: [1, 0.06, 0.03] },
  // ---- launch complex
  concrete: { color: [1, 1, 1], metallic: 0, roughness: 0.9, tile: [18, 18], tex: { a: 'concrete_albedo', n: 'concrete_n', o: 'concrete_orm' }, shading: 'terrain' },
  'concrete-wall': { color: [0.92, 0.92, 0.9], metallic: 0, roughness: 0.9, tile: [18, 18], tex: { a: 'concrete_albedo', n: 'concrete_n', o: 'concrete_orm' } },
  /** Refractory brick lining of the flame trench and deflector. */
  refractory: { color: [0.36, 0.25, 0.19], metallic: 0, roughness: 0.92, tile: [2.4, 2.4], tex: { a: 'tile_albedo', n: 'tile_n', o: 'tile_orm' } },
  gravel: { color: [1, 1, 1], metallic: 0, roughness: 0.95, tile: [3, 3], tex: { a: 'gravel_albedo', n: 'gravel_n', o: 'gravel_orm' }, shading: 'terrain' },
  /**
   * Compacted crushed-stone fill of earthworks (the graded area round the hardstand, road shoulders and
   * embankments, berms): the aggregate of the place, crushed dark basalt, a third of the size of the crawlerway's
   * river rock and without its warm tint, so that fill reads as worked ground of the lava field it lies on.
   */
  'gravel-fill': { color: [0.4, 0.425, 0.48], metallic: 0, roughness: 0.96, tile: [1.0, 1.0], tex: { a: 'gravel_albedo', n: 'gravel_n', o: 'gravel_orm' }, shading: 'terrain' },
  asphalt: { color: [1, 1, 1], metallic: 0, roughness: 0.9, tile: [6, 6], tex: { a: 'asphalt_albedo', n: 'asphalt_n', o: 'asphalt_orm' }, shading: 'terrain' },
  /** Painted steel deck plate of the launch mount and platforms. */
  'deck-plate': { color: [1, 1, 1], metallic: 0, roughness: 0.78, tile: [7.2, 7.2], tex: { a: 'deck_albedo', n: 'deck_n', o: 'deck_orm' } },
  // ---- decal atlas (UVs are atlas coordinates)
  decal: { color: [1, 1, 1], metallic: 0, roughness: 0.42, clearcoat: 1, clearcoatRoughness: 0.14, tile: [0, 0], tex: { a: 'decals' } },
  /** Markings painted on metal film (a taped back shell): the atlas's ORM map says where the film is bare. */
  'decal-foil': { color: [1, 1, 1], metallic: 0.82, roughness: 0.4, tile: [0, 0], tex: { a: 'decals', o: 'decals_orm' } },
  /** Lettering painted straight onto a skin: only the ink of the cut-out atlas is drawn (see ./decals.ts). */
  'decal-cut': { color: [1, 1, 1], metallic: 0, roughness: 0.5, tile: [0, 0], tex: { a: 'decals_cut' }, alphaCutoff: 0.5 },
  /** Markings painted on concrete (same atlas, matte, lit like the ground around them). */
  'decal-ground': { color: [1, 1, 1], metallic: 0, roughness: 0.88, tile: [0, 0], tex: { a: 'decals' }, shading: 'terrain' },
  // The same four on page 1 of the decal sheet (decals1.png: ./decals.ts, the note on pages).
  'decal-p1': { color: [1, 1, 1], metallic: 0, roughness: 0.42, clearcoat: 1, clearcoatRoughness: 0.14, tile: [0, 0], tex: { a: 'decals1' } },
  'decal-foil-p1': { color: [1, 1, 1], metallic: 0.82, roughness: 0.4, tile: [0, 0], tex: { a: 'decals1', o: 'decals1_orm' } },
  'decal-cut-p1': { color: [1, 1, 1], metallic: 0, roughness: 0.5, tile: [0, 0], tex: { a: 'decals1_cut' }, alphaCutoff: 0.5 },
  'decal-ground-p1': { color: [1, 1, 1], metallic: 0, roughness: 0.88, tile: [0, 0], tex: { a: 'decals1' }, shading: 'terrain' },
} satisfies Record<string, Spec>;

export type MatId = keyof typeof SPECS;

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
export const STONE_MATERIALS = ['gravel', 'gravel-fill'] as const satisfies readonly MatId[];

/**
 * The mean linear albedo of the gravel texture (public/assets/vehicle/gravel_albedo.png, every texel decoded from
 * sRGB; tests/unit/vehicle/groundTone.test.ts holds it to the file): a stone material's average albedo is its tint
 * times this.
 */
export const GRAVEL_ALBEDO_MEAN: Vec3Tuple = [0.2352, 0.1937, 0.1435];

/** Luminance of a lit lamp lens, cd/m^2 (PbrMaterialDef.emissive is scaled by MeshInstance.emissiveScale). */
export const LAMP_LUMINANCE = 6.0e5;
export const OBSTRUCTION_LUMINANCE = 2.0e4;

const cache = new Map<string, PbrMaterialDef>();

export function isMatId(id: string): id is MatId {
  return id in SPECS;
}

/** The PbrMaterialDef of a library material (one shared object per id). */
export function materialDef(id: MatId): PbrMaterialDef {
  let def = cache.get(id);
  if (def) return def;
  const s: Spec = SPECS[id];
  if (!s) throw new Error(`vehicle materials: unknown material "${String(id)}"`);
  const lum = id === 'lamp' ? LAMP_LUMINANCE : id === 'lamp-red' ? OBSTRUCTION_LUMINANCE : 1;
  def = {
    name: id,
    shading: s.shading ?? 'standard',
    baseColor: s.color,
    metallic: s.metallic,
    roughness: s.roughness,
    ...(s.emissive ? { emissive: [s.emissive[0] * lum, s.emissive[1] * lum, s.emissive[2] * lum] as Vec3Tuple } : {}),
    ...(s.clearcoat !== undefined ? { clearcoat: s.clearcoat, clearcoatRoughness: s.clearcoatRoughness ?? 0.1 } : {}),
    ...(s.anisotropy !== undefined ? { anisotropy: s.anisotropy } : {}),
    ...(s.doubleSided ? { doubleSided: true } : {}),
    ...(s.alphaCutoff !== undefined ? { alphaCutoff: s.alphaCutoff } : {}),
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
};

const means = new Map<MatId, PbrMaterialDef>();

/** A library material without its maps: their means in its numbers. It emits nothing (a lit lens is drawn for itself). */
export function meanMaterialDef(id: MatId): PbrMaterialDef {
  let def = means.get(id);
  if (def) return def;
  const s: Spec = SPECS[id];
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
  const s: Spec = SPECS[id];
  return s.tile && s.tile[0] > 0 ? 1 / s.tile[0] : 0;
}

export const MATERIAL_IDS = Object.keys(SPECS) as MatId[];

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

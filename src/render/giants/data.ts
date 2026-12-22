/**
 * The render data of a body without a surface (planet-render; request lead-19, approved 2026-12-08). A body gets a
 * DECK because its definition says `surface: 'none'` and has `render.deck` (a $ref to render/<id>.deck.json, checked
 * by the definitions' loader); it gets RINGS because it has `BodyDef.rings` (the radii) and `render.rings`. Nothing
 * here names a body. Every problem is an error that names the file: a missing or malformed map is said, never drawn
 * as a grey ball.
 */
import type { BodyDef, DeckRenderDef, RingRenderDef } from '@/core/contracts/defs';

/** The deck's detail below its map (round 3, item 1; detail.ts): `DeckRenderDef.detail`, checked by the loader. */
export type DeckDetail = DeckRenderDef['detail'];
export type DeckData = DeckRenderDef;
export type RingData = RingRenderDef;
export type ZonalWindTable = DeckRenderDef['zonalWind'];
export type RingPhase = RingRenderDef['phase'];

export interface GiantData {
  deck: DeckData;
  rings: RingData | null;
}

/** One map of a `<id>.maps.json` descriptor (the planet bake's). */
export interface MapDescriptor {
  path: string;
  width: number;
  height: number;
  format: string;
  kind: 'equirect' | 'radial';
  /** equirect: 'north'; column 0 at this longitude (deg), planetocentric latitude, east-positive longitude. */
  rowZero?: string;
  columnZeroLonDeg?: number;
  latitude?: string;
  /** radial: the strip's inner and outer radius (km), column 0 at the inner one; alpha = 1 - exp(-tau). */
  innerKm?: number;
  outerKm?: number;
  columnZero?: string;
  alpha?: string;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** The deck and rings of a body from its definition. Throws an Error that names the body's file. */
export function giantDataOf(def: BodyDef): GiantData {
  const deck = def.render.deck;
  if (!deck) throw new Error(`bodies/${def.id}.json: the body has surface 'none' and no render.deck: it has no deck`);
  return { deck, rings: def.render.rings ?? null };
}

/** One map of a descriptor file (`render/<id>.maps.json`, parsed JSON), checked for what the renderer relies on. */
export function mapOf(json: unknown, file: string, key: string, kind: MapDescriptor['kind']): MapDescriptor {
  const fail = (what: string): never => {
    throw new Error(`${file}: map "${key}": ${what}`);
  };
  if (!isObject(json) || !isObject(json['maps'])) fail('the descriptor has no "maps" section');
  const m = (json as { maps: Record<string, unknown> }).maps[key];
  if (!isObject(m)) fail('not in the descriptor');
  const d = m as unknown as MapDescriptor;
  if (typeof d.path !== 'string' || !finite(d.width) || !finite(d.height)) fail('path, width and height are required');
  if (d.kind !== kind) fail(`is a ${String(d.kind)} map, the renderer needs a ${kind} one`);
  if (kind === 'equirect') {
    if (d.rowZero !== 'north' || d.columnZeroLonDeg !== -180 || d.latitude !== 'planetocentric') fail('the renderer reads equirectangular maps with row 0 at the north pole, column 0 at -180 deg and planetocentric latitude');
  } else {
    if (!finite(d.innerKm) || !finite(d.outerKm) || !(d.outerKm > d.innerKm)) fail('a radial strip needs innerKm < outerKm');
    if (d.columnZero !== 'innerKm' || d.alpha !== 'normal opacity 1 - exp(-tau)') fail('the renderer reads a radial strip with column 0 at innerKm and alpha = normal opacity 1 - exp(-tau)');
  }
  return d;
}

/** The ring of a body that the strip describes: BodyDef.rings' entry, which must agree with the strip's radii (1 km). */
export function ringOf(def: BodyDef, strip: MapDescriptor, file: string): { innerRadius: number; outerRadius: number; opticalDepthScale: number } {
  const ring = def.rings?.[0];
  if (!ring) throw new Error(`${file}: rings are described for ${def.id}, whose definition has no rings`);
  if (Math.abs(ring.innerRadius - strip.innerKm! * 1000) > 1000 || Math.abs(ring.outerRadius - strip.outerKm! * 1000) > 1000) {
    throw new Error(`${file}: the strip spans ${strip.innerKm}..${strip.outerKm} km, the definition's ring ${ring.innerRadius / 1000}..${ring.outerRadius / 1000} km`);
  }
  return { innerRadius: ring.innerRadius, outerRadius: ring.outerRadius, opticalDepthScale: ring.opticalDepthScale };
}

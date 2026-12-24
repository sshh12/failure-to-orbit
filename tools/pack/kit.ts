/** THE KIT: what every picture needs whatever is in it: the materials with their maps, and the stars. */
import fs from 'node:fs';
import path from 'node:path';
import type { Vec3Tuple } from '../../src/core/math/vec3';
import { STAR_BYTES, type LiteMaterial } from '../../src/core/packs';
import { MATERIAL_IDS, materialDef, meanMaterialDef } from '../../src/render/vehicle/materials';
import { imageContents, type Layer } from './images';
import { contentHashOf } from './packer';
import { isMarking, MEAN, PAINTED } from './piece';
import { writePack, type BakedPack, type Content } from './writePack';

const MAP_SIDE = 512;
const STARS = 3000;
/** Floats of a star in data/sky/stars.f32: direction, illuminance (lux), colour, magnitude. */
const STAR_FLOATS = 8;

export interface KitSources {
  /** public/assets */
  assets: string;
  /** data/sky/stars.f32 */
  stars: string;
}

/** Half float of a number in its normal range; under it, 0. */
export function half(x: number): number {
  const f = new Float32Array([x]);
  const b = new Uint32Array(f.buffer)[0]!;
  const e = ((b >> 23) & 255) - 112;
  if (e <= 0) return 0;
  return ((b >>> 16) & 0x8000) | Math.min(0x7bff, (e << 10) + ((b & 0x7fffff) >> 13));
}

function starsContent(file: string): Content {
  const buf = fs.readFileSync(file);
  const all = new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length));
  const order = Array.from({ length: all.length / STAR_FLOATS }, (_, i) => i)
    .sort((a, b) => all[b * STAR_FLOATS + 3]! - all[a * STAR_FLOATS + 3]! || a - b)
    .slice(0, STARS);
  const out = Buffer.alloc(order.length * STAR_BYTES);
  order.forEach((star, i) => {
    const s = all.subarray(star * STAR_FLOATS, (star + 1) * STAR_FLOATS);
    const o = i * STAR_BYTES;
    for (let a = 0; a < 3; a++) out.writeInt16LE(Math.round(s[a]! * 32767), o + a * 2);
    out.writeUInt16LE(half(s[3]! * 1e6), o + 6);
    const most = Math.max(s[4]!, s[5]!, s[6]!);
    for (let a = 0; a < 3; a++) out[o + 8 + a] = Math.round((s[4 + a]! / most) * 255);
  });
  return { entry: { kind: 'stars', id: 'stars', count: order.length }, bytes: out };
}

/** The materials, and the maps they name in the order of their layers. */
function materialsAndMaps(assets: string): { list: LiteMaterial[]; colour: Layer[]; relief: Layer[] } {
  const colour: string[] = [];
  const relief: string[] = [];
  const layer = (of: string[], name: string): number => {
    const i = of.indexOf(name);
    return i >= 0 ? i : of.push(name) - 1;
  };
  const list: LiteMaterial[] = [];
  for (const id of MATERIAL_IDS) {
    const d = materialDef(id);
    const { baseColor, normal, orm } = d.textures ?? {};
    const common = { coat: d.clearcoat ?? 0, emissive: d.emissive ?? ([0, 0, 0] as Vec3Tuple), paint: id === (PAINTED as string) ? 1 : 0 };
    list.push({
      id,
      color: d.baseColor,
      metallic: d.metallic,
      roughness: d.roughness,
      ...common,
      map: baseColor ? layer(colour, baseColor) : -1,
      normal: normal || orm ? layer(relief, `${normal ?? ''}|${orm ?? ''}`) : -1,
      cut: (d.alphaCutoff ?? 0) > 0,
    });
    if (isMarking(id)) continue;
    const m = meanMaterialDef(id);
    list.push({ id: id + MEAN, color: m.baseColor, metallic: m.metallic, roughness: m.roughness, ...common, map: -1, normal: -1, cut: false });
  }
  const at = (name: string): string => path.join(assets, name);
  return {
    list,
    colour: colour.map((c) => ({ colour: at(c) })),
    relief: relief.map((r) => {
      const [normal, orm] = r.split('|') as [string, string];
      return { ...(normal ? { normal: at(normal) } : {}), ...(orm ? { orm: at(orm) } : {}) };
    }),
  };
}

/** What a kit made now would be made from. */
export function kitPrint(from: KitSources): string {
  const { list, colour, relief } = materialsAndMaps(from.assets);
  const files = [...colour, ...relief].flatMap((l) => Object.values(l) as string[]);
  return contentHashOf(Buffer.from(JSON.stringify([list, MAP_SIDE, STARS, ...[...files, from.stars].map((f) => contentHashOf(fs.readFileSync(f)))])));
}

export function bakeKit(from: KitSources): BakedPack {
  const { list, colour, relief } = materialsAndMaps(from.assets);
  return writePack(
    'kit',
    [
      { entry: { kind: 'materials', id: 'materials', list }, bytes: new Uint8Array(0) },
      ...imageContents([
        { id: 'colour', size: MAP_SIDE, layers: colour, space: 'srgb', codec: 'avif', quality: 50 },
        { id: 'relief', size: MAP_SIDE, layers: relief, space: 'linear', codec: 'avif', quality: 40 },
      ]),
      starsContent(from.stars),
    ],
    { looks: {}, ground: null },
  );
}

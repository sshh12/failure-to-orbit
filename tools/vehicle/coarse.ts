/**
 * The reduced copies of the vehicle's and the launch complex's textures: beside every
 * map `public/assets/vehicle/<name>.png` a map `public/assets/vehicle/coarse/<name>.png` with a quarter of the
 * side, each texel the mean of 4 x 4 texels of the baked map (colour maps in linear light). A page draws a
 * craft from the reduced copies first and replaces them in place (src/render/core/mesh/textureLoads.ts).
 *
 * No new source: a reduced copy is made from the pixels of the bake itself, by the tool that bakes the map
 * (bake-textures.ts, bake-decals.ts, decal-coverage.ts each call `writeCoarse` for what they write), or for
 * maps that are already baked from the baked files as they are:
 *
 *   node tools/dev/heavy.mjs --class=bake -- npx tsx tools/vehicle/bake-textures.ts --coarse
 *
 * `coarseProblems` is the check that the copies on disk are the reductions of the maps on disk
 * (tools/vehicle/coarse.test.ts runs it): a map baked again without its copy is found there.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { COARSE_TEXTURE_DIVISOR, coarseTextureFile, materialTextureColour } from '../../src/render/vehicle/materials';
import { Image, reduced } from './texlib';

/** public/assets: the library's texture files are relative to it. */
export const ASSETS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'public', 'assets');

/** The library's name of a baked map in public/assets/vehicle (`vehicle/<name>.png`). */
export const libraryFile = (name: string): string => `vehicle/${name}.png`;

/**
 * Write the reduced copy of the library texture `file` (`vehicle/<name>.png`): from `img` when the caller has
 * just baked it, else from the baked file. Returns the copy's path, size and bytes.
 */
export function writeCoarse(file: string, img?: Image): { path: string; width: number; height: number; bytes: number } {
  const colour = materialTextureColour().get(file);
  if (colour === undefined) throw new Error(`coarse: "${file}" is not a texture of the material library (src/render/vehicle/materials.ts)`);
  const small = reduced(img ?? Image.read(path.join(ASSETS_DIR, file)), COARSE_TEXTURE_DIVISOR, colour);
  const out = path.join(ASSETS_DIR, coarseTextureFile(file));
  return { path: out, width: small.w, height: small.h, bytes: small.save(out) };
}

/**
 * What is wrong with the reduced copies on disk, one line a finding; empty when every library texture has its
 * copy and the copy is the reduction of the map as it is on disk, texel for texel.
 */
export function coarseProblems(): string[] {
  const problems: string[] = [];
  const colour = materialTextureColour();
  for (const [file, isColour] of colour) {
    const full = path.join(ASSETS_DIR, file);
    const copy = path.join(ASSETS_DIR, coarseTextureFile(file));
    if (!fs.existsSync(full)) {
      problems.push(`${file}: the map is not baked`);
      continue;
    }
    if (!fs.existsSync(copy)) {
      problems.push(`${coarseTextureFile(file)}: missing (bake it: npx tsx tools/vehicle/bake-textures.ts --coarse)`);
      continue;
    }
    const want = reduced(Image.read(full), COARSE_TEXTURE_DIVISOR, isColour);
    const have = Image.read(copy);
    if (have.w !== want.w || have.h !== want.h) {
      problems.push(`${coarseTextureFile(file)}: ${have.w} x ${have.h}, the map's reduction is ${want.w} x ${want.h}`);
      continue;
    }
    if (have.withAlpha !== want.withAlpha) problems.push(`${coarseTextureFile(file)}: ${have.withAlpha ? 'has' : 'lacks'} the alpha channel the map ${want.withAlpha ? 'has' : 'lacks'}`);
    let differ = 0;
    for (let i = 0; i < want.data.length; i++) if (want.data[i] !== have.data[i]) differ++;
    if (differ > 0) problems.push(`${coarseTextureFile(file)}: ${differ} values differ from the reduction of the map on disk (the map was baked again without its copy)`);
  }
  // A copy without a map of the library is a file nobody asks for.
  const dir = path.join(ASSETS_DIR, 'vehicle', 'coarse');
  if (fs.existsSync(dir)) {
    for (const f of fs.readdirSync(dir)) if (!colour.has(`vehicle/${f}`)) problems.push(`vehicle/coarse/${f}: no texture of the material library has this copy`);
  }
  return problems;
}

/** Write the reduced copy of every library texture from the baked files; prints one line a map. */
export function writeAllCoarse(log: (line: string) => void): { files: number; fullBytes: number; coarseBytes: number } {
  let fullBytes = 0;
  let coarseBytes = 0;
  let files = 0;
  for (const file of [...materialTextureColour().keys()].sort()) {
    const full = fs.statSync(path.join(ASSETS_DIR, file)).size;
    const c = writeCoarse(file);
    fullBytes += full;
    coarseBytes += c.bytes;
    files++;
    log(`${coarseTextureFile(file)}  ${c.width}x${c.height}  ${(c.bytes / 1024).toFixed(0)} KiB  (the map ${(full / 1024).toFixed(0)} KiB)`);
  }
  return { files, fullBytes, coarseBytes };
}

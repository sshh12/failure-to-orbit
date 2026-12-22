/**
 * THE FILE SET OF A CLIENT BUILD: the terrain's material sets, the
 * vehicle's textures, the cockpit's and the sound, as packs.
 *
 * Those files are made WITH the program (a material set's `set.json` carries what the shader's uniforms read;
 * a material names its textures), so a pack of them is right only for the build it was packed from. The set
 * `assets` of 2026-11-12 was packed from public/assets of the working tree of that day and named by nothing:
 * 54 of its 143 terrain and vehicle files differ from today's and ten of today's are not in it.
 *
 * So the set is PER BUILD:
 *   - packed from the build's own directory, `<build>/assets/**` - the data in its subdirectories, not the
 *     program chunks beside them (`npx tsx tools/pack/cli.ts files --build=data/stack/client/<hash>`);
 *   - NAMED BY THE BUILD: `assets-<build>`, the `build` of the endpoint document, so a page asks for the set of
 *     its own build and cannot be answered with another's;
 *   - CHECKED AGAINST THE BUILD: `cli.ts check --sets=assets-<build>` reads every file back and compares it with
 *     the build's, byte for byte; without a clean check `upload` refuses the set (verify.ts `assertReleasable`).
 * The delivery of these files stays the client build's static files; the
 * packed set is for a loader that reads through the page's pack reader.
 */
import fs from 'node:fs';
import path from 'node:path';
import { packedSets } from './packer';

export const BUILD_SET_PREFIX = 'assets-';

/** The name of the file set of the client build `build` (the endpoint document's `build`). */
export const buildSetName = (build: string): string => `${BUILD_SET_PREFIX}${build}`;

/** The build a set is the file set of, or null for any other set. */
export const buildOfSet = (set: string): string | null => (set.startsWith(BUILD_SET_PREFIX) ? set.slice(BUILD_SET_PREFIX.length) : null);

/** The data of a build's `assets` directory: what lies in its subdirectories. The program's chunks and their maps lie at its top. */
export const isBuildData = (relPath: string): boolean => relPath.includes('/');

/**
 * Remove the local file sets of builds other than `keep` (whole directories; never a bucket). data/packs holds
 * the sets of the builds that are on disk, as data/stack holds the two most recent builds.
 */
export function pruneBuildSets(out: string, keep: readonly string[]): string[] {
  const removed: string[] = [];
  for (const s of packedSets(out)) {
    const build = buildOfSet(s.set);
    if (build === null || keep.includes(build)) continue;
    fs.rmSync(path.join(out, s.set), { recursive: true, force: true });
    removed.push(s.set);
  }
  return removed;
}

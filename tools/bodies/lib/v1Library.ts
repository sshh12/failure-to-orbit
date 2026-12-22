/**
 * The body library as it shipped BEFORE the activation of the Sun-rooted set: the Earth
 * at the root, the Moon, the Sun as a light. Its three body files are kept under tools/bodies/reference/v1/bodies
 * (written once by tools/bodies/activate.mjs from the files the activation replaced) and every other file is the
 * live library's: the sites, the vehicles, the scenarios, the render and terrain sections the body files refer to.
 *
 * It exists for comparisons only (the Sun's direction at the Earth, the Moon's place, the mission's start, the
 * terrain provider's cost at three bodies): nothing that ships reads it.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fsDefSource } from '../../../src/core/defs/fsSource';
import type { DefSource } from '../../../src/core/defs/loader';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

/** The reference kept in the repository. */
export const V1_REFERENCE_ROOT = path.join(repoRoot, 'tools', 'bodies', 'reference', 'v1');

const isBodyFile = (file: string): boolean => file.startsWith('bodies/');

/**
 * A defs source of the library before the activation: `bodies/` is the reference's (and nothing else is listed
 * there), every other path is read from `defsRoot`.
 */
export function v1LibrarySource(defsRoot: string = path.join(repoRoot, 'data', 'defs'), referenceRoot: string = V1_REFERENCE_ROOT): DefSource {
  const live = fsDefSource(defsRoot);
  const v1 = fsDefSource(referenceRoot);
  let listing: Promise<string[]> | null = null;
  return {
    list() {
      listing ??= Promise.all([live.list(), v1.list()]).then(([l, r]) => {
        const bodies = r.filter(isBodyFile);
        if (bodies.length === 0) throw new Error(`${referenceRoot}: no body file of the library before the activation (node tools/bodies/activate.mjs --reference-only writes them on a library that is not activated)`);
        return [...l.filter((f) => !isBodyFile(f)), ...bodies].sort();
      });
      return listing;
    },
    read(file) {
      return isBodyFile(file) ? v1.read(file) : live.read(file);
    },
  };
}

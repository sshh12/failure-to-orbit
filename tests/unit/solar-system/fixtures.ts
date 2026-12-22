/**
 * Shared fixtures of the solar-system suites: the library of before the activation ("shipped": three bodies, the
 * Earth at the root; kept under tools/bodies/reference/v1) and the Sun-rooted library of 32 bodies ("staged": the
 * live library of data/defs since the activation), each with its body system, built once per worker.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DefLibrary } from '../../../src/core/contracts/defs';
import { fsDefSource } from '../../../src/core/defs/fsSource';
import { loadDefs } from '../../../src/core/defs/loader';
import { createBodySystem, type BodySystem } from '../../../src/sim/bodies/bodySystem';
import { v1LibrarySource } from '../../../tools/bodies/lib/v1Library';

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

/** The 32 bodies of ARCHITECTURE 8.1, by name. */
export const BODY_LIST = [
  'sun',
  'mercury',
  'venus',
  'earth',
  'mars',
  'jupiter',
  'saturn',
  'uranus',
  'neptune',
  'moon',
  'phobos',
  'deimos',
  'io',
  'europa',
  'ganymede',
  'callisto',
  'mimas',
  'enceladus',
  'tethys',
  'dione',
  'rhea',
  'titan',
  'iapetus',
  'miranda',
  'ariel',
  'umbriel',
  'titania',
  'oberon',
  'triton',
  'ceres',
  'pluto',
  'charon',
] as const;

export interface World {
  defs: DefLibrary;
  system: BodySystem;
}

let shipped: Promise<World> | null = null;
let staged: Promise<World> | null = null;

/**
 * The library as it shipped BEFORE the activation of the Sun-rooted set (Earth at the root, the Moon, the Sun a
 * light): its three body files are kept under tools/bodies/reference/v1 and every other file is data/defs's
 * (tools/bodies/lib/v1Library.ts). The suites compare the Sun-rooted library with it.
 */
export function loadShipped(): Promise<World> {
  shipped ??= loadDefs(v1LibrarySource(path.join(repoRoot, 'data', 'defs'))).then((defs) => ({ defs, system: createBodySystem(defs) }));
  return shipped;
}

/**
 * The Sun-rooted library of 32 bodies. SINCE THE ACTIVATION it is the LIVE library:
 * data/defs by itself, as the game and the server load it. The suites still call it "staged", which it was until
 * then (data/staged laid over data/defs by the loader's overlay source); libraryState.test.ts holds which state
 * data/defs is in and every staged file to its live copy.
 */
export function loadStaged(): Promise<World> {
  staged ??= loadDefs(fsDefSource(path.join(repoRoot, 'data', 'defs'))).then((defs) => ({ defs, system: createBodySystem(defs) }));
  return staged;
}

/** UT (s since J2000.0 treated as UTC) of a UTC calendar instant. */
export function utOf(year: number, month: number, day: number, hour = 0, minute = 0, second = 0): number {
  return (Date.UTC(year, month - 1, day, hour, minute, second) - Date.UTC(2000, 0, 1, 12, 0, 0)) / 1000;
}

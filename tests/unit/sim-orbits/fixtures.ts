/** Shared fixtures for the sim-orbits cross-module tests: the real definition library and its body system. */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DefLibrary } from '../../../src/core/contracts/defs';
import { fsDefSource } from '../../../src/core/defs/fsSource';
import { loadDefs } from '../../../src/core/defs/loader';
import { createBodySystem, type BodySystem } from '../../../src/sim/bodies/bodySystem';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

let cached: Promise<{ defs: DefLibrary; system: BodySystem }> | null = null;

export function loadWorld(): Promise<{ defs: DefLibrary; system: BodySystem }> {
  cached ??= loadDefs(fsDefSource(path.join(repoRoot, 'data', 'defs'))).then((defs) => ({ defs, system: createBodySystem(defs) }));
  return cached;
}

/** UT (s since J2000.0 = 2000-01-01T12:00:00, treated as UTC) of a UTC calendar instant. */
export function utOf(year: number, month: number, day: number, hour = 0, minute = 0, second = 0): number {
  return (Date.UTC(year, month - 1, day, hour, minute, second) - Date.UTC(2000, 0, 1, 12, 0, 0)) / 1000;
}

/**
 * The body the suites fly about (the Earth), its first attractor child (the Moon) and the star, discovered from
 * data BY ROLE. `root` is the LAUNCH BODY: the body of the library's launch sites. Until the activation of the
 * Sun-rooted set that was the root of the body tree, hence the name; since then the
 * tree's root is the star and the launch body is one of its planets. The numbers the suites hold are unchanged.
 */
export function mainIds(system: BodySystem): { root: string; moon: string; star: string } {
  const site = Object.values(system.defs.sites)[0];
  if (!site) throw new Error('fixture: the library has no launch site');
  const root = site.bodyId;
  const moon = system.body(root).childIds[0];
  if (!moon) throw new Error('fixture: the launch body has no attractor child');
  return { root, moon, star: system.starId };
}

export { repoRoot };

/**
 * Bodies BY ROLE (engine code names no body).
 *
 * The ROOT of the body tree (`DefLibrary.rootBodyId`) is whatever the library's tree hangs from: the Earth in
 * the three-body library of v1, the Sun in the library of the whole solar system. It is NOT "the body the
 * player starts on", and presentation code, a lab or a fake that wants that body asks for it here:
 *
 *   the HOME body   the body of the library's launch sites (the pads, and with them the ocean, the air and
 *                   the ground a scene at home needs);
 *   a MOON of it    an attractor child of that body;
 *   the STAR        the body that gives light (`BodyDef.emission`); a snapshot states it as `starId`.
 *
 * A scene that has a site of its own uses that site's `bodyId`; these functions are for the code that has
 * none. They agree with `launchBodyOf` of src/sim/nav/reach.ts (the first site in id order) and with the
 * body system's star (the one body with `emission`).
 */
import type { DefLibrary } from '../contracts/defs';

/**
 * The home body of a library: the body of its launch sites (the first site in id order). A library without a
 * site (a test's fixture of one body) has no home by role, and the root of its tree stands in.
 */
export function homeBodyId(defs: DefLibrary): string {
  const first = Object.keys(defs.sites).sort()[0];
  return first === undefined ? defs.rootBodyId : defs.sites[first]!.bodyId;
}

/** The moons of a body: its attractor children, in id order (empty when it has none). */
export function moonsOf(defs: DefLibrary, bodyId: string): string[] {
  return Object.values(defs.bodies)
    .filter((b) => b.parent === bodyId && b.gravityRole === 'attractor')
    .map((b) => b.id)
    .sort();
}

/** The first moon of the home body in id order; null when it has none. */
export function homeMoonId(defs: DefLibrary): string | null {
  return moonsOf(defs, homeBodyId(defs))[0] ?? null;
}

/** The star of a library: its light-giving body (the first in id order with `emission`); null when it has none. */
export function starBodyId(defs: DefLibrary): string | null {
  return (
    Object.values(defs.bodies)
      .filter((b) => b.emission !== null)
      .map((b) => b.id)
      .sort()[0] ?? null
  );
}

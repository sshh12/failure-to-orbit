/**
 * THE SKY'S FAR IMAGES ARE THE BRIGHTEST BODIES, NOT THE FIRST OF THE SNAPSHOT (review 1 of bodies-activation,
 * finding 3). The sky draws at most MAX_FAR_IMAGES bodies as far images. On the library of 32 bodies 31 qualify
 * in a hemisphere, and the feature took the first sixteen of the snapshot's order (the tree from the star,
 * children by id): seven moons of one giant, two of another, and not the brightest planet of the night sky,
 * which stands last in that order (missing in a third of its dark samples of the first year).
 *
 * Held here:
 *   - the choice itself (`brightestFarImages`): the brightest, equal ones by id, in the candidates' own order;
 *     with no more candidates than images the candidates untouched;
 *   - A YEAR FROM THE HOME PAD on the live library, every 20 minutes, the camera looking straight at each body
 *     in turn that the eye could see: every body brighter than magnitude 6 that qualifies for a far image (the
 *     feature's own conditions: no star, farther than four radii, in front of the camera's plane, a far
 *     image's weight above 0) is among the images - the five planets of the naked eye and the home body's moon
 *     by name where the library has them - and by the snapshot's order the brightest of them was not.
 *
 * The candidates are gathered here as src/render/sky/feature.ts gathers them (`prepareImpostors`), each with the
 * light of the Lambert sphere of its geometric albedo: the feature's own figure for every body without a Hapke
 * surface up to the colour of the sunlight and an eclipse.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { BodySnapshot } from '@/core/contracts/sim';
import { homeBodyId, homeMoonId, starBodyId } from '@/core/defs/home';
import { quat, v3, type Vec3 } from '@/core/math';
import { brightestFarImages, impostorWeight, lambertSphereIlluminance, MAX_FAR_IMAGES } from '@/render/sky/photometry';
import { createBodySystem } from '@/sim/bodies';
import { loadLibrary } from '../../../tools/sim/realWorld';

let defs: DefLibrary;

beforeAll(async () => {
  defs = await loadLibrary();
});

const DEG = Math.PI / 180;
/** Apparent magnitude of an illuminance in lux (the Sun's -26.74 at 133,000 lux). */
const magnitude = (lux: number): number => -14.18 - 2.5 * Math.log10(lux);
/** The picture the candidates are judged for: 1080 lines, the chase camera's field of view. */
const PX_ANGLE = (2 * Math.tan((55 * DEG) / 2)) / 1080;

interface Candidate {
  id: string;
  illuminance: number;
}

/** The feature's candidates for a camera at `cam` (ROOT, m) looking along `forward`, each with its light at the camera. */
function candidatesAt(bodies: readonly BodySnapshot[], starId: string, cam: Vec3, forward: Vec3): Candidate[] {
  const emission = defs.bodies[starId]!.emission!;
  const out: Candidate[] = [];
  for (const b of bodies) {
    if (b.id === starId) continue;
    const def = defs.bodies[b.id]!;
    const rel = v3.sub(b.rRoot, cam);
    const dist = v3.len(rel);
    if (dist < 4 * def.radius) continue;
    const dir = v3.scale(rel, 1 / dist);
    const cosOff = v3.dot(dir, forward);
    if (cosOff < 0.05) continue;
    const diameterPx = (2 * Math.asin(def.radius / dist)) / (PX_ANGLE * cosOff ** 1.5);
    const phase = v3.angle(b.sunDir, v3.neg(dir));
    if (impostorWeight(diameterPx, phase) <= 0) continue;
    const eSun = emission.illuminance * (emission.refDistance / b.sunDistance) ** 2;
    out.push({ id: b.id, illuminance: lambertSphereIlluminance(eSun, def.render.geometricAlbedo, def.radius, dist, phase) });
  }
  return out;
}

describe("the sky's far images", () => {
  it('the choice: the brightest, equal ones by id, in the order of the candidates; no more candidates than images are the candidates', () => {
    const c = (id: string, illuminance: number): Candidate => ({ id, illuminance });
    const list = [c('faint-first', 1e-9), c('b', 2e-6), c('bright', 5e-3), c('a', 2e-6), c('no-light', Number.NaN), c('dim', 1e-7)];
    expect(brightestFarImages(list, 2).map((x) => x.id)).toEqual(['bright', 'a']);
    expect(brightestFarImages(list, 3).map((x) => x.id)).toEqual(['b', 'bright', 'a']);
    expect(brightestFarImages(list, 5).map((x) => x.id)).toEqual(['faint-first', 'b', 'bright', 'a', 'dim']);
    expect(brightestFarImages(list, 6)).toEqual(list);
    expect(brightestFarImages(list, 60)).toEqual(list);
    expect(brightestFarImages(list, 0)).toEqual([]);
    expect(brightestFarImages([], 4)).toEqual([]);
    // The default count is the feature's.
    const many = Array.from({ length: 40 }, (_, i) => c(`body-${String(i).padStart(2, '0')}`, i + 1));
    expect(brightestFarImages(many).map((x) => x.id)).toEqual(many.slice(40 - MAX_FAR_IMAGES).map((x) => x.id));
  });

  it('a year from the home pad: every body the eye could see is among the images whenever it qualifies, the planets of the naked eye and the moon among them; by the snapshot\'s order the brightest planet was not', () => {
    const system = createBodySystem(defs);
    const star = starBodyId(defs)!;
    const home = homeBodyId(defs);
    const moon = homeMoonId(defs)!;
    const site = Object.values(defs.sites)
      .filter((s) => s.bodyId === home)
      .sort((a, b) => (a.id < b.id ? -1 : 1))[0]!;
    const lat = site.location.latDeg * DEG;
    const lon = site.location.lonDeg * DEG;
    const startUt = defs.scenarios['lunar-direct']!.startUt;
    const named = ['mercury', 'venus', 'mars', 'jupiter', 'saturn', moon].filter((id) => defs.bodies[id] !== undefined);
    const stat = new Map<string, { samples: number; missed: number; missedBySnapshotOrder: number; brightest: number }>();
    let most = 0;
    for (let k = 0; k < 365 * 72; k++) {
      const ut = startUt + k * 1200;
      const all = system.buildBodySnapshots(ut);
      const o = all.find((b) => b.id === home)!.rRoot;
      const bodies = all.map((b) => ({ ...b, rRoot: v3.sub(b.rRoot, o) }));
      const up = quat.rotate(system.orientation(home, ut), { x: Math.cos(lat) * Math.cos(lon), y: Math.cos(lat) * Math.sin(lon), z: Math.sin(lat) });
      const cam = v3.scale(up, defs.bodies[home]!.radius + 50);
      // Every body that is up and that the eye could see from here, looked at in turn.
      const everywhere = candidatesAt(bodies, star, cam, up).length; // (only a count for the report below)
      most = Math.max(most, everywhere);
      for (const b of bodies) {
        if (b.id === star || b.id === home) continue;
        const to = v3.sub(b.rRoot, cam);
        const forward = v3.normalize(to);
        if (v3.dot(forward, up) <= 0) continue; // under the horizon
        const candidates = candidatesAt(bodies, star, cam, forward);
        const self = candidates.find((c) => c.id === b.id);
        if (!self || !(magnitude(self.illuminance) < 6)) continue;
        const drawn = brightestFarImages(candidates).some((c) => c.id === b.id);
        const bySnapshotOrder = candidates.slice(0, MAX_FAR_IMAGES).some((c) => c.id === b.id);
        const s = stat.get(b.id) ?? { samples: 0, missed: 0, missedBySnapshotOrder: 0, brightest: 99 };
        s.samples++;
        if (!drawn) s.missed++;
        if (!bySnapshotOrder) s.missedBySnapshotOrder++;
        s.brightest = Math.min(s.brightest, magnitude(self.illuminance));
        stat.set(b.id, s);
      }
    }
    // Each named body was seen in the year, and no body the eye could see was ever left out.
    for (const id of named) expect(stat.get(id)?.samples ?? 0, `${id}: samples above the horizon and brighter than magnitude 6`).toBeGreaterThan(100);
    for (const [id, s] of stat) expect(s.missed, `${id}: of ${s.samples} samples (brightest magnitude ${s.brightest.toFixed(1)}), not among the images`).toBe(0);
    // What the test is for: where more bodies qualify than there are images, the snapshot's order left the
    // brightest planet out (it stands last among the bodies round the star).
    if (most > MAX_FAR_IMAGES) {
      const planets = [...stat].filter(([id]) => defs.bodies[id]!.parent === star);
      const brightest = planets.sort((a, b) => a[1].brightest - b[1].brightest)[0]!;
      expect(brightest[1].missedBySnapshotOrder / brightest[1].samples, `${brightest[0]}: left out by the snapshot's order`).toBeGreaterThan(0.2);
    }
  }, 120_000);
});

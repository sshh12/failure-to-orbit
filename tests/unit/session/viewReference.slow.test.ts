/**
 * The session's snapshots at 200 recorded states of a fixed drive (viewReference.ts), every block of every state by the
 * bits of its numbers: a change of the simulation or of the snapshot that nobody meant shows here. A change that is
 * meant is recorded again: drive the three-body library with the frozen starts, as the last tests below do, look at
 * where the differences begin and that they are the change's, and write the samples over viewReference.json.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary, ScenarioDef } from '@/core/contracts/defs';
import { homeBodyId, starBodyId } from '@/core/defs/home';
import { loadDefs } from '@/core/defs/loader';
import { v3 } from '@/core/math/vec3';
import { v1LibrarySource } from '../../../tools/bodies/lib/v1Library';
import { loadLibraryOver } from '../../../tools/sim/realWorld';
import { loadLibrary } from './fixtures';
import { driveAll, firstDifference, VIEW_BLOCKS, VIEW_SCENARIOS, type ViewBlock, type ViewReference, type ViewSample, type ViewValues } from './viewReference';

const file = path.join(path.dirname(fileURLToPath(import.meta.url)), 'viewReference.json');
const reference = JSON.parse(fs.readFileSync(file, 'utf8')) as ViewReference;

/**
 * The starts in flight are frozen beside the recording (viewReference.starts/): the library's own are captures of the mission's
 * flight and are captured again when that changes, and this test holds what the code makes of a GIVEN start.
 */
const RECORDED_STARTS = VIEW_SCENARIOS.filter((id) => id.startsWith('qa-'));

function withRecordedStarts(defs: DefLibrary): DefLibrary {
  const scenarios: Record<string, ScenarioDef> = { ...defs.scenarios };
  for (const id of RECORDED_STARTS) {
    const frozen = JSON.parse(fs.readFileSync(path.join(path.dirname(file), 'viewReference.starts', `${id}.json`), 'utf8')) as ScenarioDef;
    if (frozen.id !== id) throw new Error(`viewReference.starts/${id}.json is not the scenario "${id}"`);
    scenarios[id] = frozen;
  }
  return { ...defs, scenarios };
}

/**
 * The recording's library has three bodies with the Earth at the root. Where the Sun is the root two blocks differ:
 * there are more bodies, and a body's place is the difference of two heliocentric positions, rounded at 1 AU. Those two
 * are compared by value with the same drive of the three-body library, within the bounds below; every other block by its bits.
 */
const BY_VALUE: readonly ViewBlock[] = ['bodies', 'navball'];
const BOUND = { position: 1e-4, velocity: 1e-11, marker: 1e-12 };
const STAGED = path.join(path.dirname(file), '..', '..', '..', 'data', 'staged');

describe('snapshots of a recorded drive', () => {
  let defs: DefLibrary;
  let got: ViewSample[];
  /** True when the live library is rooted at the star: its hashes of the two blocks above are not the recording's. */
  let sunRooted: boolean;
  const gotValues: ViewValues[] = [];
  beforeAll(async () => {
    const live = await loadLibrary();
    sunRooted = live.rootBodyId !== homeBodyId(live);
    defs = withRecordedStarts(live);
    got = await driveAll(defs, gotValues);
  }, 240_000);

  it('the recording holds 200 states, presentation snapshots and several vessels among them', () => {
    expect(reference.samples.length).toBe(200);
    expect(reference.samples.filter((s) => s.kind === 'snapshot').length).toBeGreaterThan(50);
    expect(reference.samples.filter((s) => s.vessels > 1).length).toBeGreaterThan(50);
    for (const s of reference.samples) expect(Object.keys(s.blocks).sort()).toEqual([...VIEW_BLOCKS].sort());
  });

  it('every block of every state equals the recording', () => {
    expect(firstDifference(reference.samples, got, sunRooted ? BY_VALUE : [])).toBeNull();
  });

  it('on the library rooted at the star only the body list and the navball differ from the three-body library: by value, body by body, within the rounding of 1 AU', async () => {
    // The other library: the Sun-rooted one where the live library has three bodies (the staged bodies laid over
    // it), the three-body one where the live library is Sun-rooted (kept by tools/bodies for this comparison).
    if (!sunRooted && !fs.existsSync(path.join(STAGED, 'bodies'))) return; // one library only: nothing to hold against
    const other = withRecordedStarts(sunRooted ? await loadDefs(v1LibrarySource()) : await loadLibraryOver());
    const otherValues: ViewValues[] = [];
    const otherGot = await driveAll(other, otherValues);
    const [three, whole] = sunRooted ? [{ defs: other, got: otherGot, values: otherValues }, { defs, got, values: gotValues }] : [{ defs, got, values: gotValues }, { defs: other, got: otherGot, values: otherValues }];
    expect(whole.defs.rootBodyId).not.toBe(homeBodyId(whole.defs));
    expect(three.defs.rootBodyId).toBe(homeBodyId(three.defs));
    // The three-body library is the recording's, whichever library is live; and block by block the two libraries
    // are equal to the bit but for the two blocks compared by value below.
    expect(firstDifference(reference.samples, three.got, [])).toBeNull();
    expect(firstDifference(three.got, whole.got, BY_VALUE)).toBeNull();
    const [home, star] = [homeBodyId(three.defs), starBodyId(three.defs)!];
    const worst = { position: 0, velocity: 0, marker: 0 };
    for (let i = 0; i < three.values.length; i++) {
      const [t, w] = [three.values[i]!, whole.values[i]!];
      const where = `sample ${i}`;
      expect(w.bodies.length, where).toBeGreaterThan(t.bodies.length);
      for (const a of t.bodies) {
        const b = w.bodies.find((x) => x.id === a.id)!;
        expect(b, `${where}: ${a.id}`).toBeDefined();
        const [dr, dv] = [v3.dist(a.rRoot, b.rRoot), v3.dist(a.vRoot, b.vRoot)];
        worst.position = Math.max(worst.position, dr);
        worst.velocity = Math.max(worst.velocity, dv);
        if (a.id === star) {
          // The star's place and velocity: the same numbers (the home body keeps the Almanac formula, inverted). Its
          // own orientation, spin and `sunDir` are the star's rotation and a direction to itself: not held.
          expect([dr, dv], `${where}: the star`).toEqual([0, 0]);
          continue;
        }
        expect(dr, `${where}: ${a.id} rRoot`).toBeLessThanOrEqual(BOUND.position);
        expect(dv, `${where}: ${a.id} vRoot`).toBeLessThanOrEqual(BOUND.velocity);
        expect([b.qFixedToRoot, b.spinRoot, b.sunDir, b.sunDistance], `${where}: ${a.id}`).toEqual([a.qFixedToRoot, a.spinRoot, a.sunDir, a.sunDistance]);
        if (a.id === home) {
          // By design: the home body goes round the star and has a sphere of influence there.
          expect([a.orbit, a.soiRadius], where).toEqual([null, null]);
          expect(b.orbit, where).not.toBeNull();
          expect(b.soiRadius, where).toBeGreaterThan(0);
        } else expect([b.orbit, b.soiRadius], `${where}: ${a.id}`).toEqual([a.orbit, a.soiRadius]);
      }
      const { markers: tm, ...tRest } = t.navball;
      const { markers: wm, ...wRest } = w.navball;
      expect(wRest, `${where}: navball`).toEqual(tRest);
      for (const key of Object.keys(tm) as (keyof typeof tm)[]) {
        const [x, y] = [tm[key], wm[key]];
        if ((key !== 'target' && key !== 'antiTarget') || x === null || y === null) {
          expect(y, `${where}: navball.markers.${key}`).toEqual(x);
          continue;
        }
        const d = Math.max(Math.abs(x.x - y.x), Math.abs(x.y - y.y), Math.abs(x.z - y.z));
        worst.marker = Math.max(worst.marker, d);
        expect(d, `${where}: navball.markers.${key}`).toBeLessThanOrEqual(BOUND.marker);
      }
    }
    // The bounds are not idle: the rounding is there (and three orders under them).
    expect(worst.position).toBeGreaterThan(0);
    expect(worst.position).toBeLessThan(1e-4);
  }, 240_000);

  it('a single changed block is found and named', () => {
    const bent = got.map((s) => ({ ...s, blocks: { ...s.blocks } }));
    bent[137]!.blocks.readouts = '0000000000000000';
    expect(firstDifference(reference.samples, bent, sunRooted ? BY_VALUE : [])).toMatch(/sample 137 .*block "readouts" differs/);
  });
});

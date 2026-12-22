/**
 * The session's snapshots against the wave-3 World's at 200 recorded states (viewReference.ts): every
 * block of every state, numbers by their bits. The blocks of the snapshot are built by src/sim/view since
 * island-core; this is the proof that the move changed nothing a consumer reads.
 *
 * WHAT CHANGES BY DESIGN IS PUT IN, NOT RECORDED (`BY_DESIGN`, each entry with its reason). WHAT A RECORDER WOULD NEED
 * TO RECORD THIS REFERENCE AGAIN BY THIS TEST'S OWN DRIVE (not built; the lead's note of 2026-12-08, request
 * session-switch-13): viewReference.record.ts ran once and refuses to overwrite, and it drives `loadLibrary()` - the
 * live library, rooted at the star (its body list and navball differ in all 200 states) and without the frozen QA
 * starts. A recorder of this test's states would (1) drive what the test drives: `withRecordedStarts` over the
 * THREE-BODY library of the recording (`loadDefs(v1LibrarySource())`), twice, and refuse when the two differ;
 * (2) first write the diff of old against new, every sample and every block (as
 * out/scratch/session-switch/leave-round/viewdiff.ts does), and refuse unless the states that differ are exactly the
 * BY_DESIGN entries, each block and each vessel count; (3) then write the new recording with a note naming every reason
 * it takes in, and empty BY_DESIGN in the same commit (its `is` values become the recording's); (4) leave
 * `BY_VALUE` as it is: the Sun-rooted library stays compared by value.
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
import { driveAll, firstDifference, VIEW_BLOCKS, type ViewBlock, type ViewReference, type ViewSample, type ViewValues } from './viewReference';

const file = path.join(path.dirname(fileURLToPath(import.meta.url)), 'viewReference.json');
const reference = JSON.parse(fs.readFileSync(file, 'utf8')) as ViewReference;

/**
 * Blocks that are not compared, with the reason. Empty while the session is the wave-3 World with its
 * algorithms moved; island-core states here what changes by design when the 25 km bubble becomes island
 * formation (debris in another tier: `otherVessels`).
 */
const NOT_COMPARED: readonly ViewBlock[] = [];

/**
 * Blocks of single states that differ from the wave-3 World BY DESIGN, each with the value it has now and the
 * reason. The recording itself is never changed; the comparison is made against the recording with these
 * entries put in, so that every other block of every state is still the wave-3 World's to the bit.
 */
const THREE_PERIODS = 'the three-period encounter search (ARCHITECTURE 8.4; request solar-system-sim-1, item 1): the coast of qa-translunar shows an encounter on a later revolution. Only the patches block; the flight is the same.';
const NINE_RAILS_LEVELS = 'the warp table of nine rails levels (decision 40; MIGRATION_V2 step 4.1c, request solar-system-sim-2): a vessel held on a surface with no node ahead may take the top of the table, which is index 12 at 10,000,000x and was index 10 at 100,000x. Only warp.maxIndex and time.maxRate of the clock block; the clock, the level in use and the flight are the same.';
const APPROACH_IN_ORBIT = "the target read-out inside the target's own sphere (review 1 of solar-system-sim, finding 8, its fix round on the lead's word): in a closed orbit about the targeted Moon readouts.target.closestApproaches names the next periapsis of that orbit, where it was empty. Only that list of the readouts block; the flight is the same.";
const CREW_LOST = "the crash law's crew rule, contact-docking 9fbf205a: the crew is lost to the blast at sample 127 (request session-switch-13; the drive lifts the ascent stage off and lets it fall back at 3.9 m/s, it explodes as before the law, and the blast throws the capsule at 58 m/s): the crewless craft takes no lever and the rest of the drive flies otherwise; by sample 132 a vessel is gone.";
/**
 * `vessels`: the vessel count of the state, where the designed difference changes it too (the comparison holds the
 * count beside the blocks: `firstDifference`).
 */
const BY_DESIGN: readonly { sample: number; scenario: string; block: ViewBlock; was: string; is: string; why: string; vessels?: readonly [was: number, is: number] }[] = [
  ...(
    [
      [46, 'a20153175071318a', 'c9e92980aa83f4c8'],
      [47, 'f62a753b051ee618', '68d23a78ccc573ed'],
      [48, 'f62a753b051ee618', '68d23a78ccc573ed'],
      [49, 'f62a753b051ee618', '68d23a78ccc573ed'],
      [50, 'f62a753b051ee618', '68d23a78ccc573ed'],
      [51, '15556c1bc42351f1', '41d6f928f2a073f1'],
      [52, 'e24f13767ca9308d', 'da48866581ca388f'],
      [53, 'e24f13767ca9308d', 'da48866581ca388f'],
      [54, 'e24f13767ca9308d', 'da48866581ca388f'],
      [55, 'e24f13767ca9308d', 'da48866581ca388f'],
      [66, '76f27be0f2c97996', 'cf899bd248f122e8'],
      [67, '76f27be0f2c97996', 'cf899bd248f122e8'],
    ] as const
  ).map(([sample, was, is]) => ({ sample, scenario: 'qa-translunar', block: 'patches' as const, was, is, why: THREE_PERIODS })),
  ...(
    [
      [0, 'lunar-direct', 'e01e30e0120f00cc', '0fd028b63c7d69f8'],
      [1, 'lunar-direct', '19867d783a5dcd32', '35c764f0a150d6f7'],
      [2, 'lunar-direct', '607e19d67a2e0ddb', '6f58dcac59d65885'],
      [3, 'lunar-direct', 'bed37541e0b0bce1', '60d4210ad2dd35e5'],
      [4, 'lunar-direct', '589288700fb0cfbd', '943cc60c2ea44081'],
      [112, 'qa-lunar-surface', 'e621f4e5569c56d2', '1bbaf3a7eda03aea'],
    ] as const
  ).map(([sample, scenario, was, is]) => ({ sample, scenario, block: 'clock' as const, was, is, why: NINE_RAILS_LEVELS })),
  ...(
    [
      [68, 'qa-lunar-orbit', '743292e54f9f99f9', '3f346be1100f7933'],
      [69, 'qa-lunar-orbit', '7b9c1513e363f6a8', '248bac0f06d2036f'],
      [70, 'qa-lunar-orbit', '87b848b293cbc917', '65dd1400a9963979'],
      [71, 'qa-lunar-orbit', '464a109d8f0c01e8', '3a835e584ac09951'],
      [72, 'qa-lunar-orbit', '0cb6725762f0a815', 'b0e8d7e9c05e19dd'],
      [73, 'qa-lunar-orbit', 'ce07dbe1ed25bcfe', 'd315ed76424aef7d'],
      [74, 'qa-lunar-orbit', 'f9b6577f32cb8f6d', '53bfe912f52d6ef4'],
      [75, 'qa-lunar-orbit', 'd3ae92b89633606d', 'ba9989aafee4e200'],
      [76, 'qa-lunar-orbit', 'b4eed584d39e7bd5', 'c1a891b420525308'],
      [77, 'qa-lunar-orbit', '7890d39c172de78b', 'ee4ee29fdf6298c8'],
      [90, 'qa-powered-descent', '9c65ccef3bf21963', '5bf38c4ec189b0e8'],
      [91, 'qa-powered-descent', 'b98e0fb179625f9c', '3a0bdb150201bb78'],
      [92, 'qa-powered-descent', 'f6328bc704314095', '9c1fe4f16760da54'],
      [93, 'qa-powered-descent', 'c34cafd58601b732', 'ecadc5b95bd57da3'],
      [94, 'qa-powered-descent', '3f782ee9eb6e48cf', '4c58b98f09b1da96'],
      [95, 'qa-powered-descent', '4e1f76df030063b0', 'e6d3abe807c63d89'],
      [96, 'qa-powered-descent', '23a311fc53b09c97', '84c01a7ea676e35e'],
      [97, 'qa-powered-descent', 'df20ae14b3ef6250', '0d7ee7ef5a389832'],
      [98, 'qa-powered-descent', 'fd018a6bb0b99e20', '624b9e8d8c06ead9'],
      [99, 'qa-powered-descent', '16eb887d8e424f20', '064e6f9744b46264'],
    ] as const
  ).map(([sample, scenario, was, is]) => ({ sample, scenario, block: 'readouts' as const, was, is, why: APPROACH_IN_ORBIT })),
  // Measured by a diff of the recording against this test's drive, every sample and every block (session-switch, leave
  // round: out/scratch/session-switch/leave-round/viewdiff-86a1a9e3.txt): samples 0 to 126 and 134 to 199 the
  // recording's to the bit; these seven states of qa-lunar-surface differ in these blocks and no others.
  ...(
    [
      [127, 'session', '072391f03de114e8', 'e249153074a2190c'],
      [127, 'activeVessel', '0c31842bb772a531', '5838426ae20ba4fd'],
      [127, 'controls', 'f7742654f4b1f950', 'b670d3ceb898b4a6'],
      [127, 'navball', 'aa1e4e7b465dcd0b', 'a12fcaf348a39426'],
      [127, 'readouts', '7b1ac032af71cb30', '069cd652479d1e9a'],
      [127, 'events', 'f257bef308677782', '836513468a7b9e23'],
      [128, 'session', '072391f03de114e8', 'e249153074a2190c'],
      [128, 'activeVessel', 'a6a52bfe55dd1dff', '4005e27b9b5cf389'],
      [128, 'controls', 'a5a389400fa6431b', 'b670d3ceb898b4a6'],
      [128, 'navball', 'd3c97bf6bc673865', '588243336b1e20c4'],
      [128, 'readouts', 'c57ae8e75659a513', '8cba7db7a8495cbd'],
      [128, 'patches', '765395ea03aa97b6', '44785b3bee52b05a'],
      [129, 'session', '072391f03de114e8', 'e249153074a2190c'],
      [129, 'activeVessel', '26aa6b41c7ed2c63', '03329106b6871fa8'],
      [129, 'controls', 'a5a389400fa6431b', 'b670d3ceb898b4a6'],
      [129, 'navball', 'cd240ce57bcd3b03', 'b82c5a167f70f760'],
      [129, 'readouts', 'c57ae8e75659a513', '8cba7db7a8495cbd'],
      [129, 'patches', '765395ea03aa97b6', '44785b3bee52b05a'],
      [130, 'session', '072391f03de114e8', 'e249153074a2190c'],
      [130, 'activeVessel', 'c9f8534a22711482', '0b1ebe0b8fdd99dc'],
      [130, 'controls', '280672a071e9da0f', 'b670d3ceb898b4a6'],
      [130, 'navball', '9a2ff37a11520484', '0b338b11ee4a95a2'],
      [130, 'readouts', '45ae51f9e6a2e93b', '4556916053896d5f'],
      [130, 'staging', '846faabca67e3fed', '77ccacee72fae501'],
      [130, 'patches', 'bd21a65d3a802f5c', '40828b45ac95ad6c'],
      [130, 'events', '5d9ea3b10475e4ac', 'ace0fa738823ea62'],
      [131, 'session', '072391f03de114e8', 'e249153074a2190c'],
      [131, 'activeVessel', '5391c45a82f7a03f', '92f3275b4fd0aedf'],
      [131, 'controls', '4e4f525c816b02b0', 'b670d3ceb898b4a6'],
      [131, 'navball', 'b0bffa50dd3d3098', '2abebe30afaf8a92'],
      [131, 'readouts', 'f12ffba1e26f7997', 'f58a32ee55d7f2f0'],
      [131, 'staging', 'e53720aa8146d114', '77ccacee72fae501'],
      [131, 'patches', '1a1b321cb6e599b1', 'b362709f5276e5bd'],
      [131, 'events', '5d9ea3b10475e4ac', 'ace0fa738823ea62'],
      [132, 'session', '072391f03de114e8', 'e249153074a2190c'],
      [132, 'activeVessel', '783efe56510f41a8', '5c76bbc13118c29e'],
      [132, 'otherVessels', '78d2fa989205c9ec', '34f5369c75f5d382'],
      [132, 'controls', '3f93698a2c48edc0', 'b670d3ceb898b4a6'],
      [132, 'navball', '18de7c528a06549b', '3a533f7968f931c2'],
      [132, 'readouts', 'a3fc2db4c16d8e2f', '980ea29dab9cf78b'],
      [132, 'staging', 'e53720aa8146d114', '77ccacee72fae501'],
      [132, 'patches', 'e17b7897cfd4b3b9', '90c1872a50efde61'],
      [132, 'events', 'a11052c2a35faf49', 'a29f5ecc07eace02'],
      [133, 'session', '072391f03de114e8', 'e249153074a2190c'],
      [133, 'activeVessel', '135c2cbd88a27117', '0eb5efc8b2e841d9'],
      [133, 'otherVessels', '434fdac5535c4ecd', '92f1e1f09a31ae65'],
      [133, 'controls', '175e792f761f31b0', 'b670d3ceb898b4a6'],
      [133, 'navball', 'fd02d6519385a581', 'de1cb5a078e7cc25'],
      [133, 'readouts', 'fd66e3f83ac78b6f', 'ff1038c4151c37df'],
      [133, 'staging', 'e53720aa8146d114', '77ccacee72fae501'],
      [133, 'patches', 'e17b7897cfd4b3b9', '90c1872a50efde61'],
      [133, 'events', 'a11052c2a35faf49', 'a29f5ecc07eace02'],
    ] as const
  ).map(([sample, block, was, is]) => ({ sample, scenario: 'qa-lunar-surface', block, was, is, why: CREW_LOST, ...(block === 'otherVessels' ? { vessels: [3, 2] as const } : {}) })),
];

/** The recording with the designed differences put in. */
function expected(): ViewSample[] {
  const out = reference.samples.map((s) => ({ ...s, blocks: { ...s.blocks } }));
  for (const d of BY_DESIGN) {
    expect(out[d.sample]!.blocks[d.block], `sample ${d.sample}, ${d.block}: the recording`).toBe(d.was);
    out[d.sample]!.blocks[d.block] = d.is;
    if (d.vessels) {
      expect(out[d.sample]!.vessels, `sample ${d.sample}: the recording's vessel count`).toBe(d.vessels[0]);
      out[d.sample]!.vessels = d.vessels[1];
    }
  }
  return out;
}

/**
 * The four QA starts that follow the lunar descent, AS THEY WERE WHEN THE RECORDING WAS MADE (frozen copies
 * in viewReference.starts/). The library's files are captures of the mission's flight and were captured
 * again on 2026-11-30, when the attended flight moved from the lunar descent on (the stable-surface
 * read-out, request island-core-5): 88 of the 200 recorded states (samples 112 to 199) start from them.
 * This test compares what the CODE makes of a given start with what the wave-3 World made of it, so it
 * goes on driving the starts of the recording; "the QA scenarios on disk are the captures of this flight"
 * (tests/mission) is the test that holds the library's files to the flight. The recording is untouched.
 */
const RECORDED_STARTS = ['qa-lunar-surface', 'qa-trans-earth', 'qa-entry', 'qa-drogues'] as const;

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
 * THE LIBRARY OF THE RECORDING has three bodies with the Earth at the root of the body tree. In the library of
 * the whole solar system the root is the Sun, and two blocks cannot be the recording's by their hashes, BY
 * DESIGN and by nothing else (docs/handoff/home-by-role.md, section 1):
 *   bodies    more bodies; the home body's entry states its orbit about the star and its sphere of influence;
 *             the star's own entry turns (the library states its rotation); and a body's place is the
 *             difference of two heliocentric positions, so the Moon's (and, from the Moon, the Earth's) moves
 *             by the rounding of 1 AU: 1.53e-5 m and 1.9e-12 m/s measured. THE STAR'S PLACE DOES NOT MOVE AT ALL.
 *   navball   the two markers of the targeted Moon, by that rounding: 6.0e-14 measured.
 * Those two are compared BY VALUE, body by body by id, with the same drive of the three-body library, within the
 * bounds below; every other block is the recording's to the bit on both libraries. Both libraries are driven
 * whichever of them is the live one, so the recording is never recorded again for a change of the tree's root.
 */
const BY_VALUE: readonly ViewBlock[] = ['bodies', 'navball'];
const BOUND = { position: 1e-4, velocity: 1e-11, marker: 1e-12 };
const STAGED = path.join(path.dirname(file), '..', '..', '..', 'data', 'staged');

describe('snapshot reference of the wave-3 World', () => {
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
    expect(firstDifference(expected(), got, sunRooted ? [...NOT_COMPARED, ...BY_VALUE] : NOT_COMPARED)).toBeNull();
    // What differs by design does differ from the recording: the patches block of twelve states of one scenario, the
    // clock block of the six states in which a held vessel may take the top of the warp table, the readouts block of
    // the twenty states in a closed orbit about the targeted Moon (its approach list), the blocks of the seven states
    // of qa-lunar-surface after the crew's loss to the blast (the crash law), and nothing else.
    for (const d of BY_DESIGN) expect(reference.samples[d.sample]!.scenario, d.why).toBe(d.scenario);
    expect(BY_DESIGN.map((d) => got[d.sample]!.blocks[d.block] !== reference.samples[d.sample]!.blocks[d.block])).toEqual(BY_DESIGN.map(() => true));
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
    expect(firstDifference(expected(), three.got, NOT_COMPARED)).toBeNull();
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
    expect(firstDifference(expected(), bent, sunRooted ? BY_VALUE : [])).toMatch(/sample 137 .*block "readouts" differs/);
  });
});

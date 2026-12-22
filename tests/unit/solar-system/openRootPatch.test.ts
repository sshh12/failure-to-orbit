/**
 * An open trajectory about the root (review 1 of solar-system-sim, finding 7): it was predicted for 60 days
 * whatever lay ahead. The review's probe I2: a path out of the Sun's system built to enter Jupiter's sphere 200
 * days ahead read `[sun: horizon (60 d)]` by default and `[sun: soiEnter, jupiter: soiExit, sun: horizon]` only
 * when a horizon of 400 days was passed. Now such a patch runs until it leaves the root's system at the rules'
 * lost distance (`PredictOptions.lostDistance`), and no further than the 40 years of MAX_PATCH_SPAN; an explicit
 * `horizon` still wins.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { v3 } from '../../../src/core/math/vec3';
import { AU } from '../../../src/sim/bodies/ephemeris';
import type { BodySystem } from '../../../src/sim/bodies/bodySystem';
import { solveLambert } from '../../../src/sim/orbit/lambert';
import { makeOrbit, propagate } from '../../../src/sim/orbit/kepler';
import { DEFAULT_HORIZON, MAX_PATCH_SPAN, predictPatches } from '../../../src/sim/orbit/patches';
import { loadStaged, utOf } from './fixtures';

const DAY = 86400;
let system: BodySystem;

describe('an open patch about the root', () => {
  beforeAll(async () => {
    system = (await loadStaged()).system;
  });

  /** A path from the Earth's place to Jupiter's centre in 200 days: open about the Sun. */
  function toJupiter(): { ut: number; r: { x: number; y: number; z: number }; v: { x: number; y: number; z: number } } {
    const ut = utOf(2031, 1, 1);
    const sun = system.rootId;
    const from = system.stateRelative('earth', sun, ut).r;
    // leave from 20 million km above the Earth, far outside its sphere
    const r = v3.add(from, { x: 0, y: 0, z: 2e10 });
    const target = system.stateRelative('jupiter', sun, ut + 200 * DAY).r;
    const sol = solveLambert(system.body(sun).mu, r, target, 200 * DAY);
    if (!sol) throw new Error('no arc');
    return { ut, r, v: sol.v1 };
  }

  it('probe I2: a path out of the system that meets Jupiter 200 days ahead shows the encounter by default', () => {
    const { ut, r, v } = toJupiter();
    const sun = system.rootId;
    expect(makeOrbit(sun, system.body(sun).mu, r, v, ut).period).toBeNull();
    const list = predictPatches(system, { bodyId: sun, r, v }, ut, []).current;
    expect(list.length).toBeGreaterThanOrEqual(2);
    expect(`${list[0]!.bodyId}:${list[0]!.endReason}`).toBe(`${sun}:soiEnter`);
    // aimed at its centre: the path about Jupiter ends in its air
    expect(`${list[1]!.bodyId}:${list[1]!.endReason}`).toBe('jupiter:atmosphere');
    // the sphere is entered some weeks before the 200 days the arc was built for
    const entry = (list[0]!.tEnd - ut) / DAY;
    expect(entry).toBeGreaterThan(120);
    expect(entry).toBeLessThan(200);
    // v1's horizon, for a caller that asks for it: the same path ends after 60 days and shows nothing of Jupiter
    const short = predictPatches(system, { bodyId: sun, r, v }, ut, [], { horizon: DEFAULT_HORIZON }).current;
    expect(short.map((p) => `${p.bodyId}:${p.endReason}`)).toEqual([`${sun}:horizon`]);
    expect(short[0]!.tEnd - ut).toBe(DEFAULT_HORIZON);
  });

  it('runs to the lost distance, to the span cap without one, and an explicit horizon wins', () => {
    const ut = utOf(2031, 1, 1);
    const sun = system.rootId;
    const mu = system.body(sun).mu;
    // 60 degrees out of the ecliptic at 1 AU with 50 km/s outward: an escape that meets nothing
    const r = { x: 0.5 * AU, y: 0, z: 0.866 * AU };
    const v = v3.scale(v3.normalize(r), 50e3);
    const o = makeOrbit(sun, mu, r, v, ut);
    expect(o.period).toBeNull();
    const lostDistance = 30 * AU;
    const lost = predictPatches(system, { bodyId: sun, r, v }, ut, [], { lostDistance }).current;
    expect(lost).toHaveLength(1);
    expect(lost[0]!.endReason).toBe('horizon');
    expect(lost[0]!.tEnd - ut).toBeLessThan(MAX_PATCH_SPAN);
    expect(Math.abs(v3.len(propagate(o, lost[0]!.tEnd).r) / lostDistance - 1)).toBeLessThan(1e-9);
    // the rules' 100 AU are further than forty years of this path: the span cap ends it first
    const far = predictPatches(system, { bodyId: sun, r, v }, ut, [], { lostDistance: 1000 * AU }).current;
    expect(far[0]!.tEnd - ut).toBe(MAX_PATCH_SPAN);
    const none = predictPatches(system, { bodyId: sun, r, v }, ut, []).current;
    expect(none).toHaveLength(1);
    expect(none[0]!.endReason).toBe('horizon');
    expect(none[0]!.tEnd - ut).toBe(MAX_PATCH_SPAN);
    const explicit = predictPatches(system, { bodyId: sun, r, v }, ut, [], { horizon: 100 * DAY, lostDistance }).current;
    expect(explicit[0]!.tEnd - ut).toBe(100 * DAY);
    // a vessel already beyond the lost distance: the patch still has a length (the span cap), never a negative one
    const beyond = propagate(o, lost[0]!.tEnd + DAY);
    const past = predictPatches(system, { bodyId: sun, r: beyond.r, v: beyond.v }, lost[0]!.tEnd + DAY, [], { lostDistance }).current;
    expect(past[0]!.tEnd).toBeGreaterThan(past[0]!.tStart);
    // a closed orbit about the root is one revolution, as before
    const circular = predictPatches(system, { bodyId: sun, r: { x: 0, y: 0, z: 2 * AU }, v: { x: Math.sqrt(mu / (2 * AU)), y: 0, z: 0 } }, ut, [], { lostDistance }).current;
    expect(circular[0]!.endReason).toBe('closed');
  });
});

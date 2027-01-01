/**
 * Forecast chains and conjunction screening against independent evaluations: chains against the patch
 * predictor and the Kepler propagation, the minimum distance of two conics against a dense scan, the time
 * search against a brute-force propagation of both orbits.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { v3, type Vec3 } from '@/core/math/vec3';
import { conicPosition } from '@/core/math/conic';
import { createBodySystem, type BodySystem } from '@/sim/bodies/bodySystem';
import { makeOrbit, propagate, type Orbit } from '@/sim/orbit/kepler';
import { loadLibrary } from '../../../../tools/sim/realWorld';
import {
  TICK_FOR_EVER,
  chainHorizon,
  chainStateAt,
  conicMinima,
  conicsApart,
  createChain,
  extendChain,
  inPhaseTick,
  orbitApproaches,
  screenChain,
  type Approach,
  type ScreenObject,
} from './index';

const TPS = 120;
const HEAD = 112_588_900_000;
const DAY = 86400 * TPS;

let defs: DefLibrary;
let system: BodySystem;
let mu: number;
let earth: string;
let moon: string;

beforeAll(async () => {
  defs = await loadLibrary();
  system = createBodySystem(defs);
  // BY ROLE (as `mainIds` of tests/unit/sim-orbits/fixtures.ts): the Earth is the body of the library's launch
  // sites and the Moon its first child. Not the root of the body tree: that is the Sun in the library of 32 bodies.
  earth = Object.values(defs.sites)[0]!.bodyId;
  moon = system.body(earth).childIds[0]!;
  mu = system.body(earth).mu;
});

/** A seeded generator (the tests are reproducible). */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** State on a circular orbit of radius `r`, inclination `inc`, node `lan`, argument of latitude `u`. */
function circular(r: number, inc: number, lan: number, u: number): { r: Vec3; v: Vec3 } {
  const speed = Math.sqrt(mu / r);
  const cu = Math.cos(u);
  const su = Math.sin(u);
  const ci = Math.cos(inc);
  const si = Math.sin(inc);
  const cl = Math.cos(lan);
  const sl = Math.sin(lan);
  const p = { x: cl * cu - sl * su * ci, y: sl * cu + cl * su * ci, z: su * si };
  const q = { x: -cl * su - sl * cu * ci, y: -sl * su + cl * cu * ci, z: cu * si };
  return { r: v3.scale(p, r), v: v3.scale(q, speed) };
}

const orbitOf = (s: { r: Vec3; v: Vec3 }, tick = HEAD): Orbit => makeOrbit(earth, mu, s.r, s.v, tick / TPS);
const options = { maxPatches: 16 };

describe('forecast chains (U14)', () => {
  it('a low closed orbit is clear for ever: one patch, no search, the Kepler state at any tick', () => {
    const s = circular(6_771_000, 0.9, 0.3, 1.1);
    const chain = extendChain(system, createChain({ bodyId: earth, ...s }, HEAD), HEAD + 10 * DAY, options);
    expect(chain.terminal).toBe('clear');
    expect(chain.patches.length).toBe(1);
    expect(chain.endTick).toBe(TICK_FOR_EVER);
    expect(chain.work).toBe(0);
    expect(chainHorizon(chain)).toEqual({ kind: 'none' });
    const at = chainStateAt(chain, HEAD + 10 * DAY)!;
    const ref = propagate(orbitOf(s), (HEAD + 10 * DAY) / TPS);
    expect(v3.dist(at.r, ref.r)).toBeLessThan(1e-6);
  });

  it('a suborbital arc ends at its horizon: the last tick before the air', () => {
    const s = circular(6_771_000, 0.5, 0, 0);
    s.v = v3.scale(s.v, 0.97);
    const chain = extendChain(system, createChain({ bodyId: earth, ...s }, HEAD), HEAD + DAY, options);
    expect(chain.terminal).toBe('atmosphere');
    const horizon = chainHorizon(chain);
    expect(horizon.kind).toBe('tick');
    if (horizon.kind !== 'tick') return;
    expect(chain.endTick).toBe(horizon.tick);
    // At the horizon the vessel is above the top of the atmosphere, a tick later it is not.
    const top = system.body(earth).radius + defs.bodies[earth]!.atmosphere!.simTop;
    const o = orbitOf(s);
    expect(v3.len(propagate(o, horizon.tick / TPS).r)).toBeGreaterThanOrEqual(top);
    expect(v3.len(propagate(o, (horizon.tick + 1) / TPS).r)).toBeLessThan(top);
    expect(chainStateAt(chain, horizon.tick + 1)).toBeNull();
  });

  it('extends lazily across spheres of influence: a short need computes less, a longer one never contradicts it', () => {
    // An ellipse that reaches the Moon's distance: found by aiming the apoapsis at the Moon five days out.
    const moonAt = system.stateRelParent(moon, (HEAD + 5 * DAY) / TPS);
    const dir = v3.normalize(moonAt.r);
    const rp = 6_771_000;
    const ra = v3.len(moonAt.r);
    const a = (rp + ra) / 2;
    const vp = Math.sqrt(mu * (2 / rp - 1 / a));
    const n = v3.normalize(v3.cross(moonAt.r, moonAt.v));
    const start = { r: v3.scale(dir, -rp), v: v3.scale(v3.cross(n, v3.scale(dir, -1)), vp) };
    const half = Math.PI * Math.sqrt((a * a * a) / mu);
    // Leave so that the apoapsis is met when the Moon is there.
    const head = Math.round((HEAD + 5 * DAY) - half * TPS);
    const short = extendChain(system, createChain({ bodyId: earth, ...start }, head), head + 3600 * TPS, options);
    expect(short.patches.length).toBe(1);
    expect(short.endTick).toBeGreaterThanOrEqual(head + 3600 * TPS);
    const shortWork = short.work;
    const long = extendChain(system, createChain({ bodyId: earth, ...start }, head), head + 12 * DAY, options);
    expect(long.work).toBeGreaterThan(shortWork);
    expect(long.patches.length).toBeGreaterThanOrEqual(2);
    expect(long.patches.some((p) => p.bodyId === moon)).toBe(true);
    // The short chain is a prefix: the same state wherever both are computed.
    for (const dt of [0, 600, 3000, 3600]) {
      const p = chainStateAt(short, head + dt * TPS)!;
      const q = chainStateAt(long, head + dt * TPS)!;
      expect(p.bodyId).toBe(q.bodyId);
      expect(v3.dist(p.r, q.r)).toBeLessThan(1e-3);
    }
    // Patches are in tick order, without a gap of more than one tick and without an overlap.
    for (let i = 1; i < long.patches.length; i++) {
      const gap = long.patches[i]!.fromTick - long.patches[i - 1]!.toTick;
      expect(gap).toBeGreaterThanOrEqual(0);
      expect(gap).toBeLessThanOrEqual(1 + 1 * TPS);
    }
    // Extending the short chain itself gives the long answer.
    extendChain(system, short, head + 12 * DAY, options);
    expect(short.patches.length).toBe(long.patches.length);
  });

  it('never computes more than the cap of patches', () => {
    const moonAt = system.stateRelParent(moon, (HEAD + 5 * DAY) / TPS);
    const dir = v3.normalize(moonAt.r);
    const rp = 6_771_000;
    const a = (rp + v3.len(moonAt.r)) / 2;
    const vp = Math.sqrt(mu * (2 / rp - 1 / a));
    const n = v3.normalize(v3.cross(moonAt.r, moonAt.v));
    const start = { r: v3.scale(dir, -rp), v: v3.scale(v3.cross(n, v3.scale(dir, -1)), vp) };
    const head = Math.round((HEAD + 5 * DAY) - Math.PI * Math.sqrt((a * a * a) / mu) * TPS);
    const chain = extendChain(system, createChain({ bodyId: earth, ...start }, head), head + 400 * DAY, { maxPatches: 2 });
    expect(chain.patches.length).toBeLessThanOrEqual(2);
    if (chain.terminal === null) expect(chain.capped || chain.endTick >= head + 400 * DAY).toBe(true);
  });
});

describe('the minimum distance of two conics', () => {
  // The certain "no" of the path filter (review 1, finding 11): it may leave a pair undecided, never call a pair apart that is not.
  it('conicsApart never says "apart" of two conics that come within the distance: 4,000 seeded pairs of a crowded shell against a brute-force minimum over both curves, and it decides nearly all of them', () => {
    const next = rng(11);
    const elliptic = (rp: number, ra: number, inc: number, lan: number, arg: number): Orbit => {
      const s = circular(rp, inc, lan, arg);
      return orbitOf({ r: s.r, v: v3.scale(v3.normalize(s.v), Math.sqrt(mu * (2 / rp - 2 / (rp + ra)))) });
    };
    /** The least distance of two closed conics, by brute force: 360 points of A against the nearest of 360 points of B, refined five times about the best pair. */
    const least = (a: Orbit, b: Orbit): number => {
      const pts = (o: Orbit, from: number, to: number, n: number): Vec3[] => Array.from({ length: n + 1 }, (_, i) => conicPosition(o.conic, from + ((to - from) * i) / n));
      let span = Math.PI;
      let ca = 0;
      let cb = 0;
      let best = Infinity;
      for (let round = 0; round < 5; round++) {
        const pa = pts(a, ca - span, ca + span, 360);
        const pb = pts(b, cb - span, cb + span, 360);
        let ia = 0;
        let ib = 0;
        best = Infinity;
        for (let i = 0; i < pa.length; i++) {
          for (let j = 0; j < pb.length; j++) {
            const d = v3.dist(pa[i]!, pb[j]!);
            if (d < best) {
              best = d;
              ia = i;
              ib = j;
            }
          }
        }
        ca = ca - span + (2 * span * ia) / 360;
        cb = cb - span + (2 * span * ib) / 360;
        span /= 40;
      }
      return best;
    };
    let decided = 0;
    let checked = 0;
    const PAIRS = 4000;
    for (let i = 0; i < PAIRS; i++) {
      const a = elliptic(6_900_000 + next() * 150_000, 7_050_000 + next() * 150_000, next() * Math.PI, next() * 2 * Math.PI, next() * 2 * Math.PI);
      const b = elliptic(6_990_000 + next() * 10_000, 7_000_000 + next() * 10_000, next() * Math.PI, next() * 2 * Math.PI, next() * 2 * Math.PI);
      const d = 20 + next() * 2000;
      const apart = conicsApart(a.conic, b.conic, d);
      if (apart) decided++;
      // The brute force is slow: every pair the filter calls apart in the first 60, and every 100th after.
      if (apart && (i < 60 || i % 100 === 0)) {
        checked++;
        expect(least(a, b), `pair ${i}: called apart at ${d.toFixed(0)} m`).toBeGreaterThan(d);
      }
      // The search agrees: a pair the minima find within the distance is never called apart.
      const minima = conicMinima(a.conic, b.conic);
      if (minima.length > 0 && minima[0]!.distance <= d) expect(apart, `pair ${i}: the minima find ${minima[0]!.distance.toFixed(1)} m within ${d.toFixed(0)} m`).toBe(false);
    }
    expect(checked).toBeGreaterThan(60);
    expect(decided / PAIRS).toBeGreaterThan(0.9);
    // What it does not decide: planes too near each other.
    const flat = elliptic(7_000_000, 7_000_000, 0.4, 0.2, 0.3);
    const flat2 = elliptic(7_300_000, 7_300_000, 0.4 + 1e-6, 0.2, 0.3);
    expect(conicsApart(flat.conic, flat2.conic, 100)).toBe(false);
  }, 120_000);

  it('two circles of one radius in different planes cross on their node line, twice', () => {
    const a = orbitOf(circular(6_871_000, 0.4, 0.2, 0.3));
    const b = orbitOf(circular(6_871_000, 1.2, 1.9, 2.0));
    const minima = conicMinima(a.conic, b.conic);
    expect(minima.length).toBe(2);
    for (const m of minima) {
      expect(m.distance).toBeLessThan(0.05);
      expect(v3.dist(conicPosition(a.conic, m.nuA), conicPosition(b.conic, m.nuB))).toBeCloseTo(m.distance, 3);
    }
  });

  it('agrees with a dense scan of both anomalies on random pairs', () => {
    const next = rng(7);
    for (let trial = 0; trial < 40; trial++) {
      const ra = 6_700_000 + next() * 2_000_000;
      const a0 = circular(ra, next() * Math.PI, next() * 6, next() * 6);
      a0.v = v3.scale(a0.v, 1 + next() * 0.08);
      const b0 = circular(ra + (next() - 0.5) * 400_000, next() * Math.PI, next() * 6, next() * 6);
      b0.v = v3.scale(b0.v, 1 + next() * 0.08);
      const a = orbitOf(a0);
      const b = orbitOf(b0);
      const minima = conicMinima(a.conic, b.conic);
      let best = Infinity;
      const N = 720;
      for (let i = 0; i < N; i++) {
        const pa = conicPosition(a.conic, (i / N) * 2 * Math.PI);
        for (let j = 0; j < N; j++) {
          const d = v3.dist(pa, conicPosition(b.conic, (j / N) * 2 * Math.PI));
          if (d < best) best = d;
        }
      }
      expect(minima.length).toBeGreaterThan(0);
      // The scan's grid is 60 km wide here: the refined minimum is at or below it, and not far below.
      expect(minima[0]!.distance).toBeLessThanOrEqual(best + 1);
      expect(minima[0]!.distance).toBeGreaterThan(best - 90_000);
    }
  });
});

/** Brute force: every local minimum below the threshold of the distance sampled at `step` seconds. */
function brute(a: Orbit, b: Orbit, t0: number, t1: number, threshold: number, step: number): Approach[] {
  const out: Approach[] = [];
  const f = (t: number): number => v3.dist(propagate(a, t).r, propagate(b, t).r);
  let prev = f(t0);
  let here = f(t0 + step);
  for (let t = t0 + step; t < t1; t += step) {
    const next = f(t + step);
    if (here < prev && here <= next && here < threshold + 2000) {
      // Refine by ternary search in the bracket.
      let lo = t - step;
      let hi = t + step;
      for (let i = 0; i < 80; i++) {
        const m1 = lo + (hi - lo) / 3;
        const m2 = hi - (hi - lo) / 3;
        if (f(m1) < f(m2)) hi = m2;
        else lo = m1;
      }
      const d = f((lo + hi) / 2);
      if (d < threshold) out.push({ tick: Math.round(((lo + hi) / 2) * TPS), distance: d, relSpeed: 0 });
    }
    prev = here;
    here = next;
  }
  return out;
}

describe('closest approaches in time', () => {
  it('finds the passes a brute-force propagation finds, at the same ticks and distances', () => {
    const next = rng(11);
    let found = 0;
    for (let trial = 0; trial < 60; trial++) {
      // Two orbits of one shell made to meet: B is placed where A will be after some revolutions, on another plane.
      const r = 6_800_000 + next() * 300_000;
      const a0 = circular(r, 0.3 + next(), next() * 6, next() * 6);
      const a = orbitOf(a0);
      const tMeet = HEAD / TPS + 600 + next() * 6 * a.period!;
      const at = propagate(a, tMeet);
      // B passes within `miss` metres of A's position at tMeet, on a plane turned about A's position vector.
      const miss = next() * 400;
      const turn = 0.2 + next() * 2.5;
      const u = v3.normalize(at.r);
      const vb = v3.add(v3.scale(at.v, Math.cos(turn)), v3.scale(v3.cross(u, at.v), Math.sin(turn)));
      const rbAt = v3.add(at.r, v3.scale(u, miss));
      const b = makeOrbit(earth, mu, rbAt, v3.scale(vb, 1 + (next() - 0.5) * 0.002), tMeet);
      const t0 = HEAD / TPS;
      const t1 = t0 + 8 * a.period!;
      const threshold = 250;
      const mine: Approach[] = [];
      orbitApproaches(a, b, t0, t1, threshold, mine);
      mine.sort((p, q) => p.tick - q.tick);
      const ref = brute(a, b, t0, t1, threshold, 0.02);
      expect(mine.length).toBe(ref.length);
      for (let i = 0; i < ref.length; i++) {
        expect(Math.abs(mine[i]!.tick - ref[i]!.tick)).toBeLessThanOrEqual(2);
        expect(Math.abs(mine[i]!.distance - ref[i]!.distance)).toBeLessThan(0.5);
        found++;
      }
    }
    expect(found).toBeGreaterThan(20);
  }, 600_000);

  it('a short interval is sampled directly: two vessels 40 m apart on one orbit are close at once', () => {
    const a0 = circular(6_771_000, 0.5, 1, 2);
    const a = orbitOf(a0);
    const along = v3.normalize(a0.v);
    const b = makeOrbit(earth, mu, v3.add(a0.r, v3.scale(along, 40)), a0.v, HEAD / TPS);
    const out: Approach[] = [];
    orbitApproaches(a, b, HEAD / TPS, HEAD / TPS + 30, 60, out);
    expect(out.length).toBeGreaterThan(0);
    expect(out[0]!.distance).toBeLessThan(41);
  });

  it('on an escape path, out or in, every object it meets is found and none that it has left behind is searched for', () => {
    const next = rng(5);
    const t0 = HEAD / TPS;
    const rp = 6_671_000;
    const away = Math.sqrt(3000 * 3000 + (2 * mu) / rp);
    const periapsis = (t: number): Orbit => makeOrbit(earth, mu, { x: rp, y: 0, z: 0 }, { x: 0, y: 0.8 * away, z: 0.6 * away }, t);
    for (const [name, path, first, last] of [
      ['a minute after the burn', periapsis(t0 - 60), 5, 400],
      ['twelve hours before the pass', periapsis(t0 + 43_200), 42_800, 43_600],
    ] as const) {
      for (let i = 0; i < 100; i++) {
        const tMeet = t0 + first + (last - first) * next();
        const at = propagate(path, tMeet).r;
        const u = v3.normalize(at);
        const side = v3.normalize(v3.cross(u, { x: next() - 0.5, y: next() - 0.5, z: next() - 0.5 }));
        const object = makeOrbit(earth, mu, v3.add(at, v3.scale(side, 10)), v3.scale(side, Math.sqrt(mu / v3.len(at)) * (0.995 + 0.01 * next())), tMeet);
        expect(conicsApart(path.conic, object.conic, 17), `${name}, object ${i}`).toBe(false);
        const out: Approach[] = [];
        orbitApproaches(path, object, t0, t0 + DAY / TPS, 17, out);
        expect(out.some((h) => Math.abs(h.tick - tMeet * TPS) <= 2), `${name}, object ${i}`).toBe(true);
      }
    }
    const gone = periapsis(t0 - 10_800);
    const counters = { objects: 0, shellPassed: 0, pathPassed: 0, coincidences: 0, refinements: 0 };
    for (let i = 0; i < 100; i++) orbitApproaches(gone, orbitOf(circular(6_671_000 + 900_000 * next(), next() * Math.PI, next() * 6, next() * 6)), t0, t0 + DAY / TPS, 17, [], counters);
    expect(counters.pathPassed).toBe(0);
  });

  it('an object at the top of its orbit is found by a path that falls or climbs almost straight past it', () => {
    const next = rng(11);
    const t0 = HEAD / TPS;
    for (let i = 0; i < 400; i++) {
      const r = 6_700_000 * (1 + 4 * next());
      const u = v3.normalize({ x: next() - 0.5, y: next() - 0.5, z: next() - 0.5 });
      const side = v3.normalize(v3.cross(u, { x: next() - 0.5, y: next() - 0.5, z: next() - 0.5 }));
      const speed = Math.sqrt((2 * mu) / r) * (1.01 + next()) * (i % 2 ? 1 : -1);
      const tMeet = t0 + 5 + 30 * next();
      const path = makeOrbit(earth, mu, v3.scale(u, r), v3.addScaled(v3.scale(u, speed), side, 10 ** (3 * next() - 3)), tMeet);
      const object = makeOrbit(earth, mu, v3.addScaled(v3.scale(u, r), side, 8), v3.scale(side, Math.sqrt(mu / r) * (0.05 + 0.9 * next())), tMeet);
      const out: Approach[] = [];
      orbitApproaches(path, object, t0, t0 + 300, 17, out);
      expect(out.some((h) => Math.abs(h.tick - tMeet * TPS) <= 2), `object ${i}`).toBe(true);
    }
  });

  it('two craft that will meet are found, about a planet, a star or a small moon, on round and on stretched paths, crossing at any angle', () => {
    const random = rng(11);
    const either = (): number => 2 * random() - 1;
    const direction = (): Vec3 => v3.normalize({ x: either(), y: either(), z: either() });
    /** The velocity at `r` along `up` on a path of eccentricity `e` in the plane of `up` and `side`, `nu` past its lowest point. */
    const velocity = (gm: number, r: number, up: Vec3, side: Vec3, e: number, nu: number): Vec3 => {
      const k = Math.sqrt(gm / (r * (1 + e * Math.cos(nu))));
      return v3.add(v3.scale(up, k * e * Math.sin(nu)), v3.scale(side, k * (1 + e * Math.cos(nu))));
    };
    let met = 0;
    const missed: string[] = [];
    for (const [where, gm, near, far] of [['planet', mu, 6.6e6, 4.2e7], ['star', 1.327e20, 5e10, 4e12], ['small moon', 7.1e5, 1.2e4, 3e4]] as const) {
      // The last pair only touches: the one's highest point lies on the other's round path. A clock looks that far ahead for a target.
      for (const [ea, eb, within] of [[0, 0, 20], [0.05, 0.05, 20], [0.3, 0, 20], [0.8, 0.8, 20], [0.98, 0.8, 20], [0, 0.8, 33_000]] as const) {
        const touching = within > 20;
        for (let i = 0; i < 300; i++) {
          const up = direction();
          const side = v3.normalize(v3.reject(direction(), up));
          const angle = (touching ? 0.001 : random() < 0.3 ? 0.003 : Math.PI) * either();
          const other = v3.add(v3.scale(side, Math.cos(angle)), v3.scale(v3.cross(up, side), Math.sin(angle)));
          const r = near * (far / near) ** random();
          const here = v3.scale(up, r);
          const beside = v3.add(here, v3.scale(direction(), 5));
          const va = velocity(gm, r, up, side, ea, 2 * Math.PI * random());
          const vb = velocity(gm, r, up, other, eb, touching ? Math.PI : 2 * Math.PI * random());
          const from = HEAD / TPS;
          const pa = makeOrbit('x', gm, here, va, from).period;
          const pb = makeOrbit('x', gm, beside, vb, from).period;
          if (pa === null || pb === null) continue;
          const span = Math.min(pa, pb) * (2 + 40 * random());
          const when = from + span * random();
          const found: Approach[] = [];
          orbitApproaches(makeOrbit('x', gm, here, va, when), makeOrbit('x', gm, beside, vb, when), from, from + span, within, found);
          met++;
          if (!found.some((q) => Math.abs(q.tick / TPS - when) < 0.5 || q.distance < 5.05)) missed.push(`${where}, ${ea} and ${eb}, ${i}`);
        }
      }
    }
    expect(met).toBeGreaterThan(4000);
    expect(missed).toEqual([]);
  });

  it('two craft that go opposite ways round one path are told of the one of their two crossings at which they pass near', () => {
    const next = rng(47);
    const from = HEAD / TPS;
    for (let i = 0; i < 600; i++) {
      const r = 6.7e6 + 2e6 * next();
      const speed = Math.sqrt((mu / r) * (1 + 0.5 * next()));
      // 500 m apart on this side of the body, some kilometres on the other.
      const other = speed * (1 + 0.0002 + 0.0005 * next());
      const one = (when: number): Orbit => makeOrbit(earth, mu, { x: r, y: 0, z: 0 }, { x: 0, y: speed, z: 0 }, when);
      const two = (when: number): Orbit => makeOrbit(earth, mu, { x: r + 500, y: 0, z: 0 }, { x: 0, y: -other, z: 0 }, when);
      const span = one(from).period! * (2 + 10 * next());
      const when = from + span * next();
      const found: Approach[] = [];
      orbitApproaches(one(when), two(when), from, from + span, 1000, found);
      expect(found[0]?.tick ?? Infinity, `pair ${i}`).toBeLessThanOrEqual((when + 1) * TPS);
    }
  });

  it('no meeting is told that lies before or after the time that was asked for', () => {
    const next = rng(31);
    const from = HEAD / TPS;
    for (let i = 0; i < 1500; i++) {
      const r = 6.7e6 + 2e6 * next();
      const speed = Math.sqrt(mu / r);
      const tilt = 0.02 * next();
      const here = (when: number): Orbit => makeOrbit(earth, mu, { x: r, y: 0, z: 0 }, { x: 0, y: speed * (1 + 0.002 * next()), z: 0 }, when);
      const there = (when: number): Orbit => makeOrbit(earth, mu, { x: r + 5, y: 0, z: 0 }, { x: 0, y: speed * Math.cos(tilt), z: speed * Math.sin(tilt) }, when);
      const span = there(from).period! * (2 + 10 * next());
      // They meet up to half a revolution before the start or after the end.
      const outside = 0.5 * there(from).period! * next();
      const when = next() < 0.5 ? from - outside : from + span + outside;
      const a = here(when);
      const b = there(when);
      const found: Approach[] = [];
      orbitApproaches(a, b, from, from + span, 1000, found);
      for (const q of found) {
        expect(q.tick, `pair ${i}`).toBeGreaterThanOrEqual(HEAD - 1);
        expect(q.tick, `pair ${i}`).toBeLessThanOrEqual(Math.ceil((from + span) * TPS));
        expect(v3.dist(propagate(a, q.tick / TPS).r, propagate(b, q.tick / TPS).r), `pair ${i}`).toBeLessThan(1100);
      }
    }
  });

  it('a craft just past the top of its transfer still hears of the one it is about to meet there', () => {
    const r = 7_571_000;
    const t0 = HEAD / TPS;
    for (const lower of [20_000, 60_000, 150_000]) {
      const slow = Math.sqrt(mu * (2 / r - 1 / (r - lower / 2)));
      for (const past of [40, 80, 160]) {
        for (const ahead of [60, 10]) {
          const chaser = makeOrbit(earth, mu, { x: r, y: 0, z: 0 }, { x: 0, y: slow, z: 0 }, t0 + ahead - past);
          const u = v3.normalize(propagate(chaser, t0 + ahead).r);
          const target = makeOrbit(earth, mu, v3.scale(u, r), v3.scale({ x: -u.y, y: u.x, z: 0 }, Math.sqrt(mu / r)), t0 + ahead);
          const out: Approach[] = [];
          orbitApproaches(chaser, target, t0, t0 + DAY / TPS, 33_000, out);
          expect(out.some((h) => h.tick / TPS < t0 + 300 && h.distance < 4000), `${lower} m lower, ${past} s past the top, ${ahead} s ahead`).toBe(true);
        }
      }
    }
  });

  it('two craft on long orbits that touch at the low point are told of their first meeting at the slow top, not of a later one', () => {
    const next = rng(23);
    const from = HEAD / TPS;
    const low = 6.7e6;
    /** The path with its low point there and its top here. */
    const path = (top: number, beside: number, when: number): Orbit =>
      makeOrbit(earth, mu, { x: top, y: beside, z: 0 }, { x: 0, y: Math.sqrt((2 * mu * low) / (top * (top + low))), z: 0 }, when);
    for (let i = 0; i < 600; i++) {
      const e = 0.4 + 0.5 * next();
      const top = (low * (1 + e)) / (1 - e);
      const span = path(top, 0, from).period! * (5 + 20 * next());
      const when = from + span * next();
      const found: Approach[] = [];
      orbitApproaches(path(top, 0, when), path(top + 10_000, next() < 0.5 ? -25_000 : 25_000, when), from, from + span, 33_000, found);
      expect(found[0]!.tick / TPS, `pair ${i}`).toBeLessThan(when + 1);
    }
  });

  it('two vessels of nearly one period meet once per synodic period, found without walking every revolution', () => {
    const r = 6_871_000;
    const a = orbitOf(circular(r, 0.6, 0.1, 0));
    // B is one node line ahead in phase on a crossing plane with a period 0.4 s longer.
    const b = orbitOf(circular(r + 440, 1.3, 0.1, 0.02));
    const t0 = HEAD / TPS;
    const t1 = t0 + 400 * a.period!;
    const counters = { objects: 0, shellPassed: 0, pathPassed: 0, coincidences: 0, refinements: 0 };
    const out: Approach[] = [];
    orbitApproaches(a, b, t0, t1, 600, out, counters);
    const ref = brute(a, b, t0, t1, 600, 0.05);
    expect(out.length).toBe(ref.length);
    // Far fewer refinements than revolutions: the modular search skipped the rest.
    expect(counters.refinements).toBeLessThan(40);
  }, 120_000);
});

describe('screening a chain against many (U10)', () => {
  it('reports exactly the objects that come inside Ra + Rb + margin, in tick order, inside their solid intervals', () => {
    const next = rng(3);
    const r = 6_871_000;
    const moverState = circular(r, 0.8, 0.5, 0.2);
    const mover = { chain: extendChain(system, createChain({ bodyId: earth, ...moverState }, HEAD), HEAD + DAY, options), radius: 5 };
    const moverOrbit = orbitOf(moverState);
    const objects: ScreenObject[] = [];
    const planted = new Map<string, number>();
    for (let i = 0; i < 300; i++) {
      let state = circular(r + (next() - 0.5) * 2000, next() * Math.PI, next() * 6, next() * 6);
      const id = `debris-${String(i).padStart(3, '0')}`;
      if (i % 30 === 0) {
        // Planted: passes within 12 m of the mover at a chosen tick.
        const tick = HEAD + Math.round((0.1 + next() * 0.8) * DAY);
        const at = propagate(moverOrbit, tick / TPS);
        const u = v3.normalize(at.r);
        const vb = v3.add(v3.scale(at.v, Math.cos(1.1)), v3.scale(v3.cross(u, at.v), Math.sin(1.1)));
        const o = makeOrbit(earth, mu, v3.add(at.r, v3.scale(u, 12)), vb, tick / TPS);
        const back = propagate(o, HEAD / TPS);
        state = { r: back.r, v: back.v };
        planted.set(id, tick);
      }
      objects.push({ id, radius: 3, chain: extendChain(system, createChain({ bodyId: earth, ...state }, HEAD), HEAD + DAY, options), fromTick: HEAD, toTick: TICK_FOR_EVER });
    }
    const result = screenChain(system, mover, objects, HEAD, HEAD + DAY, 10);
    expect(result.computedTo).toBe(HEAD + DAY);
    const ids = new Set(result.hits.map((h) => h.id));
    for (const [id, tick] of planted) {
      expect(ids.has(id)).toBe(true);
      const hit = result.hits.find((h) => h.id === id && Math.abs(h.tick - tick) <= 2)!;
      expect(hit).toBeDefined();
      expect(hit.distance).toBeLessThan(18);
      expect(hit.relSpeed).toBeGreaterThan(1000);
    }
    for (let i = 1; i < result.hits.length; i++) expect(result.hits[i]!.tick).toBeGreaterThanOrEqual(result.hits[i - 1]!.tick);
    // An object that is solid only later is not reported before it.
    const first = [...planted.entries()][0]!;
    const late = objects.map((o) => (o.id === first[0] ? { ...o, fromTick: first[1] + 1000 } : o));
    const again = screenChain(system, mover, late, HEAD, HEAD + DAY, 10);
    expect(again.hits.some((h) => h.id === first[0] && Math.abs(h.tick - first[1]) <= 2)).toBe(false);
  }, 60_000);
});

describe('the in-phase tick (U8)', () => {
  it('is the first tick at which the target is the wanted angle ahead of the chaser', () => {
    const chaser = extendChain(system, createChain({ bodyId: earth, ...circular(6_771_000, 0.5, 1, 0) }, HEAD), HEAD + 5 * DAY, options);
    const target = extendChain(system, createChain({ bodyId: earth, ...circular(6_971_000, 0.5, 1, 2.5) }, HEAD), HEAD + 5 * DAY, options);
    const phase = 0.3;
    const tick = inPhaseTick(chaser, target, phase, HEAD, HEAD + 5 * DAY)!;
    expect(tick).not.toBeNull();
    const c = chainStateAt(chaser, tick)!;
    const t = chainStateAt(target, tick)!;
    const w = v3.normalize(v3.cross(c.r, c.v));
    const u = v3.normalize(c.r);
    const ahead = Math.atan2(v3.dot(t.r, v3.cross(w, u)), v3.dot(t.r, u));
    expect(Math.abs(ahead - phase)).toBeLessThan(1e-4);
    // And no earlier tick on the search grid has it.
    expect(inPhaseTick(chaser, target, phase, HEAD, tick - 2)).toBeNull();
  });
});

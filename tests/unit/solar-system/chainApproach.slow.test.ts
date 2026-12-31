/**
 * Closest approaches between two conic chains (src/sim/orbit/chainApproach.ts) against brute force: the
 * separation sampled every second (each discrete minimum refined by a parabola through its three samples),
 * within 1 m and 0.1 s; across an SOI change of the own chain; the cost of three low-orbit revolutions; and
 * 300 seeded pairs (chainPairs.ts) against a brute force with a propagator of its own, about thirty seconds.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { ManeuverNode } from '../../../src/core/contracts/sim';
import { DEG } from '../../../src/core/math/scalar';
import { v3, type Vec3 } from '../../../src/core/math/vec3';
import { chainClosestApproaches, chainOf, ownChain, targetApproachMarkers, type ChainApproach } from '../../../src/sim/orbit/chainApproach';
import { makeOrbit, propagate, type Orbit } from '../../../src/sim/orbit/kepler';
import { predictPatchesWithOrbits, type PatchWithOrbit } from '../../../src/sim/orbit/patches';
import type { BodySystem } from '../../../src/sim/bodies/bodySystem';
import { timed } from '../../support/speed';
import { bruteMinima, chainPairs, separationOf } from './chainPairs';
import { loadShipped, utOf } from './fixtures';

let sys: BodySystem;
let earth: string;
let moon: string;
beforeAll(async () => {
  sys = (await loadShipped()).system;
  earth = sys.rootId;
  moon = sys.body(earth).childIds[0]!;
});

/** Circular orbit state about `bodyId`: radius, inclination, node and argument of latitude (rad). */
function circular(bodyId: string, radius: number, inc: number, node: number, u: number): { bodyId: string; r: Vec3; v: Vec3 } {
  const mu = sys.body(bodyId).mu;
  const vc = Math.sqrt(mu / radius);
  const cO = Math.cos(node);
  const sO = Math.sin(node);
  const ci = Math.cos(inc);
  const si = Math.sin(inc);
  const P = { x: cO, y: sO, z: 0 };
  const Q = { x: -sO * ci, y: cO * ci, z: si };
  const r = v3.add(v3.scale(P, radius * Math.cos(u)), v3.scale(Q, radius * Math.sin(u)));
  const v = v3.add(v3.scale(P, -vc * Math.sin(u)), v3.scale(Q, vc * Math.cos(u)));
  return { bodyId, r, v };
}

/** A chain over `span` seconds: the predictor's current list, followed to a node placed at the end. */
function chain(state: { bodyId: string; r: Vec3; v: Vec3 }, ut: number, span: number): PatchWithOrbit[] {
  const node: ManeuverNode = { id: 'end', ut: ut + span, dv: { prograde: 0, normal: 0, radial: 0 } };
  return predictPatchesWithOrbits(sys, state, ut, [node], { maxPatches: 16 }).current;
}

/** Brute force: separation every `step` s through the chains' own patches, discrete minima refined by a parabola. */
function bruteForce(own: PatchWithOrbit[], target: PatchWithOrbit[], t0: number, t1: number, step: number): { t: number; d: number }[] {
  const a = chainOf(own);
  const b = chainOf(target);
  const D = (t: number): number => {
    const pa = a.items[a.indexAt(t)]!;
    const pb = b.items[b.indexAt(t)]!;
    const sa = propagate(pa.orbit, t);
    const sb = propagate(pb.orbit, t);
    const off = pa.patch.bodyId === pb.patch.bodyId ? { x: 0, y: 0, z: 0 } : sys.stateRelative(pb.patch.bodyId, pa.patch.bodyId, t).r;
    return v3.len(v3.add(off, v3.sub(sb.r, sa.r)));
  };
  const out: { t: number; d: number }[] = [];
  let tPrev = t0;
  let dPrev = D(t0);
  let tCur = t0 + step;
  let dCur = D(tCur);
  for (let t = tCur + step; t <= t1; t += step) {
    const d = D(t);
    if (dCur < dPrev && dCur <= d) {
      // parabola through (tPrev, dPrev), (tCur, dCur), (t, d)
      const denom = dPrev - 2 * dCur + d;
      const x = denom > 0 ? tCur + (step * (dPrev - d)) / (2 * denom) : tCur;
      // then a fine local search around it, 1 ms
      let best = { t: x, d: D(x) };
      for (let k = -100; k <= 100; k++) {
        const tt = x + k * 1e-3;
        const dd = D(tt);
        if (dd < best.d) best = { t: tt, d: dd };
      }
      out.push(best);
    }
    tPrev = tCur;
    dPrev = dCur;
    tCur = t;
    dCur = d;
  }
  return out;
}

function expectAgree(found: ChainApproach[], brute: { t: number; d: number }[], n: number): void {
  expect(found.length).toBe(Math.min(n, brute.length));
  for (let i = 0; i < found.length; i++) {
    expect(Math.abs(found[i]!.ut - brute[i]!.t)).toBeLessThan(0.1);
    expect(Math.abs(found[i]!.distance - brute[i]!.d)).toBeLessThan(1);
  }
}

describe('closest approaches between two chains', () => {
  it('two low orbits (400 km and 410 km, 2 deg apart in node): the next three agree with brute force at 1 s within 1 m and 0.1 s', () => {
    const ut = utOf(2030, 1, 1);
    const R = sys.body(earth).radius;
    const own = chain(circular(earth, R + 400e3, 51.6 * DEG, 10 * DEG, 0), ut, 3 * 5560);
    const tgt = chain(circular(earth, R + 410e3, 51.6 * DEG, 12 * DEG, 0.5 * DEG), ut, 3 * 5560);
    const found = chainClosestApproaches(sys, own, tgt, { count: 3 });
    const brute = bruteForce(own, tgt, ut, ut + 3 * 5560 - 1, 1);
    expect(brute.length).toBeGreaterThanOrEqual(3);
    expectAgree(found, brute, 3);
    for (const c of found) {
      expect(c.self.bodyId).toBe(earth);
      expect(c.target.bodyId).toBe(earth);
      expect(c.relSpeed).toBeGreaterThan(0);
      expect(c.onForecast).toBe(false);
    }
  });

  // Review 1, finding 9, first edge (probe C6: two low-orbit pairs whose third approach lay 20 and 37 s before the
  // span's end): the last sample interval was never looked at.
  it.each([20, 37])('an approach %i s before the end of the span, inside its last sample interval, is found', (before) => {
    const ut = utOf(2030, 1, 1);
    const R = sys.body(earth).radius;
    const a = circular(earth, R + 400e3, 51.6 * DEG, 10 * DEG, 0);
    const b = circular(earth, R + 410e3, 51.6 * DEG, 12 * DEG, 0.5 * DEG);
    const long = bruteForce(chain(a, ut, 4 * 5560), chain(b, ut, 4 * 5560), ut, ut + 4 * 5560 - 1, 1);
    expect(long.length).toBeGreaterThanOrEqual(3);
    // the span ends `before` seconds after the third approach
    const span = long[2]!.t - ut + before;
    const own = chain(a, ut, span);
    const tgt = chain(b, ut, span);
    // the sample step is a 64th of the period, 87 s: the approach lies in the last interval
    expect(before).toBeLessThan(5560 / 64);
    const found = chainClosestApproaches(sys, own, tgt, { count: 3 });
    expect(found).toHaveLength(3);
    for (let i = 0; i < 3; i++) {
      expect(Math.abs(found[i]!.ut - long[i]!.t)).toBeLessThan(0.1);
      expect(Math.abs(found[i]!.distance - long[i]!.d)).toBeLessThan(1);
    }
  });

  // Second edge (probe C6: three pairs of hyperbolas with two minima inside one sample of 8,100 s): two open conics
  // had 64 samples to the piece whatever their dynamics. Two flybys of the Earth, periapses 300 s apart: they
  // approach twice within 25 minutes, before and after their periapses, on a span of six days.
  it('two hyperbolas that approach twice within 25 minutes of their periapses, on a span of six days: both found', () => {
    const tp = utOf(2030, 3, 1);
    const mu = sys.body(earth).mu;
    const hyperbola = (rp: number, e: number, argPe: number, inc: number, tPe: number): Orbit => {
      const P = { x: Math.cos(argPe), y: Math.sin(argPe) * Math.cos(inc), z: Math.sin(argPe) * Math.sin(inc) };
      const Q = { x: -Math.sin(argPe), y: Math.cos(argPe) * Math.cos(inc), z: Math.cos(argPe) * Math.sin(inc) };
      return makeOrbit(earth, mu, v3.scale(P, rp), v3.scale(Q, Math.sqrt((mu * (1 + e)) / rp)), tPe);
    };
    const oa = hyperbola(7.0e6, 1.6, 0, 0, tp);
    const ob = hyperbola(7.2e6, 1.6, 10 * DEG, 5 * DEG, tp + 300);
    const t0 = tp - 3 * 86400;
    const span = 6 * 86400;
    const open = (o: Orbit): PatchWithOrbit[] => {
      const s = propagate(o, t0);
      return predictPatchesWithOrbits(sys, { bodyId: earth, r: s.r, v: s.v }, t0, [], { horizon: span }).current;
    };
    const own = open(oa);
    const tgt = open(ob);
    // one piece, both conics open: the old sampling gave it 64 samples, 8,100 s apart
    expect(own).toHaveLength(1);
    expect(tgt).toHaveLength(1);
    expect(own[0]!.orbit.period).toBeNull();
    expect(tgt[0]!.orbit.period).toBeNull();
    expect(span / 64).toBe(8100);
    const brute = bruteForce(own, tgt, t0, t0 + span - 1, 1);
    const near = brute.filter((m) => Math.abs(m.t - tp) < 3600);
    expect(near).toHaveLength(2);
    expect(near[1]!.t - near[0]!.t).toBeLessThan(1500);
    const found = chainClosestApproaches(sys, own, tgt, { count: 8 });
    for (const m of near) {
      const f = found.find((c) => Math.abs(c.ut - m.t) < 0.1);
      expect(f, `the approach at periapsis ${(m.t - tp).toFixed(0)} s`).toBeDefined();
      expect(Math.abs(f!.distance - m.d)).toBeLessThan(1);
    }
    // and nothing is found that brute force does not have
    for (const c of found) expect(brute.some((m) => Math.abs(m.t - c.ut) < 0.1 && Math.abs(m.d - c.distance) < 1), `an approach at periapsis ${(c.ut - tp).toFixed(0)} s`).toBe(true);
    expect(found.length).toBe(brute.length);
  });

  // Review 2, N7: "the four far minima of the chain search". The same two edges on other ground. An approach in a
  // LONG closed piece: two ellipses of ten days have a grid step of 3.75 h, and what they do to each other at
  // their periapses takes minutes; the grid's intervals are walked through by the local step there.
  it('two ellipses of ten days that approach twice within an hour of their periapses: both found', () => {
    const tp = utOf(2030, 3, 1);
    const mu = sys.body(earth).mu;
    const period = 10 * 86400;
    const sma = Math.cbrt(mu * (period / (2 * Math.PI)) ** 2);
    const ellipse = (rp: number, argPe: number, inc: number, tPe: number): Orbit => {
      const P = { x: Math.cos(argPe), y: Math.sin(argPe) * Math.cos(inc), z: Math.sin(argPe) * Math.sin(inc) };
      const Q = { x: -Math.sin(argPe), y: Math.cos(argPe) * Math.cos(inc), z: Math.cos(argPe) * Math.sin(inc) };
      return makeOrbit(earth, mu, v3.scale(P, rp), v3.scale(Q, Math.sqrt((mu * (2 - rp / sma)) / rp)), tPe);
    };
    const oa = ellipse(7.0e6, 0, 0, tp);
    const ob = ellipse(7.2e6, 10 * DEG, 5 * DEG, tp + 300);
    expect(oa.period! / 86400).toBeCloseTo(10, 6);
    // a day and a half either side of the periapses (the ellipses reach the Moon's distance later on: the search
    // is given that span, inside the first patch of each chain)
    const t0 = tp - 1.5 * 86400;
    const span = 3 * 86400;
    const closed = (o: Orbit): PatchWithOrbit[] => {
      const s = propagate(o, t0);
      return chain({ bodyId: earth, r: s.r, v: s.v }, t0, span);
    };
    const own = closed(oa);
    const tgt = closed(ob);
    for (const first of [own[0]!, tgt[0]!]) {
      expect(first.patch.bodyId).toBe(earth);
      expect(first.patch.tEnd).toBeGreaterThan(t0 + span);
      expect(first.orbit.period! / 86400).toBeCloseTo(10, 6);
    }
    // one piece, both conics closed: its grid is a 64th of ten days
    expect(period / 64).toBe(13500);
    const brute = bruteMinima(separationOf(sys, own, tgt), t0, t0 + span - 1, 100);
    const near = brute.filter((m) => Math.abs(m.t - tp) < 3600);
    expect(near).toHaveLength(2);
    expect(near[1]!.t - near[0]!.t).toBeLessThan(13500);
    const found = chainClosestApproaches(sys, own, tgt, { count: 8, horizon: span });
    for (const m of near) {
      const f = found.find((c) => Math.abs(c.ut - m.t) < 0.1);
      expect(f, `the approach ${(m.t - tp).toFixed(0)} s from the periapsis`).toBeDefined();
      expect(Math.abs(f!.distance - m.d)).toBeLessThan(1);
    }
    for (const c of found) expect(brute.some((m) => Math.abs(m.t - c.ut) < 0.1 && Math.abs(m.d - c.distance) < 1), `an approach ${(c.ut - tp).toFixed(0)} s from the periapsis`).toBe(true);
    expect(found.length).toBe(brute.length);
  });

  // An approach in a LONG open piece: without a horizon an escape from the root runs for forty years, and the
  // step of the two hyperbolas of finding 9 was held at a 200,000th of that (105 minutes) at their periapses.
  it('the two hyperbolas on a span of forty years: both approaches at their periapses found', () => {
    const tp = utOf(2030, 3, 1);
    const mu = sys.body(earth).mu;
    const hyperbola = (rp: number, e: number, argPe: number, inc: number, tPe: number): Orbit => {
      const P = { x: Math.cos(argPe), y: Math.sin(argPe) * Math.cos(inc), z: Math.sin(argPe) * Math.sin(inc) };
      const Q = { x: -Math.sin(argPe), y: Math.cos(argPe) * Math.cos(inc), z: Math.cos(argPe) * Math.sin(inc) };
      return makeOrbit(earth, mu, v3.scale(P, rp), v3.scale(Q, Math.sqrt((mu * (1 + e)) / rp)), tPe);
    };
    const oa = hyperbola(7.0e6, 1.6, 0, 0, tp);
    const ob = hyperbola(7.2e6, 1.6, 10 * DEG, 5 * DEG, tp + 300);
    // From thirteen starts three days before the periapses, 1,000 s apart: with samples 105 minutes apart at the
    // periapses, whether one fell between the two approaches (1,388 s apart) was a matter of where the span began
    // (both were found from six of these starts, one from the other seven).
    let near: { t: number; d: number }[] | null = null;
    for (let earlier = 0; earlier <= 12000; earlier += 1000) {
      const t0 = tp - 3 * 86400 - earlier;
      const far = (o: Orbit): PatchWithOrbit[] => {
        const s = propagate(o, t0);
        return chain({ bodyId: earth, r: s.r, v: s.v }, t0, 6 * 86400);
      };
      const own = far(oa);
      const tgt = far(ob);
      expect(own).toHaveLength(1);
      expect(tgt).toHaveLength(1);
      const span = Math.min(chainOf(own).tEnd, chainOf(tgt).tEnd) - t0;
      expect(span).toBeGreaterThan(30 * 365 * 86400);
      expect(span / 200000).toBeGreaterThan(6000);
      // the brute force about the periapses only (forty years at one second are 1.3e9 samples)
      near ??= bruteMinima(separationOf(sys, own, tgt), tp - 6 * 3600, tp + 6 * 3600, 100);
      expect(near).toHaveLength(2);
      expect(near[1]!.t - near[0]!.t).toBeLessThan(1500);
      const found = chainClosestApproaches(sys, own, tgt, { count: 8 }).filter((c) => Math.abs(c.ut - tp) < 6 * 3600);
      expect(found, `started ${earlier} s earlier`).toHaveLength(2);
      for (let i = 0; i < 2; i++) {
        expect(Math.abs(found[i]!.ut - near[i]!.t), `started ${earlier} s earlier`).toBeLessThan(0.1);
        expect(Math.abs(found[i]!.distance - near[i]!.d), `started ${earlier} s earlier`).toBeLessThan(1);
      }
    }
  });

  // Review 1, finding 9, its probe C6 (300 pairs against a 1 s brute force: 291 agreed, then 296 with the two
  // edges fixed), and review 2, N7: the four that were left, "far shallow minima passed over". They were not
  // passed over by the samples: a shallow far approach was LISTED TWICE (found from the sampled minimum and again
  // from the turning of the range rate, and two golden sections of a shallow minimum differ by more than the ten
  // tolerances that made them one), and the duplicate took the place of the third approach. The reviewer's seeds
  // are not in the repository; these are 300 pairs of the same families from one seed (chainPairs.ts), with the
  // ellipses whose periapses come together added. On the search as it stood: 272 of 300 (nine with an approach
  // listed twice, nineteen with an approach at the periapsis of a ten-day ellipse not found).
  it('300 seeded pairs against a 1 s brute force with a propagator of its own: the next three agree within 0.1 s and 1 m, and no approach is listed twice', () => {
    const pairs = chainPairs(sys);
    expect(pairs).toHaveLength(300);
    const bad: string[] = [];
    let approaches = 0;
    let propagators = 0;
    for (const c of pairs) {
      const D = separationOf(sys, c.own, c.target);
      // the brute force's propagator against the simulation's, at seven instants of the span
      const ca = chainOf(c.own);
      const cb = chainOf(c.target);
      for (let k = 0; k < 7; k++) {
        const t = c.t0 + ((c.t1 - c.t0) * (k + 0.37)) / 7;
        const pa = ca.items[ca.indexAt(t)]!;
        const pb = cb.items[cb.indexAt(t)]!;
        const off = pa.patch.bodyId === pb.patch.bodyId ? v3.zero() : sys.stateRelative(pb.patch.bodyId, pa.patch.bodyId, t).r;
        propagators = Math.max(propagators, Math.abs(v3.len(v3.add(off, v3.sub(propagate(pb.orbit, t).r, propagate(pa.orbit, t).r))) - D(t)));
      }
      const found = chainClosestApproaches(sys, c.own, c.target, { count: 3 });
      const brute = bruteMinima(D, c.t0, c.t1 - 1, 3);
      approaches += brute.length;
      const hours = (t: number): string => ((t - c.t0) / 3600).toFixed(4);
      const said = `${c.family} ${c.index}: brute force ${brute.map((m) => `${hours(m.t)} h ${(m.d / 1000).toFixed(0)} km`).join(', ')}; found ${found.map((m) => `${hours(m.ut)} h ${(m.distance / 1000).toFixed(0)} km`).join(', ')}`;
      if (found.length !== brute.length) bad.push(`${said} (${found.length} found, ${brute.length} there)`);
      else if (found.some((f, i) => !(Math.abs(f.ut - brute[i]!.t) < 0.1) || !(Math.abs(f.distance - brute[i]!.d) < 1))) bad.push(`${said} (not the same)`);
      else if (found.some((f, i) => i > 0 && !(f.ut - found[i - 1]!.ut > 1))) bad.push(`${said} (one listed twice)`);
    }
    if (process.env['SOLAR_SYSTEM_VERBOSE']) console.log(`chain search, 300 pairs: ${300 - bad.length} agree; ${approaches} approaches; the two propagators within ${propagators.toExponential(2)} m`);
    expect(propagators).toBeLessThan(0.5);
    // the set has approaches to find: more than two to a pair
    expect(approaches).toBeGreaterThan(600);
    expect(bad).toEqual([]);
  }, 600_000);

  it('a head-on pass in crossing planes (14 km/s): found to 0.1 s and 1 m', () => {
    const ut = utOf(2030, 2, 1);
    const R = sys.body(earth).radius;
    const own = chain(circular(earth, R + 500e3, 30 * DEG, 0, 0), ut, 3 * 5700);
    const tgt = chain(circular(earth, R + 500e3, 150 * DEG, 0, 0.4 * DEG), ut, 3 * 5700);
    const found = chainClosestApproaches(sys, own, tgt, { count: 3 });
    const brute = bruteForce(own, tgt, ut, ut + 3 * 5700 - 1, 1);
    expectAgree(found, brute, 3);
    expect(found[0]!.relSpeed).toBeGreaterThan(10000);
  });

  it('across an SOI change of the own chain (a lunar arrival against a craft in low lunar orbit)', () => {
    const ut = utOf(2030, 3, 1);
    // a vessel 40,000 km from the Moon falling toward it, and a craft in a 100 km lunar orbit
    const ms = sys.stateRelParent(moon, ut);
    const dir = v3.normalize(ms.r);
    const ownState = { bodyId: earth, r: v3.sub(ms.r, v3.scale(dir, 7e7)), v: v3.add(ms.v, v3.scale(dir, 1200)) };
    const own = chain(ownState, ut, 3 * 86400);
    expect(own.some((p) => p.patch.bodyId === moon)).toBe(true);
    const tgt = chain(circular(moon, sys.body(moon).radius + 100e3, 90 * DEG, 0, 0), ut, 3 * 86400);
    const found = chainClosestApproaches(sys, own, tgt, { count: 3, targetHeadUt: ut + 86400 });
    const t1 = Math.min(chainOf(own).tEnd, chainOf(tgt).tEnd);
    const brute = bruteForce(own, tgt, ut, t1 - 1, 1);
    expectAgree(found, brute, 3);
    expect(found.some((c) => c.onForecast)).toBe(found.some((c) => c.ut > ut + 86400));
    const markers = targetApproachMarkers(found, 'craft-b');
    expect(markers[0]!.kind).toBe('targetApproach');
    expect(markers[0]!.otherVesselId).toBe('craft-b');
    expect(markers[0]!.value).toBe(found[0]!.distance);
  });

  it('the own chain of a plan is the current list up to the first planned patch, then the planned list', () => {
    const ut = utOf(2030, 4, 1);
    const R = sys.body(earth).radius;
    const s = circular(earth, R + 300e3, 0, 0, 0);
    const node: ManeuverNode = { id: 'n1', ut: ut + 1000, dv: { prograde: 100, normal: 0, radial: 0 } };
    const p = predictPatchesWithOrbits(sys, s, ut, [node]);
    const c = ownChain(p.current, p.planned);
    expect((c[0] as PatchWithOrbit).patch.tStart).toBe(ut);
    expect((c[c.length - 1] as PatchWithOrbit).patch.afterNodeId).toBe('n1');
  });

  timed('costs at most 1 ms for three low orbits (median of 50 runs)', () => {
    const ut = utOf(2030, 1, 1);
    const R = sys.body(earth).radius;
    const own = chain(circular(earth, R + 400e3, 51.6 * DEG, 10 * DEG, 0), ut, 3 * 5560);
    const tgt = chain(circular(earth, R + 410e3, 51.6 * DEG, 12 * DEG, 0.5 * DEG), ut, 3 * 5560);
    for (let i = 0; i < 10; i++) chainClosestApproaches(sys, own, tgt);
    const times: number[] = [];
    for (let i = 0; i < 50; i++) {
      const t = performance.now();
      chainClosestApproaches(sys, own, tgt);
      times.push(performance.now() - t);
    }
    times.sort((x, y) => x - y);
    const median = times[25]!;
    if (process.env['SOLAR_SYSTEM_VERBOSE']) console.log(`chainClosestApproaches, three LEO orbits: median ${median.toFixed(3)} ms`);
    expect(median).toBeLessThan(1);
  });
});

/**
 * The departure burns of the transfer pilot against an independent calculation (solar-system-sim, the Albatross's
 * escape; request island-core-4):
 *
 *   - `ejectionBurn` on ELLIPSES of several eccentricities and apse orientations: the hyperbola after its burn,
 *     from a two-body propagation of the orbit by the simulation's Kepler code and the eccentricity vector, leaves
 *     on the asymptote asked for (0.001 deg, 0.1 m/s), at the revolution asked for. This was the suspected fault of
 *     the Callisto flight and it is NOT one: these assertions hold on the code of 2098fa6 as well. What that code
 *     did wrong is the next test.
 *   - THE FAULT: the departure was planned on a state still under thrust. PilotCore ends a burn seconds after the
 *     throttle cut; the cruiser's engines spool down with a 10 s time constant, so tens of metres per second were
 *     still to come, and near escape the period moves by hours per metre per second: the node sat 12.7 hours
 *     before the perigee it was computed for. Here: the osculating orbit at the cut against the coasting one.
 *   - `integrateHoldBurn`, `planEscape` and `aimEscape` (the escape planned as the FINITE burn it is, under the
 *     prograde hold) against an integrator written here: the coasting hyperbola's asymptote within 0.02 deg of the
 *     wanted one in the orbit plane, its excess speed within 1 m/s; the prograde hold against the node's inertial
 *     hold on the same burn; the heliocentric arc of the aimed escape meets the planet.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { BodySnapshot } from '../../../src/core/contracts/sim';
import { conicFromState } from '../../../src/core/math/conic';
import { v3, type Vec3 } from '../../../src/core/math/vec3';
import {
  aimEscape,
  asymptoteOf,
  bestWindow,
  bodyStateAt,
  ejectionBurn,
  ejectionDeltaV,
  integrateHoldBurn,
  meanOrbit,
  orbitalEnergy,
  planCaptureBurn,
  planEscape,
  synodic,
  type BurnEngine,
} from '../../../src/pilot/generic/transferMath';
import { makeOrbit, propagate } from '../../../src/sim/orbit/kepler';
import { loadStaged, utOf, type World } from './fixtures';

const MU = 3.986004418e14;
const R_EARTH = 6371000;
const RP = R_EARTH + 200e3;
const DEG = Math.PI / 180;
/** The Albatross's three nuclear thermal engines (fleet-data: 3 x 250 kN, 900 s, spool 6.7 s up and 10 s down). */
const NTR: BurnEngine = { thrust: 750e3, ve: 900 * 9.80665, spoolUp: 6.7, spoolDown: 10 };

/** The outgoing asymptote of the hyperbola through (r, v), from its eccentricity vector (written here, not the pilot's). */
function asymptote(r: Vec3, v: Vec3): { dir: Vec3; vinf: number } {
  const h = v3.cross(r, v);
  const ev = v3.sub(v3.scale(v3.cross(v, h), 1 / MU), v3.normalize(r));
  const e = v3.len(ev);
  const P = v3.normalize(ev);
  const Q = v3.normalize(v3.cross(h, P));
  return { dir: v3.normalize(v3.add(v3.scale(P, -1 / e), v3.scale(Q, Math.sqrt(1 - 1 / (e * e))))), vinf: Math.sqrt(v3.dot(v, v) - (2 * MU) / v3.len(r)) };
}

/** An orbit of eccentricity e with its perigee (radius RP) on +X, moving toward +Y in the XY plane: the state at perigee. */
function perigeeState(e: number): { r: Vec3; v: Vec3; period: number } {
  const a = RP / (1 - e);
  return { r: { x: RP, y: 0, z: 0 }, v: { x: 0, y: Math.sqrt(MU * (2 / RP - 1 / a)), z: 0 }, period: 2 * Math.PI * Math.sqrt((a * a * a) / MU) };
}

/** The unit vector `apseOff` further round than the asymptote of a tangential perigee impulse to `vinf`, tilted `out` from the orbit plane (rad). */
function asymptoteFor(vinf: number, apseOff: number, out: number): Vec3 {
  const ang = Math.acos(-1 / (1 + (RP * vinf * vinf) / MU)) + apseOff;
  return { x: Math.cos(ang) * Math.cos(out), y: Math.sin(ang) * Math.cos(out), z: Math.sin(out) };
}

interface Flown {
  r: Vec3;
  v: Vec3;
  mass: number;
  cutoff: number;
  minRadius: number;
  /** The osculating period at the throttle cut, s (null: open). */
  periodAtCut: number | null;
}

/**
 * The independent integrator: a burn from the state (r, v) of mass m0, thrust along the velocity (`inertial`
 * null) or along a fixed direction, the thrust fraction following its first-order lag, in steps of 5 ms (velocity
 * Verlet with the thrust at the half step), the throttle cut by the rule flown (the energy the cut would leave
 * after the tail) and the tail integrated out. Nothing of transferMath is used.
 */
function flyBurn(r0: Vec3, v0: Vec3, m0: number, eng: BurnEngine, energy: number, inertial: Vec3 | null, mu = MU, retro = false): Flown {
  const h = 0.005;
  let r = r0;
  let v = v0;
  let m = m0;
  let f = 0;
  let cut = false;
  let cutoff = NaN;
  let periodAtCut: number | null = null;
  let minRadius = v3.len(r);
  const grav = (x: Vec3): Vec3 => v3.scale(x, -mu / v3.len(x) ** 3);
  const along = (x: Vec3): Vec3 => v3.scale(v3.normalize(x), retro ? -1 : 1);
  for (let i = 0; i < 4e6; i++) {
    const dir = inertial ?? along(v);
    const acc = (f * eng.thrust) / m;
    if (!cut) {
      const after = v3.add(v, v3.scale(dir, acc * eng.spoolDown));
      const left = v3.dot(after, after) / 2 - mu / v3.len(r);
      if (retro ? left <= energy : left >= energy) {
        cut = true;
        cutoff = i * h;
        periodAtCut = conicFromState(mu, r, v, 0).period;
      }
    }
    if (cut && f < 1e-5) break;
    const a0 = v3.add(grav(r), v3.scale(dir, acc));
    const vh = v3.add(v, v3.scale(a0, h / 2));
    r = v3.add(r, v3.scale(vh, h));
    const tau = cut ? eng.spoolDown : eng.spoolUp;
    const to = cut ? 0 : 1;
    const f1 = to + (f - to) * Math.exp(-h / tau);
    m -= (((f + f1) / 2) * eng.thrust * h) / eng.ve;
    const dir1 = inertial ?? along(vh);
    v = v3.add(vh, v3.scale(v3.add(grav(r), v3.scale(dir1, (f1 * eng.thrust) / m)), h / 2));
    f = f1;
    minRadius = Math.min(minRadius, v3.len(r));
  }
  return { r, v, mass: m, cutoff, minRadius, periodAtCut };
}

describe('ejectionBurn on an eccentric orbit, against a two-body propagation', () => {
  it.each([0.3, 0.7, 0.9525, 0.97])('e = %f: the asymptote asked for, at the revolution asked for', (e) => {
    const peri = perigeeState(e);
    const orbit = makeOrbit('earth', MU, peri.r, peri.v, 0);
    // the craft half a period (and a little) past its perigee
    const t0 = 0.5 * peri.period + 100;
    const now = propagate(orbit, t0);
    for (const [apseDeg, outDeg] of [
      [0, 0],
      [0, 3.1],
      [3, 0],
      [-3, 0],
      [10, 0],
      [-10, 3.1],
    ] as const) {
      const vinf = 8817;
      const s = asymptoteFor(vinf, apseDeg * DEG, outDeg * DEG);
      for (const revolutions of [0, 2]) {
        const nearDt = (0.5 + revolutions) * peri.period;
        const b = ejectionBurn(MU, now.r, now.v, v3.scale(s, vinf), nearDt)!;
        expect(b, `apse ${apseDeg}, out ${outDeg}`).not.toBeNull();
        // the state at the burn by the simulation's Kepler propagation of the orbit, the burn in the node frame
        const at = propagate(orbit, t0 + b.dt);
        const pro = v3.normalize(at.v);
        const nrm = v3.normalize(v3.cross(at.r, at.v));
        const rad = v3.cross(pro, nrm);
        const after = v3.add(at.v, v3.add(v3.scale(pro, b.prograde), v3.add(v3.scale(nrm, b.normal), v3.scale(rad, b.radial))));
        const got = asymptote(at.r, after);
        expect(Math.acos(Math.min(1, v3.dot(got.dir, s))) / DEG, `asymptote, apse ${apseDeg} deg, out ${outDeg} deg`).toBeLessThan(0.001);
        expect(Math.abs(got.vinf - vinf)).toBeLessThan(0.1);
        // the time bookkeeping: the burn is at the perigee passage nearest `nearDt` (within three minutes of it for these apse lines)
        const sincePerigee = t0 + b.dt - (1 + revolutions) * peri.period;
        expect(Math.abs(sincePerigee), `burn time from the perigee, apse ${apseDeg} deg`).toBeLessThan(180);
        // and it costs the tangential perigee impulse when the apse line and the plane are right
        if (apseDeg === 0 && outDeg === 0) expect(b.deltaV).toBeCloseTo(Math.sqrt(vinf * vinf + (2 * MU) / RP) - v3.len(peri.v), 2);
      }
    }
  });
});

describe('the fault of the Callisto departure: a plan made while the engines spool down', () => {
  it('near escape the orbit at the throttle cut is not the coasting orbit: its period is hours short', () => {
    // the second kick of the flight: from the 4.5-hour orbit toward a six-day one, 183 t
    const from = perigeeState(0.52);
    const orbit = makeOrbit('earth', MU, from.r, from.v, 0);
    const start = propagate(orbit, from.period - 180);
    const a6 = Math.cbrt(MU * ((6 * 86400) / (2 * Math.PI)) ** 2);
    const flown = flyBurn(start.r, start.v, 212e3, NTR, -MU / (2 * a6), null);
    const coasting = conicFromState(MU, flown.r, flown.v, 0).period!;
    expect(coasting / 86400).toBeGreaterThan(5.9);
    expect(coasting / 86400).toBeLessThan(6.1);
    // at the cut the engines have 40 m/s still to give: the osculating period is more than a day short of the
    // coasting one, so a node placed two revolutions ahead from that state falls days from the perigee
    expect(flown.periodAtCut).not.toBeNull();
    expect((coasting - flown.periodAtCut!) / 3600).toBeGreaterThan(24);
  });
});

describe('the escape planned as a finite burn under the prograde hold', () => {
  it('integrateHoldBurn is the burn the independent integrator flies', () => {
    const peri = perigeeState(0.9525);
    const start = propagate(makeOrbit('earth', MU, peri.r, peri.v, 0), peri.period - 330);
    const energy = (8804 * 8804) / 2;
    const mine = integrateHoldBurn(MU, start.r, start.v, 0, 183e3, NTR, 'prograde', (r, v) => orbitalEnergy(MU, r, v) >= energy, 3000)!;
    const ref = flyBurn(start.r, start.v, 183e3, NTR, energy, null);
    expect(mine).not.toBeNull();
    expect(Math.abs(mine.cutoffUt - ref.cutoff)).toBeLessThan(0.02);
    // the two coasting states are at different instants of the same hyperbola: compare the hyperbola
    const a = asymptote(mine.r, mine.v);
    const b = asymptote(ref.r, ref.v);
    expect(Math.acos(Math.min(1, v3.dot(a.dir, b.dir))) / DEG).toBeLessThan(0.002);
    expect(Math.abs(a.vinf - b.vinf)).toBeLessThan(0.2);
    expect(Math.abs(mine.mass - ref.mass)).toBeLessThan(5);
    expect(Math.abs(mine.minRadius - ref.minRadius)).toBeLessThan(50);
    // the cut-off rule leaves the energy asked for
    expect(Math.abs(a.vinf - 8804)).toBeLessThan(0.5);
  });

  it.each([
    ['the six-day kick orbit', 0.9525, 183e3],
    ['a thirteen-day kick orbit', 0.9716, 181e3],
    ['the high refuel orbit (apoapsis 0.4 of the sphere), full tanks', 1 - RP / ((RP + 0.4 * 924776246) / 2), 262.3e3],
    ['a 0.3 orbit', 0.3, 230e3],
    ['the circular parking orbit', 0, 262.3e3],
  ] as const)('%s: the planned ignition, flown by the independent integrator, leaves on the wanted asymptote', (_name, e, mass) => {
    const peri = perigeeState(e);
    const orbit = makeOrbit('earth', MU, peri.r, peri.v, 0);
    const t0 = 0.4 * peri.period;
    const now = propagate(orbit, t0);
    const vinf = 8804;
    for (const [apseDeg, outDeg] of [
      [0, 0],
      [3, 0],
      [-5, 2],
    ] as const) {
      const s = asymptoteFor(vinf, apseDeg * DEG, outDeg * DEG);
      const plan = planEscape(MU, now.r, now.v, t0, mass, NTR, v3.scale(s, vinf), t0 + 300)!;
      expect(plan, `apse ${apseDeg}`).not.toBeNull();
      expect(Math.abs(plan.inPlaneError) / DEG).toBeLessThan(0.002);
      expect(plan.outOfPlane / DEG).toBeCloseTo(outDeg, 6);
      // flown by the independent integrator from the orbit's state at the planned ignition
      const ign = propagate(orbit, plan.burn.ignitionUt);
      const flown = flyBurn(ign.r, ign.v, mass, NTR, (vinf * vinf) / 2, null);
      const got = asymptote(flown.r, flown.v);
      const wantIn = v3.normalize({ x: s.x, y: s.y, z: 0 });
      const gotIn = v3.normalize({ x: got.dir.x, y: got.dir.y, z: 0 });
      expect(Math.acos(Math.min(1, v3.dot(gotIn, wantIn))) / DEG, `in-plane asymptote, apse ${apseDeg} deg`).toBeLessThan(0.02);
      expect(Math.abs(got.dir.z)).toBeLessThan(1e-9);
      expect(Math.abs(got.vinf - vinf)).toBeLessThan(1);
      expect(Math.abs(NTR.ve * Math.log(mass / flown.mass) - plan.burn.deltaV)).toBeLessThan(1);
      // never lower than the perigee it started above; the finite-burn loss is positive and what the arc explains
      expect(plan.burn.minRadius).toBeGreaterThan(RP - 1);
      expect(plan.burn.deltaV).toBeGreaterThan(plan.impulsive);
      if (e > 0.02) {
        // about the perigee: ignition before it, the cut after it
        expect(plan.burn.ignitionUt).toBeLessThan(plan.centreUt);
        expect(plan.burn.cutoffUt).toBeGreaterThan(plan.centreUt);
      }
      if (e > 0.9 && apseDeg === 0) expect(plan.burn.deltaV - plan.impulsive).toBeLessThan(mass < 200e3 ? 70 : 115);
    }
  });

  it('the prograde hold beats the inertial hold of a node on the same escape, and stays higher', () => {
    const e = 1 - RP / ((RP + 0.4 * 924776246) / 2);
    const peri = perigeeState(e);
    const orbit = makeOrbit('earth', MU, peri.r, peri.v, 0);
    const vinf = 8804;
    const t0 = 0.4 * peri.period;
    const now = propagate(orbit, t0);
    const plan = planEscape(MU, now.r, now.v, t0, 262.3e3, NTR, v3.scale(asymptoteFor(vinf, 0, 0), vinf), t0 + 300)!;
    const ign = propagate(orbit, plan.burn.ignitionUt);
    const held = flyBurn(ign.r, ign.v, 262.3e3, NTR, (vinf * vinf) / 2, null);
    // the node's hold: the perigee's prograde direction, the burn centred on the perigee in time
    const centred = propagate(orbit, peri.period - (plan.burn.cutoffUt - plan.burn.ignitionUt) / 2);
    const node = flyBurn(centred.r, centred.v, 262.3e3, NTR, (vinf * vinf) / 2, { x: 0, y: 1, z: 0 });
    const dvHeld = NTR.ve * Math.log(262.3e3 / held.mass);
    const dvNode = NTR.ve * Math.log(262.3e3 / node.mass);
    expect(dvHeld - plan.impulsive).toBeLessThan(110);
    expect(dvNode - dvHeld).toBeGreaterThan(30);
    expect(node.minRadius).toBeLessThan(RP - 5e3);
    expect(held.minRadius).toBeGreaterThan(RP - 1);
  });
});

describe('the capture planned as a finite burn under the retrograde hold', () => {
  // an approach hyperbola about a body (mu, radius R) with its periapsis at altitude `alt`, the craft 3,000 s before it
  const approach = (mu: number, R: number, alt: number, vinf: number): { r: Vec3; v: Vec3; rp: number; vp: number } => {
    const rp = R + alt;
    const vp = Math.sqrt(vinf * vinf + (2 * mu) / rp);
    const s = propagate(makeOrbit('body', mu, { x: rp, y: 0, z: 0 }, { x: 0, y: vp, z: 0 }, 0), -3000);
    return { r: s.r, v: s.v, rp, vp };
  };

  it.each([
    ['a moon of a giant (the cruiser at Callisto: 3.4 km/s in eight minutes)', 7.179e12, 2410.3e3, 110e3, 5000, 125e3, 11.3e6],
    ['a small planet (the cruiser at Mercury: 5 km/s in a quarter of an hour)', 2.2032e13, 2439.7e3, 400e3, 8010, 167e3, 33.6e6],
  ] as const)('%s: flown by the independent integrator it leaves the orbit planned, above the floor', (_name, mu, R, alt, vinf, mass, ra) => {
    const a = approach(mu, R, alt, vinf);
    const energy = -mu / (a.rp + ra);
    const floor = R + 15e3;
    const plan = planCaptureBurn(mu, a.r, a.v, -3000, mass, NTR, energy, floor, -3000 + 480)!;
    expect(plan).not.toBeNull();
    expect(plan.impulsive).toBeCloseTo(a.vp - Math.sqrt(2 * (energy + mu / a.rp)), 6);
    // flown: the hyperbola to the planned ignition by the simulation's Kepler code, then the burn by the integrator here
    const ign = propagate(makeOrbit('body', mu, a.r, a.v, -3000), plan.burn.ignitionUt);
    const flown = flyBurn(ign.r, ign.v, mass, NTR, energy, null, mu, true);
    const left = conicFromState(mu, flown.r, flown.v, 0);
    const mine = conicFromState(mu, plan.burn.r, plan.burn.v, 0);
    expect(left.period).not.toBeNull();
    expect(Math.abs(left.a - mine.a) / mine.a).toBeLessThan(1e-3);
    expect(Math.abs(left.p / (1 + left.e) - plan.periapsis)).toBeLessThan(200);
    expect(Math.abs(flown.minRadius - plan.burn.minRadius)).toBeLessThan(200);
    expect(Math.abs(NTR.ve * Math.log(mass / flown.mass) - plan.burn.deltaV)).toBeLessThan(1);
    // the orbit left is the ellipse asked for by its energy; a retrograde burn spread about the periapsis leaves a LOWER one
    expect(Math.abs(orbitalEnergy(mu, plan.burn.r, plan.burn.v) - energy)).toBeLessThan(Math.abs(energy) * 0.01 + 50);
    expect(plan.periapsis).toBeLessThan(a.rp);
    expect(plan.feasible).toBe(true);
    expect(plan.lowest).toBeGreaterThanOrEqual(floor);
    // the loss against the periapsis impulse: far under the quarter a (omega t)^2 / 24 model caps at
    const loss = (plan.burn.deltaV - plan.impulsive) / plan.impulsive;
    if (process.env['SOLAR_SYSTEM_VERBOSE']) console.log(`capture, vinf ${vinf}: impulse ${plan.impulsive.toFixed(0)} m/s, finite ${plan.burn.deltaV.toFixed(0)} (${(100 * loss).toFixed(2)} %), ${(plan.burn.cutoffUt - plan.burn.ignitionUt).toFixed(0)} s from ${(plan.periapsisUt - plan.burn.ignitionUt).toFixed(0)} s before the periapsis; lowest ${((plan.burn.minRadius - R) / 1000).toFixed(1)} km, periapsis left ${((plan.periapsis - R) / 1000).toFixed(1)} km of ${(alt / 1000).toFixed(0)}`);
    expect(loss).toBeLessThan(0.1);
    expect(loss).toBeGreaterThan(-0.02);
    // a floor the burn cannot keep: the plan says so, with what it lacks
    const high = planCaptureBurn(mu, a.r, a.v, -3000, mass, NTR, energy, a.rp + 1e3, -3000 + 480)!;
    expect(high.feasible).toBe(false);
    expect(high.lowest).toBeLessThan(a.rp + 1e3);
  });
});

describe('the escape aimed through the sphere', () => {
  let w: World;
  beforeAll(async () => {
    w = await loadStaged();
  });

  it('from a kick orbit whose plane holds the asymptote, the coasting hyperbola continues on an arc that meets Jupiter', () => {
    const t0 = utOf(2030, 1, 10);
    const snaps = w.system.buildBodySnapshots(t0);
    const by = (id: string): BodySnapshot => snaps.find((b) => b.id === id)!;
    const earth = by('earth');
    const sun = by('sun');
    const jupiter = by('jupiter');
    const muS = w.system.body('sun').mu;
    const span = 0.8 * synodic(muS, meanOrbit(earth, sun, muS).a, meanOrbit(jupiter, sun, muS).a);
    const arc = bestWindow({ origin: earth, planet: jupiter, parent: sun, muParent: muS, departCost: (x) => ejectionDeltaV(MU, RP, v3.len(x)), arriveCost: (x) => x, fromUt: t0 + 10 * 86400, toUt: t0 + span })!;
    // a six-day kick orbit in a plane that holds the arc's asymptote, its perigee where a tangential impulse leaves on it
    const s = v3.normalize(arc.vInfDepart);
    const W = v3.normalize(v3.cross(s, { x: 0, y: 0, z: 1 }));
    const nuInf = Math.acos(-1 / (1 + (RP * v3.dot(arc.vInfDepart, arc.vInfDepart)) / MU));
    const q = v3.cross(W, s);
    // P is the asymptote turned back by nuInf about W
    const P = v3.add(v3.scale(s, Math.cos(nuInf)), v3.scale(q, -Math.sin(nuInf)));
    const Q = v3.cross(W, P);
    const e = 0.9525;
    const period = perigeeState(e).period;
    const vp = v3.len(perigeeState(e).v);
    const orbit = makeOrbit('earth', MU, v3.scale(P, RP), v3.scale(Q, vp), arc.departUt);
    const nowUt = arc.departUt - 0.45 * period;
    const now = propagate(orbit, nowUt);
    const target = bodyStateAt(jupiter, sun, arc.arriveUt).r;
    const aim = aimEscape(MU, now.r, now.v, nowUt, 183e3, NTR, earth.soiRadius!, earth, sun, muS, target, arc.arriveUt, arc.vInfDepart, nowUt + 600)!;
    expect(aim).not.toBeNull();
    expect(aim.residual).toBeLessThan(1e-3);
    expect(Math.abs(aim.plan.inPlaneError) / DEG).toBeLessThan(0.002);
    // what the plane leaves open is what the aim states (the wanted asymptote's part out of the plane)
    expect(aim.miss).toBeLessThan(v3.len(aim.vInf) * Math.abs(Math.sin(aim.plan.outOfPlane)) + 1);
    // independently: the hyperbola to the sphere's edge by the simulation's Kepler code, then about the Sun to the arrival
    const hyp = makeOrbit('earth', MU, aim.plan.burn.r, aim.plan.burn.v, aim.plan.burn.endUt);
    const out = propagate(hyp, aim.exitUt);
    expect(Math.abs(v3.len(out.r) - earth.soiRadius!)).toBeLessThan(1e3);
    const eAt = bodyStateAt(earth, sun, aim.exitUt);
    const helio = makeOrbit('sun', muS, v3.add(eAt.r, out.r), v3.add(eAt.v, out.v), aim.exitUt);
    const miss = v3.len(v3.sub(propagate(helio, arc.arriveUt).r, target));
    // the miss at Jupiter is the open velocity error carried over the arc (a few metres per second over 2.5 years), no more
    expect(miss).toBeLessThan((aim.miss + 0.05) * (arc.arriveUt - aim.exitUt) * 3);
    const asy = asymptoteOf(MU, aim.plan.burn.r, aim.plan.burn.v)!;
    expect(Math.abs(asy.vinf - v3.len(aim.vInf))).toBeLessThan(0.5);
  });
});

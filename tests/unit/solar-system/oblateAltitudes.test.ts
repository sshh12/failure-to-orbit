/**
 * Altitudes on an oblate body (review 1 of solar-system-sim, finding 4). The
 * altimeter, the air and the floor are above the spheroid; this package's apsis and marker altitudes were above
 * the mean sphere, its atmosphere event sat on one shell at the equatorial radius and its warp limit on the mean
 * sphere. The review's probe G3:
 *   Jupiter, equatorial circle at 72,266 km:  774 km above the spheroid (air top 474 km), periapsis read 2,355 km
 *   Saturn, equatorial circle at 61,622 km: 1,354 km above the spheroid,                  periapsis read 3,390 km
 *   Jupiter, polar pass 974 km above the pole's 1-bar level:                               periapsis read -2,083 km,
 *     and the pass was predicted to END at an atmosphere entry "at 2,055 km".
 * The reference-radius fields keep their meaning (pilots read them); the values above the surface of reference
 * are computed beside them (`apsisAltitudesAsl`, `markerAltitudeAsl`), and the
 * atmosphere event and the warp limit are taken above the spheroid under the track.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { MAX_PHYSICS_WARP_INDEX, WARP_LEVELS } from '../../../src/core/contracts/defs';
import { v3, type Vec3 } from '../../../src/core/math/vec3';
import type { BodySystem } from '../../../src/sim/bodies/bodySystem';
import { apsisAltitudesAsl, computeOrbitalReadouts } from '../../../src/sim/nav/readouts';
import { atmosphereEntryTime, nextRadiusCrossing, surfaceAltitudeEntryTime, surfaceRadiusInertial } from '../../../src/sim/orbit/events';
import { makeOrbit, propagate, type Orbit } from '../../../src/sim/orbit/kepler';
import { markerAltitudeAsl, predictPatches } from '../../../src/sim/orbit/patches';
import { nextWarpEvent, warpAltitudeLimit } from '../../../src/sim/orbit/warp';
import { loadShipped, loadStaged, utOf } from './fixtures';

const KM = 1000;
let system: BodySystem;
let shipped: BodySystem;
const ut = utOf(2031, 3, 1);

/** The pole of a body and two unit vectors of its equatorial plane, in its inertial frame. */
function axes(bodyId: string): { pole: Vec3; ex: Vec3; ey: Vec3 } {
  const rot = system.body(bodyId).rotation;
  const pole = rot.kind === 'uniform' ? rot.pole : { x: 0, y: 0, z: 1 };
  const ex = v3.normalize(v3.reject({ x: 1, y: 0.3, z: 0.2 }, pole));
  return { pole, ex, ey: v3.cross(pole, ex) };
}
/** Altitude above the spheroid of the state of `o` at `t`. */
const aslAt = (o: Orbit, t: number): number => {
  const r = propagate(o, t).r;
  return v3.len(r) - surfaceRadiusInertial(system, o.bodyId, r);
};
/** A polar orbit with its periapsis over the north pole at `rp` and eccentricity `e`, at a state `nu0` before the periapsis. */
function polarPass(bodyId: string, rp: number, e: number, nu0: number): { r: Vec3; v: Vec3 } {
  const { pole, ex } = axes(bodyId);
  const mu = system.body(bodyId).mu;
  const p = rp * (1 + e);
  const rm = p / (1 + e * Math.cos(nu0));
  // the periapsis direction is the pole, the in-plane perpendicular is ex
  const r = v3.add(v3.scale(pole, rm * Math.cos(nu0)), v3.scale(ex, rm * Math.sin(nu0)));
  const k = Math.sqrt(mu / p);
  const v = v3.add(v3.scale(pole, -k * Math.sin(nu0)), v3.scale(ex, k * (e + Math.cos(nu0))));
  return { r, v };
}

beforeAll(async () => {
  system = (await loadStaged()).system;
  shipped = (await loadShipped()).system;
});

describe('the height of an orbit', () => {
  const passes = (bodyId: string, periapsis: number, e: number) => {
    const s = polarPass(bodyId, periapsis, e, 0);
    const o = makeOrbit(bodyId, system.body(bodyId).mu, s.r, s.v, ut);
    const reads = Array.from({ length: 2000 }, (_, i) => aslAt(o, ut + (i / 2000) * o.period!));
    return { ...apsisAltitudesAsl(system, bodyId, s.r, s.v, ut), reads: Math.min(...reads) };
  };

  it('is the lowest of the two low places that a nearly round orbit over the poles has, one at each crossing of the equator', () => {
    for (const bodyId of ['mars', 'jupiter', 'saturn']) {
      const { equatorialRadius, polarRadius } = system.body(bodyId).def.shape!;
      const { mu } = system.body(bodyId);
      const { pole, ex } = axes(bodyId);
      const [rp, e] = [polarRadius + 0.95 * (equatorialRadius - polarRadius) + 300 * KM, 0.012];
      for (let tilt = 1; tilt < 10; tilt += 0.7) {
        const [c, s] = [Math.cos((tilt * Math.PI) / 180), Math.sin((tilt * Math.PI) / 180)];
        const r = v3.scale(v3.add(v3.scale(pole, c), v3.scale(ex, s)), rp);
        const v = v3.scale(v3.add(v3.scale(pole, -s), v3.scale(ex, c)), Math.sqrt((mu * (1 + e)) / rp));
        const o = makeOrbit(bodyId, mu, r, v, ut);
        const reads = Array.from({ length: 1000 }, (_, i) => aslAt(o, ut + (i / 1000) * o.period!));
        expect(Math.abs(apsisAltitudesAsl(system, bodyId, r, v, ut).periapsisAltitudeAsl - Math.min(...reads)) / (equatorialRadius - polarRadius), `${bodyId} ${tilt}`).toBeLessThan(0.001);
      }
    }
  });

  it('is the lowest that the altimeter shows anywhere along it, on a circle over the poles and on a dive at one', () => {
    for (const bodyId of ['mars', 'jupiter', 'saturn']) {
      const { equatorialRadius, polarRadius } = system.body(bodyId).def.shape!;
      for (const e of [1e-6, 0.004, 0.03, 0.4]) {
        const { periapsisAltitudeAsl, reads } = passes(bodyId, equatorialRadius + 300 * KM, e);
        expect(Math.abs(periapsisAltitudeAsl - reads) / (equatorialRadius - polarRadius), `${bodyId} ${e}`).toBeLessThan(0.001);
      }
      const round = passes(bodyId, equatorialRadius + 300 * KM, 1e-6);
      expect(round.periapsisAltitudeAsl / KM).toBeCloseTo(300, 0);
      expect(round.apoapsisAltitudeAsl / KM).toBeCloseTo(300, 0);
    }
  });

  it('falls with every step an orbit is lowered, from far out into the air and to the ground', () => {
    for (const bodyId of ['mars', 'saturn']) {
      const { equatorialRadius: high, polarRadius: low } = system.body(bodyId).def.shape!;
      for (const e of [1e-6, 0.01, 0.2]) {
        let last = Infinity;
        for (let i = 0; i <= 60; i++) {
          const s = polarPass(bodyId, high * 1.2 + (i / 60) * (0.9 * low - high * 1.2), e, 0);
          const now = apsisAltitudesAsl(system, bodyId, s.r, s.v, ut);
          expect(now.periapsisAltitudeAsl).toBeLessThan(last);
          expect(now.apoapsisAltitudeAsl).toBeGreaterThanOrEqual(now.periapsisAltitudeAsl);
          last = now.periapsisAltitudeAsl;
        }
      }
    }
  });

  it('is over the ground below where a hop near a pole turns back', () => {
    const { polarRadius } = system.body('mars').def.shape!;
    const top = polarRadius + 90 * KM;
    for (const e of [0.9, 0.999]) {
      const { pole, ex } = axes('mars');
      const v = v3.scale(ex, Math.sqrt((system.body('mars').mu * (1 - e)) / top));
      expect(apsisAltitudesAsl(system, 'mars', v3.scale(pole, top), v, ut).apoapsisAltitudeAsl / KM).toBeCloseTo(90, 3);
    }
  });
});

describe('altitudes on an oblate body are above its spheroid', () => {
  it('probe G3: the apsides above the surface of reference, beside the reference-radius fields that keep their meaning', () => {
    for (const [bodyId, radius, asl, shown] of [
      ['jupiter', 72266 * KM, 774 * KM, 2355 * KM],
      ['saturn', 61622 * KM, 1354 * KM, 3390 * KM],
    ] as const) {
      const { ex, ey } = axes(bodyId);
      const mu = system.body(bodyId).mu;
      const r = v3.scale(ex, radius);
      const v = v3.scale(ey, Math.sqrt(mu / radius));
      const old = computeOrbitalReadouts({ system, bodyId, r, v, ut });
      expect(old.periapsisAltitude / KM, bodyId).toBeCloseTo(shown / KM, 0);
      const a = apsisAltitudesAsl(system, bodyId, r, v, ut);
      expect(a.periapsisAltitudeAsl / KM, bodyId).toBeCloseTo(asl / KM, 0);
      expect(a.apoapsisAltitudeAsl / KM, bodyId).toBeCloseTo(asl / KM, 0);
      // the altimeter's convention: the equatorial radius under an equatorial orbit
      expect(a.periapsisAltitudeAsl, bodyId).toBeCloseTo(radius - system.body(bodyId).def.shape!.equatorialRadius, 3);
    }
    // the polar pass: periapsis over the pole, 974 km above its 1-bar level
    const jup = system.body('jupiter');
    const rp = jup.def.shape!.polarRadius + 974 * KM;
    const s = polarPass('jupiter', rp, 0.5, -1.2);
    const old = computeOrbitalReadouts({ system, bodyId: 'jupiter', r: s.r, v: s.v, ut });
    expect(old.periapsisAltitude / KM).toBeCloseTo(-2083, 0);
    const a = apsisAltitudesAsl(system, 'jupiter', s.r, s.v, ut);
    expect(a.periapsisAltitudeAsl / KM).toBeCloseTo(974, 3);
    // the apoapsis, far over the other pole, counts from the same level
    expect(a.apoapsisAltitudeAsl).toBeCloseTo(3 * rp - jup.def.shape!.polarRadius, 0);
    // an open orbit has no apoapsis, as in the reference-radius field
    const open = polarPass('jupiter', rp, 1.3, -1.2);
    expect(apsisAltitudesAsl(system, 'jupiter', open.r, open.v, ut).apoapsisAltitudeAsl).toBe(Infinity);
    expect(apsisAltitudesAsl(system, 'jupiter', open.r, open.v, ut).periapsisAltitudeAsl / KM).toBeCloseTo(974, 3);
  });

  it('on a body without a shape the two conventions are one number (the shipped Earth and Moon)', () => {
    for (const bodyId of ['earth', 'moon']) {
      const b = shipped.body(bodyId);
      const r = { x: b.radius + 300 * KM, y: 0, z: 1000 };
      const v = { x: 10, y: Math.sqrt(b.mu / (b.radius + 300 * KM)) * 1.1, z: 300 };
      const old = computeOrbitalReadouts({ system: shipped, bodyId, r, v, ut });
      const a = apsisAltitudesAsl(shipped, bodyId, r, v, ut);
      const sea = b.def.ocean ? b.def.ocean.seaLevel : 0;
      expect(a.periapsisAltitudeAsl).toBe(old.periapsisAltitude - sea);
      expect(a.apoapsisAltitudeAsl).toBe(old.apoapsisAltitude - sea);
      const patches = predictPatches(shipped, { bodyId, r, v }, ut, []);
      for (const m of patches.current[0]!.markers) if (m.altitude !== undefined) expect(markerAltitudeAsl(shipped, m, patches.current[0]!.conic)).toBe(m.altitude - sea);
    }
  });

  // Request solar-system-sim-6, granted: the values above the surface of reference are IN the read-outs and on
  // the markers, beside the reference-radius fields (which keep their meaning and, on the shipped library, their
  // bits: the original mission's pilot reads them).
  it('the snapshot states them: Readouts.apoapsisAltitudeAsl / periapsisAltitudeAsl and Marker.altitudeAsl / vacuumPeriapsisAltitudeAsl', () => {
    // probe G3 through the read-out itself
    for (const [bodyId, radius, asl, shown] of [
      ['jupiter', 72266 * KM, 774 * KM, 2355 * KM],
      ['saturn', 61622 * KM, 1354 * KM, 3390 * KM],
    ] as const) {
      const { ex, ey } = axes(bodyId);
      const r = v3.scale(ex, radius);
      const v = v3.scale(ey, Math.sqrt(system.body(bodyId).mu / radius));
      const out = computeOrbitalReadouts({ system, bodyId, r, v, ut });
      expect(out.periapsisAltitude / KM, bodyId).toBeCloseTo(shown / KM, 0);
      expect(out.periapsisAltitudeAsl / KM, bodyId).toBeCloseTo(asl / KM, 0);
      expect(out.apoapsisAltitudeAsl / KM, bodyId).toBeCloseTo(asl / KM, 0);
      // what the altimeter reads now, on the circle
      expect(out.periapsisAltitudeAsl, bodyId).toBeCloseTo(out.altitudeAsl, 3);
      expect(out).toMatchObject(apsisAltitudesAsl(system, bodyId, r, v, ut));
    }
    const jup = system.body('jupiter');
    const rp = jup.def.shape!.polarRadius + 974 * KM;
    const pass = polarPass('jupiter', rp, 0.5, -1.2);
    const out = computeOrbitalReadouts({ system, bodyId: 'jupiter', r: pass.r, v: pass.v, ut });
    expect(out.periapsisAltitude / KM).toBeCloseTo(-2083, 0);
    expect(out.periapsisAltitudeAsl / KM).toBeCloseTo(974, 3);
    const open = polarPass('jupiter', rp, 1.3, -1.2);
    expect(computeOrbitalReadouts({ system, bodyId: 'jupiter', r: open.r, v: open.v, ut }).apoapsisAltitudeAsl).toBe(Infinity);
    // the markers of the polar pass: the periapsis 974 km above the pole where its reference-radius altitude is -2,083 km
    const { markers, conic } = predictPatches(system, { bodyId: 'jupiter', r: pass.r, v: pass.v }, ut, []).current[0]!;
    const pe = markers.find((m) => m.kind === 'periapsis')!;
    expect(pe.altitude! / KM).toBeCloseTo(-2083, 0);
    expect(pe.altitudeAsl! / KM).toBeCloseTo(974, 3);
    for (const m of markers) {
      expect(m.altitudeAsl === undefined, m.kind).toBe(m.altitude === undefined);
      if (m.altitude !== undefined) expect(m.altitudeAsl, m.kind).toBe(markerAltitudeAsl(system, m, conic));
    }
    // an entry into Jupiter's air: its altitude is the top of the air above the spheroid, its vacuum periapsis is under the pole's surface
    const low = polarPass('jupiter', jup.def.shape!.polarRadius - 500 * KM, 0.5, -1.2);
    const entering = predictPatches(system, { bodyId: 'jupiter', r: low.r, v: low.v }, ut, []).current[0]!;
    expect(entering.endReason).toBe('atmosphere');
    const entry = entering.markers.find((m) => m.kind === 'atmosphereEntry')!;
    expect(entry.altitudeAsl! / KM).toBeCloseTo(jup.def.atmosphere!.simTop / KM, 0);
    expect(entry.vacuumPeriapsisAltitudeAsl! / KM).toBeCloseTo(-500, 3);
    expect(entry.vacuumPeriapsisAltitude! - entry.vacuumPeriapsisAltitudeAsl!).toBeCloseTo(jup.def.shape!.polarRadius - jup.radius, 3);
  });

  it('on the shipped library (no body has a shape) every new field has the bits of its reference-radius twin: 2,000 states about the Earth and the Moon', () => {
    let state = 0x5eed;
    const rand = (): number => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 4294967296;
    };
    let markersSeen = 0;
    let entries = 0;
    for (let k = 0; k < 2000; k++) {
      const bodyId = k % 2 === 0 ? 'earth' : 'moon';
      const b = shipped.body(bodyId);
      expect(b.def.shape).toBeUndefined();
      expect(b.def.ocean ? b.def.ocean.seaLevel : 0).toBe(0);
      const rm = b.radius * (1.02 + 3 * rand());
      const dir = v3.normalize({ x: rand() - 0.5, y: rand() - 0.5, z: rand() - 0.5 });
      const side = v3.normalize(v3.reject({ x: rand() - 0.5, y: rand() - 0.5, z: rand() - 0.5 }, dir));
      const speed = Math.sqrt(b.mu / rm) * (0.6 + 0.9 * rand());
      const r = v3.scale(dir, rm);
      const v = v3.add(v3.scale(side, speed), v3.scale(dir, (rand() - 0.5) * 0.4 * speed));
      const out = computeOrbitalReadouts({ system: shipped, bodyId, r, v, ut });
      expect(Object.is(out.apoapsisAltitudeAsl, out.apoapsisAltitude)).toBe(true);
      expect(Object.is(out.periapsisAltitudeAsl, out.periapsisAltitude)).toBe(true);
      const lists = predictPatches(shipped, { bodyId, r, v }, ut, [], { targetBodyId: 'moon' });
      for (const p of lists.current) {
        for (const m of p.markers) {
          if (m.altitude === undefined) {
            expect(m.altitudeAsl).toBeUndefined();
            continue;
          }
          markersSeen++;
          expect(Object.is(m.altitudeAsl, m.altitude), `${m.kind} about ${p.bodyId}`).toBe(true);
          if (m.vacuumPeriapsisAltitude !== undefined) {
            entries++;
            expect(Object.is(m.vacuumPeriapsisAltitudeAsl, m.vacuumPeriapsisAltitude)).toBe(true);
          }
        }
      }
    }
    expect(markersSeen).toBeGreaterThan(2000);
    expect(entries).toBeGreaterThan(50);
  });

  it('the polar pass 974 km above the pole is not an atmosphere entry; a pass that dips into the air enters it where the spheroid says', () => {
    const jup = system.body('jupiter');
    const top = jup.def.atmosphere!.simTop;
    const shape = jup.def.shape!;
    // probe G3's pass: it crosses the shell at the equatorial radius + top at high latitude, thousands of km above the air
    const high = polarPass('jupiter', shape.polarRadius + 974 * KM, 0.5, -1.2);
    const oHigh = makeOrbit('jupiter', jup.mu, high.r, high.v, ut);
    const tShell = nextRadiusCrossing(oHigh, shape.equatorialRadius + top, -1, ut);
    expect(tShell).not.toBeNull();
    expect((v3.len(propagate(oHigh, tShell!).r) - jup.radius) / KM).toBeCloseTo(2055, 0);
    expect(aslAt(oHigh, tShell!)).toBeGreaterThan(3000 * KM);
    expect(atmosphereEntryTime(system, oHigh, ut)).toBeNull();
    const pHigh = predictPatches(system, { bodyId: 'jupiter', r: high.r, v: high.v }, ut, []).current[0]!;
    expect(pHigh.endReason).not.toBe('atmosphere');
    expect(pHigh.markers.some((m) => m.kind === 'atmosphereEntry')).toBe(false);
    const peri = pHigh.markers.find((m) => m.kind === 'periapsis')!;
    expect(peri.altitude! / KM).toBeCloseTo(-2083, 0);
    expect(peri.altitudeAsl! / KM).toBeCloseTo(974, 2);
    // a pass 200 km above the pole's 1-bar level: it enters the air near the pole, at the top of the air above the spheroid
    const low = polarPass('jupiter', shape.polarRadius + 200 * KM, 0.5, -1.2);
    const oLow = makeOrbit('jupiter', jup.mu, low.r, low.v, ut);
    const tEntry = atmosphereEntryTime(system, oLow, ut);
    expect(tEntry).not.toBeNull();
    expect(Math.abs(aslAt(oLow, tEntry!) - top)).toBeLessThan(100);
    expect(aslAt(oLow, tEntry! - 5)).toBeGreaterThan(top);
    const pLow = predictPatches(system, { bodyId: 'jupiter', r: low.r, v: low.v }, ut, []).current[0]!;
    expect(pLow.endReason).toBe('atmosphere');
    const entry = pLow.markers.find((m) => m.kind === 'atmosphereEntry')!;
    expect(Math.abs(entry.ut - tEntry!)).toBeLessThan(1e-6);
    expect(Math.abs(entry.altitudeAsl! - top)).toBeLessThan(100);
    // the reference-radius altitude of the same marker is far from the top of the air there
    expect(Math.abs(entry.altitude! - top)).toBeGreaterThan(1000 * KM);
    expect(entry.vacuumPeriapsisAltitudeAsl! / KM).toBeCloseTo(200, 2);
    expect(entry.vacuumPeriapsisAltitude! / KM).toBeCloseTo((shape.polarRadius + 200 * KM - jup.radius) / KM, 2);
    // an equatorial entry is where the single shell had it: the equatorial radius + top
    const { ex, ey } = axes('jupiter');
    const rq = shape.equatorialRadius + 3000 * KM;
    const eq = makeOrbit('jupiter', jup.mu, v3.scale(ex, rq), v3.scale(ey, Math.sqrt(jup.mu / rq) * 0.97), ut);
    const tEq = atmosphereEntryTime(system, eq, ut);
    expect(tEq).not.toBeNull();
    expect(Math.abs(tEq! - nextRadiusCrossing(eq, shape.equatorialRadius + top, -1, ut)!)).toBeLessThan(2e-3);
  });

  it('the next entry into the air is found from anywhere on the pass before it, over the poles and along the equator', () => {
    const flattened = Object.values(system.defs.bodies).filter((b) => b.shape && b.atmosphere);
    expect(flattened.length).toBeGreaterThan(0);
    for (const { id, shape, atmosphere } of flattened) {
      const { mu } = system.body(id);
      const top = atmosphere!.simTop;
      const { pole, ex, ey } = axes(id);
      for (const [where, at, along, ground] of [
        ['over the pole', pole, ex, shape!.polarRadius],
        ['along the equator', ex, ey, shape!.equatorialRadius],
      ] as const) {
        // At the periapsis, half way down into the air; the entry is as long before it as the way out is after it.
        const rp = ground + 0.5 * top;
        const r = v3.scale(at, rp);
        const o = makeOrbit(id, mu, r, v3.scale(along, Math.sqrt((mu / rp) * 1.7)), ut);
        const entry = atmosphereEntryTime(system, o, ut + o.period! / 2)!;
        const inAir = ut + o.period! - entry;
        expect(inAir, `${id} ${where}`).toBeGreaterThan(0);
        for (const after of [0, 0.5 * inAir, 1.001 * inAir, 1.1 * inAir, 1.5 * inAir, 4 * inAir]) {
          const next = atmosphereEntryTime(system, o, ut + after);
          expect(next, `${id} ${where}, ${after.toFixed(0)} s past the periapsis`).not.toBeNull();
          expect(Math.abs(next! - entry), `${id} ${where}, ${after.toFixed(0)} s past the periapsis`).toBeLessThan(0.01);
        }
      }
    }
  });

  it('the rails warp limit is an altitude above the spheroid: the level 774 km over the equator does not allow is an event now', () => {
    const jup = system.body('jupiter');
    const { ex, ey } = axes('jupiter');
    const radius = 72266 * KM;
    const r = v3.scale(ex, radius);
    const v = v3.scale(ey, Math.sqrt(jup.mu / radius));
    // the first level whose limit lies between the true altitude (774 km) and the mean-sphere reading (2,355 km)
    let level = -1;
    for (let i = MAX_PHYSICS_WARP_INDEX + 1; i < WARP_LEVELS.length; i++) {
      const lim = warpAltitudeLimit(jup.def, i)!;
      if (lim > 774 * KM && lim < 2355 * KM) {
        level = i;
        break;
      }
    }
    expect(level).toBeGreaterThan(MAX_PHYSICS_WARP_INDEX);
    const ev = nextWarpEvent({ system, ut, bodyId: 'jupiter', r, v, patches: [], warpIndex: level });
    expect(ev).toEqual({ ut, kind: 'altitudeLimit' });
    // a polar pass from far out meets the limit where its altitude above the spheroid does, not on the mean sphere
    const lim = warpAltitudeLimit(jup.def, level)!;
    const pass = polarPass('jupiter', jup.def.shape!.polarRadius + 600 * KM, 0.6, -1.5);
    const o = makeOrbit('jupiter', jup.mu, pass.r, pass.v, ut);
    expect(aslAt(o, ut)).toBeGreaterThan(lim);
    const evPass = nextWarpEvent({ system, ut, bodyId: 'jupiter', r: pass.r, v: pass.v, patches: [], warpIndex: level });
    expect(evPass!.kind).toBe('altitudeLimit');
    expect(Math.abs(aslAt(o, evPass!.ut) - lim)).toBeLessThan(100);
    expect(evPass!.ut).toBe(surfaceAltitudeEntryTime(system, o, lim, ut));
    // on the mean sphere the event stood elsewhere by minutes
    expect(Math.abs(evPass!.ut - nextRadiusCrossing(o, jup.radius + lim, -1, ut)!)).toBeGreaterThan(60);
  });
});

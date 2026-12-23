/** A climb ends in the orbit that is asked for: its apsides, its inclination and its plane, from a pad that waits for it. */
import { describe, expect, it } from 'vitest';
import type { Pilot } from '@/core/contracts/controls';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { DEG } from '@/core/math/scalar';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { createAscentPilot, LOW_ORBIT } from '@/pilot/generic/ascent';
import { planeOver } from '@/pilot/launchPlane';
import { runHeadless } from '@/pilot/runner';
import { createSession } from '@/session';
import { analyzeVehicle } from '@/sim/vessel/analyze';
import { fleetTerrain } from '../fleet/flights';
import { padScenario } from './handOver';

const defs = await loadDefs(fsDefSource('data/defs'));

async function climb(vehicle: string, o: { inclination: number; northward: boolean; minutes: number; periapsis: number; apoapsis: number }) {
  const session = createSession(defs, padScenario(defs, vehicle), { terrain: fleetTerrain(defs) });
  await session.ready;
  const at = session.peek();
  const ship = at.vessels.find((v) => v.id === at.activeVesselId)!;
  const body = at.bodies.find((b) => b.id === ship.bodyId)!;
  const pole = quat.rotate(body.qFixedToRoot, { x: 0, y: 0, z: 1 });
  const there = quat.rotate(quat.fromAxisAngle(pole, v3.dot(body.spinRoot, pole) * o.minutes * 60), ship.r);
  const normal = planeOver(there, pole, o.inclination * DEG, o.northward);
  const pilot = createAscentPilot(analyzeVehicle(defs, defs.vehicles[vehicle]!), { orbit: { periapsis: o.periapsis, apoapsis: o.apoapsis, normal }, awaitPlane: 600 });
  let liftOff = 0;
  let plane: Vec3 = { x: 0, y: 0, z: 0 };
  await runHeadless(session, pilot, {
    maxSimTime: 9000,
    record: false,
    onTick: (s) => {
      if (s.readouts.met <= 0) liftOff = s.simUt - at.simUt;
      plane = s.patches.current[0]?.conic.W ?? plane;
    },
  });
  expect(pilot.failure).toBeNull();
  expect(pilot.done).toBe(true);
  return { liftOff, readouts: session.peek().readouts, off: v3.angle(plane, normal) / DEG };
}

describe('the orbit that is asked for', () => {
  it('an inclination and a low orbit: the climb leaves at once and ends in that plane', async () => {
    const f = await climb('azimuth-pathfinder', { inclination: 51.6, northward: false, minutes: 0, periapsis: 185_000, apoapsis: 205_000 });
    expect(f.off).toBeLessThan(0.7);
    expect(f.readouts.periapsisAltitude).toBeGreaterThan(180_000);
    expect(Math.abs(f.readouts.apoapsisAltitude - 205_000)).toBeLessThan(13_000);
  }, 120_000);

  it('a plane that is over the pad a few minutes from now: it waits for it', async () => {
    const f = await climb('meridian-egret', { inclination: 30, northward: true, minutes: 3, periapsis: 250_000, apoapsis: 800_000 });
    expect(f.liftOff).toBeGreaterThan(60);
    expect(f.liftOff).toBeLessThan(200);
    expect(f.off).toBeLessThan(0.3);
    expect(Math.abs(f.readouts.periapsisAltitude - 250_000)).toBeLessThan(13_000);
    expect(Math.abs(f.readouts.apoapsisAltitude - 800_000)).toBeLessThan(13_000);
  }, 120_000);

  it('a higher circle: low first, then raised at the top of the path', async () => {
    const f = await climb('solstice-kestrel', { inclination: 19, northward: true, minutes: 0, periapsis: 400_000, apoapsis: 400_000 });
    expect(Math.abs(f.readouts.periapsisAltitude - 400_000)).toBeLessThan(13_000);
    expect(Math.abs(f.readouts.apoapsisAltitude - 400_000)).toBeLessThan(13_000);
    // Straight up there would have cost it most of what it keeps now.
    expect(f.readouts.deltaVTotal).toBeGreaterThan(3000);
  }, 120_000);

  /** The autopilot is taken off a climb after `at` s and told to end it in a plane that is tilted by `inclination` and overhead there and then. */
  async function turned(vehicle: string, at: number, inclination: number) {
    const session = createSession(defs, padScenario(defs, vehicle), { terrain: fleetTerrain(defs) });
    await session.ready;
    const caps = analyzeVehicle(defs, defs.vehicles[vehicle]!);
    const start = session.peek().simUt;
    let normal: Vec3 | null = null;
    let flying = createAscentPilot(caps);
    const pilot: Pilot = {
      phase: '',
      done: false,
      failure: null,
      update(s, commands, dt) {
        if (normal === null && s.simUt - start >= at) {
          const ship = s.vessels.find((v) => v.id === s.activeVesselId)!;
          normal = planeOver(ship.r, quat.rotate(s.bodies.find((b) => b.id === ship.bodyId)!.qFixedToRoot, { x: 0, y: 0, z: 1 }), inclination * DEG);
          flying = createAscentPilot(caps, { orbit: { ...LOW_ORBIT, normal }, keeps: 500 });
        }
        const out = flying.update(s, commands, dt);
        Object.assign(this, { done: flying.done, failure: flying.failure });
        return out;
      },
    };
    await runHeadless(session, pilot, { maxSimTime: 9000, record: false });
    const s = session.peek();
    return { failure: pilot.failure, word: flying.word, readouts: s.readouts, off: v3.angle(s.patches.current[0]!.conic.W, normal!) / DEG };
  }

  it('asked for in the middle of a climb: the ship turns into the plane it can pay for, and has enough left to meet somebody', async () => {
    const f = await turned('solstice-pelican', 150, 51.6);
    expect(f.failure).toBeNull();
    expect(f.off).toBeLessThan(3);
    expect(f.readouts.periapsisAltitude).toBeGreaterThan(180_000);
    expect(f.readouts.deltaVTotal).toBeGreaterThan(5000);
  }, 120_000);

  for (const [vehicle, left] of [['solstice-kestrel', 3400], ['solstice-atoll', 1200], ['meridian-albatross', 6000]] as const)
    it(`${vehicle}: a plane that would take the climb with it is let go in time, and the pilot says so`, async () => {
      const f = await turned(vehicle, 300, 70);
      expect(f.failure).toBeNull();
      expect(f.word).toMatch(/more than this ship can spare/);
      expect(f.readouts.periapsisAltitude).toBeGreaterThan(180_000);
      expect(f.readouts.deltaVTotal).toBeGreaterThan(left);
    }, 120_000);
});

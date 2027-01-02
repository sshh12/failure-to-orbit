/** The ascent pilot takes a climb over that somebody else has spoilt. A few states: `grid*.slow.test.ts` flies the lot. */
import { expect, it } from 'vitest';
import type { Pilot } from '@/core/contracts/controls';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { runHeadless } from '@/pilot/runner';
import { createLocalSession } from '@/session';
import { fleetTerrain } from '../fleet/flights';
import { ascentPilots, fly, padScenario, type HandOver } from './handOver';

const defs = await loadDefs(fsDefSource('data/defs'));
const flown = (state: HandOver): ReturnType<typeof fly> => fly(defs, state, ascentPilots(defs, state.vehicle));

it('engines cut in the middle of the climb: it lights them again and reaches orbit', async () => {
  const f = await flown({ vehicle: 'azimuth-pathfinder', kind: 'cut', n: 0 });
  expect(f).toMatchObject({ outcome: 'orbit', damage: [] });
});

it('an engine dead just off the pad: what is left cannot hold the ship, the pilot says so and the crew is down safely', async () => {
  const f = await flown({ vehicle: 'solstice-kestrel', kind: 'engineOut', n: 18 });
  expect(f.outcome).toBe('saved');
  expect(f.said).toMatch(/cannot hold the ship up any more\. The crew is down safely/);
});

it('a rocket that falls tail first at 150 m/s: its engines stop the fall, where a turn into the airflow or a shut lever would lose it, and it reaches orbit', async () => {
  const session = createLocalSession(defs, padScenario(defs, 'azimuth-pathfinder'), { terrain: fleetTerrain(defs) });
  const make = ascentPilots(defs, 'azimuth-pathfinder');
  let flying = make();
  let fell = false;
  const damage: string[] = [];
  const pilot: Pilot = {
    phase: '',
    done: false,
    failure: null,
    update(s, cmd, dt) {
      if (!fell && s.readouts.altitudeAsl > 5000) {
        fell = true;
        const { vessel } = session.island.member(s.activeVesselId!)!;
        vessel.v = v3.addScaled(v3.cross(session.system.body(s.vessels.find((v) => v.id === s.activeVesselId)!.bodyId).spin, vessel.r), quat.rotate(vessel.q, { x: 0, y: 1, z: 0 }), -150);
        flying = make();
      }
      const out = flying.update(s, cmd, dt);
      Object.assign(this, { done: flying.done, failure: flying.failure });
      return out;
    },
  };
  await runHeadless(session, pilot, { maxSimTime: 1500, record: false, onTick: (s) => damage.push(...s.events.filter((e) => e.type === 'jointBroken' || e.type === 'partDestroyed').map((e) => e.type)) });
  expect(fell).toBe(true);
  expect(pilot.failure).toBeNull();
  expect(damage).toEqual([]);
  expect(session.peek().readouts.periapsisAltitude).toBeGreaterThan(150_000);
  session.dispose();
}, 60_000);

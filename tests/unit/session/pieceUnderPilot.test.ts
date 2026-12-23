/**
 * The pilot's ship breaks apart in the air in a practice session, and the command part she sits at goes with a piece of
 * it: she is in the piece, she is told so, and time goes on for her.
 */
import { expect, it } from 'vitest';
import type { SimEvent, VesselSnapshot } from '@/core/contracts/sim';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { createLocalSession } from '@/session';
import { loadLibrary } from '../../../tools/sim/realWorld';
import { active, controls, flatTerrain, orbitScenario } from './fixtures';

it('a ship that breaks across the wind takes its pilot along in the piece with the command part, and the clock goes on', async () => {
  const live = await loadLibrary();
  // (Its command part is not in the piece that keeps the ship's name when the stack breaks.)
  const lib = { ...live, scenarios: { ...live.scenarios, 't-broken': orbitScenario(live.scenarios['fleet-meridian-pelican-heavy']!, 't-broken', 'earth', 300_000, 300_000, 2) } };
  const sim = createLocalSession(lib, 't-broken', { terrain: flatTerrain(lib, { earth: 21.62, moon: -1900 }) });
  await sim.ready;
  const was = sim.active!.id;
  // Fast and across the wind in thick air: the stack breaks, and what keeps the ship's name flies on as wreckage.
  const nose = quat.rotate(sim.active!.q, { x: 0, y: 1, z: 0 });
  const up = v3.normalize(v3.cross(nose, { x: 0, y: 0, z: 1 }));
  sim.debug.setVesselState(was, 'earth', v3.scale(up, lib.bodies['earth']!.radius + 14_000), v3.scale(v3.normalize(v3.cross(up, nose)), 1200));

  const told: SimEvent[] = [];
  const from = sim.snapshot().simUt;
  const seconds = 8;
  let taken: VesselSnapshot | null = null;
  for (let k = 0; k < seconds * 60; k++) {
    sim.setControls(controls());
    sim.advance(1 / 60);
    const s = sim.snapshot();
    told.push(...s.events);
    if (taken === null && s.activeVesselId !== was) taken = active(s);
  }
  const s = sim.snapshot();
  expect(told.some((e) => e.type === 'jointBroken'), 'the ship broke').toBe(true);
  expect(s.simUt - from, 'the clock went on').toBeCloseTo(seconds, 1);
  // (What the wind does to the piece afterwards is another matter: it was hers to fly when she came into it.)
  expect(taken, 'the piece she came into').toMatchObject({ controllable: true });
  expect(told.filter((e) => e.type === 'activeVesselChanged')).toMatchObject([{ vesselId: taken!.id, previousVesselId: was }]);
  expect(s.activeVesselId, 'she is in it still').toBe(taken!.id);
  sim.dispose();
});

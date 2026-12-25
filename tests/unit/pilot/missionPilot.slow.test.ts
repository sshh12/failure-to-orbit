/** The scripted mission pilot in a ship as somebody left it. */
import { expect, it } from 'vitest';
import { createMissionPilot } from '@/pilot';
import { runHeadless } from '@/pilot/runner';
import { flatTerrain, loadLibrary, makeSim } from '../session/fixtures';

it('climbs off the Moon into orbit also when fine control was left on, which is too little stick to hold the climbing stage', async () => {
  const defs = await loadLibrary();
  const sim = await makeSim(defs, 'qa-lunar-surface', flatTerrain(defs));
  expect(sim.commands.setFineControl(true).ok).toBe(true);
  const pilot = createMissionPilot(defs, sim.scenario);
  await runHeadless(sim, pilot, { maxSimTime: 3 * 3600, until: () => pilot.phase === 'lunarOrbitReturn' });
  const s = sim.peek();
  expect(pilot.failure).toBeNull();
  expect(s.mission.crewAlive).toBe(true);
  expect(s.readouts.periapsisAltitude).toBeGreaterThan(10_000);
}, 120_000);

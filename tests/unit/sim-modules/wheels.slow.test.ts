/** What a plan is told of a car is what the car does. */
import { expect, it } from 'vitest';
import { loadLibrary } from '../../../tools/sim/realWorld';
import { groundRig } from '../../../tools/plan/ground';
import { groundTrials } from '../../../tools/plan/trials';

it.each(['jeep', 'pickup'])('a %s goes, stops, turns and climbs as its file says (else: npm run trials -- %s)', async (id) => {
  const defs = await loadLibrary();
  const measured = groundTrials(groundRig(defs, id));
  for (const [name, is] of Object.entries(defs.vehicles[id]!.handling!)) expect(measured[name]! / is, `${id}: ${name}`).toBeCloseTo(1, 1);
});

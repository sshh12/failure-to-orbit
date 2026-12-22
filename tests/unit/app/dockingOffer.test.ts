/** When the docking card stays away: on the ground, and beside a stage nobody could fly. */
import { beforeAll, expect, it } from 'vitest';
import { createDocking } from '@/app/docking';
import type { DefLibrary } from '@/core/contracts/defs';
import type { SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { v3 } from '@/core/math/vec3';
import { createSession } from '@/session';
import { fleetTerrain } from '../fleet/flights';

let defs: DefLibrary;
let base: SimSnapshot;
beforeAll(async () => {
  defs = await loadDefs(fsDefSource('data/defs'));
  const scenario = Object.values(defs.scenarios).find((s) => s.start.kind === 'orbit' && Object.values(defs.vehicles[s.vehicle]!.parts).some((p) => defs.parts[p.def]!.modules.some((m) => m.type === 'dockingPort')))!;
  const session = createSession(defs, scenario.id, { terrain: fleetTerrain(defs) });
  await session.ready;
  base = session.snapshot();
});

/** The pilot's ship with a free port, and a copy of it 40 m away. */
function offer(change: { me?: Partial<VesselSnapshot>; other?: (v: VesselSnapshot) => VesselSnapshot } = {}): string | null {
  const me = { ...base.vessels.find((v) => v.id === base.activeVesselId)!, ...change.me };
  const twin: VesselSnapshot = { ...me, id: 'twin', situation: 'orbiting', helm: { ...me.helm, accountId: 'bob', callsign: 'BOB' }, rRoot: v3.add(me.rRoot, { x: 40, y: 0, z: 0 }) };
  const docking = createDocking({ defs, me: () => me.helm.callsign, commands: () => ({}) as never, notify: () => undefined, look: () => undefined, keys: { dock: '=', sas: 'T', slide: '', along: '', roll: '' } });
  docking.update({ ...base, vessels: [me, change.other?.(twin) ?? twin] }, 0);
  return docking.card?.title ?? null;
}

it('a ship near in orbit is offered; not from the ground, and not a stage without a cabin', () => {
  expect(offer()).toBe('BOB is near');
  for (const situation of ['prelaunch', 'landed', 'splashed'] as const) expect(offer({ me: { situation } }), situation).toBeNull();
  expect(offer({ other: (v) => ({ ...v, crafts: v.crafts.map((c) => ({ ...c, commandPart: null })) }) })).toBeNull();
});

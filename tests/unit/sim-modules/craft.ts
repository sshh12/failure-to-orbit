/** Small craft made for one test: a body of a few numbers with the modules it is given. */
import type { DefLibrary, PartDef, VehicleDef } from '@/core/contracts/defs';
import type { ModuleDefBase } from '@/core/contracts/modules';
import { assembleVessel, readVesselState, StateBuffer, writeVesselState, type Vessel } from '@/sim/vessel';
import { dockingLibrary } from '../sim-vessel/dockingFixtures';

export interface Body {
  mass: number;
  /** Principal moments about the centre of mass, kg m^2. */
  inertia?: [number, number, number];
  fuel?: number;
  modules?: readonly ModuleDefBase[];
}

export function craftLibrary(defs: DefLibrary, body: Body): DefLibrary {
  const lib = dockingLibrary(defs);
  const model = lib.parts['test-port']!;
  const part: PartDef = {
    ...model,
    id: 'one-part',
    dryMass: body.mass,
    modules: [...(body.modules ?? [])] as PartDef['modules'],
    ...(body.fuel === undefined ? {} : { resources: [{ resource: 'RP1', capacity: body.fuel, tankBottomY: 0, tankHeight: 0.4 }] as PartDef['resources'] }),
    ...(body.inertia === undefined ? {} : { inertiaShape: { kind: 'tensor', i: body.inertia, yz: 0 } }),
  };
  const vehicle: VehicleDef = { ...lib.vehicles['test-hub']!, id: 'one-part-craft', parts: [{ id: 'body', def: part.id, parent: null, stageGroup: 'core' }], cameras: { ...lib.vehicles['test-hub']!.cameras, cockpit: { part: 'body', seat: 'none' } } };
  return { ...lib, parts: { ...lib.parts, [part.id]: part }, vehicles: { ...lib.vehicles, [vehicle.id]: vehicle } };
}

export const craft = (defs: DefLibrary, body: Body): Vessel => assembleVessel(craftLibrary(defs, body), 'one-part-craft');

/** The rollback copy: what a replica is put back to. */
export function copyOf(v: Vessel): { restore(): void } {
  const b = new StateBuffer(1);
  for (;;) {
    b.n = b.r = 0;
    writeVesselState(b, v);
    if (b.n <= b.num.length) break;
    b.reserve(b.n);
  }
  return {
    restore() {
      b.n = b.r = 0;
      readVesselState(b, v);
    },
  };
}

/**
 * What a craft of the directory is, for the rules that treat them differently (pads, retention, quotas). A craft is a
 * thing somebody owns and keeps; wreckage is what no longer is one: spent stages, broken-off pieces, a craft whose
 * command part or crew is lost.
 */
import type { VehicleDef, VehicleKind } from '@/core/contracts/defs';
import { placesOf } from '@/sim/control/stations';
import { launchedCraftId } from '@/sim/vessel';
import type { UniverseCore } from './core';
import type { Craft, VesselRec } from './records';

type Defs = Pick<UniverseCore, 'defs'>;

/** Whether a vehicle is made without a command part (a module, a container, a trailer): it is whole all the same. */
function commandless(u: Defs, vehicleId: string): boolean {
  const def = u.defs.vehicles[vehicleId];
  return def !== undefined && !def.parts.some((p) => u.defs.parts[p.def]?.modules.some((m) => m.type === 'command'));
}

/** True for a craft, false for wreckage. A piece that broke off a craft made without a command part is named after it and is none. */
export function isCraft(u: Defs, c: Pick<Craft, 'command' | 'craftId' | 'vehicleId'>): boolean {
  return c.command || (launchedCraftId(c.craftId) === c.craftId && commandless(u, c.vehicleId));
}

/** Whether somebody can sit at the controls of a craft: a car and a boat have a place for that and no command part. */
export const hasControls = (u: Defs, c: Pick<Craft, 'command' | 'craftId' | 'vehicleId'>): boolean =>
  c.command || (isCraft(u, c) && u.defs.vehicles[c.vehicleId]!.parts.some((p) => placesOf(u.defs.parts[p.def]!).some((x) => x.helm && x.profile !== null)));

/** True when a vessel is, or carries, a craft. */
export const hasCraft = (u: Defs, rec: Pick<VesselRec, 'crafts'>): boolean => rec.crafts.some((c) => isCraft(u, c));

export const kindOf = (u: Defs, vehicleId: string): VehicleKind | null => u.defs.vehicles[vehicleId]?.kind ?? null;

/** A craft that is built to stay: it has its own retention and quota. */
export const isStructure = (u: Defs, c: Craft): boolean => kindOf(u, c.vehicleId) === 'structure' && isCraft(u, c);

/** Whether a vehicle stands on a launch pad and flies from it. The others start where they are kept; what fills a slot of a plan goes up as the load of a rocket. */
export const fliesFromPad = (v: Pick<VehicleDef, 'kind' | 'slotClass'> | undefined): boolean => v === undefined || v.kind === 'launcher' || v.kind === 'spacecraft' || (v.kind === 'structure' && v.slotClass === undefined);

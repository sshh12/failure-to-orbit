/** Vessels to write down and read again: the vehicles of the game with any number of their stages gone, and test craft with ports that carry fuel. */
import type { DefLibrary, PartDef } from '@/core/contracts/defs';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { assembleVessel, seededCraftIds, type Vessel } from '@/sim/vessel';
import { parkedOf, readDocument, VESSEL_DOCUMENT, vesselOf, writeDocument } from '@/universe/documents';
import { TICK0 } from '../sim-island/helpers';
import { dockingLibrary } from '../sim-vessel/dockingFixtures';

/** What a store holds of a vessel at rest, and the vessel a build with `defs` makes of it. */
export function again(v: Vessel, body: string, defs: DefLibrary, readBy = defs): { vessel: Vessel; text: string; dropped: string[] } {
  const text = writeDocument(VESSEL_DOCUMENT, parkedOf(v, { defs, body, tick: TICK0, born: TICK0, batch: 1 })!);
  return { ...load(text, readBy), text };
}

export function load(text: string, defs: DefLibrary): { vessel: Vessel; dropped: string[] } {
  const read = readDocument(VESSEL_DOCUMENT, text);
  if (!read.ok) throw new Error(read.error);
  return vesselOf(read.doc, defs);
}

/** On an orbit, or falling through the air; let go of whatever held it. */
export function free(v: Vessel, radius: number, speed: number): Vessel {
  Object.assign(v, { r: { x: radius, y: 0, z: 0 }, v: { x: 0, y: speed, z: 0 }, q: quat.identity(), w: v3.zero(), hold: null, anchor: null, surface: 'none' });
  return v;
}

export const stock = (defs: DefLibrary, id: string, fired: number): Vessel => assembleVessel(defs, id, { stagesAlreadyFired: fired, craft: { craftId: `f${fired}`, ownerId: 'ann', name: 'Wren', joinedTick: TICK0, ids: seededCraftIds() } });

/** Every vehicle of the game with each number of its stages gone. */
export const fleet = (defs: DefLibrary): [string, number][] => Object.values(defs.vehicles).flatMap((v) => Array.from({ length: v.stages.length + 1 }, (_, n): [string, number] => [v.id, n]));

/** The test craft of the docking tests, whose ports carry fuel as those of the game do. */
export function pipedLibrary(defs: DefLibrary): DefLibrary {
  const lib = dockingLibrary(defs);
  const module = defs.parts['dock-port-h']!.modules.find((m) => m.type === 'dockingPort')!;
  const port: PartDef = { ...lib.parts['test-port']!, crossfeed: true, modules: [{ ...module, node: 'dock' }] };
  return { ...lib, parts: { ...lib.parts, [port.id]: port } };
}

/**
 * The SIMULATION PROJECTION of a definition: what the simulation reads of a vehicle and of a part's modules,
 * with the presentation-only fields left out.
 *
 * The vessel codec (src/sim/vessel/codec.ts) names a library vehicle by the hash of THIS projection and a
 * part definition by the fingerprint of THIS projection, and both are in the state hash. So:
 *
 *   - a field that is IN the projection is FROZEN: changing it changes the hash of every state that uses the
 *     definition (the golden mission hash among them) and, for a part, makes every stored vessel that has the
 *     part unreadable, so such a change needs a wipe of the lobbies;
 *   - a field that is OUT of it is FREE: it can change in a definition file without touching a save, a
 *     recorded blob or a golden hash. The snapshot states such a value from the definitions when it is
 *     built (`CraftSnapshot.cockpit`, the stage labels, the crew names, the chase distances).
 *
 * OUT of the projection, and nothing else:
 *   VehicleDef   `name`; `kind`; `cameras` (the cockpit camera's part and seat, the chase distances); `cockpit`
 *                (the interior's id); the `label` of a stage group; the `label` and `icon` of a stage; the
 *                `name` of a crew member; `access`, `slotClass`, `bays` and `handling` (who may use it, where it fits, what
 *                it was measured to do: asked of the definitions when a deed or a plan needs them).
 *                `handling` is out though the law of an aircraft flies by it in the step: measured anew it makes no
 *                stored craft unreadable, but that craft flies otherwise from then on, under the same hash. Page and
 *                server have the same numbers all the same (`hashLibrary`); a recorded flight is recorded anew.
 *   ModuleDef    command: `cockpit`, `sensorCamera`, and of each seat `lookDir` and `upDir` (where the camera
 *                looks). A seat's `id` and `pos` stay in: the crew's g dose is taken at the seat.
 *                engine: `plume` and `sound` (references to a visual and to audio).
 *                airEngine: `nozzle` (what the jet's flame is drawn at).
 * (A module's are named beside what its file must state: ./moduleKinds.ts.)
 * Everything else is IN, also a field added later: a new field is frozen until it is named there, which is
 * the safe side. (A part's `name`, `visual`, `form`, `look`, `zones`, bounds and aerodynamics are not in its fingerprint.)
 *
 * IDENTITY AND TUNING. The projection holds both: a state in the middle of a step means nothing under other masses. What
 * rests is another matter: a parked craft is known by the NAMES of what it is made of (`partIdentity`,
 * `vehicleIdentity`), and masses, curves, shapes and looks are read fresh when it is woken. A heavier jeep is still that jeep.
 *
 * Pure functions of the definition; the result is hashed as canonical JSON.
 */
import type { PartDef, VehicleDef } from '../contracts/defs';
import { moduleSimProjection } from './moduleKinds';

/**
 * What the saved state of a part depends on in its definition: its dry mass, its resources, the simulation
 * projection of its modules and the number of its thermal surfaces. (Its looks, bounds and aerodynamics
 * are not saved state; a change of those needs no migration.)
 */
export function partSimProjection(def: PartDef): unknown {
  return { dryMass: def.dryMass, resources: def.resources ?? [], modules: def.modules.map(moduleSimProjection), thermalSurfaces: def.thermal.surfaces.length };
}

/** What the simulation reads of a vehicle. */
export function vehicleSimProjection(vehicle: VehicleDef): unknown {
  const { name: _name, kind: _kind, cameras: _cameras, cockpit: _cockpit, access: _access, slotClass: _slotClass, bays: _bays, handling: _handling, stageGroups, stages, crew, ...simulated } = vehicle;
  return {
    ...simulated,
    stageGroups: stageGroups.map((g) => g.id),
    stages: stages.map(({ label: _label, icon: _icon, ...stage }) => stage),
    crew: crew.map((c) => c.seat),
  };
}

/** The names a resting part is known by, each list sorted: moving an entry about its file changes nothing. */
export interface PartIdentity {
  /** `<type>` or `<type>:<id>`: a module that became another kind is another module. */
  modules: string[];
  resources: string[];
  joints: string[];
  doors: string[];
  stations: string[];
  /** A form's sockets are attach nodes of its part, as those of a part without a form are. */
  sockets: string[];
}

export function partIdentity(def: PartDef): PartIdentity {
  const ids = (list: readonly { id: string }[] | undefined): string[] => (list ?? []).map((x) => x.id).sort();
  return {
    modules: def.modules.map((m) => (m.id === undefined ? m.type : `${m.type}:${m.id}`)).sort(),
    resources: (def.resources ?? []).map((r) => r.resource).sort(),
    joints: ids(def.form?.joints),
    doors: ids(def.form?.doors),
    stations: ids(def.form?.stations),
    sockets: ids(def.attachNodes),
  };
}

/** Which parts a resting vehicle has, by instance id. What each of them is, `partIdentity` says. */
export function vehicleIdentity(vehicle: VehicleDef): Record<string, string> {
  return Object.fromEntries(vehicle.parts.map((p) => [p.id, p.def]).sort(([a], [b]) => (a! < b! ? -1 : 1)));
}

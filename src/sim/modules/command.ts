/** A command module: who sits in the part, and with them the vessel's seats, its SAS and its commanded rate. */
import type { VehicleDef } from '@/core/contracts/defs';
import type { CommandModuleDef } from '@/core/contracts/modules';
import { DEG } from '@/core/math/scalar';
import { partPoint } from '../vessel/geometry';
import type { CommandRuntime } from '../vessel/types';
import { type KindOf, SAVED, slow } from './kind';

/** What the vehicle says about the command part `instanceId` whose command module is `md` (module index `module`). */
export function commandRuntime(vehicle: VehicleDef, instanceId: string, md: CommandModuleDef, module: number): CommandRuntime {
  // `cameras.cockpit` is an authoring convenience that an uncrewed vehicle does not have.
  const camera = vehicle.cameras.cockpit as VehicleDef['cameras']['cockpit'] | undefined;
  const here = camera !== undefined && camera.part === instanceId;
  return {
    module,
    crew: vehicle.crew.filter((c) => md.seats.some((s) => s.id === c.seat)).map((c) => ({ seat: c.seat, name: c.name })),
    cockpit: md.cockpit !== undefined ? md.cockpit : here ? vehicle.cockpit : null,
    cameraSeat: here ? camera.seat : null,
    sensorCamera: md.sensorCamera ?? null,
    remote: md.remote ?? false,
    gDose: 0,
  };
}

export const command: KindOf<'command'> = {
  type: 'command',
  create: () => ({ type: 'command', crew: 0, crewAlive: true }),
  fields: () => [slow('crew', 'u8', SAVED), slow('crewAlive', 'bool', SAVED)],
  place(at, vehicle) {
    at.p.command = commandRuntime(vehicle, at.p.instanceId, at.def, at.mod);
    at.state.crew = at.p.command.crew.length;
  },
  fit(s, at) {
    const { def, state } = at;
    if (def.sas) s.sasAvailable = true;
    s.maxRate = Math.max(s.maxRate, def.maxRateDegPerS * DEG);
    if (!state.crewAlive) return;
    s.crew += state.crew;
    for (let k = 0; k < state.crew && k < def.seats.length; k++) {
      const seat = partPoint(at.p, def.seats[k]!.pos);
      s.seats.push(seat.x, seat.y, seat.z);
    }
  },
};

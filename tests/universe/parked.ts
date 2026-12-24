/** Real vessels that stand on the ground of the moon, by the metre from one place on it. */
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { IslandEnv } from '@/sim/island';
import { cloneVessel, holdOnGround, type Vessel } from '@/sim/vessel';
import { orbiter } from '../unit/sim-island/helpers';
import { TPS, type Rig } from './fixtures';
import { CAPSULE, type HostRig } from './hostRig';

/** A place on the ground, metres north and east of a point of the moon. */
const SITE = { latitude: 0.3, longitude: 0.5 };
export const place = (rg: Rig, north: number, east: number) => {
  const radius = rg.system.body(rg.moon).radius;
  return { latitude: SITE.latitude + north / radius, longitude: SITE.longitude + east / (radius * Math.cos(SITE.latitude)) };
};

/** A new vessel of the test vehicle: built once, and copied for every other. */
const built = new Map<number, Vessel>();
export function craft(rg: HostRig, id: string, stages: number): Vessel {
  const body = rg.system.body(rg.moon);
  const first = built.get(stages) ?? orbiter(rg.defs, 'built', stages, body.mu, body.radius + 10);
  built.set(stages, first);
  const vessel = cloneVessel(first);
  vessel.id = id;
  vessel.crafts[0]!.craftId = id;
  return vessel;
}

/** A real vessel parked on the ground, or `height` metres above it at rest over it. */
export function stand(rg: HostRig, id: string, owner: string | null, north: number, east: number, height = 0, stages = CAPSULE): void {
  const { latitude, longitude } = place(rg, north, east);
  const body = rg.system.body(rg.moon);
  const vessel = craft(rg, id, stages);
  const up = { x: Math.cos(latitude) * Math.cos(longitude), y: Math.cos(latitude) * Math.sin(longitude), z: Math.sin(latitude) };
  const ut = rg.u.liveTick() / TPS;
  vessel.r = quat.rotate(rg.system.orientation(rg.moon, ut), v3.scale(up, body.radius + 2 + height));
  vessel.v = v3.cross(rg.system.spin(rg.moon), vessel.r);
  if (height === 0) holdOnGround(vessel, rg.host.frames.aim(new IslandEnv(rg.host.terrain, null), rg.moon, vessel.r, ut));
  for (const c of vessel.crafts) c.ownerId = owner;
  if (owner !== null) rg.u.account(owner);
  rg.host.enter(vessel, rg.moon, rg.u.liveTick());
}

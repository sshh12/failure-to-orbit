/** A settlement of rooms on flat ground, documents of it as a host holds them, and a lander over it. */
import type { SettlementDoc } from '@/core/contracts/settlement';
import { quat, type Quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { utOfTick } from '@/sim/clock';
import { dirFromLatLon } from '@/sim/frames/bodyFrames';
import type { AdvanceReport, Island, IslandDeps } from '@/sim/island';
import { applyPose, applyStartResources, landedPose } from '@/sim/island/scenarioStart';
import { bodyOf } from '@/sim/settlement/build';
import type { SettlementBody } from '@/sim/settlement/types';
import { assembleVessel, computeMassProps, seededCraftIds, type Vessel } from '@/sim/vessel';
import { makersOf, moduleOfClass } from '../settlement/kit';
import { input, TICK0, type Setup } from './helpers';

export const LAT = 0.67;
export const LON = 23.47;
export const TOWN = 'first-light';
/** The middle of a module over the ground, and its roof over that. */
export const STANDS = 3.2;
export const ROOF = STANDS + 2.2;

export interface Site {
  body: string;
  up: Vec3;
  /** East, north and up of the site as columns: the axes the town is laid out in. */
  q: Quat;
  radius: number;
}
export function siteOn(s: Setup, body: string): Site {
  const up = dirFromLatLon(LAT * DEG, LON * DEG);
  const east = v3.normalize(v3.cross({ x: 0, y: 0, z: 1 }, up));
  return { body, up, q: quat.fromBasis(east, v3.cross(up, east), up), radius: s.defs.bodies[body]!.radius };
}
export const inSite = (site: Site, x: number, y: number, z: number): Vec3 => v3.addScaled(quat.rotate(site.q, { x, y, z }), site.up, site.radius);

/** Rooms side by side and end to end about a point of the site: `across` by `along`. */
export function block(site: Site, x0: number, y0: number, across: number, along: number, revision = 1, more: Partial<SettlementDoc> = {}): SettlementDoc {
  const modules = Array.from({ length: across * along }, (_, k) => {
    const x = x0 + 4.4 * ((k % across) - (across - 1) / 2);
    const y = y0 + 6.5 * (Math.floor(k / across) - (along - 1) / 2);
    const p = inSite(site, x, y, STANDS);
    return { ...moduleOfClass('room', `room-${k}`, 'crew', [0.9, 0.9, 0.9, 0.9]), p: [p.x, p.y, p.z] as [number, number, number], q: [site.q.x, site.q.y, site.q.z, site.q.w] as [number, number, number, number] };
  });
  return { format: 1, id: TOWN, name: 'First Light', body: site.body, revision, plan: null, site: null, owner: 'crew', access: modules[0]?.access, modules, links: [], claims: [], ...more } as unknown as SettlementDoc;
}

/** Documents as a host or a page holds them: by id and revision. */
export class Documents {
  readonly make = makersOf();
  readonly by = new Map<string, SettlementDoc>();
  constructor(...docs: SettlementDoc[]) {
    for (const d of docs) this.put(d);
  }
  put(d: SettlementDoc): void {
    this.by.set(`${d.id} ${d.revision}`, d);
  }
  readonly find = (id: string, revision: number): SettlementBody | null => {
    const doc = this.by.get(`${id} ${revision}`);
    return doc === undefined ? null : bodyOf(doc, this.make);
  };
}
export const withTown = (s: Setup, docs: Documents): Setup => ({ ...s, deps: { ...s.deps, settlements: docs.find } satisfies IslandDeps });

export const near = (island: Island, revision: number | null, id = TOWN): ReturnType<Island['applyInput']> => island.applyInput(input(island.tick, { kind: 'fixture', id, revision } as never, 'host'));

/** What is in the lander's tanks just before it stands, kg. Its own, and not that of the recorded flight: a flight recorded anew is no other craft here. */
const TOUCHDOWN_LOAD = {
  capsule: { RCSProp: 150, Ablator: 150 },
  'ascent-stage': { LOX: 8452.174, CH4: 2347.826, RCSProp: 228.89 },
  'descent-stage': { LOX: 1257.508, CH4: 349.308, RCSProp: 133.192 },
};

/** The lander at touchdown mass, its pads `height` m over the ground at the site's x and y, going at `v` (east, north, up) against it. */
export function lander(s: Setup, site: Site, x: number, y: number, height: number, v: Vec3, id = 'lander'): Vessel {
  const sc = s.defs.scenarios['qa-powered-descent']!;
  const vessel = assembleVessel(s.defs, sc.vehicle, { stagesAlreadyFired: 6, craft: { craftId: id, joinedTick: 0, ids: seededCraftIds() } });
  applyStartResources(vessel, TOUCHDOWN_LOAD);
  computeMassProps(vessel);
  vessel.hold = null;
  vessel.surface = 'none';
  const ut = utOfTick(TICK0);
  applyPose(vessel, landedPose(s.system, site.body, LAT, LON, vessel, ut, 0, height));
  const fixed = quat.mul(s.system.orientation(site.body, ut), site.q);
  vessel.r = v3.add(vessel.r, quat.rotate(fixed, { x, y, z: 0 }));
  vessel.v = v3.add(v3.cross(s.system.spin(site.body), vessel.r), quat.rotate(fixed, v));
  return vessel;
}

/** Where a craft is from the site: east, north, up of the ground, m. */
export function seen(s: Setup, site: Site, island: Island, v: Vessel): Vec3 {
  const p = quat.rotateInv(s.system.orientation(site.body, utOfTick(island.tick)), v.r);
  return quat.rotateInv(site.q, v3.addScaled(p, site.up, -site.radius));
}

export const fly = (island: Island, ticks: number, each?: (r: AdvanceReport) => void): void => {
  for (let k = 0; k < ticks; k++) {
    const r = island.step();
    each?.(r);
  }
};

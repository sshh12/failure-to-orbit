import type { BodyId } from './defs';

/** data/defs/plans/<id>.json. The same form serves the game's town, a station and later a player's own plan. */
export interface TownPlan {
  id: string;
  name: string;
  /** Places where the layout was tried on the real ground (`tools/plan/site.ts`): all slots level, all spots flat, a way for a loaded truck. The first is offered first. Empty: an orbital plan. */
  sites: PlanSite[];
  orbit: { body: BodyId; altitude: number; inclinationDeg: number } | null;
  slots: PlanSlot[];
  /** Places without a module that belong to the layout: crew pad, stands, fuel points. */
  spots: PlanSpot[];
}

/** The same layout may stand in many places; what depends on the ground stands here. */
export interface PlanSite {
  id: string;
  name: string;
  body: BodyId;
  /** Degrees, as in every data file. */
  lat: number;
  lon: number;
  headingDeg: number;
  /** Landing places measured here. More than the plan has slots: empty landers stay where they are. */
  spots: PlanSpot[];
}
export interface PlanSpot {
  id: string;
  /** m east and north in the plan's own turned axes. */
  at: [number, number];
  headingDeg: number;
  radius: number;
  kind: string;
}

export interface PlanSlot {
  id: string;
  /** Class names of `VehicleDef.slotClass`; compared for equality. */
  accepts: string[];
  /** Ground: m, m. Orbit: null, the place follows from `join`. */
  at: [number, number] | null;
  /** What it covers when unfolded, m in the slot's own axes [x0, y0, x1, y1]; absent = the envelope of the definition. */
  outline?: [number, number, number, number];
  /** Compass angle in the plan's axes: the slot's +y; +x to its right. The plan's +y lies at the site's heading. */
  headingDeg: number;
  /** Slot and socket it will be joined to: 'node-2:north'. The first that exists counts. */
  join: { slot: string; socket: string; own: string }[];
  /** Order that makes sense; a slot whose `after` is empty may be filled at any time. */
  after: string[];
}

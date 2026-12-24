/** What is near an island and not in it: what rests, what coasts on its clock, and the passive vessels of other clocks. */
import { CONTROL_TICK_STEPS } from '@/core/contracts/sim';
import type { StoredValue } from '@/core/contracts/universe';
import { v3, type Vec3 } from '@/core/math/vec3';
import { type FarObject, FarSet, type Island } from '@/sim/island';
import { makeOrbit, propagate } from '@/sim/orbit';
import { structureOf } from '@/sim/vessel';
import type { HostImpl } from '../host';
import { TPS } from '../records';
import { bandOf } from '../screening';
import type { HostedIsland } from './api';
import { approachHorizon } from './approach';
import { drain } from './effects';
import { epochOf } from './journal';
import { farStateAt, passiveStateAt } from './states';
import { putDoc } from './store';

/** The clear orbits about a body by cell at a tick (`UniverseHost.shellGrid`). */
export interface ShellGrid {
  /** Edge of a cell, m. */
  size: number;
  /** The count of the body's clear orbits when it was made, and the count of rows that had ever entered a shell then (`UniverseCore.shellSeq`). */
  count: number;
  entered: number;
  cells: Map<number, string[]>;
  /** Rows whose head is after the grid's tick. */
  ahead: string[];
}

/** Grids kept at once (a cache, not a rule: the islands of a handful of clocks about a handful of bodies refresh in one interval). */
export const SHELL_GRIDS_KEPT = 16;

/** The cell index of a coordinate, clamped so that three of them make one exact number (far cells fold together: more candidates, never fewer). */
export const cellOf = (x: number, size: number): number => Math.max(-32767, Math.min(32767, Math.floor(x / size)));

export const cellKey = (ix: number, iy: number, iz: number): number => ((Math.max(-32767, Math.min(32767, ix)) + 32768) * 65536 + (Math.max(-32767, Math.min(32767, iy)) + 32768)) * 65536 + (Math.max(-32767, Math.min(32767, iz)) + 32768);

/**
 * How far an island may coast on rails before formation must look again, ticks: the smallest reach time of an object that is not in
 * it (an object of its clock, a passive vessel of its neighbour list), and never longer than the neighbour list is good for. At
 * least one control tick.
 */
export function formationHorizon(host: HostImpl, h: HostedIsland): number {
  const island = h.island;
  const tick = island.tick;
  const list = host.neighbours.get(h.id);
  const refresh = Math.max(CONTROL_TICK_STEPS, Math.round(host.u.rules.claim.neighbourRefresh * TPS));
  let horizon = list ? Math.max(CONTROL_TICK_STEPS, list.tick + refresh - tick) : refresh;
  const look = (r: Vec3, v: Vec3, radius: number): void => {
    const tau = island.reach({ r, v, radius }).tau;
    if (Number.isFinite(tau)) horizon = Math.min(horizon, Math.max(CONTROL_TICK_STEPS, Math.floor(tau * TPS)));
  };
  const far = host.fars.get(h.clockId);
  if (far) {
    for (const o of [...far.moving, ...restingBy(host, far, h.clockId, island, horizon / TPS)]) {
      if (o.removed || o.waiting || o.bodyId !== island.bodyId) continue;
      const at = farStateAt(far, o, tick);
      look(at.r, at.v, structureOf(o.vessel).boundingRadius);
    }
  }
  for (const id of list?.ids ?? []) {
    const rec = host.u.vessels.get(id);
    if (!rec || rec.status !== 'passive' || island.member(id)) continue;
    const s = passiveStateAt(host, rec, island.bodyId, Math.max(tick, rec.headTick));
    if (s) look(s.r, s.v, rec.radius);
  }
  return Math.min(horizon, approachHorizon(host, h, horizon));
}

/**
 * The objects at rest in a far set that could come inside the join distance of a member of the island within
 * `seconds` (0: that may be inside it now), in no order; it may name others beside them. Asked of the directory's
 * index of what rests; the few that rest with a pilot aboard are no passive rows and are asked of their clock.
 */
export function restingBy(host: HostImpl, far: FarSet, clockId: string, island: Island, seconds: number): FarObject[] {
  const ids = new Set<string>();
  const { members, bodyId } = island;
  const first = members[0] ? island.stateOf(members[0].vessel.id) : null;
  if (first && host.u.resting.on(bodyId) > 0) {
    let extent = 0;
    let speed = 0;
    for (const m of members) {
      const s = island.stateOf(m.vessel.id)!;
      extent = Math.max(extent, v3.dist(s.r, first.r) + structureOf(m.vessel).boundingRadius);
      speed = Math.max(speed, overGround(host, bodyId, s.r, s.v));
    }
    for (const id of host.u.resting.near(bodyId, first.r, island.tick, reachAtRest(host, bodyId, extent, speed, seconds))) ids.add(id);
  }
  for (const id of host.u.clocks.get(clockId)?.vessels ?? []) if (host.u.vessels.get(id)?.landed) ids.add(id);
  const out: FarObject[] = [];
  for (const id of ids) {
    const o = far.find(id);
    if (o?.resting) out.push(o);
  }
  return out;
}

/** Speed over the turning ground of `bodyId`, m/s: what closes on a thing at rest there. */
export function overGround(host: HostImpl, bodyId: string, r: Vec3, v: Vec3): number {
  return v3.dist(v, v3.cross(host.u.system.spin(bodyId), r));
}

/**
 * How far from a point of an island a thing at rest can stand and still come inside the join distance of a member
 * within `seconds`, m: the members lie within `extent` of the point and cross the ground at `speed` at most. A thing
 * further off is carried by the body at another speed, by the turn of the body over the distance.
 */
export function reachAtRest(host: HostImpl, bodyId: string, extent: number, speed: number, seconds: number): number {
  const c = host.u.rules.claim;
  const closing = seconds + c.joinClosingTime;
  const turn = 1 - closing * v3.len(host.u.system.spin(bodyId));
  // (The radius of a row is about its centre of mass, that of a vessel about its origin: twice the row's bounds both.)
  const reach = extent + 2 * host.u.resting.widestOn(bodyId) + c.joinDistanceBase + closing * speed + 0.5 * c.reachAcceleration * seconds * seconds;
  return turn > 0.1 ? (reach / turn) * (1 + 1e-6) : Infinity;
}

/**
 * U4 ADMIT for the passive vessels that are NOT among the objects of the island's own clock (a parked ship of another pilot, a
 * station, debris of another clock). The candidates are a NEIGHBOUR LIST, made again every `neighbourRefresh` of the island's
 * clock: every passive row that could come inside the join distance before the next refresh. Each candidate is judged at every
 * control tick on its state at the island's tick. True when a copy was admitted.
 */
export function admitStrangers(host: HostImpl, h: HostedIsland): boolean {
  const u = host.u;
  const island = h.island;
  const tick = island.tick;
  const refresh = Math.max(1, Math.round(host.u.rules.claim.neighbourRefresh * TPS));
  let list = host.neighbours.get(h.id);
  if (!list || tick < list.tick || tick - list.tick >= refresh || list.bodyId !== island.bodyId) {
    list = { tick, bodyId: island.bodyId, ids: scanNeighbours(host, h) };
    host.neighbours.set(h.id, list);
    // (The list and the tick it was made at decide when a copy is admitted: written with the scan, `putNear`.)
    putNear(host, h);
  }
  let any = false;
  for (const id of list.ids) {
    const rec = u.vessels.get(id);
    if (!rec || rec.status !== 'passive' || rec.headTick > tick || island.member(id)) continue;
    const s = passiveStateAt(host, rec, island.bodyId, tick);
    if (!s) continue;
    const reach = island.reach({ r: s.r, v: s.v, radius: rec.radius });
    if (!reach.joins) continue;
    if (!u.holder.admit(h.id, id, { gap: reach.distance, closingSpeed: reach.closingSpeed }, epochOf(host, h.id)).ok) continue;
    drain(host);
    any = true;
  }
  return any;
}

/**
 * The neighbour list of an island as the store holds it (`host/near/<id>`). THE EMPTY LIST OF THE TICK FORMATION
 * LAST LOOKED AT IS WRITTEN AS NOTHING: an island alone in its neighbourhood makes that list again at every
 * refresh, and a restored host reads the absence so (`settleRestored`). A list with a vessel in it, a list of an
 * earlier look, and an island formation has looked at without ever making one (tick -1) are documents.
 */
export function putNear(host: HostImpl, h: HostedIsland): void {
  const list = host.neighbours.get(h.id);
  let doc: StoredValue | null;
  if (!list) doc = h.upkeepTick >= 0 ? { tick: -1, bodyId: '', ids: [] } : null;
  else doc = list.ids.length === 0 && list.tick === h.upkeepTick && list.bodyId === h.island.bodyId ? null : { tick: list.tick, bodyId: list.bodyId, ids: [...list.ids] };
  putDoc(host, 'host', `near/${h.id}`, doc);
}

export function scanNeighbours(host: HostImpl, h: HostedIsland): string[] {
  const u = host.u;
  const island = h.island;
  const tick = island.tick;
  const anchorId = island.anchorId;
  const anchor = anchorId !== null ? island.stateOf(anchorId) : null;
  if (!anchor) return [];
  // How far the island reaches from its anchor.
  let extent = 0;
  for (const m of island.members) {
    const s = island.stateOf(m.vessel.id)!;
    extent = Math.max(extent, v3.dist(s.r, anchor.r) + structureOf(m.vessel).boundingRadius);
  }
  const c = u.rules.claim;
  const seconds = host.u.rules.claim.neighbourRefresh;
  const out: string[] = [];
  // THE RADIAL BAND: a row whose conic stays outside the shell the island can reach before the next refresh is
  // not propagated at all. The shell: the anchor's radius, the island's extent, and the slack below with the
  // largest relative speed two coasting vessels at this radius can have (each under the escape speed there).
  const mu = u.system.body(island.bodyId).mu;
  const radius = v3.len(anchor.r);
  const fastest = v3.len(anchor.v) + Math.sqrt((2 * mu) / Math.max(1, radius - extent));
  const shell = extent + c.joinDistanceBase + (seconds + c.joinClosingTime) * fastest + 0.5 * c.reachAcceleration * seconds * seconds;
  const look = (id: string, coasting: boolean): void => {
    const rec = u.vessels.get(id);
    if (!rec || rec.status !== 'passive' || rec.headTick > tick + seconds * TPS) return;
    // The objects of the island's own clock are judged on their own states, every control tick (`formAbout`).
    if (host.home.get(id) === h.clockId) return;
    if (coasting) {
      const band = bandOf(u, rec);
      if (band.rp - rec.radius > radius + shell || band.ra + rec.radius < radius - shell) return;
    }
    const s = passiveStateAt(host, rec, island.bodyId, Math.max(tick, rec.headTick));
    if (!s) return;
    const rel = v3.dist(s.v, anchor.v);
    const slack = c.joinDistanceBase + (seconds + c.joinClosingTime) * rel + 0.5 * c.reachAcceleration * seconds * seconds;
    if (v3.dist(s.r, anchor.r) - extent - rec.radius <= slack) out.push(id);
  };
  // The clear orbits about the body are asked of THE GRID of this refresh interval (a coarse spatial hash, built
  // once for every island that makes its list in the interval): the rows in the cells within reach of the anchor,
  // where the reach is the shell's slack and what a row can have moved since the grid's tick.
  const interval = Math.max(1, Math.round(seconds * TPS));
  const gridTick = Math.floor(tick / interval) * interval;
  const reach = shell + seconds * fastest;
  const grid = shellGrid(host, island.bodyId, gridTick, interval, reach);
  const span = Math.ceil(reach / grid.size);
  const cx = cellOf(anchor.r.x, grid.size);
  const cy = cellOf(anchor.r.y, grid.size);
  const cz = cellOf(anchor.r.z, grid.size);
  for (let ix = cx - span; ix <= cx + span; ix++) {
    for (let iy = cy - span; iy <= cy + span; iy++) {
      for (let iz = cz - span; iz <= cz + span; iz++) {
        const ids = grid.cells.get(cellKey(ix, iy, iz));
        if (ids) for (const id of ids) look(id, true);
      }
    }
  }
  for (const id of grid.ahead) look(id, true);
  for (const id of u.wanderers) look(id, false);
  if (u.resting.on(island.bodyId) > 0) {
    const reach = reachAtRest(host, island.bodyId, extent, overGround(host, island.bodyId, anchor.r, anchor.v), seconds);
    for (const id of u.resting.near(island.bodyId, anchor.r, tick, reach)) look(id, false);
  }
  return out.sort();
}

/**
 * The clear orbits about a body in a grid of cubic cells at a tick of the neighbour grid (a multiple of the refresh interval): each
 * row where its conic puts it at that tick, or where it stands at its head when its head lies within the interval (the asker's
 * reach covers what it moves from there). One propagation per row per interval, whatever the number of islands; a row whose head is
 * after the interval is kept beside the grid (`ahead`). A grid is made again when the body's clear orbits have changed; a handful
 * of ticks are kept (the islands of other clocks stand at other ticks).
 */
export function shellGrid(host: HostImpl, bodyId: string, gridTick: number, interval: number, size: number): ShellGrid {
  const u = host.u;
  const key = `${bodyId}@${gridTick}`;
  const set = u.shells.get(bodyId);
  const count = set ? set.size : 0;
  const known = host.shellGrids.get(key);
  // (The same rows as when it was made: as many, and none has entered a shell since. A count alone is the same
  // after one row left and another came, and a grid that misses a row misses a neighbour.)
  if (known && known.count === count && known.entered === u.shellSeq) return known;
  const grid: ShellGrid = { size, count, entered: u.shellSeq, cells: new Map(), ahead: [] };
  const mu = u.system.body(bodyId).mu;
  for (const id of set ?? []) {
    const rec = u.vessels.get(id);
    if (!rec || rec.status !== 'passive') continue;
    if (rec.headTick > gridTick + interval) {
      grid.ahead.push(id);
      continue;
    }
    const r = rec.headTick >= gridTick ? rec : propagate(makeOrbit(bodyId, mu, { x: rec.x, y: rec.y, z: rec.z }, { x: rec.vx, y: rec.vy, z: rec.vz }, rec.headTick / TPS), gridTick / TPS).r;
    const cell = cellKey(cellOf(r.x, size), cellOf(r.y, size), cellOf(r.z, size));
    const ids = grid.cells.get(cell);
    if (ids) ids.push(id);
    else grid.cells.set(cell, [id]);
  }
  if (!known && host.shellGrids.size >= SHELL_GRIDS_KEPT) host.shellGrids.delete(host.shellGrids.keys().next().value as string);
  host.shellGrids.set(key, grid);
  return grid;
}

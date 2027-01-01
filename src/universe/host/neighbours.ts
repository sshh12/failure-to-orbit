/** What is near an island and not in it: what rests, what coasts on its clock, and the passive vessels of other clocks. */
import { CONTROL_TICK_STEPS } from '@/core/contracts/sim';
import type { StoredValue } from '@/core/contracts/universe';
import type { VesselDoc } from '@/core/contracts/versions';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { type FarObject, type Island, railsStateAt } from '@/sim/island';
import { makeOrbit, propagate, type Orbit } from '@/sim/orbit';
import { structureOf } from '@/sim/vessel';
import type { HostImpl } from '../host';
import type { PortVessel } from '../port';
import { TPS } from '../records';
import { bandOf } from '../screening';
import type { HostedIsland } from './api';
import { approachHorizon } from './approach';
import type { Look } from './documents';
import { drain } from './effects';
import { epochOf } from './journal';
import { farStateAt, passiveStateAt } from './states';
import { farRowOf, orbitOfRow, putDoc } from './store';
import { farObject } from './world';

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
  for (const o of far?.moving ?? []) {
    if (o.removed || o.waiting || o.bodyId !== island.bodyId) continue;
    const at = farStateAt(far!, o, tick);
    look(at.r, at.v, structureOf(o.vessel).boundingRadius);
  }
  const lookAt = (id: string, radii: number): void => {
    const rec = host.u.vessels.get(id);
    if (!rec || rec.status !== 'passive' || island.member(id)) return;
    const s = beside(host, rec, island);
    if (s) look(s.r, s.v, radii * rec.radius);
  };
  // (Formation judges what rests by the sphere about its origin, which lies within twice the row's.)
  for (const id of restingIds(host, h.clockId, island, horizon / TPS)) lookAt(id, 2);
  for (const id of list?.ids ?? []) lookAt(id, 1);
  return Math.min(horizon, approachHorizon(host, h, horizon));
}

/** Where a passive vessel is at an island's tick. Its row may begin after it: at rest, and on a conic that is clear, it was there before; any other is where its row begins. */
function beside(host: HostImpl, rec: PortVessel, { bodyId, tick }: Island): { r: Vec3; v: Vec3 } | null {
  const still = rec.landed || host.u.shells.get(rec.bodyId)?.has(rec.id) === true;
  return passiveStateAt(host, rec, bodyId, still ? tick : Math.max(tick, rec.headTick));
}

/** The objects at rest on their body in the far set of a clock that `restingIds` names. */
export function restingBy(host: HostImpl, clockId: string, island: Island, seconds: number): FarObject[] {
  const out: FarObject[] = [];
  for (const id of restingIds(host, clockId, island, seconds)) {
    const o = farObject(host, id)?.object;
    if (o?.resting) out.push(o);
  }
  return out;
}

/** The objects of a clock on conics that meet nothing that could come inside the join distance of a member of the island within `seconds`; it may name others beside them. */
export function coastingBy(host: HostImpl, clockId: string, island: Island, seconds: number): FarObject[] {
  const { bodyId, tick } = island;
  const anchor = island.anchorId !== null ? island.stateOf(island.anchorId) : null;
  if (!anchor || !host.u.shells.get(bodyId)?.size) return [];
  const { shell, fastest } = shellAbout(host, island, anchor, seconds);
  const out: FarObject[] = [];
  for (const id of coastingNear(host, bodyId, anchor.r, tick, shell, fastest)) {
    const o = host.home.get(id) === clockId && coastsClear(host, id) ? farObject(host, id)?.object : undefined;
    if (o) out.push(o);
  }
  return out;
}

/** How far from the anchor of an island something that coasts can be and still meet it within `seconds`, m, and the most two that coast there differ in speed, m/s (each under the escape speed). */
function shellAbout(host: HostImpl, island: Island, anchor: { r: Vec3; v: Vec3 }, seconds: number): { extent: number; shell: number; fastest: number } {
  const c = host.u.rules.claim;
  let extent = 0;
  for (const m of island.members) {
    const s = island.stateOf(m.vessel.id)!;
    extent = Math.max(extent, v3.dist(s.r, anchor.r) + structureOf(m.vessel).boundingRadius);
  }
  const fastest = v3.len(anchor.v) + Math.sqrt((2 * host.u.system.body(island.bodyId).mu) / Math.max(1, v3.len(anchor.r) - extent));
  return { extent, fastest, shell: extent + c.joinDistanceBase + (seconds + c.joinClosingTime) * fastest + 0.5 * c.reachAcceleration * seconds * seconds };
}

/**
 * What a clock paces that rests on its body and could come inside the join distance of a member of the island within
 * `seconds` (0: that may be inside it now), in no order; it may name others beside them. Asked of the directory's
 * index of what rests; the few that rest with a pilot aboard are no passive rows and are asked of their clock.
 */
function restingIds(host: HostImpl, clockId: string, island: Island, seconds: number): Set<string> {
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
    for (const id of host.u.resting.near(bodyId, first.r, island.tick, reachAtRest(host, bodyId, extent, speed, seconds))) if (host.home.get(id) === clockId) ids.add(id);
  }
  for (const id of host.u.clocks.get(clockId)?.vessels ?? []) if (host.u.vessels.get(id)?.landed && host.home.get(id) === clockId) ids.add(id);
  return ids;
}

/** A vessel of a clock comes to rest on its conic: it is on the lists of the islands there from now on, not from when they are next made. */
export function comesToCoast(host: HostImpl, clockId: string, o: FarObject): void {
  for (const h of host.islands.values()) {
    const list = host.neighbours.get(h.id);
    if (!list || h.clockId !== clockId || h.island.bodyId !== o.bodyId || list.bodyId !== o.bodyId || list.ids.includes(o.vessel.id)) continue;
    list.ids.push(o.vessel.id);
    list.ids.sort();
    putNear(host, h);
  }
}

/** True for a vessel of a clock that coasts and no advance of its far set looks at. */
function coastsClear(host: HostImpl, vesselId: string): boolean {
  if (host.documents.awayAs(vesselId)) return true;
  return host.fars.get(host.home.get(vesselId)!)?.find(vesselId)?.resting === true;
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
 * U4 ADMIT for the passive vessels that `formAbout` does not judge: those of other clocks (a parked ship of another pilot, a
 * station, debris) and those of the island's own on a conic that meets nothing. The candidates are a NEIGHBOUR LIST, made again every `neighbourRefresh` of the island's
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
  const c = u.rules.claim;
  const seconds = host.u.rules.claim.neighbourRefresh;
  const out: string[] = [];
  // THE RADIAL BAND: a row whose conic stays outside the shell the island can reach before the next refresh is
  // not propagated at all.
  const { extent, shell, fastest } = shellAbout(host, island, anchor, seconds);
  const radius = v3.len(anchor.r);
  const look = (id: string, coasting: boolean): void => {
    const rec = u.vessels.get(id);
    if (!rec || rec.status !== 'passive' || rec.headTick > tick + seconds * TPS) return;
    // The objects of the island's own clock that rest on their body or move are judged on their own states, every control tick (`formAbout`).
    if (host.home.get(id) === h.clockId && (rec.landed || !coastsClear(host, id))) return;
    if (coasting) {
      const band = bandOf(u, rec);
      if (band.rp - rec.radius > radius + shell || band.ra + rec.radius < radius - shell) return;
    }
    const s = beside(host, rec, island);
    if (!s) return;
    const rel = v3.dist(s.v, anchor.v);
    const slack = c.joinDistanceBase + (seconds + c.joinClosingTime) * rel + 0.5 * c.reachAcceleration * seconds * seconds;
    if (v3.dist(s.r, anchor.r) - extent - rec.radius <= slack) out.push(id);
  };
  for (const id of coastingNear(host, island.bodyId, anchor.r, tick, shell, fastest)) look(id, true);
  for (const id of u.wanderers) look(id, false);
  if (u.resting.on(island.bodyId) > 0) {
    const reach = reachAtRest(host, island.bodyId, extent, overGround(host, island.bodyId, anchor.r, anchor.v), seconds);
    for (const id of u.resting.near(island.bodyId, anchor.r, tick, reach)) look(id, false);
  }
  return out.sort();
}

/**
 * The vessels on clear orbits about a body that may be within `reach` of a point at `tick`, none of them faster than `fastest`;
 * it may name others beside them. Asked of THE GRID of the refresh interval (a coarse spatial hash, built once for whoever asks
 * in the interval): the rows in the cells within the reach and what a row can have moved since the grid's tick.
 */
function coastingNear(host: HostImpl, bodyId: string, at: Vec3, tick: number, within: number, fastest: number): string[] {
  const seconds = host.u.rules.claim.neighbourRefresh;
  const interval = Math.max(1, Math.round(seconds * TPS));
  const reach = within + seconds * fastest;
  const grid = shellGrid(host, bodyId, Math.floor(tick / interval) * interval, interval, reach);
  const span = Math.ceil(reach / grid.size);
  const cx = cellOf(at.x, grid.size);
  const cy = cellOf(at.y, grid.size);
  const cz = cellOf(at.z, grid.size);
  const out: string[] = [];
  for (let ix = cx - span; ix <= cx + span; ix++) {
    for (let iy = cy - span; iy <= cy + span; iy++) {
      for (let iz = cz - span; iz <= cz + span; iz++) {
        const ids = grid.cells.get(cellKey(ix, iy, iz));
        if (ids) for (const id of ids) out.push(id);
      }
    }
  }
  out.push(...grid.ahead);
  return out;
}

/** A vessel outside every island that nothing moves but its body or its conic, as whoever looks at it from outside sees it at a tick. */
export interface Still {
  id: string;
  /** On its conic. */
  coasts: boolean;
  r: Vec3;
  v: Vec3;
  q: Quat;
  stage: number;
  throttle: number;
}

/** Who looks, from where (BCI) and how far: at what coasts, and with `resting` at what is at rest too; `followed` are seen wherever they are. */
export interface StillAsked {
  clockId: string;
  bodyId: string;
  at: Vec3;
  tick: number;
  reach: number;
  resting: boolean;
  followed: readonly (string | null)[];
}

/**
 * What a clock paces about a body that is at rest or coasts clear of everything, as far as somebody looks, in the order it came
 * into being. READ OFF ROWS AND DOCUMENTS: a base is seen by everybody within hundreds of kilometres of it, and nobody's look
 * builds it.
 */
export function stillNear(host: HostImpl, { clockId, bodyId, at, tick, reach, resting, followed }: StillAsked): Still[] {
  const { u } = host;
  const body = u.system.body(bodyId);
  const fastest = Math.sqrt((2 * body.mu) / Math.max(body.radius, v3.len(at) - reach));
  const near = new Set([...(resting ? u.resting.near(bodyId, at, tick, reach + 2 * u.resting.widestOn(bodyId)) : []), ...(u.shells.get(bodyId)?.size ? coastingNear(host, bodyId, at, tick, reach, fastest) : [])]);
  const out: Still[] = [];
  for (const id of new Set([...near, ...followed])) {
    if (id === null || host.home.get(id) !== clockId) continue;
    const look = stillLook(host, clockId, id, bodyId);
    if (!look) continue;
    const s = stillAt(host, look, bodyId, tick);
    if (v3.dist(s.r, at) <= reach || followed.includes(id)) out.push({ id, coasts: look.orbit !== null, ...s, stage: look.stage, throttle: look.throttle });
  }
  return out.sort((a, b) => (host.orders.get(a.id) ?? 0) - (host.orders.get(b.id) ?? 0));
}

/** What paces a vessel that is outside every island and which body it is about, and how it looks there at rest or on a clear conic (null: it moves). */
export function outside(host: HostImpl, vesselId: string): { clockId: string; bodyId: string; still: Look | null } | null {
  const clockId = host.home.get(vesselId);
  const rec = host.u.vessels.get(vesselId);
  return clockId === undefined || !rec ? null : { clockId, bodyId: rec.bodyId, still: stillLook(host, clockId, vesselId, rec.bodyId) };
}

/** What is seen of a vessel at rest or on a clear conic about `bodyId`: of one that is built off the vessel, of any other off its document. Null of what moves, and of what is about another body. */
function stillLook(host: HostImpl, clockId: string, vesselId: string, bodyId: string): Look | null {
  if (host.u.vessels.get(vesselId)?.bodyId !== bodyId) return null;
  const away = host.documents.awayAs(vesselId);
  if (away) return (away.look ??= lookOf(JSON.parse(away.text) as VesselDoc, orbitOfRow(farRowOf(host, vesselId))));
  const o = host.fars.get(clockId)?.find(vesselId);
  if (!o?.resting || o.bodyId !== bodyId) return null;
  const v = o.vessel;
  const seen = { stage: v.crafts[v.helm.craft]?.nextStage ?? 0, throttle: v.appliedControls.throttle };
  if (v.hold !== null) return { orbit: null, p: v.anchor!.rFixed, v: v3.zero(), q: v.anchor!.qFixed, ...seen };
  const com = v.mp.com;
  return { orbit: o.orbit, p: v3.neg(quat.rotate(v.q, com)), v: v3.neg(quat.rotate(v.q, v3.cross(v.w, com))), q: v.q, ...seen };
}

export function lookOf(doc: VesselDoc, orbit: Orbit | null): Look {
  const helm = doc.switches?.from?.craft;
  const seen = { stage: (doc.crafts.find((c) => c.craft === helm) ?? doc.crafts[0]!).nextStage, throttle: doc.switches?.throttle ?? 0 };
  if ('hold' in doc.at) return { orbit: null, p: doc.at.hold.p, v: v3.zero(), q: doc.at.hold.q, ...seen };
  const com = railsStateAt(orbit!, doc.tick / TPS);
  return { orbit, p: v3.sub(v3.fromTuple(doc.at.r), com.r), v: v3.sub(v3.fromTuple(doc.at.v), com.v), q: quat.fromTuple(doc.at.q), ...seen };
}

/** Where a still vessel's origin is at a tick and how it is turned: carried by its body, or beside its centre of mass on its conic. */
export function stillAt(host: HostImpl, look: Look, bodyId: string, tick: number): { r: Vec3; v: Vec3; q: Quat } {
  if (look.orbit !== null) {
    const com = railsStateAt(look.orbit, tick / TPS);
    return { r: v3.add(com.r, look.p), v: v3.add(com.v, look.v), q: look.q };
  }
  const turned = host.frames.orientAt(bodyId, tick / TPS);
  const r = quat.rotate(turned, look.p);
  return { r, v: v3.cross(host.u.system.spin(bodyId), r), q: quat.normalize(quat.mul(turned, look.q)) };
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

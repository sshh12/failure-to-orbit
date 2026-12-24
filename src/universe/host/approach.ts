/** Islands of one clock that come near each other, and become one before they touch. */
import { CONTROL_TICK_STEPS } from '@/core/contracts/sim';
import { v3, type Vec3 } from '@/core/math/vec3';
import { reachTime } from '@/sim/island';
import { structureOf } from '@/sim/vessel';
import type { HostImpl } from '../host';
import { TPS } from '../records';
import type { HostedIsland } from './api';
import { drain } from './effects';
import { reportIsland } from './formation';
import { epochOf, writeRow } from './journal';
import { cellKey, cellOf, SHELL_GRIDS_KEPT } from './neighbours';
import { memberStateAt } from './states';

/**
 * THE ISLANDS OF ONE CLOCK ABOUT ONE BODY BY CELL: every member where it stood when the grid was made. It is made again when an
 * island of it stands at a later tick than any did then, or the set of islands changed: once a control tick, whatever the number of
 * islands. A cell is as wide as two islands can close on each other, at twice the fastest member's speed, in the time the merge
 * rule looks ahead and in the neighbour refresh: an island whose members are all outside the 27 cells about a member cannot be
 * inside the join distance of it within that time.
 */
export interface IslandGrid {
  version: number;
  /** The latest tick an island of it stood at when it was made, and how far apart in time the islands stood, s (with a control tick for those that step on before they ask). */
  maxTick: number;
  spread: number;
  /** Islands in it. */
  count: number;
  /** Edge of a cell, m; the fastest member's speed, m/s; the largest bounding radius, m. */
  size: number;
  vmax: number;
  rmax: number;
  cells: Map<number, string[]>;
}

/**
 * MERGING BY PREDICTED APPROACH. Two islands of one clock about one body merge at the tick at which a member of one WILL BE inside
 * the join distance of a member of the other, decided as soon as that tick lies within `claim.joinClosingTime` of the later of the
 * two islands (`approachTick`). Both are told the tick and neither steps past it (`mergeAt`, a journaled input; a rails advance
 * lands on it); when both stand there the island that holds the anchor of the union takes the other's vessels, by value, with their
 * seats. The join distance leaves `joinDistanceBase - armedMarginBase` and the same closing time to the armed margin, where contact
 * begins to be evaluated: the pair is in ONE island before that, at any closing speed, whether the islands keep step, one lags, or
 * one coasts while the other integrates.
 */
export function mergePass(host: HostImpl, about?: HostedIsland): void {
  if (host.islands.size < 2) return;
  // The pairs of the island that has just advanced (a pair changes only when one of its two does), or of every
  // island in turn. The partners come from the grid of the clock's islands about the body (`IslandGrid`): an
  // island with no member in the cells about this one cannot come inside the join distance within the lead.
  const list = about ? [about] : [...host.islands.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
  for (const h of list) {
    if (!host.islands.has(h.id)) continue;
    const partners = new Set(islandsNear(host, h, islandGrid(host, h)));
    // (The island a merge is pending with, wherever the grid has it.)
    const with_ = host.u.islands.get(h.id)?.mergeWith ?? null;
    if (with_ !== null && host.islands.has(with_)) partners.add(with_);
    for (const id of [...partners].sort()) {
      const o = host.islands.get(id);
      if (!o || !host.islands.has(h.id)) continue;
      const a = h.id < o.id ? h : o;
      const b = h.id < o.id ? o : h;
      if (a.clockId !== b.clockId || a.island.bodyId !== b.island.bodyId) continue;
      const ra = host.u.islands.get(a.id);
      const rb = host.u.islands.get(b.id);
      if (!ra || !rb) continue;
      const pending = ra.mergeWith === b.id && rb.mergeWith === a.id;
      if (!pending) {
        if (ra.mergeTick !== null || rb.mergeTick !== null) continue;
        const at = approachTick(host, a, b);
        if (at === null || !host.u.holder.decideMerge(a.id, b.id, at, [epochOf(host, a.id), epochOf(host, b.id)])) continue;
        drain(host);
      }
      const tick = host.u.islands.get(a.id)?.mergeTick ?? null;
      if (tick === null || a.island.tick !== tick || b.island.tick !== tick) continue;
      // Both stand at the merge tick: the directory is told where, then the flip.
      reportIsland(host, a);
      reportIsland(host, b);
      host.u.holder.completeMerge(a.id, b.id, [epochOf(host, a.id), epochOf(host, b.id)]);
      drain(host);
      const kept = host.islands.get(a.id) ?? host.islands.get(b.id);
      if (kept) {
        kept.island.refreshMargins();
        writeRow(host, kept, 'margins', kept.island.tick, null);
      }
    }
  }
}

/**
 * The first control tick, from the later of the two islands' ticks on and within `claim.joinClosingTime` of it, at which a member
 * of `b` is inside the join distance of a member of `a`: the islands' own rule on the pair's relative motion, each member on a
 * straight line from its state at its island's tick. Null when no pair comes that near within the lead. Over the lead a straight
 * line is the coast to within centimetres; a pair that changes course is judged again at the next control tick, until its merge
 * tick is decided.
 * THE MARGIN OF THE PREDICTION. The two must be ONE island before either is inside the other's armed margin, at every closing
 * speed, coasting or under thrust:
 *   1. A MERGE TICK IS A CONTROL TICK, and the first control tick INSIDE the join distance may be a control tick of relative motion
 *      inside it (2,000 m at 60 km/s). So the tick is the first at which the pair is within ONE CONTROL TICK OF ITS RELATIVE SPEED
 *      of the join distance.
 *   2. A MOVER UNDER THRUST is nearer at the merge tick than its straight line, and closes faster: by `claim.reachAcceleration`
 *      over the look-ahead, `a t^2 / 2` of distance and `armedClosingTime x a t` of armed margin. What the join distance does not
 *      already leave to the armed margin at the pair's closing speed is added (`thrustAhead`).
 */
export function approachTick(host: HostImpl, a: HostedIsland, b: HostedIsland): number | null {
  const c = host.u.rules.claim;
  const lead = c.joinClosingTime;
  const at = Math.max(a.island.tick, b.island.tick);
  const first = Math.ceil(at / CONTROL_TICK_STEPS) * CONTROL_TICK_STEPS;
  const da = (at - a.island.tick) / TPS;
  const db = (at - b.island.tick) / TPS;
  const controlTick = CONTROL_TICK_STEPS / TPS;
  const ahead = lead + CONTROL_TICK_STEPS / TPS;
  const thrust = c.reachAcceleration * ahead * (ahead / 2 + c.armedClosingTime);
  /** What the thrust of the look-ahead needs beyond what the join distance leaves to the armed margin at this closing speed, m. */
  const thrustAhead = (closing: number): number => Math.max(0, thrust - (c.joinDistanceBase - c.armedMarginBase) - (c.joinClosingTime - c.armedClosingTime) * closing);
  const steps = Math.ceil((lead * TPS) / CONTROL_TICK_STEPS);
  let best: number | null = null;
  // (Each member where it IS at the later tick, `memberStateAt`: on its conic or at rest, exactly; only one that is
  // integrated at the earlier tick is brought forward on a straight line.)
  const membersB = b.island.members.map((m) => ({ s: memberStateAt(host, b, m, at), radius: structureOf(m.vessel).boundingRadius }));
  for (const ma of a.island.members) {
    const sa = memberStateAt(host, a, ma, at);
    const ra = structureOf(ma.vessel).boundingRadius;
    for (const mb of membersB) {
      const w = v3.sub(mb.s.v, sa.v);
      const d0 = v3.sub(v3.addScaled(mb.s.r, mb.s.v, mb.s.exact ? 0 : db), v3.addScaled(sa.r, sa.v, sa.exact ? 0 : da));
      const reach = ra + mb.radius;
      const speed = v3.len(w);
      // Not inside within the lead at any closing speed: the next pair.
      if (v3.len(d0) - reach > c.joinDistanceBase + (c.joinClosingTime + lead + controlTick) * speed + (first - at) / TPS * speed + thrust) continue;
      for (let k = 0; k <= steps; k++) {
        const tick = k === 0 ? at : first + (k - 1) * CONTROL_TICK_STEPS;
        if (best !== null && tick >= best) break;
        const d = v3.addScaled(d0, w, (tick - at) / TPS);
        const dist = v3.len(d);
        const closing = dist > 0 ? Math.max(0, -v3.dot(d, w) / dist) : 0;
        if (dist - reach <= c.joinDistanceBase + c.joinClosingTime * closing + controlTick * speed + thrustAhead(closing)) {
          best = tick;
          break;
        }
      }
    }
  }
  return best;
}

/**
 * How far an island may coast before a member of ANOTHER island of its clock about its body could be inside
 * the join distance (the island's own reach time, with the worst-case mutual acceleration), ticks; at least
 * one control tick. The merge is decided before that (`mergePass`): no rails advance passes an encounter of
 * two islands, whoever asks for the advance. An island that stands at an earlier or a later tick is judged
 * where it stands, with the difference taken off the time.
 */
export function approachHorizon(host: HostImpl, h: HostedIsland, wanted: number): number {
  let horizon = Infinity;
  if (host.islands.size < 2) return horizon;
  const island = h.island;
  const look = (other: HostedIsland): void => {
    const apart = Math.abs(other.island.tick - island.tick);
    for (const m of other.island.members) {
      // (Where the member IS at this island's tick: an island that rests stands at an earlier one. Only a member
      // that is integrated elsewhere is judged where it stands, with the difference taken off the time.)
      const s = memberStateAt(host, other, m, island.tick);
      const tau = island.reach({ r: s.r, v: s.v, radius: structureOf(m.vessel).boundingRadius }).tau;
      if (Number.isFinite(tau)) horizon = Math.min(horizon, Math.max(CONTROL_TICK_STEPS, Math.floor(tau * TPS) - (s.exact ? 0 : apart)));
    }
  };
  const grid = islandGrid(host, h);
  if (grid.count < 2) return horizon;
  for (const id of islandsNear(host, h, grid)) look(host.islands.get(id)!);
  // An island with no member in the cells about this one is further than a cell's edge from every member: it
  // cannot be inside the join distance sooner than this, at the worst closing speed and acceleration. While
  // the caller wants no more than that (or a near island allows no more), the others need not be asked.
  const c = host.u.rules.claim;
  const closing = 2 * (grid.vmax + c.reachAcceleration * grid.spread);
  const gap = grid.size - 2 * grid.rmax - grid.vmax * grid.spread - (c.joinDistanceBase + c.joinClosingTime * closing);
  const beyond = Math.max(CONTROL_TICK_STEPS, Math.floor(reachTime(gap, closing, c.reachAcceleration) * TPS) - Math.ceil(grid.spread * TPS));
  if (Math.min(horizon, wanted) <= beyond) return horizon;
  // The caller wants to coast further than the grid vouches for: every island is asked, as before there was a grid.
  for (const other of host.islands.values()) if (other !== h && other.clockId === h.clockId && other.island.bodyId === island.bodyId) look(other);
  return horizon;
}

/** The grid of the islands of `h`'s clock about its body, made again when it is out of date (`IslandGrid`). */
export function islandGrid(host: HostImpl, h: HostedIsland): IslandGrid {
  const key = `${h.clockId}|${h.island.bodyId}`;
  const known = host.islandGrids.get(key);
  if (known && known.version === host.islandsVersion && h.island.tick <= known.maxTick) return known;
  const c = host.u.rules.claim;
  let maxTick = -Infinity;
  let minTick = Infinity;
  let vmax = 0;
  let rmax = 0;
  let count = 0;
  const members: { id: string; r: Vec3 }[] = [];
  const about: HostedIsland[] = [];
  for (const o of host.islands.values()) {
    if (o.clockId !== h.clockId || o.island.bodyId !== h.island.bodyId) continue;
    about.push(o);
    maxTick = Math.max(maxTick, o.island.tick);
  }
  count = about.length;
  // EVERY MEMBER WHERE IT IS AT THE LATEST TICK ANY OF THE ISLANDS STANDS AT (`memberStateAt`): an island that
  // rests is put where its conic has carried it, not where it stood up to a look of formation ago. Only an
  // island with a member that is integrated at another tick is in the grid where it stood, and counts in the
  // spread the cells allow for.
  minTick = maxTick;
  for (const o of about) {
    for (const m of o.island.members) {
      const s = memberStateAt(host, o, m, maxTick);
      if (!s.exact) minTick = Math.min(minTick, o.island.tick);
      vmax = Math.max(vmax, v3.len(s.v));
      rmax = Math.max(rmax, structureOf(m.vessel).boundingRadius);
      members.push({ id: o.id, r: s.r });
    }
  }
  // (An island steps up to a control tick past the grid's latest tick before it asks again.)
  const spread = (maxTick - minTick + CONTROL_TICK_STEPS) / TPS;
  const closing = 2 * (vmax + c.reachAcceleration * spread);
  const join = c.joinDistanceBase + c.joinClosingTime * closing;
  // What the merge rule looks at (`approachTick`: inside the join distance, a control tick of relative motion and
  // the thrust of the look-ahead within the closing time, from where the two stand, the lagging one brought
  // forward), and what a rails advance may not pass within a neighbour refresh.
  const ahead = c.joinClosingTime + CONTROL_TICK_STEPS / TPS;
  const merge = join + 2 * rmax + closing * (c.joinClosingTime + 2 * CONTROL_TICK_STEPS / TPS + 3 * spread) + c.reachAcceleration * ahead * (ahead / 2 + c.armedClosingTime);
  const size = Math.max(merge, join + 2 * rmax + closing * (c.neighbourRefresh + spread) + (c.reachAcceleration * c.neighbourRefresh * c.neighbourRefresh) / 2);
  const cells = new Map<number, string[]>();
  for (const m of members) {
    const cell = cellKey(cellOf(m.r.x, size), cellOf(m.r.y, size), cellOf(m.r.z, size));
    const ids = cells.get(cell);
    if (!ids) cells.set(cell, [m.id]);
    else if (ids[ids.length - 1] !== m.id) ids.push(m.id);
  }
  const grid: IslandGrid = { version: host.islandsVersion, maxTick, spread, count, size, vmax, rmax, cells };
  if (!known && host.islandGrids.size >= SHELL_GRIDS_KEPT) host.islandGrids.delete(host.islandGrids.keys().next().value as string);
  host.islandGrids.set(key, grid);
  return grid;
}

/** The islands of the grid with a member in the cells about a member of `h` (never `h`), by id. */
export function islandsNear(host: HostImpl, h: HostedIsland, grid: IslandGrid): string[] {
  const out = new Set<string>();
  for (const m of h.island.members) {
    // (Where the member is at the grid's tick, as the grid has it.)
    const s = memberStateAt(host, h, m, grid.maxTick);
    const cx = cellOf(s.r.x, grid.size);
    const cy = cellOf(s.r.y, grid.size);
    const cz = cellOf(s.r.z, grid.size);
    for (let ix = cx - 1; ix <= cx + 1; ix++) {
      for (let iy = cy - 1; iy <= cy + 1; iy++) {
        for (let iz = cz - 1; iz <= cz + 1; iz++) {
          const ids = grid.cells.get(cellKey(ix, iy, iz));
          if (ids) for (const id of ids) if (id !== h.id && host.islands.has(id)) out.add(id);
        }
      }
    }
  }
  return [...out].sort();
}

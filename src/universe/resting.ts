/**
 * THINGS AT REST, BY BODY AND PLACE. Every row the directory holds that stands on a body is here, whatever clock
 * paces it: a parked ship, a spent stage, a wreck. They do not move about their body, so a grid in the frame that
 * turns with it is written when one comes to rest and when one leaves, and read by everybody who asks what stands
 * near a point: what an island may join, what the range recovers, what a pilot is shown. The cost of a question
 * follows what is near, not how much is parked.
 *
 * AN ANSWER IS A SUPERSET. The caller judges each row by its own rule on its own state; this only leaves out what
 * certainly lies beyond the distance asked for. A row whose head is after the asked tick stands at its head: it is
 * always in the answer about its body.
 */
import { quat } from '@/core/math/quat';
import type { Vec3 } from '@/core/math/vec3';
import type { BodySystem } from '@/sim/bodies/bodySystem';
import { TPS, type VesselRec } from './records';

/** The edges of the grids' cells, m: a question is asked of the finest grid whose cells are no smaller than its distance, a longer one of the last (a pad's surroundings, a flight past at orbital speed, a map's neighbourhood). */
const CELLS = [2_048, 16_384, 131_072, 1_048_576] as const;
/** Cells an axis is counted in before it wraps: two cells of one key only add rows that the distance then leaves out. */
const WRAP = 0x1ffff;
/** What rounding may take off a distance, m. */
const ROUNDING = 1;

interface Resting {
  id: string;
  /** Where it stands in the frame of its body, m from the centre. */
  x: number;
  y: number;
  z: number;
  headTick: number;
}

interface RestingBody {
  rows: Map<string, Resting>;
  /** Per cell size: the rows by cell. */
  grids: Map<number, Resting[]>[];
  /** Bounds of the rows' distances from the centre and of their radii since the body was last empty. */
  lowest: number;
  highest: number;
  widest: number;
  /** The rows by head tick, the latest last. */
  byHead: Resting[];
}

/** The index as a host and the documents read it. */
export interface RestingRows {
  /** How many rows stand on a body. */
  on(bodyId: string): number;
  has(id: string): boolean;
  /** The largest radius of a row on the body, m (a bound). */
  widestOn(bodyId: string): number;
  /** The rows that may stand within `distance` of the point `r` (BCI of the body at `tick`), in no order. */
  near(bodyId: string, r: Vec3, tick: number, distance: number): string[];
  /** The rows that may stand within `distance` along the ground of a place on the body, whatever their heights. */
  around(bodyId: string, latitude: number, longitude: number, distance: number): string[];
}

const axis = (x: number, size: number): number => Math.floor(x / size) & WRAP;
const keyOf = (ix: number, iy: number, iz: number): number => (ix * (WRAP + 1) + iy) * (WRAP + 1) + iz;

export class RestingIndex implements RestingRows {
  private readonly bodies = new Map<string, RestingBody>();
  private readonly bodyOf = new Map<string, string>();
  /** The rows that carry a time of the range (`VesselRec.restSinceTick`) from the island that let them go. */
  readonly timed = new Set<string>();
  /** The rows with a station in them. */
  readonly stations = new Set<string>();

  constructor(private readonly system: BodySystem) {}

  has(id: string): boolean {
    return this.bodyOf.has(id);
  }

  on(bodyId: string): number {
    return this.bodies.get(bodyId)?.rows.size ?? 0;
  }

  widestOn(bodyId: string): number {
    return this.bodies.get(bodyId)?.widest ?? 0;
  }

  /** A landed row of the directory comes under the index, or is stated again where it stands now. */
  add(rec: VesselRec): void {
    this.delete(rec.id);
    let body = this.bodies.get(rec.bodyId);
    if (!body) this.bodies.set(rec.bodyId, (body = { rows: new Map(), grids: CELLS.map(() => new Map()), lowest: Infinity, highest: 0, widest: 0, byHead: [] }));
    const radius = this.system.body(rec.bodyId).radius + rec.z;
    const flat = radius * Math.cos(rec.x);
    const row: Resting = { id: rec.id, x: flat * Math.cos(rec.y), y: flat * Math.sin(rec.y), z: radius * Math.sin(rec.x), headTick: rec.headTick };
    body.rows.set(row.id, row);
    this.bodyOf.set(row.id, rec.bodyId);
    CELLS.forEach((size, level) => {
      const grid = body.grids[level]!;
      const key = keyOf(axis(row.x, size), axis(row.y, size), axis(row.z, size));
      const cell = grid.get(key);
      if (cell) cell.push(row);
      else grid.set(key, [row]);
    });
    body.lowest = Math.min(body.lowest, radius);
    body.highest = Math.max(body.highest, radius);
    body.widest = Math.max(body.widest, rec.radius);
    let at = body.byHead.length;
    while (at > 0 && body.byHead[at - 1]!.headTick > row.headTick) at--;
    body.byHead.splice(at, 0, row);
    this.mark(rec);
  }

  /** What a row at rest says of itself beside its place changed. Nothing for a row that is not here. */
  mark(rec: VesselRec): void {
    if (!this.bodyOf.has(rec.id)) return;
    if (rec.restSinceTick !== null) this.timed.add(rec.id);
    else this.timed.delete(rec.id);
    if (rec.crafts.some((c) => c.station)) this.stations.add(rec.id);
    else this.stations.delete(rec.id);
  }

  delete(id: string): void {
    const bodyId = this.bodyOf.get(id);
    const body = bodyId !== undefined ? this.bodies.get(bodyId) : undefined;
    const row = body?.rows.get(id);
    if (!body || !row) return;
    this.bodyOf.delete(id);
    this.timed.delete(id);
    this.stations.delete(id);
    body.rows.delete(id);
    if (body.rows.size === 0) {
      this.bodies.delete(bodyId!);
      return;
    }
    CELLS.forEach((size, level) => {
      const grid = body.grids[level]!;
      const key = keyOf(axis(row.x, size), axis(row.y, size), axis(row.z, size));
      const cell = grid.get(key)!;
      if (cell.length === 1) grid.delete(key);
      else cell.splice(cell.indexOf(row), 1);
    });
    body.byHead.splice(body.byHead.indexOf(row), 1);
  }

  near(bodyId: string, r: Vec3, tick: number, distance: number): string[] {
    const body = this.bodies.get(bodyId);
    if (!body) return [];
    const p = quat.rotateInv(this.system.orientation(bodyId, tick / TPS), r);
    const out = this.within(body, p.x, p.y, p.z, distance, tick);
    for (let i = body.byHead.length - 1; i >= 0 && body.byHead[i]!.headTick > tick; i--) out.push(body.byHead[i]!.id);
    return out;
  }

  around(bodyId: string, latitude: number, longitude: number, distance: number): string[] {
    const body = this.bodies.get(bodyId);
    if (!body) return [];
    // (Measured along the sphere of the body's radius: at a greater height the same angle spans more. The rest is their heights.)
    const middle = (body.lowest + body.highest) / 2;
    const flat = middle * Math.cos(latitude);
    const stretch = Math.max(1, body.highest / this.system.body(bodyId).radius);
    return this.within(body, flat * Math.cos(longitude), flat * Math.sin(longitude), middle * Math.sin(latitude), distance * stretch + (body.highest - body.lowest) / 2, Infinity);
  }

  /** The rows with a head no later than `tick` within `distance` of a point of the body's own frame. */
  private within(body: RestingBody, x: number, y: number, z: number, distance: number, tick: number): string[] {
    const out: string[] = [];
    const reach = distance + ROUNDING;
    const height = Math.hypot(x, y, z);
    if (!(height - reach <= body.highest && height + reach >= body.lowest)) return out;
    const take = (rows: Iterable<Resting>): void => {
      for (const o of rows) {
        const dx = o.x - x;
        const dy = o.y - y;
        const dz = o.z - z;
        if (dx * dx + dy * dy + dz * dz <= reach * reach && o.headTick <= tick) out.push(o.id);
      }
    };
    const fits = CELLS.findIndex((size) => size >= reach);
    const level = fits < 0 ? CELLS.length - 1 : fits;
    const size = CELLS[level]!;
    // (More cells to look in than rows: the rows.)
    if ((2 * Math.ceil(reach / size) + 1) ** 3 >= body.rows.size) {
      take(body.rows.values());
      return out;
    }
    const grid = body.grids[level]!;
    for (let ix = Math.floor((x - reach) / size); ix <= Math.floor((x + reach) / size); ix++) {
      for (let iy = Math.floor((y - reach) / size); iy <= Math.floor((y + reach) / size); iy++) {
        for (let iz = Math.floor((z - reach) / size); iz <= Math.floor((z + reach) / size); iz++) {
          const cell = grid.get(keyOf(ix & WRAP, iy & WRAP, iz & WRAP));
          if (cell) take(cell);
        }
      }
    }
    return out;
  }
}

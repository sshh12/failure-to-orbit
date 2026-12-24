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
 *
 * What stands on a body and is no row of the directory (a settlement) has the same grids beside the rows (`fixtures`): who asks
 * for ships is not told of towns, and who looks for the town it is near asks for that.
 */
import { quat } from '@/core/math/quat';
import type { Vec3 } from '@/core/math/vec3';
import type { BodySystem } from '@/sim/bodies/bodySystem';
import { fixedPosition } from '@/sim/frames/bodyFrames';
import { TPS, type VesselRec } from './records';

/** The edges of the grids' cells, m: a question is asked of the finest grid whose cells are no smaller than its distance, a longer one of the last (a pad's surroundings, a flight past at orbital speed, a map's neighbourhood). */
const CELLS = [2_048, 16_384, 131_072, 1_048_576] as const;
/** Cells an axis is counted in before it wraps: two cells of one key only add rows that the distance then leaves out. */
const WRAP = 0x1ffff;
/** What rounding may take off a distance, m. */
const ROUNDING = 1;

interface Place {
  id: string;
  /** Where it stands in the frame of its body, m from the centre. */
  x: number;
  y: number;
  z: number;
  radius: number;
  headTick: number;
}

interface PlacesOfBody {
  places: Map<string, Place>;
  /** Per cell size: the places by cell. */
  grids: Map<number, Place[]>[];
  /** Bounds of the places' distances from the centre and of their radii since the body was last empty. */
  lowest: number;
  highest: number;
  widest: number;
  /** The places by head tick, the latest last. */
  byHead: Place[];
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
  /** The same about a point `p` of the body's own frame, whatever the tick: the rows that are to stand there later are among them. */
  nearFixed(bodyId: string, p: Vec3, distance: number): string[];
  /** The rows that may stand within `distance` along the ground of a place on the body, whatever their heights. */
  around(bodyId: string, latitude: number, longitude: number, distance: number): string[];
  readonly fixtures: Fixtures;
}

/** What stands on a body and is no row of the directory, as spheres of its body's own frame. */
export interface Fixtures {
  has(id: string): boolean;
  /** The fixtures whose sphere comes within `reach` of the point `p` of the body's own frame, sorted. */
  touching(bodyId: string, p: Vec3, reach: number): string[];
}

const axis = (x: number, size: number): number => Math.floor(x / size) & WRAP;
const keyOf = (ix: number, iy: number, iz: number): number => (ix * (WRAP + 1) + iy) * (WRAP + 1) + iz;

/** Places fixed to bodies, by body and cell. */
class Places {
  private readonly bodies = new Map<string, PlacesOfBody>();
  private readonly bodyOf = new Map<string, string>();

  has(id: string): boolean {
    return this.bodyOf.has(id);
  }

  of(bodyId: string): Readonly<PlacesOfBody> | undefined {
    return this.bodies.get(bodyId);
  }

  put(id: string, bodyId: string, p: Vec3, radius: number, headTick: number): void {
    this.delete(id);
    let body = this.bodies.get(bodyId);
    if (!body) this.bodies.set(bodyId, (body = { places: new Map(), grids: CELLS.map(() => new Map()), lowest: Infinity, highest: 0, widest: 0, byHead: [] }));
    const place: Place = { id, x: p.x, y: p.y, z: p.z, radius, headTick };
    body.places.set(id, place);
    this.bodyOf.set(id, bodyId);
    CELLS.forEach((size, level) => {
      const grid = body.grids[level]!;
      const key = keyOf(axis(place.x, size), axis(place.y, size), axis(place.z, size));
      const cell = grid.get(key);
      if (cell) cell.push(place);
      else grid.set(key, [place]);
    });
    const height = Math.hypot(p.x, p.y, p.z);
    body.lowest = Math.min(body.lowest, height);
    body.highest = Math.max(body.highest, height);
    body.widest = Math.max(body.widest, radius);
    let at = body.byHead.length;
    while (at > 0 && body.byHead[at - 1]!.headTick > headTick) at--;
    body.byHead.splice(at, 0, place);
  }

  delete(id: string): void {
    const bodyId = this.bodyOf.get(id);
    const body = bodyId !== undefined ? this.bodies.get(bodyId) : undefined;
    const place = body?.places.get(id);
    if (!body || !place) return;
    this.bodyOf.delete(id);
    body.places.delete(id);
    if (body.places.size === 0) {
      this.bodies.delete(bodyId!);
      return;
    }
    CELLS.forEach((size, level) => {
      const grid = body.grids[level]!;
      const key = keyOf(axis(place.x, size), axis(place.y, size), axis(place.z, size));
      const cell = grid.get(key)!;
      if (cell.length === 1) grid.delete(key);
      else cell.splice(cell.indexOf(place), 1);
    });
    body.byHead.splice(body.byHead.indexOf(place), 1);
  }

  /** The places with a head no later than `tick` within `distance` of a point of the body's own frame. */
  within(bodyId: string, { x, y, z }: Vec3, distance: number, tick: number): Place[] {
    const out: Place[] = [];
    const body = this.bodies.get(bodyId);
    if (!body) return out;
    const reach = distance + ROUNDING;
    const height = Math.hypot(x, y, z);
    if (!(height - reach <= body.highest && height + reach >= body.lowest)) return out;
    const take = (places: Iterable<Place>): void => {
      for (const o of places) {
        const dx = o.x - x;
        const dy = o.y - y;
        const dz = o.z - z;
        if (dx * dx + dy * dy + dz * dz <= reach * reach && o.headTick <= tick) out.push(o);
      }
    };
    const fits = CELLS.findIndex((size) => size >= reach);
    const level = fits < 0 ? CELLS.length - 1 : fits;
    const size = CELLS[level]!;
    // (More cells to look in than places: the places.)
    if ((2 * Math.ceil(reach / size) + 1) ** 3 >= body.places.size) {
      take(body.places.values());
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

  touching(bodyId: string, p: Vec3, reach: number): string[] {
    const widest = this.bodies.get(bodyId)?.widest ?? 0;
    return this.within(bodyId, p, reach + widest, Infinity)
      .filter((o) => Math.hypot(o.x - p.x, o.y - p.y, o.z - p.z) <= reach + o.radius)
      .map((o) => o.id)
      .sort();
  }
}

const idsOf = (places: readonly Place[]): string[] => places.map((o) => o.id);

export class RestingIndex implements RestingRows {
  private readonly rows = new Places();
  private readonly fixed = new Places();
  /** The rows that carry a time of the range (`VesselRec.restSinceTick`) from the island that let them go. */
  readonly timed = new Set<string>();
  /** The rows with a station in them. */
  readonly stations = new Set<string>();

  constructor(private readonly system: BodySystem) {}

  get fixtures(): Fixtures {
    return this.fixed;
  }

  /** Something that is no row stands at `p` of the body's own frame, `radius` about it; stated again, it stands there instead. */
  fix(id: string, bodyId: string, p: Vec3, radius: number): void {
    this.fixed.put(id, bodyId, p, radius, -Infinity);
  }

  unfix(id: string): void {
    this.fixed.delete(id);
  }

  has(id: string): boolean {
    return this.rows.has(id);
  }

  on(bodyId: string): number {
    return this.rows.of(bodyId)?.places.size ?? 0;
  }

  widestOn(bodyId: string): number {
    return this.rows.of(bodyId)?.widest ?? 0;
  }

  /** A landed row of the directory comes under the index, or is stated again where it stands now. */
  add(rec: VesselRec): void {
    this.rows.put(rec.id, rec.bodyId, fixedPosition(rec.x, rec.y, this.system.body(rec.bodyId).radius + rec.z), rec.radius, rec.headTick);
    this.mark(rec);
  }

  /** What a row at rest says of itself beside its place changed. Nothing for a row that is not here. */
  mark(rec: VesselRec): void {
    if (!this.rows.has(rec.id)) return;
    if (rec.restSinceTick !== null) this.timed.add(rec.id);
    else this.timed.delete(rec.id);
    if (rec.crafts.some((c) => c.station)) this.stations.add(rec.id);
    else this.stations.delete(rec.id);
  }

  delete(id: string): void {
    this.rows.delete(id);
    this.timed.delete(id);
    this.stations.delete(id);
  }

  near(bodyId: string, r: Vec3, tick: number, distance: number): string[] {
    const body = this.rows.of(bodyId);
    if (!body) return [];
    const out = idsOf(this.rows.within(bodyId, quat.rotateInv(this.system.orientation(bodyId, tick / TPS), r), distance, tick));
    for (let i = body.byHead.length - 1; i >= 0 && body.byHead[i]!.headTick > tick; i--) out.push(body.byHead[i]!.id);
    return out;
  }

  nearFixed(bodyId: string, p: Vec3, distance: number): string[] {
    return idsOf(this.rows.within(bodyId, p, distance, Infinity));
  }

  around(bodyId: string, latitude: number, longitude: number, distance: number): string[] {
    const body = this.rows.of(bodyId);
    if (!body) return [];
    // (Measured along the sphere of the body's radius: at a greater height the same angle spans more. The rest is their heights.)
    const stretch = Math.max(1, body.highest / this.system.body(bodyId).radius);
    return this.nearFixed(bodyId, fixedPosition(latitude, longitude, (body.lowest + body.highest) / 2), distance * stretch + (body.highest - body.lowest) / 2);
  }
}

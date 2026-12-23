/**
 * EVERYTHING THAT SHAPES OR SURFACES THE NATURAL GROUND OF A BODY, behind one spatial index: the levelled discs of
 * the pads (modifiers.ts) and the earthworks (earthworks.ts). The height authority asks it about every sample of
 * every tile and about every contact point, so a question is one look-up in a grid and the few works of that cell.
 *
 *   h = natural;  for each work in order:  h = mix(h, level of the work, w(distance))
 *
 * Each work is laid on what the ones before it left, so the height has no step anywhere, however works overlap.
 * A cut takes the lower of the two at each step and a fill the higher. The order is the body's own works, then per
 * site its pads' discs, its pads' works and the works of the site.
 *
 * The grid is one of cubes in the body-fixed frame. A work is entered in every cube its reach may touch (tested
 * against the cube's circumscribed sphere, so never too few).
 */
import type { BodyDef, LaunchSiteDef } from '../core/contracts/defs';
import type { Vec3 } from '../core/math/vec3';
import { bodyStrips, locate, segmentEnds, sitesOn, stripPoint, stripReach, stripWeight, type Strip } from './earthworks';
import { buildFlattenDiscs, discWeight, type FlattenDisc } from './modifiers';

const CELL_M = 256;
/** How far from surfaced ground `clearance` still knows it, m. */
export const CLEARANCE_M = 12;
/** Cells a work may be entered in before the grid is made coarser (a disc of hundreds of kilometres). */
const CELLS_PER_WORK = 40_000;

interface Entry {
  disc: FlattenDisc | null;
  strip: Strip | null;
  segs: Int32Array | null;
}
interface Cell {
  /** Works that set a height, and works that have a surface. */
  level: Entry[];
  paved: Entry[];
}
interface Building {
  level: Map<number, number[] | null>;
  paved: Map<number, number[] | null>;
}
type Work = { disc: FlattenDisc; strip: null } | { disc: null; strip: Strip };

/** A cap about a work: its middle and its reach, m. */
interface Cap {
  work: Work;
  centre: Vec3;
  radius: number;
}

export class GroundWorks {
  readonly discs: FlattenDisc[];
  readonly strips: Strip[];
  private readonly works: Work[];
  private readonly caps: Cap[] = [];
  private readonly cells = new Map<number, Cell>();
  private readonly scale: number;
  private readonly side: number;
  private readonly offset: number;
  private lastKey = -1;
  private lastCell: Cell | null = null;
  // The works at the point last asked about.
  private n = 0;
  private readonly weights: number[] = [];
  private readonly targets: number[] = [];
  private readonly modes: number[] = [];
  private readonly at = stripPoint();

  constructor(
    body: BodyDef,
    sites: readonly LaunchSiteDef[],
    private readonly radius: number = body.radius,
  ) {
    this.discs = buildFlattenDiscs(body, sites);
    const levels = new Map(this.discs.map((d) => [d.source, d]));
    this.strips = bodyStrips(body, sites, (source) => levels.get(source)!.elevation);
    const own = sitesOn(body, sites);
    const ownerOf = (source: string): number => own.findIndex((s) => source.startsWith(`sites/${s.id}.json `));
    const works: Work[] = [];
    for (let owner = -1; owner < own.length; owner++) {
      for (const disc of this.discs) if (ownerOf(disc.source) === owner) works.push({ disc, strip: null });
      for (const strip of this.strips) if (ownerOf(strip.source) === owner) works.push({ disc: null, strip });
    }
    this.works = works;
    let reach = 0;
    for (const work of works) {
      const cap = this.capOf(work);
      this.caps.push(cap);
      reach = Math.max(reach, cap.radius);
    }
    // A strip is entered segment by segment, so only a work's own section and a single long segment make a large box.
    let cell = CELL_M;
    while ((2 * Math.min(reach, radius)) ** 2 / cell ** 2 > CELLS_PER_WORK) cell *= 2;
    this.scale = radius / cell;
    this.offset = Math.ceil(this.scale) + 1;
    this.side = 2 * this.offset + 1;
    this.index(cell);
  }

  get empty(): boolean {
    return this.works.length === 0;
  }

  private capOf(work: Work): Cap {
    if (work.disc) return { work, centre: { x: work.disc.cx, y: work.disc.cy, z: work.disc.cz }, radius: work.disc.blendRadius };
    const s = work.strip;
    let e0 = Infinity;
    let e1 = -Infinity;
    let n0 = Infinity;
    let n1 = -Infinity;
    for (let i = 0; i < s.count; i++) {
      const [ax, ay, bx, by] = segmentEnds(s, i);
      e0 = Math.min(e0, ax, bx);
      e1 = Math.max(e1, ax, bx);
      n0 = Math.min(n0, ay, by);
      n1 = Math.max(n1, ay, by);
    }
    const centre = this.point(s, (e0 + e1) / 2, (n0 + n1) / 2);
    // (The plane's metres are the ground's to a part in ten thousand over the reach the loader allows.)
    return { work, centre, radius: 1.001 * Math.hypot(e1 - e0, n1 - n0) / 2 + stripReach(s) + 1 };
  }

  /** The unit direction over a place of a strip's plane. */
  private point(s: Strip, e: number, n: number): Vec3 {
    const R = this.radius;
    const u = e / R;
    const v = n / R;
    const w = Math.sqrt(Math.max(0, 1 - u * u - v * v));
    const { origin: o, east, north } = s.frame;
    return { x: o.x * w + east.x * u + north.x * v, y: o.y * w + east.y * u + north.y * v, z: o.z * w + east.z * u + north.z * v };
  }

  private key(ix: number, iy: number, iz: number): number {
    return ((ix + this.offset) * this.side + iy + this.offset) * this.side + iz + this.offset;
  }

  private index(cell: number): void {
    const R = this.radius;
    const half = (cell * Math.sqrt(3)) / 2;
    const building = new Map<number, Building>();
    /** Every cube about the ground whose middle `near` holds, inside the box about two points of the ground. */
    const cubes = (a: Vec3, b: Vec3, reach: number, near: (x: number, y: number, z: number) => boolean, put: (into: Building) => void): void => {
      const r = reach + half;
      const lo = (p: number, q: number): number => Math.floor((Math.min(p, q) * R - r) / cell);
      const hi = (p: number, q: number): number => Math.floor((Math.max(p, q) * R + r) / cell);
      for (let ix = lo(a.x, b.x); ix <= hi(a.x, b.x); ix++) {
        for (let iy = lo(a.y, b.y); iy <= hi(a.y, b.y); iy++) {
          for (let iz = lo(a.z, b.z); iz <= hi(a.z, b.z); iz++) {
            const x = (ix + 0.5) * cell;
            const y = (iy + 0.5) * cell;
            const z = (iz + 0.5) * cell;
            const l = Math.hypot(x, y, z);
            if (Math.abs(l - R) > half || !near(x, y, z)) continue;
            const k = this.key(ix, iy, iz);
            let c = building.get(k);
            if (!c) building.set(k, (c = { level: new Map(), paved: new Map() }));
            put(c);
          }
        }
      }
    };
    this.works.forEach((work, w) => {
      if (work.disc) {
        const c = { x: work.disc.cx, y: work.disc.cy, z: work.disc.cz };
        const r = work.disc.blendRadius;
        cubes(c, c, r, (x, y, z) => Math.hypot(x - c.x * R, y - c.y * R, z - c.z * R) <= r + half, (into) => into.level.set(w, null));
        return;
      }
      const s = work.strip;
      const reach = Math.max(stripReach(s), s.edge + CLEARANCE_M);
      for (let i = 0; i < s.count; i++) {
        const [ax, ay, bx, by] = segmentEnds(s, i);
        const L2 = (bx - ax) ** 2 + (by - ay) ** 2;
        const near = (x: number, y: number, z: number): boolean => {
          const { origin: o, east, north } = s.frame;
          if (x * o.x + y * o.y + z * o.z < 0) return false;
          const e = x * east.x + y * east.y + z * east.z;
          const n = x * north.x + y * north.y + z * north.z;
          const t = Math.min(1, Math.max(0, ((e - ax) * (bx - ax) + (n - ay) * (by - ay)) / L2));
          return Math.hypot(e - ax - t * (bx - ax), n - ay - t * (by - ay)) <= reach + half;
        };
        const put = (into: Building): void => {
          for (const m of s.blend > 0 ? [into.level, into.paved] : [into.paved]) {
            const list = m.get(w);
            if (list) list.push(i);
            else m.set(w, [i]);
          }
        };
        // (The chord of a long segment lies under the ground by its sagitta.)
        cubes(this.point(s, ax, ay), this.point(s, bx, by), reach + L2 / (8 * R), near, put);
      }
    });
    const entries = (m: Map<number, number[] | null>): Entry[] =>
      [...m].sort((a, b) => a[0] - b[0]).map(([w, segs]) => ({ disc: this.works[w]!.disc, strip: this.works[w]!.strip, segs: segs && Int32Array.from(segs) }));
    for (const [k, c] of building) this.cells.set(k, { level: entries(c.level), paved: entries(c.paved) });
  }

  private cellAt(x: number, y: number, z: number): Cell | null {
    const s = this.scale;
    const k = this.key(Math.floor(x * s), Math.floor(y * s), Math.floor(z * s));
    if (k !== this.lastKey) {
      this.lastKey = k;
      this.lastCell = this.cells.get(k) ?? null;
    }
    return this.lastCell;
  }

  /** Is `strip` at the point (unit direction) within the segments listed? Its place goes to `at`. */
  private on(strip: Strip, segs: Int32Array, x: number, y: number, z: number): boolean {
    const { east: a, north: b } = strip.frame;
    const R = this.radius;
    return locate(strip, segs, R * (x * a.x + y * a.y + z * a.z), R * (x * b.x + y * b.y + z * b.z), this.at);
  }

  /** Take the works at a unit direction for `level` and `cover`; false where there are none. */
  aim(x: number, y: number, z: number): boolean {
    this.n = 0;
    const cell = this.cellAt(x, y, z);
    if (!cell) return false;
    const list = cell.level;
    for (let i = 0; i < list.length; i++) {
      const c = list[i]!;
      let w: number;
      let target: number;
      let mode = 0;
      if (c.disc) {
        w = discWeight(c.disc, x, y, z, this.radius);
        if (w === 0) continue;
        target = c.disc.elevation;
      } else {
        const s = c.strip!;
        if (!this.on(s, c.segs!, x, y, z)) continue;
        w = stripWeight(s, this.at.out);
        if (w === 0) continue;
        target = s.datum() + this.at.height;
        mode = s.mode === 'both' ? 0 : s.mode === 'cut' ? -1 : 1;
      }
      const k = this.n++;
      this.weights[k] = w;
      this.targets[k] = target;
      this.modes[k] = mode;
    }
    return this.n > 0;
  }

  /** The ground's height at the point aimed at, over a natural height there. */
  level(h: number): number {
    for (let k = 0; k < this.n; k++) {
      const t = this.targets[k]!;
      const m = this.modes[k]!;
      if ((m < 0 && t >= h) || (m > 0 && t <= h)) continue;
      const w = this.weights[k]!;
      h = w === 1 ? t : h + w * (t - h);
    }
    return h;
  }

  /** How far works suppress what is natural at the point aimed at: 0 = natural ground, 1 = none of it left. */
  cover(): number {
    let keep = 1;
    for (let k = 0; k < this.n; k++) keep *= 1 - this.weights[k]!;
    return 1 - keep;
  }

  /**
   * The surface class laid at a unit direction, or null where the ground is the body's own: the last paving laid
   * there, else the last shoulder (a road runs on through the shoulder of the one it joins).
   */
  surfaceAt(x: number, y: number, z: number): string | null {
    const list = this.cellAt(x, y, z)?.paved;
    if (!list) return null;
    let shoulder: string | null = null;
    for (let i = list.length - 1; i >= 0; i--) {
      const { strip, segs } = list[i]!;
      if (!this.on(strip!, segs!, x, y, z)) continue;
      if (this.at.paved <= 0) return strip!.def.surface;
      if (this.at.out <= 0) shoulder ??= strip!.def.shoulder!.surface;
    }
    return shoulder;
  }

  /** Metres from a unit direction to the edge of the nearest surfaced work (negative on it), CLEARANCE_M at most. */
  clearance(x: number, y: number, z: number): number {
    let out = CLEARANCE_M;
    for (const c of this.cellAt(x, y, z)?.paved ?? []) if (this.on(c.strip!, c.segs!, x, y, z)) out = Math.min(out, this.at.out);
    return out;
  }

  /** May any work reach within `reach` metres of a unit direction? */
  near(d: Vec3, reach: number): boolean {
    return this.caps.some((c) => this.capNear(c, d, reach));
  }

  /** The lowest and highest level of the works that may reach within `reach` metres of a unit direction, or null. */
  levelsNear(d: Vec3, reach: number): { min: number; max: number } | null {
    let min = Infinity;
    let max = -Infinity;
    for (const c of this.caps) {
      if ((c.work.strip && c.work.strip.blend === 0) || !this.capNear(c, d, reach)) continue;
      const base = c.work.disc ? c.work.disc.elevation : c.work.strip.datum();
      min = Math.min(min, base + (c.work.strip?.hMin ?? 0));
      max = Math.max(max, base + (c.work.strip?.hMax ?? 0));
    }
    return min <= max ? { min, max } : null;
  }

  private capNear(c: Cap, d: Vec3, reach: number): boolean {
    const chord = Math.hypot(d.x - c.centre.x, d.y - c.centre.y, d.z - c.centre.z);
    return 2 * this.radius * Math.asin(Math.min(1, chord / 2)) <= c.radius + reach;
  }
}

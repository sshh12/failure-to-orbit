/**
 * A pad's paving, stone beds and roads as earthworks (EarthworkDef), from its structures' footprints and the plan
 * of its roads: a concrete slab under everything that stands on one, crushed stone round it and under lanes and
 * tank farms, asphalt roads between them. Laid in this order: stone, roads, slabs.
 *
 * Plans are in the structures' frame (x east, z SOUTH of the pad's centre); an earthwork is east and north.
 */
import type { EarthworkDef, SiteStructureDef } from '../../src/core/contracts/defs';

/** Concrete beyond a structure's footprint, and stone beyond the concrete, m. */
const MARGIN = 6;
const STONE = 14;
/** Metres over which a road that sets its own level returns to the ground beside it. */
const BATTER = 6;

export interface PadPlan {
  /** Stone round the pad's own slab, out to this distance from the centre along the slab's axes, m. */
  yard: number;
  /** Stone beds: "x,z,radius;..." or "x,z,halfX,halfZ,headingDeg;...". */
  beds: string;
  /** Roads: "x,z>x,z>...@width~bend;...". */
  roads: string;
}

const r1 = (v: number): number => Math.round(v * 10) / 10 + 0;
const list = (text: string): string[] =>
  text
    .split(';')
    .map((t) => t.trim())
    .filter((t) => t !== '');

/** `level`: the pad's ground keeps some of its relief, so its roads set their own level (the pad's). */
export function padWorks(structures: readonly SiteStructureDef[], plan: PadPlan, level: boolean): EarthworkDef[] {
  const stone: EarthworkDef[] = [];
  const slabs: EarthworkDef[] = [];
  const n = (s: SiteStructureDef, key: string): number | null => (typeof s.params?.[key] === 'number' ? s.params[key] : null);
  for (const s of structures) {
    const [east, north] = s.offsetEnu;
    const at = { kind: 'area' as const, east, north, headingDeg: s.headingDeg };
    const x = n(s, 'halfX') ?? (n(s, 'sizeX') ?? 0) / 2;
    const z = n(s, 'halfZ') ?? (n(s, 'sizeZ') ?? 0) / 2;
    const length = n(s, 'length');
    const track = n(s, 'trackWidth');
    if (x > 0 && z > 0) {
      const own = slabs.length === 0 && east === 0 && north === 0;
      const width = own ? Math.max(STONE, plan.yard - x - MARGIN) : STONE;
      slabs.push({ ...at, id: `slab-${slabs.length + 1}`, length: r1(2 * (z + MARGIN)), width: r1(2 * (x + MARGIN)), surface: 'concrete', shoulder: { width: r1(width), surface: 'gravel' }, ...(own ? { markings: { kind: 'launch' as const } } : {}) });
    } else if (length !== null && track !== null) {
      stone.push({ ...at, id: `lane-${stone.length + 1}`, length, width: r1((n(s, 'median') ?? 0) + 2 * track + 0.8 * STONE), surface: 'gravel' });
    }
  }
  for (const [i, bed] of list(plan.beds).entries()) {
    const v = bed.split(',').map(Number);
    const [x, z, hx] = v as [number, number, number];
    const round = v.length < 5;
    // (A round bed as the square of its area.)
    const half = round ? (hx * Math.sqrt(Math.PI)) / 2 : hx;
    stone.push({ kind: 'area', id: `bed-${i + 1}`, east: x, north: -z + 0, headingDeg: round ? 0 : v[4]!, length: r1(2 * (round ? half : v[3]!)), width: r1(2 * half), surface: 'gravel' });
  }
  const roads = list(plan.roads).map((text, i): EarthworkDef => {
    const m = /^([^@~]+)@([\d.]+)(?:~([\d.]+))?$/.exec(text);
    if (!m) throw new Error(`pad works: bad road "${text}"`);
    const points = m[1]!.split('>').map((p): [number, number, number?] => {
      const [x, z] = p.split(',').map(Number) as [number, number];
      return level ? [x, -z + 0, 0] : [x, -z + 0];
    });
    return { kind: 'ribbon', id: `road-${i + 1}`, points, width: Number(m[2]), bend: Number(m[3] ?? 0), surface: 'asphalt', shoulder: { width: 1.5, surface: 'gravel' }, ...(level ? { blend: BATTER } : {}), markings: { kind: 'road' } };
  });
  return [...stone, ...roads, ...slabs];
}

/**
 * WHAT IS LEFT OF A CRAFT WHOSE VEHICLE NO BUILD KNOWS: a plain box of its last size and mass. It is solid, it keeps its owner
 * and all its document says of it, and it is whole again in the first build that knows the vehicle.
 *
 * The box is a part like any other and its definition follows from its id alone, so whoever reads the vessel from bytes makes the
 * same one without being told of it.
 */
import type { PartDef, VehicleDef } from '@/core/contracts/defs';
import type { CraftDoc, LinkDoc } from '@/core/contracts/settlement';
import type { Vec3Tuple } from '@/core/math/vec3';

const PREFIX = 'ruin:';
/** What a craft is taken for whose document does not say its size: m, kg. */
const UNSAID: NonNullable<CraftDoc['last']> = { kg: 1000, min: [-1, -1, -1], max: [1, 1, 1] };
const LEAST_SIZE = 0.2;

/** A vehicle that stands for one nobody knows: the document it was read from, and what held it to others. */
export interface RuinDef extends VehicleDef {
  ruin: { doc: CraftDoc; links: LinkDoc[] };
}

export const ruinIn = (vehicle: VehicleDef): RuinDef['ruin'] | null => (vehicle as Partial<RuinDef>).ruin ?? null;

const made = new Map<string, PartDef>();
const MADE_MAX = 512;

/** The part a ruin's id names; null for the id of any other part. */
export function ruinPart(id: string): PartDef | null {
  if (!id.startsWith(PREFIX)) return null;
  const known = made.get(id);
  if (known !== undefined) return known;
  const n = id.slice(PREFIX.length).split(',').map(Number);
  if (n.length !== 7 || !n.every(Number.isFinite) || !(n[0]! > 0)) return null;
  const [kg, x0, y0, z0, x1, y1, z1] = n as [number, number, number, number, number, number, number];
  if (!(x1 > x0 && y1 > y0 && z1 > z0)) return null;
  const centre: Vec3Tuple = [(x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2];
  const size: Vec3Tuple = [x1 - x0, y1 - y0, z1 - z0];
  const corners = [x0, x1].flatMap((x) => [y0, y1].flatMap((y) => [z0, z1].map((z): Vec3Tuple => [x, y, z])));
  const def: PartDef = {
    id,
    name: 'Ruin',
    category: 'structural',
    dryMass: kg,
    comOffset: centre,
    inertiaShape: { kind: 'box', size },
    bounds: { radius: Math.hypot(Math.max(-x0, x1), Math.max(-z0, z1)), yMin: y0, yMax: y1 },
    attachNodes: [],
    collision: [{ kind: 'box', centre, size }],
    thermal: { surfaces: [] },
    contactPoints: corners.map((pos) => ({ pos, radius: 0, crashTolerance: 6 })),
    joint: { maxAccelG: 1000 },
    modules: [],
    visual: null,
  };
  if (made.size >= MADE_MAX) made.clear();
  made.set(id, def);
  return def;
}

/** The vehicle a craft flies as while its own is unknown: one part, named as the root of its document. */
export function ruinOf(doc: CraftDoc, links: LinkDoc[]): RuinDef {
  const { kg, min, max } = doc.last ?? UNSAID;
  const round = (x: number): number => Math.round(x * 100) / 100 + 0;
  const low = min.map(round);
  const high = max.map((x, k) => Math.max(round(x), round(low[k]! + LEAST_SIZE)));
  const def = `${PREFIX}${[Math.max(1, Math.round(kg)), ...low, ...high].join(',')}`;
  return {
    id: doc.vehicle,
    name: doc.vehicle,
    kind: 'structure',
    parts: [{ id: doc.root, def, parent: null, stageGroup: '' }],
    stageGroups: [{ id: '', label: 'Ruin' }],
    stages: [],
    abort: [],
    actionGroups: {},
    crew: [],
    cameras: { chase: { defaultDistance: 20, minDistance: 5, maxDistance: 100 } },
    cockpit: null,
    ruin: { doc, links },
  };
}

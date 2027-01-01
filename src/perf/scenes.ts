/**
 * THE SCENES OF THE PERFORMANCE TEST are data (data/defs/perf/scenes.json): each is a flight of the library, moved to another hour or
 * another place where it says so, and a camera. A new scene is a row; nothing here knows any of them.
 */
import type { DefLibrary, ScenarioDef } from '@/core/contracts/defs';
import type { SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import { BATCH } from '@/core/perf/report';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { createBodySystem } from '@/sim/bodies';
import { corotationVelocity, directionOfAzimuth, enuBasis, fixedPosition } from '@/sim/frames/bodyFrames';
import { quat } from '@/core/math/quat';

/**
 * How long a test takes its time, s. `loadS` is given twice: to the ship and the ground under it, and to the picture of them.
 * `totalS`, from a round's first scene: none is begun after it, but those of the short version and the first one once more.
 */
export interface Pace {
  loadS: number;
  settleS: number;
  measureS: number;
  totalS: number;
}

export interface SceneRow {
  id: string;
  /** In the player's words. */
  name: string;
  /** In the short version too; in the rounds of the other settings. */
  short?: boolean;
  others?: boolean;
  /** Without one it is the game's own scene, as it is behind the menu. */
  scenario?: string;
  startUt?: number;
  /** In the air over a place, flying level. */
  over?: { latDeg: number; lonDeg: number; altitudeM: number; headingDeg: number; speed: number };
  /** The engines are lit when the camera rolls. */
  ignite?: boolean;
  /** So many more of the same ship round it. */
  copies?: { count: number; apartM: number };
  camera?: { cockpit: true } | { azimuthDeg: number; elevationDeg: number; distanceM: number };
}

export interface SceneTable {
  v: 1;
  whole: Pace;
  short: Pace;
  /** A device whose first scene draws its middle frame slower than this gets the short version, ms. */
  slowFrameMs: number;
  scenes: SceneRow[];
}

/** The table as read, or a throw that says which row is wrong. */
export function readScenes(x: unknown, defs: Pick<DefLibrary, 'scenarios'>): SceneTable {
  const table = x as SceneTable;
  if (table?.v !== 1 || !Array.isArray(table.scenes) || table.scenes.length === 0) throw new Error('the scenes of the performance test are not there');
  const seen = new Set<string>();
  for (const row of table.scenes) {
    if (!BATCH.test(row.id) || seen.has(row.id)) throw new Error(`performance test: "${row.id}" is no id of its own`);
    seen.add(row.id);
    if (row.scenario === undefined) continue;
    if (!defs.scenarios[row.scenario]) throw new Error(`performance test: ${row.id} names no flight of the library: ${row.scenario}`);
    if (!row.camera) throw new Error(`performance test: ${row.id} has no camera`);
  }
  return table;
}

/** The flight a row is drawn from. */
export function scenarioOf(defs: DefLibrary, row: SceneRow): ScenarioDef {
  const base = defs.scenarios[row.scenario!]!;
  const startUt = row.startUt ?? base.startUt;
  const made: ScenarioDef = { ...base, id: `perf-${row.id}`, startUt, milestones: [] };
  if (!row.over) return made;
  const { latDeg, lonDeg, altitudeM, headingDeg, speed } = row.over;
  const { bodyId } = defs.sites[base.site]!;
  const body = createBodySystem(defs)
    .buildBodySnapshots(startUt)
    .find((b) => b.id === bodyId)!;
  const r = quat.rotate(body.qFixedToRoot, fixedPosition(latDeg * DEG, lonDeg * DEG, defs.bodies[bodyId]!.radius + altitudeM));
  const level = directionOfAzimuth(headingDeg * DEG, enuBasis(body.qFixedToRoot, r));
  const v = v3.add(corotationVelocity(r, body.spinRoot), v3.scale(level, speed));
  return { ...made, start: { kind: 'state', bodyId, r: [r.x, r.y, r.z], v: [v.x, v.y, v.z], attitude: 'prograde' } };
}

/** Places round a middle on the level: a square that grows outward, the middle left out. */
function places(count: number, apart: number): [number, number][] {
  const out: [number, number][] = [];
  for (let ring = 1; out.length < count; ring++)
    for (let x = -ring; x <= ring; x++) for (let y = -ring; y <= ring; y++) if (Math.max(Math.abs(x), Math.abs(y)) === ring && out.length < count) out.push([x * apart, y * apart]);
  return out;
}

/** The snapshot with the row's copies of its ship standing round it: for the picture alone, nothing flies them. */
export function withCopies(snapshot: SimSnapshot, row: SceneRow): SimSnapshot {
  const own = row.copies ? snapshot.vessels.find((v) => v.id === snapshot.activeVesselId) : undefined;
  if (!own || !row.copies) return snapshot;
  const up = v3.normalize(own.r);
  const across = v3.normalize(v3.cross(Math.abs(up.z) < 0.9 ? { x: 0, y: 0, z: 1 } : { x: 1, y: 0, z: 0 }, up));
  const along = v3.cross(up, across);
  const moved = (at: Vec3, x: number, y: number): Vec3 => v3.add(at, v3.add(v3.scale(across, x), v3.scale(along, y)));
  const copies = places(row.copies.count, row.copies.apartM).map(([x, y], i): VesselSnapshot => ({ ...own, id: `${own.id}:${i}`, presentation: true, controllable: false, helm: { ...own.helm, accountId: null, callsign: null }, r: moved(own.r, x, y), rRoot: moved(own.rRoot, x, y) }));
  return { ...snapshot, vessels: [...snapshot.vessels, ...copies] };
}

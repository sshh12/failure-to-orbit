/** The rocks a wheel can hit, drawn where the ground has them: the largest in the picture first, a few shapes for all. */
import type { FrameContext, MeshData } from '@/core/contracts/render';
import { mat3, quat, v3, type Quat, type Vec3 } from '@/core/math';
import { buildRockMesh, ROCK_CLASSES, ROCK_VERTEX_FLOATS } from '../../terrain/rockMesh';
import type { LiteBatch, LiteMeshes, LiteModel } from '../meshes';
import { ROCK_FLOATS } from './tile';

/** Metres within which rocks are drawn, and over how many they come in. */
export const ROCKS_WITHIN = 80;
const COMING = 16;
const MOST = 150;
/** The two coarser forms of the full renderer's rocks, and the radius on the screen the finer is for, px. */
const FORMS = [1, 2] as const;
const FORM_PIXELS = [50];
/** Rocks that may have the finer form, the largest on the screen: a field of them would take what the craft in it are drawn with. */
const FINER = 60;

/** The rocks of a drawn tile (tile.ts): of all of it, or of one quadrant. */
export interface Rocky {
  rocks: Float32Array;
  /** The tile's origin from the eye, root axes; the turn of its body. */
  at: Vec3;
  turn: Quat;
  /** -1: all. */
  quadrant: number;
}

function meshOf(variant: number, form: number): MeshData {
  const { vertices, indices } = buildRockMesh(variant, form);
  const count = vertices.length / ROCK_VERTEX_FLOATS;
  const positions = new Float32Array(count * 3);
  const normals = new Float32Array(count * 3);
  const masks = new Uint8Array(count * 4);
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < count; i++) {
    const v = i * ROCK_VERTEX_FLOATS;
    for (let k = 0; k < 3; k++) {
      const p = vertices[v + k]!;
      positions[i * 3 + k] = p;
      normals[i * 3 + k] = vertices[v + 3 + k]!;
      min[k] = Math.min(min[k]!, p);
      max[k] = Math.max(max[k]!, p);
    }
    // Its hollows, and its foot in the soil, see less of the sky.
    masks[i * 4 + 1] = Math.round(255 * (1 - 0.5 * Math.min(1, Math.max(vertices[v + 6]!, vertices[v + 7]!))));
  }
  return { positions, normals, tangents: new Float32Array(count * 4), uvs: new Float32Array(count * 2), masks, indices: Uint32Array.from(indices), groups: [{ material: 0, start: 0, count: indices.length }], bounds: { min, max } };
}

export class GroundRocks {
  readonly batch: LiteBatch;
  /** Of each shape: with both forms, and with the coarser alone. */
  private models: [LiteModel, LiteModel][] | null = null;

  constructor(private readonly meshes: LiteMeshes) {
    this.batch = meshes.createBatch('rocks');
  }

  /** Drawn since the last `prepare`, in the picture and in the shadow map. */
  get triangles(): number {
    return this.batch.stats.triangles + this.batch.stats.shadowTriangles;
  }

  prepare(frame: FrameContext, tiles: readonly Rocky[]): void {
    this.batch.begin(frame);
    const near: { t: Rocky; i: number; at: Vec3; size: number; fade: number }[] = [];
    for (const t of tiles) {
      const m = mat3.fromQuat(t.turn);
      for (let i = 0; i < t.rocks.length; i += ROCK_FLOATS) {
        if (t.quadrant >= 0 && t.rocks[i + 11] !== t.quadrant) continue;
        const [x, y, z] = [t.rocks[i]!, t.rocks[i + 1]!, t.rocks[i + 2]!];
        const at = { x: m[0]! * x + m[1]! * y + m[2]! * z + t.at.x, y: m[3]! * x + m[4]! * y + m[5]! * z + t.at.y, z: m[6]! * x + m[7]! * y + m[8]! * z + t.at.z };
        const d = v3.len(at);
        if (d < ROCKS_WITHIN) near.push({ t, i, at, size: t.rocks[i + 7]! / Math.max(d, 1), fade: Math.min(1, (ROCKS_WITHIN - d) / COMING) });
      }
    }
    if (near.length > FINER) near.sort((a, b) => b.size - a.size);
    if (near.length > MOST) near.length = MOST;
    if (near.length > 0) {
      this.models ??= Array.from({ length: ROCK_CLASSES }, (_, v) => {
        const lods = FORMS.map((f) => meshOf(v, f));
        const model = (forms: MeshData[]): LiteModel => this.meshes.createModel({ name: `rock.${v}`, materials: [{ name: '@rock', shading: 'standard', baseColor: [1, 1, 1], metallic: 0, roughness: 0.95 }], lods: forms }, { lodPixels: FORM_PIXELS });
        return [model(lods), model(lods.slice(1))];
      });
      for (const [nth, { t, i, at, fade }] of near.entries()) {
        const r = t.rocks;
        const radius = r[i + 7]!;
        this.batch.add(this.models[r[i + 10]! % ROCK_CLASSES]![nth < FINER ? 0 : 1], {
          originRelCam: at,
          bodyFixed: true,
          q: quat.mul(t.turn, { x: r[i + 3]!, y: r[i + 4]!, z: r[i + 5]!, w: r[i + 6]! }),
          scale: [radius * r[i + 9]!, radius, r[i + 8]!],
          tint: [r[i + 12]!, r[i + 13]!, r[i + 14]!, 1],
          fade,
        });
      }
    }
    this.batch.finish();
  }
}

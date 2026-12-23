/** A capsule's interior for the lite renderer: the reduced detail level of the full one's builders, packed. Pure (runs in its worker). */
import type { CapsuleMouldLineDef } from '@/core/contracts/defs';
import type { MeshData, PbrMaterialDef } from '@/core/contracts/render';
import type { Vec3 } from '@/core/math';
import { buildDockingHatch, buildHatch, buildWindows } from '../../cockpit/cabin/apertures';
import { buildConsole } from '../../cockpit/cabin/console';
import { CabinContext, FLAG_OVERLAY, seatFrames, type DisplayMeta } from '../../cockpit/cabin/context';
import { buildCouches } from '../../cockpit/cabin/couches';
import { buildFixtures } from '../../cockpit/cabin/fixtures';
import { buildShell } from '../../cockpit/cabin/shell';
import type { CockpitLayoutDef, LampDef } from '../../cockpit/layout';
import { VERTEX_STRIDE, type Frame } from '../../cockpit/mesh';
import { packMesh, type PackedMesh } from '../meshes';

export interface CabinRequest {
  layout: CockpitLayoutDef;
  mould: CapsuleMouldLineDef;
}

export interface LiteCabin {
  /** Material numbers count in `materials`. */
  mesh: PackedMesh;
  materials: PbrMaterialDef[];
  bounds: MeshData['bounds'];
  displays: Pick<DisplayMeta, 'frame' | 'width' | 'height'>[];
  ball: { frame: Frame; radius: number };
  lamps: { at: Vec3; out: Vec3; lamp: LampDef }[];
  /** Where the light of the cabin comes from: its floodlights, two and two. */
  floods: Vec3[];
  eyes: Vec3[];
}

/** Coarse enough for a phone, with every panel, couch and window where the full interior has it. */
const DETAIL = 1;

export function buildLiteCabin({ layout, mould }: CabinRequest): LiteCabin {
  const ctx = new CabinContext(layout, mould);
  ctx.detail = DETAIL;
  ctx.b.maxEdge = Infinity;
  buildConsole(ctx);
  buildCouches(ctx);
  buildFixtures(ctx);
  buildHatch(ctx);
  buildDockingHatch(ctx);
  buildWindows(ctx);
  buildShell(ctx);
  const built = ctx.b.build();
  const materials = Object.entries(layout.materials).map(
    ([name, m]): PbrMaterialDef => ({ name: `cabin ${name}`, shading: m.shading, baseColor: m.albedo, metallic: m.metallic ?? 0, roughness: m.roughness }),
  );
  const f32 = new Float32Array(built.vertices);
  const i16 = new Int16Array(built.vertices);
  const u8 = new Uint8Array(built.vertices);
  const count = built.vertexCount;
  const positions = new Float32Array(count * 3);
  const normals = new Float32Array(count * 3);
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (let v = 0; v < count; v++) {
    for (let k = 0; k < 3; k++) {
      const p = f32[(v * VERTEX_STRIDE) / 4 + k]!;
      positions[v * 3 + k] = p;
      normals[v * 3 + k] = i16[(v * VERTEX_STRIDE + 12) / 2 + k]! / 32767;
      min[k] = Math.min(min[k]!, p);
      max[k] = Math.max(max[k]!, p);
    }
  }
  const byMaterial: number[][] = materials.map(() => []);
  for (let i = 0; i < built.indices.length; i += 3) {
    const v = built.indices[i]! * VERTEX_STRIDE;
    // (Letters and stripes lie a hair over their faces and are pictures of an atlas this cabin does without.)
    if ((u8[v + 42]! & FLAG_OVERLAY) !== 0) continue;
    byMaterial[u8[v + 40]!]!.push(built.indices[i]!, built.indices[i + 1]!, built.indices[i + 2]!);
  }
  const indices: number[] = [];
  const groups = byMaterial.flatMap((list, material) => {
    if (list.length === 0) return [];
    const start = indices.length;
    for (const i of list) indices.push(i);
    return [{ material, start, count: list.length }];
  });
  const bounds = { min, max };
  const mesh: MeshData = { positions, normals, tangents: new Float32Array(0), uvs: new Float32Array(count * 2), indices: Uint32Array.from(indices), groups, bounds };
  if (!ctx.navball) throw new Error('the console has no attitude ball');
  const middle = (a: Vec3, b: Vec3): Vec3 => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, z: (a.z + b.z) / 2 });
  return {
    mesh: packMesh(mesh, materials, (def) => materials.indexOf(def)),
    materials,
    bounds,
    displays: ctx.displays.map(({ frame, width, height }) => ({ frame, width, height })),
    ball: ctx.navball,
    lamps: ctx.controls.flatMap((c) => (c.lamp && c.lamp.binding !== 'none' ? [{ at: c.pivot, out: c.axis, lamp: c.lamp }] : [])),
    floods: ctx.floods.map((f) => middle(f.p0, f.p1)),
    eyes: seatFrames(mould).map((s) => s.eye),
  };
}

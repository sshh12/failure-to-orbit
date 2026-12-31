/**
 * A PART DRAWN FROM ITS LOOK: the pieces of its `look.json`, standing where the joints of its form have carried them. What hangs on
 * one joint and is in one room is one model; its panes are another, which an eye inside does not see. A part whose form has no look
 * yet is drawn as the solids one bumps into.
 *
 * How large each level is drawn goes by the size of the WHOLE part, as the pieces a level leaves out do: a wheel of a jet is made
 * coarser when the jet is, not when the wheel by itself would be small on the screen.
 */
import type { PartDef } from '@/core/contracts/defs';
import type { FormDef, LookPiece } from '@/core/contracts/form';
import { jointPose } from '@/core/form/pose';
import { quat, v3, type QuatTuple, type Vec3Tuple } from '@/core/math';
import { LEVEL_ERROR_PIXELS, LEVEL_PIXELS } from '@/core/packs';
import { MeshBuilder, unifyMaterials, type BuiltMesh } from '../geom/builder';
import { paintedAs } from '../../shared/paint';
import { makeLook } from '../kit/make';
import { isPane } from '../materials';
import { closeRooms } from '../rooms';
import type { PartModel, PartVisual, PoseOpts } from './types';

const LEVELS = [0, 1, 2, 3] as const;
/** What a part without a look is drawn with. */
const BARE = { '*': 'paint-grey' };
/** The coarsest level that may stand for the part in the fine and in the coarse shadow maps, and how far off the near one it may be there, m. */
const FINE_CASTER = { level: 1, off: 0.1 };
const COARSE_CASTER = { level: 2, off: 0.3 };
/** The coarser levels leave out what is small on a craft: a part smaller than this, a plate or a latch, keeps the finer ones for longer, m. */
const LEAST_RADIUS = 3;
/** Rooms are not drawn at levels coarser than this: nothing of them is made out through a door from there. */
const ROOM_LEVEL = 1;

const HERE: PoseOpts = {};
const PANE: PoseOpts = { pane: true, castShadow: false };
const MOVED: PoseOpts = { ...HERE, moved: true };
const MOVED_PANE: PoseOpts = { ...PANE, moved: true };
/** Nearer than this to where it is at rest a piece is there, m and half radians. */
const AT_REST = 1e-3;

/** The solids of a form as pieces of a look. */
function solidPieces(form: FormDef): LookPiece[] {
  return form.solids.flatMap((s): LookPiece[] => {
    if (s.when !== undefined) return [];
    const piece = (of: Pick<LookPiece, 'piece' | 'args'> & Partial<LookPiece>): LookPiece[] => [{ ...(s.on === undefined ? {} : { on: s.on }), zone: null, at: [0, 0, 0], turn: [0, 0, 0, 1], mirrored: false, materials: BARE, ...of }];
    if (s.kind === 'box') {
      const [x, y, z] = (s.rotDeg ?? [0, 0, 0]).map((d, axis) => quat.fromAxisAngle({ x: +(axis === 0), y: +(axis === 1), z: +(axis === 2) }, (d * Math.PI) / 180)) as [ReturnType<typeof quat.identity>, ReturnType<typeof quat.identity>, ReturnType<typeof quat.identity>];
      const q = quat.mul(z, quat.mul(y, x));
      return piece({ piece: 'box', at: s.at, turn: [q.x, q.y, q.z, q.w], args: { size: s.size } });
    }
    if (s.kind === 'cylinder') {
      const end = (k: number): number[] => s.at.map((c, a) => c + (k * s.axis[a]! * s.height) / 2);
      return piece({ piece: 'rod', args: { from: end(-1), to: end(1), radius: s.radius } });
    }
    return [];
  });
}

/** The faces of a mesh whose material `keep` takes, as a mesh of their own; null: it has none. */
export function facesOf(mesh: BuiltMesh, keep: (id: string) => boolean): BuiltMesh | null {
  const groups = mesh.groups.filter((g) => keep(mesh.materialIds[g.material]!));
  if (groups.length === 0) return null;
  if (groups.length === mesh.groups.length) return mesh;
  const count = groups.reduce((n, g) => n + g.count, 0);
  const indices = new Uint32Array(count);
  const triComponent = new Uint16Array(count / 3);
  const now = new Int32Array(mesh.positions.length / 3).fill(-1);
  const from: number[] = [];
  let o = 0;
  const own = groups.map((g, material) => {
    const start = o;
    for (let i = g.start; i < g.start + g.count; i++) {
      const v = mesh.indices[i]!;
      if (now[v]! < 0) now[v] = from.push(v) - 1;
      if (i % 3 === 0) triComponent[o / 3] = mesh.meta.triComponent[i / 3]!;
      indices[o++] = now[v]!;
    }
    return { material, start, count: g.count };
  });
  const pick = <T extends Float32Array | Uint8Array>(a: T, size: number): T => {
    const out = new (a.constructor as new (n: number) => T)(from.length * size);
    from.forEach((v, i) => out.set(a.subarray(v * size, (v + 1) * size), i * size));
    return out;
  };
  const positions = pick(mesh.positions, 3);
  const min: Vec3Tuple = [Infinity, Infinity, Infinity];
  const max: Vec3Tuple = [-Infinity, -Infinity, -Infinity];
  positions.forEach((x, i) => {
    min[i % 3] = Math.min(min[i % 3]!, x);
    max[i % 3] = Math.max(max[i % 3]!, x);
  });
  return {
    positions,
    normals: pick(mesh.normals, 3),
    tangents: pick(mesh.tangents, 4),
    uvs: pick(mesh.uvs, 2),
    ...(mesh.masks ? { masks: pick(mesh.masks, 4) } : {}),
    indices,
    groups: own,
    bounds: { min, max },
    // (What is left of a solid without its panes is open where they were.)
    meta: { triComponent, closed: mesh.meta.closed.map(() => 0), tags: mesh.meta.tags },
    materialIds: groups.map((g) => mesh.materialIds[g.material]!),
  };
}

const halfOf = ({ bounds: { min, max } }: BuiltMesh): number => Math.hypot(...max.map((c, a) => c - min[a]!)) / 2;

/** The radius of all of it as it stands at rest, m. */
function radiusOf(form: FormDef, meshes: readonly { joint: string | null; mesh: BuiltMesh }[]): number {
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  const at = { p: v3.zero(), q: quat.identity() };
  for (const { joint, mesh } of meshes) {
    jointPose(form, joint ?? '', null, at);
    const { min, max } = mesh.bounds;
    for (let i = 0; i < 8; i++) {
      const p = v3.add(at.p, quat.rotate(at.q, { x: (i & 1 ? max : min)[0], y: (i & 2 ? max : min)[1], z: (i & 4 ? max : min)[2] }));
      [p.x, p.y, p.z].forEach((c, a) => {
        lo[a] = Math.min(lo[a]!, c);
        hi[a] = Math.max(hi[a]!, c);
      });
    }
  }
  return Math.hypot(...hi.map((h, a) => h - lo[a]!)) / 2;
}

/** What a level may be off the near one for a part of this radius, m: it is made for the size it is drawn at. */
const offAt = (level: number, radius: number): number => (level === 0 ? 0 : (LEVEL_ERROR_PIXELS / LEVEL_PIXELS[level - 1]!) * 2 * radius);

function modelsOf(def: PartDef, form: FormDef, kit: readonly LookPiece[]): Record<string, PartModel> {
  const shut = closeRooms(form);
  const chains = new Map<string, { piece: NonNullable<PartModel['piece']>; levels: { level: number; mesh: BuiltMesh }[] }>();
  let radius = LEAST_RADIUS;
  for (const level of LEVELS) {
    const made = makeLook(kit, level, def.id, true);
    if (level === 0) radius = Math.max(LEAST_RADIUS, radiusOf(form, made));
    for (const { joint, zone, mesh } of made) {
      if (zone !== null && level > ROOM_LEVEL) continue;
      for (const pane of [false, true]) {
        // (Glass that is all in a room is no window of it: it is the cover of a lamp.)
        const of = facesOf(mesh, (id) => (zone === null && isPane(id)) === pane);
        if (!of) continue;
        shut?.(of, joint, zone);
        const name = `${joint ?? ''}|${zone ?? ''}${pane ? '|pane' : ''}`;
        let chain = chains.get(name);
        if (!chain) chains.set(name, (chain = { piece: { joint, zone, pane }, levels: [] }));
        chain.levels.push({ level, mesh: { ...of, materialIds: of.materialIds.map((id) => paintedAs(id, def.look?.paint)) } });
      }
    }
  }
  const casterOf = (levels: readonly { level: number }[], most: { level: number; off: number }): number => {
    let i = 0;
    while (i + 1 < levels.length && levels[i + 1]!.level <= most.level && offAt(levels[i + 1]!.level, radius) <= most.off) i++;
    return i;
  };
  return Object.fromEntries(
    [...chains].map(([name, { piece, levels }]): [string, PartModel] => {
      const { lods, materials } = unifyMaterials(levels.map((l) => l.mesh));
      const share = halfOf(lods[0]!) / radius;
      const last = levels[levels.length - 1]!.level;
      return [
        name,
        {
          name: `${def.id}.${name}`,
          lods,
          materials,
          lodPixels: levels.slice(1).map(({ level }) => LEVEL_PIXELS[level - 1]! * share),
          ...(last < LEVELS.length - 1 ? { leastPixels: LEVEL_PIXELS[last]! * share } : {}),
          casters: [casterOf(levels, FINE_CASTER), casterOf(levels, COARSE_CASTER)],
          levels: levels.map((l) => l.level),
          piece,
        },
      ];
    }),
  );
}

/** The part as its look has it, moved by the channels of its joints. */
export function kitPart(def: PartDef, form: FormDef): PartVisual {
  const model = def.look?.model;
  // (A pane is looked through wherever it is: the sight before a pilot's eyes too.)
  const kit = (model && 'kit' in model ? model.kit : solidPieces(form)).map((p) => (p.piece === 'pane' ? { ...p, zone: null } : p));
  const at = { p: v3.zero(), q: quat.identity() };
  const rest = new Map(form.joints.map((j) => [j.id, jointPose(form, j.id, null, { p: v3.zero(), q: quat.identity() })]));
  const visual: PartVisual = {
    // (Without its geometry a look has no meshes to name: how it moves is asked of the models that came from the worker.)
    models: MeshBuilder.hollow ? {} : modelsOf(def, form, kit),
    pose({ channels }, emit) {
      let joint: string | null = null;
      let p: Vec3Tuple | null = null;
      let q: QuatTuple | null = null;
      let moved = false;
      for (const name in visual.models) {
        const { piece } = visual.models[name]!;
        if (piece!.joint !== joint) {
          joint = piece!.joint;
          moved = false;
          if (joint === null) p = q = null;
          else {
            jointPose(form, joint, channels ?? null, at);
            p = [at.p.x, at.p.y, at.p.z];
            q = [at.q.x, at.q.y, at.q.z, at.q.w];
            const home = rest.get(joint)!;
            moved = v3.dist(at.p, home.p) > AT_REST || Math.hypot(at.q.x - home.q.x, at.q.y - home.q.y, at.q.z - home.q.z, at.q.w - home.q.w) > AT_REST;
          }
        }
        emit(name, p, q, piece!.pane ? (moved ? MOVED_PANE : PANE) : moved ? MOVED : HERE);
      }
    },
  };
  return visual;
}

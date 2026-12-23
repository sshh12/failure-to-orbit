/** Parachutes of the lite renderer: cloth and lines as one mesh, made once for each of a dozen degrees of filling. */
import type { MeshData, ModelData, PbrMaterialDef } from '@/core/contracts/render';
import type { SimSnapshot } from '@/core/contracts/sim';
import type { DefLibrary } from '@/core/contracts/defs';
import { quat, v3, type Quat, type Vec3 } from '@/core/math';
import { isPresentableVessel } from '@/core/access/presentable';
import type { FrameContext } from '@/core/contracts/render';
import type { LiteBatch, LiteMeshes, LiteModel } from '../meshes';
import { canopyProfile, canopyRadius, clusterAngle } from '../../vfx/canopyModel';
import type { CanopyStyleDef, VfxData } from '../../vfx/data';

const STEPS = 12;
/** Rows of cloth from the vent to the skirt. */
const ROWS = 10;
/**
 * Half the width of a cord, m, and of the riser they meet in: a thinner one would come and go between the pixels. A larger
 * canopy is looked at from further away.
 */
const cordWidth = (radius: number): number => Math.max(0.035, 0.007 * radius);
const riserWidth = (radius: number): number => 1.5 * cordWidth(radius);
/** Degrees of filling kept, more only while more are on screen: a canopy fills in seconds and hangs for minutes. */
const KEPT = 6;

/** The canopy of `radius` metres, in units of it: its skirt lies in y = 0, its lines meet, and the riser goes on to what it carries, `reach` metres below. */
export function canopyMesh(style: CanopyStyleDef, inflation: number, radius: number, reach: number): ModelData {
  const profile = canopyProfile(style, inflation);
  const positions: number[] = [];
  const normals: number[] = [];
  const byColour = style.colors.map((): number[] => []);
  const cords: number[] = [];
  const foot = -reach / radius;
  const meet = foot * style.suspensionFraction;
  const at = (row: number): [number, number] => {
    const x = (row / ROWS) * (profile.r.length - 1);
    const i = Math.min(Math.floor(x), profile.r.length - 2);
    const t = x - i;
    return [profile.r[i]! * (1 - t) + profile.r[i + 1]! * t, profile.y[i]! * (1 - t) + profile.y[i + 1]! * t];
  };
  const put = (p: Vec3, n: Vec3): number => {
    positions.push(p.x, p.y, p.z);
    normals.push(n.x, n.y, n.z);
    return positions.length / 3 - 1;
  };
  /** A flat strap from a to b, facing outwards at an angle round the middle, `out` metres from it. */
  const strap = (a: Vec3, b: Vec3, angle: number, out: number, halfWidth: number): void => {
    const n = { x: Math.cos(angle), y: 0, z: Math.sin(angle) };
    const side = v3.scale({ x: -n.z, y: 0, z: n.x }, halfWidth / radius);
    const corner = (p: Vec3, sign: number): number => put(v3.addScaled(v3.addScaled(p, n, out / radius), side, sign), n);
    const q = [corner(a, -1), corner(a, 1), corner(b, -1), corner(b, 1)] as const;
    cords.push(q[0], q[1], q[2], q[1], q[3], q[2]);
  };
  for (let g = 0; g < style.gores; g++) {
    const into = byColour[style.pattern[g % style.pattern.length]! % byColour.length]!;
    const a0 = (g / style.gores) * 2 * Math.PI;
    const a1 = ((g + 1) / style.gores) * 2 * Math.PI;
    for (let row = 0; row < ROWS; row++) {
      const [r0, y0] = at(row);
      const [r1, y1] = at(row + 1);
      const l = Math.hypot(r1 - r0, y1 - y0) || 1;
      const out = (y0 - y1) / l;
      const up = (r1 - r0) / l;
      const corner = (r: number, y: number, a: number): number => put({ x: Math.cos(a) * r, y, z: Math.sin(a) * r }, { x: Math.cos(a) * out, y: up, z: Math.sin(a) * out });
      const q = [corner(r0, y0, a0), corner(r0, y0, a1), corner(r1, y1, a0), corner(r1, y1, a1)] as const;
      into.push(q[0], q[1], q[2], q[1], q[3], q[2]);
    }
    // Cords keep their width to where they meet: drawn to a point they would break up into dots.
    if (g % 2 === 0) strap({ x: Math.cos(a0) * profile.mouth, y: 0, z: Math.sin(a0) * profile.mouth }, { x: 0, y: meet, z: 0 }, a0, 0, cordWidth(radius));
  }
  // The riser is four faces round its middle, so that the side the light falls on shows it.
  for (let k = 0; k < 4; k++) strap({ x: 0, y: meet, z: 0 }, { x: 0, y: foot, z: 0 }, (k * Math.PI) / 2, riserWidth(radius), riserWidth(radius));
  const cloth = (name: string, baseColor: [number, number, number]): PbrMaterialDef => ({ name, shading: 'cloth', baseColor, metallic: 0, roughness: style.roughness });
  const groups: MeshData['groups'] = [];
  const indices: number[] = [];
  const parts = [...byColour, cords].map((list, material) => ({ list, material })).filter((p) => p.list.length > 0);
  for (const { list, material } of parts) {
    groups.push({ material, start: indices.length, count: list.length });
    for (const i of list) indices.push(i);
  }
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  positions.forEach((v, i) => {
    min[i % 3] = Math.min(min[i % 3]!, v);
    max[i % 3] = Math.max(max[i % 3]!, v);
  });
  const count = positions.length / 3;
  return {
    name: `canopy ${inflation}`,
    materials: [...style.colors.map((c, i) => cloth(`canopy ${i}`, c)), cloth('canopy cords', style.lineColor)],
    lods: [{ positions: Float32Array.from(positions), normals: Float32Array.from(normals), tangents: new Float32Array(count * 4), uvs: new Float32Array(count * 2), indices: Uint32Array.from(indices), groups, bounds: { min, max } }],
  };
}

export class Canopies {
  private readonly batch: LiteBatch;
  /** By degree, the one used longest ago first; `frame`: the last that showed it. */
  private readonly models = new Map<string, { model: LiteModel; frame: number }>();
  private frame = 0;
  count = 0;

  constructor(
    private readonly meshes: LiteMeshes,
    private readonly defs: DefLibrary,
    private readonly data: VfxData,
  ) {
    this.batch = meshes.createBatch('canopies');
  }

  update(frame: FrameContext, snapshot: SimSnapshot): void {
    this.batch.begin(frame);
    this.count = 0;
    this.frame++;
    const time = frame.realTime;
    for (const vessel of snapshot.vessels) {
      const pose = frame.vesselPose(vessel.id);
      if (!pose || !isPresentableVessel(this.defs, vessel)) continue;
      for (const part of vessel.parts) {
        part.modules.forEach((state, mi) => {
          const md = this.defs.parts[part.def]?.modules[mi];
          if (state.type !== 'parachute' || md?.type !== 'parachute' || (state.state !== 'reefed' && state.state !== 'full')) return;
          const style = this.data.parachutes[md.mode];
          const radius = md.canopyDiameter / 2;
          const attach = v3.add(pose.originRelCam, quat.rotate(pose.q, v3.add(part.localPos, quat.rotate(part.localRot, v3.fromTuple(md.attach)))));
          const along = v3.normalize(quat.rotate(pose.q, state.lineDir));
          const aside = quat.rotate(pose.q, Math.abs(state.lineDir.x) > 0.9 ? v3.unitZ() : v3.unitX());
          const e1 = v3.normalize(v3.reject(aside, along));
          const e2 = v3.cross(along, e1);
          const spread = clusterAngle(style, md.count, radius * canopyRadius(style, state.inflation) * 1.35, md.lineLength);
          const model = this.model(md.mode, style, state.inflation, radius, md.lineLength);
          for (let k = 0; k < md.count; k++) {
            const turn = (2 * Math.PI * k) / md.count + 0.08 * Math.sin(time * 0.35 + k * 2.1);
            const lateral = v3.add(v3.scale(e1, Math.cos(turn)), v3.scale(e2, Math.sin(turn)));
            const lean = md.count > 1 ? spread * (1 + 0.03 * Math.sin(time * 0.5 + k * 1.3)) : 0.02 * Math.sin(time * 0.6);
            const Y = v3.normalize(v3.add(v3.scale(along, Math.cos(lean)), v3.scale(lateral, Math.sin(lean))));
            const X = v3.normalize(v3.reject(v3.lenSq(v3.reject(e1, Y)) > 1e-6 ? e1 : e2, Y));
            const q: Quat = quat.fromBasis(X, Y, v3.cross(X, Y));
            this.batch.add(model, { originRelCam: v3.addScaled(attach, Y, md.lineLength), q, scale: radius, bodyFixed: false });
            this.count++;
          }
        });
      }
    }
    this.batch.finish();
  }

  drawGBuffer(pass: GPURenderPassEncoder): void {
    this.batch.drawGBuffer(pass);
  }

  drawShadow(pass: GPURenderPassEncoder): void {
    this.batch.drawShadow(pass);
  }

  private model(name: string, style: CanopyStyleDef, inflation: number, radius: number, reach: number): LiteModel {
    const step = Math.round(Math.sqrt(Math.min(1, Math.max(0, inflation))) * STEPS);
    const key = `${name}|${step}|${radius}|${reach}`;
    const model = this.models.get(key)?.model ?? this.meshes.createModel(canopyMesh(style, (step / STEPS) ** 2, radius, reach));
    this.models.delete(key);
    this.models.set(key, { model, frame: this.frame });
    for (const [old, m] of this.models) {
      // (What this frame shows is drawn from its buffer when the frame is submitted.)
      if (this.models.size <= KEPT || m.frame === this.frame) break;
      m.model.destroy();
      this.models.delete(old);
    }
    return model;
  }
}

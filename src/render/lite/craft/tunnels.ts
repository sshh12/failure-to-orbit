/**
 * The tunnels between the houses of a town on a phone: the same as the full renderer's (vehicle/tunnels.ts), their bellows from
 * outside and what one walks through as two models, since each has its own light.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import type { FrameContext, ModelData } from '@/core/contracts/render';
import type { StandingSnapshot } from '@/core/contracts/viewer';
import { quat, v3 } from '@/core/math';
import { SEALED_SKY } from '../../vehicle/rooms';
import { placeTunnels, tunnelLookOf, tunnelModel, type Tunnel } from '../../vehicle/tunnels';
import type { LiteBatch, LiteLook, LiteMeshes, LiteModel } from '../meshes';
import type { LiteRooms } from '../rooms';
import { instanceRows } from '../../core/mesh/instanceRows';

/** Frames the model of a tunnel that nothing draws is kept. */
const KEPT_FRAMES = 240;

/** The name of a tunnel of a thing among the rooms. */
export const tunnelKey = (craft: string, nth: number): string => `${craft}/tunnel-${nth}`;

/** The half of a model that is, or is not, of these materials. */
function half({ name, lods, materials }: ModelData, of: string, is: boolean): ModelData {
  const mine = lods.map((mesh) => ({ ...mesh, groups: mesh.groups.filter((g) => (materials[g.material]!.name === of) === is) }));
  return { name, materials, lods: mine.filter((mesh) => mesh.groups.length > 0) };
}

/** From within no sky is reckoned with in the corners: a room's light says by itself how much of it there is. */
function lit(data: ModelData): ModelData {
  return { ...data, lods: data.lods.map((mesh) => ({ ...mesh, ...(mesh.masks ? { masks: mesh.masks.map((x, i) => (i % 4 === 1 ? Math.min(255, x / SEALED_SKY) : x)) } : {}) })) };
}

export class LiteTunnels {
  readonly batch: LiteBatch;
  private readonly models = new Map<string, { outer: LiteModel; inner: LiteModel; usedAt: number }>();
  private readonly placed = new WeakMap<object, ReturnType<typeof placeTunnels>>();
  private readonly rows = new Float64Array(12);

  constructor(
    private readonly defs: DefLibrary,
    private readonly meshes: LiteMeshes,
    private readonly rooms: LiteRooms,
  ) {
    this.batch = meshes.createBatch('tunnels');
  }

  /** Once the rooms of the frame are known. */
  draw(frame: FrameContext, standing: readonly StandingSnapshot[]): void {
    const { batch, rows } = this;
    batch.begin(frame);
    for (const t of standing) {
      const at = t.tunnels && frame.vesselPose(t.craft);
      if (!at) continue;
      this.tunnelsOf(t).forEach(({ key, tunnel, p, q }, i) => {
        const { outer, inner } = this.modelOf(key, tunnel, frame.frameIndex);
        instanceRows(rows, v3.add(at.originRelCam, quat.rotate(at.q, p)), quat.mul(at.q, q), 1, 1, 1);
        const look: LiteLook = { bodyFixed: true, fade: 1 };
        batch.addSpans(outer, rows, 1, look, null);
        const room = this.rooms.of(tunnelKey(t.craft, i), '');
        if (room > 0) batch.addSpans(inner, rows, 1, { ...look, room, castShadow: false }, null);
      });
    }
    batch.finish();
    for (const [key, m] of this.models) {
      if (frame.frameIndex - m.usedAt <= KEPT_FRAMES) continue;
      this.drop(key);
    }
  }

  dispose(): void {
    this.batch.destroy();
    for (const key of this.models.keys()) this.drop(key);
  }

  private tunnelsOf({ tunnels, parts }: StandingSnapshot): ReturnType<typeof placeTunnels> {
    let own = this.placed.get(tunnels!);
    if (!own) {
      const look = tunnelLookOf(parts.map((p) => this.defs.parts[p.def]));
      this.placed.set(tunnels!, (own = look ? placeTunnels(tunnels!, look) : []));
    }
    return own;
  }

  private modelOf(key: string, tunnel: Tunnel, now: number): { outer: LiteModel; inner: LiteModel } {
    let m = this.models.get(key);
    if (!m) {
      const { data, lodPixels } = tunnelModel(tunnel);
      const { out } = tunnel.look;
      this.models.set(key, (m = { outer: this.meshes.createModel(half(data, out, true), { lodPixels }), inner: this.meshes.createModel(lit(half(data, out, false))), usedAt: now }));
    }
    m.usedAt = now;
    return m;
  }

  private drop(key: string): void {
    const m = this.models.get(key)!;
    m.outer.destroy();
    m.inner.destroy();
    this.models.delete(key);
  }
}

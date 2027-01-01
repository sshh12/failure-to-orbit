/** For the stages of the vessel feature: what stands, given in every picture to the same batches as what moves. */
import type { InstanceLook, ModelHandle } from '@/render/core';
import { rowsMul } from '@/render/vehicle/instancePose';
import type { Layer, PieceLook, Stand, StandBatch } from '@/render/core/mesh/stands';

const BATCHES = ['vehicle', 'vehicle-casters-fine', 'vehicle-casters-coarse'] as const;

/** Stands that go piece by piece to `add`, as `MeshBatch.addRows` of the batch of that name would be given them. `forgets`: none is there in the next picture, so that all are listed anew in each. */
export function standsInBatches(add: (batch: string, model: ModelHandle, rows: Float64Array, before: Float64Array, scale: number, look: InstanceLook) => void, forgets = false): () => StandBatch {
  return () => {
    interface Piece { rows: Float64Array; before: Float64Array; look: PieceLook | null }
    interface Thing { pieces: Map<number, Piece>; drawn: { layer: Layer; model: ModelHandle; i: number; scale: number; fade: number; moved: number }[]; at: [Float64Array, Float64Array, number] }
    let shown: Thing[] = [];
    const nothing = (): void => undefined;
    return {
      begin: () => void (shown = []),
      stand(): Stand {
        const thing: Thing = { pieces: new Map(), drawn: [], at: [new Float64Array(12), new Float64Array(12), 0] };
        return {
          gone: forgets,
          clear: () => void (thing.drawn = []),
          put: (i, rows, before, look) => void thing.pieces.set(i, { rows: rows.slice(), before: before.slice(), look: look && { ...look } }),
          draw: (layer, model, i, scale, fade, moved) => void thing.drawn.push({ layer, model, i, scale, fade, moved }),
          show(rows, before, moved) {
            thing.at = [rows.slice(), before.slice(), moved];
            shown.push(thing);
          },
        };
      },
      finish() {
        for (const { pieces, drawn, at: [rows, before, moved] } of shown) {
          for (const d of drawn) {
            const piece = pieces.get(d.i)!;
            const now = new Float64Array(12);
            const then = new Float64Array(12);
            rowsMul(now, rows, piece.rows);
            rowsMul(then, before, piece.before);
            add(BATCHES[d.layer], d.model, now, then, d.scale, { ...piece.look, fade: d.fade, moved: Math.max(moved, d.moved), bodyFixed: moved === 0 && d.moved === 0 } as InstanceLook);
          }
        }
      },
      drawGBuffer: nothing, drawShadow: nothing, drawSpotShadow: nothing, destroy: nothing,
      stats: { triangles: 0, shadowTriangles: 0 },
    };
  };
}

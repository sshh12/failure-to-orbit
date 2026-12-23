import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary, ModuleDef } from '@/core/contracts/defs';
import type { FrameContext, ModelData } from '@/core/contracts/render';
import type { SimSnapshot } from '@/core/contracts/sim';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { quat, v3 } from '@/core/math';
import { Canopies } from '@/render/lite/craft/canopies';
import type { LiteMeshes } from '@/render/lite/meshes';
import { loadVfxData } from '@/render/vfx/data';

let defs: DefLibrary;
let partId: string;
beforeAll(async () => {
  defs = await loadDefs(fsDefSource('data/defs'));
  partId = Object.keys(defs.parts).find((id) => defs.parts[id]!.modules.some((m) => m.type === 'parachute'))!;
});

interface Drawn {
  data: ModelData;
  gone: boolean;
  destroy(): void;
}

/** The parachutes of the craft in a sky with nothing else, and what the last frame draws of them. */
function sky(): { canopies: Canopies; drawn: { model: Drawn; y: number; scale: number }[] } {
  const drawn: { model: Drawn; y: number; scale: number }[] = [];
  const meshes = {
    createBatch: () => ({ begin: () => void (drawn.length = 0), add: (model: Drawn, i: { originRelCam: { y: number }; scale: number }) => void drawn.push({ model, y: i.originRelCam.y, scale: i.scale }), finish: () => undefined }),
    createModel: (data: ModelData): Drawn => ({ data, gone: false, destroy() { this.gone = true; } }),
  };
  return { canopies: new Canopies(meshes as unknown as LiteMeshes, defs, loadVfxData(defs)), drawn };
}

/** A craft under its canopies of one kind, filled to a degree. */
const hanging = (id: string, module: ModuleDef, inflation: number): object => ({
  id,
  parts: [{ def: partId, localPos: v3.zero(), localRot: quat.identity(), modules: defs.parts[partId]!.modules.map((m) => ({ type: m.type, state: m === module ? 'full' : 'stowed', inflation, lineDir: v3.unitY() })) }],
});
const frame = { realTime: 0, vesselPose: () => ({ originRelCam: v3.zero(), q: quat.identity() }) } as unknown as FrameContext;
const parachutes = (): Extract<ModuleDef, { type: 'parachute' }>[] => defs.parts[partId]!.modules.filter((m) => m.type === 'parachute');

describe('parachutes of the lite renderer', () => {
  it('hold the craft: their lines come down to where they are fastened', () => {
    for (const chute of parachutes()) {
      const { canopies, drawn } = sky();
      canopies.update(frame, { vessels: [hanging('a', chute, 1)] } as unknown as SimSnapshot);
      expect(drawn).toHaveLength(chute.count);
      for (const d of drawn) expect(d.model.data.lods[0]!.bounds.min[1] * d.scale).toBeCloseTo(-chute.lineLength, 3);
    }
  });

  it('are all there in every frame while one craft hangs and others fill theirs', () => {
    const { canopies, drawn } = sky();
    const chute = parachutes().at(-1)!;
    const made = new Set<Drawn>();
    for (let t = 0; t <= 1; t += 1 / 240) {
      canopies.update(frame, { vessels: [hanging('a', chute, 1), hanging('b', chute, t), hanging('c', chute, t * t)] } as unknown as SimSnapshot);
      for (const d of drawn) made.add(d.model);
      expect(drawn.some((d) => d.model.gone)).toBe(false);
    }
    // (Those passed through are let go.)
    expect([...made].filter((m) => !m.gone).length).toBeLessThanOrEqual(6);
    expect(made.size).toBeGreaterThan(6);
  });
});

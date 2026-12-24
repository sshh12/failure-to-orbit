/**
 * A phone in Node: Chrome's own WebGPU implementation (Dawn) with its validation and no graphics driver behind it, holding a
 * device to the features and limits a phone's adapter reports; and the parts of a page the lite renderer touches.
 */
import type { Vec3 } from '@/core/math';
import type { GroundAnswer, GroundRequest } from '@/render/lite/ground/protocol';
import { TileMaker, waterMips } from '@/render/lite/ground/tile';
import type { TerrainAuthority } from '@/terrain';

interface Profile {
  featureLevel: 'core' | 'compatibility';
  features: string[];
}
export const PHONES: Record<string, Profile> = {
  'a phone with the core of WebGPU': { featureLevel: 'core', features: ['texture-compression-astc', 'texture-compression-etc2', 'rg11b10ufloat-renderable'] },
  'a phone with nothing beside the core': { featureLevel: 'core', features: [] },
  'a phone in compatibility mode': { featureLevel: 'compatibility', features: [] },
};

interface Dawn {
  create(options: string[]): GPU;
  globals: Record<string, unknown>;
}

/** Dawn, or null where its package is not installed (DAWN_NODE names a copy elsewhere). */
export async function dawn(): Promise<Dawn | null> {
  const name = process.env.DAWN_NODE ?? 'webgpu';
  try {
    return (await import(/* @vite-ignore */ name)) as Dawn;
  } catch {
    return null;
  }
}

// (Dawn's objects end with the instance they came from, which nothing else refers to.)
const kept: unknown[] = [];

/** A phone's device; `errors`: what it complained of; `made`: the pipelines made, by label. */
export async function phone(d: Dawn, name: keyof typeof PHONES): Promise<{ device: GPUDevice; errors: string[]; made: string[] }> {
  for (const [k, v] of Object.entries(d.globals)) (globalThis as Record<string, unknown>)[k] = v;
  const p = PHONES[name]!;
  const gpu = d.create(['backend=null']);
  const adapter = await gpu.requestAdapter({ featureLevel: p.featureLevel } as GPURequestAdapterOptions);
  if (!adapter) throw new Error('Dawn gives no adapter');
  const device = await adapter.requestDevice({ requiredFeatures: [...p.features, ...(p.featureLevel === 'core' ? ['core-features-and-limits'] : [])] as GPUFeatureName[] });
  kept.push(gpu, adapter, device);
  const errors: string[] = [];
  device.addEventListener('uncapturederror', (e) => errors.push((e as GPUUncapturedErrorEvent).error.message));
  // (Node has no pictures to copy from: the copy is taken as done.)
  device.queue.copyExternalImageToTexture = () => undefined;
  const made: string[] = [];
  const create = device.createRenderPipelineAsync.bind(device);
  device.createRenderPipelineAsync = (descriptor) => {
    made.push(descriptor.label ?? '');
    return create(descriptor);
  };
  const createNow = device.createRenderPipeline.bind(device);
  device.createRenderPipeline = (descriptor) => {
    made.push(`${descriptor.label ?? ''}, in a frame`);
    return createNow(descriptor);
  };
  return { device, errors, made };
}

/** A canvas of a size, on the device's textures. */
export function canvasOf(device: GPUDevice, width: number, height: number): HTMLCanvasElement {
  const canvas = {
    width,
    height,
    getContext: () => ({
      configure: () => undefined,
      unconfigure: () => undefined,
      getConfiguration: () => ({ device }),
      getCurrentTexture: () => device.createTexture({ size: [canvas.width, canvas.height], format: 'bgra8unorm', usage: GPUTextureUsage.RENDER_ATTACHMENT }),
    }),
  };
  return canvas as unknown as HTMLCanvasElement;
}

/** A tile worker that answers every job at once: rolling ground from -200 to 300 m, a rock on every narrow tile, imagery, water and lights. */
export class TileWorkerStub {
  onmessage: ((ev: { data: GroundAnswer }) => void) | null = null;
  onerror: unknown = null;
  private maker: TileMaker | null = null;
  /** Height of the ground, from one that goes up and down between -200 and 300. */
  protected height(h: number): number {
    return h;
  }
  /** Where rocks stand of the ground within `reach` metres of a direction. */
  protected rocks(dir: Vec3, _reach: number, _radius: number): Vec3[] {
    return [dir];
  }
  postMessage(m: GroundRequest): void {
    if (m.type === 'init') {
      const heights = Float32Array.from({ length: 65 * 65 }, (_, i) => this.height(50 + 250 * Math.sin(i * 0.1)));
      const bake = { geometry: { heights, complete: true }, normalMaterial: { rgba: new Uint8Array(256 * 256 * 4), slopeScale: 1, complete: true } };
      const land = { prepareTile: () => Promise.resolve(), bakeTile: () => bake, bakeGeometry: () => bake.geometry, heightAt: () => this.height(50) + 0.6, rocksNear: (id: string, at: Vec3, reach: number) => this.rocks(at, reach, m.defs.bodies[id]!.radius).map((dir) => ({ dir, baseHeight: this.height(50), radius: 0.8, variant: 1, seed: 7 })) };
      this.maker = new TileMaker(land as unknown as TerrainAuthority, m.defs.bodies);
      queueMicrotask(() => this.onmessage?.({ data: { type: 'ready' } }));
      return;
    }
    void this.maker!.make(m.bodyId, m.key, () => Promise.resolve(() => [0.2, 0.2, 0.2])).then((shape) => {
      const albedo = m.image ? ({ close: () => undefined, width: 256, height: 256 } as unknown as ImageBitmap) : null;
      this.onmessage?.({ data: { ...shape, type: 'tile', id: m.id, albedo, water: m.image ? waterMips(new Uint8Array(256 * 256)) : null, night: m.night ? new Uint8Array(258 * 258) : null, dark: false } });
    });
  }
  terminate(): void {
    this.onmessage = null;
  }
}

/** A drawing nobody looks at: takes every call, and measures a letter as ten pixels. */
const drawing = (canvas: OffscreenCanvasStub): object =>
  new Proxy({ canvas } as Record<string, unknown>, {
    get(own, name: string) {
      if (name in own) return own[name];
      if (name === 'measureText') return () => ({ width: 10 });
      if (name === 'getImageData') return (_x: number, _y: number, w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) });
      return () => ({ addColorStop: () => undefined });
    },
  });

/** A canvas nobody looks at. */
export class OffscreenCanvasStub {
  constructor(
    readonly width: number,
    readonly height: number,
  ) {}
  getContext(): object {
    return drawing(this);
  }
}

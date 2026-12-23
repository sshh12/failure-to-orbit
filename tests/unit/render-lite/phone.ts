/**
 * A phone in Node: Chrome's own WebGPU implementation (Dawn) with its validation and no graphics driver behind it, holding a
 * device to the features and limits a phone's adapter reports; and the parts of a page the lite renderer touches.
 */
import type { TileResult, WorkerRequest, WorkerResponse } from '@/render/terrain/workerProtocol';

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

/** A tile worker that answers every job at once: rolling ground from -200 to 300 m, imagery, water and lights. */
export class TileWorkerStub {
  onmessage: ((ev: { data: WorkerResponse }) => void) | null = null;
  onerror: unknown = null;
  postMessage(m: WorkerRequest): void {
    queueMicrotask(() => {
      if (m.type === 'init') {
        this.onmessage?.({ data: { type: 'ready' } as WorkerResponse });
        return;
      }
      const heights = new Float32Array(65 * 65);
      for (let i = 0; i < heights.length; i++) heights[i] = 50 + 250 * Math.sin(i * 0.1);
      const picture = { close: () => undefined, width: 256, height: 256 } as unknown as ImageBitmap;
      const tile: TileResult = { type: 'tile', id: m.id, heights, hMin: -200, hMax: 300, normal: new Uint8Array(256 * 256 * 4), slopeScale: 1, complete: true, albedo: m.image ? picture : null, aux: m.image ? new Uint8Array(256 * 256 * 2) : null, night: m.night ? new Uint8Array(258 * 258) : null, nightDark: false, bakeMs: 0, imageMs: 0 };
      this.onmessage?.({ data: tile });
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

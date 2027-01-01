/**
 * The one owner of the lite renderer's GPU memory. Every texture and buffer is made here, under a name and
 * against a byte budget: a phone's browser ends the page when its GPU process grows past a few hundred
 * megabytes, without an error anyone can catch, so the sum is known at every moment, what is drawn beside the renderer
 * (the navigation ball, the map) makes its own through `beside`, and a model that would go over the budget is kept in its
 * coarser forms only (meshes.ts, craft/things.ts). Going over it all the same is said.
 */
import type { GpuMaker } from '@/core/gpu/device';

/** Bytes the lite renderer may hold. An iPhone's GPU process is stopped near 300 MB; the canvas's own buffers are the rest. */
export const LITE_MEMORY_BUDGET = 240 * 1024 * 1024;

const TEXEL_BYTES: Partial<Record<GPUTextureFormat, number>> = {
  r8unorm: 1,
  rg8unorm: 2,
  rgba16float: 8,
  rgba32uint: 16,
};
const texelBytes = (format: GPUTextureFormat): number => TEXEL_BYTES[format] ?? 4;

/** Bytes of a texture with its mip levels, layers and samples. */
export function textureBytes(d: { size: readonly number[]; format: GPUTextureFormat; mipLevelCount?: number; sampleCount?: number }): number {
  const [w = 1, h = 1, layers = 1] = d.size;
  let texels = 0;
  for (let m = 0; m < (d.mipLevelCount ?? 1); m++) texels += Math.max(w >> m, 1) * Math.max(h >> m, 1);
  return texels * layers * texelBytes(d.format) * (d.sampleCount ?? 1);
}

type Texture = Omit<GPUTextureDescriptor, 'size' | 'label'> & { size: [number, number] | [number, number, number] };

export class LiteMemory {
  private readonly held = new Map<string, { bytes: number; object: GPUTexture | GPUBuffer }>();
  private sum = 0;
  private told = false;
  private next = 0;

  constructor(
    readonly device: GPUDevice,
    private readonly report: (message: string) => void,
    readonly budget = LITE_MEMORY_BUDGET,
    /** Told of every change of the sum. */
    private readonly changed: (bytes: number) => void = () => undefined,
  ) {}

  /** Bytes held now. */
  get bytes(): number {
    return this.sum;
  }

  /** Bytes by name, largest first. */
  ledger(): [string, number][] {
    return [...this.held].map(([name, h]): [string, number] => [name, h.bytes]).sort((a, b) => b[1] - a[1]);
  }

  /** Would `bytes` more still be inside the budget? For what can be left out: the finer forms of a model. */
  fits(bytes: number): boolean {
    return this.sum + bytes <= this.budget;
  }

  /** A texture under a name; the one that had the name before is destroyed. */
  texture(name: string, d: Texture): GPUTexture {
    this.free(name);
    const t = this.device.createTexture({ label: `lite.${name}`, ...d });
    return this.hold(name, t, textureBytes(d));
  }

  buffer(name: string, size: number, usage: GPUBufferUsageFlags): GPUBuffer {
    this.free(name);
    const whole = Math.max(16, (size + 3) & ~3);
    return this.hold(name, this.device.createBuffer({ label: `lite.${name}`, size: whole, usage: usage | GPUBufferUsage.COPY_DST }), whole);
  }

  /** Makes as the device does, for what does not know this owner; counted until it is destroyed. */
  readonly beside: GpuMaker = {
    createTexture: (d) => {
      const { width, height = 1, depthOrArrayLayers = 1 } = 'width' in d.size ? d.size : { width: [...d.size][0]!, height: [...d.size][1], depthOrArrayLayers: [...d.size][2] };
      return this.lend(this.device.createTexture(d), textureBytes({ ...d, size: [width, height, depthOrArrayLayers] }));
    },
    createBuffer: (d) => this.lend(this.device.createBuffer(d), d.size),
  };

  private lend<T extends GPUTexture | GPUBuffer>(object: T, bytes: number): T {
    const name = `beside.${this.next++}.${object.label}`;
    const destroy = object.destroy.bind(object);
    object.destroy = () => {
      destroy();
      this.forget(name);
    };
    return this.hold(name, object, bytes);
  }

  free(name: string): void {
    this.held.get(name)?.object.destroy();
    this.forget(name);
  }

  dispose(): void {
    for (const name of [...this.held.keys()]) this.free(name);
  }

  private forget(name: string): void {
    const bytes = this.held.get(name)?.bytes ?? 0;
    this.sum -= bytes;
    this.held.delete(name);
    this.changed(-bytes);
  }

  private hold<T extends GPUTexture | GPUBuffer>(name: string, object: T, bytes: number): T {
    this.held.set(name, { bytes, object });
    this.sum += bytes;
    this.changed(bytes);
    if (this.sum > this.budget && !this.told) {
      this.told = true;
      this.report(`lite renderer: ${(this.sum / 1048576).toFixed(0)} MB held of a budget of ${(this.budget / 1048576).toFixed(0)} MB (last: ${name})`);
    }
    return object;
  }
}

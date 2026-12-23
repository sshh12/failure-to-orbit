/**
 * What fills the lite renderer's textures: pictures brought to the size of a layer, mip levels by the `mip` pipeline (colour)
 * or on the CPU (numbers), and the two arrays the materials of the meshes share.
 */
import type { PbrMaterialDef } from '@/core/contracts/render';
import type { LiteMemory } from './memory';

/** Rows of 256 bytes, as a texture copy wants them. */
function padded(data: Uint8Array, rowBytes: number, rows: number): { bytes: Uint8Array<ArrayBuffer>; stride: number } {
  const stride = (rowBytes + 255) & ~255;
  const bytes = new Uint8Array(stride * rows);
  for (let y = 0; y < rows; y++) bytes.set(data.subarray(y * rowBytes, (y + 1) * rowBytes), y * stride);
  return { bytes, stride };
}

/** Write a square or oblong image of `channels` bytes a texel and every mip level under it (box means). */
export function writeWithMips(device: GPUDevice, texture: GPUTexture, layer: number, data: Uint8Array, width: number, height: number, channels: number): void {
  let level = data;
  let w = width;
  let h = height;
  for (let m = 0; m < texture.mipLevelCount; m++) {
    const p = padded(level, w * channels, h);
    device.queue.writeTexture({ texture, mipLevel: m, origin: [0, 0, layer] }, p.bytes, { bytesPerRow: p.stride, rowsPerImage: h }, [w, h]);
    if (m === texture.mipLevelCount - 1) break;
    const nw = Math.max(w >> 1, 1);
    const nh = Math.max(h >> 1, 1);
    const next = new Uint8Array(nw * nh * channels);
    const dx = w > 1 ? channels : 0;
    const dy = h > 1 ? w * channels : 0;
    for (let y = 0; y < nh; y++) {
      for (let x = 0; x < nw; x++) {
        const from = y * (h > 1 ? 2 : 1) * w * channels + x * (w > 1 ? 2 : 1) * channels;
        const to = (y * nw + x) * channels;
        for (let c = 0; c < channels; c++) next[to + c] = (level[from + c]! + level[from + dx + c]! + level[from + dy + c]! + level[from + dx + dy + c]! + 2) >> 2;
      }
    }
    level = next;
    w = nw;
    h = nh;
  }
}

/** Halve an image of `channels` bytes a texel. */
export function halve(data: Uint8Array, size: number, channels: number): Uint8Array<ArrayBuffer> {
  const n = size >> 1;
  const out = new Uint8Array(n * n * channels);
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const k = (y * 2 * size + x * 2) * channels;
      for (let c = 0; c < channels; c++) out[(y * n + x) * channels + c] = (data[k + c]! + data[k + channels + c]! + data[k + size * channels + c]! + data[k + (size + 1) * channels + c]! + 2) >> 2;
    }
  }
  return out;
}

/** A picture's own numbers, as they are in its file. */
export const PLAIN: ImageBitmapOptions = { premultiplyAlpha: 'none', colorSpaceConversion: 'none' };

/** A picture from a file at the size asked for. */
export async function pictureAt(url: string, width: number, height: number): Promise<ImageBitmap> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return createImageBitmap(await res.blob(), { ...PLAIN, resizeWidth: width, resizeHeight: height, resizeQuality: 'medium' });
}

/** The texels of a picture, which is closed. */
export function texelsOf(picture: ImageBitmap): Uint8ClampedArray {
  const canvas = new OffscreenCanvas(picture.width, picture.height);
  const g = canvas.getContext('2d', { willReadFrequently: true });
  if (!g) throw new Error('no 2D canvas to read a picture with');
  g.drawImage(picture, 0, 0);
  picture.close();
  return g.getImageData(0, 0, canvas.width, canvas.height).data;
}

/** Makes the mip levels of colour layers with the one pipeline there is for it; layers written before it exists wait. */
export class MipMaker {
  private readonly waiting: { texture: GPUTexture; layer: number }[] = [];

  constructor(
    private readonly device: GPUDevice,
    private readonly layout: GPUBindGroupLayout,
    private readonly sampler: GPUSampler,
    private readonly pipeline: () => GPURenderPipeline | undefined,
  ) {}

  ask(texture: GPUTexture, layer: number): void {
    this.waiting.push({ texture, layer });
  }

  /** Layers whose mip levels are still to be made: a layer is shown when this has passed it. */
  get idle(): boolean {
    return this.waiting.length === 0;
  }

  encode(encoder: GPUCommandEncoder): boolean {
    const pipeline = this.pipeline();
    if (!pipeline || this.waiting.length === 0) return false;
    const groups = new Map<GPUTexture, GPUBindGroup[]>();
    for (const { texture, layer } of this.waiting) {
      let levels = groups.get(texture);
      if (!levels) {
        levels = Array.from({ length: texture.mipLevelCount - 1 }, (_, m) =>
          this.device.createBindGroup({
            layout: this.layout,
            entries: [
              { binding: 0, resource: texture.createView({ dimension: '2d-array', baseMipLevel: m, mipLevelCount: 1 }) },
              { binding: 1, resource: this.sampler },
            ],
          }),
        );
        groups.set(texture, levels);
      }
      levels.forEach((group, m) => {
        const view = texture.createView({ dimension: '2d', baseMipLevel: m + 1, mipLevelCount: 1, baseArrayLayer: layer, arrayLayerCount: 1 });
        const pass = encoder.beginRenderPass({ label: 'lite.mip', colorAttachments: [{ view, loadOp: 'clear', storeOp: 'store' }] });
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, group);
        pass.draw(3, 1, 0, layer);
        pass.end();
      });
    }
    this.waiting.length = 0;
    return true;
  }
}

/** Size of a layer of the material maps, px, and how many the two arrays hold. */
export const MAP_SIZE = 256;
const COLOUR_LAYERS = 28;
const RELIEF_LAYERS = 32;
const LEVELS = Math.log2(MAP_SIZE) + 1;
/** Files read at once: a craft's maps arrive behind its shape, never in front of the ground's tiles. */
const READS = 3;

type Layer = { index: number; ready: boolean; seen: Promise<void> };

const colourKey = (file: string): string => `c:${file}`;
const reliefKey = (normal: string | undefined, orm: string | undefined): string => `r:${normal ?? ''}|${orm ?? ''}`;

/** The maps of the materials: a colour array, and an array of normal (r, g), roughness (b) and occlusion (a). */
export class MaterialMaps {
  readonly colour: GPUTexture;
  readonly relief: GPUTexture;
  /** Counts the maps that came in: the material table is written again when it moved. */
  version = 0;
  private readonly layers = new Map<string, Layer | null>();
  private readonly used = { colour: 0, relief: 0 };
  private readonly coarse = new Map<string, string>();
  private readonly queue: (() => Promise<void>)[] = [];
  private running = 0;
  private asked = 0;
  private done = 0;
  private full = false;

  constructor(
    memory: LiteMemory,
    private readonly mips: MipMaker,
    private readonly assetsUrl: string,
    private readonly report: (message: string) => void,
  ) {
    const usage = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT;
    this.device = memory.device;
    this.colour = memory.texture('maps.colour', { size: [MAP_SIZE, MAP_SIZE, COLOUR_LAYERS], format: 'rgba8unorm-srgb', mipLevelCount: LEVELS, usage });
    this.relief = memory.texture('maps.relief', { size: [MAP_SIZE, MAP_SIZE, RELIEF_LAYERS], format: 'rgba8unorm', mipLevelCount: LEVELS, usage: usage & ~GPUTextureUsage.RENDER_ATTACHMENT });
  }

  private readonly device: GPUDevice;

  /** The reduced copy of a map: the one this renderer reads. */
  register(file: string, coarse: string): void {
    this.coarse.set(file, coarse);
  }

  get pending(): number {
    return this.asked - this.done;
  }

  get total(): number {
    return this.asked;
  }

  /** The layer of a colour map: -1 until it is in. The first question asks for the file. */
  colourLayer(file: string | undefined): number {
    if (!file) return -1;
    return this.layer(colourKey(file), 'colour', COLOUR_LAYERS, async (index) => {
      const picture = await pictureAt(this.url(file), MAP_SIZE, MAP_SIZE);
      this.device.queue.copyExternalImageToTexture({ source: picture }, { texture: this.colour, origin: [0, 0, index] }, [MAP_SIZE, MAP_SIZE]);
      picture.close();
      this.mips.ask(this.colour, index);
    });
  }

  reliefLayer(normal: string | undefined, orm: string | undefined): number {
    if (!normal && !orm) return -1;
    return this.layer(reliefKey(normal, orm), 'relief', RELIEF_LAYERS, async (index) => {
      const [n, o] = await Promise.all([normal, orm].map(async (f) => (f ? texelsOf(await pictureAt(this.url(f), MAP_SIZE, MAP_SIZE)) : null)));
      const out = new Uint8Array(MAP_SIZE * MAP_SIZE * 4);
      for (let i = 0; i < out.length; i += 4) {
        out[i] = n ? n[i]! : 128;
        out[i + 1] = n ? n[i + 1]! : 128;
        out[i + 2] = o ? o[i + 1]! : 255;
        out[i + 3] = o ? o[i]! : 255;
      }
      writeWithMips(this.device, this.relief, index, out, MAP_SIZE, MAP_SIZE, 4);
    });
  }

  /** Ask for the maps of a material: resolves when each is in, or cannot be had. */
  async seen(maps: PbrMaterialDef['textures']): Promise<void> {
    this.colourLayer(maps?.baseColor);
    this.reliefLayer(maps?.normal, maps?.orm);
    await this.layers.get(colourKey(maps?.baseColor ?? ''))?.seen;
    await this.layers.get(reliefKey(maps?.normal, maps?.orm))?.seen;
  }

  private url(file: string): string {
    const f = this.coarse.get(file) ?? file;
    return /^(https?:|data:|blob:|\/)/.test(f) ? f : `${this.assetsUrl}/${f}`;
  }

  private layer(key: string, array: 'colour' | 'relief', capacity: number, load: (index: number) => Promise<void>): number {
    const known = this.layers.get(key);
    if (known !== undefined) return known?.ready ? known.index : -1;
    if (this.used[array] >= capacity) {
      if (!this.full) this.report(`lite renderer: no layer is left for ${key} (${capacity} ${array} maps)`);
      this.full = true;
      this.layers.set(key, null);
      return -1;
    }
    let said = (): void => {};
    const layer: Layer = { index: this.used[array]++, ready: false, seen: new Promise((resolve) => (said = resolve)) };
    this.layers.set(key, layer);
    this.asked++;
    this.queue.push(async () => {
      try {
        await load(layer.index);
        layer.ready = true;
        this.version++;
      } catch (e) {
        this.report(`lite renderer: ${e instanceof Error ? e.message : String(e)}`);
      }
      this.done++;
      said();
    });
    this.next();
    return -1;
  }

  private next(): void {
    while (this.running < READS && this.queue.length > 0) {
      const job = this.queue.shift()!;
      this.running++;
      void job().finally(() => {
        this.running--;
        this.next();
      });
    }
  }
}

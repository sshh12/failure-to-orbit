/**
 * Material textures: webp/png URLs and procedural textures registered by id, uploaded with full mip chains.
 * A material holds a TextureRef; until an image has loaded the ref points at a neutral 1x1 texture and its
 * `version` changes when the real one arrives (the mesh system then rebuilds the material bind group).
 *
 * A URL that has a REDUCED COPY registered (`registerCoarse`: a smaller file made from the same bake) is shown
 * in two steps: the reduced copy first, the full map in its place when it is in (`version` changes at each).
 * The order on the link, the decoding and the spreading of the writes over the frames under a budget of bytes
 * are textureLoads.ts; `uploadFrame()` is the renderer's call, once per frame at its beginning. A map's texture
 * and its view are made when its decode has ended (outside a frame); nothing is written to it between frames:
 * its level 0 in bands, then its mip chain a level a frame, and it is shown when every level is whole.
 */
import { createSolidTexture, createTextureChecked, mipCount, MipGenerator } from '../util/gpu';
import { DEFAULT_UPLOAD_BUDGET_MS, TEXTURE_UPLOAD_BYTES_PER_FRAME, TextureLoads, type TextureUploadFrame, type TextureUploadStats } from './textureLoads';

/** A map's texture with the view it is shown by (made together, when the decode has ended). */
interface MapTexture {
  texture: GPUTexture;
  view: GPUTextureView;
}

export interface ProceduralTexture {
  width: number;
  height: number;
  /** rgba8, row 0 = v 0. */
  data: Uint8Array<ArrayBuffer>;
}

export interface TextureRef {
  view: GPUTextureView;
  version: number;
  /** Something of the image is shown (its reduced copy first), or it cannot be had; absent where nothing is waited for. */
  seen?: Promise<void>;
  /** Somebody waits for it from now on. Only where nobody did (`resolve`). */
  wanted?(): void;
  /** The texture `view` is of once an image is shown (a reduced copy, then the full map), for test readbacks; absent while the neutral texture stands in. */
  texture?: GPUTexture;
}

export type TextureRole = 'baseColor' | 'normal' | 'orm' | 'emissive';

export class TextureManager {
  private readonly procedural = new Map<string, ProceduralTexture>();
  private readonly cache = new Map<string, TextureRef>();
  /** The reduced copy of a texture, by the id or URL materials name it with. */
  private readonly coarse = new Map<string, string>();
  /** A texture with a reduced copy is shown from the copy first (`setCoarseFirst`). */
  private coarseFirst = true;
  private readonly defaults: Record<TextureRole, GPUTextureView>;
  private readonly mips: MipGenerator;
  /** The mip pipelines of the textures' two formats exist (they are created ahead: `uploadFrame` waits for them). */
  private mipsIn = false;
  private readonly loads: TextureLoads<Blob, ImageBitmap, MapTexture>;

  constructor(
    private readonly device: GPUDevice,
    private readonly assetsUrl: string,
    private readonly reportError: (m: string) => void,
    mips?: MipGenerator,
  ) {
    this.mips = mips ?? new MipGenerator(device);
    this.defaults = {
      baseColor: createSolidTexture(device, 'mesh.white', 'rgba8unorm-srgb', [1, 1, 1, 1]).createView(),
      normal: createSolidTexture(device, 'mesh.flatNormal', 'rgba8unorm', [0.5, 0.5, 1, 1]).createView(),
      // AO 1, roughness x1, metallic x1.
      orm: createSolidTexture(device, 'mesh.orm', 'rgba8unorm', [1, 1, 1, 1]).createView(),
      emissive: createSolidTexture(device, 'mesh.emissiveWhite', 'rgba8unorm-srgb', [1, 1, 1, 1]).createView(),
    };
    this.loads = new TextureLoads<Blob, ImageBitmap, MapTexture>(
      {
        fetch: async (url) => {
          const res = await fetch(url);
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return res.blob();
        },
        decode: async (blob) => {
          const image = await createImageBitmap(blob, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
          return { image, width: image.width, height: image.height };
        },
        label: (url) => `mesh.tex.${url}`,
        // (In the decode's turn, not in a frame: the frames that follow only write.)
        create: (url, width, height, srgb) => {
          const texture = this.create(url, width, height, srgb);
          return { texture, view: texture.createView() };
        },
        // A BAND OF ROWS: the same call the store has always made for the whole image, with an origin in the
        // source and in the texture. What a texture holds at rest must be what it always held, to the byte of
        // every mip level, and it is: a band, written so, is the whole copy's bytes, for
        // files of every kind, and all seventy library textures at rest are the old way's at every level.
        write: (t, image, width, row, rows) => {
          device.queue.copyExternalImageToTexture({ source: image, origin: [0, row] }, { texture: t.texture, origin: [0, row], premultipliedAlpha: false }, [width, rows]);
        },
        // A LEVEL A FRAME: the pass `generate` makes for that level (the same pipeline, sampler and draw).
        mip: (t, level) => this.mips.generateLevel(t.texture, level),
        release: (image) => image.close(),
        destroy: (t) => t.texture.destroy(),
        ready: () => this.mipsIn,
        now: () => performance.now(),
      },
      reportError,
    );
    // The mip pipelines of the two formats are created ahead, off the main thread: a mip level then creates
    // none in its frame (the writes wait for them).
    void Promise.all([this.mips.prepare('rgba8unorm'), this.mips.prepare('rgba8unorm-srgb')]).then(() => (this.mipsIn = true));
  }

  /** Register (or replace) a procedural texture; materials refer to it by `id` in PbrMaterialDef.textures. */
  registerProcedural(id: string, texture: ProceduralTexture): void {
    this.procedural.set(id, texture);
    for (const [key, ref] of this.cache) {
      if (key.endsWith(`|${id}`)) {
        ref.view = this.upload(id, texture, key.startsWith('srgb')).createView();
        ref.version++;
      }
    }
  }

  /**
   * Declare the reduced copy of a texture: `idOrUrl` as materials name it, `coarse` the smaller file (absolute,
   * or relative to the assets base). A texture resolved after this is shown from the reduced copy first.
   */
  registerCoarse(idOrUrl: string, coarse: string): void {
    this.coarse.set(idOrUrl, coarse);
  }

  /** Reduced copies first (the default), or the full maps alone: for a host that has them on hand (MeshSystem.setCoarseFirst). */
  setCoarseFirst(on: boolean): void {
    this.coarseFirst = on;
  }

  /** Textures asked for whose full map is not yet shown. */
  pendingLoads(): number {
    return this.loads.pending();
  }

  /** Texture loads started so far (those still outstanding are `pendingLoads`). */
  startedLoads(): number {
    return this.loads.started();
  }

  /** Textures asked for whose first stage (the reduced copy where there is one) is still on its way. */
  unseenLoads(): number {
    return this.loads.unseen();
  }

  /** Textures on their way that nobody waits for: in none of the counts above. */
  behindLoads(): number {
    return this.loads.behind();
  }

  /** Once per frame, at its beginning (the renderer): the frame's budget begins, and decoded images are written into their textures in pieces inside it. */
  uploadFrame(): void {
    this.loads.upload();
  }

  /** Bytes handed to the GPU a frame (default TEXTURE_UPLOAD_BYTES_PER_FRAME). */
  setUploadBytes(bytes: number): void {
    this.loads.setBudgetBytes(bytes);
  }

  /** The budget in its old unit: `ms` / DEFAULT_UPLOAD_BUDGET_MS times the default budget of bytes (2 -> the default, 8 -> four times it). */
  setUploadBudget(ms: number): void {
    this.loads.setBudgetBytes((TEXTURE_UPLOAD_BYTES_PER_FRAME * Math.max(0, ms)) / DEFAULT_UPLOAD_BUDGET_MS);
  }

  /** A feature's own write counted in this frame's budget (TextureLoads.take). */
  takeUploadBytes(bytes: number, label: string): boolean {
    return this.loads.take(bytes, label);
  }

  /** The frames that wrote since `sinceMs` of the page's clock (TextureLoads.writesSince). */
  writesSince(sinceMs: number): TextureUploadFrame[] {
    return this.loads.writesSince(sinceMs);
  }

  uploadStats(): TextureUploadStats {
    return { ...this.loads.stats };
  }

  /** Resolve a material texture: a registered procedural id, else a URL (absolute, or relative to the assets base). `behind`: nobody waits for it. */
  resolve(idOrUrl: string | undefined, role: TextureRole, behind = false): TextureRef {
    if (!idOrUrl) return { view: this.defaults[role], version: 0 };
    const srgb = role === 'baseColor' || role === 'emissive';
    const key = `${srgb ? 'srgb' : 'lin'}|${idOrUrl}`;
    const hit = this.cache.get(key);
    if (hit) {
      if (!behind) hit.wanted?.();
      return hit;
    }
    const ref: TextureRef = { view: this.defaults[role], version: 0 };
    this.cache.set(key, ref);
    const proc = this.procedural.get(idOrUrl);
    if (proc) {
      ref.view = this.upload(idOrUrl, proc, srgb).createView();
      ref.version++;
      return ref;
    }
    const coarse = this.coarseFirst ? this.coarse.get(idOrUrl) : undefined;
    const url = this.urlOf(idOrUrl);
    const show = (t: MapTexture): void => {
      ref.view = t.view;
      ref.texture = t.texture;
      ref.version++;
    };
    ref.seen = this.loads.request(url, coarse === undefined ? null : this.urlOf(coarse), srgb, show, behind);
    if (behind) ref.wanted = () => this.loads.wanted(url);
    return ref;
  }

  /**
   * The texture a material texture is shown from now (null: not asked for, or nothing of it is in yet), for
   * test readbacks: `srgb` as the role it is used in (base colour and emissive maps are sRGB).
   */
  textureOf(idOrUrl: string, srgb: boolean): GPUTexture | null {
    return this.cache.get(`${srgb ? 'srgb' : 'lin'}|${idOrUrl}`)?.texture ?? null;
  }

  private urlOf(idOrUrl: string): string {
    return /^(https?:)?\/|^data:|^blob:/.test(idOrUrl) ? idOrUrl : `${this.assetsUrl}/${idOrUrl}`;
  }

  private create(label: string, width: number, height: number, srgb: boolean): GPUTexture {
    return createTextureChecked(
      this.device,
      {
        label: `mesh.tex.${label}`,
        format: srgb ? 'rgba8unorm-srgb' : 'rgba8unorm',
        size: [width, height],
        mipLevelCount: mipCount(width, height),
        // (COPY_SRC: a check can read every level back.)
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC | GPUTextureUsage.RENDER_ATTACHMENT,
      },
      this.reportError,
    );
  }

  private upload(label: string, t: ProceduralTexture, srgb: boolean): GPUTexture {
    const tex = this.create(label, t.width, t.height, srgb);
    this.device.queue.writeTexture({ texture: tex }, t.data, { bytesPerRow: t.width * 4 }, [t.width, t.height]);
    this.mips.generate(tex);
    return tex;
  }
}

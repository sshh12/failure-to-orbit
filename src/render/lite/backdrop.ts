/**
 * What stands far behind the craft in the lite renderer: the stars, every body that is not drawn from tiles (a disc with its
 * map, a point when it is smaller than a few pixels), rings, and the map of the clouds. Each picture is asked for when the
 * body it belongs to is first in view, at a size a phone's screen can show.
 */
import type { BodyDef, DefLibrary } from '@/core/contracts/defs';
import type { BodyPose, FrameContext } from '@/core/contracts/render';
import type { TileManifest, TileSource } from '@/core/contracts/terrain';
import { mat3, v3 } from '@/core/math';
import { STAR_PIXELS } from './frame';
import type { LiteMemory } from './memory';
import { INSTANCE_BYTES, SPRITE_BYTES } from './pipelines';
import { pictureAt, PLAIN, texelsOf, writeWithMips } from './textures';

const MAP_WIDTH = 1024;
const COVER_WIDTH = 1024;
const RING_WIDTH = 1024;
/** Discs of one frame. */
const MAX_GLOBES = 16;
const MAX_POINTS = 64;
/** A disc of fewer pixels than this is a point of the light it sends; its map is not worth a request. */
const POINT_PIXELS = 1.6;
/** From this many pixels on a body with tiles is drawn from them. */
export const TILED_PIXELS = 40;

interface Picture {
  state: 'coming' | 'in' | 'failed';
  view: GPUTextureView | null;
}

/** The low-resolution picture of a whole body in its tile set. */
const wholePicture = (m: TileManifest): string | null => m.globals?.['albedoLowRes']?.path ?? null;

export class Backdrop {
  readonly stars: GPUBuffer;
  starCount = 0;
  readonly globes: GPUBuffer;
  readonly points: GPUBuffer;
  globeCount = 0;
  pointCount = 0;
  /** The cover of the clouds of the body whose air is drawn; null: none yet. */
  cover: GPUTextureView | null = null;
  private coverOf = '';
  private readonly pictures = new Map<string, Picture>();
  private readonly groups = new Map<string, GPUBindGroup>();
  private draws: { body: string; ring: boolean; row: number; far: number }[] = [];
  private readonly rows = new Float32Array((MAX_GLOBES * INSTANCE_BYTES) / 4);
  private readonly dots = new Float32Array((MAX_POINTS * SPRITE_BYTES) / 4);
  private waiting = 0;
  private gone = false;

  constructor(
    private readonly memory: LiteMemory,
    private readonly defs: DefLibrary,
    private readonly files: () => Promise<{ source: TileSource; manifest(tileset: string): Promise<TileManifest> }>,
    private readonly skyUrl: string,
    private readonly layout: GPUBindGroupLayout,
    private readonly white: GPUTextureView,
    private readonly report: (message: string) => void,
  ) {
    this.stars = memory.buffer('stars', 9000 * SPRITE_BYTES, GPUBufferUsage.VERTEX);
    this.globes = memory.buffer('globes', this.rows.byteLength, GPUBufferUsage.VERTEX);
    this.points = memory.buffer('points', this.dots.byteLength, GPUBufferUsage.VERTEX);
  }

  isIdle(): boolean {
    return this.waiting === 0;
  }

  dispose(): void {
    this.gone = true;
  }

  private ask(what: string, work: () => Promise<void>): void {
    this.waiting++;
    void work()
      .catch((e: unknown) => {
        if (!this.gone) this.report(`lite renderer: ${what}: ${e instanceof Error ? e.message : String(e)}`);
      })
      .finally(() => this.waiting--);
  }

  loadStars(): void {
    this.ask('the stars', async () => {
      const read = async (path: string): Promise<Response> => {
        const r = await fetch(`${this.skyUrl}/${path}`);
        if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
        return r;
      };
      const m = (await (await read('manifest.json')).json()) as { stars: { file: string; count: number; recordFloats: number } };
      const from = new Float32Array(await (await read(m.stars.file)).arrayBuffer());
      const n = Math.min(m.stars.count, Math.floor(this.stars.size / SPRITE_BYTES));
      const to = new Float32Array((n * SPRITE_BYTES) / 4);
      for (let i = 0; i < n; i++) {
        const a = i * m.stars.recordFloats;
        to.set([from[a]!, from[a + 1]!, from[a + 2]!, STAR_PIXELS, from[a + 4]!, from[a + 5]!, from[a + 6]!, from[a + 3]!], i * 12);
      }
      if (this.gone) return;
      this.memory.device.queue.writeBuffer(this.stars, 0, to);
      this.starCount = n;
    });
  }

  /** The cloud map of the body with air; loaded once a body, the one before it let go. */
  private askCover(def: BodyDef): void {
    const clouds = def.render.clouds;
    if (!clouds || !def.terrain || this.coverOf === def.id) return;
    this.coverOf = def.id;
    this.cover = null;
    const { tileset } = def.terrain;
    this.ask(`the clouds of ${def.id}`, async () => {
      const files = await this.files();
      const manifest = await files.manifest(tileset);
      const map = manifest.globals?.[`${clouds.coverageMap}Coarse`] ?? manifest.globals?.[clouds.coverageMap];
      if (!map) return;
      const bytes = await files.source.file(tileset, map.path);
      const picture = await createImageBitmap(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: `image/${map.format}` }), { ...PLAIN, resizeWidth: COVER_WIDTH, resizeHeight: COVER_WIDTH / 2, resizeQuality: 'medium' });
      const rgba = texelsOf(picture);
      if (this.gone || this.coverOf !== def.id) return;
      const one = new Uint8Array(rgba.length / 4);
      for (let i = 0; i < one.length; i++) one[i] = rgba[i * 4]!;
      const texture = this.memory.texture('cover', { size: [COVER_WIDTH, COVER_WIDTH / 2], format: 'r8unorm', mipLevelCount: 9, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
      writeWithMips(this.memory.device, texture, 0, one, COVER_WIDTH, COVER_WIDTH / 2, 1);
      this.cover = texture.createView();
    });
  }

  /** The picture of a whole body: of its tile set, or of its descriptor among the definitions. */
  private askMap(def: BodyDef): Picture {
    let p = this.pictures.get(def.id);
    if (p) return p;
    p = { state: 'coming', view: null };
    this.pictures.set(def.id, p);
    const picture = p;
    this.ask(`the map of ${def.id}`, async () => {
      try {
        const deck = def.render.deck;
        const [w, h] = [MAP_WIDTH, MAP_WIDTH / 2];
        let map: ImageBitmap | null = null;
        if (deck) map = await pictureAt(`/defs/render/${(await this.described(deck.maps, deck.map)).path}`, w, h);
        else if (def.terrain) {
          const files = await this.files();
          const path = wholePicture(await files.manifest(def.terrain.tileset));
          if (path) {
            const bytes = await files.source.file(def.terrain.tileset, path);
            map = await createImageBitmap(new Blob([bytes as Uint8Array<ArrayBuffer>]), { ...PLAIN, resizeWidth: w, resizeHeight: h, resizeQuality: 'medium' });
          }
        }
        if (!map || this.gone) {
          map?.close();
          return;
        }
        picture.view = await this.colour(`map.${def.id}`, map);
      } finally {
        picture.state = picture.view ? 'in' : 'failed';
      }
    });
    return p;
  }

  private askRing(def: BodyDef): Picture {
    const key = `${def.id}.rings`;
    let p = this.pictures.get(key);
    if (p) return p;
    p = { state: 'coming', view: null };
    this.pictures.set(key, p);
    const picture = p;
    this.ask(`the rings of ${def.id}`, async () => {
      try {
        const rings = def.render.rings!;
        const strip = await pictureAt(`/defs/render/${(await this.described(rings.maps, rings.map)).path}`, RING_WIDTH, 1);
        if (this.gone) return strip.close();
        const texture = this.memory.texture(`map.${key}`, { size: [RING_WIDTH, 1], format: 'rgba8unorm-srgb', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT });
        this.memory.device.queue.copyExternalImageToTexture({ source: strip }, { texture, premultipliedAlpha: false }, [RING_WIDTH, 1]);
        strip.close();
        picture.view = texture.createView();
      } finally {
        picture.state = picture.view ? 'in' : 'failed';
      }
    });
    return p;
  }

  private readonly descriptors = new Map<string, Promise<{ maps: Record<string, { path: string }> }>>();
  private async described(file: string, key: string): Promise<{ path: string }> {
    let d = this.descriptors.get(file);
    if (!d) {
      d = fetch(`/defs/render/${file}`).then((r) => {
        if (!r.ok) throw new Error(`render/${file}: HTTP ${r.status}`);
        return r.json() as Promise<{ maps: Record<string, { path: string }> }>;
      });
      this.descriptors.set(file, d);
    }
    const m = (await d).maps[key];
    if (!m) throw new Error(`render/${file} has no map "${key}"`);
    return m;
  }

  /**
   * A picture with its mip levels, brought to size by the browser: the pipeline that makes them for layers reads arrays, and in
   * compatibility mode a texture is read as an array or as a picture, never as both.
   */
  private async colour(name: string, picture: ImageBitmap): Promise<GPUTextureView | null> {
    const { device } = this.memory;
    const { width, height } = picture;
    const smaller = Array.from({ length: Math.log2(height) }, (_, m) => createImageBitmap(picture, { ...PLAIN, resizeWidth: width >> (m + 1), resizeHeight: height >> (m + 1), resizeQuality: 'medium' }));
    const levels = [picture, ...(await Promise.all(smaller))];
    let view: GPUTextureView | null = null;
    if (!this.gone) {
      const texture = this.memory.texture(name, { size: [width, height], format: 'rgba8unorm-srgb', mipLevelCount: levels.length, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT });
      levels.forEach((source, mipLevel) => device.queue.copyExternalImageToTexture({ source }, { texture, mipLevel }, [source.width, source.height]));
      view = texture.createView();
    }
    for (const level of levels) level.close();
    return view;
  }

  private groupOf(id: string): GPUBindGroup {
    const map = this.pictures.get(id)?.view ?? null;
    const ring = this.pictures.get(`${id}.rings`)?.view ?? null;
    const key = `${id}|${map ? 1 : 0}${ring ? 1 : 0}`;
    let g = this.groups.get(key);
    if (!g) {
      g = this.memory.device.createBindGroup({ label: `lite.globe.${key}`, layout: this.layout, entries: [{ binding: 0, resource: map ?? this.white }, { binding: 1, resource: ring ?? this.white }] });
      this.groups.set(key, g);
    }
    return g;
  }

  /** Which bodies are discs and which are points. `tiled`: the ground of the body is drawn from its tiles this frame. */
  prepare(frame: FrameContext, scale: number, airBody: BodyDef | null, tiled: (id: string) => boolean): void {
    if (airBody) this.askCover(airBody);
    this.draws = [];
    this.pointCount = 0;
    let row = 0;
    for (const b of frame.snapshot.bodies) {
      const def = this.defs.bodies[b.id];
      if (!def || b.id === frame.snapshot.starId) continue;
      const pose = frame.bodyPose(b.id);
      const d = v3.len(pose.centerRelCam);
      const pixels = (def.radius / d) * scale;
      const ring = def.rings?.[0];
      const lit = [0, 1, 2].map((i) => def.render.meanColor[i]!);
      if (pixels < POINT_PIXELS) {
        if (this.pointCount < MAX_POINTS) this.point(frame, pose, def, d, lit);
        continue;
      }
      if (row >= MAX_GLOBES - 1) continue;
      const rings = ring && def.render.rings ? this.askRing(def) : null;
      if (!tiled(b.id)) {
        const map = this.askMap(def);
        const plain = !map.view;
        // Without its picture a body is a ball of its mean colour.
        const tint = plain ? lit : [1, 1, 1];
        this.place(row, def, pose, tint, 0, ring ? ring.innerRadius : 0, ring && rings?.view ? ring.outerRadius : 0);
        this.draws.push({ body: b.id, ring: false, row: row++, far: d });
      }
      if (ring && rings?.view) {
        this.place(row, def, pose, [1, 1, 1], 1, ring.innerRadius, ring.outerRadius);
        this.draws.push({ body: b.id, ring: true, row: row++, far: d });
      }
    }
    this.draws.sort((a, b) => b.far - a.far || Number(a.ring) - Number(b.ring));
    this.globeCount = this.draws.length;
    const { queue } = this.memory.device;
    if (row > 0) queue.writeBuffer(this.globes, 0, this.rows, 0, (row * INSTANCE_BYTES) / 4);
    if (this.pointCount > 0) queue.writeBuffer(this.points, 0, this.dots, 0, (this.pointCount * SPRITE_BYTES) / 4);
  }

  private point(frame: FrameContext, pose: BodyPose, def: BodyDef, d: number, tone: number[]): void {
    const dir = v3.scale(pose.centerRelCam, 1 / d);
    const phase = Math.acos(Math.min(1, Math.max(-1, -v3.dot(dir, pose.sunDir))));
    const share = (Math.sin(phase) + (Math.PI - phase) * Math.cos(phase)) / Math.PI;
    const star = frame.snapshot.bodies.find((b) => b.id === frame.snapshot.starId);
    const body = frame.snapshot.bodies.find((b) => b.id === def.id)!;
    // The star's light at the body: that at the eye by the square of the distances.
    const near = star ? (v3.dist(star.rRoot, frame.camera.positionRoot) / Math.max(v3.dist(star.rRoot, body.rRoot), 1)) ** 2 : 1;
    const top = Math.max(...tone, 1e-4);
    const lux = frame.sun.illuminance * near * (2 / 3) * top * share * (def.radius / d) ** 2;
    this.dots.set([dir.x, dir.y, dir.z, STAR_PIXELS, tone[0]! / top, tone[1]! / top, tone[2]! / top, lux, 0, 0, 0, 0], (this.pointCount++ * SPRITE_BYTES) / 4);
  }

  private place(row: number, def: BodyDef, pose: BodyPose, tint: number[], kind: number, inner: number, outer: number): void {
    const m = mat3.fromQuat(pose.qFixedToRoot);
    const R = def.shape ? def.shape.equatorialRadius : def.radius;
    const polar = def.shape ? def.shape.polarRadius : def.radius;
    const e = pose.cameraFixed;
    this.rows.set([m[0]!, m[3]!, m[6]!, e.x / R, m[1]!, m[4]!, m[7]!, e.y / R, m[2]!, m[5]!, m[8]!, e.z / R, R, polar, kind, outer, tint[0]!, tint[1]!, tint[2]!, inner / R], (row * INSTANCE_BYTES) / 4);
  }

  drawGlobes(pass: GPURenderPassEncoder): void {
    pass.setVertexBuffer(0, this.globes);
    for (const d of this.draws) {
      pass.setBindGroup(1, this.groupOf(d.body));
      pass.draw(4, 1, 0, d.row);
    }
  }
}

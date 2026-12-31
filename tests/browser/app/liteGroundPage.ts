/** The ground of the lite renderer on a page's canvas, over the terrain the game has: single looks, and journeys in real time. */
import { definitionsAhead } from '@/app/defsAhead';
import { resolveDelivery } from '@/app/delivery';
import type { CameraState } from '@/core/contracts/render';
import type { BodySnapshot, SimSnapshot } from '@/core/contracts/sim';
import { loadDefs } from '@/core/defs/loader';
import { acquireGpu } from '@/core/gpu/device';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { createLiteRenderer } from '@/render/lite';
import { createBodySystem } from '@/sim/bodies';
import { createTerrainProvider } from '@/terrain';
import { bodyStrips, segmentEnds } from '@/terrain/earthworks';
import { createTileSource } from '@/terrain/tileSource';
import { sceneOf } from '../../render/liteScenes';

export interface Journey {
  frames: number;
  /** Places of the picture that have to be ground, looked at along the way, and how many showed none. */
  looks: number;
  holes: number;
  /** Where the first of them were: metres on the way, column and row of the picture in hundredths. */
  first: [number, number, number][];
  /** Of the time, the part a worker had something to do or to fetch. */
  busy: number;
  /** Script of a frame, milliseconds: half of all frames, one in twenty, the longest. */
  script: [number, number, number];
  most: { draws: number; triangles: number };
}

const FOV = 0.95;

export async function open(): Promise<{
  said: string[];
  /** From `high` metres over a place `from` metres back from the shore, or the body's landing place, to `ahead` metres on. */
  look(where: 'shore' | 'pad' | 'landing', high: number, ahead: number, from?: number): Promise<void>;
  /** Along the longest road there is at `speed` m/s, `high` metres over the ground. */
  travel(speed: number, metres: number, high: number): Promise<Journey>;
}> {
  const said: string[] = [];
  const busy = new Map<Worker, { jobs: number; since: number; sum: number }>();
  const Plain = globalThis.Worker;
  globalThis.Worker = class extends Plain {
    constructor(url: string | URL, o?: WorkerOptions) {
      super(url, o);
      if (!o?.name?.startsWith('lite-ground')) return;
      busy.set(this, { jobs: 0, since: 0, sum: 0 });
      this.addEventListener('message', (e: MessageEvent<{ type: string }>) => {
        const b = busy.get(this)!;
        if ((e.data.type === 'tile' || e.data.type === 'error') && --b.jobs === 0) b.sum += performance.now() - b.since;
      });
    }
    override postMessage(m: unknown, t?: unknown): void {
      const b = busy.get(this);
      if (b && (m as { type: string }).type === 'tile' && b.jobs++ === 0) b.since = performance.now();
      super.postMessage(m, t as Transferable[]);
    }
  };
  const frame = (): Promise<number> => new Promise((resolve) => requestAnimationFrame(resolve));
  document.body.innerHTML = '<canvas style="position:fixed;inset:0;width:100vw;height:100vh"></canvas>';
  const canvas = document.querySelector('canvas')!;
  const [width, height] = [Math.round(canvas.clientWidth * devicePixelRatio), Math.round(canvas.clientHeight * devicePixelRatio)];
  Object.assign(canvas, { width, height });
  const defs = await loadDefs(definitionsAhead('/defs'));
  const delivery = await resolveDelivery({ fetch: window.fetch.bind(window), pageUrl: location.href, askEndpoints: false });
  const gpu = await acquireGpu({ want: 'lite', onError: (m) => said.push(m) });
  const r = await createLiteRenderer(canvas, gpu, defs, { onError: (m) => said.push(m), tileSource: delivery.spec, makeSource: createTileSource, readerReady: delivery.begin() });
  await r.warm();
  r.resize(width, height);
  const terrain = await createTerrainProvider(defs, createTileSource(delivery.spec), { preload: [] });

  const pad = sceneOf(defs, 'pad');
  const moon = sceneOf(defs, 'moon');
  const siteBody = pad.snapshot.vessels[0]!.bodyId;
  const system = createBodySystem(defs);
  const snapshotAt = (base: SimSnapshot, bodyId: string, ut: number): SimSnapshot => {
    const bodies = system.buildBodySnapshots(ut);
    const at = bodies.find((b) => b.id === bodyId)!;
    return { ...base, ut, vessels: [], bodies: bodies.map((b): BodySnapshot => ({ ...b, rRoot: v3.sub(b.rRoot, at.rRoot), vRoot: v3.sub(b.vRoot, at.vRoot) })) };
  };
  /** An eye at a body-fixed place that looks at another. */
  const cameraAt = (base: CameraState, body: BodySnapshot, eye: Vec3, to: Vec3): CameraState => {
    const up = v3.normalize(eye);
    const ahead = v3.normalize(v3.sub(to, eye));
    const right = v3.normalize(v3.cross(ahead, up));
    return { ...base, positionRoot: quat.rotate(body.qFixedToRoot, eye), qViewToRoot: quat.mul(body.qFixedToRoot, quat.fromBasis(right, v3.cross(right, ahead), v3.neg(ahead))), fovY: FOV };
  };
  const seaOf = (id: string): number => defs.bodies[id]!.ocean?.seaLevel ?? -Infinity;
  const surface = (id: string, dir: Vec3): number => Math.max(terrain.heightAt(id, dir), seaOf(id));
  const over = (id: string, dir: Vec3, high: number): Vec3 => v3.scale(dir, defs.bodies[id]!.radius + surface(id, dir) + high);
  const towards = (dir: Vec3, way: Vec3, angle: number): Vec3 => v3.normalize(v3.addScaled(dir, v3.normalize(v3.addScaled(way, dir, -v3.dot(way, dir))), Math.tan(angle)));

  const placeOf = (where: 'shore' | 'pad' | 'landing'): { id: string; dir: Vec3 } => {
    const scene = where === 'landing' ? moon : pad;
    const v = scene.snapshot.vessels[0]!;
    const body = scene.snapshot.bodies.find((b) => b.id === v.bodyId)!;
    return { id: v.bodyId, dir: v3.normalize(quat.rotateInv(body.qFixedToRoot, v3.sub(v.rRoot, body.rRoot))) };
  };

  return {
    said,
    async look(where, high, ahead, from = 0) {
      const base = where === 'landing' ? moon : pad;
      let { id, dir } = placeOf(where);
      const { radius } = defs.bodies[id]!;
      await terrain.loadBody(id, 'look');
      await terrain.loadDisc(id, dir, 12_000, 'look');
      const north = { x: 0, y: 0, z: 1 };
      const east = v3.normalize(v3.cross(north, dir));
      let way = v3.normalize(v3.add(east, v3.cross(dir, east)));
      if (where === 'shore') {
        // The nearest sea round the place: the middle of the first ring with some of it.
        for (let d = 50, found = false; d < 12_000 && !found; d += 50) {
          for (let k = 0; k < 64 && !found; k++) {
            const w = v3.addScaled(v3.scale(east, Math.cos((k / 32) * Math.PI)), v3.cross(dir, east), Math.sin((k / 32) * Math.PI));
            const at = towards(dir, w, d / radius);
            if (terrain.heightAt(id, at) > seaOf(id)) continue;
            [found, way, dir] = [true, w, towards(at, v3.neg(w), from / radius)];
          }
        }
      }
      const eye = over(id, dir, high);
      const to = over(id, towards(dir, way, ahead / radius), 0);
      const snapshot = snapshotAt(base.snapshot, id, base.snapshot.ut);
      const camera = cameraAt(base.camera, snapshot.bodies.find((b) => b.id === id)!, eye, to);
      for (let calm = 0, i = 0; calm < 40 && i < 3000; i++) {
        await frame();
        r.render(snapshot, camera, [], 1 / 60);
        calm = r.isIdle() ? calm + 1 : 0;
      }
    },
    async travel(speed, metres, high) {
      const id = siteBody;
      const body = defs.bodies[id]!;
      await terrain.loadBody(id, 'travel');
      const strip = bodyStrips(body, Object.values(defs.sites)).filter((s) => s.half > 1 && s.half < 8).sort((a, b) => b.length - a.length)[0]!;
      const { origin, east, north } = strip.frame;
      const points: [number, number][] = [];
      for (let i = 0; i < strip.count; i++) {
        const [ax, ay, bx, by] = segmentEnds(strip, i);
        if (i === 0) points.push([ax, ay]);
        points.push([bx, by]);
      }
      const at = (d: number): Vec3 => {
        const out = Math.floor(d / strip.length) % 2 === 0;
        let x = out ? d % strip.length : strip.length - (d % strip.length);
        let i = 0;
        const long = (k: number): number => Math.hypot(points[k + 1]![0] - points[k]![0], points[k + 1]![1] - points[k]![1]);
        while (i < points.length - 2 && x > long(i)) x -= long(i++);
        const t = x / long(i);
        const [e, n] = [points[i]![0] + (points[i + 1]![0] - points[i]![0]) * t, points[i]![1] + (points[i + 1]![1] - points[i]![1]) * t];
        return v3.normalize(v3.addScaled(v3.addScaled(v3.scale(origin, Math.sqrt(body.radius ** 2 - e * e - n * n)), east, e), north, n));
      };

      // Where nothing was drawn the picture is magenta: no ground, no sea and no haze is.
      const { device } = r.context;
      const { made } = r.pipelines;
      const kept = { ...made };
      const code = '@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f { return vec4f(f32(i & 1u) * 4.0 - 1.0, f32(i >> 1u) * 4.0 - 1.0, 0.0, 1.0); } @fragment fn fs() -> @location(0) vec4f { return vec4f(1.0, 0.0, 1.0, 1.0); }';
      const module = device.createShaderModule({ code });
      const format: GPUTextureFormat = device.features.has('rg11b10ufloat-renderable') ? 'rg11b10ufloat' : 'rgb10a2unorm';
      made.sky = device.createRenderPipeline({ layout: device.createPipelineLayout({ bindGroupLayouts: [] }), vertex: { module }, fragment: { module, targets: [{ format }] }, multisample: { count: 4 }, depthStencil: { format: 'depth32float', depthWriteEnabled: false, depthCompare: 'greater-equal' } });
      delete made.clouds;
      const small = new OffscreenCanvas(480, 220);
      const g = small.getContext('2d', { willReadFrequently: true })!;

      const out: Journey = { frames: 0, looks: 0, holes: 0, first: [], busy: 0, script: [0, 0, 0], most: { draws: 0, triangles: 0 } };
      const times: number[] = [];
      let eyeHeight = NaN;
      const step = async (d: number, ut: number, dt: number, seeing: boolean): Promise<void> => {
        const here = at(d);
        const ground = surface(id, here);
        // (High over the ground one does not follow its every rise.)
        eyeHeight = Number.isNaN(eyeHeight) || high < 20 ? ground : eyeHeight + (ground - eyeHeight) * Math.min(1, dt);
        const eye = v3.scale(here, body.radius + Math.max(eyeHeight, ground - high / 2) + high);
        const to = v3.scale(at(d + Math.max(30, 2 * high)), body.radius + eyeHeight);
        const snapshot = snapshotAt(pad.snapshot, id, ut);
        const camera = cameraAt(pad.camera, snapshot.bodies.find((b) => b.id === id)!, eye, to);
        const t = performance.now();
        r.render(snapshot, camera, [], dt);
        times.push(performance.now() - t);
        out.most.draws = Math.max(out.most.draws, r.meshes.draws);
        out.most.triangles = Math.max(out.most.triangles, r.meshes.triangles);
        if (!seeing) return;
        g.drawImage(canvas, 0, 0, small.width, small.height);
        const px = g.getImageData(0, 0, small.width, small.height).data;
        const ahead = v3.normalize(v3.sub(to, eye));
        const right = v3.normalize(v3.cross(ahead, eye));
        const up = v3.cross(right, ahead);
        const tan = Math.tan(FOV / 2);
        const low = body.radius + (body.ocean ? body.ocean.seaLevel - 20 : body.terrain!.minElevation);
        for (let y = 0; y < small.height; y++) {
          for (let x = 0; x < small.width; x++) {
            // (A row's upper neighbour has to be ground as well: at the horizon the two run into each other.)
            const ray = v3.normalize(v3.addScaled(v3.addScaled(ahead, right, (((x + 0.5) / small.width) * 2 - 1) * tan * (width / height)), up, (1 - ((y - 1) / small.height) * 2) * tan));
            const b = v3.dot(ray, eye);
            if (b >= 0 || b * b - v3.lenSq(eye) + low * low <= 0) continue;
            const k = (y * small.width + x) * 4;
            out.looks++;
            if (px[k]! > 60 && px[k + 2]! > 60 && px[k + 1]! < 0.6 * Math.min(px[k]!, px[k + 2]!)) {
              out.holes++;
              if (out.first.length < 20) out.first.push([Math.round(d), Math.round(((x + 0.5) / small.width) * 100), Math.round(((y + 0.5) / small.height) * 100)]);
            }
          }
        }
      };
      let disc = -Infinity;
      const loaded = async (d: number): Promise<void> => {
        if (Math.abs(d - disc) < 1000) return;
        disc = d;
        await terrain.loadDisc(id, at(d), 2500, 'travel');
      };
      await loaded(0);
      for (let calm = 0, i = 0; calm < 40 && i < 3000; i++) {
        await frame();
        await step(0, pad.snapshot.ut, 1 / 60, false);
        calm = r.isIdle() ? calm + 1 : 0;
      }
      times.length = 0;
      for (const b of busy.values()) b.sum = 0;
      const start = performance.now();
      for (let was = start, d = 0; d < metres; ) {
        await loaded(d);
        await frame();
        const now = performance.now();
        const dt = Math.min((now - was) / 1000, 0.1);
        was = now;
        d += speed * dt;
        out.frames++;
        await step(d, pad.snapshot.ut + (now - start) / 1000, dt, out.frames % 6 === 0);
      }
      out.busy = [...busy.values()].reduce((sum, b) => sum + b.sum, 0) / (performance.now() - start);
      times.sort((a, b) => a - b);
      out.script = [times[Math.floor(times.length / 2)]!, times[Math.floor(times.length * 0.95)]!, times[times.length - 1]!];
      Object.assign(made, kept);
      return out;
    },
  };
}


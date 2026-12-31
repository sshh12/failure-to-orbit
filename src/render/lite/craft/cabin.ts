/**
 * The cockpit of the lite renderer: the same panels, couches and windows as the full one at its reduced detail, lit by the
 * frame's lights, with working displays, attitude ball and warning lamps. It is drawn for the eye inside it only; from outside a
 * craft shows its window panes.
 */
import { cabinOf } from '@/core/access/snapshotAccess';
import type { DefLibrary } from '@/core/contracts/defs';
import type { FrameContext, RenderFeature } from '@/core/contracts/render';
import type { SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import type { CockpitControls, MfdPage, MfdPainter } from '@/core/contracts/ui';
import { quat, v3, type Vec3 } from '@/core/math';
import { startWorker } from '@/core/pageWorker';
import { createCockpitControls } from '../../cockpit/controls';
import { bindingState, instrumentSource } from '../../cockpit/instruments';
import { cockpitLayouts, loadCockpitLayout, type CockpitLayoutDef } from '../../cockpit/layout';
import { DisplayPacer } from '../../cockpit/pacing';
import type { LiteBatch, LiteModel } from '../meshes';
import type { LiteRenderer } from '../renderer';
import type { LiteCabin } from './cabinMesh';
import type { CabinAnswer } from './cabinWorker';

/** Pixels of a display's picture, and the share of the layout's rate it is painted at: a page is a millisecond of a phone's main thread. */
const SCREEN: [number, number] = [640, 480];
const RATE = 0.4;
/** Pre-exposed luminance of a white pixel of a display, of a lit lamp, and the light the cabin's lamps make at 1 m. */
const SCREEN_LIGHT = 0.75;
const LAMP_LIGHT = 1.6;
const CABIN_LIGHT = 0.42;

/** The interior of a layout from its worker. */
export type CabinSource = (layoutId: string, defs: DefLibrary) => Promise<LiteCabin>;

const fromWorker: CabinSource = (layoutId, defs) =>
  new Promise((resolve, reject) => {
    const worker = startWorker((Worker) => new Worker(new URL('./cabinWorker.ts', import.meta.url), { type: 'module', name: `cabin-${layoutId}` }));
    worker.onmessage = (ev: MessageEvent<CabinAnswer>) => {
      worker.terminate();
      if (ev.data.ok) resolve(ev.data.cabin);
      else reject(new Error(ev.data.error));
    };
    worker.onerror = (ev) => {
      worker.terminate();
      reject(new Error(ev.message || 'the worker failed'));
    };
    worker.postMessage(loadCockpitLayout(defs, layoutId));
  });

interface Screen {
  context: OffscreenCanvasRenderingContext2D;
  texture: GPUTexture;
  view: GPUTextureView;
}

interface Cabin {
  layout: CockpitLayoutDef;
  state: 'building' | 'ready' | 'failed';
  data: LiteCabin | null;
  model: LiteModel | null;
  screens: Screen[];
  pacer: DisplayPacer;
  asked: Promise<void>;
}

export interface LiteCabinFeature extends RenderFeature {
  readonly controls: CockpitControls;
  /** Ask for an interior ahead of the first look at it. */
  askCabin(layoutId: string): Promise<void>;
  /** The interior the last frame showed: none, or how far it is. */
  readonly state: 'none' | Cabin['state'];
  /** Of the interior the last frame showed. */
  readonly triangles: number;
}

export function createLiteCabinFeature(renderer: LiteRenderer, defs: DefLibrary, painter: MfdPainter, source: CabinSource = fromWorker): LiteCabinFeature {
  const layouts = cockpitLayouts(defs);
  const { pages } = painter;
  const first = Object.values(layouts)[0];
  const controls = createCockpitControls(pages, first ? first.displays.pages : pages.slice(0, 3));
  const cabins = new Map<string, Cabin>();
  let batch: LiteBatch | null = null;
  let shown: Cabin | null = null;
  controls.onChange((display) => {
    for (const c of cabins.values()) c.pacer.markDirty(display);
  });

  const ask = (id: string): Cabin => {
    let c = cabins.get(id);
    if (c) return c;
    const layout = layouts[id]!;
    const { rateHz, fastPages, slowMinHz } = layout.displays;
    c = { layout, state: 'building', data: null, model: null, screens: [], pacer: new DisplayPacer(layout.console.displays.length, { rateHz: rateHz * RATE, fastPages, slowMinHz, cpuBudget: 12 }), asked: Promise.resolve() };
    cabins.set(id, c);
    const cabin = c;
    c.asked = source(id, defs).then(
      (data) => {
        cabin.data = data;
        cabin.model = renderer.meshes.adopt(`cabin.${id}`, data.mesh, data.materials, data.bounds);
        cabin.screens = data.displays.map((_, i) => {
          const context = new OffscreenCanvas(...SCREEN).getContext('2d', { alpha: false });
          if (!context) throw new Error('no 2D context for a display');
          const texture = renderer.memory.texture(`cabin.${id}.display.${i}`, { size: SCREEN, format: 'rgba8unorm-srgb', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT });
          return { context, texture, view: texture.createView() };
        });
        cabin.state = 'ready';
      },
    ).catch((e: unknown) => {
      cabin.state = 'failed';
      renderer.core.reportError(`cockpit ${id}: ${e instanceof Error ? e.message : String(e)}`);
    });
    return c;
  };

  const paint = (c: Cabin, time: number, snapshot: SimSnapshot): void => {
    const pageOf = (i: number): MfdPage => controls.page(Math.min(i, controls.displayCount - 1));
    for (const i of c.pacer.due(time, pageOf)) {
      const s = c.screens[i];
      if (!s) continue;
      const page = pageOf(i);
      const from = performance.now();
      painter.paint(s.context, SCREEN[0], SCREEN[1], page, snapshot, defs);
      renderer.context.device.queue.copyExternalImageToTexture({ source: s.context.canvas }, { texture: s.texture, colorSpace: 'srgb' }, SCREEN);
      c.pacer.painted(i, time, page, performance.now() - from, pageOf);
    }
  };

  return {
    id: 'cockpit',
    order: 10,
    controls,
    get state() {
      return shown?.state ?? 'none';
    },
    get triangles() {
      return shown?.model?.triangles[0] ?? 0;
    },
    askCabin: (id) => (layouts[id] ? ask(id).asked : Promise.resolve()),
    init() {
      batch = renderer.meshes.createBatch('cockpit');
    },
    prepare(frame: FrameContext) {
      batch!.begin(frame);
      const { camera, snapshot } = frame;
      const inside = camera.insideVesselId;
      const vessel: VesselSnapshot | undefined = inside === null ? undefined : snapshot.vessels.find((v) => v.id === inside);
      const pose = vessel && frame.vesselPose(vessel.id);
      const at = vessel && cabinOf(vessel);
      shown = at && layouts[at.cockpitId] ? ask(at.cockpitId) : null;
      if (!vessel || !pose || !at || !shown?.data || !shown.model || shown.state !== 'ready') {
        batch!.finish();
        for (const c of cabins.values()) c.pacer.hidden();
        return;
      }
      const c = shown.data;
      const q = quat.mul(pose.q, at.part.localRot);
      const origin = v3.add(pose.originRelCam, quat.rotate(pose.q, at.part.localPos));
      const place = (p: Vec3): Vec3 => v3.add(origin, quat.rotate(q, p));
      batch!.add(shown.model, { originRelCam: origin, q, castShadow: false, bodyFixed: false });
      batch!.finish();

      paint(shown, frame.realTime, snapshot);
      const light = SCREEN_LIGHT;
      c.displays.forEach((d, i) => {
        const s = shown!.screens[i]!;
        const o = place(v3.addScaled(d.frame.o, d.frame.n, 0.0015));
        const x = quat.rotate(q, v3.scale(d.frame.x, d.width / 2));
        const y = quat.rotate(q, v3.scale(d.frame.y, d.height / 2));
        renderer.effects.screen([o.x, o.y, o.z, light, x.x, x.y, x.z, 0, y.x, y.y, y.z, 0], s.view);
      });
      const ball = renderer.resources.get('ui.navball') as GPUTextureView | undefined;
      if (ball) {
        const f = c.ball.frame;
        const o = place(v3.addScaled(f.o, f.n, 0.004));
        const x = quat.rotate(q, v3.scale(f.x, c.ball.radius));
        const y = quat.rotate(q, v3.scale(f.y, c.ball.radius));
        renderer.effects.screen([o.x, o.y, o.z, light, x.x, x.y, x.z, 1, y.x, y.y, y.z, 0], ball);
      }
      const src = instrumentSource(snapshot, vessel);
      for (const { at: where, out, lamp } of c.lamps) {
        if (!bindingState(lamp.binding, src, defs, shown.layout.alarms).on) continue;
        const flash = lamp.flashHz ? (Math.sin(frame.realTime * 2 * Math.PI * lamp.flashHz) > -0.2 ? 1 : 0.15) : 1;
        const p = place(v3.addScaled(where, out, 0.006));
        renderer.effects.sprite([p.x, p.y, p.z, 0.016, ...lamp.color, LAMP_LIGHT * flash, 2, 0, 0, 0]);
      }
      // The cabin's lamps follow the exposure: a cabin is legible in sunlight and does not glare at night. Two stand for all.
      const intensity = CABIN_LIGHT / frame.exposure;
      const sides = [c.floods.filter((f) => f.x > 0), c.floods.filter((f) => f.x <= 0)].filter((s) => s.length > 0);
      for (const side of sides) {
        const mid = v3.scale(side.reduce((sum, f) => v3.add(sum, f), v3.zero()), 0.75 / side.length);
        frame.lights.push({ kind: 'point', posRelCam: place({ x: mid.x, y: side[0]!.y, z: mid.z }), intensity: [intensity, intensity * 0.94, intensity * 0.84], range: 4, radius: 0.15 });
      }
    },
    drawGBuffer: (_frame, pass) => batch?.drawGBuffer(pass),
    isIdle: () => ![...cabins.values()].some((c) => c.state === 'building'),
  };
}

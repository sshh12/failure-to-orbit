/**
 * createMapView: the map view controller (MapView) and its overlay RenderFeature.
 *
 * Frame protocol: the app calls `view.update(lastSnapshot, lastCamera,
 * sim.commands, input.pointer, cssDisplaySize)` BEFORE the flight controller and the camera rig, with the
 * snapshot and camera of the frame on screen; the renderer then calls `feature.prepare(frame)` and
 * `feature.drawOverlay(frame, pass)` for the new frame. Hit-testing reuses the geometry built when that
 * frame was drawn, so the pointer is tested against exactly what the player sees.
 *
 * Units: `update`'s displaySize and the pointer are CSS pixels of the canvas; FrameContext.displaySize is
 * device pixels. drawOverlay reads only frame.snapshot, frame.camera and frame.displaySize.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import type { FrameContext, RenderContext, RenderFeature } from '@/core/contracts/render';
import type { MapView } from '@/core/contracts/ui';
import type { GpuHandle, GpuMaker } from '@/core/gpu/device';
// (From their files, not the core's index: a page on the lite renderer loads the map without the full one.)
import { coreOf, type CoreApi } from '@/render/core/coreApi';
import { createShaderLibrary } from '@/render/core/shaders/library';
import { PipelineSet } from '@/render/core/shaders/pipelineSet';
import { defaultTextMetrics, MapController, type MapStats, type ScreenRect } from './controller';
import { OverlayRenderer, type OverlayCounts } from './gpu/overlayRenderer';
import { NodePanel } from './panel';

export interface MapViewOptions {
  /**
   * Element laid over the canvas whose CSS pixels coincide with the canvas' (the HUD container). The node
   * panel is placed in it. Default: document.body with fixed positioning, which is right when the canvas
   * fills the viewport (the app shell and every lab).
   */
  uiRoot?: HTMLElement;
  /** Milliseconds clock for the handle rate ramp (default performance.now). */
  now?: () => number;
  /**
   * The shader library the overlay's pipelines are made through, and where a build that fails is reported.
   * Default: the render core's of the context the feature is started with (`coreOf(ctx)`), which is right
   * wherever the feature is added to a renderer. A page that drives the feature without a renderer (the map
   * lab) names a library of its own; a renderer that has none leaves it out, and the map makes one.
   */
  pipelineHost?: Partial<Pick<CoreApi, 'shaders'>> & Pick<CoreApi, 'reportError'>;
  /** Make the overlay's pipelines when the map is first looked at, not with the feature's start. */
  onDemand?: boolean;
  /** Who makes its textures and buffers (default: the device). */
  memory?: GpuMaker;
}

export interface MapViewApi extends MapView {
  /** Toggle: draw encounter patches around their body's position at intercept (a ghost of the body where it stands then relative to the body the vessel comes from). */
  setDrawAtIntercept(on: boolean): void;
  readonly drawAtIntercept: boolean;
  /** Toggle: draw every debris orbit (default off: debris are dots, the hovered one shows its orbit). */
  setDebrisOrbits(on: boolean): void;
  readonly debrisOrbits: boolean;
  /**
   * Screen areas (CSS px of the canvas) that other UI covers, e.g. the HUD panels. Map labels, the node panel
   * and tooltips keep clear of them. Call again whenever the HUD layout changes; [] clears them.
   */
  setObstacles(rects: readonly ScreenRect[]): void;
  readonly isActive: boolean;
  readonly selectedNodeId: string | null;
  selectNode(id: string | null): void;
  /**
   * Geometry statistics of the last built scene and the CPU split of the last prepare(), ms: scene build +
   * draw list, GPU buffer upload, node-panel DOM sync (labs and tests).
   */
  stats(): MapStats & {
    gpu: OverlayCounts | null;
    cpu: { sceneMs: number; uploadMs: number; panelMs: number };
    /** The last frame drew the overlay (false while the map is off, and in a frame that came before the overlay's pipelines existed). */
    drawn: boolean;
  };
  /** The CPU split of the last prepare() alone (cheap; for per-frame sampling in labs). */
  cpuTimes(): { sceneMs: number; uploadMs: number; panelMs: number };
  /** The node panel element (null without a DOM). */
  readonly panelElement: HTMLElement | null;
  /** The CPU controller (hit-testing, panel actions) for labs and tests. */
  readonly controller: MapController;
  dispose(): void;
}

export interface MapViewHandle {
  view: MapViewApi;
  feature: RenderFeature;
}

export function createMapView(gpu: GpuHandle, defs: DefLibrary, opts: MapViewOptions = {}): MapViewHandle {
  let renderer: OverlayRenderer | null = null;
  /**
   * The overlay's four pipelines: added in `init`, created from its end on, ahead and asynchronously.
   * A frame of the map asks `ready()` and draws no line, icon or label of the overlay before; the
   * feature is busy (`isIdle()` false) until they exist.
   */
  let pipes: PipelineSet | null = null;
  let counts: OverlayCounts | null = null;
  let drawn = false;
  const cpu = { sceneMs: 0, uploadMs: 0, panelMs: 0 };
  const clock = (): number => performance.now();
  // Text metrics come from the glyph atlas once the GPU side exists (labels are laid out with real advances).
  const controller = new MapController(defs, {
    now: opts.now,
    textMetrics: (k) => (renderer ? renderer.atlasFor(k).metrics : defaultTextMetrics(k)),
  });

  const hasDom = typeof document !== 'undefined';
  const root = opts.uiRoot ?? (hasDom ? document.body : null);
  const panel = root ? new NodePanel(controller, root, opts.uiRoot === undefined) : null;

  const feature: RenderFeature = {
    id: 'map',
    order: 100,
    init(ctx: RenderContext): void {
      const host = opts.pipelineHost ?? coreOf(ctx);
      pipes = new PipelineSet(host.shaders ?? createShaderLibrary(gpu.device, host.reportError), 'map', host.reportError);
      renderer = new OverlayRenderer(gpu.device, ctx.canvasFormat, pipes.add, opts.memory);
      // From here on the four pipelines are being created, off the main thread (not awaited: the other
      // features start beside it; `renderer.warm()` and the boot's status line wait for them).
      if (!opts.onDemand) pipes.ready();
    },
    prepare(frame: FrameContext): void {
      drawn = false;
      if (!renderer || !controller.isActive) {
        panel?.sync(null);
        return;
      }
      const t0 = clock();
      const list = controller.frame(frame.snapshot, frame.camera, frame.displaySize);
      if (!list) return;
      const t1 = clock();
      counts = renderer.upload(list);
      // Without its pipelines (their creation ahead is not done yet) the overlay is not drawn in this frame.
      drawn = pipes !== null && pipes.ready();
      const t2 = clock();
      panel?.sync(controller.panelState());
      cpu.sceneMs = t1 - t0;
      cpu.uploadMs = t2 - t1;
      cpu.panelMs = clock() - t2;
    },
    drawOverlay(_frame: FrameContext, pass: GPURenderPassEncoder): void {
      if (drawn && renderer) renderer.draw(pass);
    },
    // Busy until the overlay's pipelines exist (or a build has failed and been reported): no frame-exact
    // capture of a map that draws its panel and no lines.
    isIdle: () => pipes === null || (opts.onDemand === true && !controller.isActive) || pipes.settled(),
    dispose(): void {
      renderer?.dispose();
      renderer = null;
      panel?.dispose();
    },
  };

  const view: MapViewApi = {
    setActive(active) {
      controller.setActive(active);
      if (!active) panel?.sync(null);
    },
    update: (snapshot, camera, commands, pointer, displaySize) => controller.update(snapshot, camera, commands, pointer, displaySize),
    describe: () => controller.describe(),
    setDrawAtIntercept: (on) => controller.setDrawAtIntercept(on),
    get drawAtIntercept() {
      return controller.drawAtIntercept;
    },
    setDebrisOrbits: (on) => controller.setDebrisOrbits(on),
    get debrisOrbits() {
      return controller.debrisOrbitsShown;
    },
    setObstacles: (rects) => controller.setObstacles(rects),
    get isActive() {
      return controller.isActive;
    },
    get selectedNodeId() {
      return controller.selectedNodeId;
    },
    selectNode: (id) => controller.selectNode(id),
    stats: () => ({ ...controller.stats(), gpu: counts, cpu: { ...cpu }, drawn }),
    cpuTimes: () => cpu,
    panelElement: panel?.element ?? null,
    controller,
    dispose: () => feature.dispose?.(),
  };
  return { view, feature };
}

/**
 * The lite renderer as the game's picture (picture.ts). The renderer itself draws the sky, the ground, the sea and the air: what
 * the game knows as features of theirs are here the names it asks about them by. Craft, sites, flames and the cabin are a second
 * chunk, asked for when the first of them starts.
 */
import type { RenderFeature } from '@/core/contracts/render';
import { latLonToDir } from '@/core/geo/cubeSphere';
import { createLiteRenderer } from '@/render/lite';
import { createLiteGovernor } from '@/render/lite/governor';
import type { LiteCraft } from '@/render/lite/craft';
import { createTileSource } from '@/terrain/tileSource';
import type { Picture, PictureDeps, PictureFeatureDeps, PictureFeatures, PictureModule } from './picture';
import { startsBeforeFirstFrame } from './startStages';
import { liteSettings } from './tierSettings';

/** `Object.assign` that takes a getter as a getter. */
const extended = <T extends object, U extends object>(target: T, more: U): T & U => Object.defineProperties(target, Object.getOwnPropertyDescriptors(more)) as T & U;

/** A feature that exists from the start of `load` on: its hooks do nothing before. */
function arriving<T extends RenderFeature>(id: string, order: number, load: () => Promise<T>): RenderFeature & { now(): T | null } {
  let made: T | null = null;
  return {
    id,
    order,
    now: () => made,
    async init(ctx) {
      const feature = await load();
      await feature.init(ctx);
      made = feature;
    },
    prepare: (f) => made?.prepare?.(f),
    drawShadow: (f, pass, cascade) => made?.drawShadow?.(f, pass, cascade),
    drawGBuffer: (f, pass) => made?.drawGBuffer?.(f, pass),
    isIdle: () => made?.isIdle?.() ?? true,
    dispose: () => made?.dispose?.(),
  };
}

const craftProgram = () => Promise.all([import('@/render/lite/craft'), import('@/render/shared/placePacks')]);
/** The second chunk too and the craft the player sees, for a page that may need this renderer at once. */
export const ahead: NonNullable<PictureModule['ahead']> = async (defs, parts, report) => (await craftProgram())[0].buildAhead(defs, parts, report);

export async function createPicture({ canvas, gpu, defs, settings, tileSource, readerReady, memory, budget, reportError }: PictureDeps): Promise<Picture> {
  const lite = await createLiteRenderer(canvas, gpu, defs, { onError: reportError, tileSource, makeSource: createTileSource, readerReady, memory, scenePixels: budget.megapixels * 1e6, triangles: budget.triangles, shadowSize: budget.shadow, tileWorkers: budget.tileWorkers });
  let governor = createLiteGovernor(budget);
  const pinned = settings.governorOff || settings.deterministic;
  const { pipelines, meshes } = lite;
  const ctx = lite.context;
  const renderer = Object.assign(lite, {
    holding: false,
    renderExact: () => Promise.reject(new Error('renderExact: reference pictures are of the full renderer (graphics=full)')),
  });

  const load = (): void => {
    const { megapixels, lamps } = governor.load;
    lite.setLoad({ scenePixels: megapixels * 1e6, lamps });
  };

  const features = (deps: PictureFeatureDeps): PictureFeatures => {
    let made: Promise<LiteCraft> | null = null;
    const craft = (): Promise<LiteCraft> =>
      (made ??= craftProgram().then(([m, packs]) =>
        m.createLiteCraft(lite, defs, {
          painter: deps.mfdPainter,
          looks: packs.placePackLooks(defs),
          groundHeight: (bodyId, dir) => (deps.terrain.bodyLoaded(bodyId) ? deps.terrain.heightAt(bodyId, dir) : null),
        }),
      ));
    const vessels = arriving('vessels', 0, async () => (await craft()).vessels);
    const site = arriving('site', 0, async () => (await craft()).site);
    const effects = arriving('effects', 20, async () => (await craft()).effects);
    const cockpit = arriving('cockpit', 100, async () => (await craft()).cabin);
    const terrain: PictureFeatures['terrain'] = {
      id: 'terrain',
      init: () => undefined,
      isIdle: () => lite.groundIdle(),
      requestMaterials: () => Promise.resolve(),
      setArriving: () => undefined,
      debug: {
        setUploadBudget: () => undefined,
        stats: () => ({ stream: { queued: lite.groundStats.waiting, loading: lite.groundStats.loading, uploading: 0 }, bodies: {} }),
        residency: () => {
          const { drawn, level, waiting, loading } = lite.groundStats;
          return { wantedLevel: level, residentLevel: level, wanted: [drawn + waiting + loading], resident: [drawn] };
        },
        materials: () => ({}),
        settledAt: (bodyId, dir) => lite.groundReadyAt(bodyId, dir),
        readyTileAt: (bodyId, latDeg, lonDeg) => {
          const level = lite.groundLevelAt(bodyId, latLonToDir(latDeg, lonDeg));
          return level === null ? null : { level };
        },
      },
    };
    const ocean: PictureFeatures['ocean'] = { id: 'ocean', init: () => undefined, beginNearSea: () => undefined };
    const sky: PictureFeatures['sky'] = {
      id: 'sky',
      init: () => undefined,
      isIdle: () => lite.skyIdle(),
      parts: { flare: false },
      status: () => ({ starsLoaded: lite.skyIdle(), milkyWayLoaded: true, milkyWayFaceSize: 0 }),
      probe: () => ({ completed: 1 }),
    };
    const atmosphere: PictureFeatures['atmosphere'] = {
      id: 'atmosphere',
      init: () => undefined,
      status: () => ({ tablesReady: true, noiseReady: true, coverage: { loaded: lite.skyIdle() ? 1 : 0, total: 1, refining: 0 } }),
    };
    const map = deps.createMapView(gpu, defs, { uiRoot: deps.uiRoot, pipelineHost: { reportError }, onDemand: true, memory: lite.memory.beside });
    const packages: [string, RenderFeature][] = [
      ['terrain', terrain],
      ['ocean', ocean],
      ['sky', sky],
      ['atmosphere', atmosphere],
      ['vehicle', vessels],
      ['vehicle', site],
      ['vfx', effects],
      ['cockpit', cockpit],
      ['map', map.feature],
    ];
    const pages = deps.mfdPainter.pages;
    return {
      list: packages.map(([, f]) => f),
      packageOf: Object.fromEntries(packages.map(([pkg, f]) => [f.id, pkg])),
      titlePicture: new Set(packages.filter(([pkg]) => startsBeforeFirstFrame(pkg)).map(([, f]) => f.id)),
      terrain,
      ocean,
      sky,
      atmosphere,
      vessels: extended(vessels, {
        askTextures: (id?: string) => vessels.now()?.askTextures(id) ?? Promise.resolve(),
        get stats() {
          return vessels.now()?.stats ?? { waiting: 0, building: 0 };
        },
      }),
      site: extended(site, {
        askTextures: (siteId?: string, padId?: string) => site.now()?.askTextures(siteId, padId) ?? Promise.resolve(),
        get stats() {
          return site.now()?.stats ?? { building: 0 };
        },
      }),
      cockpit: extended(cockpit, { askCabin: (id: string) => cockpit.now()?.askCabin(id) ?? Promise.resolve() }),
      cockpitControls: {
        get displayCount() {
          return cockpit.now()?.controls.displayCount ?? 0;
        },
        page: (display) => cockpit.now()?.controls.page(display) ?? pages[0]!,
        setPage: (display, page) => cockpit.now()?.controls.setPage(display, page),
        cyclePage: (display) => cockpit.now()?.controls.cyclePage(display),
      },
      map: map.view,
    };
  };

  return {
    kind: 'lite',
    renderer,
    work: {
      meshes: { setTextureUploadBudget: () => undefined, loads: () => meshes.loads(), isIdle: () => meshes.isIdle(), textureWrites: () => [] },
      shaders: { compilations: () => ({ pending: pipelines.pending, total: pipelines.total }), pendingCompilations: () => pipelines.pending, compilingOnly: () => pipelines.pending > 0 },
      quality: { params: () => undefined },
    },
    // One format for the ball in the cabin and the one on the panel, so that both are drawn with the same two pipelines.
    navball: { perf: ctx.perf, format: gpu.canvasFormat, asyncPipelines: true, memory: lite.memory.beside, textureScale: 0.5 },
    uploadBudget: { tiles: 0, ms: 0 },
    features,
    settings: liteSettings(gpu, budget.megapixels, () => lite.frameContext),
    pace: {
      get hz() {
        return pinned ? Infinity : governor.load.hz;
      },
      drawn(frame) {
        if (!pinned && governor.frame({ ...frame, triangles: meshes.triangles })) load();
      },
      atFloor: () => !pinned && governor.atFloor,
      steady: () => !pinned && governor.steps === 0 && !governor.saving,
      now: () => ({ ...governor.load }),
      apart() {
        const before = governor;
        governor = createLiteGovernor(budget);
        if (!pinned) load();
        return () => {
          governor = before;
          if (!pinned) load();
        };
      },
    },
    full: null,
  };
}

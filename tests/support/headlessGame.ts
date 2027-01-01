/**
 * The game on a headless page (headlessPage.ts): the real session, HUD, menu, cameras, controls and pilot, over flat ground,
 * with renderers that draw nothing and write down what they were given.
 */
import { createArrivals, type Arrivals } from '@/app/arrivals';
import { createBootProgress } from '@/app/bootProgress';
import { createComeBack, type LastScreen } from '@/app/comeBack';
import type { GameDeps } from '@/app/game';
import { createLoadingScreen, type LoadingScreen } from '@/app/loading';
import { classify } from '@/app/device/tier';
import { createVisits } from '@/app/device/seen';
import { browserHost, createPageMemory } from '@/app/load';
import type { MenuHost } from '@/app/menuScene';
import type { FullPicture, Picture, PictureFeatureDeps, PictureFeatures, PictureModule } from '@/app/picture';
import { liteSettings } from '@/app/tierSettings';
import { isDirectPath, menuScenario, readSettings, resolveScenario } from '@/app/settings';
import { createSoundSettings } from '@/app/sound';
import * as linkEntry from '@/app/start/linkEntry';
import { openMenu, type MenuOptions } from '@/app/start/menuEntry';
import type { DefLibrary } from '@/core/contracts/defs';
import type { CameraState, RenderFeature } from '@/core/contracts/render';
import type { SimSnapshot } from '@/core/contracts/sim';
import type { GpuHandle, GraphicsTier } from '@/core/gpu/device';
import type { MenuFacts } from '@/shell/facts';
import { menuFacts } from '../../tools/server/menuFacts';
import { takesAnything, type HeadlessPage } from './headlessPage';

/** One frame as a renderer got it. */
export interface Drawn {
  by: GraphicsTier;
  canvas: HTMLCanvasElement;
  snapshot: SimSnapshot;
  camera: CameraState;
  observers: number;
  realDt: number;
}

export interface FakePicture extends PictureModule {
  readonly drawn: Drawn[];
  readonly last: Drawn | null;
  /** The features that were started, in order. */
  readonly started: string[];
  /** How many of them when the full renderer's levels for this card came into force; null: they have not. */
  readonly startedBeforeLevels: number | null;
  /** What was asked of the renderer beside its frames, in order. */
  readonly asked: string[];
  /** The renderer of a kind: the lite one is what the page begins with. */
  of(kind: GraphicsTier): PictureModule;
  /** The browser loses the graphics card, and gives no other for as long as `gives` is false. */
  loseDevice(): void;
  gives: boolean;
  /** Something does not fit in its memory. */
  runOut(): void;
  /** Asked for each frame of a renderer that is drawn: throws where it is to go wrong. */
  drawing: ((by: GraphicsTier, canvas: HTMLCanvasElement) => void) | null;
  /** The renderer that draws the least it can and is still too much for the card. */
  tooSlow: GraphicsTier | null;
  /** The ground of the view is in. */
  settled: boolean;
  /** What each feature takes to start, of a renderer made from here on, ms. */
  featureMs: number;
  readonly gpu: GameDeps['gpu'];
  regain(): Promise<GpuHandle>;
}

export function fakePicture(): FakePicture {
  const drawn: Drawn[] = [];
  const started: string[] = [];
  let startedBeforeLevels: number | null = null;
  const asked: string[] = [];
  let lose!: () => void;
  const outOfMemory: (() => void)[] = [];
  /** The renderer each canvas shows: one that is put away takes the canvas from whichever that is. */
  const showing = new Map<HTMLCanvasElement, object>();
  const makeGpu = (): GpuHandle => {
    let gone = false;
    const lost = new Promise<string>((resolve) => {
      lose = () => {
        gone = true;
        resolve('GPU device lost (unknown): gone');
      };
    });
    const device = takesAnything({
      limits: { maxTextureDimension2D: 8192 },
      createCommandEncoder: () => {
        if (gone) throw new Error('this device is lost');
        return takesAnything({});
      },
    });
    return { device, lost, tier: 'full', hasFeature: () => true, onOutOfMemory: (told: () => void) => void outOfMemory.push(told), release() {}, canvasFormat: 'bgra8unorm', report: { vendor: 'none', architecture: '', description: '' } } as unknown as GpuHandle;
  };
  const gpu = Promise.resolve(makeGpu());

  const createPicture = async (kind: GraphicsTier, { canvas, gpu: on }: Pick<Parameters<PictureModule['createPicture']>[0], 'canvas' | 'gpu'>): Promise<Picture> => {
    showing.set(canvas, on);
    const { featureMs } = fake;
    const renderer = {
      context: takesAnything({ perf: { cpuBegin() {}, cpuEnd() {}, gpuPass: () => undefined }, resources: { publish: (key: string) => void asked.push(`publish ${key}`), reset() {} } }),
      resources: { publish() {}, reset() {} },
      canvas,
      frameContext: null,
      holding: false,
      uiScrim: null,
      setUiScrim() {},
      warm: async () => void asked.push('warm'),
      resize: (w: number, h: number) => void asked.push(`resize ${w}x${h}`),
      render: (snapshot: SimSnapshot, camera: CameraState, observers: readonly unknown[], realDt: number) => {
        fake.drawing?.(kind, canvas);
        if (!showing.has(canvas)) throw new Error('this canvas shows no renderer');
        drawn.push({ by: kind, canvas, snapshot, camera, observers: observers.length, realDt });
      },
      addFeature: async (f: RenderFeature) => {
        if (featureMs > 0) await new Promise((r) => setTimeout(r, featureMs));
        started.push(f.id);
      },
      exposureInfo: () => ({ ev100: 14, targetEv100: 14, override: null }),
      setDeterministic: (on: boolean) => void asked.push(`deterministic ${on}`),
      setExposureOverride() {},
      renderExact: () => Promise.reject(new Error('no exact frames here')),
      featureOrder: () => started,
      resetPerf() {},
      passStats: () => ({ 'fake.pass': { p50: 2, p99: 3, mean: 2 } }),
      perfSnapshot: () => ({ gpu: { p50: 5, p95: 7, p99: 8 }, counters: { draws: 120, triangles: 90_000 } }),
      isIdle: () => true,
      dispose() {
        asked.push('dispose');
        showing.delete(canvas);
      },
    };
    const features = (deps: PictureFeatureDeps): PictureFeatures => {
      const plain = (id: string, more: object = {}): RenderFeature & Record<string, unknown> => ({ id, init() {}, isIdle: () => true, ...more }) as never;
      const map = deps.createMapView(deps.gpu, deps.defs, { uiRoot: deps.uiRoot, pipelineHost: { reportError() {} } as never });
      const terrain = plain('terrain', {
        requestMaterials: () => Promise.resolve(),
        setArriving: (on: boolean) => void (asked[asked.length - 1] !== `arriving ${on}` && asked.push(`arriving ${on}`)),
        debug: {
          setUploadBudget: (n: number, ms: number) => void asked.push(`uploads ${n} ${ms}`),
          stats: () => ({ stream: { queued: 0, loading: 0, uploading: 0 }, bodies: {} }),
          residency: () => ({ wantedLevel: 3, residentLevel: 3, wanted: [4], resident: [4] }),
          materials: () => ({}),
          settledAt: () => fake.settled,
          readyTileAt: () => ({ level: 3 }),
        },
      });
      const vessels = plain('vessels', { stats: { waiting: 0, building: 0 }, askTextures: (id?: string) => (asked.push(`craft ${id ?? 'all'}`), Promise.resolve()) });
      const site = plain('site', { stats: { building: 0 }, askTextures: (s?: string, p?: string) => (asked.push(`pad ${s}/${p}`), Promise.resolve()) });
      const ocean = plain('ocean', { beginNearSea: () => void asked.push('near sea') });
      const sky = plain('sky', { parts: { flare: true }, status: () => ({ starsLoaded: true, milkyWayLoaded: true, milkyWayFaceSize: 1 }), probe: () => ({ completed: 1 }) });
      const atmosphere = plain('atmosphere', { status: () => ({ tablesReady: true, noiseReady: true, coverage: { loaded: 1, total: 1, refining: 0 } }) });
      const cockpit = plain('cockpit', { askCabin: (id: string) => (asked.push(`cabin ${id}`), Promise.resolve()) });
      const effects = plain('effects');
      const packages: [string, RenderFeature][] = [['terrain', terrain], ['ocean', ocean], ['sky', sky], ['atmosphere', atmosphere], ['vehicle', vessels], ['vehicle', site], ['vfx', effects], ['cockpit', cockpit], ['map', map.feature]];
      return {
        list: packages.map(([, f]) => f),
        packageOf: Object.fromEntries(packages.map(([pkg, f]) => [f.id, pkg])),
        titlePicture: new Set(['terrain', 'ocean', 'sky', 'atmosphere']),
        terrain,
        ocean,
        sky,
        atmosphere,
        vessels,
        site,
        cockpit,
        cockpitControls: { displayCount: 2, page: () => 'orbit', setPage() {}, cyclePage: (i: number) => void asked.push(`display ${i}`) },
        map: map.view,
      } as unknown as PictureFeatures;
    };
    const host = liteSettings(on, 1, () => null);
    const full = {
      prepareGraphics: () => ({ from: 0, settledAt: null }),
      foreseeGraphics: async () => {
        await new Promise((r) => setTimeout(r, 20));
        startedBeforeLevels = started.length;
      },
      startGraphics: async () => ({ host: { ...host, view: () => ({ ...host.view(), preset: 'high' }), presets: ['low', 'high'] }, calibration: { runner: { scene: () => null, end() {} }, running: () => false }, frame() {}, trial: async (preset: string | null) => void asked.push(`preset ${preset}`), state: () => ({ preset: 'high' }), dispose() {} }),
    } as unknown as FullPicture;
    return {
      kind,
      renderer,
      work: {
        meshes: { setTextureUploadBudget: (ms: number) => void asked.push(`textures ${ms}`), loads: () => ({ pending: 0, total: 1, unseen: 0 }), isIdle: () => true, textureWrites: () => [] },
        shaders: { compilations: () => ({ pending: 0, total: started.length }), pendingCompilations: () => 0, compilingOnly: () => false },
        quality: { params: () => undefined },
      },
      navball: {},
      uploadBudget: { tiles: 8, ms: 2 },
      features,
      settings: kind === 'lite' ? host : null,
      full: kind === 'full' ? full : null,
      pace: { hz: Infinity, drawn() {}, atFloor: () => fake.tooSlow === kind, steady: () => true, now: () => ({ megapixels: 1 }), apart: () => () => undefined },
    } as unknown as Picture;
  };
  const of = (kind: GraphicsTier): PictureModule => ({ createPicture: (deps) => createPicture(kind, deps) });
  const fake: FakePicture = {
    ...of('lite'),
    of,
    drawn,
    started,
    get startedBeforeLevels() {
      return startedBeforeLevels;
    },
    asked,
    gpu,
    gives: true,
    tooSlow: null,
    settled: true,
    featureMs: 0,
    drawing: null,
    runOut: () => outOfMemory.forEach((told) => told()),
    loseDevice: () => lose(),
    regain: () => (fake.gives ? Promise.resolve(makeGpu()) : Promise.reject(new Error('no adapter'))),
    get last() {
      return drawn[drawn.length - 1] ?? null;
    },
  };
  return fake;
}

export interface HeadlessGame {
  deps: GameDeps;
  picture: FakePicture;
  loading: LoadingScreen;
  arrivals: Arrivals;
  errors: string[];
  /** The page's last screen, once the game has stopped. */
  readonly stopped: { said: LastScreen; leave: () => void } | null;
  /** The menu's host, on a page that opens in the menu. */
  readonly menu: MenuHost | null;
  framesDone: number;
}

/** The menu's file of ships and places, as a page gets it: a JSON document. */
const factsOf = new WeakMap<DefLibrary, MenuFacts>();
function pageFacts(defs: DefLibrary): MenuFacts {
  let facts = factsOf.get(defs);
  if (!facts) factsOf.set(defs, (facts = JSON.parse(JSON.stringify(menuFacts(defs))) as MenuFacts));
  return facts;
}

/** What boot.ts hands the game on the page `query` asks for; one that opens in the menu has the menu on it by then, without a game server (`more`: what else of it is different). */
export async function gameDeps(page: HeadlessPage, defs: DefLibrary, query: string, more: Partial<MenuOptions> = {}, pictures: Partial<GameDeps['picture']> = {}): Promise<HeadlessGame> {
  const settings = readSettings(new URLSearchParams(query));
  const direct = isDirectPath(settings);
  const picture = fakePicture();
  const device = classify({ best: 'full', touch: false, software: false, mobile: false, cores: 8, memoryGB: 8 }, { cls: null, held: false, fell: null, pipelinesMs: null });
  const errors: string[] = [];
  const reportError = (m: string): void => void errors.push(m);
  const memory = createPageMemory(device.cls, browserHost());
  const arrivals = createArrivals(memory.queue, () => page.now());
  const progress = direct ? null : createBootProgress();
  const loading: LoadingScreen = progress ?? createLoadingScreen(document.body);
  const comeBack = createComeBack(null, () => page.now());
  const entry = progress
    ? await openMenu({
        canvas: page.canvas as unknown as HTMLElement,
        uiRoot: page.uiRoot as unknown as HTMLElement,
        facts: pageFacts(defs),
        link: linkEntry,
        platform: null,
        invitedBy: null,
        opensAt: null,
        progress: () => ({ steps: progress.steps(), pictureFinal: !progress.active }),
        trouble: null,
        waiting: () => null,
        comeBack,
        loadAnew: () => reportError('the page asked for a newer one'),
        silent: true,
        mounting: () => progress.mounting(),
        reportError,
        reducedMotion: true,
        uiScale: null,
        ...more,
      })
    : null;
  let stopped: HeadlessGame['stopped'] = null;
  let menu: MenuHost | null = null;
  const nothing = { tile: () => Promise.resolve(null), file: () => Promise.resolve(null) };
  const heights = { asked: 0, answered: 0, bytes: 0 };
  const delivery = {
    kind: 'fetch',
    spec: { kind: 'fetch', base: '/' },
    source: nothing,
    files: nothing,
    endpoints: null,
    reason: null,
    heights,
    boot: { received: 0, total: 0, done: true },
    begin: () => Promise.resolve(),
    let: () => Promise.resolve(),
    bakeOf: () => Promise.resolve(null),
    readStats: () => Promise.resolve(null),
    report: () => ({ bootPack: null }),
    dispose() {},
  } as unknown as GameDeps['delivery'];
  const game: HeadlessGame = {
    picture,
    loading,
    arrivals,
    errors,
    framesDone: 0,
    get stopped() {
      return stopped;
    },
    get menu() {
      return menu;
    },
    deps: {
      canvas: page.canvas as unknown as HTMLCanvasElement,
      uiRoot: page.uiRoot as unknown as HTMLElement,
      gpu: picture.gpu,
      arrivals,
      memory,
      picture: { first: Promise.resolve(picture), goesOn: false, heldBack: false, changes: true, best: 'full', load: (kind) => Promise.resolve(picture.of(kind)), device, visits: createVisits(null), regain: picture.regain, ...pictures },
      defs,
      scenarioId: direct ? resolveScenario(defs, settings.scenarioId) : menuScenario(defs, settings.menuScenarioId),
      settings,
      sound: entry?.sound ?? createSoundSettings(null, true),
      delivery,
      loading,
      reportError,
      onFrameDone: () => void game.framesDone++,
      comeBack,
      onFatal: (said, leave) => void (stopped = { said, leave }),
      ...(entry ? { menu: { entry, made: (m: MenuHost) => void (menu = m) } } : {}),
    },
  };
  return game;
}

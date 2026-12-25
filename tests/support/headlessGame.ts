/**
 * The game on a headless page (headlessPage.ts): the real session, HUD, menu, cameras, controls and pilot, over flat ground,
 * with a renderer that draws nothing and writes down what it was given.
 */
import { createArrivals, type Arrivals } from '@/app/arrivals';
import { createBootProgress } from '@/app/bootProgress';
import { createComeBack, type LastScreen } from '@/app/comeBack';
import type { GameDeps } from '@/app/game';
import { createLoadingScreen, type LoadingScreen } from '@/app/loading';
import type { MenuHost } from '@/app/menu';
import type { Picture, PictureFeatureDeps, PictureFeatures, PictureModule } from '@/app/picture';
import { isDirectPath, menuScenario, readSettings, resolveScenario } from '@/app/settings';
import { createSoundSettings } from '@/app/sound';
import type { DefLibrary } from '@/core/contracts/defs';
import type { CameraState, RenderFeature } from '@/core/contracts/render';
import type { SimSnapshot } from '@/core/contracts/sim';
import type { SettingsHost } from '@/shell';
import { takesAnything, type HeadlessPage } from './headlessPage';

/** One frame as the renderer got it. */
export interface Drawn {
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
  /** What was asked of the renderer beside its frames, in order. */
  readonly asked: string[];
  /** The browser loses the graphics card. */
  loseDevice(): void;
  readonly gpu: GameDeps['gpu'];
}

export function fakePicture(): FakePicture {
  const drawn: Drawn[] = [];
  const started: string[] = [];
  const asked: string[] = [];
  let lose!: (info: { message: string }) => void;
  const lost = new Promise<{ message: string }>((resolve) => (lose = resolve));
  const device = takesAnything({ lost, limits: { maxTextureDimension2D: 8192 } });
  const gpu = Promise.resolve({ device, canvasFormat: 'bgra8unorm', report: { vendor: 'none', architecture: '', description: '' } } as unknown as Awaited<GameDeps['gpu']>);

  const createPicture: PictureModule['createPicture'] = async () => {
    const renderer = {
      context: takesAnything({ perf: { cpuBegin() {}, cpuEnd() {}, gpuPass: () => undefined }, resources: { publish: (key: string) => void asked.push(`publish ${key}`), reset() {} } }),
      resources: { publish() {}, reset() {} },
      canvas: globalThis.document.getElementById('viewport'),
      frameContext: null,
      holding: false,
      uiScrim: null,
      setUiScrim() {},
      warm: async () => void asked.push('warm'),
      resize: (w: number, h: number) => void asked.push(`resize ${w}x${h}`),
      render: (snapshot: SimSnapshot, camera: CameraState, observers: readonly unknown[], realDt: number) => void drawn.push({ snapshot, camera, observers: observers.length, realDt }),
      addFeature: async (f: RenderFeature) => void started.push(f.id),
      exposureInfo: () => ({ ev100: 14, targetEv100: 14, override: null }),
      setDeterministic: (on: boolean) => void asked.push(`deterministic ${on}`),
      renderExact: () => Promise.reject(new Error('no exact frames here')),
      featureOrder: () => started,
      resetPerf() {},
      isIdle: () => true,
      dispose: () => void asked.push('dispose'),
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
          settledAt: () => true,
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
    return {
      kind: 'lite',
      renderer,
      work: {
        meshes: { setTextureUploadBudget: (ms: number) => void asked.push(`textures ${ms}`), loads: () => ({ pending: 0, total: 1, unseen: 0 }), isIdle: () => true, textureWrites: () => [] },
        shaders: { compilations: () => ({ pending: 0, total: started.length }), pendingCompilations: () => 0, compilingOnly: () => false },
        quality: { params: () => undefined },
      },
      navball: {},
      uploadBudget: { tiles: 8, ms: 2 },
      features,
      settings: null,
      full: null,
    } as unknown as Picture;
  };
  return {
    createPicture,
    drawn,
    started,
    asked,
    gpu,
    loseDevice: () => lose({ message: 'gone' }),
    get last() {
      return drawn[drawn.length - 1] ?? null;
    },
  };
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

/** What boot.ts hands the game on the page `query` asks for. */
export function gameDeps(page: HeadlessPage, defs: DefLibrary, query: string, more: Partial<GameDeps['menu'] & object> = {}): HeadlessGame {
  const settings = readSettings(new URLSearchParams(query));
  const direct = isDirectPath(settings);
  const picture = fakePicture();
  const errors: string[] = [];
  const arrivals = createArrivals(() => page.now());
  const progress = direct ? null : createBootProgress();
  const loading: LoadingScreen = progress ?? createLoadingScreen(document.body);
  const sound = createSoundSettings(null, true);
  const settingsHost: SettingsHost = { graphics: null, sound };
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
      picture: Promise.resolve(picture),
      defs,
      scenarioId: direct ? resolveScenario(defs, settings.scenarioId) : menuScenario(defs, settings.menuScenarioId),
      settings,
      sound,
      delivery,
      loading,
      reportError: (m) => void errors.push(m),
      onFrameDone: () => void game.framesDone++,
      comeBack: createComeBack(null, () => page.now()),
      onFatal: (said, leave) => void (stopped = { said, leave }),
      ...(progress
        ? {
            menu: {
              universe: null,
              boot: () => ({ steps: progress.steps(), mayClick: true, pictureFinal: !progress.active }),
              made: (m: MenuHost) => void (menu = m),
              settings: settingsHost,
              cards: {},
              mounting: () => progress.mounting(),
              reducedMotion: true,
              ...more,
            },
          }
        : {}),
    },
  };
  return game;
}

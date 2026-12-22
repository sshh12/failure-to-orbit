/**
 * Feature discovery for the integration lab: which render packages of wave 2 exist in the tree right now,
 * and how to build their RenderFeatures.
 *
 * The packages may not import each other and may not exist yet, so nothing here is a static import. Vite's
 * `import.meta.glob` lists the `index.ts` files that are present when the page is served; a package that
 * has not landed is simply not in the map (no failed request, no error). Each package has one adapter that
 * calls its public factory the way its hand-off documents it. A factory that is missing or throws is
 * recorded in `problems` and the lab carries on with the features that did build, so one broken package
 * never hides the checks of the others.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import type { RenderContext, RenderFeature } from '@/core/contracts/render';
import type { LocalSession } from '@/core/contracts/session';
import type { PartSnapshot } from '@/core/contracts/sim';
import type { TerrainProvider } from '@/core/contracts/terrain';
import type { MfdPainter, NavballRenderer } from '@/core/contracts/ui';
import type { GpuHandle } from '@/core/gpu/device';

export const FEATURE_PACKAGES = ['terrain', 'giants', 'vehicle', 'cockpit', 'ocean', 'sky', 'atmosphere', 'vfx'] as const;
export type FeaturePackage = (typeof FEATURE_PACKAGES)[number];

type Module = Record<string, unknown>;
const RENDER_MODULES = import.meta.glob<Module>('/src/render/{terrain,giants,vehicle,cockpit,ocean,sky,atmosphere,vfx}/index.ts');
const SESSION_MODULES = import.meta.glob<Module>('/src/session/index.ts');
const VESSEL_MODULES = import.meta.glob<Module>('/src/sim/vessel/public.ts');

const modulePath = (p: FeaturePackage): string => `/src/render/${p}/index.ts`;

/** Packages whose public entry point exists in the tree. */
export function availablePackages(): FeaturePackage[] {
  return FEATURE_PACKAGES.filter((p) => modulePath(p) in RENDER_MODULES);
}

export const realSessionAvailable = (): boolean => '/src/session/index.ts' in SESSION_MODULES;

/** What an adapter gets to build its package's features. */
export interface FeatureEnv {
  defs: DefLibrary;
  sim: LocalSession;
  ctx: RenderContext;
  gpu: GpuHandle;
  /** The height authority (fetch tile source on the baked tiles); shared by terrain and the real sim. */
  terrain: TerrainProvider;
  /** The shared navball texture renderer and the MFD painter of src/ui (the cockpit's instruments). */
  navball: NavballRenderer;
  mfdPainter: MfdPainter;
  query: URLSearchParams;
}

export interface BuiltFeatures {
  /** In registration order. */
  features: RenderFeature[];
  /** Packages that contributed at least one feature. */
  loaded: FeaturePackage[];
  /** Package of every feature id (the budget table of ARCHITECTURE 17.1 is kept per package). */
  packageOf: Record<string, FeaturePackage>;
  /** Whatever each factory returned (debug handles, controls), keyed `<package>.<export>`. */
  handles: Record<string, unknown>;
  /** Missing exports, thrown errors, unexpected return shapes: `<package>: <what>`. */
  problems: string[];
}

const isFeature = (x: unknown): x is RenderFeature => typeof x === 'object' && x !== null && typeof (x as RenderFeature).id === 'string' && typeof (x as RenderFeature).init === 'function';

/** RenderFeatures out of a factory result: the result itself, a list, or its `feature` / `features` member. */
function featuresOf(result: unknown): RenderFeature[] {
  if (isFeature(result)) return [result];
  if (Array.isArray(result)) return result.filter(isFeature);
  if (typeof result === 'object' && result !== null) {
    const r = result as Record<string, unknown>;
    if (isFeature(r['feature'])) return [r['feature']];
    if (Array.isArray(r['features'])) return r['features'].filter(isFeature);
  }
  return [];
}

type Factory = (...args: unknown[]) => unknown;

interface FactoryCall {
  /** Exported factory name. */
  name: string;
  /** Arguments, as the package's hand-off documents them; `present` = the packages whose modules are loaded. */
  args(env: FeatureEnv, present: readonly FeaturePackage[]): unknown[];
}

/**
 * How each package is constructed, in registration order within the package. The lab registers packages
 * in the order of FEATURE_PACKAGES (opaque geometry first, vfx last); `RenderFeature.order` decides the
 * order inside each hook.
 */
const ADAPTERS: Record<FeaturePackage, FactoryCall[]> = {
  terrain: [{ name: 'createTerrainFeature', args: (env) => [env.ctx, () => env.terrain] }],
  // The decks and rings of the bodies without a surface (planet-render). The browser tests' page server serves
  // only the JSON files of /defs/: the maps are read from the server's own path to data/defs.
  giants: [{ name: 'createGiantsFeature', args: () => [{ mapsUrl: '/data/defs' }] }],
  vehicle: [
    // With a cockpit feature the capsule's windows are the cockpit's: its interior is scene geometry behind
    // its own transparent glazing, so the vehicle must not close them with its opaque outer panes while the
    // camera is outside. Whoever composes the app's features does the same.
    // (&norebase=ghosts: the origin test's switch, tests/browser/integration/origin.spec.ts part 3.)
    { name: 'createVesselVisualFeature', args: (env, present) => [{ exteriorGlass: !present.includes('cockpit'), debugNoGhostRebase: (env.query.get('norebase') ?? '').split(',').includes('ghosts') }] },
    { name: 'createSiteFeature', args: () => [] },
  ],
  cockpit: [{ name: 'createCockpitFeature', args: (env) => [env.ctx, { navball: env.navball, mfdPainter: env.mfdPainter }] }],
  ocean: [{ name: 'createOceanFeature', args: () => [] }],
  sky: [{ name: 'createSkyFeature', args: () => [] }],
  atmosphere: [{ name: 'createAtmosphereFeature', args: () => [] }],
  vfx: [{ name: 'createVfxFeature', args: (env) => [env.ctx] }],
};

/** Import the entry points of the wanted packages that exist. */
export async function importPackages(wanted: readonly FeaturePackage[]): Promise<{ modules: Partial<Record<FeaturePackage, Module>>; problems: string[] }> {
  const modules: Partial<Record<FeaturePackage, Module>> = {};
  const problems: string[] = [];
  await Promise.all(
    wanted.map(async (p) => {
      const load = RENDER_MODULES[modulePath(p)];
      if (!load) return;
      try {
        modules[p] = await load();
      } catch (e) {
        problems.push(`${p}: import failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }),
  );
  return { modules, problems };
}

/** Build the features of the imported packages. */
export function buildFeatures(modules: Partial<Record<FeaturePackage, Module>>, env: FeatureEnv): BuiltFeatures {
  const out: BuiltFeatures = { features: [], loaded: [], packageOf: {}, handles: {}, problems: [] };
  const present = FEATURE_PACKAGES.filter((p) => ADAPTERS[p].some((call) => typeof modules[p]?.[call.name] === 'function'));
  for (const p of FEATURE_PACKAGES) {
    const mod = modules[p];
    if (!mod) continue;
    let built = 0;
    for (const call of ADAPTERS[p]) {
      const factory = mod[call.name];
      if (typeof factory !== 'function') {
        const creators = Object.keys(mod).filter((k) => k.startsWith('create'));
        out.problems.push(`${p}: export ${call.name} not found (factories exported: ${creators.join(', ') || 'none'})`);
        continue;
      }
      try {
        const result = (factory as Factory)(...call.args(env, present));
        out.handles[`${p}.${call.name}`] = result;
        const features = featuresOf(result);
        if (features.length === 0) out.problems.push(`${p}: ${call.name} returned no RenderFeature`);
        out.features.push(...features);
        for (const feature of features) out.packageOf[feature.id] = p;
        built += features.length;
      } catch (e) {
        out.problems.push(`${p}: ${call.name} threw: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    if (built > 0) out.loaded.push(p);
  }
  return out;
}

/**
 * Parts of a real vehicle for the FakeSim (the vessel facade of src/sim/vessel): the stack as it is after
 * `stagesFired` entries of its stage list. Null with the reason in `problems` when the facade is missing or
 * refuses, so the lab falls back to the FakeSim's own placeholder parts.
 */
export async function realVesselParts(defs: DefLibrary, vehicleId: string, stagesFired: number, problems: string[]): Promise<{ parts: PartSnapshot[]; stageLabels: string[] } | null> {
  const load = VESSEL_MODULES['/src/sim/vessel/public.ts'];
  const vehicle = defs.vehicles[vehicleId];
  if (!load || !vehicle) {
    problems.push(`vessel: ${load ? `no vehicle "${vehicleId}" in the definitions` : 'src/sim/vessel/public.ts is not in the tree'}; the FakeSim flies its placeholder parts`);
    return null;
  }
  try {
    const mod = await load();
    const assemble = mod['assembleVessel'] as ((d: DefLibrary, id: string, o: { stagesAlreadyFired?: number }) => unknown) | undefined;
    const snapshots = mod['vesselPartSnapshots'] as ((v: unknown) => PartSnapshot[]) | undefined;
    if (typeof assemble !== 'function' || typeof snapshots !== 'function') throw new Error('assembleVessel / vesselPartSnapshots are not exported');
    const fired = Math.max(0, Math.min(vehicle.stages.length, stagesFired));
    return { parts: snapshots(assemble(defs, vehicleId, { stagesAlreadyFired: fired })), stageLabels: vehicle.stages.map((s) => s.label) };
  } catch (e) {
    problems.push(`vessel: ${e instanceof Error ? e.message : String(e)}; the FakeSim flies its placeholder parts`);
    return null;
  }
}

export type CreateSession = (defs: DefLibrary, scenarioId: string, opts: { terrain: TerrainProvider }) => LocalSession;

/** `createSession` of src/session (the session of the real simulation), or null when it is not in the tree yet. */
export async function importRealSession(): Promise<CreateSession | null> {
  const load = SESSION_MODULES['/src/session/index.ts'];
  if (!load) return null;
  const mod = await load();
  const create = mod['createSession'];
  return typeof create === 'function' ? (create as CreateSession) : null;
}

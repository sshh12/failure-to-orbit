/**
 * Lab: THE START OF A STAGE ON THE RENDER CORE, and the creation of the deferred lighting measured alone
 * (tests/browser/render-core/lightingStart.perf.spec.ts).
 *
 * The page starts the terrain's and the ocean's features as the app's first stage does: side by side, a turn
 * of the event loop between the beginnings of two starts, the terrain's height authority answered late (the
 * app's terrain start waits for the boot pack there). Both replace default chunks that the core's deferred
 * lighting includes - the ocean in the first statements of its start, the terrain behind its first reads -
 * so the page shows WHEN THE LIGHTING'S PIPELINE IS CREATED AND HOW OFTEN, with the host's calls and without.
 *
 *   features=terrain,ocean   the features that start (default both; `features=` for none: the core alone)
 *   side=0                   one start after the other (the labs' and the direct path's order); default side by side
 *   stage=1                  the host's calls: `renderer.stageBegins()` before the first start and
 *                            `renderer.stageRegistered()` when the defaults have been replaced; default: no call
 *   wait=<ms>                how long the terrain's height authority takes to answer (default 1000)
 *   corelighting=sites|loop  the form of the lighting's shader (RendererOptions.lightingForm)
 *   plus the lab kit's own (scene=, the camera's, deterministic=1, ...).
 *
 * Marks in the page's performance timeline: `start.stageBegins`, `start.stageRegistered`, `start.register:<chunk>`
 * for every chunk registered from the stage's beginning on, and the kit's `lab.start:<feature id>` measures.
 *
 * `window.__start.compile(variant)`: create the lighting's pipeline ALONE from its source in a form, with text
 * edits (a measurement: what a part of the source costs the browser's compiler), each time from a source the
 * device has not seen.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import type { RenderContext, RenderFeature } from '@/core/contracts/render';
import type { TerrainProvider } from '@/core/contracts/terrain';
import { fetchDefSource } from '@/core/defs/fetchSource';
import { loadDefs } from '@/core/defs/loader';
import type { FakeScene } from '@/core/fakes/fakeSim';
import type { CoreRenderer, LightingForm } from '@/render/core';
import { createLabApp, type LabApp } from '@/render/core/lab';
import { createFetchTileSource, createTerrainProvider } from '@/terrain';

/** A measurement of the lighting's creation: its source in a form, with these texts replaced. */
export interface StartVariant {
  name: string;
  form?: LightingForm;
  /** [from, to]: every occurrence of `from` in the expanded source becomes `to` (it must occur). */
  edits?: [string, string][];
}

export interface StartCompile {
  name: string;
  form: LightingForm;
  /** The expanded source: characters and lines. */
  chars: number;
  lines: number;
  /** How often each edit's text was found. */
  replaced: number[];
  /** From `createShaderModule` to its compilation info (the browser's front end), ms. */
  moduleMs: number;
  /** From `createRenderPipelineAsync` to the pipeline (the backend's compiler, on a worker thread), ms. */
  pipelineMs: number;
  error: string | null;
}

/** One pipeline of `StartLab.together`: from the common beginning to its pipeline, ms. */
export interface StartTogether {
  name: 'lighting' | 'surface';
  chars: number;
  pipelineMs: number;
  error: string | null;
}

export interface StartLab {
  features: string[];
  staged: boolean;
  sideBySide: boolean;
  /** The versions of the three default chunks (1 = the core's default). */
  defaults(): Record<string, number>;
  compile(variant: StartVariant): Promise<StartCompile>;
  /**
   * Create pipelines from sources the device has not seen, ALL BEGUN IN THE SAME TURN (their modules made and
   * compiled first, so that what is timed is the pipelines' creation alone): `lighting`, the core's deferred
   * lighting as the stage has it, and `surface`, the ocean's `ocean.surface` (its feature must be on the page).
   * One name: that pipeline alone. The first-frame round's item 1(c): do the two compile one behind the other?
   */
  together(names: readonly ('lighting' | 'surface')[]): Promise<StartTogether[]>;
}

/** The ocean feature's debug hook the lab reads (src/render/ocean `OceanDebug.surfaceProbe`). */
interface SurfaceProbeOwner {
  debug: { surfaceProbe(): { label: string; wgsl: string; descriptor: (module: GPUShaderModule) => GPURenderPipelineDescriptor } };
}

declare global {
  interface Window {
    __start?: StartLab;
  }
}

const RENDER_MODULES = import.meta.glob<Record<string, unknown>>('/src/render/{terrain,ocean}/index.ts');
const DEFAULT_CHUNKS = ['brdf_terrain', 'brdf_regolith', 'brdf_water'] as const;

const query = new URLSearchParams(location.search);
const wanted = (query.get('features') ?? 'terrain,ocean').split(',').filter((n) => n === 'terrain' || n === 'ocean');
const staged = query.get('stage') === '1';
const sideBySide = query.get('side') !== '0';
const waitMs = Math.max(0, Number(query.get('wait') ?? '1000') || 0);

/** A turn of the event loop (a message of a channel of its own, as the app's taskTurn). */
const turn = (): Promise<void> =>
  new Promise((resolve) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      resolve();
    };
    channel.port2.postMessage(0);
  });

/** The default chunks that the page's features replace in this library (the terrain: by the surfaces of the bodies with terrain). */
function replacedDefaults(defs: DefLibrary): string[] {
  const out: string[] = [];
  if (wanted.includes('terrain')) {
    const surfaces = Object.values(defs.bodies).filter((b) => b.terrain && b.render.surface);
    if (surfaces.some((b) => b.render.surface!.brdf !== 'hapke')) out.push('brdf_terrain');
    if (surfaces.some((b) => b.render.surface!.brdf === 'hapke')) out.push('brdf_regolith');
  }
  if (wanted.includes('ocean')) out.push('brdf_water');
  return out;
}

async function boot(): Promise<void> {
  const canvas = document.getElementById('viewport') as HTMLCanvasElement;
  const info = document.getElementById('info') as HTMLDivElement;
  const defs = await loadDefs(fetchDefSource());
  // The packages' modules and the height authority exist before any start: a start's time is its own.
  const terrainModule = wanted.includes('terrain') ? await RENDER_MODULES['/src/render/terrain/index.ts']?.() : undefined;
  const oceanModule = wanted.includes('ocean') ? await RENDER_MODULES['/src/render/ocean/index.ts']?.() : undefined;
  const provider: TerrainProvider | null = terrainModule ? await createTerrainProvider(defs, createFetchTileSource('/tiles')) : null;
  let seed = Math.floor(Date.now() % 1e6);
  let oceanFeature: SurfaceProbeOwner | null = null;

  const app: LabApp = await createLabApp({
    canvas,
    name: 'render-core-start',
    defs,
    // Ready when `window.__start` is there.
    autoReady: false,
    scene: (query.get('scene') as FakeScene | null) ?? 'pad',
    features: (_defs, _sim, ctx: RenderContext): RenderFeature[] => {
      const list: RenderFeature[] = [];
      // The app's registration order: the terrain, then the ocean.
      const createTerrain = terrainModule?.['createTerrainFeature'] as ((c: RenderContext, factory: () => Promise<TerrainProvider>) => RenderFeature) | undefined;
      const createOcean = oceanModule?.['createOceanFeature'] as (() => RenderFeature) | undefined;
      if (createTerrain && provider) list.push(createTerrain(ctx, () => new Promise((resolve) => setTimeout(() => resolve(provider), waitMs))));
      if (createOcean) {
        const ocean = createOcean();
        oceanFeature = ocean as unknown as SurfaceProbeOwner;
        list.push(ocean);
      }
      return list;
    },
    startFeatures: async (renderer: CoreRenderer, features, start) => {
      const lib = renderer.core.shaders;
      const register = lib.register.bind(lib);
      lib.register = (name, wgsl) => {
        performance.mark(`start.register:${name}`);
        register(name, wgsl);
      };
      if (!sideBySide) {
        for (const f of features) await start(f);
        return;
      }
      if (staged) {
        performance.mark('start.stageBegins');
        renderer.stageBegins();
      }
      const starts: Promise<void>[] = [];
      for (let i = 0; i < features.length; i++) {
        starts.push(start(features[i]!));
        if (i < features.length - 1) await turn();
      }
      if (staged) {
        // The host's word: every feature of the stage that replaces a default has registered its own.
        const names = replacedDefaults(defs);
        const from = performance.now();
        while (names.some((n) => lib.chunkVersion(n) < 2)) {
          if (performance.now() - from > 120_000) throw new Error(`the start lab: not replaced after two minutes: ${names.filter((n) => lib.chunkVersion(n) < 2).join(', ')}`);
          await turn();
        }
        performance.mark('start.stageRegistered');
        renderer.stageRegistered();
      }
      await Promise.all(starts);
    },
  });

  const device = app.gpu.device;
  const lib = app.renderer.core.shaders;
  window.__start = {
    features: app.renderer.featureOrder(),
    staged,
    sideBySide,
    defaults: () => Object.fromEntries(DEFAULT_CHUNKS.map((n) => [n, lib.chunkVersion(n)])),
    async compile(variant) {
      const form = variant.form ?? app.renderer.lightingForm;
      const probe = app.renderer.lightingProbe(form);
      let code = lib.expand(probe.label, probe.wgsl).code;
      const replaced: number[] = [];
      for (const [from, to] of variant.edits ?? []) {
        const n = code.split(from).length - 1;
        if (n === 0) throw new Error(`the start lab: variant "${variant.name}" has nothing to replace: ${from}`);
        replaced.push(n);
        code = code.split(from).join(to);
      }
      // A source no cache of the device answers: a constant of its own in the result.
      const result = 'lit * frame.exposure.x + emissive * emissiveScale';
      if (code.split(result).length !== 2) throw new Error('the start lab: the result line of the lighting shader is not where it was');
      code = code.replace(result, `${result} + vec3f(${(1e-30 * ++seed).toExponential(6)})`);
      const label = `start.${variant.name}`;
      device.pushErrorScope('validation');
      const t0 = performance.now();
      const module = device.createShaderModule({ label, code });
      const messages = (await module.getCompilationInfo()).messages.filter((m) => m.type === 'error');
      const t1 = performance.now();
      let error: string | null = messages.length > 0 ? `${messages[0]!.lineNum}:${messages[0]!.linePos}: ${messages[0]!.message}` : null;
      try {
        await device.createRenderPipelineAsync({ ...probe.descriptor(module), label });
      } catch (e) {
        error ??= e instanceof Error ? e.message : String(e);
      }
      const t2 = performance.now();
      const scope = await device.popErrorScope();
      error ??= scope ? scope.message : null;
      return { name: variant.name, form, chars: code.length, lines: code.split('\n').length, replaced, moduleMs: t1 - t0, pipelineMs: t2 - t1, error };
    },
    async together(names) {
      // Each source made fresh by a constant of its own in its result (no cache of the device answers it).
      const fresh = (name: 'lighting' | 'surface'): { label: string; code: string; descriptor: (module: GPUShaderModule) => GPURenderPipelineDescriptor } => {
        const probe = name === 'lighting' ? app.renderer.lightingProbe() : oceanFeature?.debug.surfaceProbe();
        if (!probe) throw new Error('the start lab: together(surface) needs the ocean on the page (features=...,ocean)');
        const result = name === 'lighting' ? 'lit * frame.exposure.x + emissive * emissiveScale' : 'writeHdr(lit * frame.exposure.x) * opacity';
        const code = lib.expand(probe.label, probe.wgsl).code;
        if (code.split(result).length !== 2) throw new Error(`the start lab: the result line of ${probe.label} is not where it was`);
        const constant = `vec3f(${(1e-30 * ++seed).toExponential(6)})`;
        const edited = name === 'lighting' ? code.replace(result, `${result} + ${constant}`) : code.replace(result, `writeHdr(lit * frame.exposure.x + ${constant}) * opacity`);
        return { label: `start.together.${name}`, code: edited, descriptor: probe.descriptor };
      };
      const sources = names.map((n) => ({ name: n, ...fresh(n) }));
      device.pushErrorScope('validation');
      const modules = sources.map((s) => device.createShaderModule({ label: s.label, code: s.code }));
      const infos = await Promise.all(modules.map((m) => m.getCompilationInfo()));
      // One turn: every creation begun before any is waited for.
      const t0 = performance.now();
      const made = sources.map((s, i) =>
        device.createRenderPipelineAsync({ ...s.descriptor(modules[i]!), label: s.label }).then(
          () => ({ ms: performance.now() - t0, error: null as string | null }),
          (e: unknown) => ({ ms: performance.now() - t0, error: e instanceof Error ? e.message : String(e) }),
        ),
      );
      const ends = await Promise.all(made);
      const scope = await device.popErrorScope();
      return sources.map((s, i) => {
        const compileError = infos[i]!.messages.find((m) => m.type === 'error');
        return { name: s.name, chars: s.code.length, pipelineMs: ends[i]!.ms, error: compileError ? `${compileError.lineNum}:${compileError.linePos}: ${compileError.message}` : (ends[i]!.error ?? (scope ? scope.message : null)) };
      });
    },
  };
  info.textContent = `the start of a stage: ${app.renderer.featureOrder().join(', ') || 'the core alone'} · ${sideBySide ? 'side by side' : 'one after the other'}${staged ? " · with the host's calls" : ''} · lighting '${app.renderer.lightingForm}'`;
  app.testApi.markReady(app.testApi.api.errors.length === 0);
}

boot().catch((e: unknown) => console.error(`the start lab: ${e instanceof Error ? e.message : String(e)}`));

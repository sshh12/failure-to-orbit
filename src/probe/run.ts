/**
 * The probe's run: five steps on the renderer the game draws with. What is asked for over the network is there before the clock
 * of a step starts. Nothing here touches the page: what it needs of it comes in as `World`, so that a phone's device in Node
 * goes the same way.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import type { TileSource, TileSourceSpec } from '@/core/contracts/terrain';
import type { GpuHandle } from '@/core/gpu/device';
import { createLiteRenderer, FIRST_PIPELINES, LITE_PIPELINES, type LiteRenderer } from '@/render/lite';
import type { LiteCraft } from '@/render/lite/craft';
import { createNavballRenderer } from '@/ui/navball/navballRenderer';
import { note, spread, tenth, type Report, type Room, type Who } from './report';
import { saltShaders } from './salt';
import { PICTURES, stageOf, type Picture, type Stage } from './stage';
import { createStandIns, type StandIns } from './standIns';

export interface Switches {
  /** One step alone, with what it stands on; null: all. */
  step: number | null;
  megapixels: number;
  minutes: number;
}

export interface World {
  canvas: HTMLCanvasElement;
  /** Size of the picture on the screen, px. */
  size(): [number, number];
  /** What crosses the network before the first step. */
  load(): Promise<{ defs: DefLibrary; build: string | null; tileSource: TileSourceSpec; makeSource(spec: TileSourceSpec): TileSource; readerReady?: Promise<void> }>;
  /** Craft and sites as the game draws them. */
  craft(renderer: LiteRenderer, defs: DefLibrary): Promise<LiteCraft>;
  openGpu(onError: (message: string) => void): Promise<GpuHandle>;
  who(gpu: GpuHandle | null, why: string | null): Who;
  now(): number;
  /** The next frame of the screen; its time, ms. */
  frame(): Promise<number>;
  /** Milliseconds the page has not been on the screen. */
  away(): number;
  /** What is being done, for the person who looks. */
  tell(step: number, text: string): void;
  keep(report: Report): void;
}

export const MB = 1048576;
/** Seconds: of a picture that is measured, of the longest wait for one, of a row of the ten minutes, of a step up in memory. */
const PICTURE_S = 3;
const LOAD_S = 20;
/** Frames in a row with nothing on its way: what a frame asks for is asked for a frame later. */
const CALM = 10;
const ROW_S = 10;
const ROWS_MOST = 60;
const TAKE_S = 3.6;
const TAKE_MB = 32;
const TAKE_MOST_MB = 512;

const NAMES: Record<Picture['id'], string> = { deck: 'a deck at sea', pad: 'the pad', town: 'a town from outside', inside: 'a town from inside', orbit: 'a craft in orbit', people: 'thirty people' };

/** Everything the frames of a stretch of time took. */
interface Watched {
  frames: number[];
  script: number[];
}

export async function runProbe(world: World, switches: Switches, report: Report, salt: number): Promise<Report> {
  const at = (step: number, doing: string, shown = doing): void => {
    report.at = doing;
    report.away = Math.round(world.away() / 1000);
    world.keep(report);
    world.tell(step, shown);
  };
  const wanted = (step: number): boolean => switches.step === null || switches.step === step;
  const done = (): Report => {
    report.at = null;
    report.away = Math.round(world.away() / 1000);
    world.keep(report);
    return report;
  };

  // ------------------------------------------------------------------------------------------------ 1: who
  at(1, 'looking at this device');
  let lost = false;
  let gpu: GpuHandle;
  try {
    gpu = await world.openGpu((message) => report.at !== null && note(report, message));
  } catch (e) {
    report.who = world.who(null, textOfError(e));
    return done();
  }
  const { device } = gpu;
  void device.lost.then(() => (lost = true));
  report.who = world.who(gpu, null);
  {
    const beats: number[] = [];
    let before = await world.frame();
    for (let i = 0; i < 60; i++) {
      const t = await world.frame();
      beats.push(t - before);
      before = t;
    }
    report.who.beat = spread(beats)[0];
  }

  at(1, 'fetching the world');
  let renderer: LiteRenderer | null = null;
  let taken: GPUTexture[] = [];
  try {
    const { defs, build, tileSource, makeSource, readerReady } = await world.load();
    report.build = build;
    const stage: Stage = stageOf(defs);
    await readerReady;

    // -------------------------------------------------------------------------------------- 2: cold pipelines
    at(2, 'compiling for the first time');
    const asked = countPipelines(device);
    saltShaders(device, salt);
    const r = (renderer = await createLiteRenderer(world.canvas, gpu, defs, { onError: (m) => note(report, m), tileSource, makeSource, readerReady, scenePixels: switches.megapixels * 1e6 }));
    const standIns: StandIns = createStandIns(r);
    await r.addFeature(standIns);
    /** The next frame's time, on a clock that stands while the page is away. */
    const next = async (): Promise<number> => (await world.frame()) - world.away();
    let clock = await next();
    /** When the camera of a picture set out; null: it stands. */
    let began: number | null = null;
    /** Draw one frame of a picture when the screen asks for it, and say how long the last one stood and what the script took. */
    const draw = async (picture: Picture, watched?: Watched): Promise<void> => {
      const away = world.away();
      const t = await next();
      if (lost) throw new Error('the graphics device was lost');
      const dt = t - clock;
      clock = t;
      r.resize(...world.size());
      const from = world.now();
      r.render(picture.snapshot, picture.camera(began === null ? 0 : (t - began) / 1000), [], Math.min(dt / 1000, 0.1));
      // (A frame that waited for its page to come back says nothing of the device.)
      if (watched && world.away() === away) {
        watched.frames.push(dt);
        watched.script.push(world.now() - from);
      }
    };
    /** Milliseconds from the start of a frame until the graphics has drawn it. */
    const drawnThrough = async (picture: Picture): Promise<number> => {
      await world.frame();
      const from = world.now();
      r.resize(...world.size());
      r.render(picture.snapshot, picture.camera(0), [], 0.016);
      await device.queue.onSubmittedWorkDone();
      return Math.round(world.now() - from);
    };

    standIns.show(stage.pictures.town);
    let from = world.now();
    await r.pipelines.create(FIRST_PIPELINES);
    const firstMs = world.now() - from;
    const first: [number, number, number] = [asked.count(), Math.round(firstMs), await drawnThrough(stage.pictures.town)];
    from = world.now();
    const rest = r.pipelines.create(LITE_PIPELINES);
    // The ball of a cockpit has a program of its own beside the renderer's, which every flight needs as well.
    const ball = createNavballRenderer(gpu, { format: gpu.canvasFormat, asyncPipelines: true, memory: r.memory.beside, textureScale: 0.5 });
    const { navball } = stage.pictures.town.snapshot;
    const drawBall = (): void => {
      const encoder = device.createCommandEncoder({ label: 'probe.ball' });
      ball.renderState(encoder, navball);
      ball.renderTo(encoder, navball, ball.view, gpu.canvasFormat, 512, { instrument: true });
      device.queue.submit([encoder.finish()]);
    };
    drawBall();
    await rest;
    await asked.settled();
    const restMs = world.now() - from;
    drawBall();
    const all: [number, number, number] = [asked.count(), Math.round(firstMs + restMs), await drawnThrough(stage.pictures.town)];
    if (wanted(2)) report.cold = { first, all };

    // --------------------------------------------------------------------------------------------- 3: pictures
    if (switches.step === null || switches.step > 2) {
      at(3, 'getting craft and pads ready');
      const craft = await world.craft(r, defs);
      for (const feature of [craft.vessels, craft.site, craft.effects]) await r.addFeature(feature);
    }
    const shown = async (picture: Picture, seconds: number, watched: Watched): Promise<void> => {
      began ??= clock;
      for (const until = clock + seconds * 1000; clock < until; ) await draw(picture, watched);
    };
    /** Show a picture, its camera standing, until all of it is there; seconds, or null when it never was. */
    const loaded = async (picture: Picture): Promise<number | null> => {
      standIns.show(picture);
      began = null;
      const from = (clock = await next());
      let calm = 0;
      while (clock - from < LOAD_S * 1000) {
        await draw(picture);
        calm = r.isIdle() ? calm + 1 : 0;
        if (calm > CALM) return tenth((clock - from) / 1000);
      }
      note(report, `${picture.id}: still busy with ${r.busy().join(', ')}`);
      return null;
    };
    if (wanted(3)) {
      for (const id of PICTURES) {
        const picture = stage.pictures[id];
        at(3, `drawing ${NAMES[id]}`);
        const ready = await loaded(picture);
        const watched: Watched = { frames: [], script: [] };
        r.resetPerf();
        await shown(picture, PICTURE_S, watched);
        const { counters, gpu: passes } = r.perfSnapshot();
        const counted = (name: string): number => Math.round(counters[name] ?? 0);
        report.pictures.push({ id, frame: spread(watched.frames), script: spread(watched.script), gpu: passes.p50 > 0 ? tenth(passes.p50) : null, draws: counted('draws'), triangles: counted('triangles'), tiles: counted('tiles'), memory: counted('memoryMB'), loaded: ready });
      }
    }

    // ------------------------------------------------------------------------------------------ 4: ten minutes
    if (wanted(4)) {
      const { minutes, megapixels } = switches;
      at(4, 'getting the walk through the town ready');
      await loaded(stage.walk);
      const total = minutes * 60;
      const every = Math.max(Math.min(ROW_S, total), total / ROWS_MOST);
      const long = (report.long = { megapixels, minutes, every: tenth(every), rows: [] as [number, number, number, number][] });
      const rows = Math.round(total / every);
      for (let i = 0; i < rows; i++) {
        const left = Math.round(total - i * every);
        at(4, `walking through the town, ${tenth((i * every) / 60)} of ${minutes} minutes`, `walking through a town: ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')} left`);
        const watched: Watched = { frames: [], script: [] };
        await shown(stage.walk, every, watched);
        long.rows.push([...spread(watched.frames), spread(watched.script)[0]]);
      }
    }

    // ----------------------------------------------------------------------------------------- 5: room to spare
    if (wanted(5)) {
      at(5, 'getting the town ready');
      await loaded(stage.walk);
      const room: Room = (report.room = { held: 0, of: TAKE_MOST_MB, ended: null, frame: null });
      const watched: Watched = { frames: [], script: [] };
      while (room.held < room.of && !room.ended) {
        // Kept before it is tried: where the system takes the page away, this is the last word of it.
        at(5, `holding ${room.held} MB more and taking ${TAKE_MB}`, `room to spare: ${room.held + TAKE_MB} of ${room.of} MB`);
        const got = await take(device, TAKE_MB);
        taken = taken.concat(got.textures);
        if (got.refused !== null) {
          note(report, got.refused);
          room.ended = 'refused';
          break;
        }
        await shown(stage.walk, TAKE_S, watched).catch((e: unknown) => {
          if (!lost) throw e;
          room.ended = 'graphics lost';
        });
        if (!lost) room.held += TAKE_MB;
      }
      room.ended ??= 'all taken';
      room.frame = spread(watched.frames);
    }
  } catch (e) {
    note(report, `${report.at}: ${textOfError(e)}`);
  }
  for (const t of taken) t.destroy();
  renderer?.dispose();
  done();
  device.destroy();
  return report;
}

const textOfError = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Counts what is compiled on a device from here on, whoever asks for it. */
function countPipelines(device: GPUDevice): { count(): number; settled(): Promise<unknown> } {
  const asked: Promise<unknown>[] = [];
  const create = device.createRenderPipelineAsync.bind(device);
  device.createRenderPipelineAsync = (d) => {
    const made = create(d);
    asked.push(made);
    return made;
  };
  return { count: () => asked.length, settled: () => Promise.all(asked) };
}

/** Textures of so many MB with something in every texel: memory a phone only promises is not taken. */
async function take(device: GPUDevice, mb: number): Promise<{ textures: GPUTexture[]; refused: string | null }> {
  const side = 2048;
  const rows = 128;
  const some = new Uint32Array(side * rows);
  for (let i = 0, n = 1; i < some.length; i++) some[i] = n = (Math.imul(n, 1664525) + 1013904223) >>> 0;
  device.pushErrorScope('out-of-memory');
  const textures: GPUTexture[] = [];
  for (let have = 0; have < mb; have += (side * side * 4) / MB) {
    const texture = device.createTexture({ label: 'probe.room', size: [side, side], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    for (let y = 0; y < side; y += rows) device.queue.writeTexture({ texture, origin: [0, y] }, some, { bytesPerRow: side * 4 }, [side, rows]);
    textures.push(texture);
  }
  await device.queue.onSubmittedWorkDone();
  const error = await device.popErrorScope().catch((e: unknown) => new Error(textOfError(e)));
  return { textures, refused: error?.message ?? null };
}

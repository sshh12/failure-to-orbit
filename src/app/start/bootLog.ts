/**
 * What the page keeps of its start and of the frames that came late: the numbers of the test hooks and of a cold start's
 * record. Nothing here changes what the page does.
 */
import type { IntakeStats } from '@/terrain/intake';
import type { TextureUploadFrame } from '@/render/core';
import type { GameCore } from '../gamePart';
import type { StartStage } from '../stagedStart';

/**
 * The boot on the page's clock (ms since the navigation): the render core's making; each feature's start with
 * its stage - 'first': before the first frame (the menu path: the title's picture's features, side by side, so
 * their windows overlap; the direct path: every feature, one after the other), 'behind': behind the first frame,
 * one at a time - with the shader modules created in its window (side by side: by whoever) and how many were
 * still compiling when it was over; the boot pack (asked for, with the reader); the graphics profile (the table
 * and the canvas's settle begun at `from`, beside the starts; the canvas settled; the profile applied by `to`);
 * the wait for the pipelines made ahead of the first frame (`renderer.warm()` of what has started by then); the
 * first frame; the starts behind it from the first to the last; the moment the key is offered, and the moment the
 * picture is final; the shader modules created and compiling at each change (`[ms, created, compiling]`); and THE
 * DISPLAY'S FRAME INTERVALS from the first frame until FRAMES_AFTER_PICTURE_MS after the picture is final (`[the
 * frame's time, its interval]`).
 */
export interface BootTimeline {
  core: { from: number; to: number; shaderModules: number };
  features: { id: string; package: string; stage: StartStage; from: number; to: number; shaderModules: number; compilingAtEnd: number }[];
  bootPack: { from: number; to: number } | null;
  graphics: { from: number; settledAt: number | null; to: number } | null;
  warm: { from: number; to: number } | null;
  firstFrame: number | null;
  behind: { from: number; to: number } | null;
  play: number | null;
  picture: number | null;
  compilations: [number, number, number][];
  frames: [number, number][];
}

/** How long after the picture is final the boot's timeline keeps the display's frame intervals, ms, and how many at most. */
const FRAMES_AFTER_PICTURE_MS = 6000;
const BOOT_FRAMES_MAX = 20_000;
/** A display interval counts as long from here, ms (two periods of a 60 Hz display: a frame the display showed twice). */
const LONG_INTERVAL_MS = 33;
/** Long intervals kept (the latest). */
const LONG_INTERVALS = 512;

/**
 * A FRAME THAT CAME LATE, WITH WHAT THE PAGE KNOWS OF THE WAIT. Noted at the beginning of the late frame, from counters read
 * every frame: `...Before` is the value at the end of the frame before, the other the value now, so their difference is
 * what happened in the interval.
 */
export interface LongInterval {
  /** Frames presented before this one. */
  frame: number;
  /** The frame's time on the page's clock (the callback's time stamp), ms. */
  at: number;
  /** The display's interval that ended with this frame, ms. */
  ms: number;
  /** The menu's screen (the shell's state in its own words; null on the direct path) and the frames it has been on the page (1 = this is its first frame). */
  screen: string | null;
  framesOnScreen: number | null;
  /** What the height authority asked of its source and what the source has answered (reads and bytes). */
  heights: { asked: number; answeredBefore: number; answered: number; bytesBefore: number; bytes: number };
  /** The height authority's intake now (`terrain.diagnostics().intake`); null when the authority was given no turn. */
  intake: IntakeStats | null;
  /** Model textures: loads outstanding and loads begun so far. */
  textures: { pendingBefore: number; pending: number; totalBefore: number; total: number };
  /** Shader modules and pipelines created ahead: outstanding, and begun so far. */
  shaders: { pendingBefore: number; pending: number; totalBefore: number; total: number };
  /** Main-thread time of the frame function before this one, ms. */
  previousFrameMs: number;
  /** The slice of the launch's rehearsal taken after the frame before this one, if one was: its phase and its time, ms (launchRehearsal.ts). */
  rehearsal?: { phase: string; sliceMs: number };
  /** What the mesh store handed to the GPU in the frames of the interval, by texture and by feature: each frame's bytes against its budget. */
  uploads: TextureUploadFrame[];
}

export interface BootLog {
  readonly timeline: BootTimeline;
  /** The renderer exists: its making is noted, and its shader modules are counted until the picture is final. */
  rendererMade(): void;
  pictureFinal(): void;
  /** At the beginning of a frame: the display's interval that ended with it, and the rehearsal's slice taken in it. */
  interval(now: number, ms: number, slice: LongInterval['rehearsal'] | null): void;
  /** At its end: the counters the next interval is told against. */
  frameEnded(functionMs: number): void;
  late(): LongInterval[];
  stop(): void;
}

/** `play`: when the title had its key; null on the direct path. */
export function createBootLog(g: GameCore, play: number | null): BootLog {
  const { delivery } = g.deps;
  const timeline: BootTimeline = { core: { from: performance.now(), to: 0, shaderModules: 0 }, features: [], bootPack: null, graphics: null, warm: null, firstFrame: null, behind: null, play, picture: null, compilations: [], frames: [] };
  // (Asked for here, when the title is on the page, or by the boot before: it is one request.)
  const packFrom = performance.now();
  void delivery.begin().then(
    () => {
      // (A page that takes no pack has none in its timeline. The request began with the boot: its own time says when.)
      const taken = delivery.report().bootPack;
      if (taken) timeline.bootPack = { from: Math.min(packFrom, performance.now() - taken.ms), to: performance.now() };
    },
    () => undefined,
  );
  const NOTHING = { pending: 0, total: 0 };
  const textures = (): { pending: number; total: number } => g.picture?.work.meshes.loads() ?? NOTHING;
  const shaders = (): { pending: number; total: number } => g.picture?.work.shaders.compilations() ?? NOTHING;
  const seen = { answered: 0, bytes: 0, texturesPending: 0, texturesTotal: 0, shadersPending: 0, shadersTotal: 0, functionMs: 0 };
  /** The menu's screen as the shell's machine states it, and the frame it was first seen in. */
  const screen = { main: '', tab: '', step: '', overlay: null as string | null, lock: null as string | null, since: 0 };
  const lateFrames: LongInterval[] = [];
  let sampling: ReturnType<typeof setInterval> | undefined;
  const sample = (): void => {
    const c = shaders();
    const last = timeline.compilations[timeline.compilations.length - 1];
    if (!last || last[1] !== c.total || last[2] !== c.pending) timeline.compilations.push([Math.round(performance.now()), c.total, c.pending]);
  };

  return {
    timeline,
    rendererMade() {
      if (g.picture) timeline.core = { ...g.picture.made };
      sample();
      sampling = setInterval(sample, 100);
    },
    pictureFinal() {
      timeline.picture = performance.now();
      sample();
      clearInterval(sampling);
    },
    interval(now, ms, slice) {
      // (The first frame's "interval" began when the loop was made: it is no display interval.)
      if (g.frames === 0) return;
      if (timeline.frames.length < BOOT_FRAMES_MAX && (timeline.picture === null || now - timeline.picture <= FRAMES_AFTER_PICTURE_MS)) timeline.frames.push([now, ms]);
      if (ms < LONG_INTERVAL_MS) return;
      const h = delivery.heights;
      const t = textures();
      const c = shaders();
      const { menu } = g;
      lateFrames.push({
        frame: g.frames,
        at: now,
        ms,
        screen: menu ? ((menu.shell.hooks() as { state?: string }).state ?? null) : null,
        framesOnScreen: menu ? g.frames - screen.since + 1 : null,
        heights: { asked: h.asked, answeredBefore: seen.answered, answered: h.answered, bytesBefore: seen.bytes, bytes: h.bytes },
        intake: g.terrain?.diagnostics().intake ?? null,
        textures: { pendingBefore: seen.texturesPending, pending: t.pending, totalBefore: seen.texturesTotal, total: t.total },
        shaders: { pendingBefore: seen.shadersPending, pending: c.pending, totalBefore: seen.shadersTotal, total: c.total },
        previousFrameMs: seen.functionMs,
        ...(slice ? { rehearsal: slice } : {}),
        // (The frame before the interval began at `now - ms`; its writes are stamped inside it.)
        uploads: g.picture?.work.meshes.textureWrites(now - ms) ?? [],
      });
      if (lateFrames.length > LONG_INTERVALS) lateFrames.shift();
    },
    frameEnded(functionMs) {
      const h = delivery.heights;
      const t = textures();
      const c = shaders();
      Object.assign(seen, { answered: h.answered, bytes: h.bytes, texturesPending: t.pending, texturesTotal: t.total, shadersPending: c.pending, shadersTotal: c.total, functionMs });
      const s = g.menu?.shell.machine.state();
      if (!s || (s.main === screen.main && s.tab === screen.tab && s.step === screen.step && s.overlay === screen.overlay && s.lock === screen.lock)) return;
      // (Seen at the end of frame `g.frames`: the screen's first frame on the display is the next one.)
      Object.assign(screen, { main: s.main, tab: s.tab, step: s.step, overlay: s.overlay, lock: s.lock, since: g.frames + 1 });
    },
    late: () => lateFrames.map((l) => structuredClone(l)),
    stop: () => clearInterval(sampling),
  };
}

/**
 * The boot's progress on the MENU path ("there is never a loading screen"): the same steps the
 * loading screen of the direct path shows (loading.ts), kept without a screen. The title's status line reports
 * them in the player's words (`steps()`, the shell's `BootProgress`), and Play opens when the last one is done.
 *
 * It is a `LoadingScreen` to the game (game.ts reports its steps to either), so the frames before the title's
 * view is final are the same frames on both paths: the simulation held, the keys ignored, the terrain's upload
 * budget lifted. Nothing fades here: `reveal` ends it at once.
 */
import type { BootStep } from '@/shell';
import { LOAD_STEPS, type LoadingReport, type LoadingScreen, type LoadStepId, type LoadStepReport, type RevealRecord, type StepProgress } from './loading';

/** The steps in the player's words, in the order the title's status line names them. */
const WORDS: Record<LoadStepId, string> = {
  gpu: 'Starting the graphics device',
  defs: 'Loading craft and sites',
  sim: 'Preparing the launch site',
  pipelines: 'Building the scene',
  sky: 'Loading the sky',
  atmosphere: 'Loading the air and the clouds',
  models: 'Loading the craft and the pads',
  audio: 'Loading the sound',
  terrain: 'Loading the ground',
  view: 'Opening the view from orbit',
};

export interface BootProgressTracker extends LoadingScreen {
  /** The steps as the title's status line reports them (the shell's `BootProgress.steps`). */
  steps(): readonly BootStep[];
  /** One more step the page waits for outside the game (the type faces, the boot pack): `progress` counts it, `done()` finishes it. */
  extra(label: string): { progress(done: number, total: number): void; done(): void };
  /** The shell is about to be put on the page: the first paint's boot screen goes (the shell's title has the wordmark and the status line from here). */
  mounting(): void;
}

export function createBootProgress(): BootProgressTracker {
  const steps = new Map<LoadStepId, LoadStepReport>(LOAD_STEPS.map(([id, label]) => [id, { id, label, state: 'waiting', detail: '', done: null, total: null, startMs: null, endMs: null }]));
  const watches = new Map<LoadStepId, () => StepProgress>();
  const extras: BootStep[] = [];
  let active = true;
  let reveal: RevealRecord | null = null;
  let resolveRevealed: () => void = () => undefined;
  const revealed = new Promise<void>((resolve) => (resolveRevealed = resolve));
  const element = document.createElement('div');
  // The page's first paint (index.html) is the boot screen until the shell is on the page (`mounting`): the
  // program has started, so its status line says which step is on (and the "still loading" help of a page whose
  // program never arrives is not this page's).
  const splash = document.getElementById('boot-splash');
  const splashLine = document.getElementById('boot-status');
  if (splash) splash.dataset['started'] = '';
  let splashWords = '';
  const tellSplash = (): void => {
    if (!splashLine || !splash?.isConnected) return;
    const current = [...steps.values()].find((s) => s.state === 'active');
    const words = current ? WORDS[current.id] : '';
    if (words === splashWords || words === '') return;
    splashWords = words;
    splashLine.textContent = words;
  };

  const apply = (s: LoadStepReport, p: StepProgress | undefined): void => {
    if (!p) return;
    if (p.detail !== undefined) s.detail = p.detail;
    if (p.done !== undefined) s.done = p.done;
    if (p.total !== undefined) s.total = p.total;
  };
  const refresh = (): void => {
    for (const [id, read] of watches) {
      const s = steps.get(id)!;
      if (s.state === 'active') apply(s, read());
    }
  };

  return {
    element,
    get active() {
      return active;
    },
    fading: false,
    revealed,
    setHeading: () => undefined,
    begin(id, progress) {
      const s = steps.get(id)!;
      if (s.state !== 'waiting') return;
      s.state = 'active';
      s.startMs = performance.now();
      apply(s, progress);
      tellSplash();
    },
    update(id, progress) {
      const s = steps.get(id)!;
      if (s.state !== 'done') apply(s, progress);
    },
    finish(id, progress) {
      const s = steps.get(id)!;
      if (s.state === 'done') return;
      if (s.state === 'waiting') s.startMs = performance.now();
      const read = watches.get(id);
      if (read) apply(s, read());
      apply(s, progress);
      s.state = 'done';
      s.endMs = performance.now();
      tellSplash();
    },
    watch(id, read) {
      watches.set(id, read);
    },
    state: (id) => steps.get(id)!.state,
    refresh,
    reveal(record) {
      if (!active) return;
      const now = performance.now();
      reveal = { ...record, startMs: now, endMs: now };
      active = false;
      resolveRevealed();
    },
    frame: () => undefined,
    abort() {
      active = false;
    },
    report(): LoadingReport {
      return { active, fading: false, opacity: active ? 1 : 0, elapsedMs: reveal ? reveal.startMs : performance.now(), steps: [...steps.values()].map((s) => ({ ...s })), reveal: reveal ? { ...reveal } : null };
    },
    steps() {
      refresh();
      const out: BootStep[] = [];
      for (const s of steps.values()) {
        const counted = s.done !== null && s.total !== null && s.total > 0;
        out.push({ label: WORDS[s.id], done: s.state === 'done' ? (counted ? s.total! : 1) : counted ? Math.min(s.done!, s.total!) : 0, total: counted ? s.total! : 1, finished: s.state === 'done' });
      }
      return [...out, ...extras];
    },
    mounting() {
      splash?.remove();
    },
    extra(label) {
      const step: BootStep = { label, done: 0, total: 1, finished: false };
      extras.push(step);
      return {
        progress(done, total) {
          if (step.finished || !(total > 0)) return;
          step.done = Math.min(done, total);
          step.total = total;
        },
        done() {
          step.done = step.total;
          step.finished = true;
        },
      };
    },
  };
}

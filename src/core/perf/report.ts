/**
 * THE REPORT OF A PERFORMANCE TEST: what a device is and how it drew a fixed list of scenes. The page makes it, shows it word for
 * word and sends it; the server takes nothing else; the operator's command reads it. It says nothing of who plays or where.
 *
 * Anybody can post anything, so `readReport` takes a document apart to the last field: a name it does not know, a number that is
 * none, a text with a control character or a list that is too long refuses the whole. What passes can be printed and added up.
 */

/** The longest report, bytes of its text. */
export const REPORT_BYTES = 64 * 1024;

/** Middle, 95 %, 99 % and worst, ms. */
export type Spread = [p50: number, p95: number, p99: number, worst: number];

export interface PerfDevice {
  /** What the browser calls itself. */
  browser: string;
  vendor: string;
  architecture: string;
  description: string;
  /** What it can draw with at best, and the class the game took it for. */
  webgpu: 'core' | 'compatibility' | 'none';
  cls: string;
  /** Drawn without a graphics card. */
  software: boolean;
  features: string[];
  limits: Record<string, number>;
  /** Screen in points, and pixels a point. */
  screen: [number, number];
  density: number;
  /** Pictures a second the screen asks for; null: not found out. */
  hz: number | null;
  cores: number | null;
  /** GB as the browser says it; most phones do not. */
  memory: number | null;
  touch: boolean;
}

/** How a scene's graphics time was found: by the card's own clock, by how long the queue took to run empty, or not at all. */
export type GpuMethod = 'timestamps' | 'queue' | 'none';

export interface SceneReport {
  id: string;
  /** Why nothing or less was measured; null: it ran as planned. */
  cut: 'loading' | 'hidden' | 'lost' | 'cancelled' | 'failed' | null;
  /** Seconds until everything of it was there; null: something was still missing when it was measured. */
  loaded: number | null;
  /** What that was, by the name of the renderer's part. */
  missing: string[];
  /** Seconds measured, and the frames in them. */
  seconds: number;
  frames: number;
  frame: Spread;
  /** Frames by how long they stood, in the steps of `FRAME_STEPS`, the last for all above. */
  steps: number[];
  /** Frames of 50, 100 and 250 ms and more. */
  stalls: [number, number, number];
  /** The page's script in a frame: middle and 95 %, whole (`all`) and by phase, ms. */
  cpu: Record<string, [number, number]>;
  gpu: { by: GpuMethod; all: [number, number] | null; passes: Record<string, number> };
  /** Programs for the graphics card that were built for it beyond those of the page's start (`load`), how long until the last stood, and the longest, ms. */
  pipelines: [count: number, ms: number, longest: number];
  /** MB by pool, and of the page's script where the browser says it. */
  memory: Record<string, number>;
  /** Null: this renderer could not be counted. */
  draws: number | null;
  triangles: number | null;
  /** Pixels of the canvas and of the scene behind it. */
  canvas: [number, number];
  drawn: [number, number];
  /** What the governor drew with at the end, and how often it changed its mind meanwhile. */
  quality: Record<string, number>;
  qualityChanges: number;
}

export interface RoundReport {
  /** The renderer and its setting. */
  renderer: string;
  setting: string;
  /** The player's own setting, as it was when the test began. */
  own: boolean;
  scenes: SceneReport[];
  /** The first scene once more after all others: the device is warm by then. */
  again: SceneReport | null;
}

export interface PerfReport {
  v: 1;
  /** Made up by the page for this one report. */
  id: string;
  from: 'game' | 'probe';
  /** The round of tests its link belonged to, and the key that lets it be sent without a press. */
  batch: string | null;
  run: string | null;
  /** The program's build, and the commit where the page knows it. */
  build: string | null;
  /** The short version, for a slow device. */
  short: boolean;
  /** What was being done when this was kept; null: the test came to its end. */
  at: string | null;
  ended: 'whole' | 'cancelled' | 'time' | 'broken' | null;
  /** Seconds the test took, and those the page was not on the screen. */
  took: number;
  away: number;
  device: PerfDevice;
  /** The page's start: what was there after how many ms. */
  load: Record<string, number>;
  /** Mbit/s the page measured while it loaded; null: too little was loaded. */
  line: number | null;
  rounds: RoundReport[];
  /** What went wrong, in the renderer's or the browser's words. */
  said: string[];
}

/** Upper ends of the steps frames are counted in, ms. */
export const FRAME_STEPS = [4, 7, 9, 12, 15, 18, 21, 26, 31, 36, 42, 52, 70, 100, 150, 250, 500, 1000] as const;

/** A batch's name as it stands in a link. */
export const BATCH = /^[a-z0-9][a-z0-9-]{0,31}$/;
const ID = /^[a-z0-9]{12,24}$/;

// ------------------------------------------------------------------------------------------------ reading

type Check<T> = (x: unknown, at: string) => T;

class Wrong extends Error {}
const wrong = (at: string, what: string): never => {
  throw new Wrong(`${at}: ${what}`);
};

const num =
  (least: number, most: number): Check<number> =>
  (x, at) => (typeof x === 'number' && Number.isFinite(x) && x >= least && x <= most ? x : wrong(at, `a number from ${least} to ${most} is wanted`));
const flag: Check<boolean> = (x, at) => (typeof x === 'boolean' ? x : wrong(at, 'true or false is wanted'));
/** (Control characters, half characters and what turns the direction of a line round would speak to a terminal, not to its reader.) */
const text =
  (most: number): Check<string> =>
  (x, at) => (typeof x === 'string' && x.length <= most && !/[\p{C}\u2028\u2029]/u.test(x) ? x : wrong(at, `a plain text of at most ${most} characters is wanted`));
const like =
  (form: RegExp): Check<string> =>
  (x, at) => (typeof x === 'string' && form.test(x) ? x : wrong(at, 'has another form'));
const one =
  <T extends string | number>(...of: T[]): Check<T> =>
  (x, at) => (of.includes(x as T) ? (x as T) : wrong(at, `one of ${of.join(', ')} is wanted`));
const orNull =
  <T>(check: Check<T>): Check<T | null> =>
  (x, at) => (x === null ? null : check(x, at));
const list =
  <T>(check: Check<T>, most: number, least = 0): Check<T[]> =>
  (x, at) => (Array.isArray(x) && x.length >= least && x.length <= most ? x.map((y, i) => check(y, `${at}[${i}]`)) : wrong(at, `a list of at most ${most} is wanted`));
const several =
  <T extends unknown[]>(...checks: { [K in keyof T]: Check<T[K]> }): Check<T> =>
  (x, at) => (Array.isArray(x) && x.length === checks.length ? (checks.map((check, i) => (check as Check<unknown>)(x[i], `${at}[${i}]`)) as T) : wrong(at, `a list of ${checks.length} is wanted`));
const plain = (x: unknown, at: string): Record<string, unknown> => (typeof x === 'object' && x !== null && !Array.isArray(x) ? (x as Record<string, unknown>) : wrong(at, 'an object is wanted'));
/** The name of a pass, a pool, a limit: a letter first, so that none of them is a name every object has. */
const NAME = /^[A-Za-z][\w .:/()-]{0,47}$/;
const OF_EVERY_OBJECT = new Set(Object.getOwnPropertyNames(Object.prototype));
const table =
  <T>(check: Check<T>, most: number): Check<Record<string, T>> =>
  (x, at) => {
    const entries = Object.entries(plain(x, at));
    if (entries.length > most) wrong(at, `at most ${most} entries are wanted`);
    return Object.fromEntries(entries.map(([name, y]) => (NAME.test(name) && !OF_EVERY_OBJECT.has(name) ? [name, check(y, `${at}.${name}`)] : wrong(at, 'an entry has no plain name'))));
  };
const shape =
  <T extends object>(fields: { [K in keyof T]: Check<T[K]> }): Check<T> =>
  (x, at) => {
    const from = plain(x, at);
    for (const name of Object.keys(from)) if (!Object.hasOwn(fields, name)) wrong(at, 'has a field that no report has');
    return Object.fromEntries(Object.entries(fields).map(([name, check]) => [name, (check as Check<unknown>)(Object.hasOwn(from, name) ? from[name] : undefined, at === '' ? name : `${at}.${name}`)])) as T;
  };

const ms = num(0, 3.6e6);
const count = num(0, 1e10);
const pixels = num(0, 1e5);
const mb = num(0, 1e6);
const spreadOf = several<Spread>(ms, ms, ms, ms);

const scene = shape<SceneReport>({
  id: like(BATCH),
  cut: orNull(one('loading', 'hidden', 'lost', 'cancelled', 'failed')),
  loaded: orNull(num(0, 3600)),
  missing: list(text(48), 8),
  seconds: num(0, 3600),
  frames: count,
  frame: spreadOf,
  steps: list(count, FRAME_STEPS.length + 1, FRAME_STEPS.length + 1),
  stalls: several<[number, number, number]>(count, count, count),
  cpu: table(several<[number, number]>(ms, ms), 16),
  gpu: shape<SceneReport['gpu']>({ by: one('timestamps', 'queue', 'none'), all: orNull(several<[number, number]>(ms, ms)), passes: table(ms, 40) }),
  pipelines: several<[number, number, number]>(count, ms, ms),
  memory: table(mb, 24),
  draws: orNull(count),
  triangles: orNull(count),
  canvas: several<[number, number]>(pixels, pixels),
  drawn: several<[number, number]>(pixels, pixels),
  quality: table(num(-1e6, 1e6), 8),
  qualityChanges: count,
});

const report = shape<PerfReport>({
  v: one(1),
  id: like(ID),
  from: one('game', 'probe'),
  batch: orNull(like(BATCH)),
  run: orNull(like(/^[\w.-]{1,120}$/)),
  build: orNull(like(/^[\w.-]{1,64}$/)),
  short: flag,
  at: orNull(text(160)),
  ended: orNull(one('whole', 'cancelled', 'time', 'broken')),
  took: num(0, 86_400),
  away: num(0, 86_400),
  device: shape<PerfDevice>({
    browser: text(240),
    vendor: text(64),
    architecture: text(64),
    description: text(160),
    webgpu: one('core', 'compatibility', 'none'),
    cls: text(24),
    software: flag,
    features: list(text(64), 64),
    limits: table(num(0, 1e16), 40),
    screen: several<[number, number]>(pixels, pixels),
    density: num(0, 100),
    hz: orNull(num(0, 2000)),
    cores: orNull(num(0, 4096)),
    memory: orNull(num(0, 1e5)),
    touch: flag,
  }),
  load: table(ms, 24),
  line: orNull(num(0, 1e6)),
  rounds: list(shape<RoundReport>({ renderer: text(16), setting: text(32), own: flag, scenes: list(scene, 32), again: orNull(scene) }), 8),
  said: list(text(200), 12),
});

export type Read = { ok: true; report: PerfReport } | { ok: false; why: string };

/** A document from anywhere as a report, or the first thing that is wrong with it. */
export function readReport(x: unknown): Read {
  try {
    return { ok: true, report: report(x, '') };
  } catch (e) {
    if (e instanceof Wrong) return { ok: false, why: e.message };
    throw e;
  }
}

// ------------------------------------------------------------------------------------------------- making

const SAID_MOST = 12;

/** A text of the browser's or a driver's as a report can hold it. */
export const plainText = (words: string, most = 200): string =>
  words
    .replace(/\s+/g, ' ')
    .replace(/[\p{C}\u2028\u2029]/gu, '')
    .trim()
    .slice(0, most)
    .replace(/[\p{Cs}]/gu, '');

/** A name of the program's own as an entry of a table. */
export const plainName = (name: string): string => name.replace(/[^\w .:/()-]/g, '-').replace(/^[^A-Za-z]+/, '').slice(0, 48) || 'other';

export function say(r: PerfReport, words: string): void {
  const line = plainText(words);
  if (line !== '' && r.said.length < SAID_MOST && !r.said.includes(line)) r.said.push(line);
}

export const tenth = (x: number): number => Math.round(x * 10) / 10;
export const hundredth = (x: number): number => Math.round(x * 100) / 100;

/** The value below which `share` of the sorted ones lie. */
export const atShare = (sorted: readonly number[], share: number): number => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))] ?? 0;

export function spread(times: readonly number[]): Spread {
  const s = [...times].sort((a, b) => a - b);
  return [tenth(atShare(s, 0.5)), tenth(atShare(s, 0.95)), tenth(atShare(s, 0.99)), tenth(s[s.length - 1] ?? 0)];
}

export function stepsOf(times: readonly number[]): number[] {
  const out = new Array<number>(FRAME_STEPS.length + 1).fill(0);
  for (const t of times) {
    const i = FRAME_STEPS.findIndex((end) => t < end);
    out[i < 0 ? FRAME_STEPS.length : i]!++;
  }
  return out;
}

export const emptyScene = (id: string, cut: SceneReport['cut'] = null): SceneReport => ({
  id,
  cut,
  loaded: null,
  missing: [],
  seconds: 0,
  frames: 0,
  frame: [0, 0, 0, 0],
  steps: stepsOf([]),
  stalls: [0, 0, 0],
  cpu: {},
  gpu: { by: 'none', all: null, passes: {} },
  pipelines: [0, 0, 0],
  memory: {},
  draws: null,
  triangles: null,
  canvas: [0, 0],
  drawn: [0, 0],
  quality: {},
  qualityChanges: 0,
});

const bytesOf = (s: string): number => new TextEncoder().encode(s).length;

/**
 * The text that is shown and sent. Where a long test makes more than the server takes, the cheapest passes of each scene go first:
 * everything else of it stays.
 */
export function reportText(r: PerfReport): string {
  let out = JSON.stringify(r);
  for (const most of [16, 8, 4, 0]) {
    if (bytesOf(out) <= REPORT_BYTES) break;
    const less = structuredClone(r);
    for (const s of less.rounds.flatMap((x) => [...x.scenes, ...(x.again ? [x.again] : [])])) {
      s.gpu.passes = Object.fromEntries(
        Object.entries(s.gpu.passes)
          .sort((a, b) => b[1] - a[1])
          .slice(0, most),
      );
    }
    out = JSON.stringify(less);
  }
  return out;
}

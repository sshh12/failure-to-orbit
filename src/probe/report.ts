/**
 * What a run of the probe found: one object, which is kept in the browser as it grows (a page the system takes away cannot say so
 * itself: its next visit reads where it stopped) and is copied as text, a few lines for a person and one line for a program.
 * It says what the device is and what it did, never whose it is.
 */
import type { PictureId } from './stage';

/** Middle, 95 % and worst, ms. */
export type Spread = [middle: number, most: number, worst: number];

export interface Who {
  browser: string;
  vendor: string;
  architecture: string;
  /** The graphics has the whole of WebGPU, or its compatibility mode only; null: it has none, and why. */
  webgpu: 'core' | 'compatibility' | null;
  why: string | null;
  features: string[];
  limits: Record<string, number>;
  /** Screen in points, pixels a point, and what its edges keep back: top, right, bottom, left. */
  screen: [width: number, height: number];
  density: number;
  insets: [number, number, number, number];
  cores: number | null;
  /** GB as the browser says it; most phones do not. */
  memory: number | null;
  touch: boolean;
  /** Milliseconds between two frames of a page that draws nothing. */
  beat: number | null;
  /** The screen may be kept on. */
  awake: boolean;
}

export interface Cold {
  /** Pipelines compiled, ms until they existed, and ms of the first picture drawn with them. */
  first: [count: number, ms: number, draw: number];
  all: [count: number, ms: number, draw: number];
}

export interface PictureResult {
  id: PictureId;
  frame: Spread;
  script: Spread;
  /** Middle of the graphics' own time, ms; null where the device does not say it. */
  gpu: number | null;
  draws: number;
  triangles: number;
  tiles: number;
  /** The renderer's own memory, MB. */
  memory: number;
  /** Seconds until everything of it was there; null: something was not after the longest wait. */
  loaded: number | null;
}

export interface Long {
  megapixels: number;
  minutes: number;
  /** Seconds a row stands for; a row: middle, 95 %, worst of the frames, middle of the script. */
  every: number;
  rows: [number, number, number, number][];
}

export interface Room {
  /** MB taken on top of the running game and given back at the end. */
  held: number;
  of: number;
  ended: 'all taken' | 'refused' | 'graphics lost' | null;
  frame: Spread | null;
}

export interface Report {
  v: 1;
  code: string;
  build: string | null;
  /** The switches in the page's address. */
  asked: string;
  /** What was being done when this was kept; null: the run came to its end. */
  at: string | null;
  who: Who | null;
  cold: Cold | null;
  pictures: PictureResult[];
  long: Long | null;
  room: Room | null;
  /** Seconds the page was not on the screen. */
  away: number;
  /** What went wrong, in the renderer's or the browser's words. */
  said: string[];
}

const SAID_MOST = 8;
const SAID_LONG = 160;

export const newReport = (code: string, asked: string): Report => ({ v: 1, code, build: null, asked: asked.slice(0, 120), at: 'loading', who: null, cold: null, pictures: [], long: null, room: null, away: 0, said: [] });

/** Six letters that are not mistaken for one another when they are read out. */
export function codeOf(random: readonly number[]): string {
  const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  return random
    .slice(0, 6)
    .map((n) => letters[n % letters.length])
    .join('');
}

export function note(report: Report, text: string): void {
  const line = text.replace(/\s+/g, ' ').slice(0, SAID_LONG);
  if (report.said.length < SAID_MOST && !report.said.includes(line)) report.said.push(line);
}

export const tenth = (ms: number): number => Math.round(ms * 10) / 10;

export function spread(times: readonly number[]): Spread {
  if (times.length === 0) return [0, 0, 0];
  const sorted = [...times].sort((a, b) => a - b);
  const at = (share: number): number => tenth(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))]!);
  return [at(0.5), at(0.95), tenth(sorted[sorted.length - 1]!)];
}

const slashed = (s: readonly number[]): string => s.join('/');

/** The run in a person's words, a line a step. */
export function lines(r: Report): string[] {
  const out = [`Failure to Orbit, probe ${r.code}: ${r.at === null ? 'DONE' : `the page ended while ${r.at}`}`];
  const { who, cold, long, room } = r;
  if (who) {
    const graphics = who.webgpu === null ? `no WebGPU (${who.why})` : `${who.vendor} ${who.architecture}, WebGPU ${who.webgpu}`;
    out.push(`1 This device: ${graphics}, ${who.screen.join('x')} at ${tenth(who.density)}, ${who.cores ?? '?'} cores, a frame every ${who.beat ?? '?'} ms`);
  }
  if (cold) out.push(`2 Cold: ${cold.first[0]} pipelines ${cold.first[1]} ms, first picture ${cold.first[2]} ms; all ${cold.all[0]} ${cold.all[1]} ms, first picture ${cold.all[2]} ms`);
  for (const p of r.pictures) out.push(`3 ${p.id}: frame ${slashed(p.frame)} ms, script ${slashed(p.script)} ms, graphics ${p.gpu ?? '?'} ms, ${p.draws} draws, ${Math.round(p.triangles / 1000)}k triangles${p.loaded === null ? ', not all of it there' : ''}`);
  if (long && long.rows.length > 0) {
    const row = (i: number): string => slashed(long.rows[i]!.slice(0, 3));
    out.push(`4 ${tenth((long.rows.length * long.every) / 60)} of ${long.minutes} minutes at ${long.megapixels} MP: first ${row(0)} ms, last ${row(long.rows.length - 1)} ms, slowest middle ${Math.max(...long.rows.map((x) => x[0]))} ms`);
  }
  if (room) out.push(`5 Room: ${room.held} of ${room.of} MB more${room.ended ? `, ${room.ended}` : ''}`);
  if (r.away > 0) out.push(`Away from the screen: ${r.away} s`);
  for (const s of r.said) out.push(`! ${s}`);
  return out;
}

export const textOf = (r: Report): string => `${lines(r).join('\n')}\n${JSON.stringify(r)}\n`;

const KEPT = 'fto.probe';

/** Where a run is kept while it goes on. A browser that keeps nothing runs the probe all the same. */
export function shelf(storage: () => Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>) {
  const attempt = <T>(what: (s: ReturnType<typeof storage>) => T): T | null => {
    try {
      return what(storage());
    } catch {
      return null;
    }
  };
  return {
    keep: (r: Report): void => void attempt((s) => s.setItem(KEPT, JSON.stringify(r))),
    /** The last run of this browser: with `at` set, its page ended before it did. */
    last: (): Report | null =>
      attempt((s) => {
        const r = JSON.parse(s.getItem(KEPT) ?? 'null') as Report | null;
        return r?.v === 1 ? r : null;
      }),
    clear: (): void => void attempt((s) => s.removeItem(KEPT)),
  };
}
export type Shelf = ReturnType<typeof shelf>;

/**
 * A recording on disk: a folder with `recording.json`, the pictures and sound of every camera as it was filmed
 * (`<camera>-<n>.mkv`, never cut), and `events.jsonl`, what happened when. All of it is on one clock, seconds since the
 * recording began, so that whatever one page says of the flight finds the moment in every camera's pictures.
 */
import fs from 'node:fs';
import path from 'node:path';
import { ffmpeg, pictureTimes, probe } from './ffmpeg';

export interface Part {
  camera: string;
  file: string;
  /** Its first picture on the recording's clock, s. */
  start: number;
  /** Null while it is filmed, and when the recorder was stopped in the middle of it. */
  end: number | null;
}

export interface RecordingIndex {
  name: string;
  /** The clock's zero, ms since 1970: two recordings are put in order by it. */
  zero: number;
  commit: string;
  parts: Part[];
}

export interface FilmEvent {
  at: number;
  /** The camera whose page said it; null: the scene itself. */
  camera: string | null;
  what: string;
  facts?: Record<string, unknown>;
}

export interface Recording extends RecordingIndex {
  dir: string;
  parts: (Part & { end: number; sound: boolean })[];
  events: FilmEvent[];
}

const INDEX = 'recording.json';
const EVENTS = 'events.jsonl';
/** What is filmed has this name until it is closed: a stream without an index, whole up to the moment it broke off. */
export const OPEN = '.part';

export function saveIndex(dir: string, index: RecordingIndex): void {
  fs.writeFileSync(path.join(dir, `${INDEX}.next`), `${JSON.stringify(index, null, 1)}\n`);
  fs.renameSync(path.join(dir, `${INDEX}.next`), path.join(dir, INDEX));
}

export const appendEvent = (dir: string, e: FilmEvent): void => fs.appendFileSync(path.join(dir, EVENTS), `${JSON.stringify(e)}\n`);

/** Gives a filmed stream its index, without touching a picture, and says when it ends. */
async function close(dir: string, part: Part): Promise<number> {
  const whole = path.join(dir, part.file);
  const open = whole + OPEN;
  if (fs.existsSync(open)) {
    await ffmpeg(['-fflags', '+discardcorrupt', '-i', open, '-map', '0', '-c', 'copy', '-f', 'matroska', `${whole}.next`]);
    fs.renameSync(`${whole}.next`, whole);
    fs.rmSync(open);
  }
  return part.start + (await probe(whole)).seconds;
}

/** Closes what is still open: at the end of a recording, or later when the recorder was stopped before it could. */
export async function openRecording(dir: string): Promise<Recording> {
  const index = JSON.parse(fs.readFileSync(path.join(dir, INDEX), 'utf8')) as RecordingIndex;
  let changed = false;
  const parts: Recording['parts'] = [];
  for (const part of index.parts) {
    const at = path.join(dir, part.file);
    if (!fs.existsSync(at) && !fs.existsSync(at + OPEN)) throw new Error(`${at} is missing: a recording is kept whole`);
    if (part.end === null || !fs.existsSync(at)) {
      part.end = await close(dir, part);
      changed = true;
    }
    parts.push({ ...part, end: part.end, sound: (await probe(at)).audio !== null });
  }
  if (changed) saveIndex(dir, index);
  const log = path.join(dir, EVENTS);
  // (A line that broke off with the recorder is not an event.)
  const events = !fs.existsSync(log) ? [] : fs.readFileSync(log, 'utf8').split('\n').flatMap((l) => {
    try {
      return l === '' ? [] : [JSON.parse(l) as FilmEvent];
    } catch {
      return [];
    }
  });
  return { ...index, dir, parts, events: events.sort((a, b) => a.at - b.at) };
}

export interface Pace {
  /** Pictures a second, by the median distance of two. */
  rate: number;
  /** Pictures that did not come in time, as a share of those there should be. */
  missing: number;
  /** The longest time one picture stood, s. */
  longest: number;
}

export function paceOf(times: readonly number[]): Pace {
  const gaps = times.slice(1).map((t, i) => t - times[i]!);
  if (gaps.length === 0) return { rate: 0, missing: 1, longest: 0 };
  const sorted = [...gaps].sort((a, b) => a - b);
  // (The file counts whole milliseconds: 16 or 17 for a sixtieth.)
  const usual = gaps.length < 8 ? sorted[sorted.length >> 1]! : gaps.filter((g) => Math.abs(g - sorted[sorted.length >> 1]!) < 0.004).reduce((s, g, _, all) => s + g / all.length, 0);
  const due = (times.at(-1)! - times[0]!) / usual;
  return { rate: 1 / usual, missing: Math.max(0, 1 - gaps.length / due), longest: sorted.at(-1)! };
}

export const paceOfPart = async (r: { dir: string }, part: Part): Promise<Pace> => paceOf(await pictureTimes(path.join(r.dir, part.file)));

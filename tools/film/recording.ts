/**
 * A recording on disk: a folder with `recording.json`, the pictures and sound of every camera as it was filmed
 * (`<camera>-<n>.mkv`, never cut), and `events.jsonl`, what happened when. All of it is on one clock, seconds since the
 * recording began, so that whatever one page says of the flight finds the moment in every camera's pictures.
 */
import fs from 'node:fs';
import os from 'node:os';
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
  /** The recorder that films it now: until it has ended, nobody else touches the files. */
  filming?: { pid: number; since: number };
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

/** Gives a filmed stream its index, without touching a picture, and says when it ends. The stream goes only when that is done. */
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

const readIndex = (dir: string): RecordingIndex => JSON.parse(fs.readFileSync(path.join(dir, INDEX), 'utf8')) as RecordingIndex;

/** Whether the recorder that began it still runs. */
function isFilmed({ filming }: RecordingIndex): boolean {
  // (Taken before the machine last started: the number belongs to another program by now.)
  if (!filming || filming.since < Date.now() - os.uptime() * 1000) return false;
  try {
    process.kill(filming.pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Closes what was filmed: for its recorder at the end, or for whoever finds it after a recorder that died. */
export async function closeRecording(dir: string): Promise<Recording> {
  const index = readIndex(dir);
  for (const part of index.parts) {
    const at = path.join(dir, part.file);
    const open = fs.existsSync(at + OPEN);
    if (!fs.existsSync(at) && !open) throw new Error(`${at} is missing: a recording is kept whole`);
    if (part.end !== null && open) throw new Error(`${at} is closed, and ${part.file}${OPEN} beside it holds more film: something else closed it while it was filmed. Keep both`);
    if (part.end !== null) continue;
    part.end = await close(dir, part);
    saveIndex(dir, index);
  }
  if (index.filming) {
    delete index.filming;
    saveIndex(dir, index);
  }
  const parts: Recording['parts'] = [];
  for (const part of index.parts) parts.push({ ...part, end: part.end!, sound: (await probe(path.join(dir, part.file))).audio !== null });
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

/** A recording to be read. One that is still being filmed is left alone: to close it under its recorder would cost the rest of it. */
export async function openRecording(dir: string): Promise<Recording> {
  const index = readIndex(dir);
  if (isFilmed(index)) throw new Error(`${dir} is still being filmed, by process ${index.filming!.pid}: wait until it has ended (if that is no recorder, take "filming" out of ${INDEX})`);
  return closeRecording(dir);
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

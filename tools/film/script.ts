/**
 * The script of a film, as data, and the timeline made of it: which picture stands when, at what speed, under which words.
 *
 * A script names moments, not numbers: `"engines on - 4"` is four seconds before the log says that the engines came on, in
 * whatever camera is asked for, so the same script cuts another recording of the same scene. What was left out or sped up is
 * said on the picture by the timeline itself: a script can word it, and cannot leave it away.
 */
import { gameTimeOf, GAINED, type GameTime } from './gameTime';
import { privateIn } from './private';
import type { FilmEvent, Recording } from './recording';

export const RATE = 60;
export const SAMPLES = 48_000;

/**
 * Seconds on the recording's clock, or an event of its log: `name`, `name#2` (the second of them), with `+ 3` or `- 1.5`. Where
 * several pages said it, `pilot: name` says whose is meant, and `scene: name` a mark of the scene. `begin` and `end` are the camera's own.
 */
export type When = number | string;

export interface CaptionScript {
  text: string;
  /** Seconds of film after the shot's first picture (default 0.5), or the moment itself. */
  at?: number;
  when?: When;
  /** Seconds of film it stands; by its length, if not given. */
  for?: number;
  place?: 'bottom' | 'top';
}

export interface ShotScript {
  /** `camera`, or `recording/camera` where the film has several recordings. */
  camera: string;
  from: When;
  to: When;
  /** How many times faster than it was; or `in`, the seconds of film it shall take. */
  speed?: number;
  in?: number;
  captions?: CaptionScript[];
  /** Out of and into black, s. */
  fadeIn?: number;
  fadeOut?: number;
  /** dB. */
  gain?: number;
  /** Why the picture may stand still, may be black, or may be without sound here. The check takes nothing of the kind that has no reason. */
  still?: string;
  dark?: string;
  silent?: string;
  /** Why the game itself held a picture for a moment in this shot. One such, of a quarter of a second at most, then counts as no stutter. */
  hitch?: string;
}

export interface CardScript {
  lines: string[];
  for?: number;
}

export interface FilmScript {
  name: string;
  title: CardScript;
  end: CardScript;
  /** Folders, from the folder the editor is started in. */
  recordings: Record<string, string>;
  chapters: { title: string; shots: ShotScript[] }[];
  /** A short of the best moments: one sign that stands all through it takes the place of a sign at every cut. */
  highlights?: string;
  /** What the length has to lie in, s. */
  length?: [number, number];
}

export type WordsKind = 'caption' | 'chapter' | 'sign' | 'card';

export interface Words {
  kind: WordsKind;
  /** Lines are parted by \n. */
  text: string;
  /** On the film, frames. */
  from: number;
  frames: number;
  place: 'bottom' | 'top' | 'left' | 'right' | 'right2' | 'all';
  /** A sign for what was sped up has the arrows. */
  fast?: boolean;
}

export interface Shot {
  /** Null: a card. */
  source: { recording: string; camera: string; file: string; from: number; to: number; sound: boolean } | null;
  chapter: number | null;
  /** On the film, frames. */
  at: number;
  frames: number;
  speed: number;
  gain: number;
  fadeIn: number;
  fadeOut: number;
  words: Words[];
  still: string | null;
  dark: string | null;
  silent: string | null;
  hitch: string | null;
}

export interface Timeline {
  name: string;
  frames: number;
  shots: Shot[];
  chapters: { title: string; at: number }[];
  length: [number, number] | null;
}

/** Characters a second somebody reads who also looks at the picture. */
export const READING = 15;
const SHORTEST = 1.8;
/** Two shots whose moments lie nearer than this follow on each other for the eye, s. */
const SEAMLESS = GAINED;
const SIGN_S = 3;
/** A sign for a time warp stands at least so long, and two that would follow closely are one, s. */
const WARP_SIGN_S = 2;
const CHAPTER_S = 4;
/** Sound that runs faster is let down, so that it does not cover what is said to be fast. */
const FAST_GAIN = -8;

export const readingTime = (text: string): number => Math.max(SHORTEST, text.length / READING);

export function spanWords(seconds: number): string {
  const s = Math.round(seconds);
  if (s < 100) return `${s} sec`;
  const minutes = Math.round(s / 60);
  if (minutes < 60) return `${minutes} min`;
  if (minutes >= 48 * 60) return `${Math.round(minutes / (24 * 60))} days`;
  const h = Math.floor(minutes / 60);
  return minutes % 60 === 0 ? `${h} h` : `${h} h ${minutes % 60} min`;
}

const speedWords = (speed: number): string => `${speed >= 100 ? Number(speed.toPrecision(2)) : speed >= 9.5 ? Math.round(speed) : Math.round(speed * 10) / 10}×`;

/** `most`: the highest speed in it, where it was not one and the same. */
const fastWords = (seconds: number, film: number, most: number): string => {
  const mean = seconds / film;
  return `${most > mean * 1.15 ? `up to ${speedWords(most)}` : speedWords(mean)} SPEED\n${spanWords(seconds)} in ${spanWords(film)}`.toUpperCase();
};

/** Where the log has `name`: whole, or in the words of a note. */
const saidIn = (events: readonly FilmEvent[], name: string): FilmEvent[] => {
  const exact = events.filter((e) => e.what === name);
  return exact.length > 0 ? exact : events.filter((e) => e.what === 'note' && String(e.facts?.text ?? '').includes(name));
};

/** Two pages that hear of one thing say so within this, s. */
const TOGETHER = 1;
/** What the recorder logs for itself: a script finds no moment in it. */
const NO_MOMENTS = new Set(['state', 'filmed', 'cost', 'late', 'memory', 'note']);
const speaker = (camera: string | null): string => camera ?? 'scene';

/** The n-th time the log has `name`, said by `whose` or, where nobody is named, by whoever said it: that must then be one moment. */
function saidAt(r: Recording, name: string, n: number, whose: string | null): number {
  const said = saidIn(whose === null ? r.events : r.events.filter((e) => speaker(e.camera) === whose), name);
  const speakers = [...new Set(said.map((e) => speaker(e.camera)))];
  const moments = speakers.map((s) => said.filter((e) => speaker(e.camera) === s)[n - 1]?.at);
  const known = moments.filter((at) => at !== undefined);
  if (known.length === 0) {
    const there = [...new Set((whose === null ? r.events : r.events.filter((e) => speaker(e.camera) === whose)).map((e) => e.what))].filter((w) => !NO_MOMENTS.has(w));
    throw new Error(`the log of ${r.name} has no "${name}"${n > 1 ? ` number ${n}` : ''}${whose === null ? '' : ` of ${whose}`}; it has: ${there.join(', ')}`);
  }
  const first = Math.min(...known);
  if (known.length < moments.length || Math.max(...known) - first > TOGETHER) throw new Error(`"${name}" was said by ${speakers.join(' and ')} at different moments: say whose is meant, "${speakers[0]}: ${name}"`);
  return first;
}

export function momentOf(when: When, r: Recording, camera: string): number {
  if (typeof when === 'number') return when;
  const m = /^\s*(.+?)(?:#(\d+))?\s*(?:\s([+-])\s*(\d+(?:\.\d+)?))?\s*$/.exec(when);
  if (!m) throw new Error(`"${when}" is no moment`);
  const [, name = '', nth, sign, seconds] = m;
  const offset = seconds === undefined ? 0 : Number(seconds) * (sign === '-' ? -1 : 1);
  const own = r.parts.filter((p) => p.camera === camera);
  if (name === 'begin') return Math.min(...own.map((p) => p.start)) + offset;
  if (name === 'end') return Math.max(...own.map((p) => p.end)) + offset;
  // (The words of a note may have a colon of their own.)
  const named = /^([a-z][a-z0-9-]*):\s+(.+)$/.exec(name);
  const whose = named && (named[1] === 'scene' || r.parts.some((p) => p.camera === named[1])) ? named[1]! : null;
  return saidAt(r, whose === null ? name : named![2]!, Number(nth ?? 1), whose) + offset;
}

/** The first moment in [from, to] at which something private could be read in the camera's page; null: at none. */
function privateAt(r: Recording, camera: string, from: number, to: number): { at: number; kind: string } | null {
  // (The page is looked at twice a second: it may have stood there since the look before.)
  const LOOK = 1;
  let since: { at: number; kind: string } | null = null;
  for (const e of r.events) {
    if (e.camera !== camera) continue;
    if (e.what === 'private') since ??= { at: e.at, kind: String(e.facts?.kind ?? 'something private') };
    else if (e.what === 'private gone' && since) {
      if (since.at - LOOK < to && e.at > from) return since;
      since = null;
    }
  }
  return since && since.at - LOOK < to ? since : null;
}

/** Everything a script asks for, checked against the recordings, or an error that says which shot is wrong and why. */
export function timelineOf(script: FilmScript, recordings: Readonly<Record<string, Recording>>, names: readonly string[] = []): Timeline {
  const shots: Shot[] = [];
  const chapters: Timeline['chapters'] = [];
  let at = 0;
  let before: Moment | null = null;
  const times = new Map<string, GameTime>();
  const timeOf = (id: string, camera: string): GameTime => {
    const key = `${id}/${camera}`;
    const known = times.get(key) ?? gameTimeOf(recordings[id]!, camera);
    times.set(key, known);
    return known;
  };

  const readable = (text: string, where: string): string => {
    const kind = privateIn(text, names);
    if (kind !== null) throw new Error(`${where}: the words hold ${kind}`);
    return text;
  };
  const card = (c: CardScript, where: string): void => {
    const frames = Math.round((c.for ?? Math.max(4, readingTime(c.lines.join(' ')) + 1)) * RATE);
    const text = readable(c.lines.join('\n'), where);
    shots.push({ source: null, chapter: null, at, frames, speed: 1, gain: 0, fadeIn: 0.5, fadeOut: 0.5, words: [{ kind: 'card', text, from: at, frames, place: 'all' }], still: 'a card', dark: 'a card', silent: 'a card', hitch: null });
    at += frames;
  };

  card(script.title, 'the title');
  script.chapters.forEach((chapter, c) => {
    chapters.push({ title: readable(chapter.title, `chapter ${c + 1}`), at });
    chapter.shots.forEach((s, i) => {
      const where = `chapter ${c + 1} ("${chapter.title}"), shot ${i + 1}`;
      try {
        shot(s, c, i);
      } catch (e) {
        throw new Error(`${where}: ${(e as Error).message}`);
      }
    });
  });
  if (shots.length > 1) shots.at(-1)!.fadeOut ||= 0.6;
  card(script.end, 'the end');
  if (shots.length > 2) shots[1]!.fadeIn ||= 0.6;
  if (script.highlights) {
    const [first, last] = [shots[1], shots.at(-2)];
    if (first?.source && last?.source) for (const s of shots) if (s.source) s.words.push({ kind: 'sign', text: readable(script.highlights, 'the sign'), from: s.at, frames: s.frames, place: 'right' });
  }
  return { name: script.name, frames: at, shots, chapters, length: script.length ?? null };

  function shot(s: ShotScript, c: number, i: number): void {
    const [one, two] = s.camera.split('/');
    const ids = Object.keys(recordings);
    const id = two === undefined ? ids[0] ?? '' : one!;
    if (two === undefined && ids.length > 1) throw new Error(`"${s.camera}" does not say which recording: ${ids.join(', ')}`);
    const r = recordings[id];
    if (!r) throw new Error(`there is no recording "${id}"`);
    const camera = two ?? one!;
    if (!r.parts.some((p) => p.camera === camera)) throw new Error(`${r.name} has no camera "${camera}": ${[...new Set(r.parts.map((p) => p.camera))].join(', ')}`);
    const from = momentOf(s.from, r, camera);
    const to = momentOf(s.to, r, camera);
    if (!(to > from)) throw new Error(`it ends (${to.toFixed(1)} s) before it begins (${from.toFixed(1)} s)`);
    const part = r.parts.find((p) => p.camera === camera && p.start <= from + 1e-3 && p.end >= to - 1e-3);
    if (!part) throw new Error(`${camera} did not film ${from.toFixed(1)} to ${to.toFixed(1)} s; it did ${r.parts.filter((p) => p.camera === camera).map((p) => `${p.start.toFixed(1)} to ${p.end.toFixed(1)}`).join(', ')}`);
    const secret = privateAt(r, camera, from, to);
    if (secret) throw new Error(`${secret.kind} could be read on the page at ${secret.at.toFixed(1)} s`);
    if (s.speed !== undefined && s.in !== undefined) throw new Error('it has a speed and a length: one of them follows from the other');
    const speed = s.in !== undefined ? (to - from) / s.in : (s.speed ?? 1);
    if (!(speed >= 1)) throw new Error('a film of what happened is never slowed down');
    const frames = Math.round(((to - from) / speed) * RATE);
    if (frames < RATE / 2) throw new Error('it is shorter than half a second');
    const words: Words[] = [];

    if (i === 0) words.push({ kind: 'chapter', text: `${c + 1}\n${script.chapters[c]!.title}`, from: at, frames: Math.min(frames, CHAPTER_S * RATE), place: 'left' });
    const isFast = speed > 1.001;
    const time = timeOf(id, camera);
    const fast = isFast ? [{ at: 0, frames, text: fastText(time, from, to, speed) }] : warpSigns(time, from, to, frames);
    for (const f of fast) words.push({ kind: 'sign', fast: true, text: f.text, from: at + f.at, frames: f.frames, place: script.highlights ? 'right2' : 'right' });
    if (!script.highlights) {
      const cut = cutWords(before, { zero: r.zero, camera: `${id}/${camera}`, at: from, time });
      if (cut !== null) {
        if (frames < SIGN_S * RATE * 0.6) throw new Error(`something was left out before it ("${cut}"), and it is too short to say so`);
        words.push({ kind: 'sign', text: cut, from: at, frames: Math.min(frames, SIGN_S * RATE), place: fast.some((f) => f.at < SIGN_S * RATE) ? 'right2' : 'right' });
      }
    }

    const taken: { place: string; from: number; to: number }[] = [];
    for (const cap of s.captions ?? []) {
      const text = readable(cap.text, 'a caption');
      const begins = cap.when !== undefined ? (momentOf(cap.when, r, camera) - from) / speed : (cap.at ?? 0.5);
      const least = readingTime(text);
      const lasts = cap.for ?? least + 0.8;
      const left = frames / RATE - begins;
      if (begins < -1e-6 || left < least - 1e-6) throw new Error(`"${text}" does not fit: it takes ${least.toFixed(1)} s to read, and the shot has ${left.toFixed(1)} s from there`);
      if (lasts < least - 1e-6) throw new Error(`"${text}" stands ${lasts} s and takes ${least.toFixed(1)} s to read`);
      const span = { place: cap.place ?? 'bottom', from: begins, to: begins + Math.min(lasts, left) };
      const other = taken.find((t) => t.place === span.place && t.from < span.to && span.from < t.to);
      if (other) throw new Error(`"${text}" stands on another caption`);
      taken.push(span);
      words.push({ kind: 'caption', text, from: at + Math.round(span.from * RATE), frames: Math.round((span.to - span.from) * RATE), place: span.place as 'bottom' | 'top' });
    }

    shots.push({
      source: { recording: id, camera, file: part.file, from: from - part.start, to: to - part.start, sound: part.sound },
      chapter: c, at, frames, speed, gain: (s.gain ?? 0) + (isFast ? FAST_GAIN : 0), fadeIn: s.fadeIn ?? 0, fadeOut: s.fadeOut ?? 0, words,
      still: s.still ?? null, dark: s.dark ?? null, silent: s.silent ?? null, hitch: s.hitch ?? null,
    });
    at += frames;
    before = { zero: r.zero, camera: `${id}/${camera}`, at: to, time };
  }
}

/** What the sign of a shot the script speeds up says: the game's time in it, where a time warp ran as well. */
function fastText(time: GameTime, from: number, to: number, speed: number): string {
  const warped = time.fast(from, to);
  const film = (to - from) / speed;
  return warped.length === 0 ? fastWords(to - from, film, speed) : fastWords(time.between(from, to), film, speed * Math.max(...warped.map((w) => w.most)));
}

/** The signs over a shot at its own speed in which the game ran faster: each as long as it did. */
function warpSigns(time: GameTime, from: number, to: number, frames: number): { at: number; frames: number; text: string }[] {
  const spans: { from: number; to: number; most: number }[] = [];
  for (const w of time.fast(from, to)) {
    const last = spans.at(-1);
    if (last && w.from - last.to < 2 * WARP_SIGN_S) Object.assign(last, { to: w.to, most: Math.max(last.most, w.most) });
    else spans.push({ from: w.from, to: w.to, most: w.most });
  }
  return spans.map((s) => {
    const first = Math.round((s.from - from) * RATE);
    const lasts = Math.min(frames, Math.max(WARP_SIGN_S * RATE, Math.round((s.to - s.from) * RATE)));
    return { at: Math.min(first, frames - lasts), frames: lasts, text: fastWords(time.between(s.from, s.to), s.to - s.from, s.most) };
  });
}

interface Moment {
  zero: number;
  camera: string;
  at: number;
  time: GameTime;
}

/** The game's time from one moment to another; between two pages by the clock each shows. Null: the log does not tell. */
function gameGap(a: Moment, b: Moment): number | null {
  if (a.camera === b.camera) return a.time.between(a.at, b.at);
  const [x, y] = [a.time.clock(a.at), b.time.clock(b.at)];
  return x && y && x.flown === y.flown ? y.ut - x.ut : null;
}

/** What the picture says of the time between two shots; null when none is missing. */
function cutWords(before: Moment | null, next: Moment): string | null {
  if (!before) return null;
  const filmed = (next.zero - before.zero) / 1000 + next.at - before.at;
  const game = gameGap(before, next) ?? filmed;
  // (A game that stood while the camera went on has left out what the camera has.)
  const gap = Math.abs(game) > Math.abs(filmed) * 1.05 + SEAMLESS ? game : filmed;
  if (Math.abs(gap) <= SEAMLESS) return null;
  const span = spanWords(Math.max(1, Math.abs(gap)));
  return `${filmed < 0 && gap < 0 ? 'SEEN AGAIN' : 'CUT'}\n${span} ${gap > 0 ? 'later' : 'earlier'}`.toUpperCase();
}

/**
 * Opens a finished film and says whether it can be shown: length, size, form and sound, no picture that stands still or is
 * black where the script gives no reason, and every word large, clear and long enough to be read on a phone held upright.
 *
 *   node tools/dev/heavy.mjs --class=cpu --label=film -- npx tsx tools/film/check.ts out/film/launch.mp4 [--stills=10]
 *
 * It reads the film itself; from the editor it only takes what the script named (<film>.work/film.json). Exit code 1: something is
 * wrong, and each line says what and where. --stills=<n> leaves n pictures of the film, spread over it, in <film>.work/stills.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { FilmSheet } from './edit';
import { ffmpeg, ffmpegBytes, probe, type Media } from './ffmpeg';
import { namesHere, privateIn } from './private';
import { RATE, readingTime } from './script';
import { HEIGHT, WIDTH } from './words';

/** The picture on a phone held upright, mm, and the points an eye tells apart across it at arm's length. */
const PHONE = { width: 70, points: 800 };
/** The smallest letter that is read there without an effort, mm. */
const LETTER = 1;
/** Between the letters and what is behind them (WCAG AA). */
const CONTRAST = 4.5;
/** A picture that stands this long looks broken, s. */
const STILL = 0.5;
/**
 * The most that any point of a picture that stands still differs from the one before, of 255: what the coding alone does to it. (The
 * most and not the mean: a ship that is a few points of light in an empty sky moves, and hardly changes the mean.)
 */
const STIR = 4;
/** Of the pictures at true speed in any so many seconds, so many may miss their sixtieth: a hitch now and then, and no stutter. */
const PACE = { seconds: 5, most: 6 };
/** The longest a picture may stand in a hitch the script gives a reason for, s. */
const HITCH = 0.25;
const BLACK = 0.4;
const SILENT = 2;
/** Bits a second beyond which a home network or a phone stutters. */
const RATE_LIMIT = 25e6;

export interface Finding {
  what: string;
  fault: boolean;
}

const time = (s: number): string => `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, '0')}`;

/** What is left of [from, to] outside the stretches that have a reason. */
function unnamed(span: { from: number; to: number }, named: readonly { from: number; to: number }[]): { from: number; to: number }[] {
  let left = [span];
  for (const n of named) left = left.flatMap((l) => (n.to <= l.from || n.from >= l.to ? [l] : [{ from: l.from, to: n.from }, { from: n.to, to: l.to }].filter((x) => x.to > x.from)));
  return left;
}

/** The stretches a detector of ffmpeg reports; one that lasts to the end has no end of its own. */
function stretches(said: string, name: string, end: number): { from: number; to: number }[] {
  const starts = [...said.matchAll(new RegExp(`${name}_start: ?(-?[\\d.]+)`, 'g'))].map((m) => Number(m[1]));
  const ends = [...said.matchAll(new RegExp(`${name}_end: ?(-?[\\d.]+)`, 'g'))].map((m) => Number(m[1]));
  return starts.map((from, i) => ({ from: Math.max(0, from), to: ends[i] ?? end }));
}

/** The stretches in which no picture differs from the one before it, from what the filters say of each pair. */
function standing(said: string): { from: number; to: number }[] {
  const out: { from: number; to: number }[] = [];
  let open: { from: number; to: number } | null = null;
  for (const m of said.matchAll(/pts_time:([\d.]+)[^=]*?lavfi\.signalstats\.YMAX=(\d+)/g)) {
    const at = Number(m[1]);
    if (Number(m[2]) > STIR) open = null;
    else if (open) open.to = at;
    else out.push((open = { from: Math.max(0, at - 1 / RATE), to: at }));
  }
  return out;
}

/** The stretches of a film in which more pictures than may did not come in time, from the moments of those that did not. */
export function stutters(uneven: readonly number[]): { from: number; to: number; pictures: number }[] {
  const out: { from: number; to: number; first: number; last: number }[] = [];
  let first = 0;
  uneven.forEach((to, last) => {
    while (to - uneven[first]! >= PACE.seconds) first++;
    if (last - first + 1 <= PACE.most) return;
    const before = out.at(-1);
    if (before && first <= before.last) Object.assign(before, { to, last });
    else out.push({ from: uneven[first]!, to, first, last });
  });
  return out.map((s) => ({ from: s.from, to: s.to, pictures: s.last - s.first + 1 }));
}

/** The longest run of missed pictures among `uneven`, where it is short enough to be a hitch and no stop. */
export function hitchIn(uneven: readonly number[]): { from: number; to: number } | null {
  let best: { from: number; to: number } | null = null;
  let run: { from: number; to: number } | null = null;
  for (const at of uneven) {
    if (run && at - run.to < 1.5 / RATE) run.to = at;
    else run = { from: at, to: at };
    if (!best || run.to - run.from > best.to - best.from) best = run;
  }
  return best && best.to > best.from && best.to - best.from < HITCH ? best : null;
}

const linear = (v: number): number => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);

/** The contrast between the letters of an image and what stands behind them in the film, as the phone shows both. */
export function contrastOf(image: Uint8Array, shown: Uint8Array): number {
  const count = new Uint32Array(256);
  for (const v of image) count[v]!++;
  const ground = count.indexOf(Math.max(...count));
  let most = 0;
  for (const v of image) most = Math.max(most, Math.abs(v - ground));
  const letters: number[] = [];
  const behind: number[] = [];
  image.forEach((v, i) => {
    const d = Math.abs(v - ground);
    if (d > most * 0.7) letters.push(linear(shown[i]! / 255));
    else if (d < most * 0.08) behind.push(linear(shown[i]! / 255));
  });
  if (letters.length === 0 || behind.length === 0 || most < 24) return 1;
  const mean = letters.reduce((s, v) => s + v, 0) / letters.length;
  behind.sort((a, b) => a - b);
  // (The tenth of the ground that is nearest to the letters: a caption is as readable as its worst part.)
  const middle = behind[behind.length >> 1]!;
  const worst = mean > middle ? behind[Math.floor(behind.length * 0.9)]! : behind[Math.floor(behind.length * 0.1)]!;
  return mean > middle === mean > worst ? (Math.max(mean, worst) + 0.05) / (Math.min(mean, worst) + 0.05) : 1;
}

export async function check(film: string, sheet: FilmSheet, dir: string): Promise<Finding[]> {
  const found: Finding[] = [];
  const good = (what: string): void => void found.push({ what, fault: false });
  const bad = (what: string): void => void found.push({ what, fault: true });
  const must = (ok: boolean, what: string): void => (ok ? good(what) : bad(what));

  const m: Media = await probe(film);
  const v = m.video;
  const a = m.audio;
  must(v !== null && v.codec === 'h264' && v.profile === 'High' && v.pixels === 'yuv420p' && v.width === WIDTH && v.height === HEIGHT, `picture: ${v ? `${v.codec} ${v.profile}, ${v.width} x ${v.height}, ${v.pixels}` : 'none'}`);
  must(v !== null && Math.abs(v.rate - RATE) < 0.01 && v.frames === sheet.frames, `${v?.frames ?? 0} pictures of ${sheet.frames}, ${v?.rate.toFixed(2) ?? 0} a second`);
  const [least, most] = sheet.length ?? [0, Infinity];
  must(m.seconds >= least && m.seconds <= most, `length ${time(m.seconds)}${sheet.length ? `, asked for ${time(least)} to ${time(most)}` : ''}`);
  const bits = (m.bytes * 8) / Math.max(1, m.seconds);
  must(bits < RATE_LIMIT, `size ${(m.bytes / 1e6).toFixed(0)} MB, ${(bits / 1e6).toFixed(1)} Mbit/s`);
  must(startsAtOnce(film), 'it plays before all of it is loaded');
  const names = namesHere();
  const secret = privateIn([...Object.values(m.tags), ...m.chapters.map((c) => c.title), ...sheet.words.map((w) => w.text)].join('\n'), names);
  must(secret === null, secret === null ? 'nothing private in its words and tags' : `its words or tags hold ${secret}`);
  must(m.chapters.length === sheet.chapters.length, `${m.chapters.length} chapters`);
  if (!v) return found;

  const said = await ffmpeg(['-i', film, '-vf', `blackdetect=d=${BLACK}:pic_th=0.985:pix_th=0.05,scale=960:540:flags=area,tblend=all_mode=difference,signalstats,metadata=print:key=lavfi.signalstats.YMAX`, ...(a ? ['-af', `silencedetect=n=-55dB:d=${SILENT},ebur128=peak=true,astats=measure_overall=Flat_factor+Peak_level:measure_perchannel=none`] : []), '-f', 'null', '-'], 'info');
  const judge = (what: string, spans: { from: number; to: number }[], reason: 'still' | 'dark' | 'silent', least: number): void => {
    const named = sheet.shots.filter((s) => s[reason] !== null);
    const left = spans.flatMap((s) => unnamed(s, named)).filter((s) => s.to - s.from >= least);
    for (const s of left) bad(`${what} from ${time(s.from)} to ${time(s.to)}, and the script gives no reason`);
    if (left.length === 0) good(`nowhere without a reason: ${what}`);
  };
  judge('the picture stands still', standing(said), 'still', STILL * 0.9);
  judge('the picture is black', stretches(said, 'black', m.seconds), 'dark', BLACK * 0.9);

  must(a !== null && a.codec === 'aac' && a.rate === 48_000 && a.channels === 2 && Math.abs(a.seconds - m.seconds) < 0.1, `sound: ${a ? `${a.codec}, ${a.rate} Hz, ${a.channels} channels, ${time(a.seconds)}` : 'none'}`);
  if (a) {
    judge('there is no sound', stretches(said, 'silence', m.seconds), 'silent', SILENT * 0.9);
    const loud = Number([...said.matchAll(/\bI:\s+(-?[\d.]+) LUFS/g)].at(-1)?.[1] ?? NaN);
    const peak = Number([...said.matchAll(/True peak:\s+Peak:\s+(-?[\d.]+|-inf) dBFS/g)].at(-1)?.[1] ?? NaN);
    const flat = Number(/Flat factor: (\S+)/.exec(said)?.[1] ?? 0);
    must(loud > -24 && loud < -12, `loudness ${loud} LUFS`);
    must(peak <= -0.5 && flat < 5, `the highest peak ${peak} dB, not clipped`);
    for (const s of sheet.shots) if (s.clipped > 50) bad(`the recording itself is clipped at ${time(s.from)} (${s.clipped} samples)`);
  }

  const shots = sheet.shots.filter((s) => s.camera !== null && s.speed < 1.001);
  const uneven = shots.flatMap((s) => s.uneven);
  const rough = stutters(shots.flatMap((s) => {
    const hitch = s.hitch === null ? null : hitchIn(s.uneven);
    if (!hitch) return s.uneven;
    good(`one hitch of ${(hitch.to - hitch.from + 2 / RATE).toFixed(2)} s at ${time(hitch.from)}, named: ${s.hitch}`);
    return s.uneven.filter((at) => at < hitch.from || at > hitch.to);
  }));
  for (const r of rough) bad(`the picture stutters from ${time(r.from)} to ${time(r.to)} (${[...new Set(shots.filter((s) => s.from < r.to && s.to > r.from).map((s) => s.camera))].join(', ')}): ${r.pictures} pictures did not come in their sixtieth of a second, and ${PACE.most} in ${PACE.seconds} seconds may`);
  if (rough.length === 0) good(`an even picture: ${uneven.length} of ${Math.round(shots.reduce((n, s) => n + (s.to - s.from) * RATE, 0))} at true speed did not come in their sixtieth of a second, nowhere more than ${PACE.most} in ${PACE.seconds} seconds`);

  let worst = { contrast: Infinity, text: '' };
  let small = Infinity;
  for (const w of sheet.words) {
    const text = w.text.replace(/\n/g, ' / ');
    const letter = (w.letter * PHONE.width) / WIDTH;
    small = Math.min(small, letter);
    if (letter < LETTER) bad(`"${text}" has letters of ${letter.toFixed(2)} mm on a phone, under ${LETTER} mm`);
    if (w.kind === 'caption' && w.to - w.from < readingTime(w.text) - 0.05) bad(`"${text}" stands ${(w.to - w.from).toFixed(1)} s, too short to be read`);
    const scale = `scale=${Math.max(2, Math.round((w.width * PHONE.points) / WIDTH))}:-1:flags=area,format=gray`;
    const image = await ffmpegBytes(['-i', path.join(dir, w.image), '-vf', `${scale}`, '-f', 'rawvideo', '-']);
    const shown = await ffmpegBytes(['-ss', ((w.from + w.to) / 2).toFixed(3), '-i', film, '-frames:v', '1', '-vf', `crop=${w.width}:${w.height}:${w.x}:${w.y}:exact=1,${scale}`, '-f', 'rawvideo', '-']);
    const contrast = image.length === shown.length ? contrastOf(image, shown) : 1;
    if (contrast < worst.contrast) worst = { contrast, text };
    if (contrast < CONTRAST) bad(`"${text}" at ${time(w.from)} cannot be read: contrast ${contrast.toFixed(1)}, ${CONTRAST} is the least`);
  }
  good(`${sheet.words.length} texts on the picture; the smallest letter ${small.toFixed(2)} mm on a phone, the least contrast ${worst.contrast.toFixed(1)} ("${worst.text}")`);
  return found;
}

/** Whether the film's table stands before its pictures. */
function startsAtOnce(file: string): boolean {
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(16);
    for (let at = 0; fs.readSync(fd, head, 0, 16, at) >= 8; ) {
      const kind = head.toString('latin1', 4, 8);
      if (kind === 'moov') return true;
      if (kind === 'mdat') return false;
      const size = head.readUInt32BE(0);
      at += size === 1 ? Number(head.readBigUInt64BE(8)) : size;
      if (size === 0) return false;
    }
    return false;
  } finally {
    fs.closeSync(fd);
  }
}

/** n pictures of the film, spread evenly, as somebody would jump through it. */
export async function stills(film: string, seconds: number, n: number, dir: string): Promise<string[]> {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    const t = ((i + 0.5) * seconds) / n;
    const file = path.join(dir, `${String(i + 1).padStart(2, '0')}-${time(t).replace(':', 'm')}s.png`);
    await ffmpeg(['-ss', t.toFixed(3), '-i', film, '-frames:v', '1', '-update', '1', file]);
    out.push(file);
  }
  return out;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const argv = process.argv.slice(2);
  const film = argv.find((a) => !a.startsWith('--'));
  if (!film) {
    console.error('usage: npx tsx tools/film/check.ts <film.mp4> [--stills=<n>]');
    process.exit(2);
  }
  const dir = film.replace(/\.mp4$/, '.work');
  const sheet = JSON.parse(fs.readFileSync(path.join(dir, 'film.json'), 'utf8')) as FilmSheet;
  const findings = await check(film, sheet, dir);
  for (const f of findings) console.log(`${f.fault ? 'WRONG' : '   ok'}  ${f.what}`);
  const n = Number(argv.find((a) => a.startsWith('--stills='))?.slice(9) ?? 0);
  if (n > 0) for (const f of await stills(film, (await probe(film)).seconds, n, path.join(dir, 'stills'))) console.log(f);
  process.exit(findings.some((f) => f.fault) ? 1 : 0);
}

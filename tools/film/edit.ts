/**
 * Makes the film of a script (script.ts) out of recordings (recording.ts), which it only reads.
 *
 *   node tools/dev/heavy.mjs --class=cpu --label=film -- npx tsx tools/film/edit.ts tools/film/films/launch.json [--out=out/film]
 *   npx tsx tools/film/edit.ts <script> --plan     only says what the film would be
 *
 * Every shot is rendered into a file of its own under <out>/<name>.work and kept: a run that was broken off, or a script of which
 * one shot changed, renders what is missing. The shots are then put one after another without another encoding, with one
 * gain for the whole film's sound. The same script, recordings and ffmpeg give the same film to the byte.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ffmpeg, pictureTimes, probe } from './ffmpeg';
import { namesHere } from './private';
import { openRecording, type Recording } from './recording';
import { RATE, SAMPLES, timelineOf, type FilmScript, type Shot, type Timeline, type Words, type WordsKind } from './script';
import { drawWords, HEIGHT, WIDTH, type Drawn } from './words';

/** What the check has to know of a film: where which picture came from, and what the script says of it. Times are seconds of film. */
export interface FilmSheet {
  name: string;
  frames: number;
  length: [number, number] | null;
  chapters: { title: string; at: number }[];
  shots: { from: number; to: number; camera: string | null; source: [number, number] | null; speed: number; still: string | null; dark: string | null; silent: string | null; hitch: string | null; /** Where a picture is shown twice or left out, because the recording had none or two for that sixtieth. */ uneven: number[]; /** Samples of the recording that stand at the end of the scale. */ clipped: number }[];
  words: { kind: WordsKind; text: string; from: number; to: number; image: string; x: number; y: number; width: number; height: number; letter: number }[];
}

/** A change of how a shot is rendered makes every kept one worthless. */
const FORM = 2;
const LOUDNESS = -16;
/** The highest the sound may reach, dB: the encoder of the sound may go a little over what it is given. */
const PEAK = -2;
const X264 = ['-c:v', 'libx264', '-preset', 'medium', '-crf', '19', '-maxrate', '18M', '-bufsize', '36M', '-profile:v', 'high', '-level:v', '4.2', '-pix_fmt', 'yuv420p', '-g', '120', '-threads', '12', '-x264-params', 'open-gop=0:stitchable=1', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', '-color_range', 'tv'];
const EXACT = ['-fflags', '+bitexact', '-flags:v', '+bitexact', '-flags:a', '+bitexact', '-map_metadata', '-1'];

const inOrder = async <T>(items: readonly T[], work: (t: T, i: number) => Promise<void>): Promise<void> => {
  for (let i = 0; i < items.length; i++) await work(items[i]!, i);
};

/**
 * How far the pictures are moved, s, so that each falls into a sixtieth of its own. The capture and the film both count sixtieths
 * but not from the same moment: where a picture comes at the edge between two, a millisecond of noise would show one twice and
 * drop the next, over and over.
 */
export function steadiest(times: readonly number[], from: number, to: number): { shift: number; uneven: number[] } {
  const frames = Math.round((to - from) * RATE);
  let best: { shift: number; uneven: number[] } | null = null;
  for (const ms of [0, 1, -1, 2, -2, 3, -3, 4, -4, 5, -5, 6, -6, 7, -7, 8, -8]) {
    const taken = new Set<number>();
    const uneven: number[] = [];
    for (const t of times) {
      const k = Math.round((t - from + ms / 1000) * RATE);
      if (k < 0 || k >= frames) continue;
      if (taken.has(k)) uneven.push(k);
      taken.add(k);
    }
    for (let k = 0; k < frames; k++) if (!taken.has(k)) uneven.push(k);
    if (!best || uneven.length < best.uneven.length) best = { shift: ms / 1000, uneven: uneven.sort((a, b) => a - b) };
  }
  return best!;
}

/** The sound of a shot at its speed: a stretch by more than two is made in steps, which keep the pitch. */
function faster(speed: number): string[] {
  const steps: string[] = [];
  let left = speed;
  for (; left > 2; left /= 2) steps.push('atempo=2');
  if (left > 1.0001) steps.push(`atempo=${left.toFixed(6)}`);
  return steps;
}

async function renderShot(shot: Shot, r: Recording | null, drawn: ReadonlyMap<Words, Drawn>, wordsDir: string, to: { picture: string; sound: string; facts: string }): Promise<void> {
  const seconds = shot.frames / RATE;
  const inputs: string[] = [];
  const graph: string[] = [];
  let shift = 0;
  let uneven: number[] = [];
  let clipped = 0;
  if (shot.source && r) {
    const file = path.join(r.dir, shot.source.file);
    const media = await probe(file);
    if (!media.video) throw new Error(`${file} has no picture`);
    if (shot.speed < 1.001) ({ shift, uneven } = steadiest(await pictureTimes(file, shot.source.from - 0.05, shot.source.to + 0.05), shot.source.from, shot.source.to));
    // (A little more than is shown: what is moved must not run out.)
    inputs.push('-ss', shot.source.from.toFixed(4), '-t', (shot.source.to - shot.source.from + 0.25).toFixed(4), '-i', file);
    const scale = media.video.width !== WIDTH || media.video.height !== HEIGHT || !media.video.pixels.startsWith('yuv') ? [`scale=${WIDTH}:${HEIGHT}:force_original_aspect_ratio=decrease:flags=lanczos:out_color_matrix=bt709:out_range=tv`, `pad=${WIDTH}:${HEIGHT}:-1:-1`] : [];
    graph.push(`[0:v]setpts=(PTS+${shift.toFixed(4)}/TB)/${shot.speed.toFixed(6)},fps=${RATE}:start_time=0,${[...scale, 'format=yuv420p', 'setsar=1'].join(',')}[p0]`);
    const tame = ['asetpts=PTS-STARTPTS', `aresample=${SAMPLES}`, 'aformat=sample_fmts=fltp:channel_layouts=stereo'];
    if (shot.source.sound) {
      const said = await ffmpeg([...inputs, '-vn', '-af', 'astats=measure_overall=Peak_level+Peak_count:measure_perchannel=none', '-f', 'null', '-'], 'info');
      const peak = Number(/Peak level dB: (\S+)/.exec(said)?.[1] ?? -99);
      clipped = peak > -0.01 ? Math.round(Number(/Peak count: (\S+)/.exec(said)?.[1] ?? 0)) : 0;
      graph.push(`[0:a]aresample=async=1:first_pts=0,${[...tame, ...faster(shot.speed), `volume=${shot.gain}dB`].join(',')}[s0]`);
    } else graph.push(`anullsrc=r=${SAMPLES}:cl=stereo,atrim=end=${seconds}[s0]`);
  } else {
    graph.push(`color=c=black:s=${WIDTH}x${HEIGHT}:r=${RATE}:d=${seconds + 1},format=yuv420p,setsar=1[p0]`);
    graph.push(`anullsrc=r=${SAMPLES}:cl=stereo,atrim=end=${seconds}[s0]`);
  }
  const first = shot.source ? 1 : 0;
  shot.words.forEach((w, i) => {
    const d = drawn.get(w)!;
    const lasts = w.frames / RATE;
    const from = (w.frames === shot.frames && w.kind === 'sign') || w.kind === 'card' ? null : 0.2;
    inputs.push('-loop', '1', '-framerate', String(RATE), '-t', lasts.toFixed(4), '-i', path.join(wordsDir, d.file));
    const soft = from === null ? '' : `,fade=t=in:st=0:d=${from}:alpha=1,fade=t=out:st=${(lasts - from).toFixed(4)}:d=${from}:alpha=1`;
    graph.push(`[${first + i}:v]scale=out_color_matrix=bt709:out_range=tv,format=yuva420p${soft},setpts=PTS+${((w.from - shot.at) / RATE).toFixed(6)}/TB[w${i}]`);
    graph.push(`[p${i}][w${i}]overlay=${d.x}:${d.y}:eof_action=pass:format=yuv420[p${i + 1}]`);
  });
  const fades = [...(shot.fadeIn > 0 ? [`fade=t=in:st=0:d=${shot.fadeIn}`] : []), ...(shot.fadeOut > 0 ? [`fade=t=out:st=${(seconds - shot.fadeOut).toFixed(4)}:d=${shot.fadeOut}`] : [])];
  graph.push(`[p${shot.words.length}]tpad=stop=-1:stop_mode=clone,trim=end_frame=${shot.frames},setpts=PTS-STARTPTS${fades.map((f) => `,${f}`).join('')},setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv[picture]`);
  // (A cut in a loud sound is a crack: a hundredth of a second up and down takes it away.)
  const soften = [`afade=t=in:st=0:d=${Math.max(0.012, shot.fadeIn)}`, `afade=t=out:st=${(seconds - Math.max(0.012, shot.fadeOut)).toFixed(4)}:d=${Math.max(0.012, shot.fadeOut)}`];
  graph.push(`[s0]apad,atrim=end_sample=${Math.round(seconds * SAMPLES)},asetpts=PTS-STARTPTS,${soften.join(',')}[sound]`);
  const [picture, sound] = [`${to.picture}.next.mp4`, `${to.sound}.next.wav`];
  await ffmpeg([...inputs, '-filter_complex', graph.join(';'), '-map', '[picture]', ...X264, '-r', String(RATE), '-video_track_timescale', '15360', ...EXACT, picture, '-map', '[sound]', '-c:a', 'pcm_f32le', '-ar', String(SAMPLES), ...EXACT, sound]);
  const made = (await probe(picture)).video;
  if (made?.frames !== shot.frames) throw new Error(`a shot of ${shot.frames} pictures came out with ${made?.frames ?? 0}`);
  fs.renameSync(picture, to.picture);
  fs.renameSync(sound, to.sound);
  // (Written last: it says that the other two are whole.)
  fs.writeFileSync(to.facts, JSON.stringify({ uneven, clipped }));
}

const listOf = (files: readonly string[], seconds: readonly number[]): string => `ffconcat version 1.0\n${files.map((f, i) => `file '${path.basename(f)}'\nduration ${seconds[i]!.toFixed(6)}\n`).join('')}`;

async function join(timeline: Timeline, pictures: readonly string[], sounds: readonly string[], work: string, out: string): Promise<void> {
  const seconds = timeline.shots.map((s) => s.frames / RATE);
  fs.writeFileSync(path.join(work, 'pictures.txt'), listOf(pictures, seconds));
  fs.writeFileSync(path.join(work, 'sounds.txt'), listOf(sounds, seconds));
  const said = await ffmpeg(['-f', 'concat', '-i', path.join(work, 'sounds.txt'), '-af', 'ebur128=peak=true', '-f', 'null', '-'], 'info');
  const level = Number([...said.matchAll(/\bI:\s+(-?[\d.]+) LUFS/g)].at(-1)?.[1] ?? NaN);
  // (Without any sound the scale ends at -70: nothing is raised to be heard that is not there.)
  const gain = Number.isFinite(level) && level > -60 ? Math.max(-24, Math.min(24, LOUDNESS - level)) : 0;
  const total = timeline.frames / RATE;
  const escaped = (s: string): string => s.replace(/([=;#\\\n])/g, '\\$1');
  const marks = timeline.chapters.map((c, i) => `[CHAPTER]\nTIMEBASE=1/${RATE}\nSTART=${i === 0 ? 0 : c.at}\nEND=${timeline.chapters[i + 1]?.at ?? timeline.frames}\ntitle=${escaped(c.title)}\n`);
  fs.writeFileSync(path.join(work, 'chapters.txt'), `;FFMETADATA1\n${marks.join('')}`);
  const next = `${out}.next.mp4`;
  await ffmpeg([
    '-f', 'concat', '-i', path.join(work, 'pictures.txt'), '-f', 'concat', '-i', path.join(work, 'sounds.txt'), '-i', path.join(work, 'chapters.txt'),
    '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-af', `volume=${gain.toFixed(2)}dB,alimiter=limit=${(10 ** (PEAK / 20)).toFixed(5)}:attack=4:release=60:level=false,atrim=end=${total}`,
    '-c:a', 'aac', '-b:a', '256k', '-ar', String(SAMPLES), ...EXACT, '-map_chapters', '2', '-movflags', '+faststart', next,
  ]);
  fs.renameSync(next, out);
}

export interface EditOptions {
  out: string;
  say?: (line: string) => void;
  /** Draws the words; a test without a browser gives its own. */
  draw?: typeof drawWords;
}

/** The film at `<out>/<name>.mp4`, with what the check needs beside it in `<out>/<name>.work`. */
export async function edit(script: FilmScript, o: EditOptions): Promise<{ film: string; sheet: FilmSheet; rendered: number }> {
  const say = o.say ?? (() => undefined);
  if (!/^[a-z0-9-]+$/.test(script.name)) throw new Error('the name of a film is small letters, digits and dashes');
  const recordings: Record<string, Recording> = {};
  for (const [id, dir] of Object.entries(script.recordings)) recordings[id] = await openRecording(path.resolve(dir));
  const timeline = timelineOf(script, recordings, namesHere());
  const work = path.join(o.out, `${script.name}.work`);
  fs.mkdirSync(work, { recursive: true });
  const wordsDir = path.join(work, 'words');
  const all = timeline.shots.flatMap((s) => s.words);
  const drawn = await (o.draw ?? drawWords)(all, wordsDir);

  const pictures: string[] = [];
  const sounds: string[] = [];
  const facts: { uneven: number[]; clipped: number }[] = [];
  let rendered = 0;
  await inOrder(timeline.shots, async (shot, i) => {
    const r = shot.source ? recordings[shot.source.recording]! : null;
    const source = r && shot.source ? fs.statSync(path.join(r.dir, shot.source.file)) : null;
    // (Where a shot stands in the film is not part of what it is: one that only moves is kept.)
    const what = { ...shot, at: 0, chapter: null, source: shot.source && { ...shot.source, zero: r!.zero, bytes: source!.size }, words: shot.words.map((w) => ({ ...drawn.get(w)!, from: w.from - shot.at, frames: w.frames, kind: w.kind })) };
    const key = createHash('sha256').update(JSON.stringify([FORM, X264, what])).digest('hex').slice(0, 16);
    const to = { picture: path.join(work, `${key}.mp4`), sound: path.join(work, `${key}.wav`), facts: path.join(work, `${key}.json`) };
    if (!fs.existsSync(to.facts)) {
      const t = Date.now();
      await renderShot(shot, r, drawn, wordsDir, to);
      rendered++;
      say(`shot ${i + 1} of ${timeline.shots.length}: ${(shot.frames / RATE).toFixed(1)} s of film in ${((Date.now() - t) / 1000).toFixed(1)} s`);
    }
    pictures.push(to.picture);
    sounds.push(to.sound);
    facts.push(JSON.parse(fs.readFileSync(to.facts, 'utf8')) as { uneven: number[]; clipped: number });
  });

  const film = path.join(o.out, `${script.name}.mp4`);
  await join(timeline, pictures, sounds, work, film);
  const s = (frames: number): number => frames / RATE;
  const sheet: FilmSheet = {
    name: script.name,
    frames: timeline.frames,
    length: timeline.length,
    chapters: timeline.chapters.map((c) => ({ title: c.title, at: s(c.at) })),
    shots: timeline.shots.map((x, i) => ({ from: s(x.at), to: s(x.at + x.frames), camera: x.source ? `${x.source.recording}/${x.source.camera}` : null, source: x.source && [x.source.from, x.source.to], speed: x.speed, still: x.still, dark: x.dark, silent: x.silent, hitch: x.hitch, clipped: facts[i]!.clipped, uneven: facts[i]!.uneven.map((k) => s(x.at + k)) })),
    words: all.map((w) => {
      const { file, ...box } = drawn.get(w)!;
      return { kind: w.kind, text: w.text, from: s(w.from), to: s(w.from + w.frames), image: `words/${file}`, ...box };
    }),
  };
  fs.writeFileSync(path.join(work, 'film.json'), `${JSON.stringify(sheet, null, 1)}\n`);
  // What earlier versions of the script left behind.
  const kept = new Set([...pictures, ...sounds].map((f) => path.basename(f).slice(0, 16)));
  for (const f of fs.readdirSync(work)) if (/^[0-9a-f]{16}\./.test(f) && !kept.has(f.slice(0, 16))) fs.rmSync(path.join(work, f));
  return { film, sheet, rendered };
}

export function planText(t: Timeline): string {
  const clock = (frames: number): string => `${Math.floor(frames / RATE / 60)}:${(frames / RATE % 60).toFixed(1).padStart(4, '0')}`;
  const rows = t.shots.map((s) => {
    const what = s.source ? `${s.source.recording}/${s.source.camera} ${s.source.from.toFixed(1)} to ${s.source.to.toFixed(1)} s${s.speed > 1.001 ? `, ${s.speed.toFixed(1)} times as fast` : ''}` : 'card';
    return `${clock(s.at).padStart(7)}  ${(s.frames / RATE).toFixed(1).padStart(6)} s  ${what}${s.words.map((w) => `\n${' '.repeat(20)}${w.kind}: ${w.text.replace(/\n/g, ' / ')}`).join('')}`;
  });
  return `${t.name}: ${clock(t.frames)}\n${rows.join('\n')}`;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const argv = process.argv.slice(2);
  const file = argv.find((a) => !a.startsWith('--'));
  if (!file) {
    console.error('usage: npx tsx tools/film/edit.ts <script.json> [--out=<folder>] [--plan]');
    process.exit(2);
  }
  const script = JSON.parse(fs.readFileSync(file, 'utf8')) as FilmScript;
  try {
    if (argv.includes('--plan')) {
      const recordings: Record<string, Recording> = {};
      for (const [id, dir] of Object.entries(script.recordings)) recordings[id] = await openRecording(path.resolve(dir));
      console.log(planText(timelineOf(script, recordings, namesHere())));
    } else {
      const { film, sheet, rendered } = await edit(script, { out: path.resolve(argv.find((a) => a.startsWith('--out='))?.slice(6) ?? path.join('out', 'film')), say: (l) => console.log(l) });
      console.log(`${film}: ${(sheet.frames / RATE).toFixed(1)} s, ${rendered} of ${sheet.shots.length} shots rendered now. Next: npx tsx tools/film/check.ts ${path.relative('.', film).replace(/\\/g, '/')}`);
    }
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
}

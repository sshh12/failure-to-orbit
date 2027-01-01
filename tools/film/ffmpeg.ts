/** ffmpeg and ffprobe as this machine has them: on the path, or in the folder FFMPEG_DIR names. */
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';

const program = (name: string): string => (process.env.FFMPEG_DIR ? path.join(process.env.FFMPEG_DIR, name) : name);

export const haveFfmpeg = (): boolean => spawnSync(program('ffmpeg'), ['-version'], { windowsHide: true }).status === 0;

function run(name: 'ffmpeg' | 'ffprobe', args: readonly string[], cwd?: string): Promise<{ out: Buffer; said: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(program(name), args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, ...(cwd === undefined ? {} : { cwd }) });
    const out: Buffer[] = [];
    let said = '';
    child.stdout.on('data', (d: Buffer) => out.push(d));
    child.stderr.on('data', (d: Buffer) => void (said += d.toString('utf8')));
    child.on('error', (e) => reject(new Error(`${name} cannot be started (${e.message}): install it, or name its folder in FFMPEG_DIR`)));
    child.on('close', (code) => (code === 0 ? resolve({ out: Buffer.concat(out), said }) : reject(new Error(`${name} ${args.join(' ').slice(0, 1500)}\nfailed (${code}): ${said.trim().slice(-2500)}`))));
  });
}

/** Runs ffmpeg over whatever stands at the output; resolves with what its filters said. */
export const ffmpeg = async (args: readonly string[], level: 'error' | 'info' = 'error', cwd?: string): Promise<string> => (await run('ffmpeg', ['-hide_banner', '-nostdin', '-nostats', '-v', level, '-y', ...args], cwd)).said;

/** The bytes ffmpeg writes to its standard output. */
export const ffmpegBytes = async (args: readonly string[]): Promise<Buffer> => (await run('ffmpeg', ['-hide_banner', '-nostdin', '-nostats', '-v', 'error', ...args])).out;

export interface Media {
  seconds: number;
  bytes: number;
  video: { codec: string; profile: string; pixels: string; width: number; height: number; rate: number; frames: number; matrix: string } | null;
  audio: { codec: string; rate: number; channels: number; seconds: number } | null;
  tags: Record<string, string>;
  chapters: { title: string; start: number }[];
}

interface Probed {
  streams?: { codec_type: string; codec_name?: string; profile?: string; pix_fmt?: string; width?: number; height?: number; avg_frame_rate?: string; nb_frames?: string; color_space?: string; sample_rate?: string; channels?: number; duration?: string; tags?: Record<string, string> }[];
  format?: { duration?: string; size?: string; tags?: Record<string, string> };
  chapters?: { start_time: string; tags?: Record<string, string> }[];
}

export async function probe(file: string): Promise<Media> {
  const { out } = await run('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-show_chapters', '-of', 'json', file]);
  const j = JSON.parse(out.toString('utf8')) as Probed;
  const v = j.streams?.find((s) => s.codec_type === 'video');
  const a = j.streams?.find((s) => s.codec_type === 'audio');
  const [num = 0, den = 1] = (v?.avg_frame_rate ?? '0/1').split('/').map(Number);
  return {
    seconds: Number(j.format?.duration ?? 0),
    bytes: Number(j.format?.size ?? 0),
    video: v ? { codec: v.codec_name ?? '', profile: v.profile ?? '', pixels: v.pix_fmt ?? '', width: v.width ?? 0, height: v.height ?? 0, rate: den > 0 ? num / den : 0, frames: Number(v.nb_frames ?? 0), matrix: v.color_space ?? '' } : null,
    audio: a ? { codec: a.codec_name ?? '', rate: Number(a.sample_rate ?? 0), channels: a.channels ?? 0, seconds: Number(a.duration ?? 0) } : null,
    tags: Object.assign({}, j.format?.tags, ...(j.streams ?? []).map((s) => s.tags ?? {})) as Record<string, string>,
    chapters: (j.chapters ?? []).map((c) => ({ title: c.tags?.title ?? '', start: Number(c.start_time) })),
  };
}

/** The moments of the pictures of a file between two of its times, s, in order. */
export async function pictureTimes(file: string, from = 0, to?: number): Promise<number[]> {
  const span = to === undefined ? [] : ['-read_intervals', `${Math.max(0, from).toFixed(3)}%${to.toFixed(3)}`];
  const { out } = await run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', ...span, '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', file]);
  const times = out.toString('utf8').split('\n').map((l) => parseFloat(l)).filter((t) => Number.isFinite(t) && t >= from && (to === undefined || t < to));
  return times.sort((a, b) => a - b);
}

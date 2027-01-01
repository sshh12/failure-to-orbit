/** A film made of small recordings, opened and looked at as whoever has to show it would. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { check, type Finding } from '../../../tools/film/check';
import { edit } from '../../../tools/film/edit';
import { ffmpeg, haveFfmpeg, probe } from '../../../tools/film/ffmpeg';
import { appendEvent, openRecording, saveIndex } from '../../../tools/film/recording';
import type { FilmScript, Words } from '../../../tools/film/script';
import type { Drawn } from '../../../tools/film/words';

const dir = path.join(os.tmpdir(), `film-test-${process.pid}`);

/** Bars in place of letters, so that no browser is needed: white on a dark box, `letter` pixels high. */
const bars = (letter: number) => async (all: readonly Words[], to: string): Promise<Map<Words, Drawn>> => {
  fs.mkdirSync(to, { recursive: true });
  const png = new PNG({ width: 600, height: 120 });
  for (let i = 0; i < 600 * 120; i++) {
    const [x, y] = [i % 600, Math.floor(i / 600)];
    const on = x > 40 && x < 560 && y > 30 && y < 90 && x % 40 < 14;
    png.data.set(on ? [255, 255, 255, 255] : [8, 10, 15, 205], i * 4);
  }
  fs.writeFileSync(path.join(to, `${letter}.png`), PNG.sync.write(png));
  return new Map(all.map((w) => [w, { file: `${letter}.png`, x: 100, y: w.kind === 'sign' ? 200 : 800, width: 600, height: 120, letter }]));
};

const plain = (source: string): string => `${source}s=640x360:r=60:d=20`;

async function record(name: string, picture: string, sound: string): Promise<string> {
  const to = path.join(dir, name);
  fs.mkdirSync(to, { recursive: true });
  // As the recorder leaves it when it is killed: not closed, and without an end in the index.
  await ffmpeg(['-f', 'lavfi', '-i', picture, '-f', 'lavfi', '-i', `${sound}:d=20`, '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'libopus', '-ac', '2', '-f', 'matroska', path.join(to, 'tower-1.mkv.part')]);
  saveIndex(to, { name, zero: 0, commit: '', parts: [{ camera: 'tower', file: 'tower-1.mkv', start: 5, end: null }] });
  appendEvent(to, { at: 12, camera: 'tower', what: 'lift-off' });
  return to;
}

const script = (recording: string, shot = {}): FilmScript => ({
  name: 'film', title: { lines: ['A test'], for: 1 }, end: { lines: ['The end'], for: 1 }, recordings: { a: recording },
  chapters: [{ title: 'One', shots: [{ camera: 'tower', from: 'lift-off - 1', to: 'lift-off + 3', captions: [{ text: 'It leaves the pad.', at: 1 }], ...shot }] }],
});
const faults = (f: Finding[]): string[] => f.filter((x) => x.fault).map((x) => x.what);

describe.skipIf(!haveFfmpeg())('a rendered film', () => {
  let moving = '';
  beforeAll(async () => {
    moving = await record('moving', plain('testsrc2='), 'sine=f=300');
  }, 60_000);
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('comes out of a recording that was broken off, passes its check, and is the same film when it is made again', async () => {
    const s: FilmScript = { ...script(moving), length: [7, 9] };
    s.chapters[0]!.shots.push({ camera: 'tower', from: 'lift-off + 3', to: 'lift-off + 11', speed: 4 });
    const first = await edit(s, { out: path.join(dir, 'one'), draw: bars(40) });
    expect(faults(await check(first.film, first.sheet, path.join(dir, 'one', 'film.work')))).toEqual([]);
    expect((await probe(first.film)).seconds).toBeCloseTo(8, 1);
    expect((await edit(s, { out: path.join(dir, 'one'), draw: bars(40) })).rendered).toBe(0);
    const again = await edit(s, { out: path.join(dir, 'two'), draw: bars(40) });
    expect(fs.readFileSync(again.film).equals(fs.readFileSync(first.film))).toBe(true);
    s.chapters[0]!.shots[1]!.speed = 8;
    expect((await edit(s, { out: path.join(dir, 'one'), draw: bars(40) })).rendered).toBe(1);
    expect((await openRecording(moving)).parts[0]!.end).toBeCloseTo(25, 0);
  }, 120_000);

  it('is not taken for a picture that stands still while a far ship crosses an empty sky', async () => {
    const far = await record('far', `${plain('color=c=0x5080c0:')}[sky];color=c=white:s=4x4:r=60:d=20[ship];[sky][ship]overlay=x=100+12*t:y=100`, 'sine=f=300');
    const out = path.join(dir, 'sky');
    const f = await edit(script(far), { out, draw: bars(40) });
    expect(faults(await check(f.film, f.sheet, path.join(out, 'film.work')))).toEqual([]);
  }, 60_000);

  it('is not passed with a picture that stands still, a black one, silence, or words too small to read', async () => {
    const still = await record('still', plain('smptebars='), 'anullsrc=r=48000:cl=stereo');
    const black = await record('black', plain('color=c=black:'), 'sine=f=300');
    const judged = async (s: FilmScript, letter = 40): Promise<string> => {
      const out = path.join(dir, `f${fs.readdirSync(dir).length}`);
      const f = await edit(s, { out, draw: bars(letter) });
      return faults(await check(f.film, f.sheet, path.join(out, 'film.work'))).join('\n');
    };
    const stands = await judged(script(still));
    expect(stands).toMatch(/stands still from 0:0/);
    expect(stands).toMatch(/no sound from 0:0/);
    expect(await judged(script(still, { still: 'a test chart', silent: 'there is no air' }))).not.toMatch(/stands still|no sound/);
    expect(await judged(script(black, { still: 'black' }))).toMatch(/black from 0:0/);
    expect(await judged(script(moving), 20)).toMatch(/letters of 0\.73 mm on a phone/);
  }, 180_000);
});

/** What somebody who watches a proof film is told, and what whoever cuts one is refused. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { watchPage } from '../../../tools/film/capture';
import { hitchIn, stutters } from '../../../tools/film/check';
import { openRecording, saveIndex, type FilmEvent, type Recording, type RecordingIndex } from '../../../tools/film/recording';
import { timelineOf, type FilmScript, type ShotScript, type Timeline } from '../../../tools/film/script';

const recording: Recording = {
  name: 'flight', dir: '', zero: 1_000_000, commit: '',
  parts: [
    { camera: 'tower', file: 'tower-1.mkv', start: 10, end: 400, sound: true },
    { camera: 'pilot', file: 'pilot-1.mkv', start: 0, end: 300, sound: true },
    { camera: 'pilot', file: 'pilot-2.mkv', start: 1000, end: 1300, sound: true },
  ],
  events: [
    { at: 60, camera: 'pilot', what: 'engines on' },
    { at: 200, camera: 'pilot', what: 'engines off' },
    { at: 210, camera: 'pilot', what: 'engines on' },
    { at: 250, camera: 'pilot', what: 'private', facts: { kind: 'an e-mail address' } },
    { at: 260, camera: 'pilot', what: 'private gone' },
  ],
};
/** What a page says of itself once a second, while the game's clock runs as fast as `warp` says of each second. */
const states = (camera: string, from: number, to: number, ut: number, warp: (at: number) => number = () => 1): FilmEvent[] => {
  const out: FilmEvent[] = [];
  for (let at = from; at <= to; ut += warp(at), at++) out.push({ at, camera, what: 'state', facts: { ut, situation: 'orbiting' } });
  return out;
};
const script = (shots: ShotScript[], more: Partial<FilmScript> = {}): FilmScript => ({ name: 'film', title: { lines: ['Title'] }, end: { lines: ['End'] }, recordings: { a: 'x' }, chapters: [{ title: 'One', shots }], ...more });
const cut = (shots: ShotScript[], more?: Partial<FilmScript>, events = recording.events): Timeline => timelineOf(script(shots, more), { a: { ...recording, events } }, ['somebody']);
/** The signs over the n-th shot. */
const signs = (t: Timeline, n: number): string[] => t.shots.filter((s) => s.source)[n]!.words.filter((w) => w.kind === 'sign').map((w) => w.text);

describe('a film of what happened', () => {
  it('says on the picture what was sped up, for as long as it is', () => {
    const t = cut([{ camera: 'tower', from: 'engines on', to: 'engines off', speed: 8 }]);
    const shot = t.shots[1]!;
    expect(signs(t, 0)).toEqual(['8× SPEED\n2 MIN IN 18 SEC']);
    expect(shot.words.find((w) => w.kind === 'sign')).toMatchObject({ from: shot.at, frames: shot.frames });
  });

  it('says what was left out between two shots, also from one camera to another, and nothing where nothing was', () => {
    const t = cut([
      { camera: 'tower', from: 20, to: 30 },
      { camera: 'pilot', from: 30, to: 40 },
      { camera: 'pilot', from: 1000, to: 1010 },
      { camera: 'tower', from: 100, to: 110 },
    ]);
    expect([0, 1, 2, 3].map((n) => signs(t, n))).toEqual([[], [], ['CUT\n16 MIN LATER'], ['SEEN AGAIN\n15 MIN EARLIER']]);
  });

  it('says it as well of a ship that coasts under time warp, for as long as the warp lasts', () => {
    const events = states('pilot', 0, 100, 5000, (at) => (at >= 20 && at < 80 ? 1000 : 1));
    const t = cut([{ camera: 'pilot', from: 25, to: 40 }, { camera: 'pilot', from: 40, to: 90 }, { camera: 'pilot', from: 90, to: 95 }], {}, events);
    expect([0, 1, 2].map((n) => signs(t, n))).toEqual([['1000× SPEED\n4 H 10 MIN IN 15 SEC'], ['1000× SPEED\n11 H 7 MIN IN 40 SEC'], []]);
    const shot = t.shots[2]!;
    expect(shot.words.find((w) => w.kind === 'sign')).toMatchObject({ from: shot.at, frames: 40 * 60 });
  });

  it('counts the time warp in what the film speeds up, and says the highest speed where it changed', () => {
    const events = states('pilot', 0, 100, 5000, (at) => (at < 20 ? 1 : at < 30 ? 10 : 100));
    expect(signs(cut([{ camera: 'pilot', from: 40, to: 80, speed: 8 }], {}, events), 0)).toEqual(['800× SPEED\n1 H 7 MIN IN 5 SEC']);
    expect(signs(cut([{ camera: 'pilot', from: 0, to: 80, speed: 8 }], {}, events), 0)).toEqual(['UP TO 800× SPEED\n1 H 25 MIN IN 10 SEC']);
  });

  it('says of a cut how much of the game it left out: across a time warp, a jump, and from one page to another', () => {
    const warped = states('pilot', 0, 100, 5000, (at) => (at >= 20 && at < 80 ? 1000 : 1));
    expect(signs(cut([{ camera: 'pilot', from: 5, to: 15 }, { camera: 'pilot', from: 85, to: 95 }], {}, warped), 1)).toEqual(['CUT\n16 H 40 MIN LATER']);
    const jumped = states('pilot', 0, 100, 5000, (at) => (at === 50 ? 86_400 * 3 : 1));
    expect(signs(cut([{ camera: 'pilot', from: 5, to: 49 }, { camera: 'pilot', from: 52, to: 60 }], {}, jumped), 1)).toEqual(['CUT\n3 DAYS LATER']);
    const apart = [...states('pilot', 0, 100, 5000), ...states('tower', 0, 100, 5000 + 7200)];
    expect(signs(cut([{ camera: 'pilot', from: 20, to: 30 }, { camera: 'tower', from: 30, to: 40 }], {}, apart), 1)).toEqual(['CUT\n2 H LATER']);
  });

  it('takes a clock that the server sets right by a moment for no speed', () => {
    const events = states('pilot', 0, 100, 5000, (at) => (at === 50 ? 1.5 : 1));
    expect(signs(cut([{ camera: 'pilot', from: 20, to: 80 }], {}, events), 0)).toEqual([]);
  });

  it('refuses a shot that is too short to say what was left out before it', () => {
    expect(() => cut([{ camera: 'tower', from: 20, to: 30 }, { camera: 'tower', from: 60, to: 61 }])).toThrow(/shot 2: something was left out/);
  });

  it('bears one sign all through where it is a short of the best moments', () => {
    const t = cut([{ camera: 'tower', from: 20, to: 25 }, { camera: 'tower', from: 100, to: 101 }], { highlights: 'BEST MOMENTS' });
    expect([signs(t, 0), signs(t, 1)]).toEqual([['BEST MOMENTS'], ['BEST MOMENTS']]);
  });

  it('finds a moment by what the log says of it, on whichever camera is asked for', () => {
    const t = cut([{ camera: 'tower', from: 'engines on#2 - 4', to: 'engines on#2 + 6' }]);
    expect(t.shots[1]!.source).toMatchObject({ camera: 'tower', from: 196, to: 206 });
    expect(() => cut([{ camera: 'tower', from: 'docked', to: 'end' }])).toThrow(/no "docked".*engines on, engines off/);
  });

  it('takes a moment from the page that is named, and refuses one that several pages said at different times', () => {
    const at = (when: string, events: FilmEvent[]): number => cut([{ camera: 'tower', from: when, to: 300 }], {}, events).shots[1]!.source!.from + 10;
    const said = (camera: string | null, ...times: number[]): FilmEvent[] => times.map((t) => ({ at: t, camera, what: 'engines on' }));
    const crew = [...said('tower', 100), ...said('pilot', 110, 150)];
    expect(at('pilot: engines on + 3', crew)).toBe(113);
    expect(at('pilot: engines on#2', crew)).toBe(150);
    expect(() => at('engines on', crew)).toThrow(/said by tower and pilot at different moments.*"tower: engines on"/);
    expect(() => at('engines on#2', crew)).toThrow(/different moments/);
    expect(at('engines on', [...said('tower', 100), ...said('pilot', 100.2)])).toBe(100);
    expect(at('scene: engines on', [...said(null, 90), ...said('pilot', 110)])).toBe(90);
  });

  it('shows nothing that was not filmed', () => {
    expect(() => cut([{ camera: 'pilot', from: 290, to: 1010 }])).toThrow(/did not film 290\.0 to 1010\.0 s; it did 0\.0 to 300\.0, 1000\.0 to 1300\.0/);
  });

  it('shows no page on which an address or a name could be read, and has none in its words', () => {
    expect(() => cut([{ camera: 'pilot', from: 240, to: 255 }])).toThrow(/an e-mail address could be read/);
    expect(() => cut([{ camera: 'tower', from: 240, to: 255 }])).not.toThrow();
    expect(() => cut([{ camera: 'tower', from: 20, to: 40, captions: [{ text: 'Somebody flies it' }] }])).toThrow(/a name of this computer or its owner/);
  });

  it('gives every caption the time it takes to read it', () => {
    const text = 'The first stage has done its work and falls back towards the sea.';
    expect(() => cut([{ camera: 'tower', from: 20, to: 23, captions: [{ text }] }])).toThrow(/does not fit/);
    const words = cut([{ camera: 'tower', from: 20, to: 40, captions: [{ text, when: 25 }] }]).shots[1]!.words.find((w) => w.kind === 'caption')!;
    expect(words.frames / 60).toBeGreaterThan(text.length / 15);
    expect(words.from).toBe(cut([{ camera: 'tower', from: 20, to: 40 }]).shots[1]!.at + 5 * 60);
  });
});

describe('the check of a film', () => {
  it('finds a stutter however long and even the rest of the film is, and says where it is', () => {
    // A hitch every eight seconds for a quarter of an hour, and one second in which every third picture is missing.
    const hitches = Array.from({ length: 110 }, (_, i) => i * 8);
    const stutter = Array.from({ length: 20 }, (_, i) => 401 + i / 20);
    const found = stutters([...hitches, ...stutter].sort((a, b) => a - b));
    expect(found).toHaveLength(1);
    expect(found[0]!.from).toBeGreaterThan(395);
    expect(found[0]!.to).toBeLessThan(406);
    expect(stutters(hitches)).toEqual([]);
  });

  it('takes one short hitch for named, and neither a longer stop nor pictures that are missing here and there', () => {
    const run = (from: number, n: number): number[] => Array.from({ length: n }, (_, i) => from + i / 60);
    expect(hitchIn([9, ...run(10, 7), 11])).toEqual({ from: 10, to: expect.closeTo(10.1, 3) });
    expect(hitchIn(run(10, 30))).toBeNull();
    expect(hitchIn([1, 1.2, 1.4, 1.6])).toBeNull();
  });
});

describe('a recording', () => {
  const dir = path.join(os.tmpdir(), `film-recording-${process.pid}`);
  const kept = (index: Partial<RecordingIndex>, files: string[]): void => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    for (const f of files) fs.writeFileSync(path.join(dir, f), 'film');
    saveIndex(dir, { name: 'live', zero: 0, commit: '', parts: [{ camera: 'tower', file: 'tower-1.mkv', start: 0, end: null }], ...index });
  };
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('is left as it is by whoever wants to read it while it is filmed', async () => {
    kept({ filming: { pid: process.pid, since: Date.now() } }, ['tower-1.mkv.part']);
    const before = fs.readFileSync(path.join(dir, 'recording.json'), 'utf8');
    await expect(openRecording(dir)).rejects.toThrow(/still being filmed/);
    expect(fs.readdirSync(dir).sort()).toEqual(['recording.json', 'tower-1.mkv.part']);
    expect(fs.readFileSync(path.join(dir, 'recording.json'), 'utf8')).toBe(before);
  });

  it('says so when more was filmed after a file had been closed, and keeps both', async () => {
    kept({ parts: [{ camera: 'tower', file: 'tower-1.mkv', start: 0, end: 10 }] }, ['tower-1.mkv', 'tower-1.mkv.part']);
    await expect(openRecording(dir)).rejects.toThrow(/holds more film/);
    expect(fs.existsSync(path.join(dir, 'tower-1.mkv.part'))).toBe(true);
  });
});

describe('the log of a filmed page', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('says that the engines burn when an engine does, and not when the small thrusters turn the ship', () => {
    vi.useFakeTimers();
    const said: string[] = [];
    let [engine, thrusters] = [0, 0];
    const module = (type: string, thrust: number): object => ({ type, thrust });
    const page: Record<string, unknown> = {
      filmTell: (_: number, what: string) => void said.push(what),
      __app: { brief: () => ({ ut: 0, met: 0, altitudeAsl: 0, speedSurface: 0, warpFactor: 1, situation: 'suborbital', thrust: engine + thrusters, nextStage: 1, viewMode: 'chase', milestones: [] }), notifications: () => [] },
      __test: { state: () => ({ activeVesselId: 'mine', vessels: [{ id: 'other', parts: [{ modules: [module('engine', 9e5)] }] }, { id: 'mine', parts: [{ modules: [{ type: 'rcs' }, module('engine', engine)] }] }] }) },
    };
    page.top = page;
    vi.stubGlobal('window', page);
    vi.stubGlobal('document', { body: null });
    vi.stubGlobal('requestAnimationFrame', () => 0);
    watchPage({ patterns: [], names: [] });
    const engines = (): string[] => said.filter((w) => w.startsWith('engines'));
    vi.advanceTimersByTime(1000);
    thrusters = 400;
    vi.advanceTimersByTime(1000);
    expect(engines()).toEqual([]);
    engine = 8e5;
    vi.advanceTimersByTime(1000);
    expect(engines()).toEqual(['engines on']);
    engine = 0;
    vi.advanceTimersByTime(1000);
    expect(engines()).toEqual(['engines on', 'engines off']);
  });
});

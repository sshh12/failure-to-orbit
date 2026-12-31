/** What somebody who watches a proof film is told, and what whoever cuts one is refused. */
import { describe, expect, it } from 'vitest';
import type { Recording } from '../../../tools/film/recording';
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
const script = (shots: ShotScript[], more: Partial<FilmScript> = {}): FilmScript => ({ name: 'film', title: { lines: ['Title'] }, end: { lines: ['End'] }, recordings: { a: 'x' }, chapters: [{ title: 'One', shots }], ...more });
const cut = (shots: ShotScript[], more?: Partial<FilmScript>): Timeline => timelineOf(script(shots, more), { a: recording }, ['somebody']);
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

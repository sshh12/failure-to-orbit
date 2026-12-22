/** A page that lost its picture: what the next one takes up, and what the player reads when it is not got over by itself. */
import { describe, expect, it } from 'vitest';
import { createComeBack, notStartedScreen, stoppedScreen } from '@/app/comeBack';

const MINUTE = 60_000;
const ship = { vesselId: 'v7', name: 'Curlew' };
const memory = (): Pick<Storage, 'getItem' | 'setItem'> => {
  const kept = new Map<string, string>();
  return { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => void kept.set(k, v) };
};

describe('the page that is loaded anew', () => {
  it('knows the flight until it is taken up, and a later reload by the player does not go back into it', () => {
    const tab = memory();
    expect(createComeBack(tab, () => 0).flight).toBeNull();
    createComeBack(tab, () => 0).remember(ship);
    const next = createComeBack(tab, () => 10_000);
    expect(next.flight).toEqual(ship);
    expect(createComeBack(tab, () => 20_000).flight).toEqual(ship);
    next.taken();
    expect(createComeBack(tab, () => 30_000).flight).toBeNull();
  });

  it('does not come back by itself a second time soon after the first, and does again after a while', () => {
    const tab = memory();
    expect(createComeBack(tab, () => 0).allowed).toBe(true);
    createComeBack(tab, () => 0).remember(ship);
    expect(createComeBack(tab, () => 2 * MINUTE).allowed).toBe(false);
    expect(createComeBack(tab, () => 20 * MINUTE).allowed).toBe(true);
  });

  it('never reloads for ever in a browser that remembers nothing', () => {
    const refuses = { getItem: () => null, setItem: () => { throw new Error('denied'); } };
    expect(createComeBack(refuses, () => 0).remember(ship)).toBe(false);
    expect(createComeBack(null, () => 0).remember(ship)).toBe(false);
  });
});

describe('the last screen', () => {
  const text = (s: { title: string; lines: string[]; button: string }): string => [s.title, ...s.lines, s.button].join(' ');

  it('says that the ship flies on, how long the seat is kept, and leads back to it', () => {
    const said = stoppedScreen('fault', ship, true, '2 min');
    expect(text(said)).toContain('Curlew is not lost');
    expect(text(said)).toContain('2 min');
    expect(said.button).toBe('Go back to Curlew');
  });

  it('promises no ship where there is none to go back to', () => {
    expect(text(stoppedScreen('fault', 'practice', true, '2 min'))).toContain('A practice flight is not kept');
    expect(text(stoppedScreen('fault', null, true, '2 min'))).not.toMatch(/ship|flight/i);
    expect(stoppedScreen('graphics', ship, false, '2 min').button).toBe('Reload the page');
  });

  it('claims no more than it knows of what went before, and says where the ship is found when the button does not lead to it', () => {
    for (const why of ['graphics', 'fault'] as const) {
      expect(text(stoppedScreen(why, ship, false, '2 min'))).not.toMatch(/twice|again and again|wrong again/);
      expect(text(stoppedScreen(why, ship, false, '2 min'))).toContain('you find Curlew under My Ships');
      for (const none of ['practice', null] as const) expect(text(stoppedScreen(why, none, false, '2 min'))).not.toContain('My Ships');
    }
  });

  it('says plainly why the game did not start, and never an error of the program', () => {
    const card = Object.assign(new Error('No WebGPU adapter was returned by the browser.'), { name: 'GpuUnavailableError' });
    expect(text(notStartedScreen(card, null))).toContain('graphics card');
    expect(text(notStartedScreen(new Error('boot pack: bad magic'), ship))).not.toContain('magic');
    expect(text(notStartedScreen(new Error('boot pack: bad magic'), ship))).toContain('Curlew is not lost');
    const limit = 'The game has sent out all it may in a day. This opens again at 00:00 UTC, in 5 h.';
    for (const said of [notStartedScreen(new Error('HTTP 429'), ship, limit), stoppedScreen('fault', ship, true, '2 min', limit)]) {
      expect(text(said)).toContain(limit);
      expect(text(said)).not.toMatch(/connection|went wrong/);
      expect(text(said)).toContain('Curlew is not lost');
    }
  });
});

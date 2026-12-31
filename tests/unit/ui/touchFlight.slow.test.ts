/** The whole way from the pad to orbit by two thumbs, as somebody flies it who knows only what the card says. */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { flatTerrain, loadLibrary } from '../session/fixtures';
import { KEYS, openInHands } from '../../support/headlessThumbs';
import { ThumbReader } from '../../support/thumbReader';

vi.mock('@/terrain', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  createTerrainProvider: async (d: DefLibrary) => ({ ...flatTerrain(d, { earth: 21.62, moon: -1900 }), diagnostics: () => ({ intake: null }) }),
}));

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadLibrary();
});
afterEach(() => void vi.unstubAllGlobals());

describe('a first flight by thumb', () => {
  it('reaches orbit doing nothing but what the card says', { timeout: 240_000 }, async () => {
    const { page, h, t } = await openInHands(defs, 'scenario=fleet-azimuth-pathfinder');
    const seen = (): string => {
      const keys = page.uiRoot.querySelector('[data-testid="guide"] .gkeys')!;
      return keys.hidden ? '' : keys.written();
    };
    const reader = new ThumbReader({
      card: async () => seen(),
      at: async (slot) => t.control(slot)!,
      choice: async (word) => {
        const e = t.glass.querySelectorAll('.g-pick').find((x) => x.textContent === word)!;
        const [, x, y] = /left:([\d.-]+)px;top:([\d.-]+)px/.exec(e.getAttribute('style')!)!;
        return { x: Number(x), y: Number(y) };
      },
      press: async (word) => t.press(page.uiRoot.querySelectorAll('.ph-act').find((e) => e.textContent === word)!),
      down: async (id, p) => void t.down(id, p),
      to: async (id, p) => void t.moveTo(id, p),
      up: async (id) => void t.up(id),
      wait: (ms) => page.frames(Math.ceil((ms * 60) / 1000)),
    });
    const seconds = (): number => t.game.snapshot().ut;
    const from = seconds();
    const title = (): string => page.uiRoot.querySelector('[data-testid="guide"] .gtitle')!.written();
    while (seconds() - from < 1500 && t.readouts.periapsisAltitude < 120e3 && !t.game.snapshot().mission.failed) {
      await reader.step(seconds() - from);
      for (const part of ['.gtitle', '.gtext', '.gkeys']) expect(page.uiRoot.querySelector(`[data-testid="guide"] ${part}`)?.written() ?? '').not.toMatch(KEYS);
      await page.frames(2);
    }
    expect(t.readouts.periapsisAltitude, `after "${title()}": ${reader.story.join(' | ')}`).toBeGreaterThan(120e3);
    expect(h.errors).toEqual([]);
    t.game.stop();
  });
});

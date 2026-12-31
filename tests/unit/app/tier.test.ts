import { describe, expect, it, vi } from 'vitest';
import { fitSmallScreen } from '@/app/smallScreen';
import { graphicsTier, storeTier, withoutTier } from '@/app/tier';
import { withTiers } from '@/app/tierSettings';
import type { GraphicsHost, GraphicsView } from '@/shell';

const store = (): Pick<Storage, 'getItem' | 'setItem'> => {
  const kept = new Map<string, string>();
  return { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => void kept.set(k, v) };
};

describe('the renderer a page draws with', () => {
  it('is the full one where the device can run it, until the player chooses lite; and back', () => {
    const s = store();
    expect(graphicsTier(null, 'full', s)).toBe('full');
    storeTier('lite', s);
    expect(graphicsTier(null, 'full', s)).toBe('lite');
    storeTier('full', s);
    expect(graphicsTier(null, 'full', s)).toBe('full');
  });
  it('is the lite one on a device that can run no other, whatever was chosen before', () => {
    const s = store();
    storeTier('full', s);
    expect(graphicsTier(null, 'lite', s)).toBe('lite');
  });
  it('is the one the address names, and the address lets go of it when the player chooses', () => {
    expect(graphicsTier('lite', 'full', null)).toBe('lite');
    expect(withoutTier('https://game.test/?graphics=lite&join=ann#x')).toBe('https://game.test/?join=ann#x');
  });
});

describe('the graphics settings across both renderers', () => {
  vi.stubGlobal('window', { innerWidth: 1920, innerHeight: 1080, devicePixelRatio: 1 });
  const view = { preset: 'low', rows: [] } as unknown as GraphicsView;
  const host = (applied: unknown[]): GraphicsHost => ({ view: () => view, preview: () => view, presets: ['low', 'high'], apply: async (c: unknown) => void applied.push(c), calibration: { shots: ['a'] } }) as unknown as GraphicsHost;

  it('lite is the lowest preset of a full page; it asks first and takes a new page', async () => {
    const applied: unknown[] = [];
    const used: string[] = [];
    const g = withTiers(host(applied), 'full', 'full', (t) => used.push(t));
    expect(g.presets).toEqual(['lite', 'low', 'high']);
    expect(g.newPage!({ preset: 'lite' })!.title).toMatch(/lite/i);
    expect(g.newPage!({ preset: 'high' })).toBeNull();
    const [w, h] = g.preview({ preset: 'lite' }).resolution.internalPx;
    expect(w * h).toBeLessThan(1.02e6);
    await g.apply({ preset: 'high' });
    await g.apply({ preset: 'lite' });
    expect(applied).toEqual([{ preset: 'high' }]);
    expect(used).toEqual(['lite']);
  });
  it('a lite page offers the full renderer only where the device can run it', () => {
    expect(withTiers(host([]), 'lite', 'full', () => undefined).presets).toEqual(['lite', 'full']);
    expect(withTiers(host([]), 'lite', 'lite', () => undefined).presets).toEqual(['lite']);
  });
});

describe('the page on the glass', () => {
  const page = (coarse: boolean) => {
    const meta = { content: 'width=device-width' };
    fitSmallScreen({ matchMedia: () => ({ matches: coarse }), document: { querySelector: () => meta } } as unknown as Window);
    return Object.fromEntries(meta.content.split(', ').map((p) => p.split('=')));
  };
  it('fingers get it at its true size, out to the edges of the glass, and quick taps do not enlarge it', () => {
    expect(page(true)).toMatchObject({ width: 'device-width', 'initial-scale': '1', 'maximum-scale': '1', 'viewport-fit': 'cover' });
  });
  it('a window with a mouse is left as it is', () => {
    expect(page(false)).toEqual({ width: 'device-width' });
  });
});

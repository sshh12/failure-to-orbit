import { describe, expect, it, vi } from 'vitest';
import { fitSmallScreen } from '@/app/smallScreen';
import { createVisits } from '@/app/device/seen';
import { classify, DEVICE_CLASSES, diedOfItsClass, NOTHING_REMEMBERED, type Remembered, type Seen } from '@/app/device/tier';
import { pictureChoice, storeTier, type ChoiceInput } from '@/app/tier';
import { pictureSettings } from '@/app/tierSettings';
import { MEMORY_LIMITS } from '@/core/memory';
import type { GraphicsHost, GraphicsView } from '@/shell';

const store = (): Pick<Storage, 'getItem' | 'setItem'> => {
  const kept = new Map<string, string>();
  return { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => void kept.set(k, v) };
};

describe('the renderer a page draws with', () => {
  const chosen = (more: Partial<ChoiceInput> = {}) => pictureChoice({ asked: null, best: 'full', fixed: false, fullFell: false, store: null, ...more });
  it('shows its first picture with the lite one and goes on to the full one, until the player chooses lite; and back', () => {
    const s = store();
    expect(chosen({ store: s })).toEqual({ first: 'lite', goesOn: true, best: 'full', heldBack: false });
    storeTier('lite', s);
    expect(chosen({ store: s })).toEqual({ first: 'lite', goesOn: false, best: 'full', heldBack: false });
    storeTier('full', s);
    expect(chosen({ store: s }).goesOn).toBe(true);
  });
  it('is the lite one on a device that can run no other, whatever was chosen before', () => {
    const s = store();
    storeTier('full', s);
    expect(chosen({ best: 'lite', store: s })).toEqual({ first: 'lite', goesOn: false, best: 'lite', heldBack: false });
  });
  it('is one from the first frame to the last where the address names it, or a scenario is flown at once', () => {
    expect(chosen({ asked: 'lite' })).toMatchObject({ first: 'lite', goesOn: false, best: 'lite' });
    expect(chosen({ asked: 'full' })).toMatchObject({ first: 'full', goesOn: false, best: 'full' });
    expect(chosen({ fixed: true })).toMatchObject({ first: 'full', goesOn: false, best: 'full' });
  });
  it('is not tried again after it was too much, unless the player asks for it', () => {
    const s = store();
    expect(chosen({ fullFell: true, store: s })).toMatchObject({ goesOn: false, best: 'full', heldBack: true });
    storeTier('full', s);
    expect(chosen({ fullFell: true, store: s }).goesOn).toBe(true);
  });
});

describe('the class of a device', () => {
  const phone: Seen = { best: 'lite', touch: true, mobile: true, software: false, cores: 6, memoryGB: null };
  const of = (seen: Partial<Seen>, before: Partial<Remembered> = {}): string => classify({ ...phone, ...seen }, { ...NOTHING_REMEMBERED, ...before }).cls;
  it('a phone nobody knows is the smallest one, and so is a computer without a graphics card', () => {
    expect(of({})).toBe('P1');
    expect(of({ cores: 8, memoryGB: 8 })).toBe('P1');
    expect(of({ touch: false, software: true })).toBe('P1');
  });
  it('a phone or tablet with a mouse is no computer', () => {
    expect(of({ touch: false })).toBe('P1');
  });
  it('a computer whose page ended once goes on to the full renderer all the same; twice within days, or a phone once, it was too much', () => {
    expect(diedOfItsClass('desk-full', { class: 'desk-full' }, 1)).toBe(false);
    expect(diedOfItsClass('desk-full', { class: 'desk-full' }, 2)).toBe(true);
    expect(diedOfItsClass('desk-full', null, 2)).toBe(false);
    expect(diedOfItsClass('P2', { class: 'P2' }, 1)).toBe(true);
    expect(diedOfItsClass('P1', { class: 'P2' }, 1)).toBe(false);
  });
  it('what was too much is tried again after a week', () => {
    const s = store();
    let day = 100;
    const visit = () => createVisits(s, () => day * 86_400_000);
    visit().note({ cls: 'desk-full', fell: 'desk-full' });
    day += 6;
    visit().note({ held: true });
    expect(visit().before.fell).toBe('desk-full');
    day += 2;
    expect(visit().before).toMatchObject({ cls: 'desk-full', fell: null });
  });
  it('climbs one class after a visit that held its pace, stays after one that did not, and never climbs back to one that failed', () => {
    expect(of({}, { cls: 'P1', held: true })).toBe('P2');
    expect(of({}, { cls: 'P2', held: false })).toBe('P2');
    expect(of({}, { cls: 'P3', held: true })).toBe('P3');
    expect(of({}, { cls: 'P2', held: true, fell: 'P3' })).toBe('P2');
    expect(of({}, { cls: 'P2', fell: 'P2' })).toBe('P1');
  });
  it('a phone with memory, cores and a quick first picture needs no visit to be of the second class', () => {
    expect(of({ cores: 8, memoryGB: 8 }, { pipelinesMs: 900 })).toBe('P2');
    expect(of({ cores: 8, memoryGB: 8 }, { pipelinesMs: 4000 })).toBe('P1');
  });
  it('a computer is told apart by what the full renderer needs', () => {
    expect(of({ touch: false, mobile: false })).toBe('desk-lite');
    expect(of({ touch: true, mobile: false })).toBe('P1');
    expect(of({ touch: false, mobile: false, best: 'full' })).toBe('desk-full');
  });
  it('no class draws more than the next one, and each has its memory', () => {
    const order = ['P1', 'P2', 'P3', 'desk-lite'] as const;
    for (const [i, cls] of order.slice(1).entries()) {
      const [less, more] = [DEVICE_CLASSES[order[i]!], DEVICE_CLASSES[cls]];
      for (const what of ['megapixels', 'hz', 'triangles', 'shadow', 'tileWorkers'] as const) expect(more[what], `${cls} ${what}`).toBeGreaterThanOrEqual(less[what]);
      expect(MEMORY_LIMITS[cls].gpu).toBeGreaterThan(MEMORY_LIMITS[order[i]!].gpu);
    }
  });
  it('is remembered by the browser; what it cannot read it never saw', () => {
    const s = store();
    const visits = createVisits(s);
    visits.note({ cls: 'P1', held: false });
    visits.note({ held: true });
    expect(createVisits(s).before).toMatchObject({ cls: 'P1', held: true, fell: null });
    s.setItem('fto.device', '{"cls":"P9"');
    expect(createVisits(s).before).toEqual(NOTHING_REMEMBERED);
  });
});

describe('the graphics settings across both renderers', () => {
  vi.stubGlobal('window', { innerWidth: 1920, innerHeight: 1080, devicePixelRatio: 1 });
  const view = { preset: 'low', rows: [] } as unknown as GraphicsView;
  const settings = (kind: 'lite' | 'full', best: 'lite' | 'full', gone: string | null = null) => {
    const applied: unknown[] = [];
    const used: string[] = [];
    const host = { view: () => view, preview: () => view, presets: kind === 'lite' ? ['lite'] : ['low', 'high'], apply: async (c: unknown) => void applied.push(c), calibration: { shots: [], run: null, unavailable: 'the same everywhere' } } as unknown as GraphicsHost;
    return { applied, used, page: pictureSettings({ host: () => host, kind: () => kind, best: () => best, gone: () => gone, liteMegapixels: 1.5, use: async (t) => void used.push(t) }) };
  };

  it('lite is the lowest preset of the full renderer, and takes the picture over', async () => {
    const { page, applied, used } = settings('full', 'full');
    expect(page.presets).toEqual(['lite', 'low', 'high']);
    const [w, h] = page.preview({ preset: 'lite' }).resolution.internalPx;
    expect(w * h).toBeLessThan(1.52e6);
    await page.apply({ preset: 'high' });
    await page.apply({ preset: 'lite' });
    expect(applied).toEqual([{ preset: 'high' }]);
    expect(used).toEqual(['lite']);
  });
  it('lite offers the full renderer only where the player can have it, and says why not', () => {
    expect(settings('lite', 'full').page.presets).toEqual(['lite', 'full']);
    const { page } = settings('lite', 'lite', 'The graphics card ran out of memory.');
    expect(page.presets).toEqual(['lite']);
    expect(page.calibration.unavailable).toMatch(/ran out of memory/);
  });
});

describe('the menu on a small screen', () => {
  const page = (width: number, height: number, coarse = true) => {
    const meta = { content: 'width=device-width' };
    const heard: (() => void)[] = [];
    const w = { innerWidth: width, innerHeight: height, screen: { width: Math.min(width, height), height: Math.max(width, height) }, matchMedia: () => ({ matches: coarse }), document: { querySelector: () => meta }, addEventListener: (_: string, f: () => void) => heard.push(f) };
    const asked = (): number => Number(/^width=(\d+)$/.exec(meta.content)?.[1] ?? NaN);
    return { w, meta, asked, turn: (a: number, b: number) => ((w.innerWidth = a), (w.innerHeight = b), heard.forEach((f) => f())) };
  };
  it('a phone lays it out large enough for its panels, held either way', () => {
    const p = page(844, 390);
    fitSmallScreen(p.w as unknown as Window);
    expect(p.asked()).toBeGreaterThanOrEqual(1024);
    expect((p.asked() * 390) / 844).toBeGreaterThanOrEqual(600);
    p.turn(p.asked(), (p.asked() * 844) / 390);
    expect(p.asked()).toBeGreaterThanOrEqual(1024);
    expect(p.asked()).toBeLessThan(1100);
  });
  it('a large tablet and a window with a mouse are left as they are', () => {
    for (const p of [page(1366, 1024), page(800, 400, false)]) {
      fitSmallScreen(p.w as unknown as Window);
      expect(p.meta.content).toBe('width=device-width');
    }
  });
});

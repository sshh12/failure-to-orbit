/** The instruments by name, and the HUD that shows them in the hands and on a desk. */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { SimSnapshot } from '@/core/contracts/sim';
import type { ViewerSnapshot } from '@/core/contracts/viewer';
import { INSTRUMENTS, readInstruments, type Instrument } from '@/ui/hud/registry';
import { phoneBoxes } from '@/ui/hud/layouts/boxes';
import { flatTerrain, loadLibrary } from '../session/fixtures';
import { openInHands } from '../../support/headlessThumbs';
import type { Box, HeadlessPage } from '../../support/headlessPage';

vi.mock('@/terrain', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  createTerrainProvider: async (d: DefLibrary) => ({ ...flatTerrain(d, { earth: 21.62, moon: -1900 }), diagnostics: () => ({ intake: null }) }),
}));

let defs: DefLibrary;
let page: HeadlessPage | null = null;
beforeAll(async () => {
  defs = await loadLibrary();
});
afterEach(() => {
  page?.close();
  page = null;
});

const PAD = 'scenario=fleet-azimuth-pathfinder';
const open = async (size?: { width: number; height: number }, fingers?: boolean) => {
  const o = await openInHands(defs, PAD, size, fingers);
  page = o.page;
  return { ...o, hud: o.page.uiRoot.querySelector('.hud')! };
};
const strip = (hud: Box): string[] => hud.querySelectorAll('.ph-strip .ph-read').map((e) => e.written());

describe('instruments', () => {
  const none = {} as { s: SimSnapshot; defs: DefLibrary; viewer: null };
  const says = (id: string, value: string | null): Instrument => ({ id, label: id, read: () => (value === null ? null : { value }) });

  it('stand in the order they are asked for; one that is unknown or reads nothing leaves its place to the next', () => {
    const all = [says('a', '1'), says('b', null), says('c', '3'), says('d', '4')];
    expect(readInstruments(['d', 'b', 'nothing'], 3, none, all).map((r) => r.id)).toEqual(['d', 'a', 'c']);
  });

  it('are there for every name a rocket and one on foot ask for', () => {
    for (const id of ['rocket', 'body']) for (const name of defs.schemes![id]!.strip) expect(INSTRUMENTS.map((i) => i.id), name).toContain(name);
  });

  it('call every room there is by words', () => {
    for (const { id, form } of Object.values(defs.parts))
      for (const { id: zone } of form?.zones ?? []) {
        const [place] = readInstruments(['place'], 1, { ...none, defs, camera: { speed: 0, height: 2, zone } });
        expect(place!.value, `${id} ${zone}`).toMatch(/^[A-Z][a-z]+( [a-z]+)*$/);
      }
  });

  it('tell somebody in a suit of their air, and that it runs out', async () => {
    const { t } = await open();
    const s = t.game.snapshot();
    const person = (o2: number, helmet = true): ViewerSnapshot => ({ person: { heading: Math.PI / 2, pitch: 0, k: 0, zone: null, relative: null, body: { suit: 'suit', helmet, lamp: false, boots: false, tool: null, pack: 0, o2, hurt: 0, carries: null } } }) as unknown as ViewerSnapshot;
    const read = (viewer: ViewerSnapshot) => readInstruments(defs.schemes!['body']!.strip, 3, { s, defs, viewer });
    expect(read(person(0.75)).map((r) => [r.id, r.tone])).toEqual([['air', ''], ['heading', ''], ['place', '']]);
    expect(read(person(0.75))[1]!.value).toBe('090°');
    expect(read(person(0.004))[0]!.tone).toBe('warning');
    // Without a helmet the air is the room's.
    expect(read(person(0.75, false)).map((r) => r.id)).not.toContain('air');
    t.game.stop();
  });
});

describe('the HUD in the hands', () => {
  it('has three instruments on its strip, and the player who needs large text one', async () => {
    const { t, hud } = await open();
    expect(strip(hud)).toHaveLength(3);
    expect(strip(hud)[1]).toMatch(/m\/s Surface/);
    t.game.stop();
    const on = { width: 320, height: 480, left: 0, right: 0, top: 0, bottom: 0 };
    expect([1, 1.3, 2].map((text) => phoneBoxes(on, text).readings)).toEqual([3, 2, 1]);
  });

  it('is laid out anew when the phone is turned', async () => {
    const { t, hud } = await open();
    expect(hud.getAttribute('data-form')).toBe('wide');
    page!.uiRoot.size = { width: 393, height: 852 };
    page!.send(page!.body, 'resize');
    await page!.frames(3);
    expect(hud.getAttribute('data-form')).toBe('tall');
    expect(t.control('stick')!.y).toBeGreaterThan(600);
    t.game.stop();
  });

  it('follows the hand on a laptop with a touch screen: thumbs while it is touched, a desk again with the mouse', async () => {
    const { t, hud } = await open({ width: 1600, height: 900 }, false);
    const desk = hud.children.map((e) => e.className);
    page!.send(page!.canvas, 'pointerdown', { pointerType: 'touch', pointerId: 1, clientX: 5, clientY: 5, buttons: 1 });
    await page!.frames(3);
    expect(hud.getAttribute('data-form')).toBe('wide');
    expect(t.glass.hidden).toBe(false);
    expect(hud.querySelector('.ph-panels .lcol')).not.toBeNull();
    page!.send(page!.canvas, 'pointerdown', { pointerType: 'mouse', pointerId: 2, clientX: 5, clientY: 5, buttons: 1 });
    await page!.frames(3);
    expect(hud.hasAttribute('data-form')).toBe(false);
    expect(t.glass.hidden).toBe(true);
    expect(hud.children.map((e) => e.className)).toEqual(desk);
    expect(hud.querySelector('.nbwrap .ball')).not.toBeNull();
    t.game.stop();
  });
});

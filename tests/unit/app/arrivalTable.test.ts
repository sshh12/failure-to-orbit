/**
 * The page's own rows (src/app/arrivalTable.ts) in the page's one table, over features whose downloads end when the test
 * says so: what a waiting player needs has the link alone, and what only makes the picture better comes behind it.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { createArrivals } from '@/app/arrivals';
import { createLoadQueue } from '@/app/load';
import { pageRows, placeRows, type ArrivalSources } from '@/app/arrivalTable';
import type { DefLibrary } from '@/core/contracts/defs';
import { padsOf } from '@/core/defs/sites';
import { loadLibrary } from '../session/fixtures';

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadLibrary();
});

function page() {
  const site = Object.values(defs.sites)[0]!;
  const place = { vehicleId: Object.keys(defs.vehicles)[0]!, site: site.id, pad: padsOf(site)[0]!.id };
  let now = 5000;
  const asked: string[] = [];
  const under = new Map<string, () => void>();
  const download = (what: string): Promise<void> => {
    asked.push(what);
    return new Promise((resolve) => under.set(what, resolve));
  };
  const at = Promise.resolve();
  const sources = {
    defs,
    homeBodies: [site.bodyId, 'another'],
    slots: new Set<string>(),
    reportError: (m: string) => {
      throw new Error(m);
    },
    ground: Promise.resolve({ terrain: { loadDisc: () => at }, heights: { hold: () => at, whole: () => download('the whole body') } }),
    delivery: { let: (group: string) => (group === 'ground' ? at : download(group)) },
    features: () => ({
      cockpit: { askCabin: () => at },
      vessels: { askTextures: (id?: string) => download(id === undefined ? 'every craft' : 'the craft') },
      site: { askTextures: () => download('the pad') },
      terrain: { requestMaterials: (_body: string, scales: number) => download(`ground scales ${scales}`) },
    }),
    sounds: () => download('the sounds'),
  } as unknown as ArrivalSources;
  const arrivals = createArrivals(createLoadQueue({ now: () => now, requests: 6, onWay: 4e6 }), () => now);
  arrivals.add(...pageRows(sources));
  return {
    arrivals,
    asked,
    place: () => arrivals.add(...placeRows(sources, place)),
    async frames(calm = true) {
      for (let i = 0; i < 5; i++) {
        arrivals.step({ scene: true, calm });
        for (let k = 0; k < 10; k++) await Promise.resolve();
        now += 16;
      }
    },
    async arrive(what: string) {
      under.get(what)!();
      for (let k = 0; k < 10; k++) await Promise.resolve();
    },
  };
}

describe('what the page asks for when a player goes to a pad', () => {
  it('the craft and the pad have the link until both can be seen and he has his ship; then one better thing after another', async () => {
    const p = page();
    p.place();
    await p.frames();
    const needed = ['the craft', 'the pad'];
    expect(p.asked).toEqual(needed);
    await p.arrive('the craft');
    await p.frames();
    expect(p.asked).toEqual(needed);
    expect(p.arrivals.report().filter((r) => r.askedAt !== null && r.inAt === null).map((r) => r.what)).toEqual([expect.stringContaining('the pad')]);
    await p.arrive('the pad');
    // (He waits for his ship: nothing better, though everything it needs is in.)
    await p.frames(false);
    expect(p.asked).toEqual(needed);
    await p.frames();
    expect(p.asked.slice(2)).toEqual(['ground scales 3']);
    await p.arrive('ground scales 3');
    await p.frames();
    expect(p.asked.slice(3)).toEqual(['ground scales 4']);
    await p.arrive('ground scales 4');
    await p.frames();
    expect(p.asked.slice(4)).toEqual(['the sounds']);
  });
});

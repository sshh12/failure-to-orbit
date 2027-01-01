/** The pads near the way (src/app/load/places.ts), over the page's own table. */
import { beforeAll, describe, expect, it } from 'vitest';
import { createArrivals } from '@/app/arrivals';
import { createLoadQueue, createPlacesAhead, type PadPlace } from '@/app/load';
import type { DefLibrary } from '@/core/contracts/defs';
import { padLocationOf, padsOf } from '@/core/defs/sites';
import { loadLibrary } from '../session/fixtures';

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadLibrary();
});

describe('a craft on its way to a pad', () => {
  it('has the pad loaded before it can be seen from the air, not while it is far off, and again after it had turned away', () => {
    const site = Object.values(defs.sites)[0]!;
    const pad = padsOf(site)[0]!.id;
    const at = padLocationOf(site, pad);
    const name = (p: PadPlace): string => `${p.site}/${p.pad}`;
    const asked: string[] = [];
    let now = 0;
    const queue = createLoadQueue({ now: () => now, requests: 6, onWay: 4e6 });
    const arrivals = createArrivals(queue, () => now);
    let scene = false;
    const places = createPlacesAhead(defs, arrivals, (p) => [{ what: name(p), moment: 'ahead', bytes: 5e6, needsScene: true, ask: async () => void asked.push(name(p)) }]);
    const radius = defs.bodies[site.bodyId]!.radius;
    const over = (metres: number): void => {
      now += 1000;
      places.step(now, 20e6, { bodyId: site.bodyId, latitude: (at.latDeg * Math.PI) / 180 + (metres / radius) * (at.latDeg > 0 ? -1 : 1), longitude: (at.lonDeg * Math.PI) / 180 });
      arrivals.step({ scene, calm: true });
    };
    const listed = (): boolean => arrivals.report().some((r) => r.what === name({ site: site.id, pad }));
    over(40_000);
    over(39_800);
    expect(listed()).toBe(false);
    over(6_000);
    over(5_800);
    expect(listed()).toBe(true);
    over(30_000);
    over(50_000);
    expect(listed()).toBe(false);
    over(5_000);
    over(4_800);
    expect(listed()).toBe(true);
    expect(asked).toEqual([]);
    scene = true;
    over(4_600);
    expect(asked).toContain(name({ site: site.id, pad }));
  });
});

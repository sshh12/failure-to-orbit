/** WHERE THE RANGE TOWS TO: a craft on a stand of a pad's parking row blocks no road and no pad, and is not towed again. */
import { beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_UNIVERSE_RULES } from '@/core/contracts/net';
import type { DefLibrary } from '@/core/contracts/defs';
import { padsOf } from '@/core/defs/sites';
import { loadLibrary } from '../unit/session/fixtures';

type Point = readonly [east: number, north: number];

/** Half the width of the widest craft that is towed as a matter of course: a lander on its legs, a loaded truck. */
const HALF_CRAFT = 12;

function toSegment(p: Point, a: Point, b: Point): number {
  const [x, y] = [b[0] - a[0], b[1] - a[1]];
  const along = Math.max(0, Math.min(1, ((p[0] - a[0]) * x + (p[1] - a[1]) * y) / (x * x + y * y || 1)));
  return Math.hypot(p[0] - a[0] - along * x, p[1] - a[1] - along * y);
}

describe('the parking rows of the launch sites', () => {
  let defs: DefLibrary;
  beforeAll(async () => {
    defs = await loadLibrary();
  });

  it('lie on open ground: off every road, out of the tow radius of every pad, on the flat ground of their own', () => {
    let stands = 0;
    for (const site of Object.values(defs.sites)) {
      const pads = padsOf(site);
      const roads = [{ at: [0, 0] as Point, works: site.earthworks ?? [] }, ...pads.map((p) => ({ at: p.offsetEnu, works: p.earthworks ?? [] }))].flatMap(({ at, works }) =>
        works.flatMap((w) => (w.kind === 'ribbon' ? [{ half: w.width / 2 + (w.shoulder?.width ?? 0), line: w.points.map((p): Point => [at[0] + p[0], at[1] + p[1]]) }] : [])),
      );
      for (const pad of pads) {
        const row = pad.parking;
        if (!row) continue;
        const along = (row.rowDeg * Math.PI) / 180;
        for (let k = 0; k < row.slots; k++, stands++) {
          const of: Point = [row.offsetEnu[0] + Math.sin(along) * row.spacing * k, row.offsetEnu[1] + Math.cos(along) * row.spacing * k];
          const at: Point = [pad.offsetEnu[0] + of[0], pad.offsetEnu[1] + of[1]];
          const name = `${site.id} ${pad.id}, stand ${k + 1}`;
          for (const road of roads) for (let i = 1; i < road.line.length; i++) expect(toSegment(at, road.line[i - 1]!, road.line[i]!) - road.half, `${name}: to a road`).toBeGreaterThan(HALF_CRAFT);
          for (const p of pads) expect(Math.hypot(at[0] - p.offsetEnu[0], at[1] - p.offsetEnu[1]), `${name}: from ${p.id}`).toBeGreaterThan(DEFAULT_UNIVERSE_RULES.pads.towRadius[p.class] + HALF_CRAFT);
          expect(Math.hypot(...of), `${name}: on the flat ground`).toBeLessThan(pad.flatRadius);
        }
      }
    }
    expect(stands).toBeGreaterThan(100);
  });
});

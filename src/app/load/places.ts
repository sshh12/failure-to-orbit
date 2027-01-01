/** The pads near the way of the craft that is flown, asked for before they can be seen (./ahead.ts). */
import type { DefLibrary } from '@/core/contracts/defs';
import { padLocationOf, padsOf } from '@/core/defs/sites';
import { latLonToDir } from '@/core/geo/cubeSphere';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { Arrival, Arrivals } from '../arrivals';
import { createAhead, type Candidate } from './ahead';

/** Looked at round the craft, m, and from how far the works of a pad are more than a few pixels. */
const NEAR = 60_000;
const SIGHT = 4_000;
const EVERY_MS = 1000;
const RAD = Math.PI / 180;

export interface PadPlace {
  site: string;
  pad: string;
}

export interface PlacesAhead {
  /** A frame: the page's clock, ms, the line's rate, bit/s, and where the craft is over its body, rad (null: none is flown). */
  step(nowMs: number, rate: number, at: { bodyId: string; latitude: number; longitude: number } | null): void;
}

export function createPlacesAhead(defs: Pick<DefLibrary, 'bodies' | 'sites'>, arrivals: Pick<Arrivals, 'add' | 'forget'>, rowsOf: (place: PadPlace) => Arrival[]): PlacesAhead {
  const pads = Object.values(defs.sites).flatMap((site) =>
    padsOf(site).map((pad) => {
      const l = padLocationOf(site, pad.id);
      return { key: `${site.id}/${pad.id}`, bodyId: site.bodyId, dir: latLonToDir(l.latDeg * RAD, l.lonDeg * RAD), rows: rowsOf({ site: site.id, pad: pad.id }) };
    }),
  );
  const rows = new Map(pads.map((p) => [p.key, p.rows]));
  const ahead = createAhead<Candidate>(
    (c) => arrivals.add(...rows.get(c.key)!),
    (key) => arrivals.forget(...rows.get(key)!.map((r) => r.what)),
  );
  let last: { at: number; bodyId: string; dir: Vec3 } | null = null;
  return {
    step(nowMs, rate, at) {
      if (last && nowMs - last.at < EVERY_MS) return;
      const radius = at ? defs.bodies[at.bodyId]?.radius : undefined;
      if (!at || radius === undefined) {
        if (last) ahead.step(rate, []);
        last = null;
        return;
      }
      const dir = latLonToDir(at.latitude, at.longitude);
      const before = last?.bodyId === at.bodyId ? last : null;
      last = { at: nowMs, bodyId: at.bodyId, dir };
      const near: Candidate[] = [];
      for (const p of pads) {
        if (p.bodyId !== at.bodyId) continue;
        const distance = v3.angle(dir, p.dir) * radius;
        if (distance > NEAR) continue;
        const closing = before ? ((v3.angle(before.dir, p.dir) * radius - distance) * 1000) / (nowMs - before.at) : 0;
        near.push({ key: p.key, bytes: p.rows.reduce((n, r) => n + r.bytes, 0), distance, sight: SIGHT, closing });
      }
      ahead.step(rate, near);
    },
  };
}

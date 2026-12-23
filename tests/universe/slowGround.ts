/**
 * A TERRAIN AUTHORITY WHOSE TILES ARRIVE WHEN THE TEST SAYS: the coarse surface of every body lies at the datum and
 * always answers; the real ground of `bodyId` is a row of ridges metres above it, and is read only inside a disc whose
 * tiles have come, `delayMs` after it was asked for. A step that reads outside such a disc meets the coarse surface, so it
 * flies another flight than the one that waited.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import type { TerrainProvider, TerrainResidency } from '@/core/contracts/terrain';
import { v3, type Vec3 } from '@/core/math/vec3';
import { flatTerrain } from '../unit/session/fixtures';

export interface SlowGround {
  terrain: TerrainProvider;
  delayMs: number;
  /** While true nothing arrives. */
  away: boolean;
  /** Full discs asked for so far. */
  asked: number;
  /** What has come by `nowMs` is in; whoever awaited it goes on. */
  arrive(nowMs: number): Promise<void>;
}

const RIDGE = 40;

export function slowGround(defs: DefLibrary, bodyId: string): SlowGround {
  const flat = flatTerrain(defs);
  const radius = defs.bodies[bodyId]!.radius;
  interface Disc {
    dir: Vec3;
    radius: number;
    serial: number;
  }
  const discs = new Map<string, Disc>();
  const latest = new Map<string, number>();
  let reads: { at: number; go: () => void }[] = [];
  let now = 0;
  let serial = 0;
  const fine = (d: Vec3): number => 6 + 2 * Math.sin((d.x * radius) / RIDGE) * Math.cos((d.y * radius) / RIDGE);
  const isIn = (dir: Vec3): boolean => {
    for (const d of discs.values()) if (v3.len(v3.sub(d.dir, dir)) * radius <= d.radius) return true;
    return false;
  };
  const height = (id: string, dir: Vec3): number => {
    const d = v3.normalize(dir);
    return id === bodyId && isIn(d) ? fine(d) : 0;
  };
  const out: SlowGround = {
    delayMs: 0,
    away: false,
    asked: 0,
    terrain: {
      ...flat,
      heightAt: (id, dir) => height(id, dir),
      normalAt: (id, dir) => {
        const up = v3.normalize(dir);
        const a = v3.normalize(v3.cross(up, Math.abs(up.z) < 0.9 ? { x: 0, y: 0, z: 1 } : { x: 1, y: 0, z: 0 }));
        const b = v3.cross(up, a);
        const slope = (t: Vec3): number => (height(id, v3.addScaled(up, t, 1 / radius)) - height(id, v3.addScaled(up, t, -1 / radius))) / 2;
        return v3.normalize(v3.sub(up, v3.add(v3.scale(a, slope(a)), v3.scale(b, slope(b)))));
      },
      loadDisc: (id, dir, r, slot, spacing) => {
        if (id !== bodyId || spacing !== undefined) return Promise.resolve({ ok: true as const });
        out.asked++;
        const mine = ++serial;
        latest.set(slot, mine);
        discs.delete(slot);
        return new Promise((resolve) => {
          reads.push({
            at: now + out.delayMs,
            go: () => {
              const current = latest.get(slot) === mine;
              if (current) discs.set(slot, { dir: v3.normalize(dir), radius: r, serial: mine });
              resolve(current ? { ok: true } : { ok: false, reason: 'released', bodyId: id, slot });
            },
          });
        });
      },
      release: (slot) => {
        latest.delete(slot);
        discs.delete(slot);
      },
      residency: (id, dir): TerrainResidency => ({ residentLevel: 0, availableLevel: 1, effectiveLevel: 0, complete: id !== bodyId || isIn(v3.normalize(dir)) }),
      stableSurfaceBound: () => 10,
      stableSurfaceBoundAt: () => 10,
    },
    async arrive(nowMs) {
      now = nowMs;
      if (!out.away) {
        const due = reads.filter((r) => r.at <= now);
        reads = reads.filter((r) => r.at > now);
        for (const r of due) r.go();
      }
      for (let k = 0; k < 4; k++) await Promise.resolve();
    },
  };
  return out;
}

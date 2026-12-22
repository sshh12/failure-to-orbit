/**
 * Parts stood on the side of a station's barrel: a part stood by position on a
 * barrel's side has its base on the skin, outside it, or on the land of a docking alcove that the barrel's model
 * makes for it. The Atoll's aft H port stands with its flat base 2.0 m from the axis of its 2.2 m barrel - and it
 * cannot stand on the skin under the Atoll's fairing (with its base on the hull its 2.9 m rim reaches 3.47 m from the
 * axis where the 6.6 m fairing's inner wall is at 3.24 m). The lead's decision (2026-12-08): the port's definition
 * and place stay; the core's model has a faired alcove round it (src/render/vehicle/parts/dock.ts, `habAlcoves`):
 * nothing of the hull stands inside the port, and the land carries its whole flange.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { presentableVehicles } from '@/core/access/presentable';
import type { DefLibrary, PartDef } from '@/core/contracts/defs';
import type { PartSnapshot } from '@/core/contracts/sim';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { quat, v3, type Vec3 } from '@/core/math';
import { generatePart } from '@/render/vehicle/parts';
import { habAlcoves, type HabAlcove } from '@/render/vehicle/parts/dock';
import { assembleVessel, vesselPartSnapshots } from '@/sim/vessel/public';

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadDefs(fsDefSource());
});

interface SidePart {
  vehicle: string;
  id: string;
  child: PartSnapshot;
  parent: PartSnapshot;
  /** The part's base point and up in the barrel's frame, and its base's distance from the barrel's axis. */
  base: Vec3;
  up: Vec3;
  r: number;
}

/** Every part stood by position on the side of a station module ('module.hab') of a presentable vehicle. */
function sideParts(): SidePart[] {
  const out: SidePart[] = [];
  for (const vehicle of presentableVehicles(defs)) {
    const parts = vesselPartSnapshots(assembleVessel(defs, vehicle.id));
    const byId = new Map<string, PartSnapshot>(parts.map((p) => [p.instanceId, p]));
    for (const pl of vehicle.parts) {
      if (!pl.parent || pl.parentNode || !pl.position) continue;
      const parent = byId.get(pl.parent)!;
      if (defs.parts[parent.def]?.visual?.generator !== 'module.hab') continue;
      const child = byId.get(pl.id)!;
      // (On the side: the part's up is square to the barrel's axis.)
      const up = quat.rotateInv(parent.localRot, quat.rotate(child.localRot, v3.unitY()));
      if (Math.abs(up.y) > 1e-6) continue;
      const base = quat.rotateInv(parent.localRot, v3.sub(child.localPos, parent.localPos));
      out.push({ vehicle: vehicle.id, id: pl.id, child, parent, base, up, r: Math.hypot(base.x, base.z) });
    }
  }
  return out;
}

const alcovesOf = (def: PartDef): HabAlcove[] => (def.visual ? habAlcoves(def.visual.params, `visuals/parts/${def.id}`) : []);

/** The alcove a part stands in: at its azimuth and height, its land in the part's base plane. */
function alcoveFor(s: SidePart): HabAlcove | null {
  const phi = Math.atan2(s.base.x, s.base.z);
  const def = defs.parts[s.parent.def]!;
  return alcovesOf(def).find((a) => Math.abs(Math.atan2(Math.sin(a.phi - phi), Math.cos(a.phi - phi))) < 1e-4 && Math.abs(a.y - s.base.y) < 1e-4 && Math.abs(a.plane - s.r) < 1e-4) ?? null;
}

/**
 * Points of a barrel's body model (LOD 0: every triangle sampled on a barycentric grid of 8 steps, its corners and
 * interior) inside a port's solid: its radius from its base plane up to its top.
 */
function insidePort(barrel: PartDef, s: SidePart, visualOf: PartDef = barrel): { inside: number; deepest: number } {
  const port = defs.parts[s.child.def]!;
  const lod = generatePart(defs, { ...barrel, visual: visualOf.visual }).models['body']!.lods[0]!;
  const pos = lod.positions;
  const idx = lod.indices;
  const n = 8;
  let inside = 0;
  let deepest = 0;
  const p = (k: number): Vec3 => v3.new(pos[3 * k]!, pos[3 * k + 1]!, pos[3 * k + 2]!);
  for (let t = 0; t < idx.length; t += 3) {
    const a = p(idx[t]!);
    const b = p(idx[t + 1]!);
    const c = p(idx[t + 2]!);
    for (let i = 0; i <= n; i++) {
      for (let j = 0; i + j <= n; j++) {
        const q = v3.add(v3.add(v3.scale(a, (n - i - j) / n), v3.scale(b, i / n)), v3.scale(c, j / n));
        const d = v3.sub(q, s.base);
        const h = v3.dot(d, s.up);
        const rho = v3.len(v3.sub(d, v3.scale(s.up, h)));
        if (h > 1e-3 && h < port.bounds.yMax && rho < port.bounds.radius - 1e-3) {
          inside++;
          deepest = Math.max(deepest, h);
        }
      }
    }
  }
  return { inside, deepest };
}

describe('parts on the side of a barrel', () => {
  it('every part stood by position on the side of a station module has its base on the skin, outside it, or on its alcove\'s land', () => {
    const rows: string[] = [];
    const inside: string[] = [];
    for (const s of sideParts()) {
      const R = defs.parts[s.parent.def]!.bounds.radius;
      const a = alcoveFor(s);
      rows.push(`${s.vehicle}: ${s.id} (${s.child.def}) at ${s.r.toFixed(3)} m from the axis of ${s.parent.def} (${R} m)${a ? ', on its alcove\'s land' : ''}`);
      if (s.r < R - 1e-4 && !a) inside.push(`${s.vehicle}: ${s.id} ${s.r.toFixed(3)} m inside ${R}`);
    }
    console.log(rows.join('\n'));
    expect(rows.length).toBeGreaterThanOrEqual(9);
    expect(inside).toEqual([]);
  });

  it('a port in an alcove: its land carries the whole flange, and nothing of the hull stands inside the port (the bare barrel: the hull through its housing)', () => {
    const seated = sideParts().filter((s) => alcoveFor(s) !== null);
    expect(seated.map((s) => `${s.vehicle}: ${s.id}`)).toEqual(['solstice-atoll: sc-aft-port']);
    for (const s of seated) {
      const a = alcoveFor(s)!;
      const port = defs.parts[s.child.def]!;
      // The land is flat in the port's base plane out to halfS across and halfT along: wider than the flange.
      expect(Math.min(a.halfS, a.halfT), `${s.id}: the land under a flange of radius ${port.bounds.radius}`).toBeGreaterThan(port.bounds.radius);
      const barrel = defs.parts[s.parent.def]!;
      const withAlcove = insidePort(barrel, s);
      expect(withAlcove, `${s.id}: hull vertices inside the port`).toEqual({ inside: 0, deepest: 0 });
      // TWIN: the same barrel without its alcoves stands through the port's housing (0.2 m over its base).
      const params = { ...barrel.visual!.params };
      delete params['alcoves'];
      const bare = insidePort(barrel, s, { ...barrel, visual: { ...barrel.visual!, params } });
      expect(bare.inside).toBeGreaterThan(0);
      expect(bare.deepest).toBeGreaterThan(0.15);
    }
  });
});

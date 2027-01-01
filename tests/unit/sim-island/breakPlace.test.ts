/** Whoever watches a ship break up sees each piece leave the place it had on the ship, on the server and on the page alike. */
import { beforeAll, describe, expect, it } from 'vitest';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { decodeIsland, type AppliedOp, type Island } from '@/sim/island';
import { assembleVessel, computeMassProps, seededCraftIds, type Vessel } from '@/sim/vessel';
import { applyStamped, controls, input, islandAt, loadLibrary, PILOT, setup, TICK0, VEHICLE, type Setup } from './helpers';

interface At {
  x: Vec3;
  vessel: string;
}
/** Every part by its name on the ship: where it is, and of what it is a part. */
function parts(island: Island): Map<string, At> {
  const out = new Map<string, At>();
  for (const { vessel: v } of island.members) for (const p of v.parts) out.set(p.instanceId, { x: v3.add(island.stateOf(v.id)!.r, quat.rotate(v.q, p.pos)), vessel: v.id });
  return out;
}

describe('a ship that breaks up in the air', () => {
  let s: Setup;
  beforeAll(async () => {
    s = setup(await loadLibrary());
  });

  /** The second stage and what is on it, broadside to a wind that breaks it. */
  function broadside(): Vessel {
    const v = assembleVessel(s.defs, VEHICLE, { stagesAlreadyFired: 1, craft: { craftId: 'x', joinedTick: TICK0, ids: seededCraftIds() } });
    v.hold = null;
    v.surface = 'none';
    computeMassProps(v);
    v.sas.enabled = false;
    const earth = s.system.body('earth');
    v.r = { x: earth.radius + 9_000, y: 0, z: 0 };
    v.v = v3.add(v3.cross(earth.spin, v.r), { x: 0, y: 450, z: 0 });
    v.q = quat.fromTo({ x: 0, y: 1, z: 0 }, { x: Math.sin(0.6), y: Math.cos(0.6), z: 0 });
    return v;
  }

  it('leaves every piece within a millimetre of the place it had on the ship, and the page has it there at once', () => {
    const server = islandAt(s, 'earth');
    server.recordOps = true;
    server.add(broadside(), { pilot: PILOT, attended: true });
    const page = decodeIsland(s.deps, server.encode(), { mode: 'predict' });
    const own = input(server.tick, { kind: 'controls', vesselId: 'x', controls: controls(), sasHold: null });
    server.applyInput(own);
    page.applyInput(own);
    const pending: AppliedOp[] = [];
    let pieces = 0;
    for (let k = 0; k < 600 && pieces < 4; k++) {
      const before = parts(server);
      pending.push(...server.step().ops);
      applyStamped(page, pending);
      page.step();
      applyStamped(page, pending);
      const after = parts(server);
      const seen = parts(page);
      // Each piece against the ship it left: the distance of any two parts is what it was before the break.
      for (const [name, a] of after) {
        const was = before.get(name)!;
        if (a.vessel === was.vessel) continue;
        const left = [...after].find(([other, o]) => o.vessel !== a.vessel && before.get(other)!.vessel === was.vessel);
        if (left === undefined) continue;
        pieces++;
        expect(Math.abs(v3.dist(a.x, left[1].x) - v3.dist(was.x, before.get(left[0])!.x)), `${name}, tick ${k}`).toBeLessThan(1e-3);
        expect(v3.dist(seen.get(name)!.x, a.x), `${name} on the page, tick ${k}`).toBeLessThan(1e-3);
      }
    }
    expect(pieces).toBeGreaterThan(3);
  });
});

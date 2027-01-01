/** The scenes of the performance test as the definitions have them: each can be made, and stands where it says. */
import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3 } from '@/core/math/vec3';
import { readScenes, scenarioOf, withCopies, type SceneTable } from '@/perf/scenes';
import { createSession } from '@/session';
import { createBodySystem } from '@/sim/bodies';
import { flatTerrain, loadLibrary } from '../session/fixtures';

let defs: DefLibrary;
let table: SceneTable;
beforeAll(async () => {
  defs = await loadLibrary();
  table = readScenes(JSON.parse(readFileSync('data/defs/perf/scenes.json', 'utf8')), defs);
});

describe('the scenes of the performance test', () => {
  it('are all flights that can be begun, each in front of a camera; the short version and the other settings have some of them', async () => {
    for (const row of table.scenes.filter((r) => r.scenario !== undefined)) {
      const made = scenarioOf(defs, row);
      const session = createSession({ ...defs, scenarios: { ...defs.scenarios, [made.id]: made } }, made.id, { terrain: flatTerrain(defs, { earth: 21.62, moon: -1900 }) });
      await session.ready;
      const before = session.snapshot();
      expect(before.activeVesselId, row.id).not.toBeNull();
      for (let i = 0; i < 60; i++) session.advance(1 / 60);
      const ship = session.snapshot().vessels.find((v) => v.id === before.activeVesselId)!;
      expect(ship.parts.length, row.id).toBeGreaterThan(0);
      session.dispose();
    }
    expect(table.scenes.filter((r) => r.short).length).toBeGreaterThan(2);
    expect(table.scenes.filter((r) => r.others).length).toBeGreaterThan(1);
  }, 30_000);

  it('put a ship into the air where the row says, flying level and as fast as it says over the ground', () => {
    const row = table.scenes.find((r) => r.over)!;
    const { start, startUt } = scenarioOf(defs, row);
    if (start.kind !== 'state') throw new Error(start.kind);
    const body = createBodySystem(defs).buildBodySnapshots(startUt).find((b) => b.id === start.bodyId)!;
    const [r, v] = [start.r, start.v].map(([x, y, z]) => ({ x, y, z }));
    const fixed = quat.rotateInv(body.qFixedToRoot, r!);
    expect(v3.len(r!) - defs.bodies[start.bodyId]!.radius).toBeCloseTo(row.over!.altitudeM, 3);
    expect(Math.asin(fixed.z / v3.len(fixed)) / DEG).toBeCloseTo(row.over!.latDeg, 6);
    expect(Math.atan2(fixed.y, fixed.x) / DEG).toBeCloseTo(row.over!.lonDeg, 6);
    const ground = v3.sub(v!, v3.cross(body.spinRoot, r!));
    expect(v3.len(ground)).toBeCloseTo(row.over!.speed, 6);
    expect(v3.dot(ground, v3.normalize(r!))).toBeCloseTo(0, 6);
  });

  it('show as many more ships as the row asks for, apart from each other, and the ship itself among them', async () => {
    const row = table.scenes.find((r) => r.copies)!;
    const made = scenarioOf(defs, row);
    const session = createSession({ ...defs, scenarios: { ...defs.scenarios, [made.id]: made } }, made.id, { terrain: flatTerrain(defs, { earth: 21.62, moon: -1900 }) });
    await session.ready;
    const shown = withCopies(session.snapshot(), row);
    expect(shown.vessels).toHaveLength(1 + row.copies!.count);
    expect(new Set(shown.vessels.map((v) => v.id)).size).toBe(shown.vessels.length);
    for (const a of shown.vessels) for (const b of shown.vessels) if (a !== b) expect(v3.len(v3.sub(a.rRoot, b.rRoot))).toBeGreaterThan(row.copies!.apartM * 0.99);
    session.dispose();
  });

  it('are refused with the row that is wrong', () => {
    const with1 = (row: object): unknown => ({ ...table, scenes: [row] });
    expect(() => readScenes(with1({ id: 'x', name: 'x', scenario: 'nowhere', camera: { cockpit: true } }), defs)).toThrow('x names no flight');
    expect(() => readScenes(with1({ id: 'x', name: 'x', scenario: table.scenes.find((r) => r.scenario)!.scenario }), defs)).toThrow('x has no camera');
    expect(() => readScenes(with1({ id: 'No Id', name: 'x' }), defs)).toThrow('No Id');
  });
});

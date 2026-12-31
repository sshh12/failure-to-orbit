/**
 * Staging with the engines still burning: the pilot leaves the lever up and presses with propellant left in the
 * stage. The stage that is dropped must fall behind, not drive through the craft that leaves it.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { assembleVessel, seededCraftIds, type Vessel } from '@/sim/vessel';
import { controls, input, islandAt, loadLibrary, PILOT, setup, TICK0, type Setup } from './helpers';

let s: Setup;
beforeAll(async () => {
  s = setup(await loadLibrary());
});

/** Every stage of every vehicle that cuts loose a part with a throttled engine below it. */
function* stagesThatDropAnEngine(defs: DefLibrary): Generator<{ vehicle: string; stage: number }> {
  for (const [vehicle, def] of Object.entries(defs.vehicles)) {
    const v = assembleVessel(defs, vehicle, {});
    for (let stage = 0; stage < def.stages.length; stage++) {
      const cut = def.stages[stage]!.actions.find((a) => a.kind === 'decouple');
      if (cut && below(v, cut.part).some((p) => p.def.modules.some((m) => m.type === 'engine' && !m.fixedBurn))) yield { vehicle, stage };
    }
  }
}

function below(v: Vessel, id: string): Vessel['parts'] {
  const at = v.parts.findIndex((p) => p.instanceId === id);
  return v.parts.filter((_, i) => {
    let up = i;
    while (up > at) up = v.parts[up]!.parent;
    return up === at;
  });
}

describe('staging with the lever up', () => {
  it('leaves every craft whole and its crew alive, at half a tank and at the last of it', () => {
    let flown = 0;
    for (const { vehicle, stage } of stagesThatDropAnEngine(s.defs)) {
      for (const left of [0.5, 0.05]) {
        const where = `${vehicle}, stage ${stage + 1} with ${left * 100} % left`;
        const earth = s.defs.bodies['earth']!;
        const v = assembleVessel(s.defs, vehicle, { stagesAlreadyFired: stage, craft: { craftId: 'c-1', joinedTick: TICK0, ids: seededCraftIds() } });
        const cut = v.crafts[0]!.vehicle.stages[stage]!.actions.find((a) => a.kind === 'decouple')!;
        for (const p of below(v, cut.part)) p.resources = p.resources.map((x) => x * left);
        const r = earth.radius + 400_000;
        v.r = { x: r, y: 0, z: 0 };
        v.v = { x: 0, y: Math.sqrt(earth.mu / r), z: 0 };
        v.q = quat.identity();
        v.hold = v.anchor = null;
        v.surface = 'none';
        v.sas.enabled = true;
        const island = islandAt(s, 'earth');
        island.add(v, { pilot: PILOT, attended: true });
        island.applyInput(input(TICK0, { kind: 'controls', vesselId: v.id, controls: controls({ throttle: 1 }), sasHold: null }));
        for (let k = 0; k < 360; k++) island.step();
        island.applyInput(input(island.tick, { kind: 'command', vesselId: v.id, command: { kind: 'stage' } }));
        const broken: string[] = [];
        for (let k = 0; k < 1200; k++) for (const e of island.step().events) if ((e.type === 'partDestroyed' || e.type === 'jointBroken') && e.vesselId === v.id) broken.push(`${e.type} ${e.partId}`);
        const after = island.member(v.id)?.vessel;
        expect(broken, where).toEqual([]);
        expect(after?.crewAlive, where).toBe(true);
        // It fell behind: along the nose the craft is ahead of everything it dropped.
        const nose = quat.rotate(after!.q, { x: 0, y: 1, z: 0 });
        for (const m of island.members) if (m.vessel.id !== v.id && m.vessel.parts.some((p) => p.instanceId === cut.part)) expect(v3.dot(v3.sub(after!.r, m.vessel.r), nose), where).toBeGreaterThan(0);
        flown++;
      }
    }
    expect(flown).toBeGreaterThan(20);
  }, 120_000);
});

/**
 * SAVED IN MID-BURN: a rocket on its way up with a module of every kind aboard goes on, from its bytes and from a rollback copy, to
 * the same state as one that was neither saved nor put back.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary, ModuleDef } from '@/core/contracts/defs';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { v3 } from '@/core/math/vec3';
import { emptyFittings } from '@/sim/modules';
import { moduleBlocks, setModuleBlocks } from '@/sim/modules/document';
import { readWireFields, wireValues, writeWireFields } from '@/sim/modules/wireFields';
import { assembleVessel, decodeVessel, encodeVessel, fireNextStage, libraryResolver, stateHash, stepVessel, type Vessel } from '@/sim/vessel';
import { stageScenario } from '../sim-vessel/scenarios';
import { controls, DT, earthAir, makeEnv, placeUpright, VEHICLE, type FakeEnv, type FakeEnvOptions } from '../sim-vessel/helpers';
import { MACHINES, use } from '../sim-vessel/machineSet';
import { copyOf } from './craft';

/** On the part that stays longest: every kind the rocket has not of its own. */
let lib: DefLibrary;
let capsule: string;
beforeAll(async () => {
  const defs = await loadDefs(fsDefSource());
  const had = new Set(assembleVessel(defs, VEHICLE).parts.flatMap((p) => p.def.modules.map((m) => m.type as string)));
  const samples = new Map<string, ModuleDef>(Object.values(defs.parts).flatMap((p) => p.modules.map((m) => [m.type, m] as const)));
  for (const m of Object.values(MACHINES)) samples.set(m.type, m as ModuleDef);
  capsule = assembleVessel(defs, VEHICLE).parts.find((p) => p.command !== null)!.def.id;
  samples.set('dockingPort', { ...samples.get('dockingPort')!, node: defs.parts[capsule]!.attachNodes[0]!.id } as ModuleDef);
  const added = Object.keys(emptyFittings()).filter((type) => !had.has(type)).map((type) => samples.get(type)!);
  expect(added.every(Boolean)).toBe(true);
  lib = { ...defs, parts: { ...defs.parts, [capsule]: { ...defs.parts[capsule]!, modules: [...defs.parts[capsule]!.modules, ...added] } } };
});

const save = (v: Vessel): Vessel => {
  const back = decodeVessel(encodeVessel(v, { defsHash: 'x', refs: libraryResolver(lib) }), { resolver: libraryResolver(lib) });
  return 'vessel' in back ? (back.vessel as Vessel) : (back as unknown as Vessel);
};

/** Hand-flown: the levers move all the while. */
function fly(v: Vessel, env: FakeEnv, steps: number, throttle: number): void {
  for (let k = 0; k < steps; k++) {
    const t = env.ut;
    stepVessel(v, env, controls({ throttle, pitch: 0.4 * Math.sin(3 * t), yaw: 0.2, roll: -0.3 * Math.cos(t), translate: v3.new(0, 0, Math.sin(t) > 0 ? 1 : 0) }), DT);
    env.advance(DT);
  }
}

/** Flown on from here three times: as it is, from its bytes, and put back by a rollback copy. */
function goesOnEqual(v: Vessel, env: FakeEnv, world: FakeEnvOptions, throttle: number): void {
  const ut = env.ut;
  const again = (): FakeEnv => {
    const e = makeEnv(world);
    e.advance(ut);
    return e;
  };
  const saved = save(v);
  expect(stateHash(saved)).toBe(stateHash(v));
  const kept = copyOf(v);
  fly(v, again(), 240, throttle);
  const end = stateHash(v);
  fly(saved, again(), 240, throttle);
  expect(stateHash(saved)).toBe(end);
  kept.restore();
  fly(v, again(), 240, throttle);
  expect(stateHash(v)).toBe(end);
}

describe('a rocket with a module of every kind', () => {
  it('goes on equal when it is saved with its engines spooling up on the clamps', () => {
    const v = assembleVessel(lib, VEHICLE);
    use(v);
    const pad = { atmosphere: earthAir, spinRate: 7.2921159e-5 };
    const env = makeEnv(pad);
    placeUpright(v, env, 0);
    expect(fireNextStage(v, env).ok).toBe(true);
    fly(v, env, 60, 1);
    expect(v.parts.some((p) => p.modules.some((m) => m.type === 'engine' && m.throttleActual > 0 && m.throttleActual < 0.999))).toBe(true);
    goesOnEqual(v, env, pad, 1);
  });

  it('goes on equal when it is saved in the middle of a burn, thrusters firing', () => {
    const s = stageScenario(lib, 3);
    const v = s.vessels[0]!;
    use(v);
    v.rcsEnabled = true;
    // (Clear of the stage it leaves behind.)
    fly(v, s.env, 600, 1);
    expect(v.thrust).toBeGreaterThan(1e5);
    goesOnEqual(v, s.env, { atmosphere: earthAir }, 0.8);
  });

  it('tells another, field by field, all that is told of a burn', () => {
    const s = stageScenario(lib, 3);
    const v = s.vessels[0]!;
    const seen = save(v);
    use(v);
    fly(v, s.env, 20, 0.7);
    for (const round of ['fast', 'slow'] as const) readWireFields(seen, round, writeWireFields(v, round, wireValues(v, round), wireValues(seen, round))!);
    for (const round of ['fast', 'slow'] as const) expect(wireValues(seen, round)).toEqual(wireValues(v, round));
  });

  it('is parked and stands there again as it was left', () => {
    const v = assembleVessel(lib, VEHICLE);
    use(v);
    const again = assembleVessel(lib, VEHICLE);
    v.parts.forEach((p, i) => setModuleBlocks(again.parts[i]!, JSON.parse(JSON.stringify(moduleBlocks(p))) as ReturnType<typeof moduleBlocks>));
    v.parts.forEach((p, i) => expect(moduleBlocks(again.parts[i]!)).toEqual(moduleBlocks(p)));
    const drive = (x: Vessel) => x.parts.flatMap((p) => p.modules).find((m) => m.type === 'drive');
    expect(drive(again)).toEqual(drive(v));
  });

  it('is parked with its seats empty and has nobody aboard when it stands there again', () => {
    const v = assembleVessel(lib, VEHICLE);
    const seated = (x: Vessel): number => x.parts.flatMap((p) => p.modules).reduce((n, m) => n + (m.type === 'command' ? m.crew : 0), 0);
    expect(seated(v)).toBeGreaterThan(0);
    for (const m of v.parts.flatMap((p) => p.modules)) if (m.type === 'command') m.crew = 0;
    const again = assembleVessel(lib, VEHICLE);
    v.parts.forEach((p, i) => setModuleBlocks(again.parts[i]!, JSON.parse(JSON.stringify(moduleBlocks(p))) as ReturnType<typeof moduleBlocks>));
    expect(seated(again)).toBe(0);
  });
});

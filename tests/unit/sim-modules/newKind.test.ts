/**
 * A KIND OF MODULE THE GAME DOES NOT HAVE, ADDED BY ONE FILE AND ONE LINE: a craft with it is read, flies by it, is saved, parked,
 * told to others and seen, and nothing else of the game had to hear of it.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { moduleProblem } from '@/core/defs/moduleKinds';
import { v3 } from '@/core/math/vec3';
import { channelEffect, drivingWords, kindOf, moduleWork, registerKinds } from '@/sim/modules';
import { moduleBlocks, setModuleBlocks } from '@/sim/modules/document';
import { readWireFields, wireValues, writeWireFields } from '@/sim/modules/wireFields';
import { decodeVessel, encodeVessel, integrationCause, libraryResolver, stateHash, stepVessel, structureOf, toVesselSnapshot, type Vessel, type WorldSideSnapshotFields } from '@/sim/vessel';
import { controls, DT, loadLibrary, makeEnv, placeUpright } from '../sim-vessel/helpers';
import { blower, type BlowerDef, type BlowerState } from './blower';
import { copyOf, craft, craftLibrary } from './craft';

registerKinds([blower]);

const FAN: BlowerDef = { type: 'blower', id: 'fan', at: [0, 0.2, 0], push: 2000, burn: 0.5, lag: 0.5, resource: 'RP1', bind: { lever: { channel: 'throttle' } } };
const BODY = { mass: 900, fuel: 100, modules: [FAN] };

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadLibrary();
});

const fanOf = (v: Vessel): BlowerState => v.parts[0]!.modules[0] as unknown as BlowerState;
const inSpace = (): Vessel => {
  const v = craft(defs, BODY);
  v.r = v3.new(7e6, 0, 0);
  v.v = v3.new(0, 7500, 0);
  return v;
};
function fly(v: Vessel, seconds: number, throttle: number, from = 0): void {
  const env = makeEnv();
  env.advance(from);
  for (let k = 0; k < seconds / DT; k++) {
    stepVessel(v, env, controls({ throttle }), DT);
    env.advance(DT);
  }
}
const world: WorldSideSnapshotFields = { bodyId: 'earth', tier: 'full' as never, situation: 'orbit' as never, translationMode: 'free' as never, rRoot: v3.zero(), vRoot: v3.zero(), sunVisibility: 1 };

describe('a kind of module added by one file', () => {
  it('is read from a part file, and a fault in it is named', () => {
    expect(moduleProblem(FAN)).toBeNull();
    expect(moduleProblem({ ...FAN, push: -1 })).toMatch(/"blower".*"push"/);
    expect(moduleProblem({ ...FAN, colour: 'red' })).toContain('"colour"');
  });

  it('pushes its craft by its lever, and burns its fuel', () => {
    const v = inSpace();
    const free = inSpace();
    fly(v, 10, 1);
    fly(free, 10, 0);
    const fan = fanOf(v);
    expect(fan.speed).toBeGreaterThan(0.99);
    // 2 kN on a tonne over ten seconds, less the half second it takes to come up.
    expect(v3.len(v3.sub(v.v, free.v))).toBeGreaterThan(18);
    expect(v3.len(v3.sub(v.v, free.v))).toBeLessThan(20);
    expect(v.thrust).toBeCloseTo(2000 * fan.speed, 6);
    expect(v.parts[0]!.resources[0]!).toBeCloseTo(100 - 0.5 * fan.turned, 1);
    expect(free.parts[0]!.resources[0]).toBe(100);
  });

  it('stops when its tank is dry', () => {
    const v = inSpace();
    v.parts[0]!.resources[0] = 0.4;
    fly(v, 8, 1);
    expect(v.parts[0]!.resources[0]).toBe(0);
    expect(fanOf(v).speed).toBeLessThan(0.01);
  });

  it('keeps its craft from coasting while it runs, and says so', () => {
    const v = inSpace();
    expect(integrationCause(v, makeEnv())).toBeNull();
    fly(v, 0.5, 1);
    const cause = integrationCause(v, makeEnv());
    expect(cause).toBe('blower');
    expect(`Test hub ${drivingWords(cause as never)}`).toBe('Test hub has a fan running');
  });

  it('counts in what a craft costs the server', () => {
    expect(moduleWork(inSpace())).toBe(250);
    expect(moduleWork(craft(defs, { ...BODY, modules: [] }))).toBe(0);
  });

  it('wakes a craft that sleeps on the ground', () => {
    const v = craft(defs, BODY);
    const env = makeEnv();
    placeUpright(v, env, 0.05);
    for (let k = 0; k < 600 && v.hold === null; k++) stepVessel(v, env, controls({}), DT);
    expect(v.hold?.kind).toBe('asleep');
    for (let k = 0; k < 10; k++) stepVessel(v, env, controls({ throttle: 1 }), DT);
    expect(v.hold).toBeNull();
    expect(fanOf(v).speed).toBeGreaterThan(0);
  });

  it('tells the law that flies the craft what its lever would give', () => {
    const v = inSpace();
    const out = { force: v3.zero(), torque: v3.zero(), lag: 0, min: 0 };
    expect(channelEffect(v, structureOf(v), 0, 'throttle', out)).toBe(true);
    expect(out).toMatchObject({ force: { x: 0, y: 2000, z: 0 }, lag: 0.5 });
    expect(channelEffect(v, structureOf(v), 0, 'roll', out)).toBe(false);
  });

  it('is saved in the middle of its run and goes on as if it had not been', () => {
    const lib = craftLibrary(defs, BODY);
    const v = inSpace();
    fly(v, 0.7, 1);
    fanOf(v).gear = 'high';
    fanOf(v).flaps[1] = true;
    const back = decodeVessel(encodeVessel(v, { defsHash: 'x', refs: libraryResolver(lib) }), { resolver: libraryResolver(lib) });
    const saved = 'vessel' in back ? (back.vessel as Vessel) : (back as unknown as Vessel);
    expect(fanOf(saved)).toEqual(fanOf(v));
    fly(saved, 2, 0.4, 0.7);
    fly(v, 2, 0.4, 0.7);
    expect(stateHash(saved)).toBe(stateHash(v));
  });

  it('is put right by a correction', () => {
    const v = inSpace();
    fly(v, 0.7, 1);
    const kept = copyOf(v);
    const was = stateHash(v);
    fly(v, 1, 1);
    fanOf(v).gear = 'high';
    kept.restore();
    expect(stateHash(v)).toBe(was);
  });

  it('is in the document of a parked craft by its name, with what lasts of it', () => {
    const v = inSpace();
    fly(v, 1, 1);
    expect(moduleBlocks(craft(defs, BODY).parts[0]!)).toEqual({});
    const fan = fanOf(v);
    fan.jammed = true;
    fan.gear = 'high';
    fan.flaps[2] = true;
    const doc = JSON.parse(JSON.stringify(moduleBlocks(v.parts[0]!))) as ReturnType<typeof moduleBlocks>;
    expect(doc).toEqual({ fan: { jammed: true, flaps: [0, 0, 1], turned: fan.turned, gear: 'high' } });
    const again = craft(defs, BODY);
    setModuleBlocks(again.parts[0]!, { ...doc, gone: { on: true }, fan: { ...doc['fan'], colour: 'red', gear: 'reverse' } });
    expect(fanOf(again)).toEqual({ type: 'blower', speed: 0, jammed: true, flaps: [false, false, true], turned: fan.turned, gear: 'low' });
  });

  it('is told to others, in full once and then what changed', () => {
    const v = inSpace();
    const seen = inSpace();
    fly(v, 1, 1);
    fanOf(v).flaps[0] = true;
    const first = wireValues(v, 'fast');
    readWireFields(seen, 'fast', writeWireFields(v, 'fast', first, null)!);
    readWireFields(seen, 'slow', writeWireFields(v, 'slow', wireValues(v, 'slow'), null)!);
    expect(fanOf(seen)).toMatchObject({ jammed: false, flaps: [true, false, false], gear: 'low' });
    expect(fanOf(seen).speed).toBeCloseTo(fanOf(v).speed, 3);
    expect(fanOf(seen).turned).toBeCloseTo(fanOf(v).turned, 1);
    expect(writeWireFields(v, 'fast', wireValues(v, 'fast'), first)).toBeNull();
    fanOf(v).gear = 'high';
    const delta = writeWireFields(v, 'fast', wireValues(v, 'fast'), first)!;
    expect(delta.length).toBeLessThanOrEqual(4);
    readWireFields(seen, 'fast', delta);
    expect(fanOf(seen).gear).toBe('high');
  });

  it('is shown to whoever looks at the craft', () => {
    const v = inSpace();
    fly(v, 1, 1);
    const [part] = toVesselSnapshot(v, world).parts;
    expect(part!.modules[0]).toEqual(fanOf(v));
    expect(part!.channels!.names).toEqual(['blades', 'gear']);
    expect([...part!.channels!.values]).toEqual([fanOf(v).speed, 0]);
  });

  it('is refused when it is known already, or when something of its state is not in its table', () => {
    expect(() => registerKinds([blower])).toThrow('"blower"');
    const forgetful = { ...blower, type: 'forgetful', describes: undefined as never, fields: () => blower.fields(FAN).slice(1) };
    registerKinds([forgetful]);
    expect(kindOf('forgetful')).toBe(forgetful);
    const v = craft(defs, { ...BODY, modules: [{ ...FAN, type: 'forgetful' } as never] });
    expect(() => copyOf(v)).toThrow('"speed"');
  });
});

/** Aircraft: what lifts them, what drives them, and what whoever holds the stick gets for it. */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { ModuleDefBase } from '@/core/contracts/modules';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3 } from '@/core/math/vec3';
import { decodeIsland, type AppliedOp } from '@/sim/island';
import type { IslandImpl } from '@/sim/island/island';
import { standUp } from '@/sim/island/seats';
import { stepVessel } from '@/sim/vessel';
import { CRAFT, type Flown } from '../../../tools/plan/flying';
import { standsAt } from '../../../tools/plan/ground';
import { replicaAgrees, stepBoth } from '../sim-island/helpers';
import { controls, DT, loadLibrary, makeEnv } from '../sim-vessel/helpers';
import { craft } from './craft';
import { flight, inAField } from './flying';

const PLANE = 'utility-plane';
const JET = 'carrier-jet';
let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadLibrary();
});

/** In the air at cruise, clean, the engine running. */
const aloft = (id: string, speed: number, height = 1500) => flight(defs, id, { height, speed, pitch: 0.03, levers: { engine: 1, power: 0.6, gear: 1 } });
/** On its wheels, half its flaps out, the engine as it is told. */
const parked = (id: string, engine: 0 | 1, body = 'earth') => flight(defs, id, { body, height: standsAt(defs, id), speed: 0, levers: { engine, flaps: 0.5 } });
const engineOf = (f: ReturnType<typeof flight>) => f.vessel.parts[0]!.modules.find((m) => m.type === 'airEngine')!;
/** Nose to the airflow, rad. */
const attack = (f: ReturnType<typeof flight>): number => {
  const v = quat.rotateInv(f.vessel.q, f.vessel.aero.airVelocity);
  return Math.atan2(-v.z, v.y);
};
/** The pilot leaves their seat and stays about: every lever stands as it was left. */
const getUp = (f: ReturnType<typeof flight>): void => {
  const island = f.island as IslandImpl;
  standUp(island, island.seats.get('pilot')!, false);
  island.seats.delete('pilot');
};
const pathOf = (s: Flown): number => Math.asin(s.climb / s.speed);

describe('a light plane', () => {
  it('leaves the ground after the run that its weight and its propeller give', () => {
    const f = parked(PLANE, 1);
    f.fly(4);
    const { mass } = f.vessel.mp;
    // Half its flaps carry 2.11 on 22.33 m^2; the blades hold 11.7 kN of air, a quarter of which its own body takes back.
    const stall = Math.sqrt((2 * mass * 9.81) / (1.225 * 22.33 * 2.11));
    const gains = (0.75 * 11_700) / mass - 0.02 * 9.81 - 0.25;
    const run = (1.1 * stall) ** 2 / (2 * gains) + 1.1 * stall * 0.6;
    const from = f.read().gone;
    f.hands({ power: 1, pitch: 0.6 });
    expect(f.fly(40, (s) => !s.stands && s.speed > 5)).toBe(true);
    const { gone, speed } = f.read();
    expect(speed).toBeGreaterThan(stall);
    expect((gone - from) / run, `${(gone - from).toFixed(0)} m, ${run.toFixed(0)} m worked out`).toBeGreaterThan(0.85);
    expect((gone - from) / run).toBeLessThan(1.15);
    // (What a plan is told of it.)
    expect((gone - from) / defs.vehicles[PLANE]!.handling!['takeoffRun']!).toBeLessThan(1.15);
    // And goes on up.
    f.fly(15);
    expect(f.read().height).toBeGreaterThan(50);
  });

  it('takes off from a field where its wheels hop, in little more than the run of a runway', () => {
    const f = inAField(defs, PLANE, 0.15);
    f.fly(4);
    const from = f.read();
    f.hands({ power: 1, pitch: 0.6 });
    let hops = 0;
    let stood = true;
    expect(
      f.fly(40, (s) => {
        if (stood && !s.stands) hops++;
        stood = s.stands;
        return s.height > from.height + 15;
      }),
    ).toBe(true);
    // (Off the ground for the first time long before it can fly.)
    expect(hops).toBeGreaterThan(3);
    expect(f.read().gone - from.gone).toBeLessThan(1.5 * defs.vehicles[PLANE]!.handling!['takeoffRun']!);
  });

  it('let go for ten minutes, flies level where it was left, on the page as on the server', () => {
    const f = aloft(PLANE, 62);
    f.hands({ power: 0.6, roll: 0.5, pitch: 0.1 });
    f.fly(3);
    f.hands({ roll: -0.05, pitch: -0.1 });
    f.fly(3);
    f.hands({});
    f.fly(20);
    const { height, heading } = f.read();
    f.island.recordOps = true;
    const page = decodeIsland(f.deps, f.island.encode(), { mode: 'predict' });
    const pending: AppliedOp[] = [];
    let [bank, off, turned] = [0, 0, 0];
    for (let i = 0; i < 600 * 120; i++) {
      stepBoth(f.island, page, pending);
      if (i % 120 !== 0) continue;
      expect(replicaAgrees(f.island, page), `+${i}`).toBeNull();
      const s = f.read();
      bank = Math.max(bank, Math.abs(s.bank));
      off = Math.max(off, Math.abs(s.height - height));
      turned = Math.max(turned, Math.abs(s.heading - heading));
    }
    expect(bank).toBeLessThan(1 * DEG);
    expect(turned).toBeLessThan(1 * DEG);
    expect(off).toBeLessThan(50);
  });

  it('is seen in the same turn by a page that comes in the middle of it', () => {
    const f = aloft(PLANE, 62);
    f.hands({ power: 0.8, roll: 0.7, pitch: 0.3 });
    f.fly(3.4);
    f.island.recordOps = true;
    const page = decodeIsland(f.deps, f.island.encode(), { mode: 'predict' });
    const pending: AppliedOp[] = [];
    for (let i = 0; i < 20 * 120; i++) {
      if (i === 700) {
        f.hands({ power: 0.4, roll: -1, pitch: -0.4 });
        page.applyInput(f.asked.at(-1)!);
      }
      stepBoth(f.island, page, pending);
      expect(replicaAgrees(f.island, page), `+${i}`).toBeNull();
    }
    expect(f.read().bank).toBeLessThan(-40 * DEG);
  });

  it('comes down at idle when its wheels touch, though the lever stands where it was, and stops', () => {
    const f = flight(defs, PLANE, { height: 40, speed: 37, pitch: 0.05, levers: { engine: 1, flaps: 1, gear: 0, power: 0.3 } });
    f.hands({ power: 0.3 });
    f.keep('holdSpeed', 36);
    f.keep('holdPath', -3 * DEG);
    f.fly(60, (s) => s.height < 6);
    f.keep('holdPath', -0.6 * DEG);
    expect(f.fly(40, (s) => s.stands)).toBe(true);
    const from = f.read().gone;
    f.hands({ power: 0.3, brake: 1 });
    expect(f.fly(40, (s) => s.pace < 0.2)).toBe(true);
    expect(f.read().gone - from).toBeLessThan(260);
    expect(Math.abs(f.read().heading)).toBeLessThan(1 * DEG);
  });

  it('turns on the ground the way the stick is held', () => {
    const f = parked(PLANE, 1);
    f.hands({ power: 0.4 });
    f.fly(30, (s) => s.pace > 4);
    f.hands({ power: 0.1, roll: 0.6 });
    f.fly(3);
    expect(f.read().heading).toBeGreaterThan(20 * DEG);
    expect(Math.abs(f.read().bank)).toBeLessThan(5 * DEG);
  });

  it.each([
    [PLANE, 'gets out'],
    [PLANE, 'leaves for good'],
    [JET, 'gets out'],
    [JET, 'leaves for good'],
  ])('stops its engine and sleeps when whoever flew the %s %s and forgot it, a heading still held', (id, how) => {
    const f = parked(id, 1);
    f.hands({ power: 0 });
    f.press('park');
    f.keep('holdHeading', 1);
    f.fly(8);
    expect(engineOf(f)).toMatchObject({ lit: true });
    if (how === 'gets out') getUp(f);
    else expect(f.say({ kind: 'exit', account: 'pilot', vesselId: CRAFT }).accepted).toBe(true);
    f.fly(60);
    expect(engineOf(f)).toMatchObject({ lit: false, n1: 0 });
    expect(f.vessel.hold?.kind).toBe('asleep');
  });

  it('flies on when nobody is at the stick any more in the air', () => {
    const f = aloft(PLANE, 62);
    f.hands({ power: 0.6 });
    f.keep('holdHeading', 1);
    f.fly(1);
    getUp(f);
    f.fly(60);
    expect(engineOf(f)).toMatchObject({ lit: true });
    expect(f.read().heading).toBeCloseTo(1, 2);
    expect(Math.abs(f.read().height - 1500)).toBeLessThan(50);
  });

  it('sleeps where it was parked, its engine off', () => {
    const f = parked(PLANE, 1);
    f.hands({ brake: 1 });
    f.fly(5);
    expect(f.vessel.hold).toBeNull();
    f.press('park');
    f.press('engine');
    f.fly(20);
    expect(f.events.filter((e) => e.type === 'engineShutdown')).toMatchObject([{ flameout: false }]);
    expect(f.vessel.hold?.kind).toBe('asleep');
  });
});

describe('whoever has the stick', () => {
  const CASES: [string, number][] = [[PLANE, 60], [JET, 170]];

  it.each(CASES)('cannot lose the %s with a wild thumb, and it flies on when they let go', (id, speed) => {
    for (const seed of [3, 11, 29]) {
      let n = seed;
      const dice = (): number => (n = (n * 48271) % 2147483647) / 2147483647;
      const f = aloft(id, speed, 6000);
      let [bank, angle] = [0, 0];
      for (let i = 0; i < 40; i++) {
        const thumb = (): number => Math.max(-1, Math.min(1, 3 * dice() - 1.5));
        f.hands({ roll: thumb(), pitch: thumb(), yaw: dice() < 0.2 ? thumb() : 0, power: dice() });
        f.fly(0.3 + 2 * dice(), (s) => {
          bank = Math.max(bank, Math.abs(s.bank));
          angle = Math.max(angle, attack(f));
          return false;
        });
      }
      expect(bank, `bank, seed ${seed}`).toBeLessThan(80 * DEG);
      // (It lets go at 15 degrees, the jet not before 30.)
      expect(angle, `angle, seed ${seed}`).toBeLessThan((id === JET ? 30 : 17) * DEG);
      f.hands({ power: 0.5 });
      // (A turn too steep for its power, or a climb, is eased until it can be flown.)
      f.fly(60);
      const before = f.read();
      f.fly(20);
      const after = f.read();
      expect(Math.abs(after.bank - before.bank), `bank kept, seed ${seed}`).toBeLessThan(3 * DEG);
      expect(attack(f), `not stalled, seed ${seed}`).toBeLessThan((id === JET ? 25 : 14) * DEG);
      expect(Math.sign(pathOf(before)) * (after.height - before.height), `way kept, seed ${seed}`).toBeGreaterThan(-20);
      expect(f.vessel.parts).toHaveLength(1);
    }
  });

  it.each(CASES)('has the %s come to a height and a heading and stay, until they take the stick again', (id, speed) => {
    const f = aloft(id, speed);
    f.hands({ power: 0.6 });
    expect([f.keep('holdHeading', 1), f.keep('holdAltitude', 1700), f.keep('holdSpeed', speed)]).toEqual([null, null, null]);
    f.fly(90);
    const s = f.read();
    expect(s.heading).toBeCloseTo(1, 2);
    expect(Math.abs(s.height - 1700)).toBeLessThan(3);
    expect(Math.abs(s.speed - speed)).toBeLessThan(1);
    f.hands({ roll: 0.5 });
    f.fly(3);
    expect(f.read().bank).toBeCloseTo(0.52, 1);
    expect(f.station!.setPoints.map((p) => p.id).sort()).toEqual(['altitude', 'speed']);
  });

  it.each(CASES)('has all the power of the %s when they push the lever to full, though it stood there when they asked for a speed', (id, speed) => {
    const f = aloft(id, speed);
    f.hands({ power: 1 });
    f.fly(0.5);
    f.keep('holdSpeed', speed);
    f.fly(20);
    f.hands({ roll: 0.1 });
    f.fly(1);
    f.hands({});
    f.fly(1);
    // (The stick alone takes no speed away.)
    expect(f.station!.setPoints.map((p) => p.id)).toEqual(['speed']);
    expect(Math.abs(f.read().speed - speed)).toBeLessThan(2);
    f.hands({ power: 1 });
    f.fly(4);
    expect([f.given('power'), f.station!.setPoints]).toEqual([1, []]);
    expect(f.read().speed - speed).toBeGreaterThan(id === JET ? 15 : 2);
  });

  it('goes down a way in place of keeping a height, and keeps neither once that is taken off', () => {
    const f = aloft(JET, 120);
    f.keep('holdAltitude', 1500);
    f.keep('holdHeading', 0);
    f.fly(3);
    f.keep('holdPath', -3 * DEG);
    f.fly(10);
    expect(pathOf(f.read())).toBeCloseTo(-3 * DEG, 2);
    expect(f.station!.setPoints.map((p) => p.id)).toEqual(['heading', 'path']);
    expect([f.press('holdPath'), f.press('holdHeading')]).toEqual([null, null]);
    expect(f.station!.setPoints).toEqual([]);
  });

  it('has the elevator itself at the lowest level', () => {
    const f = aloft(PLANE, 60);
    f.press('assist', { kind: 'number', value: 0 });
    f.hands({ power: 0.5, pitch: 0.25, roll: -0.5 });
    f.fly(0.2);
    expect([f.given('pitch'), f.given('roll'), f.given('power')].map((x) => Number(x.toFixed(2)))).toEqual([0.25, -0.5, 0.5]);
  });
});

it('flaps that were let out notch by notch are wholly in again after as many', () => {
  const f = aloft(JET, 75);
  const asked = (): number => f.station!.controls.values[f.channel('flaps')]! / 255;
  const seen = ['flapsOut', 'flapsOut', 'flapsOut', 'flapsIn', 'flapsIn', 'flapsIn'].map((key) => (f.press(key), asked()));
  expect(seen).toEqual([expect.closeTo(0.5, 2), 1, 1, expect.closeTo(0.5, 2), 0, 0]);
});

it('a switch that is thrown at speed does not let the flaps out that the wind holds in', () => {
  const f = aloft(JET, 170);
  f.press('flapsOut');
  f.fly(1);
  expect(f.given('flaps')).toBe(0);
  f.press('gear');
  f.island.step();
  expect(f.given('flaps')).toBe(0);
});

describe('the quick flaps of the jet', () => {
  /** On its way down to a runway, and how it flies then. */
  const comingDown = (defsOf: DefLibrary) => {
    const f = flight(defsOf, JET, { height: 900, speed: 72, pitch: 0.08, fuel: 0.6, levers: { engine: 1, flaps: 1, gear: 0, power: 0.4 } });
    f.hands({ power: 0.4 });
    f.keep('holdSpeed', 70);
    f.keep('holdPath', -3 * DEG);
    f.fly(30);
    return f;
  };
  /** Seconds until nine tenths of the way from 3 degrees down to `to` are done. */
  const answers = (f: ReturnType<typeof comingDown>, to: number): number => {
    const from = pathOf(f.read());
    f.keep('holdPath', to);
    const start = f.read().time;
    expect(f.fly(10, (s) => (pathOf(s) - from) / (to - from) > 0.9)).toBe(true);
    return f.read().time - start;
  };

  it('bring it to another way down much sooner than its elevator alone, and rest again there', () => {
    const jet = defs;
    const part = jet.parts[JET]!;
    const without = { ...jet, parts: { ...jet.parts, [JET]: { ...part, modules: part.modules.filter((m) => !(m.type === 'surface' && m.channel === 'dlc')) } } } as DefLibrary;
    for (const to of [0, -6 * DEG]) {
      const f = comingDown(jet);
      expect(answers(f, to)).toBeLessThan(0.75 * answers(comingDown(without), to));
      f.fly(10);
      expect(Math.abs(pathOf(f.read()) - to)).toBeLessThan(0.1 * DEG);
      expect(Math.abs(f.given('lift'))).toBeLessThan(0.05);
    }
  });

  it('follow the stick at the lowest level, and stay in without the others', () => {
    const f = comingDown(defs);
    f.press('assist', { kind: 'number', value: 0 });
    f.hands({ power: 0.4, pitch: 0.5 });
    f.fly(0.1);
    expect(f.given('lift')).toBeCloseTo(0.5, 1);
    const fast = aloft(JET, 250);
    fast.hands({ power: 0.6, pitch: 1 });
    fast.fly(1);
    expect(fast.given('lift')).toBe(0);
  });
});

it('the jet set down as hard as on a ship stays down: its legs take the blow and do not throw it back', () => {
  const f = flight(defs, JET, { height: 80, speed: 70, pitch: 0.08, levers: { engine: 1, flaps: 1, gear: 0, power: 0.3 } });
  f.keep('holdSpeed', 70);
  f.keep('holdPath', -3.4 * DEG);
  expect(f.fly(60, (s) => s.stands)).toBe(true);
  const sank = -f.read().climb;
  let back = 0;
  f.fly(1, (s) => ((back = Math.max(back, s.climb)), false));
  expect(sank).toBeGreaterThan(3);
  expect(back / sank).toBeLessThan(0.4);
});

it('a light jet that brakes in a turn goes round it as it would if its struts gave way at once: both wheels brake', () => {
  const part = defs.parts[JET]!;
  const loose = { ...part, modules: part.modules.map((m) => (m.type === 'wheels' ? { ...m, wheels: m.wheels.map((w) => ({ ...w, preload: 0 })) } : m)) };
  const [turned, loosely] = [defs, { ...defs, parts: { ...defs.parts, [JET]: loose } }].map((of) => {
    const f = flight(of, JET, { height: standsAt(of, JET), speed: 0, fuel: 0.1, levers: { engine: 1, flaps: 0 } });
    f.fly(5);
    f.hands({ power: 0.7 });
    f.fly(30, (s) => s.pace > 12);
    f.hands({ power: 0, roll: 1 });
    f.fly(1);
    const { heading } = f.read();
    f.hands({ power: 0, roll: 1, brake: 0.5 });
    expect(f.fly(20, (s) => s.pace < 0.5)).toBe(true);
    return f.read().heading - heading;
  }) as [number, number];
  expect(loosely).toBeGreaterThan(25 * DEG);
  expect(turned / loosely).toBeGreaterThan(0.9);
  expect(turned / loosely).toBeLessThan(1.1);
});

describe('a jet engine', () => {
  it('does not start on Mars, and whoever tries is told why', async () => {
    const f = await parked(JET, 0, 'mars').landed();
    f.fly(3);
    expect(f.press('engine')).toBe('Not enough oxygen in the air here to run the engine');
    f.hands({ power: 1 });
    f.fly(10);
    expect(engineOf(f)).toMatchObject({ lit: false, n1: 0 });
    expect(f.vessel.thrust).toBe(0);
    expect(f.read().pace).toBeLessThan(0.05);
    expect(f.events.filter((e) => e.type === 'engineIgnition')).toEqual([]);
  });

  it('starts on Earth, and pushes', () => {
    const f = parked(JET, 0);
    expect(f.press('engine')).toBeNull();
    f.hands({ power: 1 });
    f.fly(10);
    expect(f.vessel.thrust).toBeGreaterThan(140_000);
    expect(f.read().pace).toBeGreaterThan(20);
  });

  it('goes out where the air is too thin and is not started there, and the jet glides on', () => {
    const f = aloft(JET, 280, 14_500);
    f.hands({ power: 1, pitch: 0.5 });
    expect(f.fly(200, () => f.events.some((e) => e.type === 'engineShutdown' && e.flameout))).toBe(true);
    expect(engineOf(f)).toMatchObject({ lit: false });
    expect(f.press('engine')).toBeNull();
    expect(f.press('engine')).toBe('Not enough oxygen in the air here to run the engine');
    f.hands({ power: 1 });
    f.fly(60);
    expect(Math.abs(f.read().bank)).toBeLessThan(5 * DEG);
  });

  it('burns what its thrust takes', () => {
    const f = parked(JET, 1);
    f.hands({ power: 0.8, brake: 1 });
    f.fly(10);
    const before = f.read().fuel;
    f.fly(10);
    expect((before - f.read().fuel) / 10).toBeCloseTo(97_800 * 2.3e-5, 0);
  });
});

it('a rudder turns at its own pace on a craft without wings', () => {
  const v = craft(defs, { mass: 1000, modules: [{ type: 'surface', id: 'helm', channel: 'helm', rate: 0.5, bind: { to: { channel: 'steer' } } } as ModuleDefBase] });
  v.r = v3.new(7e6, 0, 0);
  const at = (): number => (v.parts[0]!.modules.find((m) => m.type === 'surface') as { at: number }).at;
  for (let i = 0; i < 1 / DT; i++) stepVessel(v, makeEnv({ mu: 1e-6 }), controls({}), DT, { channel: () => 1 });
  expect(at()).toBeCloseTo(0.5, 5);
  for (let i = 0; i < 2 / DT; i++) stepVessel(v, makeEnv({ mu: 1e-6 }), controls({}), DT, { channel: () => 1 });
  expect(at()).toBe(1);
});

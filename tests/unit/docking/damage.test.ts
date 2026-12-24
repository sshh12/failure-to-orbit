/**
 * The damage rules of a collision against their tables:
 * `planCollision` is a pure function of two vessels and the impacts of a tick, so every regime is
 * tested on numbers computed here by hand, one per cent inside and outside each threshold.
 *
 * THE CRASH LAW: a part is destroyed when the speed at which it meets what it hits is over its
 * crash tolerance; against another vessel that speed is its vessel's change of velocity in an inelastic meeting,
 * |v_rel| x m_other / (m_own + m_other), |v_rel| the speed the two contact points close at along the normal (`ImpactRecord.speed`).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { DEFAULT_UNIVERSE_RULES, type UniverseRules } from '@/core/contracts/net';
import { G0 } from '@/core/math/scalar';
import { v3 } from '@/core/math/vec3';
import { crashToleranceOf, meetingSpeeds, planCollision } from '@/sim/contact/damage';
import type { PairImpacts } from '@/sim/contact/pass';
import { contactTuning } from '@/sim/contact/tuning';
import { crewBlowLimit } from '@/sim/dynamics/failure';
import type { Vessel } from '@/sim/vessel';
import { partMass } from '@/sim/vessel/massProps';
import { partPoint } from '@/sim/vessel/structure';
import { loadLibrary } from '../sim-island/helpers';
import { craft, FERRY, lowOrbit, STATION } from './scenes';

const rules = DEFAULT_UNIVERSE_RULES;
const { hypervelocityReferenceSpeed: HYPERVELOCITY_REFERENCE_SPEED } = contactTuning(rules);
const cr = rules.contact;
let defs: DefLibrary;
let ferry: Vessel;
let station: Vessel;
beforeAll(async () => {
  defs = await loadLibrary();
  const orbit = lowOrbit(defs, 'earth', 400e3);
  ferry = craft(defs, FERRY, 'ferry', orbit, v3.zero());
  station = craft(defs, STATION, 'station', orbit, { x: 0, y: 0, z: 30 });
});

const index = (v: Vessel, id: string): number => v.parts.findIndex((p) => p.instanceId === id);
const impacts = (list: { a: string; b: string; speed: number }[], impulse = 0, relSpeed = 0, hypervelocity = false): PairImpacts => ({
  a: ferry.id,
  b: station.id,
  relSpeed,
  hypervelocity,
  impulse,
  impacts: list.map((x) => ({ partA: index(ferry, x.a), partB: index(station, x.b), speed: x.speed, pointA: [0, 0, 0], pointB: [0, 5, 2.2] })),
});
/** The relative speed at which a part of the ferry (`side` 'a') or of the station ('b') meets the other at `tol`. */
const atTol = (side: 'a' | 'b', tol: number): number => (tol * (ferry.mp.mass + station.mp.mass)) / (side === 'a' ? station.mp.mass : ferry.mp.mass);

/** The time the ferry's capsule and the station's core, the hulls of the two, stop them against each other: each a spring that gives a fortieth of its size in stopping its own mass at its tolerance, the two in a row under the masses of the vessels. */
const stop = (): number => {
  const mass = (ferry.mp.mass * station.mp.mass) / (ferry.mp.mass + station.mp.mass);
  const [a, b] = [ferry.parts[index(ferry, 'sc-capsule')]!, station.parts[index(station, 'sc-core')]!].map((p) => {
    const box = p.def.bounds;
    const depth = 0.025 * Math.cbrt((2 * box.radius) ** 2 * (box.yMax - box.yMin));
    return ((Math.PI / 2) * depth * Math.sqrt(mass / p.def.dryMass)) / crashToleranceOf(p, rules);
  });
  return Math.hypot(a!, b!);
};

describe('the regimes of a collision', () => {
  it('reads the tolerance from the part, then from its contact points, then from the rules', () => {
    const port = ferry.parts[index(ferry, 'sc-port')]!;
    expect(crashToleranceOf(port, rules)).toBe(2.5);
    const capsule = ferry.parts[index(ferry, 'sc-capsule')]!;
    expect(capsule.def.crashTolerance).toBeUndefined();
    expect(crashToleranceOf(capsule, rules)).toBe(Math.min(...capsule.def.contactPoints!.map((c) => c.crashTolerance)));
    const bare = { ...capsule, def: { ...capsule.def, contactPoints: undefined } };
    expect(crashToleranceOf(bare, rules)).toBe(cr.defaultCrashTolerance);
    const other: UniverseRules = { ...rules, contact: { ...cr, defaultCrashTolerance: 9 } };
    expect(crashToleranceOf(bare, other)).toBe(9);
  });

  it('EACH VESSEL MEETS THE OTHER AT ITS CHANGE OF VELOCITY IN AN INELASTIC MEETING: nearly the whole speed against a much heavier one, half against an equal one', () => {
    const m = ferry.mp.mass + station.mp.mass;
    const s = meetingSpeeds(ferry, station, 3);
    expect(s.a).toBeCloseTo((3 * station.mp.mass) / m, 12);
    expect(s.b).toBeCloseTo((3 * ferry.mp.mass) / m, 12);
    expect(s.a + s.b).toBeCloseTo(3, 12);
    const twin = meetingSpeeds(ferry, ferry, 12);
    expect(twin).toEqual({ a: 6, b: 6 });
  });

  it("CONTACT: the research document's two craft at 2 m/s bounce: neither meets the other over a tolerance", () => {
    const plan = planCollision(rules, ferry, station, impacts([{ a: 'sc-capsule', b: 'sc-core', speed: 2 }], 5500 * 2 * 1.2));
    expect(plan.regime).toBe('contact');
    expect(plan.destroyA).toEqual([]);
    expect(plan.destroyB).toEqual([]);
    expect(plan.cutA).toEqual([]);
    expect(plan.crewA).toEqual([]);
    // 13,200 N s on 11.15 t over the time the two hulls give is a few g: no joint of either craft is that weak.
    expect(plan.gA).toBeCloseTo((5500 * 2 * 1.2) / ferry.mp.mass / stop() / G0, 9);
    expect(plan.gA).toBeLessThan(Math.min(...ferry.parts.filter((p) => p.parent >= 0).map((p) => p.def.joint.maxAccelG)));
  });

  it('CRASH: a part is destroyed when its vessel meets the other over the part\'s tolerance, one per cent either side, whatever the part\'s own mass', () => {
    for (const [a, b] of [
      ['sc-capsule', 'sc-core'],
      ['sc-port', 'sc-core'],
      ['sc-sm', 'sc-c-port-1'],
      ['sc-lyra-a', 'sc-quad-1'],
    ] as const) {
      const va = atTol('a', crashToleranceOf(ferry.parts[index(ferry, a)]!, rules));
      const vb = atTol('b', crashToleranceOf(station.parts[index(station, b)]!, rules));
      for (const speed of [va * 0.99, va * 1.01, vb * 0.99, vb * 1.01]) {
        const plan = planCollision(rules, ferry, station, impacts([{ a, b, speed }]));
        expect(plan.destroyA.includes(index(ferry, a)), `${a} at ${speed.toFixed(3)} m/s`).toBe(speed > va);
        expect(plan.destroyB.includes(index(station, b)), `${b} at ${speed.toFixed(3)} m/s`).toBe(speed > vb);
        expect(plan.regime).toBe(speed > va || speed > vb ? 'crash' : 'contact');
      }
    }
  });

  it('NO PART IS DESTROYED AT OR UNDER ITS OWN TOLERANCE OF RELATIVE SPEED, whatever the masses (the floor of before is in the law: no vessel meets the other faster than the two close)', () => {
    for (const [a, b] of [
      ['sc-quad-1', 'sc-core'],
      ['sc-port', 'sc-c-port-1'],
    ] as const) {
      const tol = Math.min(crashToleranceOf(ferry.parts[index(ferry, a)]!, rules), crashToleranceOf(station.parts[index(station, b)]!, rules));
      for (const speed of [cr.restitutionMinSpeed * 1.5, 0.5 * tol, 0.99 * tol, tol]) {
        const plan = planCollision(rules, ferry, station, impacts([{ a, b, speed }]));
        expect(plan.destroyA, `${a} at ${speed} m/s`).toEqual([]);
        expect(plan.destroyB, `${b} at ${speed} m/s`).toEqual([]);
      }
    }
  });

  it('CRASH: every joint weaker than the equivalent acceleration breaks, each vessel by its own mass', () => {
    const limits = [...new Set(ferry.parts.filter((p) => p.parent >= 0).map((p) => p.def.joint.maxAccelG))].sort((x, y) => x - y);
    for (const limit of limits) {
      for (const k of [0.99, 1.01]) {
        const impulse = limit * k * G0 * stop() * ferry.mp.mass;
        const plan = planCollision(rules, ferry, station, impacts([{ a: 'sc-capsule', b: 'sc-core', speed: 1 }], impulse));
        const want = ferry.parts.map((p, i) => (p.parent >= 0 && p.def.joint.maxAccelG < limit * k ? i : -1)).filter((i) => i >= 0);
        expect(plan.cutA).toEqual(want);
        expect(plan.gA).toBeCloseTo(limit * k, 9);
        // The station is twice as heavy: the same impulse is half the g for it.
        expect(plan.gB).toBeCloseTo((limit * k * ferry.mp.mass) / station.mp.mass, 9);
        expect(plan.cutB).toEqual(station.parts.map((p, i) => (p.parent >= 0 && p.def.joint.maxAccelG < plan.gB ? i : -1)).filter((i) => i >= 0));
      }
    }
    // A joint of a destroyed part, and of a part whose parent is destroyed, is not cut: the part is gone.
    const hard = planCollision(rules, ferry, station, impacts([{ a: 'sc-capsule', b: 'sc-core', speed: 40 }], 1e9));
    expect(hard.destroyA).toContain(index(ferry, 'sc-capsule'));
    for (const i of hard.cutA) {
      expect(hard.destroyA).not.toContain(i);
      expect(hard.destroyA).not.toContain(ferry.parts[i]!.parent);
    }
  });

  it('THE STOP: what crushes deep stops what it carries gently; a blow that crushes the hull flat is the harder for it', () => {
    const i = index(ferry, 'sc-capsule');
    const gentle = { ...ferry, parts: ferry.parts.map((p, k) => (k === i ? { ...p, def: { ...p.def, crushDepth: 1 } } : p)) } as Vessel;
    const g = (v: Vessel, impulse: number): number => planCollision(rules, v, station, impacts([{ a: 'sc-capsule', b: 'sc-core', speed: 2 }], impulse)).gA;
    expect(g(gentle, 1e4)).toBeLessThan(0.7 * g(ferry, 1e4));
    // Twice the blow is twice the g while the hulls give in proportion, and four times when they are crushed flat.
    expect(g(ferry, 2e4) / g(ferry, 1e4)).toBeCloseTo(2, 9);
    expect(g(ferry, 2e8) / g(ferry, 1e8)).toBeCloseTo(4, 9);
  });

  it('A SMALL PART DOES NOT STOP A SHIP: struck at a thruster of 35 kg she is stopped by the hull it is mounted on, about as gently as when the hull itself is struck, and a harder blow is the harder for it', () => {
    const g = (a: string, speed: number): number => {
      const mass = (ferry.mp.mass * station.mp.mass) / (ferry.mp.mass + station.mp.mass);
      return planCollision(rules, ferry, station, impacts([{ a, b: 'sc-core', speed }], speed * mass)).gA;
    };
    let last = 0;
    for (let speed = 0.1; speed < 200; speed *= 1.25) {
      const at = g('sc-quad-1', speed);
      expect(at / g('sc-capsule', speed), `${speed.toFixed(2)} m/s`).toBeGreaterThan(0.6);
      expect(at / g('sc-capsule', speed), `${speed.toFixed(2)} m/s`).toBeLessThan(1.3);
      expect(at, `${speed.toFixed(2)} m/s`).toBeGreaterThan(last);
      last = at;
    }
  });

  it("THE CREW'S BLOW: a crewed command part that is not destroyed loses its crew when its vessel meets the other over the part's crewBlowLimit", () => {
    const i = index(ferry, 'sc-capsule');
    const capsule = ferry.parts[i]!;
    expect(capsule.modules.some((m) => m.type === 'command' && m.crew > 0 && m.crewAlive)).toBe(true);
    // The highest of its points' tolerances (its strongest face), not the lowest the contact reads.
    expect(crewBlowLimit(capsule)).toBe(Math.max(...capsule.def.contactPoints!.map((c) => c.crashTolerance)));
    const at = atTol('a', crewBlowLimit(capsule));
    // Struck at the port: the port is lost either way (2.5 m/s), the capsule is not met.
    const under = planCollision(rules, ferry, station, impacts([{ a: 'sc-port', b: 'sc-core', speed: 0.99 * at }]));
    expect(under.destroyA).toEqual([index(ferry, 'sc-port')]);
    expect(under.crewA).toEqual([]);
    const over = planCollision(rules, ferry, station, impacts([{ a: 'sc-port', b: 'sc-core', speed: 1.01 * at }]));
    expect(over.crewA).toEqual([i]);
    expect(over.regime).toBe('crash');
    // Met itself over its tolerance the capsule is destroyed, and its crew with it (not twice).
    const met = planCollision(rules, ferry, station, impacts([{ a: 'sc-capsule', b: 'sc-core', speed: 1.01 * at }]));
    expect(met.destroyA).toContain(i);
    expect(met.crewA).toEqual([]);
  });

  it('HYPERVELOCITY: 40 kJ/kg destroys both; below it the lighter vessel is gone and the heavier loses its mass times (v / 1 km/s)^2 around the impact, and what the law takes besides', () => {
    const hit = [{ a: 'sc-port', b: 'sc-core', speed: 300 }];
    // The speed at which the ferry's kinetic energy over the station's mass is the rules' specific energy.
    const vCat = Math.sqrt((2 * cr.hypervelocitySpecificEnergy * station.mp.mass) / ferry.mp.mass);
    const below = planCollision(rules, ferry, station, impacts(hit, 0, vCat * 0.99, true));
    expect(below.regime).toBe('hypervelocity');
    expect(below.destroyA).toEqual(ferry.parts.map((_, i) => i));
    expect(below.destroyB.length).toBeLessThan(station.parts.length);
    const above = planCollision(rules, ferry, station, impacts(hit, 0, vCat * 1.01, true));
    expect(above.destroyA).toEqual(ferry.parts.map((_, i) => i));
    expect(above.destroyB).toEqual(station.parts.map((_, i) => i));
    // 300 m/s: the ferry's 11.15 t take 0.09 of that out of the station, the parts nearest the impact point first, whole;
    // and the core it struck meets the ferry at 300 x m_ferry / (m_ferry + m_station), far over its tolerance.
    const plan = planCollision(rules, ferry, station, impacts(hit, 0, 300, true));
    const lost = ferry.mp.mass * (300 / HYPERVELOCITY_REFERENCE_SPEED) ** 2;
    const order = station.parts
      .map((p, i) => ({ i, d: v3.dist(partPoint(p, [0, (p.def.bounds.yMin + p.def.bounds.yMax) / 2, 0]), { x: 0, y: 5, z: 2.2 }) }))
      .sort((x, y) => x.d - y.d || x.i - y.i);
    const want = new Set<number>();
    let sum = 0;
    for (const o of order) {
      if (sum >= lost) break;
      want.add(o.i);
      sum += partMass(station.parts[o.i]!);
    }
    expect(meetingSpeeds(ferry, station, 300).b).toBeGreaterThan(crashToleranceOf(station.parts[index(station, 'sc-core')]!, rules));
    want.add(index(station, 'sc-core'));
    expect(plan.destroyB).toEqual([...want].sort((x, y) => x - y));
    expect(sum).toBeGreaterThanOrEqual(lost);
    expect(plan.cutA).toEqual([]);
    expect(plan.cutB).toEqual([]);
    // The heavier vessel is the target whichever side of the pair it is on.
    const swapped: PairImpacts = { a: station.id, b: ferry.id, relSpeed: 300, hypervelocity: true, impulse: 0, impacts: [{ partA: index(station, 'sc-core'), partB: index(ferry, 'sc-port'), speed: 300, pointA: [0, 5, 2.2], pointB: [0, 0, 0] }] };
    const other = planCollision(rules, station, ferry, swapped);
    expect(other.destroyB).toEqual(plan.destroyA);
    expect(other.destroyA).toEqual(plan.destroyB);
  });

  it("every number of the regimes is the rules'", () => {
    const soft: UniverseRules = { ...rules, contact: { ...cr, hypervelocitySpecificEnergy: 1 } };
    expect(planCollision(soft, ferry, station, impacts([{ a: 'sc-port', b: 'sc-core', speed: 300 }], 0, 300, true)).destroyB.length).toBe(station.parts.length);
    // The tolerance of a part without one of its own is the rules' default: the law reads it.
    const quad = ferry.parts[index(ferry, 'sc-quad-1')]!;
    const tol = crashToleranceOf(quad, rules);
    const lower: UniverseRules = { ...rules, contact: { ...cr, defaultCrashTolerance: 0.5 * tol } };
    const speed = atTol('a', 0.75 * tol);
    if (quad.def.crashTolerance === undefined && (quad.def.contactPoints ?? []).length === 0) {
      expect(planCollision(rules, ferry, station, impacts([{ a: 'sc-quad-1', b: 'sc-core', speed }])).destroyA).toEqual([]);
      expect(planCollision(lower, ferry, station, impacts([{ a: 'sc-quad-1', b: 'sc-core', speed }])).destroyA).toEqual([index(ferry, 'sc-quad-1')]);
    } else expect(crashToleranceOf(quad, lower)).toBe(tol);
  });
});

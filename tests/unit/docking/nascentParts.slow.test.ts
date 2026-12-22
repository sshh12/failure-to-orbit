/**
 * A NASCENT PAIR BORN OF AN UNDOCK IS LOOKED AT BY PAIRS OF PARTS (the review of 791e4a8d, finding 3; the lead's
 * decision of 2026-12-07, third and last form; `IslandImpl.pairGroups`, `PairPass.regime`). Two vessels that parted
 * from one were skipped whole by the pair pass until they had been 5 cm clear of each other - and nothing ended that
 * when they closed again first: a ferry that undocked with its engine burning flew through the station it left (face
 * gap -238 m, every part of both intact, no collision).
 *
 * THE RULE, BY HOW THE PAIR WAS BORN (`NascentOrigin`, in the island's bytes since codec version 3):
 *  - BORN OF A SEPARATION of one craft's own hardware or of a break (a decoupler, a fairing's jettison, a stage's
 *    drop, a joint that failed): SKIPPED WHOLE until the two are clear, as it always was. The separation hardware is
 *    not modelled as shapes: the pieces' shapes interpenetrate at the birth by design (the fairing's feet on the
 *    stage's face, a bell in its interstage), and the hardware's effect is the staging's impulses.
 *  - BORN OF AN UNDOCK: while the two are nascent a pair of their parts is no contact while it stands between apart and
 *    D inside each other (D = the rules' `nascentClearance`, 5 cm); a contact, held there, once deeper; no contact
 *    deeper than 2 D (born in each other), with the guard that a closing pair cannot cross the band in one step; a pair
 *    that opens faster than the tick's forces can turn it is not solved; a third body's blow puts the pair on the
 *    sub-stepped path, and a pair it reaches with nothing deeper than D is an ordinary pair from that tick.
 *
 * THE CASES OF THE RULE: the undock under main-engine thrust, both ways the reviewer flew it, beside the same flight
 * with the pair an ordinary one and with the pair skipped whole; two pieces born touching OF AN UNDOCK, one struck by a
 * third body at 10, 20 and 40 m/s toward the other; the nine stagings with and without the rule, one hash at every tick.
 *
 * THE KNOWN GAPS, NOT CURED IN THIS ROUND (the lead's word: review 2 judges them), each flown to show how far it goes:
 *  - PIECES OF ONE CRAFT PASS THROUGH EACH OTHER UNTIL THEY HAVE BEEN 5 CM CLEAR: the stage she left sent back at her
 *    at 1 m/s (the faces that mated, and the bell in its interstage); two covers born touching of a separation when a
 *    third body strikes one;
 *  - A NASCENT PAIR IS NOT INHERITED by a piece that later leaves its parent: the third stage, born with its bell
 *    118 mm inside the interstage the stack left 69 ticks before, is an ORDINARY pair with it.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { SimEvent } from '@/core/contracts/sim';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { createIsland, type Island, type NascentOrigin } from '@/sim/island';
import type { Vessel } from '@/sim/vessel';
import { collidersOf, walkPairs } from '@/sim/vessel/collide/colliders';
import { poseBetween } from '@/sim/vessel/collide/vessels';
import { partKeyOf } from '@/sim/vessel/ids';
import { controls, input, islandAt, loadLibrary, orbiter, PILOT, setup, TICK0, type Setup } from '../sim-island/helpers';
import { arm, meet, middle } from './dockScenes';
import { craft, FERRY, lowOrbit, STATION } from './scenes';
import { COVER_THICKNESS, debrisOf, EARTH_MU, LEO, shedPieces } from './wreckScenes';

let s: Setup;
let pieces: Vessel[];
/** The depth the parts of a nascent pair may stand in each other, m. */
let D: number;
beforeAll(async () => {
  s = setup(await loadLibrary());
  pieces = shedPieces(s);
  D = s.deps.rules.contact.nascentClearance;
});

/**
 * The least gap between the colliders of two members (negative: they overlap by that much); with `partA` and
 * `partB`, of those two parts only. Infinity beyond `limit`.
 */
function gapOf(island: Island, a: string, b: string, limit = 2, partA?: string, partB?: string): number {
  const va = island.member(a)!.vessel;
  const vb = island.member(b)!.vessel;
  const A = collidersOf(va);
  const B = collidersOf(vb);
  let least = Infinity;
  walkPairs(A, B, poseBetween(va, vb), limit, (h) => {
    const mine = partA === undefined || (va.parts[A.pieces[h.pieceA]!.part]!.instanceId === partA && vb.parts[B.pieces[h.pieceB]!.part]!.instanceId === partB);
    if (mine && h.dist < least) least = h.dist;
    return limit;
  });
  return least;
}

const switchOf = (island: Island, byParts: boolean): void => {
  (island as unknown as { nascentByParts: boolean }).nascentByParts = byParts;
};

type Undock = 'the ferry opens her throttle after the undock' | 'the assembly is under her thrust at the undock';
type Pair = 'nascent, by parts' | 'an ordinary pair' | 'nascent, skipped whole';

/** The ferry docks to the station, undocks by the command and burns her engine at the station for thirty seconds. */
function undockUnderThrust(mode: Undock, pair: Pair): { least: number; ports: number; beyond: number; end: number; solvedTicks: number; events: SimEvent[]; parts: number[]; spin: number } {
  const orbit = lowOrbit(s.defs, 'earth', 400e3);
  const island = islandAt(s, 'earth');
  switchOf(island, pair !== 'nascent, skipped whole');
  const station = craft(s.defs, STATION, 'station', orbit, v3.zero());
  const ferry = craft(s.defs, FERRY, 'visitor', orbit, { x: 0, y: 0, z: 40 });
  const pa = arm(station, 'sc-c-port-1');
  const pb = arm(ferry, 'sc-port');
  meet(station, pa, ferry, pb, middle(pa, pb));
  island.add(station);
  island.add(ferry, { pilot: PILOT, attended: true });
  let id: string | null = null;
  for (let i = 0; i < 40 * 120 && id === null; i++) for (const e of island.step().events) if (e.type === 'docked') id = e.vesselId;
  expect(id).not.toBeNull();
  const asm = island.member(id!)!.vessel;
  const port = partKeyOf(asm, asm.parts.findIndex((p) => p.instanceId === 'sc-port' && asm.crafts[p.craft]!.craftId === 'visitor'));
  const full = controls({ throttle: 1 });
  const events: SimEvent[] = [];
  if (mode === 'the assembly is under her thrust at the undock') {
    // (Her engine pushes the assembly: the ferry's nose is at the station, the thrust is along her nose.)
    for (let i = 0; i < 240; i++) {
      if (i % 4 === 0) island.applyInput(input(island.tick, { kind: 'controls', vesselId: id!, controls: full, sasHold: null }));
      for (const e of island.step().events) events.push(e);
    }
  }
  expect(island.applyInput(input(island.tick, { kind: 'command', vesselId: id!, command: { kind: 'undock', portId: port } })).outcome?.ok).toBe(true);
  expect(island.nascentPairs).toEqual([{ a: 'station', b: 'visitor', origin: 'undock' }]);
  if (pair === 'an ordinary pair') island.setNascent({ a: 'station', b: 'visitor' }, false);
  let least = Infinity;
  let ports = Infinity;
  let solvedTicks = 0;
  let beyond = 0;
  for (let i = 0; i < 30 * 120; i++) {
    if (i % 4 === 0) island.applyInput(input(island.tick, { kind: 'controls', vesselId: 'visitor', controls: full, sasHold: null }));
    const sub0 = island.counters.pairSubsteps;
    for (const e of island.step().events) events.push(e);
    if (island.counters.pairSubsteps > sub0) solvedTicks++;
    expect(island.member('station'), `tick +${i}`).not.toBeNull();
    expect(island.member('visitor'), `tick +${i}`).not.toBeNull();
    const gap = gapOf(island, 'station', 'visitor', 1);
    least = Math.min(least, gap);
    // (The ticks two of their parts stand deeper in each other than the depth a nascent pair is held at, and the slop.)
    if (gap < -(D + 0.02)) beyond++;
    // (The two ports, while the station's stands.)
    if (island.member('station')!.vessel.parts.some((p) => p.instanceId === 'sc-c-port-1')) ports = Math.min(ports, gapOf(island, 'station', 'visitor', 1, 'sc-c-port-1', 'sc-port'));
  }
  const st = island.member('station')!.vessel;
  return { least, ports, beyond, end: gapOf(island, 'station', 'visitor', 100), solvedTicks, events, parts: [st.parts.length, island.member('visitor')!.vessel.parts.length], spin: v3.len(st.w) };
}

describe('an undock under main-engine thrust: the ferry is stopped by the station it left', () => {
  for (const mode of ['the ferry opens her throttle after the undock', 'the assembly is under her thrust at the undock'] as const) {
    it(`${mode}: her port is held the stated depth inside the station's (an ordinary pair: at the surface); pushed off the station's centre she turns it and slides off as the ordinary pair does; she never goes through`, () => {
      const parts = undockUnderThrust(mode, 'nascent, by parts');
      const ordinary = undockUnderThrust(mode, 'an ordinary pair');
      const whole = undockUnderThrust(mode, 'nascent, skipped whole');
      const line = (x: ReturnType<typeof undockUnderThrust>): string => `the ports ${(x.ports * 1000).toFixed(1)} mm at the deepest, any two parts ${(x.least * 1000).toFixed(1)} mm; apart ${(x.end * 1000).toFixed(0)} mm at the end; on the sub-stepped path in ${x.solvedTicks} of 3600 ticks; the station turning at ${x.spin.toFixed(3)} rad/s; parts ${x.parts.join('/')}; events ${[...new Set(x.events.map((e) => e.type))].join(', ')}`;
      console.log(`${mode} (D = ${D * 1000} mm):\n  by parts:       ${line(parts)}\n  ordinary pair:  ${line(ordinary)}\n  skipped whole:  ${line(whole)}`);
      // THE FAULT, flown on the proof's switch: skipped whole, she goes through the station.
      expect(whole.least).toBeLessThan(-1);
      // HELD AT THE DEPTH: the ports never deeper than it by more than the slop and a sub-step's travel (the ordinary pair: at the surface).
      expect(parts.ports).toBeGreaterThan(-(D + 0.02));
      expect(parts.ports).toBeLessThan(-0.5 * D);
      expect(ordinary.least).toBeGreaterThan(-0.02);
      expect(parts.solvedTicks).toBeGreaterThan(200);
      // NOT THROUGH. A LIMIT, STATED (hand-off 15.4): as she slides off, her capsule slides along the turning station's core inside
      // the overlap a nascent pair is allowed, and goes deeper than the depth there (108.7 mm, and 420.3 mm when the assembly was
      // under her thrust; the ordinary pair 2.0 and 1.8): the normal of two pieces that stand that deep in each other is not the
      // direction in which they go deeper. She comes out again. HELD TO THE RULE, NOT TO HALF A METRE (review 2: the line
      // allowed 0.5 m for a 0.05 m rule): beyond the depth and its slop for a stated time of the 30 s in all (measured: 22 ticks
      // with her throttle opened after the undock, held at 30; 123 ticks, 1.03 s, with the assembly under her thrust, held at
      // 150), and never deeper than the stated limit of the flight (115 mm and 425 mm): a centimetre more is a red.
      console.log(`${mode}: beyond the depth and its slop for ${parts.beyond} ticks`);
      expect(parts.beyond).toBeLessThanOrEqual(mode === 'the ferry opens her throttle after the undock' ? 30 : 150);
      expect(parts.least).toBeGreaterThan(mode === 'the ferry opens her throttle after the undock' ? -0.115 : -0.425);
      // Pushed at a port that is not on the station's line of thrust, she turns the station and slides off it, as the ordinary pair does: both apart at the end.
      expect(parts.end).toBeGreaterThan(0);
      expect(ordinary.end).toBeGreaterThan(0);
      expect(parts.spin).toBeGreaterThan(0.3);
      // Damage by the crash law (request contact-docking-15): she arrives at the port at well under its 2.5 m/s. What either
      // flight loses as she slides off the turning station is the law's on ITS OWN PATH: the two flights part ways where the
      // ordinary pair, born a depth inside, is pushed out at the surface (until the law of the whole speed both lost the port
      // the station strikes her capsule with; since it, the nascent flight loses nothing and the ordinary pair, whose ports are
      // driven out of each other sliding, loses what meets the station over its tolerance - the parts each keeps are printed).
      // No joint breaks in the nascent flight.
      expect(parts.events.filter((e) => e.type === 'jointBroken')).toEqual([]);
    });
  }
});

describe('two pieces born touching, one struck by a third body toward the other', () => {
  /** Two apex covers face to face, a nascent pair born as `origin` says or an ordinary one; an escape tower comes up from below along their axis at `speed`. */
  function struck(speed: number, origin: NascentOrigin | null): { deepest: number; end: number; through: boolean; struck: number; hits: string } {
    const island = createIsland(s.deps, { id: 'i-1', tick: TICK0 - 5, bodyId: 'earth' });
    const cover = pieces[0]!;
    const tower = pieces.find((p) => p.id.endsWith('~les'))!;
    const lower = debrisOf(cover, 'wreck-a', v3.zero());
    const upper = debrisOf(cover, 'wreck-b', { x: 0, y: COVER_THICKNESS, z: 0 });
    // A tick and a half short of the lower cover at 10 m/s.
    const striker = debrisOf(tower, 'wreck-c', { x: 0, y: -12, z: 0 }, { x: 0, y: speed, z: 0 });
    island.add(lower);
    island.add(upper);
    if (origin !== null) island.setNascent({ a: lower.id, b: upper.id }, true, origin);
    island.add(striker);
    expect(gapOf(island, lower.id, upper.id)).toBeLessThan(0.002);
    const events: SimEvent[] = [];
    let deepest = Infinity;
    let first = -1;
    let through = false;
    for (let i = 0; i < 4 * 120; i++) {
      for (const e of island.step().events) {
        events.push(e);
        if (e.type === 'collision' && first < 0) first = i;
      }
      const a = island.member(lower.id);
      const b = island.member(upper.id);
      if (a === null || b === null) continue;
      deepest = Math.min(deepest, gapOf(island, lower.id, upper.id, 5));
      // (Along the covers' axis the lower one stays below the upper one.)
      if (a.vessel.r.y > b.vessel.r.y) through = true;
    }
    const both = island.member(lower.id) !== null && island.member(upper.id) !== null;
    const hits = events.filter((e): e is Extract<SimEvent, { type: 'collision' }> => e.type === 'collision' && e.vesselId < e.otherVesselId);
    return { deepest, end: both ? gapOf(island, lower.id, upper.id, 5) : NaN, through, struck: first, hits: `${hits.length} collisions, ${hits.flatMap((h) => h.partsDestroyed).length} parts destroyed` };
  }
  const line = (x: ReturnType<typeof struck>): string => `struck at +${x.struck}, deepest ${(x.deepest * 1000).toFixed(1)} mm, at the end ${(x.end * 1000).toFixed(1)} mm, through ${x.through}; ${x.hits}`;

  // (Review 2: these rows asserted their depths only when both covers stood; at 20 and 40 m/s the struck cover is destroyed and
  // the rows held nothing but that the tower struck. Each speed now says which it is, and holds it.)
  // (THE CRASH LAW, request contact-docking-15: the 3.8 t tower meets a 60 kg cover at nearly its whole speed, the cover the
  // other at what it is given; at 5 m/s the tower, pushing on, meets the sandwiched cover again and both are lost (6
  // collisions, flown): the rows that stand fly 3 m/s.)
  it('BORN OF AN UNDOCK: an escape tower at 3 m/s strikes the lower of two apex covers that lie face to face: both stand; it is held as an ordinary pair is, the depth deeper, and is pushed out again', () => {
    const n = struck(3, 'undock');
    const o = struck(3, null);
    console.log(`3 m/s: born of an undock ${line(n)}\n         ordinary ${line(o)}`);
    expect(n.struck).toBeGreaterThanOrEqual(0);
    expect(n.through).toBe(false);
    expect(o.through).toBe(false);
    // Both covers stand in both flights, to the end (NaN: a cover gone; Infinity: more than 5 m apart).
    expect(Number.isNaN(n.end) || Number.isNaN(o.end)).toBe(false);
    // Held: no deeper than the ordinary pair under the same blow, by more than the depth and the slop; and struck in, not only touching.
    expect(n.deepest).toBeGreaterThan(o.deepest - (D + 0.01));
    expect(o.deepest).toBeLessThan(-0.01);
    // And out again within four seconds: no deeper than the depth and the slop.
    expect(n.end).toBeGreaterThan(-(D + 0.005));
  });
  for (const speed of [20, 40]) {
    it(`BORN OF AN UNDOCK: an escape tower at ${speed} m/s destroys the lower of the two covers, as it destroys it when they are an ordinary pair: the same collisions, the same parts`, () => {
      const n = struck(speed, 'undock');
      const o = struck(speed, null);
      console.log(`${speed} m/s: born of an undock ${line(n)}\n         ordinary ${line(o)}`);
      expect(n.struck).toBeGreaterThanOrEqual(0);
      // The struck cover is gone in both flights (no end to measure), by the same blow.
      expect(Number.isNaN(n.end) && Number.isNaN(o.end)).toBe(true);
      expect(n.hits).toBe(o.hits);
      expect(n.hits).toMatch(/[1-9]\d* parts destroyed/);
    });
  }

  it('A KNOWN GAP, STATED: born of a separation (skipped whole until they are clear), the struck cover is driven into the other - how far it goes at 3 m/s', () => {
    const n = struck(3, 'separation');
    const o = struck(3, null);
    console.log(`3 m/s: born of a separation ${line(n)}\n         ordinary ${line(o)}`);
    expect(n.struck).toBeGreaterThanOrEqual(0);
    // The ordinary pair holds the blow; the separation's pair does not see it: the lower cover goes into the upper one,
    // deeper than the ordinary pair by more than the depth (the number is the line's; the hand-off states it).
    expect(o.through).toBe(false);
    expect(n.deepest).toBeLessThan(o.deepest - D);
  });
});

describe("the separations of one craft's hardware", () => {
  /**
   * The stack in orbit, staged (throttle closed) until its third stage has left the second's interstage. The nascent
   * pair is that parting's: born of a separation.
   */
  function staged(byParts: boolean): { island: Island; lower: string } {
    const island = islandAt(s, 'earth');
    switchOf(island, byParts);
    island.add(orbiter(s.defs, 'alpha', 2, EARTH_MU, LEO), { pilot: PILOT, attended: true });
    for (let press = 0; press < 9; press++) {
      island.applyInput(input(island.tick, { kind: 'controls', vesselId: 'alpha', controls: controls({ throttle: 0 }), sasHold: null }));
      island.applyInput(input(island.tick, { kind: 'command', vesselId: 'alpha', command: { kind: 'stage' } }));
      for (let i = 0; i < 70; i++) {
        island.step();
        const lower = island.members.map((m) => m.vessel.id).find((x) => x.endsWith('~interstage-2'));
        if (lower !== undefined) return { island, lower };
      }
    }
    throw new Error('the scene: the interstage never left');
  }

  it('the nine stagings of the stack in orbit (boosters, the tower, the fairing, four stages): with the rule and with every nascent pair skipped whole, one hash at every tick and the same pair sub-steps (BY CONSTRUCTION: every pair of them is born of a separation)', () => {
    const fly = (byParts: boolean): { hashes: string[]; substeps: number; members: number; origins: Set<string> } => {
      const island = islandAt(s, 'earth');
      switchOf(island, byParts);
      island.add(orbiter(s.defs, 'alpha', 2, EARTH_MU, LEO), { pilot: PILOT, attended: true });
      const hashes: string[] = [];
      const origins = new Set<string>();
      for (let press = 0; press < 9; press++) {
        island.applyInput(input(island.tick, { kind: 'command', vesselId: 'alpha', command: { kind: 'stage' } }));
        for (let i = 0; i < 70; i++) {
          island.step();
          hashes.push(island.hash());
          for (const p of island.nascentPairs) origins.add(p.origin);
        }
      }
      return { hashes, substeps: island.counters.pairSubsteps, members: island.members.length, origins };
    };
    const parts = fly(true);
    const whole = fly(false);
    const first = parts.hashes.findIndex((h, i) => h !== whole.hashes[i]);
    console.log(`the nine stagings: ${parts.members} members at the end; with the rule ${parts.substeps} pair sub-steps, skipped whole ${whole.substeps}; the first tick at which the two flights differ: ${first < 0 ? 'none' : `+${first}`}`);
    expect([...parts.origins]).toEqual(['separation']);
    expect(parts.members).toBe(11);
    expect(first).toBe(-1);
    expect(parts.substeps).toBe(whole.substeps);
  });

  it('A KNOWN GAP, STATED: the stage she left sent back at her at 1 m/s BY VALUE goes into her - the faces that mated, and the bell born inside its interstage - how far in fifty ticks', () => {
    const { island, lower } = staged(true);
    expect(island.nascentPairs).toContainEqual({ a: 'alpha', b: lower, origin: 'separation' });
    // BY VALUE: through the controls she cannot come back in time (her RCS reverses the separation's 0.47 m/s in
    // seconds, and her own timer drops the third stage from her 65 ticks after the parting).
    const a = island.member('alpha')!.vessel;
    const b = island.member(lower)!.vessel;
    b.v = v3.add(a.v, quat.rotate(a.q, { x: 0, y: 1, z: 0 }));
    const face = (): number => gapOf(island, 'alpha', lower, 20, 'm3', 'interstage-2');
    const bell = (): number => gapOf(island, 'alpha', lower, 20, 'vela-2v', 'interstage-2');
    const face0 = face();
    const bell0 = bell();
    let leastFace = face0;
    let leastBell = bell0;
    const events: SimEvent[] = [];
    for (let i = 0; i < 50; i++) {
      for (const e of island.step().events) events.push(e);
      expect(island.member('alpha')!.vessel.parts.some((p) => p.instanceId === 'vela-2v')).toBe(true);
      leastFace = Math.min(leastFace, face());
      leastBell = Math.min(leastBell, bell());
    }
    console.log(`the stage sent back at 1 m/s (born of a separation, skipped whole): the faces at the parting ${(face0 * 1000).toFixed(1)} mm, the bell ${(bell0 * 1000).toFixed(1)} mm; least gap of the faces ${(leastFace * 1000).toFixed(1)} mm, of the bell ${(leastBell * 1000).toFixed(1)} mm; events ${[...new Set(events.map((e) => e.type))].join(', ') || 'none'}`);
    // The faces go in, far past the depth an undock's pair is held at; nothing is destroyed or broken: the two pass into each other.
    expect(leastFace).toBeLessThan(-0.3);
    expect(events.filter((e) => e.type === 'partDestroyed' || e.type === 'jointBroken' || e.type === 'collision')).toEqual([]);
  });

  it('A KNOWN GAP, STATED: a nascent pair is not inherited - the third stage, dropped by her timer with its bell inside the interstage she left 69 ticks before, is an ORDINARY pair with it: pushed out by position over some twenty sub-stepped ticks, without an event, damage or a change of speed', () => {
    const { island, lower } = staged(true);
    const sub0 = island.counters.pairSubsteps;
    let third: string | null = null;
    let born = Infinity;
    let speed0 = NaN;
    const events: SimEvent[] = [];
    let solved = 0;
    for (let i = 0; i < 600; i++) {
      const had = new Set(island.members.map((m) => m.vessel.id));
      const before = island.counters.pairSubsteps;
      for (const e of island.step().events) events.push(e);
      if (island.counters.pairSubsteps > before) solved++;
      if (third === null) {
        for (const m of island.members) {
          if (had.has(m.vessel.id) || island.member(lower) === null) continue;
          const g = gapOf(island, m.vessel.id, lower, 5);
          if (g >= 0) continue;
          third = m.vessel.id;
          born = g;
          speed0 = v3.len(v3.sub(m.vessel.v, island.member(lower)!.vessel.v));
          // Not nascent with the interstage: an ordinary pair.
          expect(island.nascentPairs.some((p) => (p.a === third && p.b === lower) || (p.a === lower && p.b === third))).toBe(false);
        }
      }
    }
    expect(third).not.toBeNull();
    const speed = v3.len(v3.sub(island.member(third!)!.vessel.v, island.member(lower)!.vessel.v));
    console.log(`the third stage ${third}: born ${(born * 1000).toFixed(1)} mm inside the interstage; ${solved} ticks on the sub-stepped path (${island.counters.pairSubsteps - sub0} pair sub-steps); relative speed ${speed0.toFixed(4)} m/s at its birth, ${speed.toFixed(4)} m/s after 5 s; events ${[...new Set(events.map((e) => e.type))].join(', ')}`);
    expect(born).toBeLessThan(-0.1);
    expect(solved).toBeGreaterThan(0);
    expect(solved).toBeLessThan(40);
    expect(events.filter((e) => e.type === 'partDestroyed' || e.type === 'jointBroken' || e.type === 'collision')).toEqual([]);
    // The positional correction moves positions only: the speed between the two is what the separations gave it (the
    // slow fall-off after a second and a half is the orbit's, as in the flight with the pair made nascent).
    expect(Math.abs(speed - speed0)).toBeLessThan(0.05);
  });
});

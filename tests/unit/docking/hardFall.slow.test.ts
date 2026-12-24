/**
 * A CRAFT THAT FALLS HARD BREAKS (contact-docking builder 18; the lead's question after c4a1810e). THE LAW: A PART THAT MEETS
 * THE GROUND FASTER THAN ITS CRASH TOLERANCE IS DESTROYED OR BREAKS OFF, WHATEVER HAPPENED TO THE LEGS BEFORE IT; a collapsed
 * leg carries load, it does not shield what is above it from the speed it arrives at. And the sinking stays cured: no part of
 * any piece deeper than `BOUND` in the ground at any tick, and every flight ends with each member asleep on the ground or gone.
 *
 * THE FLIGHTS (hardFall.ts, a bare island, flat ground): the lander of qa-powered-descent as its scenario starts it, the same
 * lander at touchdown mass, and the capsule, dropped upright at rest onto the Moon from 3, 10, 30, 100, 225 and 1,000 m (the
 * craft's lowest point), and set down on the Earth at the same impact speeds; and the client's case's own start (the craft's
 * origin 30, 225 and 1,000 m up). The table of the run is written to the file `HARD_FALL_TABLE` names.
 */
import { writeFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { crashToleranceOf } from '@/sim/contact/damage';
import type { Vessel } from '@/sim/vessel';
import { loadLibrary, setup, type Setup } from '../sim-island/helpers';
import { craftOf, fall, HEIGHTS, massRange, meeting, meetingLine, stackOf, tableOf, tunedTo, type CraftKind, type Drop, type FallResult, type MeetingResult } from './hardFall';
import { shedPieces } from './wreckScenes';

/**
 * The contact's own tolerance (crushedGear.test.ts): a sub-step of travel before the first touch is judged, and the give of a
 * probe that holds - about v x 0.0475 s when one probe carries the craft alone (the vessel-scaled stiffness). 0.25 m for the
 * lander's parts; the capsule's heat shield holds up to its tolerance of 9 m/s on the one probe at its apex: 0.43 m.
 */
const BOUND = 0.25;
const BOUND_HEAT_SHIELD = 9 * 0.0475;

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadLibrary();
});

const tables = new Map<string, string>();
afterAll(() => {
  // `HARD_FALL_TABLE=<file>`: the table of every flight of the run, written there.
  const file = process.env['HARD_FALL_TABLE'];
  if (file) writeFileSync(file, `THE TABLE\n${[...tables.values()].join('\n')}\n`);
});

function flown(d: Drop): FallResult {
  const r = fall(defs, d);
  tables.set(r.label, tableOf(r));
  return r;
}

function lawHolds(r: FallResult): void {
  const line = tableOf(r);
  expect(r.touchdown, line).not.toBeNull();
  // Every part that met the ground faster than its tolerance is destroyed or broke off.
  expect(r.faults, line).toEqual([]);
  // The sinking stays cured.
  expect(r.deepest, line).toBeGreaterThan(-(r.deepestPart === 'capsule' ? BOUND_HEAT_SHIELD : BOUND));
  for (const e of r.end) expect(e.hold, `${e.id} neither asleep on the ground nor gone: ${line}`).toBe('asleep');
}

const CRAFTS: readonly CraftKind[] = ['scenario lander', 'touchdown lander', 'capsule'];

for (const body of ['moon', 'earth'] as const) {
  describe(`a craft that falls hard on the ${body === 'moon' ? "Moon's flat ground" : "Earth's flat ground at the Moon's impact speeds"}`, () => {
    for (const craft of CRAFTS) {
      for (const height of HEIGHTS) {
        it(`${craft}, ${height} m: every part that meets the ground over its tolerance is destroyed or breaks off; none sinks`, () => {
          lawHolds(flown({ body, craft, height }));
        });
      }
    }
  });
}

describe("the client's case (tests/unit/client/slots.test.ts: the scenario lander's origin at 30 m, at rest, 14 s)", () => {
  for (const height of [30, 225, 1000]) {
    it(`origin ${height} m`, () => {
      lawHolds(flown({ body: 'moon', craft: 'scenario lander', height, clientStart: true }));
    });
  }
});

/**
 * THE LAW ON ANY SURFACE: a part that is driven into the surface - on the level, on a slope, on water - faster
 * than its tolerance is destroyed or breaks off. Every flight goes on to rest or for 100 s (a craft on a steep slope may slide on
 * for good); on land nothing falls through (1 m: the depth's own bound is the flat drops'; on the sea a craft floats in it).
 */
function wholeLawHolds(r: FallResult): void {
  const line = tableOf(r);
  // (On the sea the `splash` is the buoyancy's: a craft destroyed at its first meeting with the water makes none.)
  expect(r.parts.some((p) => p.first !== null), line).toBe(true);
  expect(r.faults, line).toEqual([]);
  if (!r.drop.water) expect(r.deepest, line).toBeGreaterThan(-1);
}

const meet = (d: Omit<Drop, 'height'>): Drop => ({ height: 0, ...d });

describe("SIDEWAYS: a craft meets the Moon's flat ground at its equator (the ground turning under it, taken off) at 1 and 3 m/s down and 0 to 1,600 m/s across", () => {
  for (const craft of ['capsule', 'touchdown lander'] as const) {
    for (const sink of [1, 3]) {
      for (const lateral of [0, 1, 3, 6, 20, 1600]) {
        it(`${craft}, ${sink} m/s down, ${lateral} m/s across`, () => {
          wholeLawHolds(flown(meet({ body: 'moon', craft, sink, lateral, equator: true })));
        });
      }
    }
  }
});

describe('WHAT A SLIDE COSTS: drift alone breaks nothing a craft stands on; at orbital speed the ground takes what touches it', () => {
  const lost = (r: FallResult): string[] => r.parts.filter((p) => p.destroyed !== null).map((p) => p.part);
  it('a capsule put down at 1 m/s while it drifts at 20, over twice its tolerance, comes to rest whole; a lander does at 3', () => {
    for (const d of [{ craft: 'capsule', lateral: 20 }, { craft: 'touchdown lander', lateral: 3 }] as const) {
      const r = flown(meet({ body: 'moon', sink: 1, equator: true, ...d }));
      expect(lost(r), tableOf(r)).toEqual([]);
      expect(r.legEvents, tableOf(r)).toEqual([]);
      for (const e of r.end) expect(e.hold, tableOf(r)).toBe('asleep');
    }
  });
  it('a lander put down at 1 m/s while it flies at 1,600 loses its gear and its engine to the ground', () => {
    const r = flown(meet({ body: 'moon', craft: 'touchdown lander', sink: 1, lateral: 1600, equator: true }));
    expect(lost(r), tableOf(r)).toEqual(expect.arrayContaining(['landing-legs', 'lyra-d']));
  });
});

describe('SLOPES: a craft comes straight down onto a plane of 10, 30 and 45 degrees (the Moon, at the pole)', () => {
  for (const craft of ['capsule', 'touchdown lander'] as const) {
    for (const slopeDeg of [10, 30, 45]) {
      for (const sink of [2, 5]) {
        it(`${craft}, ${slopeDeg} deg, ${sink} m/s`, () => {
          wholeLawHolds(flown(meet({ body: 'moon', craft, sink, slopeDeg })));
        });
      }
    }
  }
});

describe("WATER: the capsule and the lander meet the Earth's sea (the capsule's water tolerance 12 m/s, the pads' 8)", () => {
  const drops: Omit<Drop, 'height'>[] = [
    ...[5, 10, 13].map((sink) => ({ body: 'earth' as const, craft: 'capsule' as const, sink, water: true })),
    ...[20, 100].map((lateral) => ({ body: 'earth' as const, craft: 'capsule' as const, sink: 3, lateral, water: true })),
    ...[3, 9].map((sink) => ({ body: 'earth' as const, craft: 'touchdown lander' as const, sink, water: true })),
  ];
  for (const d of drops) {
    it(`${d.craft}, ${d.sink} m/s down, ${d.lateral ?? 0} m/s across`, () => {
      wholeLawHolds(flown(meet(d)));
    });
  }
});

describe("A CRAFT AT REST ON A TURNING BODY: set down gently at the Earth's equator (the ground 465 m/s inertial) loses nothing", () => {
  for (const craft of ['capsule', 'touchdown lander'] as const) {
    it(craft, () => {
      const r = flown(meet({ body: 'earth', craft, sink: 0.3, equator: true }));
      const line = tableOf(r);
      wholeLawHolds(r);
      expect(r.parts.filter((p) => p.destroyed !== null).map((p) => p.part), line).toEqual([]);
      expect(r.legEvents, line).toEqual([]);
      for (const e of r.end) expect(e.hold, line).toBe('asleep');
    });
  }
});

describe('VESSEL AGAINST VESSEL: each meets the other at their closing speed x m_other / (m_own + m_other) - at mass ratios 1:1, 1:10 and 1:250, each way', () => {
  let s: Setup;
  /** One-part pieces first (the light one of a pair), then whole craft and stacks; each of them weighed from empty to full. */
  let lights: Vessel[];
  let heavies: Vessel[];
  const lines: string[] = [];
  beforeAll(() => {
    s = setup(defs);
    const pieces = shedPieces(s);
    lights = pieces.filter((p) => p.parts.length === 1);
    heavies = [...lights, ...pieces.filter((p) => p.parts.length > 1), craftOf(defs, 'capsule'), craftOf(defs, 'touchdown lander'), ...[2, 3, 4, 5].map((fired) => stackOf(defs, fired))];
  });
  afterAll(() => {
    const file = process.env['HARD_FALL_TABLE'];
    if (file) writeFileSync(`${file}.meetings`, `THE MEETINGS\n${lines.join('\n')}\n`);
  });
  /** A light piece and a heavy vessel whose masses, each tuned by its tanks, stand at exactly 1 : `ratio` (one-part lights first). */
  const pairAt = (ratio: number): { light: Vessel; heavy: Vessel } => {
    for (const l of lights) {
      for (const h of heavies) {
        const lr = massRange(l);
        const hr = massRange(h);
        const lo = Math.max(lr.min, hr.min / ratio);
        const hi = Math.min(lr.max, hr.max / ratio);
        if (lo > hi) continue;
        const m = lr.min === lr.max ? lr.min : (lo + hi) / 2;
        return { light: tunedTo(l, m), heavy: tunedTo(h, m * ratio) };
      }
    }
    throw new Error(`no two vessels of the library weigh 1:${ratio}`);
  };
  const tolsOf = (v: Vessel): number[] => v.parts.map((p) => crashToleranceOf(p, s.deps.rules));
  const judged = (r: MeetingResult): void => {
    const line = meetingLine(r);
    lines.push(line);
    expect(r.collision, line).not.toBeNull();
    // Each one: nothing lost when it meets the other under its lowest tolerance; a part at least when over its highest (a
    // one-part piece: destroyed exactly when it meets the other over its tolerance).
    for (const [side, dv] of [
      [r.light, r.dvLight],
      [r.heavy, r.dvHeavy],
    ] as const) {
      if (dv < side.tolLow) expect(side.left, line).toBe(side.parts);
      if (dv > side.tolHigh) expect(side.left, line).toBeLessThan(side.parts);
    }
  };
  for (const ratio of [1, 10, 250]) {
    it(`1:${ratio}, around the tolerance of each (0.9 and 1.1 of the closing speed that puts it there), each moving`, () => {
      const { light, heavy } = pairAt(ratio);
      expect(heavy.mp.mass / light.mp.mass).toBeCloseTo(ratio, 6);
      const m = light.mp.mass + heavy.mp.mass;
      const speeds = [0.9 * Math.min(...tolsOf(light)), 1.1 * Math.max(...tolsOf(light))].map((dv) => (dv * m) / heavy.mp.mass);
      // (Above the hypervelocity speed, 250 m/s of closing, nothing is solved and the regime's own rule adds to the law.)
      const heavyAt = [0.9 * Math.min(...tolsOf(heavy)), 1.1 * Math.max(...tolsOf(heavy))].map((dv) => (dv * m) / light.mp.mass);
      for (const v of heavyAt) if (v < 250) speeds.push(v);
      for (const v of speeds) for (const mover of ['light', 'heavy'] as const) judged(meeting(s, light, heavy, v, 0, mover));
    });
  }
  it('SIDEWAYS: a light piece meets a vessel 250 times its mass closing at 1 m/s and sliding along it at 8 m/s: it meets it at 1 m/s and nothing breaks', () => {
    const { light, heavy } = pairAt(250);
    const r = meeting(s, light, heavy, 1, 8, 'light');
    judged(r);
    expect(Math.max(...tolsOf(light))).toBeLessThan(7.9);
    expect([r.light.left, r.heavy.left], meetingLine(r)).toEqual([r.light.parts, r.heavy.parts]);
  });
});

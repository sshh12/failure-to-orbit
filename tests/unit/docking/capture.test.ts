/**
 * The capture envelope (work package contact-docking):
 * measured between the two port frames when the faces come within range; inside every limit the latches close
 * (soft capture); outside one the ports are colliders, both cool down and the event names the limit. For both
 * port types, 1 % inside and 1 % outside each of the six limits (the closing band at both ends).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { CaptureLimit, SimEvent } from '@/core/contracts/sim';
import { DEG } from '@/core/math/scalar';
import { pairEnvelope } from '@/sim/contact/capture';
import { vesselDistance } from '@/sim/vessel/collide/vessels';
import { loadLibrary, setup, type Setup } from '../sim-island/helpers';
import { dockScene, measureOf, middle, type Meeting } from './dockScenes';

let defs: DefLibrary;
let s: Setup;
beforeAll(async () => {
  defs = await loadLibrary();
  s = setup(defs);
});

type Lost = Extract<SimEvent, { type: 'captureLost' }>;
type Captured = Extract<SimEvent, { type: 'dockCapture' }>;

/** One edge of the envelope: the limit it belongs to, and the meeting that stands at `factor` times the limit. */
interface Edge {
  name: string;
  limit: CaptureLimit;
  at: (base: Meeting, e: ReturnType<typeof pairEnvelope>, factor: number) => Meeting;
  /** For the lower end of the closing band, "inside" is ABOVE the limit. */
  floor?: boolean;
}

const EDGES: Edge[] = [
  { name: 'lateral offset', limit: 'lateral', at: (b, e, f) => ({ ...b, lateral: f * e.maxLateral }) },
  { name: 'misalignment', limit: 'angle', at: (b, e, f) => ({ ...b, angleDeg: f * e.maxAngleDeg }) },
  { name: 'roll to the nearest step', limit: 'roll', at: (b, e, f) => ({ ...b, rollDeg: e.rollStepDeg + f * e.maxRollDeg }) },
  { name: 'closing speed, the ceiling', limit: 'closing', at: (b, e, f) => ({ ...b, closing: f * e.maxClosing }) },
  { name: 'closing speed, the floor', limit: 'closing', at: (b, e, f) => ({ ...b, closing: e.minClosing / f }), floor: true },
  { name: 'lateral speed', limit: 'lateralSpeed', at: (b, e, f) => ({ ...b, lateralSpeed: f * e.maxLateralSpeed }) },
  { name: 'relative rate', limit: 'rate', at: (b, e, f) => ({ ...b, rateDegPerS: f * e.maxRateDegPerS }) },
];

describe('the capture envelope, for both port types', () => {
  for (const type of ['c', 'h'] as const) {
    it(`type ${type.toUpperCase()}: the scene builder puts the two ports where it is told (the measure between the frames is the meeting stated)`, () => {
      const want: Meeting = { gap: 0.07, lateral: 0.11, angleDeg: 2.5, rollDeg: 93, closing: 0.06, lateralSpeed: 0.02, rateDegPerS: 0.1 };
      const sc = dockScene(s, type, () => want);
      const e = pairEnvelope(sc.pa.def, sc.pb.def);
      const m = measureOf(sc);
      // (The tilt about the roll reference moves nothing along it: the gap and the lateral offset are as stated.)
      expect(m.axial).toBeCloseTo(want.gap, 9);
      expect(m.lateral).toBeCloseTo(want.lateral, 9);
      expect(m.angle / DEG).toBeCloseTo(want.angleDeg, 9);
      const step = Math.round(want.rollDeg / e.rollStepDeg);
      expect(m.rollStep).toBe(step);
      // (The roll is read on the first port's face: a tilt of 2.5 deg of the second port's reference shows in it at the third decimal.)
      expect(m.roll / DEG).toBeCloseTo(want.rollDeg - step * e.rollStepDeg, 2);
      expect(m.closing).toBeCloseTo(want.closing, 9);
      expect(m.lateralSpeed).toBeCloseTo(want.lateralSpeed, 9);
      expect(m.rate / DEG).toBeCloseTo(want.rateDegPerS, 9);
    });

    for (const edge of EDGES) {
      it(`type ${type.toUpperCase()}, ${edge.name}: 1 % inside the latches close; 1 % outside they do not, the event names the limit, both ports cool down and the craft meet as colliders`, () => {
        // INSIDE.
        const inside = dockScene(s, type, (pa, pb) => edge.at(middle(pa, pb), pairEnvelope(pa.def, pb.def), 0.99));
        const first = inside.island.step();
        const captured = first.events.filter((x): x is Captured => x.type === 'dockCapture');
        expect(captured.map((x) => x.vesselId).sort()).toEqual([inside.a.id, inside.b.id].sort());
        expect(first.events.filter((x) => x.type === 'captureLost')).toEqual([]);
        expect(inside.pa.state.state).toBe('soft');
        expect(inside.pb.state.state).toBe('soft');
        expect(inside.pa.state.peer).toEqual({ vesselId: inside.b.id, partKey: captured.find((x) => x.vesselId === inside.b.id)!.partId });
        expect(inside.island.captures).toHaveLength(1);
        expect(inside.island.captures[0]!.state[0]).toBe(0);

        // OUTSIDE.
        const outside = dockScene(s, type, (pa, pb) => edge.at(middle(pa, pb), pairEnvelope(pa.def, pb.def), 1.01));
        const events: SimEvent[] = [];
        // (At the edge of the misalignment the rims of the two rings stand in each other already when the face centres
        // are 5 cm apart: 0.78 m x sin 6 deg = 8 cm for type C, 1.45 m x sin 5 deg = 13 cm for type H. The pass moves
        // such a pair apart; what is held here is that it never goes deeper than it began.)
        const began = Math.min(0, vesselDistance(outside.a, outside.b, 2)?.distance ?? 0);
        let closest = Infinity;
        for (let i = 0; i < 3 * 120; i++) {
          for (const x of outside.island.step().events) events.push(x);
          closest = Math.min(closest, vesselDistance(outside.a, outside.b, 2)?.distance ?? Infinity);
          if (i === 0) {
            expect(outside.pa.state.state).toBe('cooldown');
            expect(outside.pb.state.state).toBe('cooldown');
          }
        }
        const lost = events.filter((x): x is Lost => x.type === 'captureLost');
        // One event for each party, in the first step, naming the limit that was missed and no other.
        expect(lost.map((x) => [x.vesselId, x.reason, x.limit]).sort()).toEqual([[outside.a.id, 'envelope', edge.limit], [outside.b.id, 'envelope', edge.limit]].sort());
        expect(events.filter((x) => x.type === 'dockCapture')).toEqual([]);
        // The ports are ordinary colliders: the faces do not pass through each other, nothing breaks.
        expect(events.filter((x) => x.type === 'partDestroyed' || x.type === 'jointBroken')).toEqual([]);
        expect(closest).toBeGreaterThan(began - 0.005);
        expect(outside.island.members).toHaveLength(2);
      });
    }
  }
});

/**
 * Docking inside one island (docs/research/v2/fleet-docking.md 3.3 to 3.5; work package
 * contact-docking): the soft capture's compliant constraint, the hard dock as a merge at a tick, the undock
 * with the spring at the port point, momentum through all three, and the port state machine.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { SimEvent } from '@/core/contracts/sim';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { Island } from '@/sim/island';
import { momentumOf } from '@/sim/vessel/dock';
import { partKeyOf } from '@/sim/vessel/ids';
import { computeMassProps, type Vessel } from '@/sim/vessel';
import { controls, input, loadLibrary, loadLibraryOver, PILOT, setup, type Setup } from '../sim-island/helpers';
import { dockScene, measureOf, middle, type DockScene } from './dockScenes';
import { totals } from './scenes';

let defs: DefLibrary;
let s: Setup;
let far: Setup;
let star: string;
const AU = 149_597_870_700;
beforeAll(async () => {
  defs = await loadLibrary();
  s = setup(defs);
  const staged = await loadLibraryOver();
  far = setup(staged);
  star = Object.values(staged.bodies).find((b) => b.parent === null)!.id;
});

/** A scene 30 AU from the star (the island's frame is offsets from its reference orbit: nothing but the pair's own forces moves the two against each other). */
const at30AU = (type: 'c' | 'h', m: Parameters<typeof dockScene>[2]): DockScene => {
  const mu = far.defs.bodies[star]!.mu;
  return dockScene(far, type, m, { r: { x: 30 * AU, y: 0, z: 0 }, v: { x: 0, y: Math.sqrt(mu / (30 * AU)), z: 0 } }, star);
};

/** Part poses of a vessel by part key: the position and the three axes, in the vessel's own VES. */
const poses = (v: Vessel): Map<string, { pos: Vec3; x: Vec3; y: Vec3 }> => {
  const out = new Map<string, { pos: Vec3; x: Vec3; y: Vec3 }>();
  v.parts.forEach((p, i) => out.set(partKeyOf(v, i), { pos: v3.clone(p.pos), x: quat.rotate(p.rot, { x: 1, y: 0, z: 0 }), y: quat.rotate(p.rot, { x: 0, y: 1, z: 0 }) }));
  return out;
};

/** Step until an event of the type comes, at most `seconds`; returns the steps taken and every event. */
function until(island: Island, type: SimEvent['type'], seconds: number, each?: (i: number) => void): { steps: number; events: SimEvent[] } {
  const events: SimEvent[] = [];
  for (let i = 0; i < seconds * 120; i++) {
    const r = island.step();
    for (const e of r.events) events.push(e);
    each?.(i);
    if (r.events.some((e) => e.type === type)) return { steps: i + 1, events };
  }
  return { steps: -1, events };
}

describe('the latches let go', () => {
  it('a craft that thrusts away in soft capture holds the constraint at its clamp: after 0.5 s both are told `clamped`, both ports cool down, and they are ready again when the craft are a metre apart', () => {
    const sc = at30AU('c', middle);
    const { island, a, b } = sc;
    // The station has its pilot; its engine (60 kN along its own axis, across the side port's) drags the port away
    // from the ferry, which the latches of a type C port can pull along with 15 kN at most (it would take 20).
    island.applyInput(input(island.tick, { kind: 'seat', vesselId: a.id, aboard: true }));
    const first = island.step();
    expect(first.events.filter((e) => e.type === 'dockCapture')).toHaveLength(2);
    island.applyInput(input(island.tick, { kind: 'controls', vesselId: a.id, controls: controls({ throttle: 1 }), sasHold: null }));
    const run = until(island, 'captureLost', 10);
    const lost = run.events.filter((e): e is Extract<SimEvent, { type: 'captureLost' }> => e.type === 'captureLost');
    expect(lost.map((e) => [e.vesselId, e.reason]).sort()).toEqual([[a.id, 'clamped'], [b.id, 'clamped']].sort());
    // More than the clamp time (0.5 s = 60 ticks) at the clamp, and not much more: the engine comes up and the
    // constraint stretches to its clamp in the first half second or so.
    expect(run.steps).toBeGreaterThan(60);
    expect(run.steps).toBeLessThan(240);
    expect(sc.pa.state.state).toBe('cooldown');
    expect(sc.pb.state.state).toBe('cooldown');
    expect(island.members).toHaveLength(2);
    // It flies off; a metre away the cooldown is over and both ports are ready.
    for (let i = 0; i < 4 * 120; i++) island.step();
    expect(sc.pa.state.state).toBe('ready');
    expect(sc.pb.state.state).toBe('ready');
    expect(island.captures).toEqual([]);
  });
});

describe('soft capture, hard dock, undock', () => {
  for (const type of ['c', 'h'] as const) {
    it(`type ${type.toUpperCase()} at 30 AU: from the corner of the envelope the constraint brings the pair to the hard dock; the merge and the release keep momentum; the undock restores every part pose`, () => {
      // Off the axis, tilted, rolled off its step, sliding sideways and turning: three quarters of every limit at once.
      const sc = at30AU(type, (pa, pb) => {
        const e = { ...pa.def.capture };
        void pb;
        return { gap: 0.08, lateral: 0.75 * e.maxLateral, angleDeg: 0.6 * e.maxAngleDeg, rollDeg: e.rollStepDeg + 0.75 * e.maxRollDeg, closing: 0.75 * e.maxClosing, lateralSpeed: 0.75 * e.maxLateralSpeed, rateDegPerS: 0.75 * e.maxRateDegPerS };
      });
      const { island, a, b } = sc;
      const before = { a: poses(a), b: poses(b) };
      const idA = a.id;
      const idB = b.id;
      // THE SOFT CAPTURE: both stay separate bodies; the residuals fall; the relative speed at the dock is under the threshold.
      const speeds: number[] = [];
      // (The momentum of the start is read after the first step: the island's frame about the star is made there, and
      // the members' velocities are offsets from its reference orbit from then on.)
      let start = totals([a, b]);
      const run = until(island, 'docked', 70, (i) => {
        if (i === 0) start = totals([a, b]);
        if (island.members.length < 2) return;
        const m = measureOf(sc);
        speeds.push(Math.hypot(m.closing, m.lateralSpeed));
      });
      // The dwell: the 59 ticks before the tick of the dock (the 60th is the dock's own). The relative speed in it is
      // under the rule's threshold; its NOISE is what it jumps by from one tick to the next (the decay itself is smooth).
      const dwell = speeds.slice(-59);
      const atDock = dwell[dwell.length - 1]!;
      let noise = 0;
      for (let i = 1; i < dwell.length; i++) noise = Math.max(noise, Math.abs(dwell[i]! - dwell[i - 1]!));
      expect(run.steps, 'the hard dock within the soft capture\'s timeout').toBeGreaterThan(0);
      const captured = run.events.filter((e) => e.type === 'dockCapture');
      expect(captured).toHaveLength(2);
      expect(run.events.filter((e) => e.type === 'captureLost' || e.type === 'partDestroyed' || e.type === 'collision')).toEqual([]);
      const docked = run.events.find((e): e is Extract<SimEvent, { type: 'docked' }> => e.type === 'docked')!;
      // ONE VESSEL: the heavier is the base (equal mass: the lower id), the other is absorbed; an assembly id; a link; both ports hard.
      expect(island.members).toHaveLength(1);
      const merged = island.members[0]!.vessel;
      expect(docked.vesselId).toBe(merged.id);
      expect([idA, idB]).toContain(docked.absorbedVesselId);
      expect(merged.crafts.map((c) => c.craftId).sort()).toEqual([idA, idB].sort());
      expect(merged.links).toHaveLength(1);
      const ports = merged.parts.filter((p) => p.modules.some((x) => x.type === 'dockingPort' && x.state === 'hard'));
      expect(ports).toHaveLength(2);
      expect(island.captures).toEqual([]);
      // THE THRESHOLDS HELD FOR THE DWELL (0.5 s): every tick of it under 3 mm/s, and the noise far under 1 mm/s.
      expect(dwell).toHaveLength(59);
      expect(Math.max(...dwell)).toBeLessThan(0.003);
      expect(noise).toBeLessThan(0.001);
      // MOMENTUM THROUGH CAPTURE AND MERGE. Nothing but the pair's own forces acts 30 AU out (the frame's tide over a
      // minute is 1e-13 m/s): the pair's linear momentum and its angular momentum about its own centre of mass are the start's.
      const afterMerge = totals([merged]);
      const scaleP = start.momentum.mass * 0.1;
      const scaleL = Math.max(v3.len(start.momentum.angular), 1);
      const dP = v3.len(v3.sub(afterMerge.momentum.linear, start.momentum.linear));
      const dL = v3.len(v3.sub(afterMerge.momentum.angular, start.momentum.angular));
      // THE UNDOCK (the helm's command on the base's port): two vessels again, the spring equal and opposite at the port point.
      island.applyInput(input(island.tick, { kind: 'seat', vesselId: merged.id, aboard: true }));
      const receipt = island.applyInput(input(island.tick, { kind: 'command', vesselId: merged.id, command: { kind: 'undock', portId: docked.partId } }));
      expect(receipt.outcome).toMatchObject({ ok: true });
      const undocked = receipt.report!.events.find((e): e is Extract<SimEvent, { type: 'undocked' }> => e.type === 'undocked')!;
      expect(undocked.newVesselIds).toHaveLength(1);
      expect(island.members).toHaveLength(2);
      const pieces = island.members.map((m) => m.vessel);
      const afterRelease = totals(pieces);
      const dP2 = v3.len(v3.sub(afterRelease.momentum.linear, afterMerge.momentum.linear));
      const dL2 = v3.len(v3.sub(afterRelease.momentum.angular, afterMerge.momentum.angular));
      console.log(
        `type ${type.toUpperCase()} at 30 AU: hard dock ${(run.steps / 120).toFixed(2)} s after capture; relative speed at the dock ${(atDock * 1000).toFixed(3)} mm/s (threshold 3), its noise from tick to tick over the dwell ${(noise * 1000).toExponential(2)} mm/s; ` +
          `momentum through capture and merge: linear ${dP.toExponential(2)} kg m/s (${(dP / scaleP).toExponential(2)} of m x 0.1 m/s), angular ${dL.toExponential(2)} (${(dL / scaleL).toExponential(2)} relative); ` +
          `through the release: linear ${dP2.toExponential(2)} (${(dP2 / scaleP).toExponential(2)}), angular ${dL2.toExponential(2)} (${(dL2 / scaleL).toExponential(2)})`,
      );
      expect(dP / scaleP).toBeLessThan(1e-6);
      expect(dL / scaleL).toBeLessThan(1e-9);
      expect(dP2 / scaleP).toBeLessThan(1e-6);
      expect(dL2 / scaleL).toBeLessThan(1e-9);
      // PART POSES RESTORED to 1e-9 m: every part of each craft stands in its vessel's VES where it stood before the dock.
      let worst = 0;
      for (const v of pieces) {
        const was = v.crafts.some((c) => c.craftId === idA) ? before.a : before.b;
        const now = poses(v);
        expect(now.size).toBe(was.size);
        for (const [key, p] of now) {
          const q = was.get(key)!;
          worst = Math.max(worst, v3.dist(p.pos, q.pos), v3.dist(p.x, q.x), v3.dist(p.y, q.y));
        }
      }
      console.log(`type ${type.toUpperCase()}: part poses after dock and undock differ from before by at most ${worst.toExponential(2)} m`);
      expect(worst).toBeLessThan(1e-9);
      // Both ports cool down against each other, and the pieces are a nascent pair.
      const cooling = pieces.flatMap((v) => v.parts.flatMap((p) => p.modules.filter((x) => x.type === 'dockingPort' && x.state === 'cooldown')));
      expect(cooling).toHaveLength(2);
      expect(island.captures).toHaveLength(1);
      expect(island.captures[0]!.state[0]).toBe(1);
      expect(island.nascentPairs).toHaveLength(1);
      // They part at the spring's speed and do not capture each other again on the way out.
      const later: SimEvent[] = [];
      for (let i = 0; i < 12 * 120; i++) for (const e of island.step().events) later.push(e);
      expect(later.filter((e) => e.type === 'dockCapture' || e.type === 'captureLost' || e.type === 'collision')).toEqual([]);
      const apart = v3.len(v3.sub(momentumOf(pieces[1]!).comVelocity, momentumOf(pieces[0]!).comVelocity));
      const impulse = sc.pa.def.undockImpulse;
      computeMassProps(pieces[0]!);
      computeMassProps(pieces[1]!);
      // (dv = J / m on each side; the turn a spring off the line of the centres of mass gives is in the side-port case.)
      expect(apart).toBeGreaterThan(0.5 * (impulse / pieces[0]!.mp.mass + impulse / pieces[1]!.mp.mass));
      expect(apart).toBeLessThan(1.05 * (impulse / pieces[0]!.mp.mass + impulse / pieces[1]!.mp.mass));
      // The cooldown is over (10 s, or a metre apart): the ports are ready again.
      expect(island.captures).toEqual([]);
      void PILOT;
    });
  }
});

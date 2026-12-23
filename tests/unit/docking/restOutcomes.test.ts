/**
 * THE LAW OF A CONTACT'S OUTCOMES (the lead's condition of 2026-12-03; `contactOutcomes` of src/sim/island/outcomes.ts): a member in
 * contact is told whole only when it differs, beyond the reconciliation tolerances, from what a replica that
 * steps it alone since its last outcome holds. Two craft lying together in free fall for a minute: the
 * outcomes and their bytes, and the replica against the server at every control tick.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { v3 } from '@/core/math/vec3';
import { decodeIsland, type AppliedOp } from '@/sim/island';
import { DEFAULT_UNIVERSE_RULES } from '@/core/contracts/net';
import { contactTuning } from '@/sim/contact/tuning';
import type { Vessel } from '@/sim/vessel';
import { loadLibrary, setup, stepBoth, type Setup } from '../sim-island/helpers';
import { approach } from './scenes';

const { outcomeAngleTolerance: OUTCOME_ANGLE_TOLERANCE, outcomePositionTolerance: OUTCOME_POSITION_TOLERANCE, outcomeVelocityTolerance: OUTCOME_VELOCITY_TOLERANCE } = contactTuning(DEFAULT_UNIVERSE_RULES);

let defs: DefLibrary;
let s: Setup;
beforeAll(async () => {
  defs = await loadLibrary();
  s = setup(defs);
});

const turned = (a: Vessel, b: Vessel): number => 2 * Math.acos(Math.min(1, Math.abs(a.q.x * b.q.x + a.q.y * b.q.y + a.q.z * b.q.z + a.q.w * b.q.w)));

describe('a pair that rests against each other in free fall', () => {
  it('is told when a replica that steps each alone has left the tolerances, not at every control tick; the replica stays within them; a minute costs kilobytes', () => {
    // A ferry drifts into the station's wall at 5 cm/s (below the restitution speed: it stops against it) and lies there.
    const scene = approach(s, 0.05, 0.02);
    const server = scene.island;
    server.recordOps = true;
    const replica = decodeIsland(s.deps, server.encode(), { mode: 'predict' });
    const pending: AppliedOp[] = [];
    const SECONDS = 60;
    const perSecond: number[] = [];
    let outcomes = 0;
    let bytes = 0;
    let contactTicks = 0;
    let worst = { r: 0, v: 0, a: 0 };
    for (let sec = 0; sec < SECONDS; sec++) {
      let n = 0;
      for (let i = 0; i < 120; i++) {
        const sub = server.counters.pairSubsteps;
        const both = stepBoth(server, replica, pending);
        if (server.counters.pairSubsteps > sub) contactTicks++;
        for (const o of both.server.ops) {
          if (o.body.op !== 'outcome') continue;
          n++;
          bytes += o.body.member.length;
        }
        if (server.tick % 4 !== 0) continue;
        // What the replica holds at a control tick, after the operations of that tick: within the tolerances of the server's.
        for (const id of ['station', 'ferry']) {
          const a = server.member(id)!.vessel;
          const b = replica.member(id)!.vessel;
          worst = { r: Math.max(worst.r, v3.dist(a.r, b.r)), v: Math.max(worst.v, v3.dist(a.v, b.v)), a: Math.max(worst.a, turned(a, b)) };
        }
      }
      outcomes += n;
      perSecond.push(n);
    }
    console.log(`a ferry lying against the station in low orbit, ${SECONDS} s: ${outcomes} outcomes, ${bytes} B (${(bytes / SECONDS).toFixed(0)} B/s); per second ${perSecond.join(' ')}; in contact ${contactTicks} of ${SECONDS * 120} ticks; BEFORE the law: one per member per control tick in contact = ${(contactTicks / 4) * 2} outcomes; replica off by at most ${worst.r.toExponential(2)} m, ${worst.v.toExponential(2)} m/s, ${worst.a.toExponential(2)} rad`);
    // The pair lies together from the touch to the end: what the tide makes of 7 m between their centres, a few hundredths
    // of a newton, presses them.
    expect(contactTicks).toBeGreaterThan(SECONDS * 120 * 0.95);
    // Told at the touch, and then when that force has carried a craft that is stepped alone out of the tolerances, once in
    // several seconds; told at every control tick the two would be 60 outcomes a second, 165 kB/s.
    expect(outcomes).toBeLessThan(4 + (2 * SECONDS) / 6);
    expect(bytes / SECONDS).toBeLessThan(1000);
    // And the replica is never farther from the server at a control tick than the tolerances (and what four free ticks add to them).
    expect(worst.r).toBeLessThan(2 * OUTCOME_POSITION_TOLERANCE);
    expect(worst.v).toBeLessThan(2 * OUTCOME_VELOCITY_TOLERANCE);
    expect(worst.a).toBeLessThan(2 * OUTCOME_ANGLE_TOLERANCE);
  });
});

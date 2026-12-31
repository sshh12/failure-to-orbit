import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { LegModel, PlanState, PlanWorld } from '@/core/contracts/plan';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3Tuple } from '@/core/math/vec3';
import type { BodyInfo, BodySystem } from '@/sim/bodies';
import { makeOrbit, predictPatchesWithOrbits, propagate, stateOnPatches } from '@/sim/orbit';
import { apsidesOf, bodyOf, floorOf } from '../body';
import { leg, type LegDraft } from '../ladder/rung';
import { steer, turnRate } from '../laws/burn';
import { span } from '../say';

/** What it turns to while it coasts: an axis of the craft, and where that points. */
export interface Facing {
  axis: Vec3Tuple;
  dir: Vec3Tuple;
}

/** Pointed well enough and turning slowly enough to be left alone, rad and rad/s. */
const POINTED = 2 * DEG;
const STILL = 0.2 * DEG;
/** Whoever has not come to rest by then is left as it is, s; nor is a turn begun this short before the end. */
const SETTLE = 600;
/** Between two asks for the same thing, s. */
const AGAIN = 2;

/** Engines off until `until`, along whatever path that is. */
export function coastTo(s: PlanState, w: PlanWorld, until: number, facing: Facing | null = null): LegDraft {
  const body = bodyOf(w, s.body);
  const floor = body ? floorOf(body.def) : 0;
  const wait = span((until - s.tick) / TICKS_PER_SECOND);
  const frame = { kind: 'orbit', body: s.body } as const;
  return leg('coast', `Coasting, ${wait}`, `Coast for ${wait}`, {
    needs: ['power', 'attitude'],
    params: { until, facing },
    entry: { frame },
    exit: { frame, engines: 'off' },
    guards: body && apsidesOf(s, body).pe >= floor ? [{ id: 'low', of: 'periapsis', under: floor, for: 1, then: 'plan', say: 'The orbit dips too low.' }] : [],
    clock: { warp: true, until },
  });
}

/** Whether the path stays about this one body: it neither leaves it nor comes near one that goes round it. */
function staysAbout(s: PlanState, body: BodyInfo, system: BodySystem): boolean {
  const furthest = body.radius + apsidesOf(s, body).ap;
  if (furthest >= (body.soiRadius ?? Infinity)) return false;
  return body.childIds.every((id) => {
    const child = system.body(id);
    return furthest < v3.len(system.stateRelParent(id, s.tick / TICKS_PER_SECOND).r) * 0.8 - (child.soiRadius ?? 0);
  });
}

/** Where it is at `tick`, about whichever body holds it by then. */
function drifted(s: PlanState, w: PlanWorld, tick: number): Pick<PlanState, 'body' | 'r' | 'v'> {
  const system = w.system as BodySystem;
  const body = bodyOf(w, s.body)!;
  const [now, then] = [s.tick / TICKS_PER_SECOND, tick / TICKS_PER_SECOND];
  if (!staysAbout(s, body, system)) {
    const at = stateOnPatches(predictPatchesWithOrbits(system, { bodyId: s.body, r: s.r, v: s.v }, now, []).current, then);
    if (at !== null) return { body: at.bodyId, r: at.r, v: at.v };
  }
  return { body: s.body, ...propagate(makeOrbit(s.body, body.mu, s.r, s.v, now), then) };
}

export const coast: LegModel = {
  kind: 'coast',
  applies: (s) => (s.landed ? 'It stands on the ground.' : null),
  predict: (s, l, w) => {
    const { until, facing } = l.params as { until: number; facing: Facing | null };
    const at = drifted(s, w, until);
    const q = facing ? quat.fromTo(v3.fromTuple(facing.axis), v3.fromTuple(facing.dir)) : s.q;
    const after: PlanState = { ...s, ...at, tick: until, frame: { kind: 'orbit', body: at.body }, q, w: v3.zero(), stages: s.stages.map((x) => ({ ...x, lit: false })), alt: v3.len(at.r) - (bodyOf(w, at.body)?.radius ?? 0) };
    return { after, need: { dv: { mean: 0, sigma: 0 }, time: (until - s.tick) / TICKS_PER_SECOND, ignitions: 0, kg: {} } };
  },
  fly: (l) => {
    const { until, facing } = l.params as { until: number; facing: Facing | null };
    let begun: number | null = null;
    let asked = -Infinity;
    /** How its thrusters were last seen to stand as they should: whoever turns them over after that has their way. */
    let stood: boolean | null = null;
    return {
      step: ({ tick, state: s, caps }, out) => {
        begun ??= tick;
        Object.assign(out.channels, { throttle: 0, pitch: 0, yaw: 0, roll: 0, slideX: 0, slideY: 0, slideZ: 0 });
        if (tick >= until) return 'done';
        const dir = facing ? v3.fromTuple(facing.dir) : quat.rotate(s.q, v3.unitY());
        const { error, ...stick } = steer(s.q, s.w, facing ? v3.fromTuple(facing.axis) : v3.unitY(), dir, caps.space?.turn ?? [0, 0, 0], turnRate(caps));
        const still = (error < POINTED && v3.len(s.w) < STILL) || tick - begun > SETTLE * TICKS_PER_SECOND;
        if (!still) Object.assign(out.channels, stick);
        if (facing) out.aims = facing;
        if (s.configuration['rcs'] === !still) stood = !still;
        if (tick - asked < AGAIN * TICKS_PER_SECOND) return 'going';
        // (Thrusters only while it turns: the path must be the one that was reckoned.)
        if (stood !== !still) {
          out.acts.push({ action: 'rcs', arg: { kind: 'none' } });
          asked = tick;
        } else if (still) {
          out.time = { kind: 'jump', tick: until };
          asked = tick;
        }
        return 'going';
      },
    };
  },
};

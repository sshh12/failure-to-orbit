import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { Leg, LegEnd, LegModel, LegOutput, PlanState, PlanView, PlanWorld } from '@/core/contracts/plan';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3 } from '@/core/math/vec3';
import { type Pair, type Thrusters, atRest, before, berthOf, halfWidth, having, onLine, paceIn, portNamed, slide, thrustersOn, turnTo, watchPorts, weakest } from '../laws/approach';
import { NO_NEARER } from './close-in';

export interface Approaching {
  pair: Pair;
  /** m between the faces where it ends. */
  gap: number;
  by: Thrusters;
}

/** m/s at most, along the line and onto it; the last of the way in this many s. */
const FASTEST = 1;
const ACROSS = 0.5;
const LAST = 30;
const SLOWEST = 0.06;
/** It goes on only while it stands like this, rad. */
const STRAIGHT = 5 * DEG;
/** It is there: m from the end of the way, m beside it, m/s, rad. */
const THERE = 0.6;
const BESIDE = 0.25;
const SLOW = 0.05;
const TILTED = 2 * DEG;
/** Between two presses that arm the port, s. */
const AGAIN = 2;
const PATIENT = 3;
const SPARE = 300;

/** Where the faces of a pair are `gap` m apart, as a state at `tick`. Null: one of the ports is gone. */
export function standing(s: PlanState, pair: Pair, gap: number, tick: number, w: PlanWorld): PlanState | null {
  const target = w.craft(pair.port.craft, tick);
  const [own, port] = [portNamed(w.craft(pair.own.craft, tick), pair.own), portNamed(target, pair.port)];
  if (target === null || own === null || port === null) return null;
  const berth = berthOf(target, port, own, s.q);
  const at = before(berth, gap);
  const spin = quat.rotate(target.q, target.w);
  return { ...s, tick, r: v3.add(target.r, at), v: v3.add(target.v, v3.cross(spin, at)), q: berth.q, w: quat.rotateInv(berth.q, spin) };
}

/** Its own port open: what it is docked to it cannot ask. */
export function armed(pair: Pair): (view: PlanView, isArmed: boolean, out: LegOutput) => void {
  let asked = -Infinity;
  return ({ tick }, isArmed, out) => {
    if (isArmed || tick - asked < AGAIN * TICKS_PER_SECOND) return;
    out.acts.push({ action: 'armPort', arg: { kind: 'partNumber', key: pair.own, value: 1 } });
    asked = tick;
  };
}

export const approachAxis: LegModel = {
  kind: 'approach-axis',
  applies: (s, caps) => (s.landed ? 'It stands on the ground.' : weakest(s, caps) > 0 ? null : 'It has no thrusters to dock with.'),
  predict: (s, l, w) => {
    const { pair, gap, by } = l.params as unknown as Approaching;
    const target = w.craft(pair.port.craft, s.tick);
    const left = target ? Math.max(0, v3.dist(s.r, target.r) - gap) : 0;
    const time = left / FASTEST + LAST * Math.log(LAST) + 60;
    const after = standing(s, pair, gap, s.tick + Math.round(time * TICKS_PER_SECOND), w) ?? s;
    return having(after, by, 2.5 * FASTEST, time);
  },
  fly: (l) => new Approach(l),
};

class Approach {
  private readonly p: Approaching;
  private readonly ports: ReturnType<typeof watchPorts>;
  private readonly on = thrustersOn();
  private readonly arm: ReturnType<typeof armed>;
  private readonly patience: number;
  private begun: number | null = null;
  /** On the line and straight: it goes in. */
  private open = false;

  constructor({ params, need }: Leg) {
    this.p = params as unknown as Approaching;
    this.ports = watchPorts(this.p.pair);
    this.arm = armed(this.p.pair);
    this.patience = (PATIENT * need.time + SPARE) * TICKS_PER_SECOND;
  }

  step(view: PlanView, out: LegOutput): LegEnd {
    const { state: s, caps, tick } = view;
    this.begun ??= tick;
    atRest(out);
    const look = this.ports(view);
    if (look === null) return 'done';
    if (tick - this.begun > this.patience) return { no: NO_NEARER };
    this.on(view, out);
    this.arm(view, look.own.armed, out);
    const { gap, aside, v, tilt, spin } = look;
    const beside = v3.len(aside);
    const left = gap - this.p.gap;
    const wide = halfWidth(gap);
    this.open = this.open ? beside < 2 * wide && tilt < 2 * STRAIGHT : beside < wide && tilt < STRAIGHT;
    if (Math.abs(left) < THERE && beside < BESIDE && v3.len(v) < SLOW && tilt < TILTED && look.own.armed) return 'done';
    const a = weakest(s, caps) / 2;
    let closing = 0;
    if (left < 0) closing = -Math.min(0.3, Math.max(SLOWEST, 0.15 * -left));
    else if (this.open) closing = Math.min(FASTEST, Math.max(SLOWEST, paceIn(v3.len(spin), v3.len(look.at), 2 * a)), Math.max(SLOWEST, left / LAST), Math.sqrt(a * left) + SLOWEST);
    if (Math.abs(left) < THERE / 2) closing = 0;
    slide(s, caps, onLine(look, closing, ACROSS, a), out);
    turnTo(s, caps, look.berth.q, spin, out);
    return 'going';
  }
}

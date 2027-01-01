/**
 * THE AIR OF ROOMS. Air at one temperature goes through an opening at the speed of sound of the side it comes from:
 *
 *   dm/dt = 0.685 A p / 290        kg/s, A m^2, p Pa
 *   tau   = V / (0.685 A 290)      s, the time constant of a room of volume V at an opening A
 *
 * What is kept is a straight line between the two ends over the time these formulas give; picture and sound draw the curve between
 * the same ends. Something happens only when a door ends its way, a wall is holed, power comes or goes, or a line reaches its end.
 */
import type { Linear } from '@/core/contracts/assembly';
import { PRESSURE_STEP } from '@/core/form/air';
import { lineAt, type LineClock } from './linear';
import type { AirWays } from './reach';

/** Discharge coefficient, and m/s: with it p V = m C^2. */
const DISCHARGE = 0.685;
const C = 290;
/** Two rooms are one after so many time constants of the smaller. */
const TO_EQUAL = 4;
/** Pressures this near are equal, Pa. */
const EQUAL = 0.5;
/** Nothing is over sooner, s. */
const LEAST = 1;

/** Damage at which the wall of a part is holed, and the hole's area, m^2. */
export const HOLED = 0.6;
export const holeArea = (damage: number): number => (damage >= HOLED ? 0.01 * (damage - 0.5) : 0);

/** kg of air in a room, and s to empty 63 % of it through an opening. */
export const airMass = (pressure: number, volume: number): number => (pressure * volume) / (C * C);
export const airTime = (volume: number, area: number): number => volume / (DISCHARGE * area * C);

/** Seconds until a room is within a door's reach of the pressure it goes to: its door then opens. */
export const ventSeconds = (volume: number, area: number, from: number, to = 0): number => airTime(volume, area) * Math.max(1, Math.log(Math.abs(from - to) / PRESSURE_STEP));

/** A pump that puts a chamber's air back instead of throwing it out: kg/s, kW, and the share that is lost all the same. */
const PUMP = { rate: 0.13, kW: 6, loses: 0.1 };
export function pumpOut(volume: number, pressure: number): { seconds: number; kW: number; lost: number } {
  const mass = airMass(pressure, volume);
  return { seconds: (mass * (1 - PUMP.loses)) / PUMP.rate, kW: PUMP.kW, lost: mass * PUMP.loses };
}

/** What air there should be, and what there is outside, Pa. */
export interface AirWorld {
  nominal: number;
  outside: number;
}

/** Rooms that share their air. */
export interface AirPlan {
  /** Zones by index in the ways it was made of. */
  zones: number[];
  volume: number;
  /** m^2 into the open, and kg/s made. */
  out: number;
  supply: number;
  between: { a: number; b: number; area: number }[];
  /** Two plans of one name are the same rooms with the same openings. */
  name: string;
}

/** The sets of rooms with one air. `hole`: m^2 in the walls of a zone; `supply`: kg/s made in it. A room that holds no pressure is as good as outside. */
export function airPlans(ways: AirWays, hole: (zone: number) => number, supply: (zone: number) => number): AirPlan[] {
  const { rooms, zones } = ways;
  const lead = rooms.map((_, i) => i);
  const find = (i: number): number => {
    while (lead[i] !== i) i = lead[i] = lead[lead[i]!]!;
    return i;
  };
  const out = rooms.map((r, i) => (r.sealed ? hole(i) : 0));
  const inside: AirPlan['between'] = [];
  for (const { a, b, area } of ways.between) {
    if (rooms[a]!.sealed && rooms[b]!.sealed) {
      inside.push({ a, b, area });
      const [ra, rb] = [find(a), find(b)];
      if (ra < rb) lead[rb] = ra;
      else lead[ra] = rb;
    } else if (rooms[a]!.sealed) out[a]! += area;
    else if (rooms[b]!.sealed) out[b]! += area;
  }
  for (const o of ways.out) if (rooms[o.zone]!.sealed) out[o.zone]! += o.area;
  const plans = new Map<number, AirPlan>();
  rooms.forEach((r, i) => {
    if (!r.sealed) return;
    const plan = plans.get(find(i)) ?? { zones: [], volume: 0, out: 0, supply: 0, between: [], name: '' };
    plan.zones.push(i);
    plan.volume += r.volume;
    plan.out += out[i]!;
    plan.supply += supply(i);
    plan.name += `${zones[i]!.craft}/${zones[i]!.part}/${zones[i]!.zone} `;
    plans.set(find(i), plan);
  });
  for (const w of inside) plans.get(find(w.a))!.between.push(w);
  for (const p of plans.values()) p.name += `${p.out} ${p.supply} ${p.between.reduce((s, w) => s + w.area, 0)}`;
  return [...plans.values()];
}

/** Where the air of a set goes from the pressures `p` (by zone): one pressure for all of it, and in how many seconds. Null = it stays. */
export function course(plan: AirPlan, p: (zone: number) => number, world: AirWorld, volume: (zone: number) => number): { to: number; seconds: number } | null {
  let least = Infinity;
  let most = -Infinity;
  let sum = 0;
  for (const z of plan.zones) {
    const x = p(z);
    least = Math.min(least, x);
    most = Math.max(most, x);
    sum += x * volume(z);
  }
  const now = most === least || plan.volume === 0 ? most : sum / plan.volume;
  if (most - least > EQUAL) {
    const apart = plan.between.filter((w) => Math.abs(p(w.a) - p(w.b)) > EQUAL);
    return { to: now, seconds: Math.max(LEAST, ...apart.map((w) => TO_EQUAL * airTime(Math.min(volume(w.a), volume(w.b)), w.area))) };
  }
  if (plan.out > 0) {
    const to = Math.min(Math.max(world.nominal, world.outside), world.outside + (plan.supply * C) / (DISCHARGE * plan.out));
    return Math.abs(now - to) <= EQUAL ? null : { to, seconds: Math.max(LEAST, ventSeconds(plan.volume, plan.out, now, to)) };
  }
  if (plan.supply === 0 || now >= world.nominal - EQUAL) return null;
  return { to: world.nominal, seconds: Math.max(LEAST, airMass(world.nominal - now, plan.volume) / plan.supply) };
}

export interface AirRun {
  world: AirWorld;
  clock: LineClock;
  volume(zone: number): number;
  /** The sets as they are from `t` until the next of `events`. */
  plans(t: number): AirPlan[];
}

const value = (l: Linear, clock: LineClock, t: number): number => lineAt(l, clock, t);

/** Lay the lines of a set anew from the values its zones have at `t`. */
function lay(run: AirRun, plan: AirPlan, lines: Linear[], values: (zone: number) => number, t: number): void {
  const c = course(plan, values, run.world, run.volume);
  const at = run.clock.at(t);
  const from = plan.zones.map(values);
  plan.zones.forEach((z, k) => {
    lines[z] = { value: from[k]!, rate: c === null ? 0 : (c.to - from[k]!) / c.seconds, at };
  });
}

/** The lines after a change at `t` that turned the sets `before` into `after`; those that are the same stay on theirs. */
export function relayAir(run: AirRun, before: readonly AirPlan[], after: readonly AirPlan[], lines: readonly Linear[], t: number): Linear[] {
  const same = new Set(before.map((p) => p.name));
  const out = [...lines];
  for (const p of after) if (!same.has(p.name)) lay(run, p, out, (z) => value(lines[z]!, run.clock, t), t);
  return out;
}

/** The lines, by zone, at `to`. `events`: when something outside them changes, in order, each after `from` and not after `to`. */
export function advanceAir(run: AirRun, lines: readonly Linear[], events: readonly number[], from: number, to: number): Linear[] {
  const { clock } = run;
  let now = [...lines];
  let plans = run.plans(from);
  let k = 0;
  // A line's end follows from where it began, so it is the same whenever it is asked for.
  const endOf = (p: AirPlan): { t: number; to: number } => {
    const c = course(p, (z) => now[z]!.value, run.world, run.volume);
    return c === null ? { t: Infinity, to: 0 } : { t: clock.read(now[p.zones[0]!]!.at) + c.seconds * clock.perSecond, to: c.to };
  };
  for (;;) {
    const ends = plans.map(endOf);
    const t = Math.min(events[k] ?? Infinity, ...ends.map((e) => e.t));
    if (t > to || t === Infinity) return now;
    const at = Math.max(t, from);
    const done = new Map<number, number>();
    const ended = new Set<string>();
    plans.forEach((p, i) => {
      if (ends[i]!.t > t) return;
      ended.add(p.name);
      for (const z of p.zones) done.set(z, ends[i]!.to);
    });
    const was = new Set(plans.map((p) => p.name));
    if (events[k] === t) {
      k++;
      plans = run.plans(t);
    }
    const old = now;
    now = [...old];
    for (const p of plans) if (!was.has(p.name) || ended.has(p.name)) lay(run, p, now, (z) => done.get(z) ?? value(old[z]!, clock, at), at);
  }
}

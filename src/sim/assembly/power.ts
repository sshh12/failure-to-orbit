/**
 * ELECTRICITY: what is joined shares its generators, loads and batteries. Between two events the charge runs on a straight line:
 *
 *   stored(t) = stored + (generators - loads) t        kJ, between 0 and the batteries' capacity
 *
 * and the events are few: the sun rises or sets, the batteries are full or empty. When they are empty the loads go short in a fixed
 * order (`SHED`); what is still generated is all used, so an empty battery stays empty until there is more than everybody asks for.
 */
import type { PowerNet } from '@/core/contracts/assembly';
import type { LoadModuleDef } from '@/core/contracts/machines';
import { saturate } from '@/core/math/scalar';
import { lineAt, type LineClock } from './linear';
import { reach } from './reach';
import type { ReachInput } from './types';

export type LoadGroup = LoadModuleDef['shed'];
/** Which loads go short first. */
export const SHED: readonly LoadGroup[] = ['garden', 'work', 'comfort', 'locks', 'light'];
/** kJ in a kWh. */
export const KWH = 3600;

/** What hangs on one network. kW; `sun` in full light. */
export interface PowerPlan {
  /** Zones by index in `reach(input, 'power')`. */
  zones: number[];
  steady: number;
  sun: number;
  loads: Record<LoadGroup, number>;
  /** kJ, of the batteries that are switched on, and which these are. */
  capacity: number;
  batteries: { craft: string; part: string; capacity: number }[];
}

/** The networks that have anything electrical in them, by their first zone. */
export function powerPlans(input: ReachInput): PowerPlan[] {
  const { zones, group } = reach(input, 'power');
  const all = new Map<number, PowerPlan>();
  zones.forEach((_, i) => {
    const g = group[i]!;
    const plan = all.get(g) ?? { zones: [], steady: 0, sun: 0, loads: { garden: 0, work: 0, comfort: 0, locks: 0, light: 0 }, capacity: 0, batteries: [] };
    plan.zones.push(i);
    all.set(g, plan);
  });
  let i = 0;
  for (const v of input.assemblies) {
    for (const p of v.parts) {
      const plan = all.get(group[i]!)!;
      const craft = v.crafts[p.craft]!.craftId;
      p.def.modules.forEach((m, k) => {
        const s = p.modules[k]!;
        if (!('on' in s) || !s.on) return;
        if (m.type === 'generator') plan[m.source] += m.kW;
        else if (m.type === 'load') plan.loads[m.shed] += m.kW;
        else if (m.type === 'battery') {
          plan.capacity += m.kWh * KWH;
          plan.batteries.push({ craft, part: p.instanceId, capacity: m.kWh * KWH });
        }
      });
      while (i < zones.length && zones[i]!.part === p.instanceId && zones[i]!.craft === craft) i++;
    }
  }
  return [...all.values()].filter((n) => n.steady + n.sun + n.capacity + wanted(n) > 0);
}

/** kW all loads together ask for. */
export const wanted = (n: PowerPlan): number => SHED.reduce((sum, g) => sum + n.loads[g], 0);
/** kW generated in a share of the full light. */
export const generated = (n: PowerPlan, light: number): number => n.steady + n.sun * light;
/** Whether everything that is switched on gets what it asks for. */
export const powered = (n: PowerPlan, stored: number, light: number): boolean => stored > 0 || generated(n, light) >= wanted(n);

/** What each group of loads gets of what it asks for, 0..1. The last to be cut off runs on what is left: lights are dim before they are out. */
export function served(n: PowerPlan, stored: number, light: number): Record<LoadGroup, number> {
  const out = { garden: 1, work: 1, comfort: 1, locks: 1, light: 1 };
  let short = powered(n, stored, light) ? 0 : wanted(n) - generated(n, light);
  for (const g of SHED) {
    if (short <= 0) break;
    if (n.loads[g] > 0) out[g] = saturate(1 - short / n.loads[g]);
    short -= n.loads[g];
  }
  return out;
}

/** How much of the full light falls on the panels, and until when that holds (Infinity = for good). `t` on the clock of the network. */
export interface Light {
  share: number;
  until: number;
}
export type Daylight = (t: number) => Light;

/** The charge's rate from now on, kW. */
function rateOf(n: PowerPlan, stored: number, light: number): number {
  const rate = generated(n, light) - wanted(n);
  return (rate > 0 && stored >= n.capacity) || (rate < 0 && stored <= 0) ? 0 : rate;
}

/** A network whose charge is `stored` at `t`, on its line from there. */
export function powerFrom(n: PowerPlan, stored: number, light: Daylight, clock: LineClock, t: number): PowerNet {
  const value = Math.min(Math.max(stored, 0), n.capacity);
  return { zones: n.zones, capacity: n.capacity, stored: { value, rate: rateOf(n, value, light(t).share), at: clock.at(t) } };
}

/**
 * The network at `to`: on the line that began with the last event before it. `turned` hears of every event at which it began or
 * ceased to give everybody what they ask for. What hangs on it must have been the same since its line began.
 */
export function advancePower(n: PowerPlan, net: PowerNet, light: Daylight, clock: LineClock, to: number, turned?: (t: number, powered: boolean) => void): PowerNet {
  let now = net;
  for (;;) {
    const { value, rate, at } = now.stored;
    const t = clock.read(at);
    const day = light(t);
    const turn = rate > 0 ? t + ((n.capacity - value) / rate) * clock.perSecond : rate < 0 ? t + (value / -rate) * clock.perSecond : Infinity;
    const next = Math.min(turn, day.until);
    if (next > to) return now;
    const stored = turn <= day.until ? (rate > 0 ? n.capacity : 0) : lineAt(now.stored, clock, next, 0, n.capacity);
    const was = powered(n, value, day.share);
    now = powerFrom(n, stored, light, clock, next);
    const is = powered(n, stored, light(next).share);
    if (is !== was) turned?.(next, is);
  }
}

/** A day is searched in so many pieces, and so many days ahead. */
const CELLS = 24;
const DAYS_AHEAD = 64;

/**
 * Day and night on the ground: full light while the sun's middle stands over the horizon, none else (panels follow it). `height`:
 * anything that is positive while it does; `day`: about one day of the site, on the clock's scale. Sunrise and sunset are whole
 * numbers of the clock, and the same ones from wherever they are looked for.
 */
export function groundDaylight(height: (t: number) => number, day: number): Daylight {
  const cell = Math.max(1, Math.round(day / CELLS));
  const up = (k: number): boolean => height(k * cell) > 0;
  /** The instant in cell k at which day and night change, or null. */
  const change = (k: number): number | null => {
    const first = up(k);
    if (first === up(k + 1)) return null;
    let lo = k * cell;
    let hi = lo + cell;
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      if (height(mid) > 0 === first) lo = mid;
      else hi = mid;
    }
    return hi;
  };
  let last: Light & { from: number } = { share: 0, from: 0, until: 0 };
  return (t) => {
    if (t >= last.from && t < last.until) return last;
    let k = Math.floor(t / cell);
    const here = change(k);
    const share = up(here === null || t < here ? k : k + 1) ? 1 : 0;
    let until = here !== null && t < here ? here : null;
    // Where the sun stays up or down for months the search is broken off at a line all searches share.
    const line = (Math.floor(k / (CELLS * DAYS_AHEAD)) + 1) * CELLS * DAYS_AHEAD;
    while (until === null && ++k < line) until = change(k);
    last = { share, from: t, until: until ?? line * cell };
    return last;
  };
}
/** Light that is looked up once a day and holds from midnight to midnight; days are counted from a noon at 0. */
export function dailyDaylight(shareAt: (noon: number) => number, day: number): Daylight {
  let last = { k: NaN, light: { share: 0, until: 0 } };
  return (t) => {
    const k = Math.floor(t / day + 0.5);
    if (k !== last.k) last = { k, light: { share: shareAt(k * day), until: (k + 0.5) * day } };
    return last.light;
  };
}

/**
 * The share of a revolution a circular orbit of radius `r` about a body of radius `body` lies in the sun, `beta` rad between the
 * sun and the orbit's plane. Batteries last one shadow, so the mean over a revolution is what counts.
 */
export function sunlitShare(r: number, body: number, beta: number): number {
  const x = Math.sqrt(Math.max(0, r * r - body * body)) / (r * Math.cos(beta));
  return x >= 1 || !(x > 0) ? 1 : 1 - Math.acos(x) / Math.PI;
}

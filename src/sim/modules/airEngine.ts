/**
 * A jet or a shaft engine: it breathes, or runs on charge. A jet pushes the vessel; a shaft turns the `disc` of its part that names
 * it. What it gives now follows from how fast it turns and from the air alone, so a law can ask what another lever would give.
 */
import { clamp } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { partDir, partPoint } from '../vessel/geometry';
import { eventPartId } from '../vessel/ids';
import { fast, type KindOf, type ModuleContext, SAVED, type StateOf, type DefOf } from './kind';
import type { Vessel } from '../vessel/types';

declare module '../vessel/structure' {
  interface ModuleRefs {
    /** `dir`: where it pushes the vessel to, unit, VES; a shaft engine pushes by its disc. */
    airEngine: { def: AirEngineDef; state: State; dir: Vec3 };
  }
}

export type AirEngineDef = DefOf<'airEngine'>;
type State = StateOf<'airEngine'>;

/** The oxygen a flame is kept with, Pa: air of a tenth of the pressure at the sea, 16 km up. It is lit again in air a little thicker. */
const LEAST_OXYGEN = 2100;
const LIT_AGAIN = 1.15;
/** How fast it turns at idle, of its full speed. Under it the engine is only starting, or running down. */
export const IDLE_SPOOL = 0.3;
/** Its push is turned round only while it idles. */
const NEAR_IDLE = 0.04;
/** Nearer than this to where it is going it is there. */
const SETTLED = 1e-4;

/** The air an engine is asked in. */
export interface EngineAir {
  density: number;
  pressure: number;
  temperature: number;
  mach: number;
}

/** What the air must have for `def` to run at all: null when it has it, else a sentence for whoever asks for the engine. */
export function wantsAir(def: AirEngineDef, oxygen: number, lit: boolean): string | null {
  return def.needs === 'charge' || oxygen >= LEAST_OXYGEN * (lit ? 1 : LIT_AGAIN) ? null : 'Not enough oxygen in the air here to run the engine';
}

/** Why the switch `channel` starts no engine of a craft: a sentence for whoever threw it; null when it does, or is no engine's. */
export function engineRefuses(vessel: Vessel, craft: number, channel: string, oxygen: () => number): string | null {
  for (const p of vessel.parts) {
    if (p.craft !== craft) continue;
    for (const def of p.def.modules) {
      if (def.type !== 'airEngine' || def.bind?.['on']?.channel !== channel) continue;
      const why = wantsAir(def, oxygen(), false);
      if (why !== null) return why;
    }
  }
  return null;
}

/** The lever at which an engine turns at `n1`, 0..1. */
export const leverAt = (n1: number): number => clamp((n1 - IDLE_SPOOL) / (1 - IDLE_SPOOL), 0, 1);
export const spoolAt = (lever: number): number => IDLE_SPOOL + (1 - IDLE_SPOOL) * clamp(lever, 0, 1);

/** Of what is `idle`, `mil` and `max` at the three marks of the lever, what it is at this speed of the engine. */
function between(def: AirEngineDef, n1: number, idle: number, mil: number, max: number): number {
  if (n1 < IDLE_SPOOL) return (idle * n1) / IDLE_SPOOL;
  const lever = leverAt(n1);
  if (lever <= def.milAt) return idle + ((mil - idle) * lever) / def.milAt;
  return mil + ((max - mil) * (lever - def.milAt)) / (1 - def.milAt);
}

/** Above the throttle ratio an engine is held back by its heat: what is left of its push. */
const heated = (th0: number, TR: number, slope: number): number => (th0 > TR ? Math.max(0, 1 - (slope * (th0 - TR)) / th0) : 1);

/** N of a lit jet, not turned round. */
export function jetThrust(def: AirEngineDef, n1: number, air: EngineAir): number {
  if (!(air.pressure > 0)) return 0;
  const m2 = air.mach * air.mach;
  const th0 = (air.temperature / 288.15) * (1 + 0.2 * m2);
  const recovery = air.mach > 1 ? Math.max(0, 1 - 0.075 * (air.mach - 1) ** 1.35) : 1;
  const d0 = (air.pressure / 101325) * (1 + 0.2 * m2) ** 3.5 * recovery;
  return between(def, n1, def.idle * d0 * (1 - Math.min(0.9, air.mach)), def.mil * d0 * heated(th0, def.TR, 3.8), def.max * d0 * heated(th0, def.TR, 3.5));
}

/** W of a lit shaft engine. One that breathes is flat rated up to thin air; one on charge gives what it gives anywhere. */
export function shaftPower(def: AirEngineDef, n1: number, density: number): number {
  const thin = def.needs === 'charge' ? 1 : Math.min(1, density / 0.95) ** 0.8;
  return between(def, n1, def.idle * thin, def.mil * thin, def.max * thin);
}

const airHere: EngineAir = { density: 0, pressure: 0, temperature: 0, mach: 0 };
function airOf(c: ModuleContext): EngineAir {
  airHere.density = c.step.density;
  airHere.pressure = c.step.pressure;
  airHere.temperature = c.vessel.aero.temperature;
  airHere.mach = c.step.mach;
  return airHere;
}

interface Place {
  at: Vec3;
  dir: Vec3;
}

export const airEngine: KindOf<'airEngine', Place> = {
  type: 'airEngine',
  create: () => ({ type: 'airEngine', n1: 0, lit: false, turned: false }),
  fields: () => [fast('n1', 'f32', { quantum: 1 / 255 }), fast('lit', 'bool', SAVED), fast('turned', 'bool')],
  channels: (def) => {
    const id = def.id ?? 'airEngine';
    return [
      { name: `${id}.n1`, min: 0, max: 1, near: true },
      { name: `${id}.n2`, min: 0, max: 1 },
      { name: `${id}.thrust`, min: 0, max: 1 },
      { name: `${id}.reheat`, min: 0, max: 1 },
    ];
  },
  publish(def, state, out, at) {
    const push = state.lit ? between(def, state.n1, def.idle, def.mil, def.max) : 0;
    out[at] = state.n1;
    // (The core turns at over half its speed at idle and is at full speed long before the fan.)
    out[at + 1] = Math.min(1, state.n1 < IDLE_SPOOL ? (0.6 * state.n1) / IDLE_SPOOL : 0.6 + (0.4 * leverAt(state.n1)) / def.milAt);
    out[at + 2] = Math.min(1, push / def.mil);
    out[at + 3] = def.max > def.mil ? Math.max(0, (push - def.mil) / (def.max - def.mil)) : 0;
  },
  fit(s, { p, def, state }) {
    const dir = v3.normalize(partDir(p, def.dir ?? [0, 1, 0]));
    s.fitted.airEngine.push({ def, state, dir });
    return { at: partPoint(p, def.at ?? [0, 0, 0]), dir };
  },
  update(c, def, state: State) {
    const on = c.input('on') > 0.5;
    const lever = c.input('throttle');
    const runs = on && wantsAir(def, c.step.oxygen, state.lit) === null && (def.fuel === undefined || c.amount(def.fuel) > 0);
    if (runs !== state.lit) {
      state.lit = runs;
      const what = { ut: c.step.ut, vesselId: c.vessel.id, partId: eventPartId(c.vessel, c.part) };
      // (Switched off, it stops; anything else that puts it out is a flame-out.)
      c.emit(runs ? { type: 'engineIgnition', ...what } : { type: 'engineShutdown', ...what, flameout: on });
    }
    const back = lever < 0 && def.reverse !== undefined;
    let to = runs ? spoolAt(back ? -lever : lever) : 0;
    if (back !== state.turned) {
      if (state.n1 < IDLE_SPOOL + NEAR_IDLE) state.turned = back;
      else if (runs) to = IDLE_SPOOL;
    }
    const next = to + (state.n1 - to) * Math.exp(-c.dt / def.tau);
    state.n1 = Math.fround(Math.abs(next - to) < SETTLED ? to : next);
  },
  phases: ['control'],
  forces(c, def, state, _phase, out) {
    if (!state.lit) return;
    const air = airOf(c);
    const jet = def.cycle === 'jet';
    const given = jet ? jetThrust(def, state.n1, air) : shaftPower(def, state.n1, air.density);
    if (def.fuel !== undefined) out.drain(def.fuel, def.sfc * given);
    if (jet) out.force(c.fit.at, v3.scale(c.fit.dir, state.turned ? -def.reverse! * given : given));
  },
  // (Also while it runs down: what turns is heard and seen turning.)
  busy: { words: 'runs its engine', now: (_def, state) => state.lit || state.n1 > 0 },
};

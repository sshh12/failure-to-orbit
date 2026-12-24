/**
 * Hand-over states of a climb, and what became of them. A launcher flies from its pad by the ascent pilot; at some moment
 * something happens to it (the engines are cut, nobody steers, the stick is thrown over, a stage goes too early, engines
 * fail); then a fresh pilot, who knows nothing of what was before, is given the ship. Every state is a function of the
 * vehicle, its class and a number.
 */
import { NEUTRAL_CONTROLS, type ControlInputs, type Pilot, type PlayerCommands } from '@/core/contracts/controls';
import type { DefLibrary } from '@/core/contracts/defs';
import type { SimSnapshot } from '@/core/contracts/sim';
import { runHeadless } from '@/pilot/runner';
import { createAscentPilot } from '@/pilot/generic/ascent';
import { createLocalSession } from '@/session';
import { analyzeVehicle } from '@/sim/vessel/analyze';
import { fliesFromPad } from '@/universe/kinds';
import { fleetTerrain } from '../fleet/flights';

export const STATE_CLASSES = ['pad', 'climb', 'offPath', 'cut', 'falling', 'handsOff', 'thrown', 'tumbling', 'stageLost', 'engineOut'] as const;
export type StateClass = (typeof STATE_CLASSES)[number];

export interface HandOver {
  vehicle: string;
  kind: StateClass;
  n: number;
}

export type Outcome = 'orbit' | 'saved' | 'explained' | 'lost';

export interface Flown {
  state: HandOver;
  outcome: Outcome;
  /** The state as it was handed over. */
  at: { met: number; altitude: number; speed: number; climb: number; q: number; aoa: number; spin: number; stage: number; periapsis: number };
  /** The ship had already come apart when it was handed over, or before. */
  broken: boolean;
  said: string;
  periapsis: number;
  apoapsis: number;
  deltaV: number;
  seconds: number;
  damage: string[];
}

/** The ascent pilot as the game gives a ship to it. */
export function ascentPilots(defs: DefLibrary, vehicle: string): () => Pilot {
  const caps = analyzeVehicle(defs, defs.vehicles[vehicle]!);
  const air = Object.fromEntries(Object.values(defs.bodies).flatMap((b) => (b.atmosphere ? [[b.id, b.atmosphere.simTop]] : [])));
  return () => createAscentPilot(caps, { air });
}

/** How flights ended, a letter each: orbit, saved, explained, lost; a dash for a ship that had come apart before the hand-over. */
export type Ends = string;

/** A ship that had come apart before the hand-over is no measure of the climb. */
export const letterOf = (f: Flown): string => (f.broken ? '-' : { orbit: 'O', saved: 'S', explained: 'E', lost: 'L' }[f.outcome]);

export const countOf = (ends: Ends, letter: string): number => ends.split(letter).length - 1;

/** The scenario that stands the vehicle on a pad. */
export function padScenario(defs: DefLibrary, vehicle: string): string {
  return defs.scenarios[`fleet-${vehicle}`] ? `fleet-${vehicle}` : Object.values(defs.scenarios).find((s) => s.vehicle === vehicle && s.start.kind === 'pad')!.id;
}

function random(seed: number): () => number {
  let a = (Math.imul(seed, 2654435761) ^ 0x9e3779b9) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hash(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return h >>> 0;
}

/** What happens to the ship before it is handed over: from `at` seconds after the start for `lasts` seconds. */
interface Trouble {
  at: number;
  lasts: number;
  /** The pilot before flies on through it. */
  flown: boolean;
  controls?: (t: number, flown: ControlInputs) => Partial<ControlInputs>;
  begin?: (c: PlayerCommands, kill: (share: number) => void) => void;
}

function troubleOf(kind: StateClass, r: () => number): Trouble {
  const between = (a: number, b: number): number => a + (b - a) * r();
  const side = (): number => (r() < 0.5 ? -1 : 1);
  const at = between(12, 560);
  switch (kind) {
    case 'pad':
      return { at: 0, lasts: 0, flown: true };
    case 'climb':
      return { at, lasts: 0, flown: true };
    case 'offPath': {
      // A sloppy hand: the nose is held off where it should be, first one way.
      const [pitch, yaw] = [between(0.02, 0.08) * side(), between(0, 0.05) * side()];
      const from = between(15, 300);
      return { at: from, lasts: between(10, 60), flown: true, controls: (_t, c) => ({ pitch: c.pitch + pitch, yaw: c.yaw + yaw, throttle: c.throttle * 0.9 }) };
    }
    case 'cut':
      return { at, lasts: between(3, 45), flown: false, controls: () => ({ throttle: 0 }) };
    case 'falling':
      return { at, lasts: between(45, 150), flown: false, controls: () => ({ throttle: 0 }) };
    case 'handsOff':
      return { at, lasts: between(5, 60), flown: false, controls: () => ({ throttle: 1 }) };
    case 'thrown': {
      const [pitch, yaw, held] = [side() * between(0.3, 1), side() * between(0, 1), between(0.5, 3)];
      return { at, lasts: held + between(0, 6), flown: false, controls: (t) => ({ throttle: 1, ...(t < held ? { pitch, yaw } : {}) }) };
    }
    case 'tumbling': {
      const [pitch, yaw, roll, held] = [side(), side() * r(), side() * r(), between(4, 20)];
      return { at, lasts: held, flown: false, begin: (c) => void c.setSasEnabled(false), controls: () => ({ throttle: r() < 0.5 ? 1 : 0, pitch, yaw, roll }) };
    }
    case 'stageLost':
      return { at, lasts: between(1, 12), flown: false, begin: (c) => void c.stage(), controls: () => ({ throttle: 1 }) };
    case 'engineOut': {
      const share = between(0.05, 0.6);
      return { at, lasts: 0.1, flown: true, begin: (_c, kill) => kill(share) };
    }
  }
}

export async function fly(defs: DefLibrary, state: HandOver, make: () => Pilot, watch?: (s: SimSnapshot, pilot: Pilot, handed: boolean) => void): Promise<Flown> {
  const r = random(hash(`${state.vehicle}|${state.kind}|${state.n}`));
  const trouble = troubleOf(state.kind, r);
  const session = createLocalSession(defs, padScenario(defs, state.vehicle), { terrain: fleetTerrain(defs) });
  const first = make();
  let second: Pilot | null = null;
  let start: number | null = null;
  let begun = false;
  let broken = false;
  let at: Flown['at'] | null = null;
  const damage: string[] = [];
  /** That share of the engines that are lit, at least one, is dead from now on. */
  const kill = (share: number): void => {
    const vessel = session.island.member(session.peek().activeVesselId!)!.vessel;
    const engines = vessel.parts.flatMap((p) => p.modules.flatMap((m, i) => (m.type === 'engine' && m.active && !('fixedBurn' in p.def.modules[i]! && p.def.modules[i]!.fixedBurn) ? [m] : [])));
    for (const m of engines.slice(0, engines.length === 1 ? 0 : Math.max(1, Math.round(share * engines.length)))) if (m.type === 'engine') [m.active, m.ignitionsLeft] = [false, 0];
  };
  const pilot: Pilot = {
    phase: '',
    done: false,
    failure: null,
    update(s, cmd, dt) {
      start ??= s.simUt;
      const t = s.simUt - start;
      const self = this as { done: boolean; failure: string | null };
      if (second === null && t >= trouble.at + trouble.lasts) {
        second = make();
        const v = s.vessels.find((x) => x.id === s.activeVesselId);
        const rd = s.readouts;
        at = { met: rd.met, altitude: rd.altitudeAsl, speed: rd.speedSurface, climb: rd.verticalSpeed, q: rd.dynamicPressure, aoa: rd.angleOfAttack, spin: v ? Math.hypot(v.w.x, v.w.y, v.w.z) : 0, stage: s.staging.nextStage, periapsis: rd.periapsisAltitude };
        broken = damage.length > 0;
      }
      if (second !== null) {
        const out = second.update(s, cmd, dt);
        self.done = second.done;
        self.failure = second.failure;
        return out;
      }
      if (t >= trouble.at && !begun) {
        begun = true;
        trouble.begin?.(cmd, kill);
      }
      const flown = t < trouble.at || trouble.flown ? first.update(s, cmd, dt) : { ...NEUTRAL_CONTROLS };
      return t < trouble.at || !trouble.controls ? flown : { ...flown, ...trouble.controls(t - trouble.at, flown) };
    },
  };
  const run = await runHeadless(session, pilot, {
    maxSimTime: 7000,
    record: false,
    onTick: (s) => {
      for (const e of s.events) if (e.type === 'jointBroken' || e.type === 'partDestroyed' || e.type === 'crewLost') damage.push(`${e.type}${'partId' in e ? ` ${String(e.partId)}` : ''}`);
      watch?.(s, second ?? first, second !== null);
    },
  });
  const s = session.peek();
  const v = s.vessels.find((x) => x.id === s.activeVesselId);
  const rd = s.readouts;
  const crewed = (defs.vehicles[state.vehicle]?.crew.length ?? 0) > 0;
  const down = v !== undefined && (v.situation === 'landed' || v.situation === 'splashed');
  const alive = s.mission.crewAlive && v !== undefined && v.controllable;
  const word = pilot.failure ?? run.failure ?? (pilot.done ? '' : run.reason);
  let outcome: Outcome = 'lost';
  if (pilot.done && alive && rd.periapsisAltitude > 150_000) outcome = 'orbit';
  else if (crewed && alive && down && pilot.failure !== null) outcome = 'saved';
  else if (pilot.failure !== null && alive && !down) outcome = 'explained';
  const result: Flown = {
    state,
    outcome,
    at: at ?? { met: rd.met, altitude: rd.altitudeAsl, speed: rd.speedSurface, climb: 0, q: 0, aoa: 0, spin: 0, stage: 0, periapsis: 0 },
    broken: broken || second === null,
    said: word,
    periapsis: rd.periapsisAltitude,
    apoapsis: rd.apoapsisAltitude,
    deltaV: rd.deltaVTotal,
    seconds: run.simTime,
    damage: damage.slice(0, 4),
  };
  session.dispose();
  return result;
}

/** Launcher by launcher and class by class, the ends of its states in their order: `rates.json`. */
export type Rates = Record<string, Record<StateClass, Ends>>;

/** What has an ascent to take over. */
export const launchers = (defs: DefLibrary): string[] => Object.keys(defs.vehicles).filter((id) => fliesFromPad(defs.vehicles[id]!.kind)).sort();
export const STATES_PER_CLASS = 20;

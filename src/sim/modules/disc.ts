/**
 * A propeller or a rotor: momentum theory with the losses of real blades. A governor turns the blades so that the shaft keeps its
 * revolutions; what its engine gives beyond that is thrust. (The shaft's own torque on the craft is left out with the swirl that
 * takes most of it back at wing and fin.)
 */
import { v3, type Vec3 } from '@/core/math/vec3';
import { partDir, partPoint } from '../vessel/geometry';
import type { PartRuntime } from '../vessel/types';
import { shaftPower } from './airEngine';
import { type DefOf, fast, type KindOf, SAVED, slow, type StateOf } from './kind';

type Def = DefOf<'disc'>;
type State = StateOf<'disc'>;

/** Power that blades set flat take from the shaft, over density, revolutions^3 and diameter^5. */
const FLAT_BLADES = 0.04;
/** Diameters flown in a revolution at which the wind alone turns blades set flat. */
const WIND_TURNS = 0.6;
/** Where the air is met on the mean, of the radius. */
const MEAN_RADIUS = 0.75;
/** Speed of sound the tips are told against, m/s. */
const SOUND = 340;
const TURN = 2 * Math.PI;

/** Thrust, N, and what it adds to the air behind the disc, m/s. */
export interface Pull {
  thrust: number;
  wash: number;
}

/** What `power` watts on the shaft give a disc that turns at `omega` rad/s and flies at `v` m/s along its axis. */
export function discPull(def: Def, power: number, omega: number, v: number, density: number, out: Pull): Pull {
  out.thrust = out.wash = 0;
  if (!(density > 0 && power > 0 && omega > 0)) return out;
  const along = Math.max(0, v);
  const area = Math.PI * def.radius ** 2;
  const half = along / 2;
  let thrust = Math.cbrt(2 * density * area * (def.fom * power) ** 2);
  for (let i = 0; i < 5; i++) {
    const r = Math.sqrt(half * half + thrust / (2 * density * area));
    thrust = Math.max(1, thrust - (thrust * (half + r) - def.eta * power) / (half + r + thrust / (4 * density * area * r)));
  }
  // Blades hold only so much air.
  thrust = Math.min(thrust, def.ctMax * density * (omega / TURN) ** 2 * (2 * def.radius) ** 4);
  out.thrust = thrust;
  out.wash = 2 * (Math.sqrt(half * half + thrust / (2 * density * area)) - half);
  return out;
}

/** The engine that turns a disc of a part: its place among the part's modules. */
const engineOf = (p: PartRuntime, def: Def): number => p.def.modules.findIndex((m) => m.type === 'airEngine' && (m.id ?? m.type) === def.driven);

/** What a disc of a part gives now at `v` m/s along its axis. `spool`: with its engine at that speed instead. */
export function pullOf(p: PartRuntime, def: Def, state: State, v: number, density: number, out: Pull, spool?: number): Pull {
  const i = engineOf(p, def);
  const [engine, s] = [p.def.modules[i], p.modules[i]];
  if (engine?.type !== 'airEngine' || s?.type !== 'airEngine' || !s.lit) return discPull(def, 0, 0, v, density, out);
  // (Another lever is asked for what comes of it: the shaft is at speed by then.)
  discPull(def, shaftPower(engine, spool ?? s.n1, density), spool === undefined ? state.omega : def.revs * TURN, v, density, out);
  if (spool === undefined && s.turned) {
    out.thrust *= -(engine.reverse ?? 0);
    out.wash = 0;
  }
  return out;
}

const pull: Pull = { thrust: 0, wash: 0 };

interface Place {
  at: Vec3;
  axis: Vec3;
}

export const disc: KindOf<'disc', Place> = {
  type: 'disc',
  create: () => ({ type: 'disc', omega: 0, azimuth: 0, pitch: 0 }),
  fields: () => [fast('omega', 'f32', { quantum: 0.1 }), slow('azimuth', 'f32', { quantum: 0.01, save: true }), fast('pitch', 'f32', { quantum: 1e-3 })],
  channels: (def) => {
    const id = def.id ?? 'disc';
    return [
      { name: `${id}.azimuth`, min: 0, max: 360 },
      { name: `${id}.rpm`, min: 0, max: def.revs * 60, near: true },
      { name: `${id}.tip`, min: 0, max: 1.5, near: true },
    ];
  },
  publish(def, state, out, at) {
    out[at] = (state.azimuth * 360) / TURN;
    out[at + 1] = (state.omega * 60) / TURN;
    out[at + 2] = (state.omega * def.radius) / SOUND;
  },
  fit: (_s, { p, def }) => ({ at: partPoint(p, def.at), axis: v3.normalize(partDir(p, def.axis)) }),
  update(c, def, state) {
    const i = engineOf(c.part, def);
    const [engine, s] = [c.part.def.modules[i], c.part.modules[i]];
    if (engine?.type !== 'airEngine' || s?.type !== 'airEngine') return;
    const { density, speed, hx, hy, hz } = c.step;
    const v = Math.max(0, speed * (hx * c.fit.axis.x + hy * c.fit.axis.y + hz * c.fit.axis.z));
    // Without its engine it is feathered and stands. With it the governor keeps the revolutions as soon as there is power for them.
    const free = s.lit ? Math.cbrt(shaftPower(engine, s.n1, density) / (FLAT_BLADES * Math.max(density, 1e-3) * (2 * def.radius) ** 5)) + v / (WIND_TURNS * 2 * def.radius) : 0;
    const to = TURN * Math.min(def.revs, free);
    const next = to + (state.omega - to) * Math.exp(-c.dt / engine.tau);
    state.omega = Math.fround(Math.abs(next - to) < 0.01 ? to : next);
    state.azimuth = Math.fround((state.azimuth + state.omega * c.dt) % TURN);
    const { wash } = pullOf(c.part, def, state, v, density, pull);
    const flat = Math.atan2(v + wash / 2, MEAN_RADIUS * def.radius * state.omega);
    state.pitch = Math.fround(state.omega > 0 ? (s.turned ? -flat : flat) : Math.PI / 2);
  },
  phases: ['control'],
  forces(c, def, state, _phase, out) {
    const { density, speed, hx, hy, hz } = c.step;
    const { at, axis } = c.fit;
    const { thrust } = pullOf(c.part, def, state, speed * (hx * axis.x + hy * axis.y + hz * axis.z), density, pull);
    if (thrust !== 0) out.force(at, v3.scale(axis, thrust));
  },
  busy: { words: 'turns its propeller', now: (_def, state) => state.omega > 0 },
};

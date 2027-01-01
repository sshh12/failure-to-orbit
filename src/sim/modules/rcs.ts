/**
 * Reaction control thrusters: a level per thruster from the torque command and the translation command, propellant from the
 * stage group's tanks. They join a torque axis only where the other actuators are weak (`Authority.useReserve`).
 */
import { G0 } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { partDir, partPoint } from '../vessel/geometry';
import { eventPartId } from '../vessel/ids';
import type { Structure } from '../vessel/structure';
import type { ModuleRuntimes, RcsDef, RcsState, Vessel } from '../vessel/types';
import { FINE_CONTROL_SCALE } from '../control/sas';
import { type Authority, type Effect, fast, inner, type KindOf, type ModuleStep, SAVED, type Wrench } from './kind';
import { stickTips } from './tip';

declare module '../vessel/types' {
  interface ModuleRuntimes {
    rcs: {
      type: 'rcs';
      /** Seconds until the next rcsPulse event may be emitted. */
      pulseCooldown: number;
      firing: boolean;
    };
  }
}

declare module '../vessel/structure' {
  interface ModuleRefs {
    rcs: {
      part: number;
      mod: number;
      def: RcsDef;
      state: RcsState;
      rt: ModuleRuntimes['rcs'];
      /** Thruster positions and unit FORCE directions (opposite to the exhaust) in VES, 3 numbers each. */
      pos: number[];
      force: number[];
      tanks: TankRef[];
      /** Torque per unit level about the CoM, 3 numbers per thruster (set each step). */
      arm: number[];
    };
  }
}

/** Thruster levels below this are suppressed (chatter and propellant waste). */
export const RCS_DEADBAND = 0.05;
/** What is asked of a thruster that is to push as little as it can: above the bound by more than rounding takes away. */
const LEAST_PUSH = 1.01 * RCS_DEADBAND;
const RCS_PULSE_EVENT_INTERVAL = 0.25;

function tankAmount(vessel: Vessel, tanks: { part: number; res: number }[]): number {
  let a = 0;
  for (let i = 0; i < tanks.length; i++) a += vessel.parts[tanks[i]!.part]!.resources[tanks[i]!.res]!;
  return a;
}

/** The largest torque of one thruster at full level about each axis, N m, of the thrusters that can fire in this step. */
const maxArm: [number, number, number] = [0, 0, 0];
/** The same for the way round in which the best placed thruster is the worse one. */
const weakArm: [number, number, number] = [0, 0, 0];
const forth = [0, 0, 0];
const back = [0, 0, 0];

/** The torque the thrusters can give both ways about each axis, N m: each at the level its place earns it. */
const torque = { x: 0, y: 0, z: 0 };
function thrusterTorque(vessel: Vessel, st: Structure): Vec3 {
  for (let k = 0; k < 3; k++) forth[k] = back[k] = 0;
  const com = vessel.mp.com;
  const pos = [0, 0, 0];
  const neg = [0, 0, 0];
  for (let i = 0; i < st.fitted.rcs.length; i++) {
    const r = st.fitted.rcs[i]!;
    if (!r.state.enabled || tankAmount(vessel, r.tanks) <= 0) continue;
    const n = r.def.thrusters.length;
    for (let t = 0; t < n; t++) {
      const o = t * 3;
      const T = r.def.thrusters[t]!.thrust;
      const lx = r.pos[o]! - com.x;
      const ly = r.pos[o + 1]! - com.y;
      const lz = r.pos[o + 2]! - com.z;
      const fx = r.force[o]! * T;
      const fy = r.force[o + 1]! * T;
      const fz = r.force[o + 2]! * T;
      const ax = ly * fz - lz * fy;
      const ay = lz * fx - lx * fz;
      const az = lx * fy - ly * fx;
      r.arm[o] = ax;
      r.arm[o + 1] = ay;
      r.arm[o + 2] = az;
      for (let k = 0; k < 3; k++) {
        const a = r.arm[o + k]!;
        if (a > forth[k]!) forth[k] = a;
        else if (-a > back[k]!) back[k] = -a;
      }
    }
  }
  for (let k = 0; k < 3; k++) {
    maxArm[k] = Math.max(forth[k]!, back[k]!);
    weakArm[k] = Math.min(forth[k]!, back[k]!);
  }
  for (let i = 0; i < st.fitted.rcs.length; i++) {
    const r = st.fitted.rcs[i]!;
    if (!r.state.enabled || tankAmount(vessel, r.tanks) <= 0) continue;
    const n = r.def.thrusters.length;
    for (let t = 0; t < n; t++) {
      for (let k = 0; k < 3; k++) {
        const a = r.arm[t * 3 + k]!;
        const m = maxArm[k]!;
        if (m <= 0) continue;
        if (a > 0) pos[k] = pos[k]! + (a * a) / m;
        else neg[k] = neg[k]! + (a * a) / m;
      }
    }
  }
  torque.x = Math.min(pos[0]!, neg[0]!);
  torque.y = Math.min(pos[1]!, neg[1]!);
  torque.z = Math.min(pos[2]!, neg[2]!);
  return torque;
}

/** What the thrusters give a full push along an axis of the vessel now: as much as they have both ways. */
export function thrusterEffect(vessel: Vessel, st: Structure, axis: 'x' | 'y' | 'z', out: Effect): boolean {
  if (vessel.hold !== null || !vessel.rcsEnabled) return false;
  const k = axis === 'x' ? 0 : axis === 'y' ? 1 : 2;
  const both = [0, 0];
  for (const r of st.fitted.rcs) {
    if (!r.state.enabled || tankAmount(vessel, r.tanks) <= 0) continue;
    r.def.thrusters.forEach(({ thrust }, t) => {
      const f = r.force[3 * t + k]!;
      both[f > 0 ? 0 : 1]! += f * f * thrust;
    });
  }
  out.force[axis] = Math.min(both[0]!, both[1]!) * (vessel.fineControl ? FINE_CONTROL_SCALE : 1);
  return out.force[axis] > 0;
}

function thrusterAuthority(vessel: Vessel, st: Structure, out: Authority): void {
  maxArm[0] = maxArm[1] = maxArm[2] = 0;
  if (vessel.hold !== null || !vessel.rcsEnabled) return;
  const t = thrusterTorque(vessel, st);
  out.reserve[0] += t.x;
  out.reserve[1] += t.y;
  out.reserve[2] += t.z;
  for (let k = 0; k < 3; k++) if (weakArm[k]! > 0) out.least[k] = Math.min(1, (LEAST_PUSH * maxArm[k]!) / weakArm[k]!);
}

function fireThrusters(vessel: Vessel, st: Structure, u: Vec3, translate: Vec3, authority: Authority, step: ModuleStep, out: Wrench): void {
  const { dt, ut, events } = step;
  const controllable = vessel.hold === null;
  const rx = authority.useReserve[0] && maxArm[0] > 0 ? u.x / maxArm[0] : 0;
  const ry = authority.useReserve[1] && maxArm[1] > 0 ? u.y / maxArm[1] : 0;
  const rz = authority.useReserve[2] && maxArm[2] > 0 ? u.z / maxArm[2] : 0;
  for (let i = 0; i < st.fitted.rcs.length; i++) {
    const r = st.fitted.rcs[i]!;
    const levels = r.state.levels;
    const n = r.def.thrusters.length;
    const amount = tankAmount(vessel, r.tanks);
    const live = controllable && vessel.rcsEnabled && r.state.enabled && amount > 0;
    if (r.rt.pulseCooldown > 0) r.rt.pulseCooldown -= dt;
    if (!live) {
      for (let t = 0; t < n; t++) levels[t] = 0;
      r.rt.firing = false;
      continue;
    }
    let flow = 0;
    let any = false;
    for (let t = 0; t < n; t++) {
      const o = t * 3;
      let level = r.arm[o]! * rx + r.arm[o + 1]! * ry + r.arm[o + 2]! * rz + (r.force[o]! * translate.x + r.force[o + 1]! * translate.y + r.force[o + 2]! * translate.z);
      if (level < RCS_DEADBAND) level = 0;
      else if (level > 1) level = 1;
      levels[t] = level;
      if (level > 0) {
        any = true;
        const T = level * r.def.thrusters[t]!.thrust;
        flow += T;
        out.fx += r.force[o]! * T;
        out.fy += r.force[o + 1]! * T;
        out.fz += r.force[o + 2]! * T;
        out.tx += level * r.arm[o]!;
        out.ty += level * r.arm[o + 1]!;
        out.tz += level * r.arm[o + 2]!;
        out.thrust += T;
      }
    }
    if (any) {
      // Propellant: drawn from the stage group's tanks in proportion to their content.
      const use = Math.min(amount, (flow / (r.def.isp * G0)) * dt);
      const frac = use / amount;
      for (let k = 0; k < r.tanks.length; k++) {
        const tk = r.tanks[k]!;
        const res = vessel.parts[tk.part]!.resources;
        res[tk.res] = res[tk.res]! * (1 - frac);
      }
      if (!r.rt.firing && r.rt.pulseCooldown <= 0) {
        events.push({ type: 'rcsPulse', ut, vesselId: vessel.id, partId: eventPartId(vessel, vessel.parts[r.part]!) });
        r.rt.pulseCooldown = RCS_PULSE_EVENT_INTERVAL;
      }
    }
    r.rt.firing = any;
  }
}

/** True when an RCS translation command would actually fire a thruster. */
export function rcsTranslationActive(vessel: Vessel, translate: Vec3): boolean {
  if (!vessel.rcsEnabled || vessel.hold?.kind === 'clamps' || vessel.hold?.kind === 'fixed') return false;
  if (translate.x === 0 && translate.y === 0 && translate.z === 0) return false;
  for (const p of vessel.parts) for (const m of p.modules) if (m.type === 'rcs' && m.enabled) return true;
  return false;
}

export const rcs: KindOf<'rcs'> = {
  type: 'rcs',
  create: (def) => ({ type: 'rcs', enabled: false, levels: def.thrusters.map(() => 0) }),
  createRuntime: () => ({ type: 'rcs', pulseCooldown: 0, firing: false }),
  fields: () => [
    fast('enabled', 'bool', SAVED),
    fast('levels', 'f64', { length: -1, quantum: 1 / 255 }),
    inner('pulseCooldown', 'f64'),
    inner('firing', 'bool'),
  ],
  fit(s, at, part) {
    const pos: number[] = [];
    const force: number[] = [];
    for (const t of at.def.thrusters) {
      const pp = partPoint(at.p, t.pos);
      const dd = v3.normalize(partDir(at.p, t.dir));
      pos.push(pp.x, pp.y, pp.z);
      force.push(-dd.x, -dd.y, -dd.z);
    }
    s.fitted.rcs.push({ part: at.part, mod: at.mod, def: at.def, state: at.state, rt: at.rt, pos, force, tanks: part.tanks(at.def.resource), arm: new Array<number>(pos.length).fill(0) });
  },
  actions: {
    enableRcs: {
      run(vessel, at) {
        for (const { state } of at) state.enabled = vessel.rcsEnabled = true;
      },
      live: ({ state }) => !state.enabled,
    },
  },
  turns: (vessel, state) => vessel.rcsEnabled && state.enabled,
  set: {
    authority: thrusterAuthority,
    actuate: fireThrusters,
    idle(_vessel, st) {
      for (const { rt } of st.fitted.rcs) if (rt.firing || rt.pulseCooldown > 0) return false;
      return true;
    },
    wakes: (vessel, st, controls) => rcsTranslationActive(vessel, controls.translate) || (vessel.rcsEnabled && stickTips(vessel, st, controls, thrusterTorque)),
    drives: {
      words: 'is firing its thrusters',
      asked: 'free',
      now: (vessel) => rcsTranslationActive(vessel, vessel.appliedControls.translate),
      answers: (vessel, controls) => rcsTranslationActive(vessel, controls.translate),
    },
  },
};

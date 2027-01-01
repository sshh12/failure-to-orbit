/**
 * Engines: shared throttle with a per-engine minimum, first-order spool lag, ignition / shutdown events and
 * ignition counts, thrust and Isp against ambient pressure, propellant draw from the engine's stage group with
 * flame-out, fixed-burn solid motors, gimbals as actuators and their servos.
 */
import type { ControlInputs } from '@/core/contracts/controls';
import { quat } from '@/core/math/quat';
import { DEG, G0 } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { partDir, partPoint } from '../vessel/geometry';
import { eventPartId } from '../vessel/ids';
import type { Structure, TankRef } from '../vessel/structure';
import { GIMBAL_MIN_THRUST_FRACTION, type EngineDef, type EngineState, type ModuleRuntimes, type StepContext, type Vessel } from '../vessel/types';
import { type Authority, type Effect, fast, type FittedOf, inner, type KindOf, type ModuleStep, SAVED, slow, type Wrench } from './kind';

declare module '../vessel/types' {
  interface ModuleRuntimes {
    engine: {
      type: 'engine';
      /** Burning (between the ignition and shutdown events). */
      lit: boolean;
      /** Fixed-burn motors: seconds of burn left once started (0 when spent). */
      burnLeft: number;
      started: boolean;
      /** Commanded gimbal deflection about the part X and Z axes, rad. */
      cmdX: number;
      cmdZ: number;
    };
  }
}

export interface EngineRef {
  part: number;
  mod: number;
  def: EngineDef;
  state: EngineState;
  rt: ModuleRuntimes['engine'];
  /** Nozzle positions and exhaust directions in VES, 3 numbers per nozzle. */
  nozzlePos: number[];
  nozzleDir: number[];
  /** Part X and Z axes in VES (gimbal axes). */
  axisX: Vec3;
  axisZ: Vec3;
  /** Tanks feeding each propellant (same flow group: the craft's stage group), parallel to def.propellants. */
  tanks: TankRef[][];
  mdotMax: number;
  gimbalRange: number;
  gimbalRate: number;
  /** Allocation weights of the two gimbal axes for the three VES torque axes (set each step). */
  wX: [number, number, number];
  wZ: [number, number, number];
}

declare module '../vessel/structure' {
  interface ModuleRefs {
    engine: EngineRef;
  }
}

export const IGNITION_THRESHOLD = 0.02;
export const SHUTDOWN_THRESHOLD = 0.01;
const SEA_LEVEL_PRESSURE = 101325;

/** Specific impulse at ambient pressure p (linear between the vacuum and sea-level values), s. */
export function ispAt(def: EngineDef, pressure: number): number {
  return def.ispVac - (def.ispVac - def.ispSL) * (pressure / SEA_LEVEL_PRESSURE);
}

/** Full-throttle thrust at ambient pressure p, N. */
export function thrustAt(def: EngineDef, pressure: number): number {
  return Math.max(0, (def.thrustVac / def.ispVac) * ispAt(def, pressure));
}

/**
 * An engine of which nothing but its thrust is told, `dt` seconds further on: what it burns for that at ambient pressure p, by the
 * law it is flown with (`pushEngines`), and how long it has run or been out.
 */
export function engineByThrust({ def, state: s, mdotMax }: EngineRef, pressure: number, dt: number): void {
  const full = thrustAt(def, pressure);
  s.ambientPressure = pressure;
  if (s.thrust > 0) {
    if (full > 0) s.throttleActual = Math.min(1, s.thrust / full);
    s.massFlow = s.throttleActual * mdotMax;
    s.ignitionAge += dt;
  } else {
    s.massFlow = 0;
    if (s.shutdownAge >= 0) s.shutdownAge += dt;
  }
}

/** Effective throttle of an engine for a lever position (sim-design 7.1). */
export function throttleTarget(def: EngineDef, lever: number): number {
  if (def.fixedBurn) return 1;
  if (!def.throttleable) return lever > 0 ? 1 : 0;
  return lever <= 0 ? 0 : def.minThrottle + (1 - def.minThrottle) * Math.min(1, lever);
}

/** What the lever has to give: the push of all engines that answer it, the share of it they cannot go under, and how long it takes to come. */
export function engineEffect(st: Structure, out: Effect): boolean {
  let most = 0;
  let least = 0;
  for (const { state: s, def, rt, nozzleDir } of st.fitted.engine) {
    if (!s.active || s.flameout || def.fixedBurn || (!rt.lit && s.ignitionsLeft !== null && s.ignitionsLeft <= 0)) continue;
    const full = thrustAt(def, s.ambientPressure);
    for (let n = 0; n < def.nozzles.length; n++) {
      out.force.x -= (full / def.nozzles.length) * nozzleDir[3 * n]!;
      out.force.y -= (full / def.nozzles.length) * nozzleDir[3 * n + 1]!;
      out.force.z -= (full / def.nozzles.length) * nozzleDir[3 * n + 2]!;
    }
    most += full;
    least += full * (def.throttleable ? def.minThrottle : 1);
    out.lag = Math.max(out.lag, def.spoolUp, def.spoolDown);
  }
  out.min = most > 0 ? least / most : 0;
  return most > 0;
}

/** Seconds of full-throttle burn the tanks of this engine allow (the scarcest propellant decides). */
function burnAvailable(vessel: Vessel, e: EngineRef): number {
  let t = Infinity;
  for (let k = 0; k < e.def.propellants.length; k++) {
    const tanks = e.tanks[k]!;
    let amount = 0;
    for (let i = 0; i < tanks.length; i++) amount += vessel.parts[tanks[i]!.part]!.resources[tanks[i]!.res]!;
    const need = e.mdotMax * e.def.propellants[k]!.ratio;
    if (need > 0) t = Math.min(t, amount / need);
  }
  return t;
}

/** Advance every engine by the step: spool, events, propellant, gimbal servo. Adds the thrust force (VES) and its torque about the CoM. */
function pushEngines(vessel: Vessel, st: Structure, step: ModuleStep, out: Wrench): void {
  const { lever, pressure, dt, ut, events } = step;
  const com = vessel.mp.com;
  const engines = st.fitted.engine;
  for (let i = 0; i < engines.length; i++) {
    const e = engines[i]!;
    const s = e.state;
    const rt = e.rt;
    const def = e.def;
    s.ambientPressure = pressure;
    if (rt.lit) s.ignitionAge += dt;
    else if (s.shutdownAge >= 0) s.shutdownAge += dt;

    // Target throttle.
    let target = 0;
    if (s.active && !s.flameout) {
      if (def.fixedBurn) target = rt.started && rt.burnLeft > 0 ? 1 : 0;
      else target = throttleTarget(def, lever);
      // An engine that is out of ignitions cannot relight.
      if (target > 0 && !rt.lit && s.ignitionsLeft !== null && s.ignitionsLeft <= 0) target = 0;
    }
    // Propellant check before lighting or continuing.
    if (target > 0 || s.throttleActual > 0) {
      if (burnAvailable(vessel, e) <= 0) {
        if (target > 0 || rt.lit) s.flameout = true;
        target = 0;
      }
    }
    if (target === 0 && s.throttleActual === 0 && !rt.lit) {
      s.thrust = 0;
      s.massFlow = 0;
      s.pressureRatio = 1e6;
      servo(e, dt);
      continue;
    }

    // Spool lag (exact first-order response).
    const tau = target > s.throttleActual ? def.spoolUp : def.spoolDown;
    const k = tau > 0 ? 1 - Math.exp(-dt / tau) : 1;
    let actual = s.throttleActual + (target - s.throttleActual) * k;
    if (s.flameout) actual = Math.min(actual, s.throttleActual);

    if (!rt.lit && actual > IGNITION_THRESHOLD) {
      rt.lit = true;
      s.ignitionAge = 0;
      s.shutdownAge = -1;
      if (s.ignitionsLeft !== null) s.ignitionsLeft -= 1;
      events.push({ type: 'engineIgnition', ut, vesselId: vessel.id, partId: eventPartId(vessel, vessel.parts[e.part]!) });
    }
    if (target === 0 && actual < SHUTDOWN_THRESHOLD) {
      actual = 0;
      if (rt.lit) {
        rt.lit = false;
        s.shutdownAge = 0;
        events.push({ type: 'engineShutdown', ut, vesselId: vessel.id, partId: eventPartId(vessel, vessel.parts[e.part]!), flameout: s.flameout });
      }
    }
    s.throttleActual = actual;

    // Propellant draw; a short tank ends the step's burn early.
    let mdot = actual * e.mdotMax;
    if (mdot > 0) {
      const avail = burnAvailable(vessel, e) * e.mdotMax;
      let used = mdot * dt;
      if (used >= avail) {
        used = avail;
        mdot = used / dt;
        s.flameout = true;
      }
      for (let p = 0; p < def.propellants.length; p++) {
        const need = used * def.propellants[p]!.ratio;
        const tanks = e.tanks[p]!;
        let amount = 0;
        for (let t = 0; t < tanks.length; t++) amount += vessel.parts[tanks[t]!.part]!.resources[tanks[t]!.res]!;
        if (amount <= 0) continue;
        const keep = Math.max(0, 1 - need / amount);
        for (let t = 0; t < tanks.length; t++) {
          const res = vessel.parts[tanks[t]!.part]!.resources;
          res[tanks[t]!.res] = res[tanks[t]!.res]! * keep;
        }
      }
      if (def.fixedBurn && rt.started) {
        rt.burnLeft -= dt;
        if (rt.burnLeft <= 0) {
          rt.burnLeft = 0;
          s.active = false;
        }
      }
    }
    const isp = ispAt(def, pressure);
    const thrust = Math.max(0, mdot * G0 * isp);
    s.massFlow = mdot;
    s.thrust = thrust;
    const pExit = (def.nozzles[0]?.exitPressure ?? 0) * actual;
    s.pressureRatio = pressure > 0 ? Math.min(1e6, pExit / pressure) : 1e6;

    servo(e, dt);

    if (thrust > 0) {
      const nN = def.nozzles.length;
      const per = thrust / nN;
      const gx = s.gimbal[0];
      const gz = s.gimbal[1];
      for (let n = 0; n < nN; n++) {
        const o = n * 3;
        let ex = e.nozzleDir[o]!;
        let ey = e.nozzleDir[o + 1]!;
        let ez = e.nozzleDir[o + 2]!;
        if (gx !== 0 || gz !== 0) {
          // Deflect the exhaust: e + gx (X x e) + gz (Z x e), renormalised (angles are a few degrees).
          const X = e.axisX;
          const Z = e.axisZ;
          const dx = gx * (X.y * ez - X.z * ey) + gz * (Z.y * ez - Z.z * ey);
          const dy = gx * (X.z * ex - X.x * ez) + gz * (Z.z * ex - Z.x * ez);
          const dz = gx * (X.x * ey - X.y * ex) + gz * (Z.x * ey - Z.y * ex);
          ex += dx;
          ey += dy;
          ez += dz;
          const l = 1 / Math.sqrt(ex * ex + ey * ey + ez * ez);
          ex *= l;
          ey *= l;
          ez *= l;
        }
        const fx = -per * ex;
        const fy = -per * ey;
        const fz = -per * ez;
        const lx = e.nozzlePos[o]! - com.x;
        const ly = e.nozzlePos[o + 1]! - com.y;
        const lz = e.nozzlePos[o + 2]! - com.z;
        out.fx += fx;
        out.fy += fy;
        out.fz += fz;
        out.tx += ly * fz - lz * fy;
        out.ty += lz * fx - lx * fz;
        out.tz += lx * fy - ly * fx;
      }
      out.thrust += thrust;
    }
  }
}

function servo(e: EngineRef, dt: number): void {
  if (e.gimbalRange <= 0) return;
  const g = e.state.gimbal;
  const step = e.gimbalRate * dt;
  const tx = e.rt.lit ? e.rt.cmdX : 0;
  const tz = e.rt.lit ? e.rt.cmdZ : 0;
  const dx = tx - g[0];
  const dz = tz - g[1];
  g[0] += dx > step ? step : dx < -step ? -step : dx;
  g[1] += dz > step ? step : dz < -step ? -step : dz;
}

/** True when an engine is producing thrust or about to (active with the lever up, or a motor mid-burn). */
export function anyEngineBurning(vessel: Vessel): boolean {
  for (const p of vessel.parts) {
    for (let m = 0; m < p.modules.length; m++) {
      const ms = p.modules[m]!;
      if (ms.type !== 'engine') continue;
      if (ms.throttleActual > 0) return true;
      const md = p.def.modules[m]!;
      const rt = p.rt[m]!;
      if (!ms.active || ms.flameout || md.type !== 'engine' || rt.type !== 'engine') continue;
      if (md.fixedBurn ? rt.started && rt.burnLeft > 0 : vessel.throttle > 0 && (ms.ignitionsLeft === null || ms.ignitionsLeft > 0 || rt.lit)) return true;
    }
  }
  return false;
}

/** An active engine that burns when its throttle is opened. */
function hasArmedEngine(vessel: Vessel): boolean {
  for (const p of vessel.parts) {
    for (let m = 0; m < p.modules.length; m++) {
      const ms = p.modules[m]!;
      const md = p.def.modules[m]!;
      if (ms.type === 'engine' && md.type === 'engine' && !md.fixedBurn && ms.active && !ms.flameout) return true;
    }
  }
  return false;
}

/** The torque of each engine's two gimbal axes at their full deflection (x, y, z each), engine by engine. */
const dofA: number[] = [];
/** The inverse of the torques' normal matrix, but for its determinant, row by row. */
const inverse = new Float64Array(9);

/** The torque of the gimbals: the share of its range each gimbal axis takes of a command, and what they sum to. */
function gimbalAuthority(vessel: Vessel, st: Structure, out: Authority): void {
  const { com, i: inertia } = vessel.mp;
  const controllable = vessel.hold === null;
  const engines = st.fitted.engine;
  dofA.length = 0;
  let xx = 0;
  let yy = 0;
  let zz = 0;
  let xy = 0;
  let xz = 0;
  let yz = 0;
  for (let i = 0; i < engines.length; i++) {
    const e = engines[i]!;
    if (e.rt.lit) {
      const each = -e.state.thrust / (e.nozzlePos.length / 3);
      for (let o = 0; o < e.nozzlePos.length; o += 3) {
        const lx = e.nozzlePos[o]! - com.x;
        const ly = e.nozzlePos[o + 1]! - com.y;
        const lz = e.nozzlePos[o + 2]! - com.z;
        out.push[0] += each * (ly * e.nozzleDir[o + 2]! - lz * e.nozzleDir[o + 1]!);
        out.push[1] += each * (lz * e.nozzleDir[o]! - lx * e.nozzleDir[o + 2]!);
        out.push[2] += each * (lx * e.nozzleDir[o + 1]! - ly * e.nozzleDir[o]!);
      }
    }
    const live = controllable && e.gimbalRange > 0 && e.rt.lit && e.state.thrust >= GIMBAL_MIN_THRUST_FRACTION * e.def.thrustVac;
    if (!live) {
      dofA.push(0, 0, 0, 0, 0, 0);
      continue;
    }
    out.swing = Math.max(out.swing, e.gimbalRange / e.gimbalRate);
    const F = e.state.thrust * Math.sin(e.gimbalRange);
    const lx = e.nozzlePos[0]! - com.x;
    const ly = e.nozzlePos[1]! - com.y;
    const lz = e.nozzlePos[2]! - com.z;
    const ex = e.nozzleDir[0]!;
    const ey = e.nozzleDir[1]!;
    const ez = e.nozzleDir[2]!;
    for (let k = 0; k < 2; k++) {
      const g = k === 0 ? e.axisX : e.axisZ;
      // dF = -F (g x e0)
      const fx = -F * (g.y * ez - g.z * ey);
      const fy = -F * (g.z * ex - g.x * ez);
      const fz = -F * (g.x * ey - g.y * ex);
      const x = ly * fz - lz * fy;
      const y = lz * fx - lx * fz;
      const z = lx * fy - ly * fx;
      dofA.push(x, y, z);
      xx += x * x;
      yy += y * y;
      zz += z * z;
      xy += x * y;
      xz += x * z;
      yz += y * z;
    }
  }
  if (!(xx + yy + zz > 0)) {
    for (let i = 0; i < engines.length; i++) {
      engines[i]!.wX.fill(0);
      engines[i]!.wZ.fill(0);
    }
    return;
  }
  // The weights of a command about one axis are the least deflections that turn the craft about that axis ALONE: the torques'
  // normal matrix, inverted. (Weights taken axis by axis let a roll command swing the nose of a craft with one engine.)
  // The millionth keeps it invertible where the engines have nothing to turn the craft by about one of the axes.
  const damp = 1e-6 * (xx + yy + zz);
  const dx = xx + damp;
  const dy = yy + damp;
  const dz = zz + damp;
  inverse[0] = dy * dz - yz * yz;
  inverse[1] = inverse[3] = xz * yz - xy * dz;
  inverse[2] = inverse[6] = xy * yz - xz * dy;
  inverse[4] = dx * dz - xz * xz;
  inverse[5] = inverse[7] = xy * xz - dx * yz;
  inverse[8] = dx * dy - xy * xy;
  for (let axis = 0; axis < 3; axis++) {
    const gx = inverse[axis * 3]!;
    const gy = inverse[axis * 3 + 1]!;
    const gz = inverse[axis * 3 + 2]!;
    let tx = xx * gx + xy * gy + xz * gz;
    let ty = xy * gx + yy * gy + yz * gz;
    let tz = xz * gx + yz * gy + zz * gz;
    const torque = axis === 0 ? tx : axis === 1 ? ty : tz;
    if (axis === 1) {
      // A roll is theirs where it rolls the craft faster than it swings the nose, which is heavier to turn.
      tx /= inertia[0];
      ty /= inertia[1];
      tz /= inertia[2];
    }
    // An axis they cannot turn without turning the craft more about the others is not theirs (the roll of a single engine).
    const own = axis === 0 ? tx : axis === 1 ? ty : tz;
    const theirs = 2 * own * own > tx * tx + ty * ty + tz * tz;
    let max = 0;
    for (let i = 0, o = 0; i < engines.length; i++, o += 6) {
      const e = engines[i]!;
      const wX = theirs ? dofA[o]! * gx + dofA[o + 1]! * gy + dofA[o + 2]! * gz : 0;
      const wZ = theirs ? dofA[o + 3]! * gx + dofA[o + 4]! * gy + dofA[o + 5]! * gz : 0;
      e.wX[axis] = wX;
      e.wZ[axis] = wZ;
      max = Math.max(max, Math.abs(wX), Math.abs(wZ));
    }
    if (!(max > 0)) continue;
    for (let i = 0; i < engines.length; i++) {
      engines[i]!.wX[axis]! /= max;
      engines[i]!.wZ[axis]! /= max;
    }
    out.main[axis]! += torque / max;
  }
}

function aimGimbals(st: Structure, u: Vec3): void {
  const engines = st.fitted.engine;
  for (let i = 0; i < engines.length; i++) {
    const e = engines[i]!;
    if (e.gimbalRange <= 0) continue;
    let cx = e.wX[0] * u.x + e.wX[1] * u.y + e.wX[2] * u.z;
    let cz = e.wZ[0] * u.x + e.wZ[1] * u.y + e.wZ[2] * u.z;
    cx = cx < -1 ? -1 : cx > 1 ? 1 : cx;
    cz = cz < -1 ? -1 : cz > 1 ? 1 : cz;
    e.rt.cmdX = cx * e.gimbalRange;
    e.rt.cmdZ = cz * e.gimbalRange;
  }
}

/** Whether an engine of a vessel asleep on the ground burns, or would by these levers. */
function enginesWake(_vessel: Vessel, st: Structure, controls: ControlInputs): boolean {
  const engines = st.fitted.engine;
  for (let i = 0; i < engines.length; i++) {
    const e = engines[i]!;
    if (e.rt.lit || e.state.throttleActual > 0) return true;
    if (e.state.active && !e.state.flameout && (e.def.fixedBurn ? e.rt.started && e.rt.burnLeft > 0 : controls.throttle > 0)) return true;
  }
  return false;
}

/** Arm the engines (they burn with the lever) and light the fixed burns among them. */
function ignite(at: readonly FittedOf<'engine'>[], ctx: StepContext): void {
  for (const { p, def, state, rt } of at) {
    if (def.fixedBurn) {
      if (rt.started) continue;
      rt.started = true;
      if (ctx.instant) {
        // Spent: remove the propellant the burn consumes from the part's own tanks.
        const burn = (def.thrustVac / (def.ispVac * 9.80665)) * def.fixedBurn.duration;
        rt.burnLeft = 0;
        for (const pr of def.propellants) {
          const k = (p.def.resources ?? []).findIndex((r) => r.resource === pr.resource);
          if (k >= 0) p.resources[k] = p.resources[k]! - Math.min(p.resources[k]!, burn * pr.ratio);
        }
        state.active = false;
        continue;
      }
    }
    state.active = true;
  }
}

export const engine: KindOf<'engine'> = {
  type: 'engine',
  create: (def) => ({
    type: 'engine',
    active: false,
    throttleActual: 0,
    thrust: 0,
    massFlow: 0,
    ambientPressure: 0,
    pressureRatio: 1e6,
    gimbal: [0, 0],
    ignitionAge: -1,
    shutdownAge: -1,
    ignitionsLeft: def.maxIgnitions,
    flameout: false,
  }),
  createRuntime: (def) => ({ type: 'engine', lit: false, burnLeft: def.fixedBurn?.duration ?? 0, started: false, cmdX: 0, cmdZ: 0 }),
  fields: () => [
    fast('active', 'bool', SAVED),
    fast('throttleActual', 'f64', { quantum: 1e-3 }),
    fast('thrust', 'f64', { quantum: 10 }),
    slow('massFlow', 'f64', { quantum: 0.01 }),
    slow('ambientPressure', 'f64', { quantum: 10 }),
    slow('pressureRatio', 'f64', { quantum: 0.01 }),
    fast('gimbal', 'f64', { length: 2, quantum: 1e-4 }),
    slow('ignitionAge', 'f64', { quantum: 0.1 }),
    slow('shutdownAge', 'f64', { quantum: 0.1 }),
    slow('ignitionsLeft', 'u16', { none: true, save: true, shown: false }),
    fast('flameout', 'bool', SAVED),
    fast('lit', 'bool'),
    slow('burnLeft', 'f64', { quantum: 0.01, save: true }),
    slow('started', 'bool', { save: true, shown: false }),
    inner('cmdX', 'f64'),
    inner('cmdZ', 'f64'),
  ],
  fit(s, at, part) {
    const { p, def } = at;
    const nozzlePos: number[] = [];
    const nozzleDir: number[] = [];
    for (const nz of def.nozzles) {
      const pp = partPoint(p, nz.pos);
      const dd = v3.normalize(partDir(p, nz.dir));
      nozzlePos.push(pp.x, pp.y, pp.z);
      nozzleDir.push(dd.x, dd.y, dd.z);
    }
    s.fitted.engine.push({
      part: at.part,
      mod: at.mod,
      def,
      state: at.state,
      rt: at.rt,
      nozzlePos,
      nozzleDir,
      axisX: quat.rotate(p.rot, { x: 1, y: 0, z: 0 }),
      axisZ: quat.rotate(p.rot, { x: 0, y: 0, z: 1 }),
      tanks: def.propellants.map((pr) => part.tanks(pr.resource)),
      mdotMax: def.thrustVac / (def.ispVac * 9.80665),
      gimbalRange: def.gimbal ? def.gimbal.rangeDeg * DEG : 0,
      gimbalRate: def.gimbal ? def.gimbal.rateDegPerS * DEG : 0,
      wX: [0, 0, 0],
      wZ: [0, 0, 0],
    });
  },
  actions: {
    igniteEngines: { run: (_vessel, at, _action, ctx) => ignite(at, ctx) },
    fireSeparationMotors: { run: (_vessel, at, _action, ctx) => ignite(at.filter((e) => e.def.fixedBurn), ctx) },
    shutdownEngines: {
      run(_vessel, at) {
        for (const e of at) if (!e.def.fixedBurn) e.state.active = false;
      },
    },
  },
  set: {
    authority: gimbalAuthority,
    actuate: (_vessel, st, u) => aimGimbals(st, u),
    push: pushEngines,
    // (No engine burns, spools, swings or is asked to, and each reads what a step at rest leaves in it.)
    idle(_vessel, st, { lever, pressure }) {
      for (const { def, state: s, rt, gimbalRange } of st.fitted.engine) {
        if (rt.lit || s.throttleActual !== 0 || s.thrust !== 0 || s.massFlow !== 0 || s.ambientPressure !== pressure || s.pressureRatio !== 1e6) return false;
        if (s.active && !s.flameout && (def.fixedBurn ? rt.started && rt.burnLeft > 0 : lever > 0)) return false;
        if (gimbalRange > 0 && (s.gimbal[0] !== 0 || s.gimbal[1] !== 0 || rt.cmdX !== 0 || rt.cmdZ !== 0)) return false;
      }
      return true;
    },
    rested(st, dt, pressure) {
      for (const { state } of st.fitted.engine) {
        state.ambientPressure = pressure;
        if (state.shutdownAge >= 0) state.shutdownAge += dt;
      }
    },
    wakes: enginesWake,
    drives: { words: 'has an engine burning', asked: 'always', now: anyEngineBurning, answers: (vessel, controls) => controls.throttle > 0 && hasArmedEngine(vessel) },
  },
};

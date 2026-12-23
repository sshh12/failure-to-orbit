/**
 * Parachutes: reefing stages, safe / destroy envelopes, canopy line direction, and the drag of the canopies as far as they
 * are inflated.
 */
import type { ParachuteEnvelope } from '@/core/contracts/defs';
import type { ChuteEnvelope, SimEvent } from '@/core/contracts/sim';
import { partPoint } from '../geometry';
import { eventPartId } from '../ids';
import type { Vec3 } from '@/core/math/vec3';
import type { Structure } from '../structure';
import type { ModuleRuntimes, ParachuteDef, ParachuteState, Vessel } from '../types';
import type { Force, ModuleAir, ModuleKind, ModuleStep } from './kind';

declare module '../types' {
  interface ModuleRuntimes {
    parachute: {
      type: 'parachute';
      /** Canopies still intact (starts at the def's count). */
      canopies: number;
    };
  }
}

declare module '../structure' {
  interface ModuleRefs {
    parachute: { part: number; mod: number; def: ParachuteDef; state: ParachuteState; rt: ModuleRuntimes['parachute']; attach: Vec3 };
  }
}

const smooth = (x: number): number => {
  const t = x <= 0 ? 0 : x >= 1 ? 1 : x;
  return t * t * (3 - 2 * t);
};

/** Longest ramp from one reefing stage to the next, s (line stretch and disreef are quick). */
const REEF_RAMP_MAX = 1.0;

/** Drag-area fraction (0..1 of the fully open canopy) `age` seconds after deployment. */
export function inflationAt(def: ParachuteDef, age: number): number {
  let t = age;
  let prev = 0;
  for (const st of def.reefStages) {
    if (t < st.duration) {
      const ramp = Math.min(st.duration / 2, def.fullInflateTime / 2, REEF_RAMP_MAX);
      return prev + (st.fraction - prev) * smooth(ramp > 0 ? t / ramp : 1);
    }
    t -= st.duration;
    prev = st.fraction;
  }
  return prev + (1 - prev) * smooth(def.fullInflateTime > 0 ? t / def.fullInflateTime : 1);
}

/** Seconds from deployment to the fully open canopy. */
export function timeToFull(def: ParachuteDef): number {
  let t = def.fullInflateTime;
  for (const st of def.reefStages) t += st.duration;
  return t;
}

function inside(env: ParachuteEnvelope, altitude: number, mach: number, speed: number, q: number): boolean {
  if (env.maxAlt !== undefined && altitude > env.maxAlt) return false;
  if (env.maxMach !== undefined && mach > env.maxMach) return false;
  if (env.maxSpeed !== undefined && speed > env.maxSpeed) return false;
  return q <= env.maxQ;
}

/** Envelope light for deploying (or riding) this chute in the given conditions. */
export function chuteEnvelope(def: ParachuteDef, altitude: number, mach: number, speed: number, q: number): ChuteEnvelope {
  if (!inside(def.destroy, altitude, mach, speed, q)) return 'unsafe';
  return inside(def.safe, altitude, mach, speed, q) ? 'safe' : 'risky';
}

/** Advance the parachute state machines. */
function updateParachutes(vessel: Vessel, st: Structure, step: ModuleStep): void {
  const { altitude, mach, speed, q, hx, hy, hz, dt, ut, events, predict } = step;
  for (let i = 0; i < st.fitted.parachute.length; i++) {
    const c = st.fitted.parachute[i]!;
    const s = c.state;
    s.envelope = chuteEnvelope(c.def, altitude, mach, speed, q);
    if (s.state !== 'reefed' && s.state !== 'full') continue;
    const partId = eventPartId(vessel, vessel.parts[c.part]!);
    // Predict mode: a canopy outside its envelope is held as it is; its failure is the server's event.
    if (s.envelope === 'unsafe' && !predict) {
      s.state = 'failed';
      s.inflation = 0;
      c.rt.canopies = 0;
      events.push({ type: 'chuteFailed', ut, vesselId: vessel.id, partId });
      continue;
    }
    s.deployAge += dt;
    s.inflation = inflationAt(c.def, s.deployAge);
    if (s.state === 'reefed' && s.deployAge >= timeToFull(c.def)) {
      s.state = 'full';
      s.inflation = 1;
      events.push({ type: 'chuteInflated', ut, vesselId: vessel.id, partId });
    }
    // The canopy trails the airflow; in still air it stays where it was.
    if (speed > 1) {
      const k = Math.min(1, dt * 4);
      const lx = s.lineDir.x + (-hx - s.lineDir.x) * k;
      const ly = s.lineDir.y + (-hy - s.lineDir.y) * k;
      const lz = s.lineDir.z + (-hz - s.lineDir.z) * k;
      const l = Math.hypot(lx, ly, lz);
      if (l > 1e-9) {
        s.lineDir.x = lx / l;
        s.lineDir.y = ly / l;
        s.lineDir.z = lz / l;
      }
    }
  }
}

export function anyChuteDeployed(vessel: Vessel): boolean {
  for (const p of vessel.parts) for (const m of p.modules) if (m.type === 'parachute' && (m.state === 'reefed' || m.state === 'full')) return true;
  return false;
}

/** The drag of the open canopies, each at its attach point against that point's motion through the air. */
function drag(vessel: Vessel, st: Structure, air: ModuleAir, out: Force): void {
  const chutes = st.fitted.parachute;
  if (chutes.length === 0) return;
  const com = vessel.mp.com;
  const half = 0.5 * air.density;
  const { vx, vy, vz, wx, wy, wz } = air;
  for (let i = 0; i < chutes.length; i++) {
    const c = chutes[i]!;
    const s = c.state;
    if (s.inflation <= 0 || (s.state !== 'reefed' && s.state !== 'full')) continue;
    const cdA = c.def.cdAFull * s.inflation * c.rt.canopies;
    const lx = c.attach.x - com.x;
    const ly = c.attach.y - com.y;
    const lz = c.attach.z - com.z;
    const ux = vx + (wy * lz - wz * ly);
    const uy = vy + (wz * lx - wx * lz);
    const uz = vz + (wx * ly - wy * lx);
    const sp = Math.sqrt(ux * ux + uy * uy + uz * uz);
    const k = -half * cdA * sp;
    const fx = k * ux;
    const fy = k * uy;
    const fz = k * uz;
    out.fx += fx;
    out.fy += fy;
    out.fz += fz;
    out.tx += ly * fz - lz * fy;
    out.ty += lz * fx - lx * fz;
    out.tz += lx * fy - ly * fx;
  }
}

const isOpen = (s: ParachuteState): boolean => s.state === 'reefed' || s.state === 'full';

function cut(vessel: Vessel, part: number, s: ParachuteState, ut: number, events: SimEvent[]): void {
  s.state = 'cut';
  s.inflation = 0;
  events.push({ type: 'chuteCut', ut, vesselId: vessel.id, partId: eventPartId(vessel, vessel.parts[part]!) });
}

export const parachute: ModuleKind<'parachute'> = {
  kind: 'parachute',
  create: () => ({ type: 'parachute', state: 'stowed', inflation: 0, deployAge: -1, envelope: 'safe', lineDir: { x: 0, y: 1, z: 0 } }),
  createRuntime: (def) => ({ type: 'parachute', canopies: def.count }),
  copy: (s) => ({ ...s, lineDir: { ...s.lineDir } }),
  write(b, a, n, s, rt) {
    b.refs[b.r++] = s.state;
    a[n++] = s.inflation;
    a[n++] = s.deployAge;
    b.refs[b.r++] = s.envelope;
    a[n++] = s.lineDir.x;
    a[n++] = s.lineDir.y;
    a[n++] = s.lineDir.z;
    a[n++] = rt.canopies;
    return n;
  },
  read(b, a, n, s, rt) {
    s.state = b.refs[b.r++] as typeof s.state;
    s.inflation = a[n++]!;
    s.deployAge = a[n++]!;
    s.envelope = b.refs[b.r++] as typeof s.envelope;
    s.lineDir.x = a[n++]!;
    s.lineDir.y = a[n++]!;
    s.lineDir.z = a[n++]!;
    rt.canopies = a[n++]!;
    return n;
  },
  work: 0,
  fit(s, at) {
    s.fitted.parachute.push({ part: at.part, mod: at.mod, def: at.def, state: at.state, rt: at.rt, attach: partPoint(at.p, at.def.attach) });
  },
  update: updateParachutes,
  air: drag,
  // The canopies are let go once the vessel is down in the water.
  afloat(vessel, st, ut, events) {
    for (const c of st.fitted.parachute) if (isOpen(c.state)) cut(vessel, c.part, c.state, ut, events);
  },
  drives: { words: 'is under a parachute', asked: 'last', now: anyChuteDeployed },
  actions: {
    deployParachute: {
      run(vessel, at, action, ctx) {
        for (const { p, def, state } of at) {
          if (def.mode !== action.mode || state.state !== 'stowed') continue;
          state.state = ctx.instant ? 'full' : 'reefed';
          state.inflation = ctx.instant ? 1 : 0;
          state.deployAge = ctx.instant ? 1e3 : 0;
          ctx.events.push({ type: 'chuteDeployed', ut: ctx.ut, vesselId: vessel.id, partId: eventPartId(vessel, p), mode: def.mode });
        }
      },
      live: ({ def, state }, action) => def.mode === action.mode && state.state === 'stowed',
    },
    cutParachute: {
      run(vessel, at, _action, ctx) {
        for (const c of at) if (isOpen(c.state)) cut(vessel, c.part, c.state, ctx.ut, ctx.events);
      },
      live: ({ state }) => isOpen(state),
    },
  },
  view(copy, inAir) {
    if (!inAir) copy.envelope = null;
  },
};

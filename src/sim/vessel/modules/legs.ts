/**
 * Landing legs: deployment animation state and the foot-pad probe geometry. The telescoping strut force law is
 * evaluated with the contact model (dynamics/contact.ts).
 */
import { v3 } from '@/core/math/vec3';
import { newProbe, partPoint, STRUCTURAL_CRASH_TOLERANCE } from '../geometry';
import type { LegsRef, Structure } from '../structure';
import type { LegsDef, Vessel } from '../types';
import type { ModuleKind } from './kind';

declare module '../types' {
  interface ModuleRuntimes {
    legs: {
      type: 'legs';
      /** 0 = retract, 1 = deploy. */
      target: number;
    };
  }
}

/** Deployment fraction above which the pads take load. */
export const LEG_LOCKED = 0.999;
/** Stiffness of a bottomed-out strut, N/m. */
export const LEG_BOTTOM_STIFFNESS = 4e6;
/** A strut pushed this far past its stroke collapses, m. */
export const LEG_OVERSTROKE = 0.08;
/** Strut damping in extension as a multiple of the compression damping (rebound control). */
export const LEG_REBOUND_DAMPING_FACTOR = 4;
const LEG_HINGE_PROBE_RADIUS = 0.15;

/** Pose of leg foot `l` in the part frame for a deployment fraction (smooth-stepped swing from stowed to deployed). */
export function legFootLocal(def: LegsDef, l: number, deploy: number): [number, number, number] {
  const leg = def.legs[l]!;
  const t = deploy * deploy * (3 - 2 * deploy);
  return [
    leg.footStowed[0] + (leg.footDeployed[0] - leg.footStowed[0]) * t,
    leg.footStowed[1] + (leg.footDeployed[1] - leg.footStowed[1]) * t,
    leg.footStowed[2] + (leg.footDeployed[2] - leg.footStowed[2]) * t,
  ];
}

/**
 * Advance the deploy animation and place the foot probes (every locked leg's, a collapsed one's included). A collapsed leg
 * (`broken`) keeps in its `compression` the length its strut was crushed by when it collapsed: what is left of it meets the
 * ground there (dynamics/contact.ts).
 */
function updateLegs(vessel: Vessel, st: Structure, dt: number): void {
  for (let i = 0; i < st.legs.length; i++) {
    const ref = st.legs[i]!;
    const s = ref.state;
    const target = ref.rt.target;
    if (s.deploy !== target) {
      const step = ref.def.deployTime > 0 ? dt / ref.def.deployTime : 1;
      s.deploy = target > s.deploy ? Math.min(target, s.deploy + step) : Math.max(target, s.deploy - step);
    }
    const part = vessel.parts[ref.part]!;
    const locked = s.deploy >= LEG_LOCKED;
    for (let l = 0; l < ref.probes.length; l++) {
      const pr = ref.probes[l]!;
      if (!locked) {
        if (pr.s.inContact) {
          pr.s.inContact = false;
          pr.s.hasAnchor = false;
        }
        s.contact[l] = false;
        // A collapsed leg keeps the length it was crushed by.
        if (!s.broken[l]) s.compression[l] = 0;
        continue;
      }
      // THE PAD OF EVERY LOCKED LEG IS PLACED HERE, AT EVERY STEP, BEFORE ANYTHING OF THE STEP READS IT - a collapsed leg's
      // too (what is left of it is a contact of its own, dynamics/contact.ts: its pad at the deployed foot, moved up its strut
      // by the crushed length; that length and its contact state are kept). Its place is derived from the vessel's bytes
      // alone (the part's pose and the definition) by this one expression: a structure made again (a
      // decoded island, a restored state) stands a pad at footDeployed, which is not this expression to the bit, and a step
      // must be a function of the vessel's bytes.
      const p = partPoint(part, legFootLocal(ref.def, l, 1));
      pr.x = p.x;
      pr.y = p.y;
      pr.z = p.z;
    }
  }
}

/** True while any leg is between its end positions. */
export function legsMoving(vessel: Vessel): boolean {
  for (const p of vessel.parts) {
    for (let m = 0; m < p.modules.length; m++) {
      const ms = p.modules[m]!;
      const rt = p.rt[m]!;
      if (ms.type === 'legs' && rt.type === 'legs' && ms.deploy !== rt.target) return true;
    }
  }
  return false;
}

export const legs: ModuleKind<'legs'> = {
  kind: 'legs',
  create: (def) => ({ type: 'legs', deploy: 0, compression: def.legs.map(() => 0), broken: def.legs.map(() => false), contact: def.legs.map(() => false) }),
  createRuntime: () => ({ type: 'legs', target: 0 }),
  copy: (s) => ({ ...s, compression: s.compression.slice(), broken: s.broken.slice(), contact: s.contact.slice() }),
  write(_b, a, n, s, rt) {
    a[n++] = s.deploy;
    for (let i = 0; i < s.compression.length; i++) a[n++] = s.compression[i]!;
    for (let i = 0; i < s.broken.length; i++) a[n++] = s.broken[i] ? 1 : 0;
    for (let i = 0; i < s.contact.length; i++) a[n++] = s.contact[i] ? 1 : 0;
    a[n++] = rt.target;
    return n;
  },
  read(_b, a, n, s, rt) {
    s.deploy = a[n++]!;
    for (let i = 0; i < s.compression.length; i++) s.compression[i] = a[n++]!;
    for (let i = 0; i < s.broken.length; i++) s.broken[i] = a[n++] !== 0;
    for (let i = 0; i < s.contact.length; i++) s.contact[i] = a[n++] !== 0;
    rt.target = a[n++]!;
    return n;
  },
  work: 0,
  fit(s, at, part) {
    // The part's contact points describe the foot pads; its structure is the hinges.
    part.ownProbes = true;
    const { p, def } = at;
    const ref: LegsRef = { part: at.part, mod: at.mod, def, state: at.state, rt: at.rt, probes: [], strut: [] };
    for (let l = 0; l < def.legs.length; l++) {
      const leg = def.legs[l]!;
      const pad = p.def.contactPoints?.[l];
      const foot = partPoint(p, leg.footDeployed);
      const hinge = partPoint(p, leg.hinge);
      ref.strut.push(v3.normalize(v3.sub(hinge, foot)));
      const pr = newProbe(at.part, foot, pad?.radius ?? 0.3, leg.k, leg.c, pad?.mu ?? 0.9, pad?.crashTolerance ?? 4, pad?.crashToleranceWater ?? pad?.crashTolerance ?? 4);
      pr.legs = ref;
      pr.leg = l;
      ref.probes.push(pr);
      // The hinge fitting is a structural probe that is always active, so a gear assembly with stowed or
      // collapsed legs (or one flying alone after a break-up) still meets the ground.
      s.probes.push(newProbe(at.part, hinge, LEG_HINGE_PROBE_RADIUS, NaN, NaN, NaN, STRUCTURAL_CRASH_TOLERANCE, STRUCTURAL_CRASH_TOLERANCE));
      s.baseY = Math.min(s.baseY, hinge.y - LEG_HINGE_PROBE_RADIUS);
    }
    s.legs.push(ref);
  },
  update: (vessel, st, step) => updateLegs(vessel, st, step.dt),
};

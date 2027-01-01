/**
 * THE AIRFRAME OF A VESSEL AS IT STANDS NOW: its flaps where their servos have them, its gear and brakes out as far as they are, the
 * wash of its propellers, its height over what lies below. The step and the pilot's law both ask here, so the law's guess of what a
 * control would do is what the step does with it.
 */
import type { JointDef } from '@/core/contracts/form';
import type { AeroElementDef } from '@/core/contracts/defs';
import type { DiscModuleDef, DiscModuleState, SurfaceModuleState } from '@/core/contracts/machines';
import { driveAfter, type DriveState, newDriveState } from '@/core/form/drive';
import { jointPosition } from '@/core/form/pose';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { nearestTick, TICKS_PER_SECOND } from '../clock';
import { channelDeclsOf, moduleFeet, publishModules } from '../modules';
import { pullOf, type Pull } from '../modules/disc';
import type { Probe, Structure } from '../vessel/structure';
import type { PartRuntime, Vessel } from '../vessel/types';
import { AIR_OUT, airframeForces, type AirMotion } from './airframe';
import { type AirChannel, type Airframe, buildAirframe } from './build';

export interface VesselAir {
  readonly frame: Airframe;
  /** Places in `controls` of what the servos of a name move, whatever craft they are of. */
  readonly servos: ReadonlyMap<string, readonly number[]>;
  /** As `airframeForces` takes them: written by `standAirframe`. */
  readonly controls: Float64Array;
  readonly slip: Float64Array;
  /** What each control reads, at a tick. */
  readonly read: readonly ((tick: number) => number)[];
  readonly discs: readonly { p: PartRuntime; def: DiscModuleDef; state: DiscModuleState; axis: Vec3 }[];
}

const flies = (e: AeroElementDef): boolean => e.kind === 'surface' || e.kind === 'pod';

/** Null: nothing of the vessel is a wing, or stands out into the wind like one. `stowed`: crafts that lie in another as loads. */
export function vesselAir(parts: readonly PartRuntime[], stowed: ReadonlySet<number>): VesselAir | null {
  if (!parts.some((p) => p.def.aero?.some(flies))) return null;
  const frame = buildAirframe(parts.map((p) => (stowed.has(p.craft) ? { def: p.def, craft: p.craft, pos: p.pos, rot: p.rot, shielded: true, panel: p.panel } : p)));
  if (frame === null) return null;
  const servos = new Map<string, number[]>();
  frame.channels.forEach((c, i) => {
    if (c.kind === 'servo') servos.set(c.name, [...(servos.get(c.name) ?? []), i]);
  });
  return {
    frame,
    servos,
    controls: new Float64Array(frame.channels.length),
    slip: new Float64Array(frame.discs.length),
    read: frame.channels.map((c) => readerOf(parts, c)),
    discs: frame.discs.map(({ part, mod }) => {
      const p = parts[part]!;
      const def = p.def.modules[mod] as DiscModuleDef;
      return { p, def, state: p.modules[mod] as DiscModuleState, axis: v3.normalize(quat.rotate(p.rot, v3.fromTuple(def.axis))) };
    }),
  };
}

const drive: DriveState = newDriveState();
let published = new Float64Array(32);

/** The value of a channel of a part: what a module publishes, else where the drive of its joint is, else where the form rests. */
function channelOf(p: PartRuntime, name: string): (tick: number) => number {
  const declared = channelDeclsOf(p.def);
  const i = declared.findIndex((c) => c.name === name);
  if (i >= 0) {
    if (published.length < declared.length) published = new Float64Array(declared.length);
    return () => (publishModules(p, published), published[i]!);
  }
  const joints = p.def.form?.joints ?? [];
  const m = p.def.modules.findIndex((x) => x.type === 'drive' && joints.some((j) => j.id === x.joint && j.channel === name));
  const [def, s] = [p.def.modules[m], p.modules[m]];
  if (def?.type === 'drive' && s?.type === 'drive') return (tick) => driveAfter(s, def.soft, (tick - s.since) / TICKS_PER_SECOND, drive).q;
  const rest = p.def.form?.rest[name] ?? 0;
  return () => rest;
}

const farEnd = ({ range }: JointDef): number => (range === undefined ? 1 : Math.abs(range[0]) > Math.abs(range[1]) ? range[0] : range[1]);

function readerOf(parts: readonly PartRuntime[], c: AirChannel): (tick: number) => number {
  if (c.kind === 'servo') {
    for (const p of parts) {
      if (p.craft !== c.craft) continue;
      const m = p.def.modules.findIndex((x) => x.type === 'surface' && x.channel === c.name);
      if (m < 0) continue;
      const state = p.modules[m] as SurfaceModuleState;
      return () => state.at;
    }
    return () => 0;
  }
  const p = parts[c.part]!;
  const joints = p.def.form?.joints ?? [];
  if (c.kind === 'joint') {
    const joint = joints.find((j) => j.id === c.joint);
    if (joint === undefined) return () => 0;
    const value = channelOf(p, joint.channel);
    return (tick) => jointPosition(joint, value(tick));
  }
  const value = channelOf(p, c.name);
  // (A joint without a curve stands on its channel in its own unit.)
  const joint = joints.find((j) => j.channel === c.name);
  const full = joint === undefined || joint.curve !== undefined ? 1 : farEnd(joint);
  return (tick) => value(tick) / full;
}

const pull: Pull = { thrust: 0, wash: 0 };

/** Set `controls` and `slip` to what they are at `ut`, flying at `v` (vessel axes) through air of this density. */
export function standAirframe(air: VesselAir, ut: number, vx: number, vy: number, vz: number, density: number): void {
  const tick = nearestTick(ut);
  for (let i = 0; i < air.read.length; i++) air.controls[i] = air.read[i]!(tick);
  for (let i = 0; i < air.discs.length; i++) {
    const { p, def, state, axis } = air.discs[i]!;
    air.slip[i] = pullOf(p, def, state, vx * axis.x + vy * axis.y + vz * axis.z, density, pull).wash;
  }
}

/** A wing this many spans up does not feel the ground. */
const GROUND_FELT = 1.5;
let lowest = 0;
let up: Vec3 = { x: 0, y: 0, z: 1 };
let com: Vec3 = up;
const reach = (p: Probe): void => {
  lowest = Math.max(lowest, p.radius - (up.x * (p.x - com.x) + up.y * (p.y - com.y) + up.z * (p.z - com.z)));
};

/** Height of the centre of mass over whatever lies below it, m; Infinity when no wing feels it. `u`: which way is up, vessel axes. */
export function heightFelt(vessel: Vessel, st: Structure, span: number, u: Vec3): number {
  const { groundClearance } = vessel;
  if (!(groundClearance < GROUND_FELT * span)) return Infinity;
  lowest = 0;
  up = u;
  com = vessel.mp.com;
  for (let i = 0; i < st.probes.length; i++) reach(st.probes[i]!);
  moduleFeet(st, reach);
  return groundClearance + lowest;
}

/** What the air costs a step of a vessel beside the step itself, by the strips it is worked out on, in thousandths of the rules' unit of work. */
const STRIP_WORK = 60;
export const airWork = (air: VesselAir | null): number => STRIP_WORK * (air?.frame.strips ?? 0);

const out = new Float64Array(AIR_OUT);

/** The force of the air on the vessel as it stands, for the motion of its step (`AIR_FORCE`, `AIR_TORQUE`, `AIR_DAMPING`). The array is the next call's too. */
export function airOnVessel(air: VesselAir, motion: AirMotion, ut: number): Float64Array {
  standAirframe(air, ut, motion.vx, motion.vy, motion.vz, motion.density);
  airframeForces(air.frame, motion, air.controls, air.slip, out);
  return out;
}

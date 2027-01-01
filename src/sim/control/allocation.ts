/**
 * Control authority and actuator allocation: what every actuator of the vessel can do about its centre of mass now, and one
 * torque command shared out among them. The actuators themselves are kinds of module (../modules: gimbals, reaction
 * wheels, thrusters); this file knows only their sum.
 *
 * Torque commands are normalised per VES axis: u.x = pitch (+ nose toward +Z), u.y = roll (+ about +Y),
 * u.z = MINUS yaw (yaw + turns the nose toward +X, which is a rotation about -Z).
 *
 * Every actuator degree of freedom gets one weight per axis, scaled so that the best-placed actuator saturates at |u| = 1:
 * a thruster by its torque about the axis, a gimbal so that the gimbals together turn the craft about that axis alone. The
 * reserve (thrusters) joins an axis only when the others do not already dominate it, which keeps the thrusters quiet during
 * main-engine burns.
 */
import type { Vec3 } from '@/core/math/vec3';
import type { Authority, ModuleStep, Wrench } from '../modules/kind';
import { actuateModules, moduleAuthority } from '../modules';
import type { Structure } from '../vessel/structure';
import type { Vessel } from '../vessel/types';

/** The reserve is left out of an axis when the other actuators' torque exceeds this multiple of its own. */
export const RCS_QUIET_RATIO = 3;

/** What `computeAuthority` found for the craft it was last asked about. */
export const authority: Authority = { main: [0, 0, 0], push: [0, 0, 0], swing: 0, reserve: [0, 0, 0], least: [0, 0, 0], useReserve: [false, false, false] };
const command: Vec3 = { x: 0, y: 0, z: 0 };

/** Compute the torque authority of every actuator about the current CoM and store vessel.authority. */
export function computeAuthority(vessel: Vessel, st: Structure): void {
  const A = authority;
  for (let k = 0; k < 3; k++) A.main[k] = A.push[k] = A.reserve[k] = A.least[k] = 0;
  A.swing = 0;
  moduleAuthority(vessel, st, A);
  for (let k = 0; k < 3; k++) {
    A.useReserve[k] = A.reserve[k]! > 0 && A.main[k]! < RCS_QUIET_RATIO * A.reserve[k]!;
    vessel.authority[k] = A.main[k]! + (A.useReserve[k] ? A.reserve[k]! : 0);
  }
}

/**
 * Turn the normalised torque command (ux, uy, uz) and the translation command into what each actuator does (gimbal
 * targets, wheel torques, thruster levels and their propellant). Returns the force and torque (VES) of those that act by
 * themselves; a gimbal acts through its engine's thrust. computeAuthority() must have run in this step.
 */
export function applyActuators(vessel: Vessel, st: Structure, ux: number, uy: number, uz: number, translate: Vec3, step: ModuleStep): Wrench {
  command.x = ux;
  command.y = uy;
  command.z = uz;
  return actuateModules(vessel, st, command, translate, authority, step);
}

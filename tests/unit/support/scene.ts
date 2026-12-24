/** Things to stand on for the tests of this folder: a form with every kind of solid, and frames that ride a planet. */
import type { SurfaceLibrary } from '@/core/contracts/defs';
import type { FormDef } from '@/core/contracts/form';
import type { FrameRef, FrameState, Pose } from '@/core/contracts/frames';
import type { SupportHit, SupportQuery } from '@/core/contracts/support';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { stateOfPoses } from '@/sim/frames/ref';

const surface = (id: string): SurfaceLibrary['classes'][string] => ({ id, name: id, friction: 0.8, rollingResistance: 0.01, look: 'natural', frictionWet: 0.5, slide: 0.8, sound: id, dust: null });
export const surfaces = { default: 'rock', classes: Object.fromEntries(['rock', 'steel', 'nonskid', 'grate'].map((id) => [id, surface(id)])) } as SurfaceLibrary;

export function form(over: Partial<FormDef>): FormDef {
  return { id: 'thing', envelope: { min: [-20, -20, -5], max: [20, 20, 10] }, joints: [], solids: [], drive: [], ladders: [], doors: [], zones: [], stations: [], sockets: [], marks: [], rails: [], uses: [], panes: [], rest: {}, ...over };
}

/** Every kind of solid beside and above each other, one of them on a lift. */
export const YARD = form({
  joints: [{ id: 'lift', type: 'slide', parent: '', at: [0, 12, 0], axis: [0, 0, 1], range: [0, 6], channel: 'lift' }],
  solids: [
    { kind: 'box', at: [0, 0, -0.5], size: [16, 20, 1], surface: 'steel' },
    { kind: 'box', at: [3, 4, 1], size: [3, 4, 0.4], rotDeg: [18, -11, 33], surface: 'grate' },
    { kind: 'cylinder', at: [-4, 3, 1.2], axis: [0.3, 1, 0.1], radius: 1.1, height: 5, surface: 'steel' },
    { kind: 'cylinder', at: [-4, -5, 1], axis: [0, 0, 1], radius: 1.6, height: 2, surface: 'nonskid' },
    { kind: 'hull', points: [[2, -8, 0], [6, -8, 0], [6, -3, 0], [2, -3, 0], [2, -3, 1.4], [6, -3, 1.4]], surface: 'nonskid' },
    { kind: 'box', on: 'lift', at: [0, 0, -0.1], size: [6, 4, 0.2], surface: 'nonskid' },
  ],
});

/** A frame from a pose that is a formula of time; `sub` counts from time 0. */
export function track(at: (t: number) => Pose): (sub: number) => FrameState {
  const h = 1e-3;
  return (sub) => stateOfPoses(at(sub / 480 - h), at(sub / 480), at(sub / 480 + h), h);
}

/** A ship 6,371 km from the middle of the planet, under way in a turn, rolling and pitching. */
export const sailing = (t: number): Pose => {
  const heading = 0.3 + 0.022 * t;
  const turn = quat.mul(quat.fromAxisAngle(v3.unitZ(), -heading), quat.mul(quat.fromAxisAngle(v3.unitY(), 0.05 * Math.sin(0.4 * t)), quat.fromAxisAngle(v3.unitX(), 0.02 * Math.sin(0.7 * t + 1))));
  const place = { x: 700 * Math.cos(heading), y: -700 * Math.sin(heading), z: 6_371_000 + 15 + Math.sin(0.6 * t) };
  return { p: quat.rotate(LEAN, place), q: quat.mul(LEAN, turn) };
};
/** The planet's axes against the island's: nothing lies along an axis. */
export const LEAN: Quat = quat.fromAxisAngle(v3.new(1, 2, -1), 1.1);

export const part = (craft: string, joint?: string): FrameRef => ({ kind: 'part', craft, part: 'hull', ...(joint ? { joint } : {}) });

export const query = (over: Partial<SupportQuery> & { from: Vec3; dir: Vec3 }): SupportQuery => ({ probe: 'wheel', reach: 5, sub: 0, baseline: 0.2, self: -1, ...over });
export const newHit = (): SupportHit => ({ frame: { kind: 'orbit', body: 'none' }, gap: 0, at: v3.zero(), n: v3.zero(), v: v3.zero(), surface: -9, wet: false, carrier: -9 });

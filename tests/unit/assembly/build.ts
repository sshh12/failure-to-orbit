/** Rooms, ports and tanks to put graphs together from: plain definitions, no files. */
import type { AssemblyLink, LinkJoin } from '@/core/contracts/assembly';
import type { PartDef, VehicleDef } from '@/core/contracts/defs';
import type { DoorDef, FormDef, JointDef, SocketDef, ZoneDef } from '@/core/contracts/form';
import type { DockingPortModuleDef, ModuleDef } from '@/core/contracts/modules';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { Assembly } from '@/sim/assembly';
import { createCraft, createPart } from '@/sim/vessel/assemble';
import type { PartRuntime } from '@/sim/vessel/types';

export const partDef = (id: string, o: Partial<PartDef> = {}): PartDef => ({
  id,
  name: id,
  category: 'habitat',
  dryMass: 1000,
  comOffset: [0, 0, 0],
  inertiaShape: { kind: 'box', size: [4, 4, 4] },
  bounds: { radius: 2, yMin: 0, yMax: 4 },
  attachNodes: [],
  thermal: { surfaces: [] },
  joint: { maxAccelG: 10 },
  modules: [],
  visual: null,
  ...o,
});

export const formDef = (id: string, o: Partial<FormDef>): FormDef => ({
  id,
  envelope: { min: [-2, 0, -2], max: [2, 4, 2] },
  joints: [], solids: [], drive: [], ladders: [], doors: [], zones: [], stations: [], sockets: [], marks: [], rails: [], uses: [], panes: [], rest: {},
  ...o,
});

/** A box of a room, 4 m wide and deep, from y0 to y1. */
export const room = (id: string, y0: number, y1: number, volume = 16 * (y1 - y0), sealed = true): ZoneDef => ({ id, pieces: [{ at: [0, (y0 + y1) / 2, 0], size: [4, y1 - y0, 4] }], up: [0, 0, 1], volume, sealed, sound: 'room', light: 'room' });
export const door = (id: string, zoneA: string, zoneB: string, y: number, o: Partial<DoorDef> = {}): DoorDef => ({ id, zoneA, zoneB, at: [0, y, -1.05], up: [0, 0, 1], width: 1.2, height: 2.1, joint: id, ...o });
export const slide = (id: string, way = 1.25): JointDef => ({ id, type: 'slide', parent: '', at: [0, 0, 0], axis: [1, 0, 0], range: [0, way], channel: id });
export const socket = (id: string, y: number, out: 1 | -1, o: Partial<SocketDef> = {}): SocketDef => ({ id, at: [0, y, 0], out: [0, out, 0], cls: 'seat', size: 2.9, ...o });
export const driven = (joint: string): ModuleDef => ({ type: 'drive', id: `drive-${joint}`, joint, rate: 1, soft: 0.2 });

export const portModule = (o: { crew?: boolean; resources?: string[]; maxRate?: number; type?: string } = {}): DockingPortModuleDef => ({
  type: 'dockingPort',
  node: 'face',
  portType: o.type ?? 'ring',
  gender: 'androgynous',
  capture: { range: 0.1, maxLateral: 0.3, maxAngleDeg: 5, maxRollDeg: 5, rollStepDeg: 90, minClosing: 0.01, maxClosing: 0.15, maxLateralSpeed: 0.05, maxRateDegPerS: 0.3 },
  soft: { frequencyHz: 0.2, damping: 1, maxForce: 1, maxTorque: 1, retractRate: 0.02, timeout: 60 },
  hard: { maxForce: 1, maxTorque: 1 },
  undockImpulse: 0,
  transfer: { crew: o.crew ?? true, resources: o.resources ?? ['LOX', 'CH4'], maxRate: o.maxRate ?? 400 },
});

/** A port with a door of its own and the short way behind its face. */
export function portDef(id: string, o: { keyed?: boolean } & Parameters<typeof portModule>[0] = {}): PartDef {
  return partDef(id, {
    category: 'dock',
    crossfeed: false,
    attachNodes: [{ id: 'face', pos: [0, 0.5, 0], dir: [0, 1, 0], size: 2.9, kind: 'dock' }],
    modules: [portModule(o), driven('door')],
    form: formDef(id, {
      joints: [slide('door')],
      zones: [{ ...room('lip', 0, 0.5, 1.3), pieces: [{ at: [0, 0.25, 0], size: [1.2, 0.5, 2.1] }] }],
      doors: [door('door', '@parent', 'lip', 0.12)],
      sockets: [socket('hull', 0, -1), socket('face', 0.5, 1, { cls: o.type ?? 'ring', ...(o.keyed === false ? {} : { up: [0, 0, 1] as [number, number, number] }) })],
    }),
  });
}

const VEHICLE: VehicleDef = { id: 'thing', name: 'Thing', parts: [], stageGroups: [], stages: [], abort: [], actionGroups: {} } as unknown as VehicleDef;

/** Puts parts into one frame, craft by craft. */
export class Yard {
  readonly parts: PartRuntime[] = [];
  readonly crafts: Assembly['crafts'][number][] = [];
  readonly links: AssemblyLink[] = [];

  craft(id: string, name = id): number {
    this.crafts.push({ ...createCraft(VEHICLE), craftId: id, name });
    return this.crafts.length - 1;
  }

  /** A part of the last craft, on `parent` (its index) at a pose in the frame of the parent. */
  part(id: string, def: PartDef, parent = -1, pos: Vec3 = v3.zero(), rot: Quat = quat.identity()): number {
    const p = createPart(id, def, 's');
    const up = this.parts[parent];
    p.craft = this.crafts.length - 1;
    p.parent = parent;
    p.pos = up === undefined ? pos : v3.add(up.pos, quat.rotate(up.rot, pos));
    p.rot = up === undefined ? rot : quat.normalize(quat.mul(up.rot, rot));
    this.parts.push(p);
    return this.parts.length - 1;
  }

  link(a: number, b: number, join: LinkJoin = 'mated'): void {
    this.links.push({ a, b, roll: 0, join, gap: join === 'flex' ? 2.5 : 0 });
  }
}

/** Turns +y of a part to a direction in the plane of x and y, its z staying up. */
export const facing = (x: number, y: number): Quat => quat.fromAxisAngle({ x: 0, y: 0, z: 1 }, Math.atan2(-x, y));

/** A small generator of numbers in [0, 1). */
export function dice(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

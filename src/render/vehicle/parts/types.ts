/**
 * Part visuals: what a generator returns and how a part state is turned into draw items.
 *
 * A generator builds named models in the PART frame (+Y nose, +X starboard, +Z dorsal; azimuth about +Y
 * from +Z toward +X). 'body' is the static shell; every other model is an articulated or separately
 * instanced sub-model that `pose` places for a given module state (engine gimbal, leg stroke, fairing
 * petal, clamp arm, hot nozzle sections, window panes, lamps). `pose` is a pure function of its input, so
 * the feature, the lab and the unit tests all assemble a part the same way.
 */
import type { DefLibrary, PartDef } from '@/core/contracts/defs';
import type { PartChannels } from '@/core/contracts/form';
import type { ModelData } from '@/core/contracts/render';
import type { ModuleState } from '@/core/contracts/sim';
import type { NozzleWall } from '../nozzleHeat';
import { jointPose } from '@/core/form/pose';
import { quat, v3, type QuatTuple, type Vec3Tuple } from '@/core/math';
import type { BuiltMesh } from '../geom/builder';

export type VisualParams = Record<string, number | string | boolean>;

export interface GenContext {
  def: PartDef;
  params: VisualParams;
  defs: DefLibrary;
}

/** A model with its builder meta data (kept for the unit tests). */
export interface PartModel extends ModelData {
  lods: BuiltMesh[];
  /** Projected-size thresholds for the LOD switches (render core default when absent). */
  lodPixels?: readonly number[];
  /** Smaller than this, px, it is not drawn, and is no part of the far model. Absent: it always is. */
  leastPixels?: number;
  /** Which LODs are drawn into the fine and into the coarse shadow cascades. Absent: the second and the last. */
  casters?: readonly [fine: number, coarse: number];
  /** Of a part made from its look (./kit.ts): the level each LOD was made at, and what of the look it is. */
  levels?: readonly number[];
  piece?: { joint: string | null; zone: string | null; pane: boolean };
  /** By LOD: what it is alone, geometry and materials. Two with the same word are one model on the GPU. */
  same?: readonly string[];
}

/** Presentation state the feature keeps per part instance (history the snapshot does not carry). */
export interface PartAnim {
  /** Temperature of the radiatively cooled nozzle sections, K (0 until the feature first steps it: a part without such a wall). */
  nozzleTemp: number;
  /** 0..1 soot from engine firing history; multiplied by the vertex soot weights. */
  soot: number;
  /** 0..1 frost on cryogenic tank skin. */
  frost: number;
  /** 0 = clamp arm holding, 1 = fully retracted. */
  clamp: number;
  /** 0 = antenna stowed, 1 = deployed. */
  antenna: number;
  /** 0..1 lamp brightness (lights on). */
  lamp: number;
}

export const NEUTRAL_ANIM: Readonly<PartAnim> = { nozzleTemp: 0, soot: 0, frost: 0, clamp: 0, antenna: 0, lamp: 0 };

/**
 * What a visual may read of a module's state, and the change of each number that is too small to see. A craft at
 * rest is posed again when one of these has changed, so `PoseInput` shows a visual nothing else: the rest of a state
 * (the air pressure at a nozzle, an age, a mass flow) differs from frame to frame on a craft nothing happens to.
 */
export const POSED_STATE = {
  engine: { gimbal: 1e-4 },
  legs: { deploy: 1e-4, compression: 1e-3, broken: 0 },
  heatShield: { ablatorFraction: 1e-3, surfaceTemp: 1 },
  dockingPort: { state: 0 },
} as const satisfies { [T in ModuleState['type']]?: Partial<Record<keyof Extract<ModuleState, { type: T }>, number>> };

type PosedStates = typeof POSED_STATE;
export type PosedModule = {
  [T in ModuleState['type']]: Pick<Extract<ModuleState, { type: T }>, Extract<'type' | (T extends keyof PosedStates ? keyof PosedStates[T] : never), keyof Extract<ModuleState, { type: T }>>>;
}[ModuleState['type']];

const near = (a: unknown, b: unknown, slack: number): boolean =>
  a === b || (typeof a === 'number' && typeof b === 'number' ? Math.abs(a - b) <= slack : Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => near(x, b[i], slack)));

/** Whether a part looks the same in both states of its modules. */
export function posedAlike(a: readonly PosedModule[], b: readonly PosedModule[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (x === y) continue;
    if (x.type !== y.type) return false;
    const fields: Readonly<Record<string, number>> | undefined = (POSED_STATE as Partial<Record<ModuleState['type'], Readonly<Record<string, number>>>>)[x.type];
    for (const key in fields) if (!near(x[key as keyof PosedModule], y[key as keyof PosedModule], fields[key]!)) return false;
  }
  return true;
}

export interface PoseInput {
  def: PartDef;
  modules: readonly PosedModule[];
  /** Fairing debris: the petal's sector (`PartSnapshot.panel.index`); null for a whole part. */
  panel: number | null;
  anim: Readonly<PartAnim>;
  /** Where the joints of the part's form stand, as published; absent: at rest. */
  channels?: PartChannels | null;
}

/** Whether every joint stands where it did, to what can be seen. */
export function channelsAlike(a: readonly number[], b: PartChannels | null | undefined): boolean {
  const { values } = b ?? { values: [] };
  if (a.length !== values.length) return false;
  for (let i = 0; i < a.length; i++) if (Math.abs(a[i]! - values[i]!) >= 1e-4) return false;
  return true;
}

/**
 * What takes a model that is drawn in its place in the part, a door that is shut, to where the joint it hangs on has carried it.
 * Null: the part has no such joint.
 */
export function carriedBy(def: PartDef, joint: string): ((input: PoseInput) => { p: Vec3Tuple; q: QuatTuple; moved: boolean }) | null {
  const { form } = def;
  if (!form?.joints.some((j) => j.id === joint)) return null;
  const rest = jointPose(form, joint, null, { p: v3.zero(), q: quat.identity() });
  const now = { p: v3.zero(), q: quat.identity() };
  return ({ channels }) => {
    jointPose(form, joint, channels ?? null, now);
    const q = quat.mul(now.q, quat.conj(rest.q));
    const p = v3.sub(now.p, quat.rotate(q, rest.p));
    return { p: [p.x, p.y, p.z], q: [q.x, q.y, q.z, q.w], moved: Math.abs(p.x) + Math.abs(p.y) + Math.abs(p.z) > 1e-4 || Math.abs(q.w) < 1 - 1e-9 };
  };
}

export interface PoseOpts {
  /** It hangs on a joint that has carried it from where it is at rest. */
  moved?: boolean;
  /** Temperature of this item, K (the feature uses the larger of this and the part's skin temperature). */
  temperature?: number;
  /** This item never glows with heat, whatever the part's temperature (glazing, lamp lenses). */
  cold?: boolean;
  /** Dithered coverage 0..1 of this item (1 = solid): layers that thin out, such as rime on a tank. */
  fade?: number;
  castShadow?: boolean;
  /** Multiplier on the material's emissive luminance (lamps). */
  emissive?: number;
  /** Per-item overrides of the part-wide soot / frost levels. */
  soot?: number;
  frost?: number;
  scale?: Vec3Tuple;
  /** Glass one looks out through: not drawn while the eye is within the part. */
  pane?: boolean;
}

/** Receives one draw item: model name, position and rotation in the part frame (null = identity). */
export type PoseSink = (model: string, pos: Vec3Tuple | null, rot: QuatTuple | null, opts?: PoseOpts) => void;

export interface PartLight {
  /** Position in the part frame, m. */
  pos: Vec3Tuple;
  /** Second end point of a line light (a bank of lamps, a beam's lit column); absent = a point light. */
  end?: Vec3Tuple;
  /** Linear-sRGB colour times luminous intensity, cd (on the beam axis for a spot). */
  intensity: Vec3Tuple;
  range: number;
  /** A spot: unit beam axis in the part frame (the direction the light travels). */
  dir?: Vec3Tuple;
  /** A spot's half angles [inner, outer], radians (full inside inner, none past outer). */
  cone?: [number, number];
  /** Radius of the emitting face, m (a lamp bank, a lens). */
  radius?: number;
  /** A spot that casts shadows (the core shadows the two brightest at the camera). */
  castShadow?: boolean;
}

export interface PartVisual {
  models: Record<string, PartModel>;
  /**
   * Emits the part's items as they stand now. An item is known from picture to picture by its place in the list (its level,
   * and where it stood, for the resolve): what is there only at times comes last.
   */
  pose(input: PoseInput, emit: PoseSink): void;
  /** Local lights of the part for a state (floodlights when the lamp is on). */
  lights?(input: PoseInput): PartLight[];
  /**
   * Seconds of full-throttle firing after which the part's engine has sooted it (and the stage it is
   * mounted on) completely. Absent or 0: the part has no engine, or one that burns clean.
   */
  sootSeconds?: number;
  /**
   * The radiatively cooled wall of the part's engine nozzle, whose temperature the vessel feature keeps in
   * `PartAnim.nozzleTemp` by its law (nozzleHeat.ts). Absent: the part has no such wall (nozzleTemp stays 0).
   */
  nozzle?: NozzleWall;
}

export type PartGenerator = (ctx: GenContext) => PartVisual;

/** Typed access to generator parameters with defaults and range checks. */
export class Params {
  constructor(
    private readonly p: VisualParams,
    private readonly where: string,
  ) {}
  num(key: string, fallback?: number): number {
    const v = this.p[key];
    if (v === undefined) {
      if (fallback === undefined) throw new Error(`${this.where}: missing numeric parameter "${key}"`);
      return fallback;
    }
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`${this.where}: parameter "${key}" must be a number`);
    return v;
  }
  str(key: string, fallback?: string): string {
    const v = this.p[key];
    if (v === undefined) {
      if (fallback === undefined) throw new Error(`${this.where}: missing string parameter "${key}"`);
      return fallback;
    }
    if (typeof v !== 'string') throw new Error(`${this.where}: parameter "${key}" must be a string`);
    return v;
  }
  bool(key: string, fallback = false): boolean {
    const v = this.p[key];
    if (v === undefined) return fallback;
    if (typeof v !== 'boolean') throw new Error(`${this.where}: parameter "${key}" must be a boolean`);
    return v;
  }
}

/** Static part: one 'body' model at the part origin. */
export function staticPose(_input: PoseInput, emit: PoseSink): void {
  emit('body', null, null);
}

/** Type guard helpers for module states. */
export function moduleOf<M extends PosedModule, T extends M['type']>(modules: readonly M[], type: T, nth = 0): Extract<M, { type: T }> | null {
  let k = 0;
  for (const m of modules) {
    if (m.type === type) {
      if (k === nth) return m as Extract<M, { type: T }>;
      k++;
    }
  }
  return null;
}

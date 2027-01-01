/**
 * A SETTLEMENT IN THE WAY: the solids of its document where they are at an instant, for hulls that run into them and for feet, pads
 * and wheels that stand on them. It turns with its body and feels nothing.
 *
 * ONE FUNCTION SAYS WHERE A PIECE OF A SETTLEMENT IS AND HOW IT MOVES (`frameOf`): from the document, the drives and the tick. The
 * server and a page that hold the same have the same walls to the bit.
 */
import { PHYSICS_DT } from '@/core/contracts/defs';
import type { FormDef, PartChannels } from '@/core/contracts/form';
import type { FrameState, Pose } from '@/core/contracts/frames';
import type { SettlementId } from '@/core/contracts/ids';
import type { JointDrive } from '@/core/contracts/settlement';
import { drivePose, driveTime } from '@/core/form/drive';
import { jointPose } from '@/core/form/pose';
import { mat3 } from '@/core/math/mat';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { stateOfPoses } from '../frames/ref';
import { type PlacedDevice, placeDevices, toDevice } from '../support/devices';
import { holdHere } from '../support/hold';
import { boxTree, treeOverlap } from '../support/set';
import { NO_ZONE, type BoxTree, type SupportGroup } from '../support/types';
import type { Placed, Stand } from '../support/world';
import { colliderSet, type ColliderSet } from '../vessel/collide/colliders';
import { BOX, newClosest, newPiece, partedBeyond, pieceDistance, transformPiece, type Piece } from '../vessel/collide/convex';
import type { PartRuntime, Vessel } from '../vessel/types';
import { addBox, emptyBox } from './build';
import type { Fixture, SettlementBody, SettlementSolid } from './types';

/** Contact sub-steps of a tick, and the length of one, s. */
const SUBSTEPS = 4;
const SUB = PHYSICS_DT / SUBSTEPS;
/** The states of a frame are asked for from three ticks back to the end of this one. */
const FIRST_SUB = -12;
/** Either side of an instant, s: how a joint moves is taken from where it is there. */
const LOOK = SUB / 4;

/** Solids of a module that move as one. */
interface Mould {
  /** Its name beside a vessel's in the record of a tick's impacts. */
  name: string;
  /** In the axes of the module, or of the joint that moves it; `part` of a piece is its place in `Cast.targets`. */
  set: ColliderSet;
  /** Where the joint is in the module at a tick (which may lie inside one); null: these solids stand still in it. */
  joint: ((tick: number) => Pose) | null;
  /** Round the solids, in the axes of `set`: least x, y, z and greatest. */
  bounds: ArrayLike<number>;
}
export interface Shell extends Mould {
  solid: Solid;
  block: Block;
  states: (FrameState | undefined)[];
}

/** What a module is made into, whichever revision of the document it is found in. */
interface Cast {
  shells: Mould[];
  /** What a blow can fall on: the module's parts in the order of its sets, then each part again for every zone of it. */
  targets: Target[];
  /** Everything of it, on all the ways its joints go: least x, y, z and greatest, in its own axes. */
  box: Float64Array;
  runs: Run[];
  /** Its solids for feet and wheels: in its own axes, or in those of the shell that moves. */
  floors: { frame: Placed['frame']; group: SupportGroup; at: Pose | Mould }[];
}

/** The ticks between which one of a module's joints is under way. */
export interface Run {
  from: number;
  to: number;
}

/** A part of a module, or a zone of one ('' = the rest of it). */
export interface Target {
  of: PartRuntime;
  zone: string;
}

/** A module as others run into it. */
export interface Block {
  module: SettlementSolid;
  targets: readonly Target[];
  /** On all the ways its joints go. */
  box: Float64Array;
  runs: readonly Run[];
  shells: readonly Shell[];
}

export interface Solid {
  id: SettlementId;
  blocks: Block[];
  /** Over the blocks, in the axes of the body. */
  tree: BoxTree;
  centre: Vec3;
  radius: number;
  /** For whoever stands on it. */
  stand: Stand;
  states: (FrameState | undefined)[];
  /** Every shell, and the joints that carry nothing but a face to drive on. */
  moved: Shell[];
  now: Instant | null;
}

/** The start of a tick over a body: its attitude and its spin, island axes. */
export interface Instant {
  tick: number;
  q: Quat;
  spin: Vec3;
}

const zoneOf = (part: PartRuntime, zone: number): string => (zone === NO_ZONE ? '' : (part.def.zones?.[zone]?.id ?? ''));

// -------------------------------------------------------------------------------------------------------- joints

const driveFor = (drives: readonly JointDrive[], craft: string, part: string, joint: string): JointDrive | undefined => drives.find((d) => d.joint === joint && d.key.part === part && d.key.craft === craft);

/** The channels of a part's joints at a tick, or a share of the way of each: where its drive has it, or where its module left it. */
function channelsOf(craft: string, part: PartRuntime, drives: readonly JointDrive[]): { moving: ReadonlySet<string>; runs: Run[]; at(tick: number): PartChannels; along(share: number): PartChannels } {
  const names: string[] = [];
  const laws: ((tick: number) => number)[] = [];
  const ways: ((share: number) => number)[] = [];
  const moving = new Set<string>();
  const runs: Run[] = [];
  part.def.modules.forEach((m, i) => {
    const state = part.modules[i]!;
    if (m.type !== 'drive' || state.type !== 'drive') return;
    const joint = part.def.form?.joints.find((j) => j.id === m.joint);
    if (joint === undefined) return;
    const drive = driveFor(drives, craft, part.instanceId, m.joint);
    names.push(joint.channel);
    if (drive === undefined || drive.from === drive.to) {
      const q = drive === undefined ? state.to : drive.to;
      laws.push(() => q);
      ways.push(() => q);
      return;
    }
    moving.add(joint.channel);
    if ('tick' in drive.at) runs.push({ from: drive.at.tick, to: drive.at.tick + driveTime(drive, m.soft) / PHYSICS_DT });
    laws.push((tick) => drivePose(drive, m.soft, { tick }).q);
    ways.push((share) => drive.from + (drive.to - drive.from) * share);
  });
  return { moving, runs, at: (tick) => ({ names, values: Float64Array.from(laws, (law) => law(tick)) }), along: (share) => ({ names, values: Float64Array.from(ways, (way) => way(share)) }) };
}

const newPose = (): Pose => ({ p: v3.zero(), q: quat.identity() });
const chain = (a: Pose, b: Pose): Pose => ({ p: v3.add(a.p, quat.rotate(a.q, b.p)), q: quat.normalize(quat.mul(a.q, b.q)) });

// -------------------------------------------------------------------------------------------------------- blocks

/** How finely the way of a joint is looked along for the box about it. */
const WAY_LOOKS = 8;

function castOf(id: SettlementId, module: SettlementSolid, drives: readonly JointDrive[]): Cast {
  const cast: Cast = { shells: [], targets: module.sets.map(({ of }) => ({ of, zone: '' })), box: emptyBox(), runs: [], floors: [] };
  const still: Piece[] = [];
  const target = (index: number, zone: string): number => {
    if (zone === '') return index;
    const { of } = module.sets[index]!;
    const k = cast.targets.findIndex((t, i) => i >= module.sets.length && t.of === of && t.zone === zone);
    return k >= 0 ? k : cast.targets.push({ of, zone }) - 1;
  };
  const moving: Mould[] = [];
  module.sets.forEach(({ part, of, set, p, q }, index) => {
    const form = of.def.form ?? undefined;
    const channels = channelsOf(module.craft, of, drives);
    cast.runs.push(...channels.runs);
    const rest = channels.at(0);
    for (const g of set.groups) {
      const joint = g.joint === 0 ? null : form!.joints[g.joint - 1]!.id;
      const frame = { kind: 'part' as const, craft: module.craft, part, ...(joint === null ? {} : { joint }) };
      const at = (c: PartChannels): Pose => (joint === null ? { p, q } : chain({ p, q }, jointPose(form!, joint, c, newPose())));
      const partAt = (k: number): number => target(index, zoneOf(of, g.zone[k]!));
      if (!moves(form, joint, channels.moving)) {
        const own = at(rest);
        const R = mat3.fromQuat(own.q);
        g.pieces.forEach((x, k) => still.push({ ...transformPiece(x, R, own.p.x, own.p.y, own.p.z, newPiece()), part: partAt(k) }));
        if (g.pieces.length > 0) addBox(g.tree.bounds, R, own.p, cast.box);
        cast.floors.push({ frame, group: g, at: own });
        continue;
      }
      const mould: Mould = { name: `${id}#${module.craft}/${part}.${joint}`, set: colliderSet(g.pieces.map((x, k) => ({ ...x, part: partAt(k) }))), joint: (tick) => at(channels.at(tick)), bounds: g.tree.bounds };
      cast.floors.push({ frame, group: g, at: mould });
      if (g.pieces.length === 0) continue;
      moving.push(mould);
      for (let n = 0; n <= WAY_LOOKS; n++) {
        const own = at(channels.along(n / WAY_LOOKS));
        addBox(g.tree.bounds, mat3.fromQuat(own.q), own.p, cast.box);
      }
    }
  });
  if (still.length > 0) cast.shells.push({ name: `${id}#${module.craft}`, set: colliderSet(still), joint: null, bounds: cast.box });
  cast.shells.push(...moving);
  return cast;
}

/** Something on the way from a joint to its part is under way. */
function moves(form: FormDef | undefined, joint: string | null, moving: ReadonlySet<string>): boolean {
  for (let j = joint ?? ''; j !== ''; ) {
    const def = form!.joints.find((x) => x.id === j)!;
    if (moving.has(def.channel)) return true;
    j = def.parent;
  }
  return false;
}

/** By the solids a module is made of: a change of a town makes anew only what it changed. */
const casts = new WeakMap<object, { said: string; cast: Cast }>();

function castFor(id: SettlementId, module: SettlementSolid, drives: readonly JointDrive[]): Cast {
  const own = drives.filter((d) => d.key.craft === module.craft);
  const said = JSON.stringify([id, module.craft, own]);
  const had = casts.get(module.sets);
  if (had !== undefined && had.said === said) return had.cast;
  const cast = castOf(id, module, own);
  casts.set(module.sets, { said, cast });
  return cast;
}

const NO_DRIVES: readonly JointDrive[] = [];
/** Every island over a settlement counts its drives in ticks of its own, so the list is its own; without drives they share one solid. */
const undriven = new WeakMap<SettlementBody, Solid>();
const driven = new WeakMap<readonly JointDrive[], { body: SettlementBody; solid: Solid }>();

/** The solids of a settlement with its joints where `drives` have them. Kept with the body and the list. */
export function solidOf(id: SettlementId, body: SettlementBody, drives: readonly JointDrive[]): Solid {
  if (drives.length === 0) {
    let s = undriven.get(body);
    if (s === undefined) undriven.set(body, (s = made(id, body, NO_DRIVES)));
    return s;
  }
  const had = driven.get(drives);
  if (had !== undefined && had.body === body) return had.solid;
  const solid = made(id, body, drives);
  driven.set(drives, { body, solid });
  return solid;
}

function made(id: SettlementId, body: SettlementBody, drives: readonly JointDrive[]): Solid {
  const { centre } = body;
  const solid: Solid = { id, blocks: [], tree: body.tree, centre, radius: body.radius, stand: { carrier: -1, at: () => null, placed: [] }, states: [], moved: [], now: null };
  const placed: Placed[] = [];
  const devices: PlacedDevice[] = [];
  const boxes = body.modules.map((module) => {
    const cast = castFor(id, module, drives);
    const block: Block = { module, targets: cast.targets, box: cast.box, runs: cast.runs, shells: [] };
    const shells = new Map(cast.shells.map((m) => [m, { ...m, solid, block, states: [] } satisfies Shell]));
    block.shells = [...shells.values()];
    solid.moved.push(...block.shells);
    solid.blocks.push(block);
    const own = { p: v3.sub(module.p, centre), q: module.q };
    for (const { frame, group, at } of cast.floors) {
      if ('set' in at) {
        // (A joint with patches and no solids has a place of its own too.)
        let shell = shells.get(at);
        if (shell === undefined) solid.moved.push((shell = { ...at, solid, block, states: [] }));
        const track = shell;
        placed.push({ frame, group, p: v3.zero(), q: quat.identity(), at: (sub) => frameOf(track, sub) });
      } else {
        const { p, q } = chain(own, at);
        placed.push({ frame, group, p, q });
      }
    }
    for (const { part, of, p, q } of module.sets) {
      const at = chain(own, { p, q });
      devices.push(...placeDevices(of.def, module.craft, part, at.p, at.q));
    }
    const out = emptyBox();
    if (cast.box[0]! <= cast.box[3]!) addBox(cast.box, mat3.fromQuat(module.q), module.p, out);
    return out;
  });
  const { x, y, z } = centre;
  for (const b of boxes) if (b[0]! <= b[3]!) solid.radius = Math.max(solid.radius, Math.hypot(Math.max(x - b[0]!, b[3]! - x), Math.max(y - b[1]!, b[4]! - y), Math.max(z - b[2]!, b[5]! - z)));
  solid.tree = boxTree(boxes.length, (i, out) => out.set(boxes[i]!));
  solid.stand = { carrier: -1, at: (sub) => middleOf(solid, sub), placed, devices };
  return solid;
}

// -------------------------------------------------------------------------------------------------- where it is

/** Everything asked of the settlement until the next `aim` is asked in the tick that begins at `now`. */
export function aim(solid: Solid, now: Instant): void {
  if (solid.now === now) return;
  solid.now = now;
  solid.states.length = 0;
  for (const s of solid.moved) s.states.length = 0;
}

const NO_MOTION: FrameState = { o: v3.zero(), r: quat.identity(), v: v3.zero(), w: v3.zero() };

/** A thing at `m` in the axes of the body (`v` against them), in island axes. */
function onBody(now: Instant, sub: number, m: FrameState): FrameState {
  const { spin } = now;
  const tau = sub * SUB;
  const turned = tau === 0 ? now.q : quat.mul(quat.fromRotVec(v3.scale(spin, tau)), now.q);
  const o = quat.rotate(turned, m.o);
  const r = quat.normalize(quat.mul(turned, m.r));
  return { o, r, v: v3.add(v3.cross(spin, o), quat.rotate(turned, m.v)), w: v3.add(quat.rotateInv(r, spin), m.w) };
}

/** The settlement's own axes: the body's, about its middle. */
function middleOf(solid: Solid, sub: number): FrameState {
  return (solid.states[sub - FIRST_SUB] ??= onBody(solid.now!, sub, { ...NO_MOTION, o: solid.centre }));
}

/** Where a shell is at a sub-step of the tick, and how it moves: the axes its solids are given in. */
export function frameOf(shell: Shell, sub: number): FrameState {
  const have = shell.states[sub - FIRST_SUB];
  if (have !== undefined) return have;
  const now = shell.solid.now!;
  const { p, q } = shell.block.module;
  let m: FrameState = { ...NO_MOTION, o: p, r: q };
  if (shell.joint !== null) {
    // (Its way is taken in the axes of the module, where the numbers are small.)
    const t = now.tick + sub / SUBSTEPS;
    const j = stateOfPoses(shell.joint(t - LOOK / PHYSICS_DT), shell.joint(t), shell.joint(t + LOOK / PHYSICS_DT), LOOK);
    m = { o: v3.add(p, quat.rotate(q, j.o)), r: quat.mul(q, j.r), v: quat.rotate(q, j.v), w: j.w };
  }
  return (shell.states[sub - FIRST_SUB] = onBody(now, sub, m));
}

// ------------------------------------------------------------------------------------------------------ in reach

const met: number[] = [];

/** The modules whose boxes come within `reach` of the point `at` (axes of the body), by their place in the document, into `out`. */
export function blocksNear(solid: Solid, at: Vec3, reach: number, out: Block[]): number {
  out.length = 0;
  if (v3.dist(at, solid.centre) > solid.radius + reach) return 0;
  const n = treeOverlap(solid.tree, at.x, at.y, at.z, reach, reach, reach, met);
  for (let k = 0; k < n; k++) {
    const b = solid.blocks[met[k]!]!;
    if (distanceTo(b, at) <= reach) out.push(b);
  }
  return out.length;
}

/** From a point (axes of the body) to the box about a module; 0 inside. */
export function distanceTo(block: Block, at: Vec3): number {
  const { box: b, module } = block;
  const l = quat.rotateInv(module.q, v3.sub(at, module.p));
  return Math.hypot(Math.max(b[0]! - l.x, 0, l.x - b[3]!), Math.max(b[1]! - l.y, 0, l.y - b[4]!), Math.max(b[2]! - l.z, 0, l.z - b[5]!));
}

/** From a point (axes of the body) to the nearest device of a type in some settlements, m; Infinity: they have none. */
export function toNearest(fixtures: readonly Fixture[], type: string, at: Vec3): number {
  let least = Infinity;
  for (const { id, body, drives } of fixtures) {
    if (body === null || v3.dist(at, body.centre) - body.radius >= least) continue;
    const p = v3.sub(at, body.centre);
    for (const d of solidOf(id, body, drives).stand.devices!) if (d.type === type) least = Math.min(least, toDevice(d, p));
  }
  return least;
}

const stack = new Int32Array(256);
const boxed = newPiece();
boxed.kind = BOX;
const boxIn = newPiece();
const closest = newClosest();

/** Some solid of a craft may come within `reach` of a box, by default the one about a whole module. The craft stands at `at`, turned by `turn`, in the axes of the body. */
export function mayTouch({ box: b, module }: { box: ArrayLike<number>; module: Pose }, craft: ColliderSet, at: Vec3, turn: Quat, reach: number): boolean {
  if (craft.pieces.length === 0) return false;
  const t = quat.rotateInv(module.q, v3.sub(at, module.p));
  const R = mat3.fromQuat(quat.mul(quat.conj(module.q), turn));
  const { spheres: s, left, right } = craft;
  let laid = false;
  let top = 1;
  stack[0] = 0;
  while (top > 0) {
    const k = stack[--top]!;
    const x = s[4 * k]!;
    const y = s[4 * k + 1]!;
    const z = s[4 * k + 2]!;
    const px = R[0] * x + R[1] * y + R[2] * z + t.x;
    const py = R[3] * x + R[4] * y + R[5] * z + t.y;
    const pz = R[6] * x + R[7] * y + R[8] * z + t.z;
    const dx = Math.max(b[0]! - px, 0, px - b[3]!);
    const dy = Math.max(b[1]! - py, 0, py - b[4]!);
    const dz = Math.max(b[2]! - pz, 0, pz - b[5]!);
    const r = s[4 * k + 3]! + reach;
    if (dx * dx + dy * dy + dz * dz > r * r) continue;
    if (left[k]! < 0) {
      if (!laid) {
        // (The box as the craft sees it, for the few that come this near.)
        boxed.cx = (b[0]! + b[3]!) / 2;
        boxed.cy = (b[1]! + b[4]!) / 2;
        boxed.cz = (b[2]! + b[5]!) / 2;
        boxed.hu = (b[3]! - b[0]!) / 2;
        boxed.hh = (b[4]! - b[1]!) / 2;
        boxed.hw = (b[5]! - b[2]!) / 2;
        boxed.bound = Math.hypot(boxed.hu, boxed.hh, boxed.hw);
        const T = mat3.transpose(R);
        transformPiece(boxed, T, -(T[0] * t.x + T[1] * t.y + T[2] * t.z), -(T[3] * t.x + T[4] * t.y + T[5] * t.z), -(T[6] * t.x + T[7] * t.y + T[8] * t.z), boxIn);
        laid = true;
      }
      const p = craft.pieces[-1 - left[k]!]!;
      if (!partedBeyond(p, boxIn, reach) && pieceDistance(p, boxIn, closest) <= reach) return true;
      continue;
    }
    stack[top++] = right[k]!;
    stack[top++] = left[k]!;
  }
  return false;
}

/** Some joint of the module is under way between two ticks. */
export const underWay = (block: Block, from: number, to: number): boolean => block.runs.some((r) => r.from < to && r.to > from);

/**
 * What a joint of a module moves between two ticks may come within `reach` of a craft on its way. The craft stands at `at`, turned by
 * `turn`, in the axes of the body. Few ticks: the way of a corner is taken for a straight one.
 */
export function mayBeMet(block: Block, craft: ColliderSet, at: Vec3, turn: Quat, from: number, to: number, reach: number): boolean {
  if (!underWay(block, from, to)) return false;
  for (const { joint, bounds: b } of block.shells) {
    if (joint === null) continue;
    const [first, last] = [joint(from), joint(to)];
    let way = 0;
    for (let k = 0; k < 8; k++) {
      const c = { x: b[k & 1 ? 3 : 0]!, y: b[k & 2 ? 4 : 1]!, z: b[k & 4 ? 5 : 2]! };
      way = Math.max(way, v3.dist(v3.add(first.p, quat.rotate(first.q, c)), v3.add(last.p, quat.rotate(last.q, c))));
    }
    if (way > 0 && mayTouch({ box: b, module: chain(block.module, first) }, craft, at, turn, reach + way)) return true;
  }
  return false;
}

/** How far a ball about `at` (axes of the body) is over the roof of a module, m, less than 0 beside it lower down; Infinity where it is not over it. */
export function heightOver(block: Block, at: Vec3, radius: number): number {
  const { box: b, module } = block;
  const l = quat.rotateInv(module.q, v3.sub(at, module.p));
  const up = quat.rotateInv(module.q, v3.normalize(at));
  const roof = Math.max(up.x * b[0]!, up.x * b[3]!) + Math.max(up.y * b[1]!, up.y * b[4]!) + Math.max(up.z * b[2]!, up.z * b[5]!);
  const d = v3.new(Math.max(l.x - b[3]!, 0) + Math.min(l.x - b[0]!, 0), Math.max(l.y - b[4]!, 0) + Math.min(l.y - b[1]!, 0), Math.max(l.z - b[5]!, 0) + Math.min(l.z - b[2]!, 0));
  return v3.len(v3.reject(d, up)) > radius ? Infinity : v3.dot(l, up) - roof - radius;
}

// ---------------------------------------------------------------------------------------------------------- blows

/** Heavier than anything that flies, kg: what a module is fixed to does not give. */
const IMMOVABLE = 1e30;

/** A module as the law of collisions asks for the other party: held on its body, whatever strikes it. */
export function heldOf(block: Block): Vessel {
  return { id: block.module.craft, parts: block.targets.map((t) => t.of), hold: holdHere('fixed'), mp: { mass: IMMOVABLE } } as unknown as Vessel;
}

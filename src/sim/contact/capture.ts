/**
 * Docking ports as geometry and as an island item:
 * the frame of a port, the capture envelope measured between two port frames, and the form in which the
 * island keeps what stands between two ports (`CaptureConstraint.state`).
 *
 * THE PORT FRAME of a `dockingPort` module: the point of its attach node (the mating face), the node's
 * outward direction `n`, and the roll reference `u`: the part's +X axis projected onto the face (its +Z axis
 * when +X lies along `n`), all in VES. `linkRoll` of the vessel package measures a docked link by the same
 * reference.
 *
 * THE MEASURE between port A (the first vessel's) and port B, with `d` the vector from A's face point to B's
 * and `vRel` the velocity of B's face point relative to A's:
 *   axial gap `d . nA`; lateral offset `|d - (d . nA) nA|`; misalignment `angle(-nA, nB)`;
 *   roll: the angle from `uA` to `uB` about `nA`, less the nearest multiple of the roll step (step 0 = any
 *   roll: no error); closing speed `-vRel . nA`; lateral speed `|vRel - (vRel . nA) nA|`; rate `|wB - wA|`.
 * ROLL ZERO is where the two ports' roll references coincide (one port is the other turned half round about
 * its own +X axis); the allowed positions are the multiples of `capture.rollStepDeg` from there. The measure
 * is the same from either side (a face-to-face pair turned about has the same roll).
 * TWO KEYED PORTS (both have an `up`, `meeting`) are measured by their ups and have ONE allowed position, up beside up.
 * (By the parts' x axes two upright doors that face each other would read half a turn apart.)
 *
 * Only DIFFERENCES of the two vessels' states enter: in an island frame about a reference orbit, at 30 AU as
 * in low orbit, every number is metres between the two craft.
 */
import type { DockingPortModuleDef, PartDef } from '@/core/contracts/defs';
import type { CaptureLimit } from '@/core/contracts/sim';
import { facesFit, facesOf, type PartFace } from '@/core/defs/sockets';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { PartRuntime, Vessel } from '../vessel/types';

/** A port's mating face in VES: the face point, the outward unit direction, the unit roll reference in the face. */
export interface PortFrame {
  pos: Vec3;
  n: Vec3;
  u: Vec3;
}

/** The frame of port module `module` of a part (which must carry the module's attach node). */
export function portFrame(part: PartRuntime, module: DockingPortModuleDef): PortFrame {
  const node = part.def.attachNodes.find((x) => x.id === module.node);
  if (!node) throw new Error(`part "${part.instanceId}" (${part.def.id}): its docking port names the attach node "${module.node}", which the part does not have`);
  const n = v3.normalize(quat.rotate(part.rot, { x: node.dir[0], y: node.dir[1], z: node.dir[2] }));
  let u = v3.reject(quat.rotate(part.rot, { x: 1, y: 0, z: 0 }), n);
  if (v3.len(u) < 1e-6) u = v3.reject(quat.rotate(part.rot, { x: 0, y: 0, z: 1 }), n);
  const p = quat.rotate(part.rot, { x: node.pos[0], y: node.pos[1], z: node.pos[2] });
  return { pos: { x: p.x + part.pos.x, y: p.y + part.pos.y, z: p.z + part.pos.z }, n, u: v3.normalize(u) };
}

/** A port as a face of its part. */
function faceOf(def: PartDef, module: DockingPortModuleDef): PartFace {
  const face = facesOf(def).find((f) => f.port && f.node === module.node);
  if (!face) throw new Error(`${def.id}: its docking port names the attach node "${module.node}", which the part does not have`);
  return face;
}

/** How two ports are judged against each other: the frame of each, and the envelope of the pair with its roll step. */
export function meeting(a: PartRuntime, pa: DockingPortModuleDef, b: PartRuntime, pb: DockingPortModuleDef): { fa: PortFrame; fb: PortFrame; envelope: DockingPortModuleDef['capture'] } {
  const fa = portFrame(a, pa);
  const fb = portFrame(b, pb);
  const envelope = pairEnvelope(pa, pb);
  const upA = faceOf(a.def, pa).up;
  const upB = faceOf(b.def, pb).up;
  if (upA === null || upB === null) return { fa, fb, envelope };
  const upright = (f: PortFrame, p: PartRuntime, up: Vec3): PortFrame => ({ ...f, u: v3.normalize(v3.reject(quat.rotate(p.rot, up), f.n)) });
  return { fa: upright(fa, a, upA), fb: upright(fb, b, upB), envelope: { ...envelope, rollStepDeg: 360 } };
}

/** What stands between two port frames (the header has each definition). Lengths m, speeds m/s, angles rad, rates rad/s. */
export interface PortMeasure {
  axial: number;
  /** The lateral offset as a vector in the frame's axes (B's face point from A's axis), and its length. */
  lateralVec: Vec3;
  lateral: number;
  angle: number;
  /** The roll from A's reference to B's about A's axis, the allowed position nearest to it (a whole number of steps; 0 with step 0), and the error to that position. */
  rollAngle: number;
  rollStep: number;
  roll: number;
  closing: number;
  lateralSpeed: number;
  rate: number;
}

/**
 * The measure between port A of vessel `a` and port B of vessel `b` as the two vessels stand. `r`, `v` of the
 * two are states of ONE frame; `rollStepDeg` is the pair's roll step (0 = any roll). (Of a vessel it reads the
 * pose and the rates alone: the docking instrument of src/sim/view gives it the view's states about the body.)
 */
export function measurePorts(a: Pick<Vessel, 'q' | 'r' | 'v' | 'w'>, fa: PortFrame, b: Pick<Vessel, 'q' | 'r' | 'v' | 'w'>, fb: PortFrame, rollStepDeg: number): PortMeasure {
  const pa = quat.rotate(a.q, fa.pos);
  const pb = quat.rotate(b.q, fb.pos);
  const nA = quat.rotate(a.q, fa.n);
  const nB = quat.rotate(b.q, fb.n);
  const uA = quat.rotate(a.q, fa.u);
  const uB = quat.rotate(b.q, fb.u);
  // d: the difference of the origins first (two states of one frame), then the two lever arms.
  const d = { x: b.r.x - a.r.x + (pb.x - pa.x), y: b.r.y - a.r.y + (pb.y - pa.y), z: b.r.z - a.r.z + (pb.z - pa.z) };
  const axial = v3.dot(d, nA);
  const lateralVec = v3.addScaled(d, nA, -axial);
  const wA = quat.rotate(a.q, a.w);
  const wB = quat.rotate(b.q, b.w);
  const vA = v3.cross(wA, pa);
  const vB = v3.cross(wB, pb);
  const vRel = { x: b.v.x - a.v.x + (vB.x - vA.x), y: b.v.y - a.v.y + (vB.y - vA.y), z: b.v.z - a.v.z + (vB.z - vA.z) };
  const along = v3.dot(vRel, nA);
  const back = v3.neg(nB);
  const angle = Math.atan2(v3.len(v3.cross(nA, back)), v3.dot(nA, back));
  // Roll: both references projected onto A's face.
  const xa = v3.normalize(v3.reject(uA, nA));
  const rb = v3.reject(uB, nA);
  const xb = v3.len(rb) > 1e-9 ? v3.normalize(rb) : xa;
  const rollAngle = Math.atan2(v3.dot(v3.cross(xa, xb), nA), v3.dot(xa, xb));
  const step = rollStepDeg * DEG;
  const rollStep = step > 0 ? Math.round(rollAngle / step) : 0;
  const roll = step > 0 ? rollAngle - rollStep * step : 0;
  return {
    axial,
    lateralVec,
    lateral: v3.len(lateralVec),
    angle,
    rollAngle,
    rollStep,
    roll,
    closing: -along,
    lateralSpeed: v3.len(v3.addScaled(vRel, nA, -along)),
    rate: v3.len(v3.sub(wB, wA)),
  };
}

/** The envelope of a pair of ports: of every limit the tighter of the two ports' (the closing band: the higher floor, the lower ceiling). */
export function pairEnvelope(a: DockingPortModuleDef, b: DockingPortModuleDef): DockingPortModuleDef['capture'] {
  const p = a.capture;
  const q = b.capture;
  return {
    range: Math.min(p.range, q.range),
    maxLateral: Math.min(p.maxLateral, q.maxLateral),
    maxAngleDeg: Math.min(p.maxAngleDeg, q.maxAngleDeg),
    maxRollDeg: Math.min(p.maxRollDeg, q.maxRollDeg),
    // Of two steps that go into each other the wider is the one both ports have.
    rollStepDeg: Math.max(p.rollStepDeg, q.rollStepDeg),
    minClosing: Math.max(p.minClosing, q.minClosing),
    maxClosing: Math.min(p.maxClosing, q.maxClosing),
    maxLateralSpeed: Math.min(p.maxLateralSpeed, q.maxLateralSpeed),
    maxRateDegPerS: Math.min(p.maxRateDegPerS, q.maxRateDegPerS),
  };
}

/** The per-limit flags of a measure against an envelope (true = inside). */
export function withinEnvelope(m: PortMeasure, e: DockingPortModuleDef['capture']): Record<CaptureLimit, boolean> {
  return {
    lateral: m.lateral <= e.maxLateral,
    angle: m.angle <= e.maxAngleDeg * DEG,
    roll: Math.abs(m.roll) <= e.maxRollDeg * DEG,
    closing: m.closing >= e.minClosing && m.closing <= e.maxClosing,
    lateralSpeed: m.lateralSpeed <= e.maxLateralSpeed,
    rate: m.rate <= e.maxRateDegPerS * DEG,
  };
}

/** The order in which a missed capture names its limit: the first of these that is outside. */
export const LIMIT_ORDER: readonly CaptureLimit[] = ['lateral', 'angle', 'roll', 'closing', 'lateralSpeed', 'rate'];

/** The limit a measure misses an envelope by (the first in `LIMIT_ORDER`), or null inside it. */
export function missedLimit(m: PortMeasure, e: DockingPortModuleDef['capture']): CaptureLimit | null {
  const w = withinEnvelope(m, e);
  for (const k of LIMIT_ORDER) if (!w[k]) return k;
  return null;
}

/** Two ports can mate: classes that fit, and genders that do (androgynous with androgynous, active with passive). */
export function portsCompatible(a: PartDef, pa: DockingPortModuleDef, b: PartDef, pb: DockingPortModuleDef): boolean {
  if (!facesFit(faceOf(a, pa), faceOf(b, pb))) return false;
  if (pa.gender === 'androgynous' || pb.gender === 'androgynous') return pa.gender === pb.gender;
  return pa.gender !== pb.gender;
}

// ------------------------------------------------------------------ the island's item between two ports

/**
 * What an island keeps between two ports (`CaptureConstraint`, in the island codec's capture slots):
 *  - 'soft': a soft capture under way (the compliant constraint of the pair pass acts between the two ports);
 *  - 'cooldown': the two ports have just let go of each other (a missed capture, a capture lost, an undock):
 *    neither captures until the cooldown time has passed or the faces are the cooldown distance apart;
 *  - 'strain': a docked link of ONE vessel (`a` = `b`) is loaded beyond its strength; it breaks when that has
 *    lasted the link-break time.
 * `CaptureConstraint.state` is these bytes: [phase, module index of port A, of port B, roll step + 128,
 * float64 gap at capture (little-endian)]. The timers are the slot's own: `ageTicks` since the item was made,
 * `clampTicks` the constraint has been at its clamp (soft) or the link over its strength (strain), in a row;
 * `dwellTicks` inside the hard-dock thresholds, in a row.
 */
export type CapturePhase = 'soft' | 'cooldown' | 'strain';
const PHASES: readonly CapturePhase[] = ['soft', 'cooldown', 'strain'];

export interface CaptureState {
  phase: CapturePhase;
  aModule: number;
  bModule: number;
  rollStep: number;
  /** Axial gap between the faces when the item was made, m (the soft capture retracts it to zero). */
  gap: number;
}

export const CAPTURE_STATE_BYTES = 12;

export function encodeCaptureState(s: CaptureState): Uint8Array {
  const out = new Uint8Array(CAPTURE_STATE_BYTES);
  out[0] = PHASES.indexOf(s.phase);
  out[1] = s.aModule;
  out[2] = s.bModule;
  out[3] = s.rollStep + 128;
  new DataView(out.buffer).setFloat64(4, s.gap, true);
  return out;
}

export function decodeCaptureState(bytes: Uint8Array): CaptureState {
  if (bytes.length < CAPTURE_STATE_BYTES || bytes[0]! >= PHASES.length) throw new Error(`capture state: ${bytes.length} bytes, phase ${bytes[0]}: not a state of this codec`);
  return { phase: PHASES[bytes[0]!]!, aModule: bytes[1]!, bModule: bytes[2]!, rollStep: bytes[3]! - 128, gap: new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getFloat64(4, true) };
}

/**
 * The blob of a `capture` operation: the item's state followed by its three timers (uint32 little-endian:
 * clamp, age, dwell), so that a replica holds the slot as the sender does after the operation.
 */
export function encodeCaptureOp(state: Uint8Array, clampTicks: number, ageTicks: number, dwellTicks: number): Uint8Array {
  const out = new Uint8Array(CAPTURE_STATE_BYTES + 12);
  out.set(state.subarray(0, CAPTURE_STATE_BYTES));
  const view = new DataView(out.buffer);
  view.setUint32(CAPTURE_STATE_BYTES, clampTicks, true);
  view.setUint32(CAPTURE_STATE_BYTES + 4, ageTicks, true);
  view.setUint32(CAPTURE_STATE_BYTES + 8, dwellTicks, true);
  return out;
}

export function decodeCaptureOp(bytes: Uint8Array): { state: Uint8Array; clampTicks: number; ageTicks: number; dwellTicks: number } {
  if (bytes.length !== CAPTURE_STATE_BYTES + 12) throw new Error(`capture operation: a blob of ${bytes.length} bytes, expected ${CAPTURE_STATE_BYTES + 12}`);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { state: bytes.slice(0, CAPTURE_STATE_BYTES), clampTicks: view.getUint32(CAPTURE_STATE_BYTES, true), ageTicks: view.getUint32(CAPTURE_STATE_BYTES + 4, true), dwellTicks: view.getUint32(CAPTURE_STATE_BYTES + 8, true) };
}

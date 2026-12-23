import type { FrameRef, FrameSource, FrameState, Pose } from '../contracts/frames';
import type { DeviceHit, SupportHit, SupportQuery } from '../contracts/support';
import { quat, type Quat } from '../math/quat';
import { v3, type Vec3 } from '../math/vec3';
import { refKey } from './frames';

/** Skin of a box, m: the simulation's boxes are a core and a ball rolled round it. */
const SKIN = 0.01;

/** A solid box that rides in a frame. */
export interface FakeBox {
  frame: FrameRef;
  at: Vec3;
  half: Vec3;
  turn?: Quat;
  surface: number;
}

/** The shape of a box piece of src/sim/vessel/collide, which this layer may not import. */
interface BoxPiece {
  part: number;
  kind: 2;
  cx: number; cy: number; cz: number;
  ax: number; ay: number; az: number;
  ux: number; uy: number; uz: number;
  wx: number; wy: number; wz: number;
  r0: number; r1: number;
  hh: number; hu: number; hw: number;
  pts: null;
  normals: null;
  margin: number;
  bound: number;
  thin: number;
}
export interface FakeNearPiece { piece: BoxPiece; frame: FrameRef; surface: number; v: Vec3; w: Vec3 }
export interface FakeGroundHit { z: number; n: Vec3; surface: number; water: number }

export interface FakeSupport {
  cast(q: SupportQuery, out: SupportHit): boolean;
  gather(ref: FrameRef, centre: Vec3, half: Vec3, sub: number, out: FakeNearPiece[]): number;
  ground(ref: FrameRef, at: Vec3, sub: number, out: FakeGroundHit): boolean;
  devices(type: string, at: Vec3, reach: number, sub: number, out: DeviceHit[]): number;
  react(carrier: number, at: Vec3, force: Vec3): void;
  /** What was laid on carriers, in the order it came. */
  laid: { carrier: number; at: Vec3; force: Vec3 }[];
}

const toIsland = (f: FrameState, p: Vec3): Vec3 => v3.add(f.o, quat.rotate(f.r, p));
const fromIsland = (f: FrameState, p: Vec3): Vec3 => quat.rotateInv(f.r, v3.sub(p, f.o));
/** Velocity of a point of the frame in island axes. */
const velocityAt = (f: FrameState, p: Vec3): Vec3 => v3.add(f.v, quat.rotate(f.r, v3.cross(f.w, p)));

/**
 * SOMETHING TO STAND ON WITHOUT A SIMULATION: boxes that ride in frames, over a flat floor at z = 0 of the island axes. It answers
 * as the island's own support does (`SupportWorld` of src/sim/support/types.ts), exactly and without a tree. The carriers are the
 * craft of the boxes, in the order they first come.
 */
export function fakeSupport(frames: FrameSource, boxes: readonly FakeBox[], floor: { body: string; surface: number; water?: number } | null): FakeSupport {
  const crafts: string[] = [];
  for (const b of boxes) if (b.frame.kind === 'part' && !crafts.includes(b.frame.craft)) crafts.push(b.frame.craft);
  const carrierOf = (ref: FrameRef): number => (ref.kind === 'part' ? crafts.indexOf(ref.craft) : -1);
  const laid: FakeSupport['laid'] = [];

  /** Where a line enters a box, as the distance along it and the face; negative = the start is inside. */
  const enter = (b: FakeBox, from: Vec3, dir: Vec3): { t: number; n: Vec3 } | null => {
    const turn = b.turn ?? quat.identity();
    const p = v3.toTuple(quat.rotateInv(turn, v3.sub(from, b.at)));
    const d = v3.toTuple(quat.rotateInv(turn, dir));
    const h = v3.toTuple(b.half);
    let near = -Infinity;
    let far = Infinity;
    let face = 0;
    for (let k = 0; k < 3; k++) {
      if (Math.abs(d[k]!) < 1e-12) {
        if (Math.abs(p[k]!) > h[k]!) return null;
        continue;
      }
      const t0 = (-Math.sign(d[k]!) * h[k]! - p[k]!) / d[k]!;
      const t1 = (Math.sign(d[k]!) * h[k]! - p[k]!) / d[k]!;
      if (t0 > near) {
        near = t0;
        face = k;
      }
      far = Math.min(far, t1);
    }
    if (near > far || far < 0) return null;
    const s = -Math.sign(d[face]!);
    return { t: near, n: quat.rotate(turn, v3.new(face === 0 ? s : 0, face === 1 ? s : 0, face === 2 ? s : 0)) };
  };

  return {
    laid,
    cast(q, out) {
      let best = q.reach;
      let found = false;
      const take = (t: number, frame: FrameRef, n: Vec3, v: Vec3, surface: number): void => {
        best = t;
        found = true;
        Object.assign(out, { frame, gap: t, at: v3.addScaled(q.from, q.dir, t), n, v, surface, wet: false, carrier: carrierOf(frame) });
      };
      if (floor && q.dir.z < 0 && q.from.z / -q.dir.z <= best) take(q.from.z / -q.dir.z, { kind: 'body', body: floor.body }, v3.unitZ(), v3.zero(), floor.surface);
      for (const b of boxes) {
        const carrier = carrierOf(b.frame);
        const f = frames.at(b.frame, q.sub);
        if (f === null || (carrier >= 0 && carrier === q.self)) continue;
        const hit = enter(b, fromIsland(f, q.from), quat.rotateInv(f.r, q.dir));
        if (hit === null || hit.t > best) continue;
        const at = v3.addScaled(q.from, q.dir, hit.t);
        take(hit.t, b.frame, quat.rotate(f.r, hit.n), velocityAt(f, fromIsland(f, at)), b.surface);
      }
      return found;
    },
    gather(ref, centre, half, sub, out) {
      const me = frames.at(ref, sub);
      if (me === null) return 0;
      let n = 0;
      for (const b of boxes) {
        const f = frames.at(b.frame, sub);
        if (f === null) continue;
        const c = fromIsland(me, toIsland(f, b.at));
        const q = quat.mul(quat.conj(me.r), quat.mul(f.r, b.turn ?? quat.identity()));
        const [u, a, w] = [quat.rotate(q, v3.unitX()), quat.rotate(q, v3.unitY()), quat.rotate(q, v3.unitZ())];
        const reach = (k: 'x' | 'y' | 'z'): number => Math.abs(u[k]) * b.half.x + Math.abs(a[k]) * b.half.y + Math.abs(w[k]) * b.half.z + half[k];
        if (Math.abs(c.x - centre.x) > reach('x') || Math.abs(c.y - centre.y) > reach('y') || Math.abs(c.z - centre.z) > reach('z')) continue;
        const same = refKey(b.frame) === refKey(ref);
        // How the piece moves for somebody who rides the asker's frame.
        const turning = v3.sub(quat.rotate(f.r, f.w), quat.rotate(me.r, me.w));
        const passing = v3.sub(velocityAt(f, fromIsland(f, me.o)), me.v);
        out[n++] = {
          piece: {
            part: 0, kind: 2, cx: c.x, cy: c.y, cz: c.z,
            ax: a.x, ay: a.y, az: a.z, ux: u.x, uy: u.y, uz: u.z, wx: -w.x, wy: -w.y, wz: -w.z,
            r0: 0, r1: 0, hh: b.half.y - SKIN, hu: b.half.x - SKIN, hw: b.half.z - SKIN,
            pts: null, normals: null, margin: SKIN, bound: v3.len(b.half), thin: 2 * Math.min(b.half.x, b.half.y, b.half.z),
          },
          frame: b.frame,
          surface: b.surface,
          v: same ? v3.zero() : quat.rotateInv(me.r, passing),
          w: same ? v3.zero() : quat.rotateInv(me.r, turning),
        };
      }
      return n;
    },
    ground(ref, at, sub, out) {
      const me = frames.at(ref, sub);
      if (floor === null || me === null) return false;
      // The floor's plane met by the frame's own upright through the point.
      const n = quat.rotateInv(me.r, v3.unitZ());
      if (Math.abs(n.z) < 1e-6) return false;
      out.z = at.z - toIsland(me, at).z / n.z;
      out.n = n;
      out.surface = floor.surface;
      out.water = floor.water ?? 0;
      return true;
    },
    devices: () => 0,
    react(carrier, at, force) {
      laid.push({ carrier, at: v3.clone(at), force: v3.clone(force) });
    },
  };
}

/** A frame that never moves. */
export function still(ref: FrameRef, p: Vec3 = v3.zero(), q: Quat = quat.identity()): { ref: FrameRef; at(t: number): Pose } {
  return { ref, at: () => ({ p, q }) };
}

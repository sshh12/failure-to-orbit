/**
 * RINGS CLOSE BY THEMSELVES: when two sides have been joined at one pair of ports, other pairs may stand face to face as well
 * (the last module of a ring touches both its neighbours). They are linked too, so the ring holds from both ends and people walk
 * round it.
 */
import type { AssemblyLink } from '@/core/contracts/assembly';
import type { PartDef } from '@/core/contracts/defs';
import type { DockingPortModuleDef } from '@/core/contracts/modules';
import { quat } from '@/core/math/quat';
import { DEG, wrapPi } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { portFrame } from '@/sim/contact/capture';
import type { PartRuntime } from '@/sim/vessel/types';
import type { Assembly } from './types';

/** Two faces that stand like this are one joint, m and rad. */
const FACES = 0.02;
const ASKEW = 0.5 * DEG;

/** What a port mates with: the class of its socket, or the type of a port whose part has no form. */
function classOf(def: PartDef, port: DockingPortModuleDef): { cls: string; mates: readonly string[]; up: readonly [number, number, number] | null } {
  const socket = def.form?.sockets.find((s) => s.id === port.node);
  return { cls: socket?.cls ?? port.portType, mates: socket?.mates ?? [], up: socket?.up ?? null };
}

/** Whether two ports fit each other: one class, or either names the other's. */
export function portsMate(a: PartDef, pa: DockingPortModuleDef, b: PartDef, pb: DockingPortModuleDef): boolean {
  const x = classOf(a, pa);
  const y = classOf(b, pb);
  return x.cls === y.cls || x.mates.includes(y.cls) || y.mates.includes(x.cls);
}

const angle = (a: Vec3, b: Vec3): number => Math.atan2(v3.len(v3.cross(a, b)), v3.dot(a, b));

/** The roll of port b from port a about a's axis when the two stand face to face in a place they may be joined in, else null. */
function meet(a: PartRuntime, pa: DockingPortModuleDef, b: PartRuntime, pb: DockingPortModuleDef): number | null {
  if (!portsMate(a.def, pa, b.def, pb)) return null;
  const fa = portFrame(a, pa);
  const fb = portFrame(b, pb);
  if (v3.dist(fa.pos, fb.pos) > FACES || angle(fa.n, v3.neg(fb.n)) > ASKEW) return null;
  const roll = Math.atan2(v3.dot(v3.cross(fa.u, fb.u), fa.n), v3.dot(fa.u, fb.u));
  const upA = classOf(a.def, pa).up;
  const upB = classOf(b.def, pb).up;
  if (upA !== null && upB !== null) return angle(quat.rotate(a.rot, v3.fromTuple(upA)), quat.rotate(b.rot, v3.fromTuple(upB))) <= ASKEW ? roll : null;
  // Of two steps that go into each other the wider is the one both ports have.
  const step = Math.max(pa.capture.rollStepDeg, pb.capture.rollStepDeg) * DEG;
  return step === 0 || Math.abs(wrapPi(roll - Math.round(roll / step) * step)) <= ASKEW ? roll : null;
}

/**
 * The links that close now: between a free port of the parts before `from` and a free port of the parts from there on, the side that
 * has just come. (Two ports of one side that touch and are not linked were parted on purpose.)
 */
export function ringsToClose(v: Assembly, from: number): AssemblyLink[] {
  const taken = new Set(v.links.filter((l) => l.join !== 'latch').flatMap((l) => [l.a, l.b]));
  const free = v.parts.flatMap((p, i) =>
    p.def.modules.flatMap((port, m) => {
      if (port.type !== 'dockingPort') return [];
      const s = p.modules[m];
      // An adapter has two faces: the link says which part it is at, the port's own state which face.
      const busy = s?.type === 'dockingPort' && (s.state === 'occupied' || s.state === 'soft' || (taken.has(i) && s.state === 'hard'));
      const single = !p.def.modules.some((x, n) => n !== m && x.type === 'dockingPort');
      return busy || (single && taken.has(i)) ? [] : [{ i, p, port }];
    }),
  );
  const out: AssemblyLink[] = [];
  const used = new Set<object>();
  for (const a of free) {
    if (a.i >= from) break;
    for (const b of free) {
      if (b.i < from || used.has(b)) continue;
      const roll = meet(a.p, a.port, b.p, b.port);
      if (roll === null) continue;
      used.add(b);
      out.push({ a: a.i, b: b.i, roll, join: 'mated', gap: 0 });
      break;
    }
  }
  return out;
}

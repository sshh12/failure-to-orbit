/**
 * RINGS CLOSE BY THEMSELVES: when two sides have been joined at one pair of ports, other pairs may stand face to face as well
 * (the last module of a ring touches both its neighbours). They are linked too, so the ring holds from both ends and people walk
 * round it.
 */
import type { AssemblyLink } from '@/core/contracts/assembly';
import type { DockingPortModuleDef } from '@/core/contracts/modules';
import { DEG, wrapPi } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { meeting, portFrame, portsCompatible, type PortFrame } from '@/sim/contact/capture';
import type { PartRuntime } from '@/sim/vessel/types';
import type { Assembly } from './types';

/** Two faces that stand like this are one joint, m and rad. */
const FACES = 0.02;
const ASKEW = 0.5 * DEG;

const angle = (a: Vec3, b: Vec3): number => Math.atan2(v3.len(v3.cross(a, b)), v3.dot(a, b));

const rollBetween = (a: PortFrame, b: PortFrame): number => Math.atan2(v3.dot(v3.cross(a.u, b.u), a.n), v3.dot(a.u, b.u));

/** The roll of port b from port a about a's axis when two faces that touch stand as they may be joined, else null. */
function meet(a: PartRuntime, pa: DockingPortModuleDef, b: PartRuntime, pb: DockingPortModuleDef): number | null {
  if (!portsCompatible(a.def, pa, b.def, pb)) return null;
  const { fa, fb, envelope } = meeting(a, pa, b, pb);
  if (angle(fa.n, v3.neg(fb.n)) > ASKEW) return null;
  const step = envelope.rollStepDeg * DEG;
  const roll = rollBetween(fa, fb);
  if (step > 0 && Math.abs(wrapPi(roll - Math.round(roll / step) * step)) > ASKEW) return null;
  // (It is written down as every dock's is, between the parts' own axes.)
  return rollBetween(portFrame(a, pa), portFrame(b, pb));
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
      return busy || (single && taken.has(i)) ? [] : [{ i, p, port, at: portFrame(p, port).pos }];
    }),
  );
  const out: AssemblyLink[] = [];
  const used = new Set<object>();
  for (const a of free) {
    if (a.i >= from) break;
    for (const b of free) {
      if (b.i < from || used.has(b) || v3.dist(a.at, b.at) > FACES) continue;
      const roll = meet(a.p, a.port, b.p, b.port);
      if (roll === null) continue;
      used.add(b);
      out.push({ a: a.i, b: b.i, roll, join: 'mated', gap: 0 });
      break;
    }
  }
  return out;
}

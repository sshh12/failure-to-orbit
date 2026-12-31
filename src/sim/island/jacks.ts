/**
 * A CRAFT ON ITS JACKS STANDS LEVEL WHATEVER THE GROUND IS LIKE: the ground is looked at under each foot, where the foot will be once
 * the craft is level, and each jack is sent out by as much. Asked of the server's island: only that is sure of the ground.
 */
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { channelsOf } from '../modules';
import { drivenChannels, driveFor, jointAtMark } from '../modules/drive';
import { soleOf } from '../modules/pad';
import { nameOfPart } from '../vessel/ids';
import type { IslandInput } from './api';
import type { IslandImpl } from './island';
import { jointAt } from './joints';
import type { Rec } from './members';
import { envAt } from './reference';

/** What a `joint` input says. */
type JointOrder = Pick<Extract<IslandInput, { kind: 'joint' }>, 'key' | 'joint' | 'to'>;

/** Over the ground a craft stands on jacks where nobody asks for another height, m. */
export const KEEL = 0.6;
/** Two of the ways the jacks go are one, as a cosine: a craft stands on jacks that all go the same way. */
const ONE_WAY = 0.9999;

/** Where each jack of a craft (by its place in its vessel) goes so that the craft stands level, its keel `keel` over the middle of the ground between them; or why it cannot. */
export function level(island: IslandImpl, rec: Rec, craft: number, keel = KEEL): JointOrder[] | string {
  const { vessel: v } = rec;
  const { tick } = island;
  const jacks = v.parts.flatMap((p, part) =>
    p.craft !== craft
      ? []
      : p.def.modules.flatMap((m) => {
          const on = m.type === 'pad' ? jointAtMark(p.def.form, m) : undefined;
          const d = on === undefined ? null : driveFor(p, on);
          if (m.type !== 'pad' || d === null || d.hung.type !== 'slide') return [];
          const sole = v3.add(p.pos, quat.rotate(p.rot, v3.fromTuple(soleOf(p, m, drivenChannels(p, tick)))));
          const [least, most] = m.out ?? d.hung.range ?? [-Infinity, Infinity];
          return [{ part, joint: d.def.joint, sole, least, most, way: wayOf(rec, part, d.hung.parent, d.hung.axis, tick) }];
        }),
  );
  if (jacks.length < 3) return 'It has no jacks';
  const { way } = jacks[0]!;
  if (jacks.some((j) => v3.dot(j.way, way) < ONE_WAY)) return 'Its jacks are not down';
  const up = v3.normalize(v.r);
  // As it will stand: turned about its middle until the jacks point straight down.
  const middle = v3.scale(jacks.reduce((sum, j) => v3.add(sum, j.sole), v3.zero()), 1 / jacks.length);
  const turn = quat.fromTo(quat.rotate(v.q, way), v3.neg(up));
  const at = v3.add(v.r, quat.rotate(v.q, middle));
  const env = envAt(island, rec, island.ut);
  const ground = jacks.map(({ sole }) => {
    const foot = v3.add(at, quat.rotate(turn, quat.rotate(v.q, v3.sub(sole, middle))));
    return env.terrainHeight(quat.rotateInv(env.qFixedToInertial, v3.normalize(foot)));
  });
  const mean = ground.reduce((sum, h) => sum + h, 0) / ground.length;
  const out = jacks.map((j, i) => keel + mean - ground[i]!);
  if (jacks.some((j, i) => !(out[i]! >= j.least && out[i]! <= j.most))) return 'The ground is too uneven for its jacks';
  return jacks.map((j, i) => ({ key: nameOfPart(v, j.part), joint: j.joint, to: out[i]! }));
}

/** Which way a slide goes, in the axes of the vessel. */
function wayOf(rec: Rec, part: number, parent: string, axis: [number, number, number], tick: number): Vec3 {
  const p = rec.vessel.parts[part]!;
  const own = { p: p.pos, q: p.rot };
  return quat.rotate(jointAt(p, own, parent === '' ? undefined : parent, channelsOf(p, tick)).q, v3.fromTuple(axis));
}

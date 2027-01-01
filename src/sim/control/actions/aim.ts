import type { ActionArg, SetPoint } from '@/core/contracts/control';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3Tuple } from '@/core/math/vec3';
import type { PartRuntime } from '../../vessel/types';
import { ON_DECK } from '../../world/strips';
import { put } from './setPoint';
import type { ActionContext, ActionHandler } from './types';

/** How far out of a port the way in to it begins, m. */
const WAY_IN = 10;

/** The way in to a strip begins so far out, m: it says how steep that is, and not how long. */
const GLIDES_FROM = 1000;

/** The places of the way to a thing, in its part's own axes; null when the part has nothing of the kind. */
type Way = (part: PartRuntime, item: string | undefined) => Vec3Tuple[] | null;

const landing: Way = (part, item) => {
  const found = part.def.form?.drive.find((d) => d.role === 'landing' && d.axis !== undefined && d.axis.length > 1 && (item === undefined || d.id === item));
  if (!found) return null;
  const [first, second] = [found.axis![0]!, found.axis![1]!];
  const last = found.axis![found.axis!.length - 1]!;
  const along = v3.sub(v3.fromTuple(second), v3.fromTuple(first));
  const ahead = v3.normalize(along);
  const aim = v3.addScaled(v3.fromTuple(first), ahead, Math.min(found.aim ?? ON_DECK.aim, v3.len(along)));
  const begin = v3.addScaled(v3.addScaled(aim, ahead, -GLIDES_FROM), v3.unitZ(), GLIDES_FROM * Math.tan((found.glide ?? ON_DECK.glideDeg) * DEG));
  return [[begin.x, begin.y, begin.z], [aim.x, aim.y, aim.z], last];
};

/** A berth is where there are fenders to lie against. */
const berth: Way = (part, item) => {
  for (const m of part.def.modules) {
    if (m.type !== 'fender' || (item !== undefined && m.id !== item)) continue;
    const [from, to] = [m.from, m.to].map((id) => part.def.form?.marks.find((x) => x.id === id));
    if (from && to) return [from.at, to.at];
  }
  return null;
};

const WAYS: Readonly<Record<string, Way>> = {
  near: (part) => {
    const port = part.def.attachNodes.find((n) => n.kind === 'dock');
    if (!port) return null;
    const out = v3.addScaled(v3.fromTuple(port.pos), v3.normalize(v3.fromTuple(port.dir)), WAY_IN);
    return [port.pos, [out.x, out.y, out.z]];
  },
  final: landing,
  berth,
};

function pointAt(ctx: ActionContext, set: string, arg: ActionArg): SetPoint | null {
  if (arg.kind !== 'part') return null;
  const part = ctx.find(arg.key);
  const points = part === null ? null : (WAYS[set]?.(part, arg.item) ?? null);
  if (points === null) return null;
  const speed = set === 'final' ? (ctx.vessel.crafts[ctx.craft]!.vehicle.handling?.['approachSpeed'] ?? 0) : 0;
  return { kind: 'path', id: set, frame: { kind: 'part', craft: arg.key.craft, part: arg.key.part }, points, speeds: points.map((_, i) => (i < points.length - 1 ? speed : 0)) };
}

/**
 * A port, a strip or a berth becomes the way the assist follows to it, in the frame of the thing it belongs to. No part: it follows none any
 * more. `stop`: with a way to follow, a speed that is kept from then on is none.
 */
export const aim: ActionHandler = {
  does: 'aim',
  check: (ctx, def, arg) => (arg.kind !== 'none' && pointAt(ctx, String(def.params?.['set']), arg) === null ? 'Nothing there to aim at' : null),
  run(ctx, def, arg) {
    const set = String(def.params!['set']);
    const way = pointAt(ctx, set, arg);
    put(ctx.station, ctx.profile, set, way);
    const stop = def.params?.['stop'];
    if (way !== null && typeof stop === 'string') put(ctx.station, ctx.profile, stop, { kind: 'value', id: stop, value: 0 });
    return null;
  },
};

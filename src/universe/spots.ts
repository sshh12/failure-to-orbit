/**
 * WHERE A PERSON FITS, as far as the directory can tell without stepping anything: on the ground beside what rests there, in the
 * solids of the part they are to stand in, and beside what is at home there. What moves in that part, and what rolls about on it, the
 * island finds out.
 */
import type { PartDef } from '@/core/contracts/defs';
import type { FormDef } from '@/core/contracts/form';
import type { FrameRef } from '@/core/contracts/frames';
import { posesOf } from '@/core/defs/placement';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { fixedPosition } from '@/sim/frames/bodyFrames';
import { setOfForm } from '@/sim/support/set';
import { newClosest, newPiece, pieceDistance, SEGMENT, type Piece } from '@/sim/vessel/collide/convex';
import { findCraft } from './access';
import type { UniverseCore } from './core';
import { groundBetween, restsAs, uprightFoot } from './footprint';
import { crowded, partOf, vehicleOf, type Standing } from './persons';

/** A person whose rules nobody stated: what they stand in and what they step over, m. */
const PLAIN = { r: 0.28, h: 1.8, step: 0.4 };
/** The soles are on a floor that is this near, m. */
const ON_FLOOR = 0.1;
/** Ground this much higher or lower is another place, m. */
const LEVEL = 1;
/** Beside somebody: so far from them, m, and in so many directions. */
const RINGS = [1.2, 2, 2.8];
const SIDES = 8;
/** Clear of whoever stands there already, m. */
const APART = 0.8;

const at = newClosest();

/** A round-ended rod from `from` to `to` metres above the soles. */
function rod(s: Pick<Standing, 'p' | 'up'>, from: number, to: number, r: number): Piece {
  const out = newPiece();
  const c = v3.addScaled(s.p, s.up, (from + to) / 2);
  const hh = Math.max(0, (to - from) / 2);
  return Object.assign(out, { kind: SEGMENT, cx: c.x, cy: c.y, cz: c.z, ax: s.up.x, ay: s.up.y, az: s.up.z, hh, margin: r, bound: hh + r });
}

const solids = new WeakMap<PartDef, Piece[] | null>();

/** What does not move of a part's shape; null: it has none. */
function solidsOf(u: UniverseCore, def: PartDef): Piece[] | null {
  let known = solids.get(def);
  if (known === undefined) {
    known = def.form ? setOfForm(def as PartDef & { form: FormDef }, u.defs.surfaces).groups.filter((g) => g.joint === 0).flatMap((g) => g.pieces.filter((_, i) => g.hullOnly[i] === 0)) : null;
    solids.set(def, known);
  }
  return known;
}

/** The same of the part somebody is to stand in. */
function around(u: UniverseCore, frame: FrameRef): Piece[] | null {
  const def = frame.kind === 'part' && frame.joint === undefined ? partOf(u, frame) : undefined;
  return def ? solidsOf(u, def) : null;
}

const touches = (pieces: readonly Piece[], who: Piece, within = 0): boolean => pieces.some((p) => pieceDistance(p, who, at) <= within);

/** Nothing the directory knows of is where they would stand. */
export function isClear(u: UniverseCore, s: Pick<Standing, 'frame' | 'p' | 'up'>): boolean {
  const { r, h, step } = u.rules.person?.size ?? PLAIN;
  const body = (p: Vec3, up: Vec3): Piece => rod({ p, up }, step + r, h - r, r);
  if (!clearOfHome(u, s, h, body)) return false;
  if (s.frame.kind === 'part') {
    const walls = around(u, s.frame);
    return walls === null || !touches(walls, body(s.p, s.up));
  }
  const { body: on } = s.frame;
  if (u.towns?.hasRoom(on, s.p) === false) return false;
  const { radius } = u.system.body(on);
  const far = v3.len(s.p);
  const me = { id: '', status: 'passive' as const, mergedInto: null, landed: true, bodyId: on, x: Math.asin(s.p.z / far), y: Math.atan2(s.p.y, s.p.x), z: far - radius, radius: r, foot: { reach: uprightFoot(2 * r), on: [], by: [] }, pad: null };
  return u.resting.nearFixed(on, s.p, h).every((id) => {
    const rec = u.vessels.get(id);
    return !rec || groundBetween(radius, me, rec) >= 0;
  });
}

/** The world's things at home, a jeep on its stand or a jet on a deck, are in nobody's list of vessels. */
function clearOfHome(u: UniverseCore, s: Pick<Standing, 'frame' | 'p' | 'up'>, h: number, body: (p: Vec3, up: Vec3) => Piece): boolean {
  const feet = inBody(u, s.frame, s.p);
  const over = feet && inBody(u, s.frame, v3.add(s.p, s.up));
  if (!feet || !over) return true;
  const up = v3.sub(over.p, feet.p);
  return u.roster.near(feet.body, feet.p, h, u.liveTick()).every(({ craft, at: home }) => {
    const vehicle = s.frame.kind === 'part' && s.frame.craft === craft ? null : vehicleOf(u, craft);
    if (!vehicle) return true;
    const p = quat.rotateInv(home.q, v3.sub(feet.p, home.p));
    return posesOf(vehicle, u.defs.parts).every(({ def, pose }) => {
      const walls = solidsOf(u, def);
      return walls === null || !touches(walls, body(quat.rotateInv(pose.rot, v3.sub(p, pose.pos)), quat.rotateInv(pose.rot, quat.rotateInv(home.q, up))));
    });
  });
}

/** The ground or the still sea at a place of a body: a point of its turning axes; null: it is not loaded. */
export function groundAt(u: UniverseCore, body: string, p: Vec3): Vec3 | null {
  const dir = v3.normalize(p);
  const height = u.ground(body, dir);
  return height === null ? null : v3.scale(dir, u.system.body(body).radius + Math.max(height, u.defs.bodies[body]?.ocean?.seaLevel ?? -Infinity));
}

/** The nearest free spots about somebody, on what they stand on. `unloaded`: the ground there is not in yet. */
export function besideOf(u: UniverseCore, who: string, s: Standing): Standing | 'unloaded' | null {
  const right = v3.cross(s.ahead, s.up);
  const floors = around(u, s.frame);
  for (const reach of RINGS) {
    for (let k = 0; k < SIDES; k++) {
      const a = (2 * Math.PI * k) / SIDES;
      let p = v3.addScaled(v3.addScaled(s.p, right, reach * Math.cos(a)), s.ahead, reach * Math.sin(a));
      let { up } = s;
      if (s.frame.kind === 'body') {
        const on = groundAt(u, s.frame.body, p);
        if (on === null) return 'unloaded';
        if (Math.abs(v3.len(on) - v3.len(s.p)) > LEVEL) continue;
        p = on;
        up = v3.normalize(on);
      } else if (!floors || !touches(floors, rod({ p, up }, ON_FLOOR, ON_FLOOR, ON_FLOOR), ON_FLOOR)) continue;
      const spot = { frame: s.frame, p, up, ahead: s.ahead };
      if (!crowded(u, who, spot, APART) && isClear(u, spot)) return spot;
    }
  }
  return null;
}

/** A point of a frame in the axes that turn with a body: of what rests there, or is at home. Null: it flies, or nobody can say. */
export function inBody(u: UniverseCore, frame: FrameRef, p: Vec3): { body: string; p: Vec3 } | null {
  if (frame.kind === 'body') return { body: frame.body, p };
  if (frame.kind !== 'part' || frame.joint !== undefined) return null;
  const found = findCraft(u, frame.craft);
  if (!found) {
    if (u.carriers.of(frame.craft) !== null) return null;
    const home = u.roster.inBody({ frame, p, q: quat.identity(), v: v3.zero(), w: v3.zero() }, u.liveTick());
    return home && { body: home.body, p: home.p };
  }
  const { rec, craft } = found;
  const inCraft = rec.landed && rec.crafts[0] === craft ? ofCraft(u, frame.craft, frame.part, p) : null;
  return inCraft && { body: rec.bodyId, p: v3.add(fixedPosition(rec.x, rec.y, u.system.body(rec.bodyId).radius + rec.z), quat.rotate(restsAs(rec), inCraft)) };
}

/** A point of a part in the axes of its craft, as it was built. */
function ofCraft(u: UniverseCore, craft: string, part: string, p: Vec3): Vec3 | null {
  const vehicle = vehicleOf(u, craft);
  const pose = vehicle ? posesOf(vehicle, u.defs.parts).find((x) => x.placement.id === part)?.pose : undefined;
  return pose ? v3.add(pose.pos, quat.rotate(pose.rot, p)) : null;
}

/** From one point to another, m; null: nobody can say, and so they are not beside each other. */
export function between(u: UniverseCore, a: { frame: FrameRef; p: Vec3 }, b: { frame: FrameRef; p: Vec3 }): number | null {
  if (a.frame.kind === 'part' && b.frame.kind === 'part' && a.frame.craft === b.frame.craft) {
    const [x, y] = [a, b].map(({ frame, p }) => ofCraft(u, (frame as { craft: string }).craft, (frame as { part: string }).part, p));
    return x && y ? v3.dist(x, y) : null;
  }
  const [x, y] = [inBody(u, a.frame, a.p), inBody(u, b.frame, b.p)];
  return x && y && x.body === y.body ? v3.dist(x.p, y.p) : null;
}

/**
 * THE AIRFRAME OF A VESSEL: its wings, tails, fins and the bodies between them, cut into strips and laid out in the vessel's
 * axes (+X starboard, +Y nose, +Z up), with everything that depends on the shape alone worked out once. It is built from all
 * parts together, because a wing may be several parts and because a wing bends the air that a tail of another part meets.
 * A part that is gone takes its strips with it: the airframe is built again from what is left.
 *
 * Surfaces of one craft with one `id` are ONE WING when one of them alone does not reach the `span` it states: then they share
 * the wing's slope and its wake. Surfaces that each reach their span are wings of their own whatever they are called, so four
 * equal fins of one definition stay four fins.
 */
import type { AeroPodDef, AeroSurfaceDef, PartDef } from '@/core/contracts/defs';
import { quat, type Quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3, type Vec3Tuple } from '@/core/math/vec3';

/** What is read of a part: a `PartRuntime` is one. */
export interface AirPart {
  readonly def: Pick<PartDef, 'aero' | 'modules'>;
  readonly craft: number;
  readonly pos: Vec3;
  readonly rot: Quat;
  /** Inside a closed fairing, or one loose panel of a fairing: its surfaces are not in the wind. */
  readonly shielded: boolean;
  readonly panel: object | null;
}

/** A value from outside that moves something of the airframe, by the name a module of craft `craft` publishes it under. */
export interface AirChannel {
  readonly craft: number;
  readonly name: string;
}

/** A propeller or a rotor whose slipstream meets strips: module `mod` of part `part`. */
export interface AirDisc {
  readonly part: number;
  readonly mod: number;
}

export interface Flap {
  readonly channel: number;
  /** Travel at +1 and at -1 of the channel, rad, as this side of the wing moves. */
  readonly plus: number;
  readonly minus: number;
  readonly kind: 'whole' | 'leading' | 'trailing';
  /** Share of a turn of the flap that acts as a turn of the whole chord, before the losses of a large angle. */
  readonly tau: number;
  /** Greatest lift gained: per rad of a leading edge, or as a share of the lift the flap adds. */
  readonly clm: number;
  readonly slotted: boolean;
  /** Drag at a right angle. */
  readonly drag: number;
}

export interface Strip {
  readonly area: number;
  readonly chord: number;
  /** Quarter-chord point; unit chord line, forward; unit normal, the way it lifts. */
  readonly px: number;
  readonly py: number;
  readonly pz: number;
  readonly cx: number;
  readonly cy: number;
  readonly cz: number;
  readonly nx: number;
  readonly ny: number;
  readonly nz: number;
  /** Velocity of the air here per unit circulation of each wing ahead (`Airframe.wings[from]`). */
  readonly wash: readonly { readonly from: number; readonly x: number; readonly y: number; readonly z: number }[];
  /** Share of the slipstream of each disc that blows over the strip, along the disc's axis. */
  readonly slip: readonly { readonly disc: number; readonly x: number; readonly y: number; readonly z: number }[];
}

/** Strips of one wing that share a profile and the flaps: they stall at one angle. */
export interface Section {
  readonly foil: AeroSurfaceDef['airfoil'];
  /** Greatest lift the other way up, above 0. */
  readonly least: number;
  readonly flaps: readonly Flap[];
  /** Channel of the joint it folds about; -1 = it does not fold. */
  readonly fold: number;
  readonly strips: Strip[];
}

export interface Wing {
  readonly sections: readonly Section[];
  /** m2 and m; aspect ratio; share of the ideal wake; tangent and cosine of the sweep. */
  readonly area: number;
  readonly span: number;
  readonly aspect: number;
  readonly e: number;
  readonly tanL: number;
  readonly cosL: number;
  /** Area centre. */
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface Pod {
  readonly def: AeroPodDef;
  readonly channel: number;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  /** Its long axis, unit. */
  readonly ax: number;
  readonly ay: number;
  readonly az: number;
}

export interface Airframe {
  /** Front to back: what a wing does to the air is known before the strips behind it are asked. */
  readonly wings: readonly Wing[];
  readonly pods: readonly Pod[];
  /** What the caller fills `controls` and `slip` of an evaluation by, in this order. */
  readonly channels: readonly AirChannel[];
  readonly discs: readonly AirDisc[];
  /** How many strips there are: what an evaluation costs goes by it. */
  readonly strips: number;
  /** Area and span of its largest wing (0 without one). */
  readonly refArea: number;
  readonly refSpan: number;
}

/** A surface that reaches this share of the span it states is whole; the rest is dihedral and what the hull hides. */
const WHOLE = 0.9;
/** A wing's wake is a vortex a side, this share of the span apart, and this many spans long. */
export const WAKE_WIDTH = Math.PI / 4;
const WAKE_LENGTH = 60;
/** Radius of the still core of those vortices, in spans: a tail that crosses one is shaken, not torn off. */
const WAKE_CORE = 0.005;
/** The slipstream of a disc is full within the first of these shares of its radius and gone past the second; between them, this much. */
const SLIP_FULL = 0.75;
const SLIP_EDGE = 1.1;
const SLIP_RIM = 0.4;

/** One side of a surface, in the vessel's axes. */
interface Panel {
  def: AeroSurfaceDef;
  /** -1 on the port side: a flap with `anti` moves the other way there. */
  side: number;
  root: Vec3;
  tip: Vec3;
  chord: Vec3;
  normal: Vec3;
  area: number;
  tanL: number;
  cosL: number;
  craft: number;
}

export function buildAirframe(parts: readonly AirPart[]): Airframe | null {
  const channels: AirChannel[] = [];
  const channelOf = (craft: number, name: string | undefined): number => {
    if (name === undefined) return -1;
    const at = channels.findIndex((c) => c.craft === craft && c.name === name);
    return at >= 0 ? at : channels.push({ craft, name }) - 1;
  };

  const surfaces: Panel[][] = [];
  const pods: Pod[] = [];
  const discs: (AirDisc & { at: Vec3; axis: Vec3; radius: number })[] = [];
  parts.forEach((p, part) => {
    if (p.shielded || p.panel !== null) return;
    for (const e of p.def.aero ?? []) {
      if (e.kind === 'surface') surfaces.push(panelsOf(p, e));
      else if (e.kind === 'pod') {
        const at = pointOf(p, e.at);
        const axis = quat.rotate(p.rot, v3.unitY());
        pods.push({ def: e, channel: channelOf(p.craft, e.channel), x: at.x, y: at.y, z: at.z, ax: axis.x, ay: axis.y, az: axis.z });
      }
    }
    p.def.modules.forEach((m, mod) => {
      if (m.type === 'disc') discs.push({ part, mod, at: pointOf(p, m.at), axis: v3.normalize(quat.rotate(p.rot, v3.fromTuple(m.axis))), radius: m.radius });
    });
  });
  if (surfaces.length === 0 && pods.length === 0) return null;

  const drafts = groupsOf(surfaces).map(draftOf);
  drafts.sort((a, b) => b.front - a.front);

  let strips = 0;
  const wings = drafts.map((d, i): Wing => {
    const sections: Section[] = [];
    for (const p of d.panels) {
      const s = p.def;
      const length = v3.dist(p.root, p.tip);
      const own = new Map<string, Section>();
      for (let k = 0; k < s.n; k++) {
        const t = (k + 0.5) / s.n;
        const chord = s.cr + (s.ct - s.cr) * t;
        const at = v3.lerp(p.root, p.tip, t);
        const flaps = (s.flaps ?? []).filter((f) => t > f.from && t < f.to);
        const key = flaps.map((f) => s.flaps!.indexOf(f)).join();
        let section = own.get(key);
        if (section === undefined) {
          section = { foil: s.airfoil, least: leastOf(s), flaps: flaps.map((f) => flapOf(f, p.side, channelOf(p.craft, f.ch))), fold: channelOf(p.craft, s.on), strips: [] };
          own.set(key, section);
          sections.push(section);
        }
        section.strips.push({
          area: (chord * length * p.cosL) / s.n,
          chord: chord * p.cosL,
          px: at.x,
          py: at.y,
          pz: at.z,
          cx: p.chord.x,
          cy: p.chord.y,
          cz: p.chord.z,
          nx: p.normal.x,
          ny: p.normal.y,
          nz: p.normal.z,
          // (Only of wings that are asked before this one: an evaluation may not see the wake of the one before it.)
          wash: drafts.slice(0, i).flatMap((w, from) => (w.wakes && at.y < w.front - w.chord / 2 ? [{ from, ...washOf(w, at) }] : [])),
          slip: discs.flatMap((disc, n) => {
            const share = slipShare(disc, at);
            return share > 0 ? [{ disc: n, ...v3.scale(disc.axis, share) }] : [];
          }),
        });
        strips++;
      }
    }
    return { sections, area: d.area, span: d.span, aspect: d.aspect, e: d.panels[0]!.def.e, tanL: Math.abs(d.tanL), cosL: 1 / Math.hypot(1, d.tanL), ...d.centre };
  });

  const largest = wings.reduce<Wing | null>((a, w) => (a === null || w.area > a.area ? w : a), null);
  return { wings, pods, channels, discs: discs.map(({ part, mod }) => ({ part, mod })), strips, refArea: largest?.area ?? 0, refSpan: largest?.span ?? 0 };
}

function pointOf(p: AirPart, t: Readonly<Vec3Tuple>): Vec3 {
  return v3.add(quat.rotate(p.rot, v3.fromTuple(t)), p.pos);
}

/** The sides of a surface. A wing's normal points up on both, a fin's to port: so equal flap angles of two fins push alike. */
function panelsOf(p: AirPart, s: AeroSurfaceDef): Panel[] {
  const root = v3.fromTuple(s.root);
  const tip = v3.fromTuple(s.tip);
  const along = v3.normalize(v3.sub(tip, root));
  let n = v3.normalize(v3.cross(along, v3.unitY()));
  const c = v3.cross(n, along);
  if (s.vertical ? n.x > 0 : n.z < 0) n = v3.neg(n);
  const i = (s.incidence ?? 0) * DEG;
  const chord = v3.addScaled(v3.scale(c, Math.cos(i)), n, Math.sin(i));
  const normal = v3.addScaled(v3.scale(n, Math.cos(i)), c, -Math.sin(i));
  const cosL = Math.sqrt(1 - along.y * along.y);
  const area = ((s.cr + s.ct) / 2) * v3.dist(root, tip) * cosL;
  const own = s.vertical || tip.x >= root.x ? 1 : -1;
  return (s.mirror === false ? [1] : [1, -1]).map((m) => {
    const side = (v: Vec3): Vec3 => ({ x: v.x * m, y: v.y, z: v.z });
    const lift = s.vertical && m < 0 ? v3.neg(side(normal)) : side(normal);
    return {
      def: s,
      side: own * m,
      root: v3.add(quat.rotate(p.rot, side(root)), p.pos),
      tip: v3.add(quat.rotate(p.rot, side(tip)), p.pos),
      chord: quat.rotate(p.rot, side(chord)),
      normal: quat.rotate(p.rot, lift),
      area,
      tanL: -along.y / cosL,
      cosL,
      craft: p.craft,
    };
  });
}

/** The panels of each wing: see the head of this file. */
function groupsOf(surfaces: readonly Panel[][]): Panel[][] {
  const named = new Map<string, Panel[][]>();
  for (const s of surfaces) {
    const key = `${s[0]!.craft}:${s[0]!.def.id}`;
    named.set(key, [...(named.get(key) ?? []), s]);
  }
  return [...named.values()].flatMap((list) => (list.every((s) => reachOf(s) >= WHOLE * s[0]!.def.span) ? list : [list.flat()]));
}

/** Two fins of one surface: each has the span to itself. */
function isPair(panels: readonly Panel[]): boolean {
  return panels.every((p) => p.def.vertical && p.def.mirror !== false);
}

/** The way a wing's circulation runs, across the flight: from tip to tip, such that it lifts along the normal. Zero for one that lies square to it. */
function acrossOf(panels: readonly Panel[]): Vec3 {
  const sum = v3.zero();
  for (const p of panels) v3.addScaledTo(sum, sum, v3.cross(p.chord, p.normal), p.area);
  sum.y = 0;
  const l = v3.len(sum);
  return l > 1e-6 ? v3.scale(sum, 1 / l) : v3.zero();
}

/** Tip to tip, or root to tip of one fin of a pair, m. */
function reachOf(panels: readonly Panel[]): number {
  const one = isPair(panels) ? panels.filter((p) => p.side > 0) : panels;
  const across = acrossOf(one);
  const ends = one.flatMap((p) => [v3.dot(p.root, across), v3.dot(p.tip, across)]);
  return Math.max(...ends) - Math.min(...ends);
}

interface Draft {
  panels: Panel[];
  area: number;
  span: number;
  aspect: number;
  tanL: number;
  centre: Vec3;
  /** y of its innermost quarter-chord point, and the chord there. */
  front: number;
  chord: number;
  across: Vec3;
  wakes: boolean;
}

function draftOf(panels: Panel[]): Draft {
  const def = panels[0]!.def;
  let area = 0;
  let tanL = 0;
  const centre = v3.zero();
  for (const p of panels) {
    area += p.area;
    tanL += p.tanL * p.area;
    // (The strips' own points, so that the centre is that of what is summed.)
    for (let k = 0; k < p.def.n; k++) {
      const t = (k + 0.5) / p.def.n;
      const share = (2 * (p.def.cr + (p.def.ct - p.def.cr) * t)) / ((p.def.cr + p.def.ct) * p.def.n);
      v3.addScaledTo(centre, centre, v3.lerp(p.root, p.tip, t), p.area * share);
    }
  }
  v3.addScaledTo(centre, v3.zero(), centre, 1 / area);
  const across = acrossOf(panels);
  const reach = reachOf(panels);
  // What is left of a broken wing spans what is left.
  const span = reach >= WHOLE * def.span ? def.span : reach;
  const out = (p: Panel): number => Math.abs(v3.dot(v3.sub(p.root, centre), across));
  const inner = panels.reduce((a, p) => (out(p) < out(a) ? p : a));
  return {
    panels,
    area,
    span,
    aspect: def.AR !== undefined ? (def.AR * span) / def.span : (span * span * (isPair(panels) ? 2 : 1)) / area,
    tanL: tanL / area,
    centre,
    front: inner.root.y,
    chord: inner.def.cr,
    across,
    wakes: def.downwash !== false && v3.lenSq(across) > 0,
  };
}

/** Most profiles are cambered and carry less upside down; a fin has no upside. */
function leastOf(s: AeroSurfaceDef): number {
  return s.airfoil.clmin ?? (s.vertical ? 1 : 0.8) * s.airfoil.clmax;
}

function flapOf(f: NonNullable<AeroSurfaceDef['flaps']>[number], side: number, channel: number): Flap {
  const theta = Math.acos(2 * f.frac - 1);
  const mix = (f.mix ?? 1) * (f.anti ? side : 1);
  const travel = (u: number): number => (u >= 0 ? u * f.max : -u * (f.min ?? -f.max)) * DEG;
  return {
    channel,
    plus: travel(mix),
    minus: travel(-mix),
    kind: f.all ? 'whole' : f.le ? 'leading' : 'trailing',
    tau: 1 - (theta - Math.sin(theta)) / Math.PI,
    clm: f.clm ?? 0.5,
    slotted: f.slotted === true,
    drag: (f.slotted ? 0.5 : 1.7) * Math.pow(f.frac, 1.38),
  };
}

/** Velocity at `p` per unit circulation of a wing: a vortex across it and one trailing from near each tip. */
function washOf(w: Draft, p: Vec3): Vec3 {
  const h = (WAKE_WIDTH * w.span) / 2;
  const y = w.front - (w.tanL * h) / 2;
  const end = (side: number, back: number): Vec3 => ({ x: w.centre.x + side * h * w.across.x, y: y - back, z: w.centre.z + side * h * w.across.z });
  const far = WAKE_LENGTH * w.span;
  const core = WAKE_CORE * w.span;
  return v3.add(v3.add(vortex(p, end(-1, far), end(-1, 0), core), vortex(p, end(-1, 0), end(1, 0), core)), vortex(p, end(1, 0), end(1, far), core));
}

/** Biot-Savart velocity at `p` of a straight vortex of unit strength from `a` to `b`. */
function vortex(p: Vec3, a: Vec3, b: Vec3, core: number): Vec3 {
  const ra = v3.sub(p, a);
  const rb = v3.sub(p, b);
  const line = v3.sub(b, a);
  const c = v3.cross(ra, rb);
  const c2 = Math.max(v3.lenSq(c), v3.lenSq(line) * core * core);
  return v3.scale(c, (v3.dot(line, ra) / Math.max(v3.len(ra), core) - v3.dot(line, rb) / Math.max(v3.len(rb), core)) / (4 * Math.PI * c2));
}

function slipShare(disc: { at: Vec3; axis: Vec3; radius: number }, p: Vec3): number {
  const d = v3.sub(p, disc.at);
  if (v3.dot(d, disc.axis) >= 0) return 0;
  const r = v3.len(v3.reject(d, disc.axis)) / disc.radius;
  return r < SLIP_FULL ? 1 : r < SLIP_EDGE ? SLIP_RIM : 0;
}

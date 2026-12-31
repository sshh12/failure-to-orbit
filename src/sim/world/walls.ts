/**
 * WHAT STANDS IN A DRIVER'S WAY AT A SITE, as lines on its plane: fences with their gates, buildings, tank farms, towers, masts, pipes and
 * mounds. The files describe them for whoever draws them; what of them bars the way is read from the same numbers, by what the numbers
 * are and never by what the thing is called.
 */
import type { BodyDef, LaunchSiteDef, SiteStructureDef } from '@/core/contracts/defs';
import { padLocationOf, padsOf } from '@/core/defs/sites';
import { latLonToDir } from '@/core/geo/cubeSphere';
import { overPlane, roundedLine, tangentFrame, type TangentFrame } from '@/core/geo/tangentPlane';
import { DEG } from '@/core/math/scalar';
import type { Vec3 } from '@/core/math/vec3';

/** A line nobody drives across, from point to point along the ground: unit directions in the axes that turn with the body. */
export interface Wall {
  line: Vec3[];
  /** The line is closed, and nobody drives within it either. */
  solid: boolean;
  /** Where a road was laid the way leads through it all the same: pipes are carried over a road. */
  bridged: boolean;
  /** Grounds within it that somebody may be bound for, as rings of unit directions: such a one is let in. */
  into: Vec3[][];
}

type Point = readonly [x: number, z: number];

/** Half of what a mast or a lamp post takes up where the file does not say, m. */
const MAST = 2;
const POST = 0.3;
/** Corners of a round thing, and of a mound by the turn of it, rad. */
const ROUND = 8;
const ARC = 0.2;

const numbers = (text: string): number[][] => text.split(';').filter((s) => s !== '').map((s) => s.split(',').map(Number));

const box = (x: number, z: number, halfX: number, halfZ: number): Point[] => [[x - halfX, z - halfZ], [x + halfX, z - halfZ], [x + halfX, z + halfZ], [x - halfX, z + halfZ]];

const disc = (radius: number): Point[] => Array.from({ length: ROUND }, (_, i) => [(radius * Math.cos((i * 2 * Math.PI) / ROUND)) / Math.cos(Math.PI / ROUND), (radius * Math.sin((i * 2 * Math.PI) / ROUND)) / Math.cos(Math.PI / ROUND)]);

/** The line of a fence with its corners rounded, and what its gates leave of it. */
function fence(path: string, gates: string, fillet: number, closed: boolean): Point[][] {
  const at = path.split('>').map((p) => p.split(',').map(Number) as [number, number]);
  let line: Point[];
  if (closed) {
    // (Once round and a leg over, so that the first corner and the last are rounded like the others.)
    const all = roundedLine([at[at.length - 1]!, ...at, at[0]!], fillet).filter((p) => p.knot > 0 && p.knot < at.length + 1);
    line = [...all, all[0]!].map((p) => [p.x, p.y]);
  } else line = roundedLine(at, fillet).map((p) => [p.x, p.y]);
  const along = [0];
  for (let i = 1; i < line.length; i++) along.push(along[i - 1]! + Math.hypot(line[i]![0] - line[i - 1]![0], line[i]![1] - line[i - 1]![1]));
  const length = along[along.length - 1]!;
  const place = (s: number): Point => {
    const i = Math.min(line.length - 2, Math.max(0, along.findLastIndex((x) => x <= s)));
    const t = (s - along[i]!) / (along[i + 1]! - along[i]!);
    return [line[i]![0] + (line[i + 1]![0] - line[i]![0]) * t, line[i]![1] + (line[i + 1]![1] - line[i]![1]) * t];
  };
  /** Stretches that stand open, in order. A gate at the seam of a closed line is two of them. */
  const open = numbers(gates)
    .flatMap(([x, z, width]) => {
      let best: [distance: number, s: number] = [Infinity, 0];
      for (let i = 0; i + 1 < line.length; i++) {
        const [ax, az] = line[i]!;
        const [bx, bz] = line[i + 1]!;
        const l2 = (bx - ax) ** 2 + (bz - az) ** 2;
        const t = l2 === 0 ? 0 : Math.min(1, Math.max(0, ((x! - ax) * (bx - ax) + (z! - az) * (bz - az)) / l2));
        const distance = Math.hypot(ax + (bx - ax) * t - x!, az + (bz - az) * t - z!);
        if (distance < best[0]) best = [distance, along[i]! + t * Math.sqrt(l2)];
      }
      const [from, to] = [best[1] - width! / 2, best[1] + width! / 2];
      return closed ? [[from, to], [from + length, to + length], [from - length, to - length]] : [[from, to]];
    })
    .filter(([from, to]) => to! > 0 && from! < length)
    .sort((a, b) => a[0]! - b[0]!);
  const out: Point[][] = [];
  let s = 0;
  for (const [from, to] of [...open, [length, length]]) {
    if (from! > s) out.push([place(s), ...line.filter((_, i) => along[i]! > s && along[i]! < from!), place(from!)]);
    s = Math.max(s, to!);
  }
  return out;
}

type Bar = Omit<Wall, 'line' | 'into'> & { line: Point[] };

/** What of a structure bars the way: lines in its own axes, x to its right and z towards its back. */
function barsOf({ params = {} }: SiteStructureDef): Bar[] {
  const n = (name: string): number | null => (typeof params[name] === 'number' ? params[name] : null);
  const text = (name: string): string => (typeof params[name] === 'string' ? params[name] : '');
  if (text('path') !== '') return fence(text('path'), text('gates'), n('fillet') ?? 0, (n('closed') ?? 1) > 0).map((line) => ({ line, solid: false, bridged: false }));
  const solid = (line: Point[], bridged = false): Bar => ({ line, solid: true, bridged });
  const out = [
    ...numbers(text('berms')).map(([x, z, radius, from, to]) => {
      const [a, turn] = [from! * DEG, (to! - from!) * DEG];
      const steps = Math.ceil(Math.abs(turn) / ARC);
      return { line: Array.from({ length: steps + 1 }, (_, i): Point => [x! + radius! * Math.cos(a + (turn * i) / steps), z! - radius! * Math.sin(a + (turn * i) / steps)]), solid: false, bridged: false };
    }),
    ...numbers(text('poles')).map(([x, z]) => solid(box(x!, z!, POST, POST))),
  ];
  // (A slab is driven over.)
  if (out.length > 0 || n('thickness') !== null) return out;
  const [length, radius] = [n('length'), n('radius')];
  if (length !== null && radius !== null) return [solid(box(0, -length / 2, radius * 2 * (n('count') ?? 1), length / 2), true)];
  const halfLength = n('halfLength');
  if (halfLength !== null) return [solid(box(0, 0, (n('halfWidth') ?? 0) + (n('wallThickness') ?? 0), halfLength))];
  const half = n('half');
  const [halfX, halfZ] = [n('halfX') ?? half ?? (n('sizeX') ?? 0) / 2, n('halfZ') ?? half ?? (n('sizeZ') ?? 0) / 2];
  if (halfX > 0 && halfZ > 0) return [solid(box(0, 0, halfX, halfZ))];
  const wide = n('tankRadius') ?? n('baseHalf') ?? (n('height') === null ? null : MAST);
  return wide === null ? [] : [solid(disc(wide))];
}

/** The walls of a site and all its pads. */
export function wallsOfSite(body: BodyDef, site: LaunchSiteDef): Wall[] {
  return padsOf(site).flatMap((pad) => {
    const { latDeg, lonDeg } = padLocationOf(site, pad.id);
    const plane: TangentFrame = tangentFrame(latLonToDir(latDeg * DEG, lonDeg * DEG));
    return pad.structures.flatMap((structure) => {
      const [east, north] = structure.offsetEnu;
      const [c, s] = [Math.cos(structure.headingDeg * DEG), Math.sin(structure.headingDeg * DEG)];
      return barsOf(structure).map(({ line, ...bar }) => ({ ...bar, into: [], line: line.map(([x, z]) => overPlane(plane, body.radius, east + x * c - z * s, north - x * s - z * c)) }));
    });
  });
}

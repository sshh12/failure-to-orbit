/**
 * WHAT OF A FRAME'S THINGS IS DRAWN, AND HOW FINELY, before anything of them is posed: craft and structures out of the picture or
 * under two pixels are left out by the ball round them; the rest get the level their parts need on the screen, and where all of
 * them together would be more than the device can draw in a frame, the smallest are drawn coarser first.
 */
import { v3, type Vec3 } from '@/core/math/vec3';
import { quat, type Quat } from '@/core/math/quat';
import { LEVEL_PIXELS, type Level } from '@/core/packs';

export interface PlaceView {
  /** Where the camera looks; tangent of the half angle of the cone round the picture; pixels a metre covers at 1 m. */
  forward: Vec3;
  cone: number;
  scale: number;
}

export interface PartOfThing {
  look: string;
  /** The ball round it at rest, in the axes of the thing. */
  centre: Vec3;
  radius: number;
  /** It moves now and is drawn by itself. */
  apart?: boolean;
}

/** A craft, a structure, a group of them: what stands or moves as one. */
export interface Thing {
  id: string;
  /** Its place from the eye. */
  origin: Vec3;
  q: Quat;
  centre: Vec3;
  radius: number;
  parts: readonly PartOfThing[];
  /** A look of all of it in one piece, for when it is small: its finest level. */
  whole: { look: string; from: Level } | null;
}

export interface Placing {
  /** Across, on the screen. */
  pixels: number;
  /** Of each part; null: too small to be seen. */
  levels: readonly (Level | null)[];
  /** The level all of it is drawn at in one piece, null: from its parts. */
  whole: Level | null;
  triangles: number;
  /** The finest level it was allowed. */
  finest: Level;
}

export interface PlaceLimits {
  /** So many of the largest things are drawn as near as one can stand; a phone sees no more at once. */
  nearest: number;
  /** Of all things of a frame. */
  triangles: number;
}

/** What a level is drawn at once stays until the size has gone this much past the switch: nothing flickers between two. */
const SLACK = 1.15;
/** What was drawn coarser for the sake of the rest gets finer again only where so much of the room would stay free. */
const SPARE = 0.1;
const NEAREST_SIZE = LEVEL_PIXELS[1];

export const pixelsOf = (distance: number, radius: number, scale: number): number => (2 * radius * scale) / Math.max(distance, radius * 0.5);

/** Level 0 is for whoever has the room: here the finest is 1. */
export function levelOf(pixels: number, was: Level | null): Level | null {
  const level = (px: number): Level | null => (px >= LEVEL_PIXELS[1] ? 1 : px >= LEVEL_PIXELS[2] ? 2 : px >= LEVEL_PIXELS[3] ? 3 : null);
  const now = level(pixels);
  if (was === null || now === was) return now;
  const finer = now !== null && now < was;
  return finer ? level(pixels / SLACK) : level(pixels * SLACK);
}

/** Can the ball be in the picture? */
export function inPicture(c: Vec3, radius: number, view: PlaceView): boolean {
  const ahead = v3.dot(c, view.forward);
  const aside = Math.sqrt(Math.max(v3.lenSq(c) - ahead * ahead, 0));
  return ahead > -radius && aside - Math.max(ahead, 0) * view.cone < radius * Math.sqrt(1 + view.cone * view.cone);
}

export const centreOf = (t: Thing): Vec3 => v3.add(t.origin, quat.rotate(t.q, t.centre));

export class ThingPlacer {
  private before = new Map<string, Placing>();

  /**
   * `weigh`: triangles of a level of a look, as far as they are known. `also`: things that count though they are out of the
   * picture (their shadow falls into it).
   */
  place(things: readonly Thing[], view: PlaceView, limits: PlaceLimits, weigh: (look: string, level: Level, apart?: boolean) => number, also: (centre: Vec3, radius: number) => boolean = () => false): Map<string, Placing> {
    const shown: { thing: Thing; pixels: number; free: Level; finest: Level; placing: Placing }[] = [];
    for (const thing of things) {
      const centre = centreOf(thing);
      const pixels = pixelsOf(v3.len(centre), thing.radius, view.scale);
      if (pixels < LEVEL_PIXELS[3] || !(inPicture(centre, thing.radius, view) || also(centre, thing.radius))) continue;
      shown.push({ thing, pixels, free: 1, finest: 1, placing: null! });
    }
    // (One that was among the nearest stays there until another is clearly larger.)
    const rank = (s: (typeof shown)[number]): number => s.pixels * (this.before.get(s.thing.id)?.whole === null ? SLACK : 1);
    shown.sort((a, b) => rank(b) - rank(a));
    let total = 0;
    shown.forEach((s, i) => {
      s.free = i < limits.nearest || s.pixels < NEAREST_SIZE ? 1 : 2;
      s.finest = Math.max(s.free, this.before.get(s.thing.id)?.finest ?? 1) as Level;
      s.placing = this.placing(s.thing, s.pixels, s.finest, view, weigh);
      total += s.placing.triangles;
    });
    for (const s of shown) {
      for (let finer = s.free; finer < s.finest; finer++) {
        const placing = this.placing(s.thing, s.pixels, finer, view, weigh);
        const all = total - s.placing.triangles + placing.triangles;
        if (all > limits.triangles * (1 - SPARE)) continue;
        s.finest = finer;
        s.placing = placing;
        total = all;
      }
    }
    for (const coarser of [2, 3] as const) {
      for (let i = shown.length - 1; i >= 0 && total > limits.triangles; i--) {
        const s = shown[i]!;
        if (s.finest >= coarser) continue;
        s.finest = coarser;
        total -= s.placing.triangles;
        s.placing = this.placing(s.thing, s.pixels, coarser, view, weigh);
        total += s.placing.triangles;
      }
    }
    this.before = new Map(shown.map((s) => [s.thing.id, s.placing]));
    return this.before;
  }

  private placing(thing: Thing, pixels: number, finest: Level, view: PlaceView, weigh: (look: string, level: Level, apart?: boolean) => number): Placing {
    const was = this.before.get(thing.id);
    const at = (level: Level): Level => Math.max(level, finest) as Level;
    const own = at(levelOf(pixels, was?.whole ?? null) ?? 3);
    if (thing.whole !== null && own >= thing.whole.from) return { pixels, levels: [], whole: own, triangles: weigh(thing.whole.look, own), finest };
    const middle = v3.len(centreOf(thing));
    // From afar all parts are as far as the whole: they change their levels together, not one by one as it comes nearer.
    const together = middle > 3 * thing.radius;
    const eye = quat.rotateInv(thing.q, v3.neg(thing.origin));
    let triangles = 0;
    const levels = thing.parts.map((p, i): Level | null => {
      const size = pixelsOf(together ? middle : v3.dist(eye, p.centre), p.radius, view.scale);
      const wanted = levelOf(size, was?.levels[i] ?? null);
      if (wanted === null) return null;
      const level = at(wanted);
      triangles += weigh(p.look, level, p.apart);
      return level;
    });
    return { pixels, levels, whole: null, triangles, finest };
  }
}

/**
 * THE EFFECTS' LIGHTS FROM ONE FRAME TO THE NEXT (round picture-stability 3; B11 at night).
 *
 * The frame holds MAX_LIGHTS (16) local lights: the frame uniform carries that many, and the lighting loops over
 * every one of them at every pixel (no tiles, no clusters), so each one costs the whole frame. The effects get
 * what the features before them leave: at a night lift-off from LC-1 the pad's twelve floodlights take twelve, and
 * the plume's candidates (three lines along the flame, three points of its ground ring) share the last four. Chosen
 * afresh every frame by their power, two candidates of nearly the same power traded the last place from one frame
 * to the next, and the patch of apron the one of them lit came and went on alternate frames (period 2).
 *
 * Here the choice has a memory:
 *  - every candidate states a KEY that names it from frame to frame (the vessel, the cluster, the line or point);
 *  - its SCORE is its contribution to what the camera sees: its luminous intensity over the square of its
 *    distance from the eye (no nearer than its own radius) - what it lights is as bright from any distance, and the
 *    area it lights is seen the smaller the farther it is;
 *  - a candidate that is not held takes a free place at once, whole (nothing competes: as before);
 *  - where there is no free place it takes a held light's place only when its score is LIGHT_HYSTERESIS times the
 *    weakest held one's: two lights of nearly the same contribution never trade places;
 *  - A LIGHT THAT LEAVES FADES (LIGHT_FADE_SECONDS of the effects' clock, its intensity scaled down to nothing), it
 *    does not vanish between two frames: displaced, or gone from the candidates (a shutdown), its last light is
 *    drawn on while it fades; the light that displaced it fades in over the same time once the place is free.
 *  - with the clock standing still (a held picture, a frame-exact capture) nothing fades and nothing changes.
 * The places the effects are given may shrink from one frame to the next (a feature before them takes more): then
 * the weakest held lights go at once, the only way a light leaves without its fade (said here, not hidden).
 */
import type { LocalLight } from '@/core/contracts/render';

/** A newcomer takes a held light's place only when its score is this many times the weakest held light's. */
export const LIGHT_HYSTERESIS = 1.5;
/** Seconds of the effects' clock over which a light that leaves fades out, and one that takes its place fades in. */
export const LIGHT_FADE_SECONDS = 0.25;

export interface KeyedLight {
  /** Names the light from frame to frame (e.g. `<vessel>/<cluster>/line2`). */
  key: string;
  light: LocalLight;
  /** Its power as its provider ranks it (the frame holds the chosen lights strongest first); default: the luminance of its intensity. */
  power?: number;
}

/** A chosen light, its intensity already scaled by its fade (`weight`, 0..1). */
export interface ChosenLight {
  key: string;
  light: LocalLight;
  weight: number;
}

/** A light's contribution to what the camera sees (the choice's score): luminous intensity over the square of its distance from the eye. */
export function lightScore(l: LocalLight): number {
  const i = 0.2126 * l.intensity[0] + 0.7152 * l.intensity[1] + 0.0722 * l.intensity[2];
  let d2 = l.posRelCam.x * l.posRelCam.x + l.posRelCam.y * l.posRelCam.y + l.posRelCam.z * l.posRelCam.z;
  if (l.kind === 'capsule' && l.endRelCam) {
    // (The nearest point of the line to the eye.)
    const a = l.posRelCam;
    const b = l.endRelCam;
    const ab = { x: b.x - a.x, y: b.y - a.y, z: b.z - a.z };
    const len2 = ab.x * ab.x + ab.y * ab.y + ab.z * ab.z;
    const t = len2 > 0 ? Math.max(0, Math.min(1, -(a.x * ab.x + a.y * ab.y + a.z * ab.z) / len2)) : 0;
    const p = { x: a.x + ab.x * t, y: a.y + ab.y * t, z: a.z + ab.z * t };
    d2 = p.x * p.x + p.y * p.y + p.z * p.z;
  }
  const r = Math.max(l.radius ?? 0, 1e-3);
  return i / Math.max(d2, r * r);
}

interface Held {
  light: LocalLight;
  score: number;
  weight: number;
  /** Fading out: displaced, or gone from the candidates. */
  leaving: boolean;
  /** Displaced by a stronger newcomer (it fades out to the end); else a light that is leaving is gone from the candidates and comes back if they name it again. */
  displaced: boolean;
  /** Fading in: it took the place of a light that left, or it came back. */
  entering: boolean;
  /** Its power (luminance of its intensity, before the fade): the frame holds the chosen lights strongest first. */
  power: number;
}

export class StableLightChoice {
  /** The held lights in the order they were taken (the frame holds them in that order). */
  private readonly held = new Map<string, Held>();
  /** Places freed by a light that faded out and not yet taken again: whoever takes one fades in. */
  private freed = 0;

  /** Forget every held light (another scene, a reset of the effects' history). */
  clear(): void {
    this.held.clear();
    this.freed = 0;
  }

  /** Keys of the held lights, in their order (for the record). */
  keys(): string[] {
    return [...this.held.keys()];
  }

  /**
   * This frame's lights: of `candidates`, at most `places`, with the memory above; `dt` = seconds of the effects'
   * clock since the last call (0: the clock stands still).
   */
  choose(candidates: readonly KeyedLight[], places: number, dt: number): ChosenLight[] {
    const room = Math.max(0, Math.floor(places));
    const step = Math.max(0, dt) / LIGHT_FADE_SECONDS;
    const now = new Map<string, { light: LocalLight; score: number; power: number }>();
    for (const c of candidates) if (!now.has(c.key)) now.set(c.key, { light: c.light, score: lightScore(c.light), power: c.power ?? luminanceOf(c.light) });

    // The held lights follow their candidates; one whose candidate is gone leaves (with its last light), and comes
    // back (fading in from where it is) if its candidate does before it has faded out.
    for (const [key, h] of this.held) {
      const c = now.get(key);
      if (c) {
        h.light = c.light;
        h.score = c.score;
        h.power = c.power;
        if (h.leaving && !h.displaced) {
          h.leaving = false;
          h.entering = h.weight < 1;
        }
      } else if (!h.leaving) {
        h.leaving = true;
        h.displaced = false;
        h.entering = false;
      }
    }
    // Fades advance; a light that has faded out frees its place.
    for (const [key, h] of this.held) {
      if (h.leaving) {
        h.weight -= step;
        if (h.weight <= 0) {
          this.held.delete(key);
          this.freed++;
        }
      } else if (h.entering) {
        h.weight = Math.min(1, h.weight + step);
        if (h.weight >= 1) h.entering = false;
      }
    }
    // Fewer places than lights held: the weakest go at once (those leaving first, then by score).
    if (this.held.size > room) {
      const order = [...this.held.entries()].sort((a, b) => Number(b[1].leaving) - Number(a[1].leaving) || a[1].score - b[1].score);
      for (const [key] of order.slice(0, this.held.size - room)) this.held.delete(key);
    }
    this.freed = Math.min(this.freed, room - this.held.size);

    // Newcomers, strongest first, take the free places: a place a light has just faded out of with a fade in, any
    // other at once and whole (no light competes for it: as before).
    const newcomers = [...now.entries()].filter(([key]) => !this.held.has(key)).sort((a, b) => b[1].score - a[1].score);
    let n = 0;
    while (n < newcomers.length && this.held.size < room) {
      const [key, c] = newcomers[n++]!;
      const fade = this.freed > 0;
      if (fade) this.freed--;
      this.held.set(key, { light: c.light, score: c.score, weight: fade ? 0 : 1, leaving: false, displaced: false, entering: fade, power: c.power });
    }
    this.freed = 0;
    // Where there is no free place, a newcomer displaces the weakest staying light only by LIGHT_HYSTERESIS: that one
    // fades out, and the place goes, once free, to the strongest newcomer of that frame (fading in).
    const staying = [...this.held.values()].filter((h) => !h.leaving).sort((a, b) => a.score - b.score);
    let k = 0;
    while (n < newcomers.length && k < staying.length && newcomers[n]![1].score > LIGHT_HYSTERESIS * staying[k]!.score) {
      staying[k]!.leaving = true;
      staying[k]!.displaced = true;
      staying[k]!.entering = false;
      n++;
      k++;
    }
    return this.output();
  }

  /** The held lights with something to give, strongest first (the order the effects always handed the frame). */
  private output(): ChosenLight[] {
    const out: (ChosenLight & { power: number })[] = [];
    for (const [key, h] of this.held) {
      const w = Math.max(0, Math.min(1, h.weight));
      if (w <= 0) continue;
      const light = w >= 1 ? h.light : { ...h.light, intensity: [h.light.intensity[0] * w, h.light.intensity[1] * w, h.light.intensity[2] * w] as [number, number, number] };
      out.push({ key, light, weight: w, power: h.power });
    }
    out.sort((a, b) => b.power - a.power);
    return out.map(({ key, light, weight }) => ({ key, light, weight }));
  }
}

const luminanceOf = (l: LocalLight): number => 0.2126 * l.intensity[0] + 0.7152 * l.intensity[1] + 0.0722 * l.intensity[2];

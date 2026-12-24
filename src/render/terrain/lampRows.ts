/**
 * Where the lamps along the earthworks stand and what they shine (`EarthworkLightsDef`): edge lights and the coloured row at
 * each end of a runway. Plain numbers, for both renderers.
 */
import type { EarthworkLightsDef } from '@/core/contracts/defs';
import { DEG, v3, type Vec3 } from '@/core/math';
import { locate, segmentEnds, SEG, stripPoint, type Strip } from '@/terrain/earthworks';

/** Floats of a lamp: place from the anchor and height of the lens, way it faces (0: all round), colour seen from in front and from behind (cd). */
export const LAMP_FLOATS = 16;
/** A lamp stands this far outside the paving's edge and this high, m. */
const OFFSET_M = 1.5;
const LENS_M = 0.35;
/** Beyond this the row of a runway's lamps is a few pixels and too dim to see. */
export const LAMP_RANGE_M = 60_000;

export interface LampRow {
  /** Body-fixed, m. */
  anchor: Vec3;
  radius: number;
  lamps: Float32Array<ArrayBuffer>;
  count: number;
}

/** The lamps of a strip: at every `spacing` along both edges (none where another work's paving crosses), and its end rows. */
export function lampsOf(strip: Strip, others: readonly Strip[], radius: number, heightAt: (dir: Vec3) => number): LampRow {
  const lights = strip.def.lights as EarthworkLightsDef;
  const { origin: O, east: E, north: N } = strip.frame;
  const at = stripPoint();
  const lit = (rgb: readonly number[]): [number, number, number] => {
    const k = lights.candela / Math.max(1e-6, 0.2126 * rgb[0]! + 0.7152 * rgb[1]! + 0.0722 * rgb[2]!);
    return [rgb[0]! * k, rgb[1]! * k, rgb[2]! * k];
  };
  const over = (e: number, n: number): Vec3 => {
    const u = e / radius;
    const v = n / radius;
    const w = Math.sqrt(1 - u * u - v * v);
    return { x: O.x * w + E.x * u + N.x * v, y: O.y * w + E.y * u + N.y * v, z: O.z * w + E.z * u + N.z * v };
  };
  const out: { p: Vec3; facing: Vec3; front: number[]; back: number[] }[] = [];
  const round = v3.zero();
  const colour = lit(lights.colour);
  const put = (e: number, n: number, facing: Vec3, front: number[], back: number[]): void => {
    const d = over(e, n);
    for (const o of others) {
      if (o === strip) continue;
      const f = o.frame;
      if (v3.dot(d, f.origin) > 0 && locate(o, null, radius * v3.dot(d, f.east), radius * v3.dot(d, f.north), at) && at.paved < 0) return;
    }
    out.push({ p: v3.scale(d, radius + heightAt(d) + LENS_M), facing, front, back });
  };
  const steps = Math.max(1, Math.round(strip.length / lights.spacing));
  let seg = 0;
  for (let k = 0; k <= steps; k++) {
    const s = Math.min(strip.length, (k * strip.length) / steps);
    while (seg < strip.count - 1 && s > strip.segs[seg * SEG + 9]!) seg++;
    const [ax, ay, bx, by] = segmentEnds(strip, seg);
    const s0 = strip.segs[seg * SEG + 8]!;
    const t = (s - s0) / (strip.segs[seg * SEG + 9]! - s0);
    const l = Math.hypot(bx - ax, by - ay);
    const [dx, dy] = [(bx - ax) / l, (by - ay) / l];
    const [x, y] = [ax + t * (bx - ax), ay + t * (by - ay)];
    for (const side of [1, -1]) put(x - side * dy * (strip.half + OFFSET_M), y + side * dx * (strip.half + OFFSET_M), round, colour, colour);
    if (lights.ends && (k === 0 || k === steps)) {
      const away = k === 0 ? -1 : 1;
      const facing = v3.add(v3.scale(E, away * dx), v3.scale(N, away * dy));
      for (let i = 0; i < lights.ends.count; i++) {
        const c = strip.half * (2 * ((i + 0.5) / lights.ends.count) - 1);
        put(x - dy * c + away * dx * OFFSET_M, y + dx * c + away * dy * OFFSET_M, facing, lit(lights.ends.approach), lit(lights.ends.over));
      }
    }
  }
  const anchor = out.length > 0 ? v3.scale(out.reduce((a, l) => v3.add(a, l.p), v3.zero()), 1 / out.length) : v3.zero();
  const lamps = new Float32Array(out.length * LAMP_FLOATS);
  let reach = 0;
  out.forEach((l, i) => {
    const p = v3.sub(l.p, anchor);
    reach = Math.max(reach, Math.hypot(p.x, p.y, p.z));
    lamps.set([p.x, p.y, p.z, 0, l.facing.x, l.facing.y, l.facing.z, 0, ...l.front, 0, ...l.back, 0], i * LAMP_FLOATS);
  });
  return { anchor, radius: reach, lamps, count: out.length };
}

/** The works of a set that carry lamps. */
export const lampStrips = (strips: readonly Strip[]): Strip[] => strips.filter((s) => s.def.lights !== undefined);

/** How far lamps are lit with the Sun this high over their horizon (the sine of it), 0..1: on with the Sun low, as the lamps of the pads. */
export const lampsLit = (sinElevation: number): number => Math.max(0, Math.min(1, (3 - Math.asin(Math.max(-1, Math.min(1, sinElevation))) / DEG) / 4));

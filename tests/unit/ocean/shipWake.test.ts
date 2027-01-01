/** What a craft leaves in the water, by the hulls of the library: seen by whoever sails, follows or meets one. */
import { describe, expect, it } from 'vitest';
import type { HullModuleDef } from '@/core/contracts/machines';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { DEG, v3 } from '@/core/math';
import { arms, outlineOf, RIB_FLOATS, Ribs, roundOutline, Track, wakeRibs, type HullOutline, type HullPose } from '@/render/shared/wake';

const defs = await loadDefs(fsDefSource());
const G = 9.81;
const hulls = Object.entries(defs.parts).flatMap(([id, part]) => {
  const module = part.modules.find((m): m is HullModuleDef => m.type === 'hull');
  if (!module) return [];
  const solids = (part.form?.solids ?? []).flatMap((s) => (s.kind === 'hull' && !s.on && !s.when ? [s] : []));
  return [{ id, module, solids, outline: outlineOf(solids, module.waterline.draught)! }];
});

interface Course {
  /** Speed ahead, m/s, and turn, rad/s, at a time. */
  (s: number): [speed: number, turn: number];
}
interface Sailed {
  track: Track;
  pose: HullPose;
  x: number;
  y: number;
  heading: number;
}
/** A hull on a plane sea (x east, y north) for `seconds`, shown `rate` times a second. The way itself does not depend on the rate. */
function sail(outline: HullOutline, course: Course, seconds: number, rate: number, known = true, shown?: (s: Pick<Sailed, 'track' | 'pose'>) => void): Sailed {
  const track = new Track(outline, known);
  const STEPS = 720;
  let [x, y, heading] = [0, 0, 0.3];
  let pose!: HullPose;
  for (let i = 0; i <= Math.round(seconds * STEPS); i++) {
    const [speed, turn] = course(i / STEPS);
    if (i > 0) {
      x += (speed * Math.cos(heading)) / STEPS;
      y += (speed * Math.sin(heading)) / STEPS;
      heading += turn / STEPS;
    }
    if (i % (STEPS / rate) !== 0) continue;
    const ahead = { x: Math.cos(heading), y: Math.sin(heading), z: 0 };
    pose = { at: { x, y, z: 0 }, up: { x: 0, y: 0, z: 1 }, ahead, velocity: v3.scale(ahead, speed), turning: turn, through: speed, ut: 1000 + i / STEPS };
    track.move(pose);
    shown?.({ track, pose });
  }
  return { track, pose, x, y, heading };
}
interface Rib {
  x: number;
  y: number;
  half: number;
  foam: number;
  calm: number;
  /** Steepest slope of the waves a strip carries. */
  waves: number;
  /** Which of the foam's streaks lies here. */
  streak: number;
}
/** The wake as it is drawn: its strips, one after another. */
function seen(s: Pick<Sailed, 'track' | 'pose'>): Rib[][] {
  const ribs = new Ribs();
  wakeRibs(ribs, s.track, (p) => ({ x: p.x, y: p.y }), G, true);
  const d = ribs.data;
  return ribs.strips.map(({ first, count }) =>
    Array.from({ length: count }, (_, i) => {
      const o = (first + i) * RIB_FLOATS;
      return { x: d[o]!, y: d[o + 1]!, half: Math.hypot(d[o + 2]!, d[o + 3]!), foam: d[o + 4]! * Math.exp(-d[o + 5]!), calm: d[o + 7]!, waves: Math.hypot(d[o + 10]!, d[o + 11]!), streak: d[o + 13]! };
    }),
  );
}
const lengthOf = (o: HullOutline): number => o.bow - o.stern;

describe.each(hulls)('the wake of $id', ({ module, solids, outline }) => {
  const length = lengthOf(outline);

  it('has the size of the hull at still water, and its line lies at the plating', () => {
    expect(length / module.waterline.length).toBeCloseTo(1, 1);
    expect(outline.beam / module.waterline.beam).toBeCloseTo(1, 1);
    // (The same solids, cut so finely that every corner of the plating is met.)
    const plating = outlineOf(solids, module.waterline.draught, 2001)!;
    plating.half.forEach((half, i) => {
      const at = (i / 2000) * (outline.half.length - 1);
      const k = Math.min(Math.floor(at), outline.half.length - 2);
      expect(Math.abs(outline.half[k]! + (outline.half[k + 1]! - outline.half[k]!) * (at - k) - half)).toBeLessThan(1);
    });
  });

  it('is not there while she lies still', () => {
    expect(seen(sail(outline, () => [0, 0], 20, 60))).toEqual([]);
  });

  it('is white behind her for some lengths at most, and smooth for minutes', () => {
    const speed = 7;
    const s = sail(outline, () => [speed, 0], 240, 60);
    const band = seen(s).find((strip) => strip.some((r) => r.calm > 0))!;
    const astern = (r: Rib): number => Math.hypot(r.x - s.x, r.y - s.y) + outline.stern;
    expect(Math.max(...band.filter((r) => r.foam > 0.1).map(astern))).toBeGreaterThan(length / 2);
    expect(Math.max(...band.filter((r) => r.foam > 0.1).map(astern))).toBeLessThan(8 * length);
    expect(Math.max(...band.filter((r) => r.calm > 0.3).map(astern))).toBeGreaterThan(200 * speed);
    // It is not much wider than she is.
    expect(Math.max(...band.map((r) => 2 * r.half))).toBeLessThan(6 * outline.beam);
  });

  it('is not gone when she stops: her waves run on, and die down slowly', () => {
    const speed = 7;
    const stop = 120;
    const course: Course = (t) => [speed * Math.min(1, Math.max(0, 1 - (t - stop) / 40)), 0];
    // The steepest of them further from her than she is long.
    const waves = (t: number): number => {
      const s = sail(outline, course, t, 60);
      return Math.max(0, ...seen(s).flat().filter((r) => Math.hypot(r.x - s.x, r.y - s.y) > length).map((r) => r.waves));
    };
    const under = waves(stop);
    expect(under).toBeGreaterThan(0.05);
    // (She drops out of being under way 38 s after the engines stop.)
    expect(waves(stop + 38.5)).toBeGreaterThan(0.9 * waves(stop + 38));
    expect(waves(stop + 100)).toBeGreaterThan(0.2 * under);
  });

  it('stays where she was when she turns', () => {
    const speed = 6;
    const straight = (10 * length) / speed;
    const s = sail(outline, (t) => [speed, t < straight ? 0 : speed / (4 * length)], straight + (6 * length) / speed, 60);
    const points = s.track.ways[0]!.points.filter((p) => p.ut < 1000 + straight - (2 * length) / speed);
    expect(points.length).toBeGreaterThan(5);
    for (const p of points) expect(Math.abs(p.at.y * Math.cos(0.3) - p.at.x * Math.sin(0.3))).toBeLessThan(0.02);
    // And its last piece still hangs at her stern.
    expect(Math.hypot(s.track.ways[0]!.points[0]!.at.x - s.x, s.track.ways[0]!.points[0]!.at.y - s.y)).toBeCloseTo(-outline.stern, 6);
  });

  it('has foam in streaks that lie still in the water while she sails on', () => {
    const speed = 7;
    const t = (2 * length) / speed + 20;
    // The streak so far along her straight way, m. She has begun to slow down.
    const at = (t1: number, way: number): number => {
      const band = seen(sail(outline, (s) => [speed * Math.min(1, Math.max(0, 1 - (s - t) / 20)), 0], t1, 60)).find((strip) => strip.some((r) => r.calm > 0))!.map((r) => ({ way: r.x * Math.cos(0.3) + r.y * Math.sin(0.3), streak: r.streak }));
      const i = band.findIndex((r) => r.way < way);
      const [a, b] = [band[i - 1]!, band[i]!];
      return a.streak + ((b.streak - a.streak) * (a.way - way)) / (a.way - b.way);
    };
    for (const later of [4.3, 60]) for (const way of [0.2 * length, 0.7 * length, 1.5 * length]) expect(at(t + later, way)).toBeCloseTo(at(t, way), 2);
    expect(at(t, 0.7 * length)).toBeGreaterThan(at(t, 0.2 * length));
  });

  it('is the same at 60 and at 144 pictures a second', () => {
    const course: Course = (t) => [6 * Math.min(1, 0.2 + t / 40), ((2.4 / (3 * length)) * Math.sin(t / 30))];
    const a = seen(sail(outline, course, 60, 60)).flat();
    const b = seen(sail(outline, course, 60, 144)).flat();
    expect(a.length).toBeGreaterThan(20);
    expect(b.length).toBe(a.length);
    a.forEach((r, i) => {
      for (const k of ['x', 'y', 'half'] as const) expect(Math.abs(r[k] - b[i]![k])).toBeLessThan(1e-2);
      for (const k of ['foam', 'calm'] as const) expect(Math.abs(r[k] - b[i]![k])).toBeLessThan(1e-3);
    });
  });

  it('is there at once for who meets her under way, as for who has watched her', () => {
    const speed = 6;
    const course: Course = () => [speed, speed / (5 * length)];
    const watched = sail(outline, course, (5 * length) / speed, 60);
    const met = new Track(outline, true);
    met.move(watched.pose);
    const points = met.ways[0]!.points;
    expect(points.length).toBeGreaterThan(8);
    // (Nobody knows what she did long before.)
    expect(met.ut - points.at(-1)!.ut).toBeLessThan(150);
    // Every place she is said to have been she has been, to a part of her breadth.
    const real = watched.track.ways[0]!.points;
    for (const p of points.filter((q) => watched.pose.ut - q.ut < (4 * length) / speed)) {
      const off = Math.min(
        ...real.slice(1).map((b, i) => {
          const a = real[i]!;
          const u = v3.sub(b.at, a.at);
          const t = Math.min(1, Math.max(0, v3.dot(v3.sub(p.at, a.at), u) / Math.max(v3.dot(u, u), 1e-9)));
          return v3.dist(p.at, v3.lerp(a.at, b.at, t));
        }),
      );
      expect(off).toBeLessThan(outline.beam / 10);
    }
  });

  it('has no edge where she cast off, turned about or stopped', () => {
    // Off a berth and back to it, turning all the while, and still for a while.
    const s = sail(outline, (t) => [t < 40 ? 2 : t < 80 ? -2 : 0, t < 80 ? 6 / length : 0], 100, 60);
    const bands = seen(s).filter((strip) => strip.some((r) => r.calm > 0.1));
    expect(bands.length).toBeGreaterThan(1);
    for (const band of bands) for (const end of [band[0]!, band.at(-1)!]) expect(end.calm).toBeLessThan(0.02);
  });

  it('begins with small waves when she sets off', () => {
    const s = sail(outline, (t) => [Math.min(6, 0.5 * t), 0], 30, 60);
    const waves = seen(s).filter((strip) => strip.some((r) => r.waves > 0));
    expect(waves.length).toBeGreaterThan(0);
    for (const arm of waves) for (const r of arm.slice(-2)) expect(r.waves).toBeLessThan(0.02);
  });

  it('bends with her when she turns on the spot', () => {
    const s = sail(outline, () => [0.5, 0.05], 100, 60);
    const points = s.track.ways[0]!.points;
    const pointing = points.map((p) => Math.atan2(p.lead.y - p.at.y, p.lead.x - p.at.x));
    for (let i = 1; i < points.length; i++) expect(Math.abs(Math.sin(pointing[i]! - pointing[i - 1]!))).toBeLessThan(0.25);
  });

  it.each([0, 5])('is as broad as she is right behind her in every picture, in a bend %d of her lengths wide too', (bend) => {
    sail(outline, () => [8, bend && 8 / (bend * length)], 45, 60, true, (s) => {
      if (s.pose.ut > 1030) expect(seen(s)[2]![1]!.half).toBeGreaterThan(0.45 * outline.beam);
    });
  });

  it('is what it was when time goes back, with every bend', () => {
    const course: Course = (t) => [6, t < 40 ? 6 / (3 * length) : 0];
    const then = sail(outline, course, 50, 60);
    const s = sail(outline, course, 80, 60);
    s.track.move(then.pose);
    const a = seen({ track: s.track, pose: then.pose }).flat();
    const b = seen(then).flat();
    expect(a.length).toBe(b.length);
    a.forEach((r, i) => {
      for (const k of ['x', 'y', 'half', 'foam', 'calm', 'waves'] as const) expect(Math.abs(r[k] - b[i]![k])).toBeLessThan(1e-3);
    });
  });

  it('begins anew when she is somewhere else at once', () => {
    const s = sail(outline, () => [6, 0], 60, 60);
    const pose = { ...s.pose, ut: s.pose.ut + 0.1, at: v3.add(s.pose.at, { x: 0, y: 50 * length, z: 0 }) };
    s.track.move(pose);
    const fresh = new Track(outline, true);
    fresh.move(pose);
    expect(s.track.ways).toEqual(fresh.ways);
  });
});

describe('the arms of a wake', () => {
  it('open to 19.5 degrees behind a ship, and less behind a boat that is fast for its length', () => {
    const angle = (speed: number, length: number): number => {
      const age = 60;
      const a = arms(speed, length, G, age);
      return Math.atan2(a.aside, speed * age - a.ahead) / DEG;
    };
    for (const speed of [3, 6, 10]) expect(angle(speed, 300)).toBeCloseTo(19.47, 1);
    expect(angle(18, 30)).toBeLessThan(12);
    expect(angle(18, 30)).toBeGreaterThan(3);
  });
});

describe('a craft that is no ship', () => {
  const outline = roundOutline(2);

  it('has a ring of foam while it moves through the water, none while it floats still', () => {
    const s = sail(outline, () => [0, 0], 5, 60, false);
    expect(seen(s)).toEqual([]);
    // Bobbing in one place, up and down in 2.5 s: at every moment of it, also where it turns.
    for (let i = 1; i <= 300; i++) {
      s.pose = { ...s.pose, ut: 1005 + i / 60, through: Math.abs(2.5 * Math.cos((2 * Math.PI * i) / 150)) };
      s.track.move(s.pose);
      const ring = seen(s);
      expect(ring.length).toBe(2);
      for (const r of ring.flat()) {
        expect(Math.hypot(r.x, r.y)).toBeCloseTo(2, 1);
        expect(r.foam).toBeGreaterThan(0.1);
      }
    }
    // Come to rest, it is gone soon.
    s.pose = { ...s.pose, ut: s.pose.ut + 20, through: 0 };
    s.track.move(s.pose);
    expect(seen(s)).toEqual([]);
  });

  it('that lies down in the water draws longer streaks from then on, and leaves the older ones as they were', () => {
    const s = sail(outline, () => [2, 0], 60, 60, false);
    /** The streaks from the stern to so far behind it. */
    const streaks = (way: number): number => {
      const [newest, ...older] = seen(s).find((strip) => strip.some((r) => r.calm > 0))!;
      const far = older.find((r) => Math.hypot(r.x - newest!.x, r.y - newest!.y) >= way)!;
      return ((newest!.streak - far.streak) * way) / Math.hypot(far.x - newest!.x, far.y - newest!.y);
    };
    const upright = streaks(60);
    const old = s.track.ways[0]!.points.slice(1).map((q) => q.come);
    for (let i = 1; i <= 60 * 60; i++) {
      s.track.outline = roundOutline(Math.min(24, 2 + i / 30));
      s.pose = { ...s.pose, at: v3.addScaled(s.pose.at, s.pose.ahead, 2 / 60), ut: 1060 + i / 60 };
      s.track.move(s.pose);
    }
    expect(streaks(60)).toBeLessThan(upright / 4);
    expect(s.track.ways[0]!.points.slice(-old.length).map((q) => q.come)).toEqual(old);
  });

  it('is not taken to have come far when it is met drifting', () => {
    const s = sail(outline, () => [1, 0], 1, 60, false);
    expect(s.track.ways[0]!.points.at(-1)!.ut).toBeGreaterThanOrEqual(1000);
  });
});

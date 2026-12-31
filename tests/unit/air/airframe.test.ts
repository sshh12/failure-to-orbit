/** What a pilot notices of the air: how slow the craft flies, how it stalls, falls, meets a deck, and what a broken wing does. */
import { describe, expect, it } from 'vitest';
import type { AeroSurfaceDef } from '@/core/contracts/defs';
import { quat, type Quat } from '@/core/math/quat';
import { DEG, G0 } from '@/core/math/scalar';
import type { Vec3 } from '@/core/math/vec3';
import { AIR_DAMPING, AIR_OUT, AIR_TORQUE, airframeForces, type AirMotion } from '@/sim/air/airframe';
import { buildAirframe, type AirPart } from '@/sim/air/build';
import { jet, model, part, setControls, standardAir, still, tunnel, utilityPlane, type Craft, type Tunnel } from './craft';

/** The elevator that holds the nose at `alpha`, and the lift and drag there, N; null where it has not the power. */
function held(t: Tunnel, V: number, alpha: number, controls: Record<string, number>): { lift: number; drag: number; pitch: number } | null {
  const moment = (pitch: number): number => t.forces({ V, alpha, controls: { ...controls, pitch } })[AIR_TORQUE]!;
  let lo = -1;
  let hi = 1;
  if (moment(lo) * moment(hi) > 0) return null;
  const rising = moment(hi) > 0;
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    if (moment(mid) > 0 === rising) hi = mid;
    else lo = mid;
  }
  const o = t.forces({ V, alpha, controls: { ...controls, pitch: lo } });
  const c = Math.cos(alpha * DEG);
  const s = Math.sin(alpha * DEG);
  return { lift: o[2]! * c + o[1]! * s, drag: o[2]! * s - o[1]! * c, pitch: lo };
}

/** The slowest the craft flies level, m/s. */
function stallSpeed(c: Craft, controls: Record<string, number>): number {
  const t = tunnel(c);
  let best = 0;
  for (let alpha = 0; alpha < 30; alpha += 0.25) best = Math.max(best, (held(t, 40, alpha, controls)?.lift ?? 0) / 40 ** 2);
  return Math.sqrt((c.mass * G0) / best);
}

describe('flying', () => {
  it('the jet comes aboard at 72 m/s with its nose 8 degrees up, on less than dry power', () => {
    const t = tunnel(jet);
    const land = { flap: 1, lef: 1, gear: 1 };
    let alpha = 0;
    while (alpha < 20 && (held(t, 72, alpha, land)?.lift ?? 0) < jet.mass * G0) alpha += 0.05;
    expect(alpha).toBeGreaterThan(7);
    expect(alpha).toBeLessThan(9);
    expect(held(t, 72, alpha, land)!.drag).toBeLessThan(97_800);
  });

  it('the utility plane stalls where its handbook says, clean and with full flaps', () => {
    expect(Math.abs(stallSpeed(utilityPlane(), {}) / 39.6 - 1)).toBeLessThan(0.05);
    expect(Math.abs(stallSpeed(utilityPlane(), { flap: 1 }) / 30.9 - 1)).toBeLessThan(0.05);
  });

  it('past the stall lift falls and drag goes on rising', () => {
    const t = tunnel(utilityPlane());
    const at = (alpha: number) => t.coefficients({ V: 40, alpha });
    expect(at(30).lift).toBeLessThan(0.75 * at(15).lift);
    expect(at(30).drag).toBeGreaterThan(2 * at(15).drag);
    expect(at(90).drag).toBeGreaterThan(3 * at(30).drag);
    expect(Math.abs(at(90).lift)).toBeLessThan(0.05);
  });

  it.each([
    ['jet', jet],
    ['utility plane', utilityPlane()],
  ])('the %s is slowed by the air whichever way it falls through it, at any speed', (_, c) => {
    const t = tunnel(c);
    for (const V of [20, 100, 330, 1000, 7000]) {
      for (let alpha = -180; alpha < 180; alpha += 9) {
        for (let beta = -90; beta <= 90; beta += 15) {
          const o = t.forces({ V, alpha, beta, alt: 15000 });
          const along = o[0]! * Math.sin(beta * DEG) + Math.cos(beta * DEG) * (o[1]! * Math.cos(alpha * DEG) - o[2]! * Math.sin(alpha * DEG));
          expect(along, `${V} m/s, ${alpha}/${beta} deg`).toBeLessThan(0);
        }
      }
    }
  });

  it('a jet that falls flat at five times the speed of sound is braked like a plate, not carried like a wing', () => {
    const c = tunnel(jet).coefficients({ V: 1500, alpha: 80, alt: 25000 });
    expect(c.drag).toBeGreaterThan(1.8);
    expect(Math.abs(c.lift)).toBeLessThan(0.6);
  });

  it('near a deck the craft floats, and past its end it sinks again', () => {
    const t = tunnel(jet);
    const over = (height: number) => t.coefficients({ V: 72, alpha: 8, height, controls: { flap: 1, lef: 1, gear: 1 } });
    const free = over(Infinity);
    expect(over(2.5).lift).toBeGreaterThan(1.08 * free.lift);
    expect(over(2.5).drag).toBeLessThan(0.97 * free.drag);
    expect(over(22).lift).toBeCloseTo(free.lift, 6);
  });

  it('the wash of the propeller gives rudder and elevator something to work with before the plane rolls', () => {
    const t = tunnel(utilityPlane());
    const turn = (slip: number): number => t.forces({ V: 0, slip, controls: { yaw: 1 } })[AIR_TORQUE + 2]!;
    expect(turn(0)).toBeCloseTo(0, 6);
    // (Yaw to starboard is a turn about -z.)
    expect(turn(50)).toBeLessThan(-1000);
    expect(t.forces({ V: 0, slip: 50, controls: { pitch: 1 } })[AIR_TORQUE]!).toBeGreaterThan(t.forces({ V: 0, slip: 50 })[AIR_TORQUE]! + 1000);
  });

  it('the controls turn the craft the way they are named', () => {
    for (const c of [jet, utilityPlane()]) {
      const t = tunnel(c);
      const by = (controls: Record<string, number>, axis: number): number => t.forces({ V: 80, alpha: 4, controls })[AIR_TORQUE + axis]! - t.forces({ V: 80, alpha: 4 })[AIR_TORQUE + axis]!;
      expect(by({ pitch: 1 }, 0)).toBeGreaterThan(0);
      expect(by({ roll: 1 }, 1)).toBeGreaterThan(0);
      expect(by({ yaw: 1 }, 2)).toBeLessThan(0);
    }
  });

  /** Lets go of a craft, controls at rest, in the air 500 m up; `each` step tells its speed over the ground and its body rate. */
  const letGo = (c: Pick<Craft, 'parts' | 'mass' | 'inertia'>, v: Vec3, w: [number, number, number], steps: number, each: (step: number, speed: number, rate: readonly number[]) => void): void => {
    const frame = buildAirframe(c.parts)!;
    const controls = setControls(frame, {});
    const out = new Float64Array(AIR_OUT);
    const dt = 1 / 120;
    let q = quat.identity();
    for (let i = 0; i < steps; i++) {
      const b = quat.rotate(quat.conj(q), v);
      const up = quat.rotate(quat.conj(q), { x: 0, y: 0, z: 1 });
      airframeForces(frame, { ...still, ...standardAir(500), vx: b.x, vy: b.y, vz: b.z, wx: w[0], wy: w[1], wz: w[2], ux: up.x, uy: up.y, uz: up.z }, controls, new Float64Array(0), out);
      const a = quat.rotate(q, { x: out[0]! / c.mass, y: out[1]! / c.mass, z: out[2]! / c.mass });
      v = { x: v.x + a.x * dt, y: v.y + a.y * dt, z: v.z + (a.z - G0) * dt };
      const [Ix, Iy, Iz] = c.inertia;
      const spin = [(Iy - Iz) * w[1] * w[2], (Iz - Ix) * w[2] * w[0], (Ix - Iy) * w[0] * w[1]];
      for (let k = 0; k < 3; k++) {
        const D = out[AIR_DAMPING + k]!;
        w[k] = (w[k]! + (dt * (out[AIR_TORQUE + k]! + spin[k]! + D * w[k]!)) / c.inertia[k]!) / (1 + (dt * D) / c.inertia[k]!);
      }
      q = quat.normalize(quat.mul(q, quat.fromRotVec({ x: w[0] * dt, y: w[1] * dt, z: w[2] * dt })));
      each(i, Math.hypot(v.x, v.y, v.z), w);
    }
  };

  it('a model of two metres at 200 m/s stops rolling and flies on', () => {
    for (const V of [60, 200, 300]) {
      let rolled = 0;
      letGo(model(utilityPlane(), 0.15, 5), { x: 0, y: V, z: 0 }, [0, 0.5, 0], 240, (i, speed, w) => {
        if (i > 12 && i < 24) rolled = Math.max(rolled, Math.abs(w[1]!));
        expect(speed, `${V} m/s, tick ${i}`).toBeLessThan(V + G0 * 2);
      });
      expect(rolled, `${V} m/s`).toBeLessThan(0.05);
    }
  });

  it('a wing that has come off tumbles down across its span, its edges never much faster than it falls', () => {
    const whole = utilityPlane().parts[0]!.def.aero![0] as AeroSurfaceDef;
    const [mass, span, chord] = [160, 6.86, 1.62];
    const inertia: Craft['inertia'] = [(mass * chord ** 2) / 12, (mass * span ** 2) / 12, (mass * (span ** 2 + chord ** 2)) / 12];
    // Its mass stands at mid chord: the line it is stated by runs a quarter of the chord before that.
    const off: AirPart = part([{ ...whole, root: [-span / 2, chord / 4, 0], tip: [span / 2, chord / 4, 0], mirror: false }]);
    for (const [v, w] of [
      [{ x: 0, y: 60, z: 0 }, [0.5, 0.2, 0]],
      [{ x: 0, y: 0, z: -5 }, [3, 0, 0.1]],
      [{ x: 40, y: 20, z: 0 }, [-2, 1, 1]],
      [{ x: 60, y: 0, z: 0 }, [0, 0, 0.1]],
    ] as [Vec3, [number, number, number]][]) {
      let turned = 0;
      letGo({ parts: [off], mass, inertia }, v, w, 40 * 120, (i, speed, rate) => {
        expect((Math.abs(rate[0]!) * chord) / 2, `edges, tick ${i}`).toBeLessThan(1.5 * speed + 5);
        if (i < 20 * 120) return;
        turned += rate[0]! / 120 / (2 * Math.PI);
        expect(speed, `tick ${i}`).toBeLessThan(40);
      });
      expect(Math.abs(turned), 'turns in twenty seconds').toBeGreaterThan(20);
    }
  });
});

describe('a craft that docked to another one', () => {
  const turns = [
    ['at 45 degrees', { x: 0, y: 0, z: 1 }, 45],
    ['all but crosswise', { x: 0, y: 0, z: 1 }, 89],
    ['crosswise', { x: 0, y: 0, z: 1 }, 90],
    ['nose to nose', { x: 0, y: 0, z: 1 }, 180],
    ['standing on its tail', { x: 1, y: 0, z: 0 }, 90],
    ['askew', { x: 0.36, y: 0.48, z: 0.8 }, 131],
  ] as const;

  it.each(turns)('joined %s flies as it flew alone: level, near the ground, falling flat, backwards and fast', (_, axis, degrees) => {
    const turn = quat.fromAxisAngle(axis, degrees * DEG);
    for (const c of [jet, utilityPlane()]) {
      const alone = buildAirframe(c.parts)!;
      const joined = buildAirframe(c.parts.map((p) => ({ ...p, pos: quat.rotate(turn, p.pos), rot: quat.mul(turn, p.rot) })))!;
      const values = { pitch: 0.2, roll: 0.3, yaw: 0.2, flap: 0.5 };
      const own = new Float64Array(AIR_OUT);
      const out = new Float64Array(AIR_OUT);
      for (const [alpha, beta, V, height] of [[6, 0, 80, Infinity], [6, 5, 80, 3], [90, 0, 80, Infinity], [40, -30, 60, Infinity], [175, 0, 60, Infinity], [3, 1, 500, Infinity]] as const) {
        const a = alpha * DEG;
        const b = beta * DEG;
        const v = { x: V * Math.sin(b), y: V * Math.cos(b) * Math.cos(a), z: -V * Math.cos(b) * Math.sin(a) };
        const w = { x: 0.1, y: 0.2, z: -0.1 };
        const motion = (q: Quat): AirMotion => {
          const [tv, tw, up] = [v, w, { x: 0, y: 0, z: 1 }].map((x) => quat.rotate(q, x)) as [Vec3, Vec3, Vec3];
          return { ...still, ...standardAir(1000), vx: tv.x, vy: tv.y, vz: tv.z, wx: tw.x, wy: tw.y, wz: tw.z, ux: up.x, uy: up.y, uz: up.z, height };
        };
        airframeForces(alone, motion(quat.identity()), setControls(alone, values), Float64Array.of(10), own);
        airframeForces(joined, motion(turn), setControls(joined, values), Float64Array.of(10), out);
        for (const at of [0, AIR_TORQUE]) {
          const back = quat.rotate(quat.conj(turn), { x: out[at]!, y: out[at + 1]!, z: out[at + 2]! });
          const size = Math.hypot(own[at]!, own[at + 1]!, own[at + 2]!);
          expect(Math.hypot(back.x - own[at]!, back.y - own[at + 1]!, back.z - own[at + 2]!) / size, `${alpha}/${beta} deg at ${V} m/s`).toBeLessThan(1e-9);
        }
      }
    }
  });
});

describe('a wing of several parts', () => {
  const whole = utilityPlane().parts[0]!.def.aero![0] as AeroSurfaceDef;
  /** The right half of the wing between two shares of it, as a part placed at its inner end; `side` -1 = the left. */
  const piece = (from: number, to: number, n: number, side: 0 | 1 | -1, on?: string): AirPart => {
    const at = (t: number): [number, number, number] => [0, 1, 2].map((i) => whole.root[i]! + (whole.tip[i]! - whole.root[i]!) * t) as [number, number, number];
    const chord = (t: number): number => whole.cr + (whole.ct - whole.cr) * t;
    const m = side || 1;
    const [x, y, z] = at(from);
    const tip = at(to);
    const share = (t: number): number => (t - from) / (to - from);
    return part(
      [
        {
          ...whole,
          root: [0, 0, 0],
          tip: [(tip[0] - x) * m, tip[1] - y, tip[2] - z],
          cr: chord(from),
          ct: chord(to),
          n,
          ...(side === 0 ? {} : { mirror: false }),
          ...(on === undefined ? {} : { on }),
          flaps: whole.flaps!.map((f) => ({ ...f, from: Math.max(0, share(f.from)), to: Math.min(1, share(f.to)) })),
        },
      ],
      [],
      { x: x * m, y, z },
    );
  };
  const middle = piece(0, 0.5, 3, 0);
  const right = piece(0.5, 1, 3, 1);
  const left = piece(0.5, 1, 3, -1);
  const flown = { V: 60, alpha: 6, beta: 3, controls: { flap: 0.4, roll: 0.3 } };

  it('flies as the wing in one piece does', () => {
    const one = tunnel(utilityPlane()).forces(flown).slice();
    const three = tunnel(utilityPlane([middle, right, left])).forces(flown);
    one.forEach((x, i) => expect(three[i]!).toBeCloseTo(x, 4));
  });

  it('rolls over on the side that has lost its end, and carries less for more drag', () => {
    const sound = tunnel(utilityPlane([middle, right, left]));
    const broken = tunnel(utilityPlane([middle, left]));
    const at = { V: 60, alpha: 6 };
    expect(sound.coefficients(at).roll).toBeCloseTo(0, 9);
    // (A roll to starboard is a turn about +y.)
    expect(broken.coefficients(at).roll).toBeGreaterThan(0.05);
    expect(broken.coefficients(at).lift).toBeLessThan(0.85 * sound.coefficients(at).lift);
    // What is left spans less, so the same lift costs more: a longer wing carries a pound for less.
    const lean = (t: Tunnel): number => (t.coefficients(at).drag - t.coefficients({ V: 60, alpha: -2 }).drag) / (t.coefficients(at).lift ** 2 - t.coefficients({ V: 60, alpha: -2 }).lift ** 2);
    expect(lean(broken)).toBeGreaterThan(1.15 * lean(sound));
  });

  it('carries nothing on an end that is folded, and rolls over on it when only that one is', () => {
    const folding = tunnel(utilityPlane([middle, piece(0.5, 1, 3, 1, 'fold'), piece(0.5, 1, 3, -1, 'fold')]));
    const at = { V: 60, alpha: 6 };
    const spread = folding.coefficients(at);
    expect(spread.lift).toBeCloseTo(tunnel(utilityPlane()).coefficients(at).lift, 9);
    const both = folding.coefficients({ ...at, controls: { 'fold@1': 0.02, 'fold@2': 0.02 } });
    expect(both.lift).toBeLessThan(0.7 * spread.lift);
    expect(both.roll).toBeCloseTo(0, 9);
    const starboard = folding.coefficients({ ...at, controls: { 'fold@1': 0.02 } });
    expect(starboard.lift).toBeGreaterThan(1.1 * both.lift);
    expect(starboard.roll).toBeGreaterThan(0.05);
    expect(folding.coefficients({ ...at, controls: { 'fold@2': 0.02 } }).roll).toBeCloseTo(-starboard.roll, 9);
  });

  it('is braked like a plate when only a stump of it falls flat, and is not carried off by it', () => {
    const stump = piece(0, 0.05, 1, 1);
    const area = ((whole.cr + whole.ct) / 2) * whole.tip[0] * 0.05;
    const t = tunnel({ ...jet, area, parts: [stump] });
    for (const alpha of [90, 135]) expect(t.coefficients({ V: 60, alpha }).lift).toBeLessThan(0.1);
    expect(t.coefficients({ V: 60, alpha: 90 }).drag).toBeGreaterThan(1);
  });

  // One definition, turned about the body: its `span` is that of one fin, or from tip to tip over the body.
  const finOf = (span: number): AeroSurfaceDef => ({ ...whole, id: 'fin', root: [0.5, -4, 0], tip: [1.5, -4.4, 0], cr: 1, ct: 0.6, span, n: 2, mirror: false, incidence: 0, flaps: [], airfoil: { ...whole.airfoil, a0: 0, cm0: 0, clmin: 1.5 } });
  const around = (count: number, s: AeroSurfaceDef): AirPart[] => Array.from({ length: count }, (_, k) => ({ ...part([s]), rot: quat.fromAxisAngle({ x: 0, y: 1, z: 0 }, (k * 2 * Math.PI) / count) }));

  it('flies the same made of two equal halves, one turned over, as in one piece, and so does the tail behind it', () => {
    const half: AeroSurfaceDef = { ...finOf(6), root: [0, 0, 0], tip: [3, -0.5, 0] };
    const tail: AeroSurfaceDef = { ...finOf(2), id: 'tail', root: [0, -5, 0.3], tip: [1, -5, 0.3], mirror: true };
    const one = tunnel({ ...jet, parts: [part([{ ...half, mirror: true }, tail])] });
    const two = tunnel({ ...jet, parts: [...around(2, half), part([tail])] });
    for (const alpha of [5, 25, 90, 170]) {
      const o = one.forces({ V: 60, alpha }).slice();
      two.forces({ V: 60, alpha }).forEach((x, i) => expect(x, `${alpha} deg`).toBeCloseTo(o[i]!, 6));
    }
  });

  it.each([2, 3, 4, 6])('a ring of %i fins turns the nose into the wind from any side, whichever way their span is stated', (count) => {
    for (const span of [1, 3]) {
      const t = tunnel({ ...jet, parts: around(count, finOf(span)) });
      for (let alpha = -180; alpha <= 180; alpha += 15) expect(t.forces({ V: 100, alpha, beta: 10 }).every(Number.isFinite)).toBe(true);
      // (A small angle: at a large one a ring of three is no longer round to the wind.)
      const up = t.forces({ V: 100, alpha: 1 })[AIR_TORQUE]!;
      expect(up).toBeLessThan(-250);
      if (count > 2) expect(t.forces({ V: 100, beta: 1 })[AIR_TORQUE + 2]! / up).toBeCloseTo(1, 2);
    }
  });

  it('steers by twin fins also when their file does not call them vertical', () => {
    const twin: AeroSurfaceDef = { ...finOf(1), root: [1, -4, 0], tip: [1, -4.4, 1], mirror: true };
    const t = tunnel({ ...jet, parts: [part([twin])] });
    expect(t.forces({ V: 100, beta: 4 })[AIR_TORQUE + 2]!).toBeLessThan(-1000);
    expect(t.forces({ V: 100, alpha: 90, beta: 4 }).every(Number.isFinite)).toBe(true);
  });

  it('leaves equal fins on a round body fins of their own: a ring of four turns it as one pair would', () => {
    const ring = around(4, finOf(1));
    const t = tunnel({ ...jet, parts: ring });
    const up = t.forces({ V: 100, alpha: 4 })[AIR_TORQUE]!;
    expect(up).toBeLessThan(-1000);
    expect(t.forces({ V: 100, beta: 4 })[AIR_TORQUE + 2]!).toBeCloseTo(up, 3);
    // (The two that lie edge on to the wind do next to nothing.)
    const pair = tunnel({ ...jet, parts: [ring[0]!, ring[2]!] });
    expect(pair.forces({ V: 100, alpha: 4 })[AIR_TORQUE]! / up).toBeCloseTo(1, 2);
  });
});

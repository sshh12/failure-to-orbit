/** The two aircraft of these tests, as parts, and a wind tunnel to put them in. */
import type { AeroElementDef, AeroSurfaceDef, PartDef } from '@/core/contracts/defs';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { AIR_OUT, airframeForces, type AirMotion } from '@/sim/air/airframe';
import { buildAirframe, type Airframe, type AirPart } from '@/sim/air/build';

export interface Craft {
  parts: AirPart[];
  mass: number;
  /** Pitch, roll, yaw, kg m2. */
  inertia: [number, number, number];
  span: number;
  area: number;
  chord: number;
}

export const part = (aero: AeroElementDef[], modules: PartDef['modules'] = [], at: { x: number; y: number; z: number } = { x: 0, y: 0, z: 0 }): AirPart => ({
  def: { aero, modules },
  craft: 0,
  pos: at,
  rot: quat.identity(),
  shielded: false,
  panel: null,
});

/** A carrier jet: strakes, swept wing with flaps and slats, all-moving tail, two canted fins. */
export const jet: Craft = {
  mass: 14969,
  inertia: [236246, 30685, 256705],
  span: 11.41,
  area: 37.16,
  chord: 3.51,
  parts: [
    part([
      { kind: 'surface', id: 'lex', root: [0.7, 2.75, 0.15], tip: [1.75, 1.95, 0.15], cr: 4.2, ct: 0.75, span: 3.5, n: 2, AR: 1.2, e: 0.7, downwash: false, airfoil: { a0: 0, clmax: 1.55, cd0: 0.006, cm0: 0, tc: 0.03, kA: 0.95, soft: 0.35 } },
      {
        kind: 'surface',
        id: 'wing',
        root: [0, 0.73, 0.15],
        tip: [5.705, -1.346, -0.15],
        cr: 4.825,
        ct: 1.689,
        span: 11.41,
        n: 6,
        e: 0.85,
        airfoil: { a0: -0.005, clmax: 1.22, clmin: 0.9, cd0: 0.0058, cm0: -0.005, tc: 0.044, kA: 0.92, soft: 0.7 },
        flaps: [
          { ch: 'flap', from: 0.17, to: 0.66, frac: 0.25, max: 45, min: 0, slotted: true, clm: 0.62 },
          { ch: 'flap', from: 0.66, to: 1, frac: 0.25, max: 42, min: 0, slotted: true, clm: 0.55 },
          { ch: 'roll', from: 0.66, to: 1, frac: 0.25, max: -25, min: 25, anti: true, clm: 0.4 },
          { ch: 'dlc', from: 0.17, to: 1, frac: 0.25, max: 10, min: -10, clm: 0.4, slotted: true },
          { ch: 'lef', from: 0, to: 1, frac: 0.15, max: 18, min: 0, le: true, clm: 1 },
        ],
      },
      { kind: 'pod', at: [0, 1.2, 0], cda: 0.36, wave: 0.95, ld: 20, vol: 22 },
      { kind: 'pod', at: [0, 0.2, -1.3], cda: 0.75, channel: 'gear' },
      { kind: 'pod', at: [0, -2.5, 0.9], cda: 1.1, channel: 'brake' },
    ]),
    // (Its tail is a part of its own, 5 m aft: the wing's wake has to find it.)
    part(
      [
        {
          kind: 'surface',
          id: 'stab',
          root: [0.75, 0.25, 0],
          tip: [3.29, -1.55, -0.05],
          cr: 2.95,
          ct: 0.98,
          span: 6.58,
          n: 2,
          AR: 3.6,
          e: 0.75,
          downwash: false,
          airfoil: { a0: 0, clmax: 1, cd0: 0.006, cm0: 0, tc: 0.045, kA: 0.92, soft: 0.3 },
          flaps: [
            { ch: 'pitch', from: 0, to: 1, frac: 1, all: true, max: -24, min: 10.5 },
            { ch: 'roll', from: 0, to: 1, frac: 1, all: true, max: -8, min: 8, anti: true },
          ],
        },
        {
          kind: 'surface',
          id: 'fin',
          root: [1.3, 1.6, 0.7],
          tip: [2.15, 0.25, 3.05],
          cr: 2.75,
          ct: 1.15,
          span: 2.5,
          n: 2,
          AR: 1.9,
          e: 0.8,
          vertical: true,
          downwash: false,
          airfoil: { a0: 0, clmax: 1, cd0: 0.006, cm0: 0, tc: 0.05, kA: 0.92, soft: 0.3 },
          flaps: [{ ch: 'yaw', from: 0, to: 0.9, frac: 0.3, max: 30, min: -30, clm: 0.4 }],
        },
      ],
      [],
      { x: 0, y: -5, z: 0 },
    ),
  ],
};

const straightWing: AeroSurfaceDef = {
  kind: 'surface',
  id: 'wing',
  root: [0, 0.1, 0.95],
  tip: [6.86, 0, 1.31],
  cr: 1.8,
  ct: 1.45,
  span: 13.72,
  incidence: 1.5,
  n: 6,
  e: 0.82,
  airfoil: { a0: -0.055, clmax: 1.5, clmin: 1, cd0: 0.0085, cm0: -0.05, tc: 0.17, kA: 0.87, soft: 0.22 },
  flaps: [
    { ch: 'flap', from: 0.08, to: 0.67, frac: 0.36, max: 35, min: 0, slotted: true, clm: 1.12 },
    { ch: 'roll', from: 0.67, to: 1, frac: 0.25, max: -22, min: 18, anti: true, clm: 0.4 },
  ],
};

/** A high-winged utility plane with one propeller. `wing`: parts to carry the wing instead of one. */
export const utilityPlane = (wing: AirPart[] = [part([straightWing])]): Craft => ({
  mass: 3290,
  inertia: [11310, 8190, 16250],
  span: 13.72,
  area: 22.3,
  chord: 1.65,
  parts: [
    ...wing,
    part(
      [
        {
          kind: 'surface',
          id: 'tail',
          root: [0, -5.6, 0.35],
          tip: [3.095, -5.7, 0.35],
          cr: 1.15,
          ct: 0.75,
          span: 6.19,
          n: 2,
          e: 0.8,
          incidence: -1.5,
          downwash: false,
          airfoil: { a0: 0, clmax: 1.2, cd0: 0.009, cm0: 0, tc: 0.12, kA: 0.87, soft: 0.2 },
          flaps: [{ ch: 'pitch', from: 0, to: 1, frac: 0.42, max: -28, min: 18, clm: 0.5 }],
        },
        {
          kind: 'surface',
          id: 'fin',
          root: [0, -5.3, 0.3],
          tip: [0, -6, 2.6],
          cr: 1.6,
          ct: 0.9,
          span: 2.3,
          n: 2,
          mirror: false,
          vertical: true,
          AR: 2.4,
          e: 0.8,
          downwash: false,
          airfoil: { a0: 0, clmax: 1.1, cd0: 0.009, cm0: 0, tc: 0.12, kA: 0.87, soft: 0.2 },
          flaps: [{ ch: 'yaw', from: 0, to: 1, frac: 0.4, max: 25, min: -25, clm: 0.5 }],
        },
        { kind: 'pod', at: [0, 0.3, 0], cda: 0.44, ld: 13, vol: 12 },
        { kind: 'pod', at: [0, 0.4, -1], cda: 0.21 },
      ],
      [{ type: 'disc', at: [0, 3.3, 0], axis: [0, 1, 0], radius: 1.22, driven: 'engine', eta: 0.8, fom: 0.72, ctMax: 0.2, revs: 36.7 }],
    ),
  ],
});

/** A craft at `scale` of its size, `mass` kg with its weight spread alike. */
export function model(c: Craft, scale: number, mass: number): Craft {
  const s3 = (v: readonly [number, number, number]): [number, number, number] => [v[0] * scale, v[1] * scale, v[2] * scale];
  return {
    ...c,
    mass,
    inertia: c.inertia.map((i) => (i * mass * scale * scale) / c.mass) as Craft['inertia'],
    parts: c.parts.map((p) => ({
      ...p,
      pos: { x: p.pos.x * scale, y: p.pos.y * scale, z: p.pos.z * scale },
      def: {
        modules: [],
        aero: p.def.aero!.map((e) =>
          e.kind === 'surface'
            ? { ...e, root: s3(e.root), tip: s3(e.tip), cr: e.cr * scale, ct: e.ct * scale, span: e.span * scale }
            : e.kind === 'pod'
              ? { ...e, at: s3(e.at), cda: e.cda * scale ** 2, ld: (e.ld ?? 0) * scale ** 2, vol: (e.vol ?? 0) * scale ** 3 }
              : e,
        ),
      },
    })),
  };
}

/** The standard atmosphere at height `h`, m. */
export function standardAir(h: number): { density: number; sound: number } {
  const T = h < 11000 ? 288.15 - 0.0065 * h : 216.65;
  const p = h < 11000 ? 101325 * Math.pow(T / 288.15, 5.2559) : 22632 * Math.exp(-(h - 11000) / 6341.6);
  return { density: p / (287.053 * T), sound: Math.sqrt(1.4 * 287.053 * T) };
}

export interface Wind {
  V: number;
  /** Degrees: nose above the wind, and wind from starboard. */
  alpha?: number;
  beta?: number;
  /** Altitude of the air, m, and height over the ground, m. */
  alt?: number;
  height?: number;
  rate?: [number, number, number];
  controls?: Record<string, number>;
  /** m/s behind the propeller. */
  slip?: number;
}

export interface Tunnel {
  frame: Airframe;
  /** Force and torque, N and N m, then the damping; written anew by each call. */
  forces(w: Wind): Float64Array;
  /** The same as coefficients: lift, drag, side force, and the moments that raise the nose, dip the starboard wing and turn to port. */
  coefficients(w: Wind): { lift: number; drag: number; side: number; pitch: number; roll: number; yaw: number };
}

export const still: AirMotion = { density: 0, sound: 340, vx: 0, vy: 0, vz: 0, wx: 0, wy: 0, wz: 0, cx: 0, cy: 0, cz: 0, height: Infinity, ux: 0, uy: 0, uz: 1 };

/** The control values an airframe asks for, by name, a joint's as `joint@part`; a name it does not have is an error of the test. */
export function setControls(frame: Airframe, values: Record<string, number>): Float64Array {
  const names = frame.channels.map((c) => (c.kind === 'joint' ? `${c.joint}@${c.part}` : c.name));
  for (const k in values) if (!names.includes(k)) throw new Error(`no part of the airframe listens to ${k}`);
  return Float64Array.from(names, (name) => values[name] ?? 0);
}

export function tunnel(c: Craft): Tunnel {
  const frame = buildAirframe(c.parts)!;
  const out = new Float64Array(AIR_OUT);
  const forces = (w: Wind): Float64Array => {
    const a = (w.alpha ?? 0) * DEG;
    const b = (w.beta ?? 0) * DEG;
    const [wx, wy, wz] = w.rate ?? [0, 0, 0];
    const air: AirMotion = { ...still, ...standardAir(w.alt ?? 0), vx: w.V * Math.sin(b), vy: w.V * Math.cos(b) * Math.cos(a), vz: -w.V * Math.cos(b) * Math.sin(a), wx, wy, wz, height: w.height ?? Infinity };
    airframeForces(frame, air, setControls(frame, w.controls ?? {}), Float64Array.of(w.slip ?? 0), out);
    return out;
  };
  return {
    frame,
    forces,
    coefficients: (w) => {
      const o = forces(w);
      const a = (w.alpha ?? 0) * DEG;
      const q = 0.5 * standardAir(w.alt ?? 0).density * w.V * w.V * c.area;
      return {
        lift: (o[2]! * Math.cos(a) + o[1]! * Math.sin(a)) / q,
        drag: (o[2]! * Math.sin(a) - o[1]! * Math.cos(a)) / q,
        side: o[0]! / q,
        pitch: o[3]! / (q * c.chord),
        roll: o[4]! / (q * c.span),
        yaw: o[5]! / (q * c.span),
      };
    },
  };
}

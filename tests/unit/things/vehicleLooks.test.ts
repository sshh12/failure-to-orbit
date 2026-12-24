/** What the cars and the aircraft look like to whoever drives them, flies them or watches them fly. */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { FormDef, LookPiece } from '@/core/contracts/form';
import type { Vec3Tuple } from '@/core/math/vec3';
import { placeAt } from '@/render/vehicle/kit/bodies';
import { makeLook } from '@/render/vehicle/kit/make';
import { materialDef } from '@/render/vehicle/materials';
import { partLook, type Look } from '../../../tools/pack/look';
import { trianglesOf, turning } from '../../../tools/pack/shape';
import { loadLibrary } from '../../../tools/sim/realWorld';

let defs: DefLibrary;
beforeAll(async () => void (defs = await loadLibrary()));

const sub = (a: ArrayLike<number>, b: ArrayLike<number>): Vec3Tuple => [a[0]! - b[0]!, a[1]! - b[1]!, a[2]! - b[2]!];
const cross = (a: Vec3Tuple, b: Vec3Tuple): Vec3Tuple => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a: ArrayLike<number>, b: ArrayLike<number>): number => a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]!;

/** Corners of every triangle that is drawn for whoever sits inside: the glass is left out for them. */
function fromInside(look: Look): Vec3Tuple[][] {
  return look.pieces
    .filter((piece) => !piece.glass)
    .flatMap(({ shape: s, rest }) =>
      rest.flatMap(({ p, q }) => {
        const turn = turning(q);
        const at = new Float64Array(s.p.length);
        for (let v = 0; v < s.p.length; v += 3) turn(s.p, v, at, v);
        const corner = (v: number): Vec3Tuple => [at[v * 3]! + p[0]!, at[v * 3 + 1]! + p[1]!, at[v * 3 + 2]! + p[2]!];
        return Array.from({ length: trianglesOf(s) }, (_, t) => [...s.index.subarray(t * 3, t * 3 + 3)].map(corner));
      }),
    );
}

/** How far along the way from `eye` to `to` something is met first: 1 is there, more is behind it. */
function met(triangles: readonly Vec3Tuple[][], eye: Vec3Tuple, to: Vec3Tuple): number {
  const d = sub(to, eye);
  let first = Infinity;
  for (const [a, b, c] of triangles as [Vec3Tuple, Vec3Tuple, Vec3Tuple][]) {
    const [e, f] = [sub(b, a), sub(c, a)];
    const h = cross(d, f);
    const det = dot(e, h);
    if (Math.abs(det) < 1e-12) continue;
    const s = sub(eye, a);
    const u = dot(s, h) / det;
    const q = cross(s, e);
    const v = dot(d, q) / det;
    const t = dot(f, q) / det;
    if (u >= 0 && v >= 0 && u + v <= 1 && t > 1e-4) first = Math.min(first, t);
  }
  return first;
}

const helm = (form: FormDef): Vec3Tuple => form.stations.find((s) => s.helm)!.eye as Vec3Tuple;
const ground = (form: FormDef): number => form.envelope.min[2];

describe('from the seat of whoever drives or flies', () => {
  it.each(['jeep', 'pickup'])('the dials of the %s are read through its wheel, and the road is seen over its bonnet', (id) => {
    const form = defs.parts[id]!.form!;
    const drawn = fromInside(partLook(defs, id));
    const eye = helm(form);
    for (const needle of form.joints.filter((j) => j.id.startsWith('needle'))) {
      let [seen, all] = [0, 0];
      for (let x = -0.06; x <= 0.061; x += 0.01) {
        for (let z = -0.06; z <= 0.061; z += 0.01) {
          if (Math.hypot(x, z) > 0.06) continue;
          all++;
          // The marks and the needle stand a centimetre or two before the face they are read on.
          if (met(drawn, eye, [needle.at[0] + x, needle.at[1], needle.at[2] + z]) > 0.94) seen++;
        }
      }
      expect(seen / all, needle.id).toBeGreaterThan(0.9);
      // Half of a view of 75 degrees is what one has of it without looking down.
      const [, ahead, down] = sub(needle.at, eye);
      expect((Math.atan2(-down, ahead) * 180) / Math.PI, needle.id).toBeLessThan(36);
    }
    for (const far of [12, 30, 100]) expect(met(drawn, eye, [eye[0], eye[1] + far, ground(form)]), `${far} m ahead`).toBeGreaterThan(0.95);
  });

  it('the runway lies in view before the plane while it stands on it', () => {
    const form = defs.parts['utility-plane']!.form!;
    const drawn = fromInside(partLook(defs, 'utility-plane'));
    for (const seat of form.stations.filter((s) => s.profile === 'aircraft')) {
      const eye = seat.eye as Vec3Tuple;
      for (const far of [45, 150, 600]) expect(met(drawn, eye, [eye[0], eye[1] + far, ground(form)]), `${seat.id}, ${far} m ahead`).toBeGreaterThan(0.95);
    }
  });

  it('the strip lies in view over the nose of the jet as she comes down to it with her nose 8 degrees up', () => {
    const form = defs.parts['carrier-jet']!.form!;
    const drawn = fromInside(partLook(defs, 'carrier-jet'));
    const eye = helm(form);
    // A path 3.5 degrees down; the near end of the strip lies a little lower than the point she comes down on.
    for (const down of [8, 8 + 3.5, 8 + 5]) {
      for (const aside of [-0.05, 0, 0.05]) expect(met(drawn, eye, [eye[0] + aside * 1000, eye[1] + 1000, eye[2] - 1000 * Math.tan((down * Math.PI) / 180)]), `${down} degrees down`).toBe(Infinity);
    }
  });
});

it.each(['jeep', 'pickup', 'utility-plane', 'carrier-jet'])('no lamp of the %s burns by itself while its lights are off', (id) => {
  const { pieces, materials } = partLook(defs, id);
  const drawn = new Set(pieces.flatMap((p) => [...p.shape.material].map((m) => materials[m]!)));
  expect([...drawn].filter((m) => !m.startsWith('@') && materialDef(m).emissive)).toEqual([]);
});

it.each(['utility-plane', 'carrier-jet'])('the %s shows red on her left, green on her right and white behind', (id) => {
  const { form, look } = defs.parts[id]!;
  const at = (kind: string): Vec3Tuple[] =>
    look!.lamps
      .filter((l) => l.kind === kind)
      .map((l) => {
        const mark = form!.marks.find((m) => m.id === l.mark)!;
        const m = placeAt(form!, mark.on ?? null, form!.rest);
        return [0, 1, 2].map((r) => m[r * 4]! * mark.at[0] + m[r * 4 + 1]! * mark.at[1] + m[r * 4 + 2]! * mark.at[2] + m[r * 4 + 3]!) as Vec3Tuple;
      });
  const [red, green, white] = [at('nav-red'), at('nav-green'), at('nav-white')];
  expect([red.length, green.length, white.length]).toEqual([1, 1, 1]);
  expect(red[0]![0]).toBeLessThan(0.95 * form!.envelope.min[0]);
  expect(green[0]![0]).toBeGreaterThan(0.95 * form!.envelope.max[0]);
  expect(white[0]![1]).toBeLessThan(0.6 * form!.envelope.min[1]);
});

it('the jet flies with her boarding ladder close to her side', () => {
  const form = defs.parts['carrier-jet']!.form!;
  const hull = fromInside({ ...partLook(defs, 'carrier-jet'), pieces: partLook(defs, 'carrier-jet').pieces.filter((p) => p.joint === null) });
  const ladder = form.joints.find((j) => j.id === 'ladder')!;
  for (const [y, z] of [[-0.3, 0.19], [-1.2, 0], [-2.2, -0.19]] as const) {
    const from: Vec3Tuple = [ladder.at[0], ladder.at[1] + y, ladder.at[2] + z];
    expect(met(hull, from, [from[0] + 1, from[1], from[2]]), `${-y} m along`).toBeLessThan(0.12);
  }
});

describe('what steers an aircraft', () => {
  type Way = readonly [axis: 0 | 2, sign: 1 | -1];
  const UP: Way = [2, 1], DOWN: Way = [2, -1], RIGHT: Way = [0, 1], LEFT: Way = [0, -1];
  /** The place of every corner of what is drawn on the joints whose name begins so, with a channel at some value. */
  const corners = (id: string, joint: string, state: Record<string, number>): Vec3Tuple[] => {
    const { form, look } = defs.parts[id]!;
    const kit = (look!.model as { kit: LookPiece[] }).kit.filter((p) => p.on === joint);
    expect(kit.length, joint).toBeGreaterThan(0);
    return makeLook(kit, 0, joint).flatMap(({ mesh }) => {
      const m = placeAt(form!, joint, { ...form!.rest, ...state });
      return Array.from({ length: mesh.positions.length / 3 }, (_, i): Vec3Tuple => {
        const [x, y, z] = mesh.positions.subarray(i * 3, i * 3 + 3) as unknown as Vec3Tuple;
        return [0, 1, 2].map((r) => m[r * 4]! * x + m[r * 4 + 1]! * y + m[r * 4 + 2]! * z + m[r * 4 + 3]!) as Vec3Tuple;
      });
    });
  };
  const cases: [string, string, string, number, Way][] = [
    ...(['l', 'r'] as const).flatMap((e): [string, string, string, number, Way][] => {
      const own: Way = e === 'r' ? UP : DOWN;
      const other: Way = e === 'r' ? DOWN : UP;
      return [
        ['utility-plane', `aileron-${e}`, 'roll.at', 1, own],
        ['utility-plane', `aileron-${e}`, 'roll.at', -1, other],
        ['utility-plane', `flap-${e}`, 'flap.at', 1, DOWN],
        ['utility-plane', `elevator-${e}`, 'pitch.at', 1, UP],
        ['utility-plane', `elevator-${e}`, 'pitch.at', -1, DOWN],
        ['carrier-jet', `aileron-${e}`, 'roll.at', 1, own],
        ['carrier-jet', `aileron-${e}`, 'roll.at', -1, other],
        ['carrier-jet', `flap-${e}`, 'flap.at', 1, DOWN],
        ['carrier-jet', `rudder-${e}`, 'yaw.at', 1, RIGHT],
        ['carrier-jet', `rudder-${e}`, 'yaw.at', -1, LEFT],
      ];
    }),
    ['utility-plane', 'rudder', 'yaw.at', 1, RIGHT],
    ['utility-plane', 'rudder', 'yaw.at', -1, LEFT],
  ];

  it.each(cases)('the %s: %s goes the right way with %s at %d, and stays on the wing it hangs from', (id, joint, channel, value, [axis, sign]) => {
    const [still, turned] = [corners(id, joint, {}), corners(id, joint, { [channel]: value })];
    const moved = still.map((p, i) => sub(turned[i]!, p));
    const far = moved.reduce((a, b) => (Math.hypot(...b) > Math.hypot(...a) ? b : a));
    expect(sign * far[axis]).toBeGreaterThan(0.08);
    // Its front edge: whatever lies nearest to the wing before it, all along the span.
    const span = [...still.keys()].filter((i) => Math.hypot(...moved[i]!) < 0.06).map((i) => (joint.startsWith('rudder') ? still[i]![2] : still[i]![0]));
    const [lo, hi] = [0, 1].map((k) => (k ? Math.max : Math.min)(...still.map((p) => (joint.startsWith('rudder') ? p[2] : p[0]))));
    expect(Math.max(...span) - Math.min(...span)).toBeGreaterThan(0.95 * (hi! - lo!));
  });

  it('a tailplane of the jet turns whole, its front down as its back goes up', () => {
    const [still, turned] = [corners('carrier-jet', 'stab-roll-l', {}), corners('carrier-jet', 'stab-roll-l', { 'pitch.at': 1 })];
    const by = (pick: (a: number, b: number) => boolean): number => still.reduce((best, p, i) => (pick(p[1], still[best]![1]) ? i : best), 0);
    const [front, back] = [by((a, b) => a > b), by((a, b) => a < b)];
    expect(turned[front]![2] - still[front]![2]).toBeLessThan(-0.2);
    expect(turned[back]![2] - still[back]![2]).toBeGreaterThan(0.2);
  });
});

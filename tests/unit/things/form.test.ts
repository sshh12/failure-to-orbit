import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary, PartDef } from '@/core/contracts/defs';
import type { FormDef, FormSource, KitDef, LookPiece, LookSource, PartChannels, SolidDef } from '@/core/contracts/form';
import { fsDefSource } from '@/core/defs/fsSource';
import { hashLibrary } from '@/core/defs/hash';
import { DefError, loadDefs, resolveRefs, type DefSource } from '@/core/defs/loader';
import { partIdentity, vehicleIdentity } from '@/core/defs/simProjection';
import { expandForm, expandLook } from '@/core/defs/things';
import { jointPose, posePoint } from '@/core/form/pose';
import { zoneAt } from '@/core/form/zones';
import { DEFAULT_ACCESS, type Crew } from '@/core/contracts/things';
import type { Vec3Tuple } from '@/core/math/vec3';
import { crewView, mayUse } from '@/core/rights';

type Json = Record<string, unknown>;
const files = fsDefSource();
const kits: Record<string, KitDef> = {};
let lib: DefLibrary;
const slips: string[] = [];

/** A file as the loader hands it on, without what is said about it. */
const read = async (f: string): Promise<unknown> => resolveRefs(await files.read(f), f, files);

beforeAll(async () => {
  lib = await loadDefs({ ...files, warn: (what) => slips.push(what) });
  for (const f of await files.list()) if (f.startsWith('kits/')) kits[f.slice(5, -5)] = (await read(f)) as KitDef;
});

const channels = (values: Record<string, number>): PartChannels => ({ names: Object.keys(values), values: Float64Array.from(Object.values(values)) });
/** Where a point of a joint's own axes is, with these values published. */
function place(form: FormDef, joint: string, values: Record<string, number>, p: Vec3Tuple): Vec3Tuple {
  const out = posePoint(jointPose(form, joint, channels(values), { p: { x: 0, y: 0, z: 0 }, q: { x: 0, y: 0, z: 0, w: 1 } }), ...p, { x: 0, y: 0, z: 0 });
  return [out.x, out.y, out.z];
}
const near = (got: Vec3Tuple, want: Vec3Tuple, digits = 4): void => got.forEach((x, i) => expect(x, `${got.join(' ')} for ${want.join(' ')}`).toBeCloseTo(want[i]!, digits));

// ----------------------------------------------------------------------------------- solids as a body meets them

type Plane = [x: number, y: number, z: number, d: number];
const minus = (a: Vec3Tuple, b: Vec3Tuple): Vec3Tuple => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const crossed = (u: Vec3Tuple, v: Vec3Tuple): Vec3Tuple => [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];

/** The outer planes of the solids of a form, each where its joint has carried it. */
function solidsOf(form: FormDef, values: Record<string, number>): Plane[][] {
  const corners = (s: SolidDef): Vec3Tuple[] => {
    if (s.kind === 'hull') return s.points;
    if (s.kind === 'cylinder') throw new Error('no cylinders in these forms');
    return [0, 1, 2, 3, 4, 5, 6, 7].map((i) => [s.at[0] + (i & 1 ? 0.5 : -0.5) * s.size[0], s.at[1] + (i & 2 ? 0.5 : -0.5) * s.size[1], s.at[2] + (i & 4 ? 0.5 : -0.5) * s.size[2]]);
  };
  return form.solids.map((s) => {
    const p = corners(s).map((c) => (s.on ? place(form, s.on, values, c) : c));
    const planes = new Map<string, Plane>();
    for (let i = 0; i < p.length; i++) {
      for (let j = 0; j < p.length; j++) {
        for (let k = j + 1; k < p.length; k++) {
          if (i === j || i === k) continue;
          let n = crossed(minus(p[j]!, p[i]!), minus(p[k]!, p[i]!));
          const l = Math.hypot(...n);
          if (l < 1e-6) continue;
          n = [n[0] / l, n[1] / l, n[2] / l];
          const d = n[0] * p[i]![0] + n[1] * p[i]![1] + n[2] * p[i]![2];
          const over = p.map((q) => n[0] * q[0] + n[1] * q[1] + n[2] * q[2] - d);
          const s = over.every((x) => x < 2e-3) ? 1 : over.every((x) => x > -2e-3) ? -1 : 0;
          if (s !== 0) planes.set([...n, d].map((x) => (s * x).toFixed(2)).join(), [s * n[0], s * n[1], s * n[2], s * d]);
        }
      }
    }
    return [...planes.values()];
  });
}
/** Whether a point is in a solid; by default a touch is none, with `slack` one that near its face is in it. */
const filled = (solids: Plane[][], p: Vec3Tuple, slack = -2e-3): boolean => solids.some((planes) => planes.every(([x, y, z, d]) => x * p[0] + y * p[1] + z * p[2] < d + slack));

/** How many points of a body 0.8 m wide and `tall` meet something on the way through a door, 0.8 m from either side. */
function caught(form: FormDef, door: string, values: Record<string, number>, tall: number, wide = 0.8, beyond = 0.4): number {
  const d = form.doors.find((x) => x.id === door)!;
  const solids = solidsOf(form, values);
  const along = Math.abs(d.at[0]) > Math.abs(d.at[1]) ? 0 : 1;
  const out = Math.sign(d.at[along]);
  let hit = 0;
  for (let t = -0.8; t <= beyond; t += 0.05) {
    for (const w of [-0.5, -0.25, 0, 0.25, 0.5]) {
      for (const z of [0.03, 0.25, 0.5, 0.75, 1]) {
        const p: Vec3Tuple = [d.at[0], d.at[1], d.at[2] + z * tall];
        p[along]! += out * t;
        p[1 - along]! += w * wide;
        if (filled(solids, p)) hit++;
      }
    }
  }
  return hit;
}

// ------------------------------------------------------------------------------------------------- the tests

/** A lying module with a port on each side, as a town is built of. */
const crossing: FormSource = {
  id: 'crossing',
  envelope: { min: [-2.35, -3.3, -2.2], max: [2.35, 3.3, 2.2] },
  kits: [
    { kit: 'door-ring', as: 'a', at: [0, 3.3, 0] },
    { kit: 'door-ring', as: 'b', at: [0, -3.3, 0], rotDeg: [0, 0, 180] },
    { kit: 'door-ring', as: 'l', at: [-2.3, 0, 0], rotDeg: [0, 0, 90] },
    { kit: 'door-ring', as: 'r', at: [2.3, 0, 0], rotDeg: [0, 0, -90] },
  ],
  zones: [{ id: 'room', pieces: [{ at: [0, 0, 0.1], size: [3.6, 6, 2.3] }], up: [0, 0, 1], volume: 74, sealed: true, sound: 'lined', light: 'cabin-white' }],
  walls: [
    { id: 'drum', kind: 'drum', at: [0, 0, 0], axis: [0, 1, 0], zero: [1, 0, 0], radius: 2.2, length: 6, wedges: 24, thick: 0.2, surface: 'panel', openings: ['l.door', 'r.door'] },
    { id: 'cap-b', kind: 'disc', at: [0, -3, 0], out: [0, -1, 0], up: [0, 0, 1], radius: 2.2, thick: 0.2, surface: 'panel', openings: ['b.door'] },
    { id: 'cap-a', kind: 'disc', at: [0, 3, 0], out: [0, 1, 0], up: [0, 0, 1], radius: 2.2, thick: 0.2, surface: 'panel', openings: ['a.door'] },
  ],
};

describe('a thing on wheels', () => {
  const wheels = ['w-front-l', 'w-front-r', 'w-rear-l', 'w-rear-r'];

  it('has each wheel where the simulation has it, and it moves by what the simulation says of it', () => {
    const jeep = lib.parts['jeep']!;
    const m = jeep.modules.find((x) => x.type === 'wheels')!;
    expect(m.wheels.map((w) => w.id).sort()).toEqual(wheels);
    for (const w of m.wheels) {
      near(place(jeep.form!, `${w.id}.spin`, { [`${w.id}.travel`]: 0 }, [0, 0, 0]), w.at);
      expect(jeep.form!.joints.filter((j) => j.channel.startsWith(`${w.id}.`)).map((j) => j.channel.slice(w.id.length + 1)), w.id).toEqual(expect.arrayContaining(['travel', 'steer', 'spin']));
    }
  });

  it('steers, rolls and springs alike on both sides', () => {
    const form = lib.parts['jeep']!.form!;
    for (const w of wheels) {
      const hub = (v: Record<string, number>, p: Vec3Tuple): Vec3Tuple => minus(place(form, `${w}.spin`, { [`${w}.travel`]: 0, ...v }, p), place(form, `${w}.spin`, { [`${w}.travel`]: 0 }, [0, 0, 0]));
      // Forward, the top of the tyre goes ahead of the hub.
      expect(hub({ [`${w}.spin`]: 10 }, [0, 0, 0.4])[1], `${w} rolls`).toBeCloseTo(0.4 * Math.sin(Math.PI / 18), 6);
      near(hub({ [`${w}.travel`]: 0.05 }, [0, 0, 0]), [0, 0, 0.05]);
      // To the right, the front of the tyre goes to starboard; an axle that does not steer stays.
      const right = hub({ [`${w}.steer`]: 20 }, [0, 0.4, 0])[0];
      if (w.startsWith('w-front')) expect(right, `${w} steers`).toBeCloseTo(0.4 * Math.sin(Math.PI / 9), 6);
      else expect(right, w).toBeCloseTo(0, 6);
    }
    // The hand turns the way the car does: the top of the wheel to the right.
    const rim = (steer: number): Vec3Tuple => place(form, 'handwheel', { 'w-front-l.steer': steer }, [0, 0.436 * 0.19, 0.9 * 0.19]);
    expect(rim(3)[0]).toBeGreaterThan(rim(0)[0] + 0.05);
    // No joint goes past its stop, whatever is published.
    near(place(form, 'w-front-l.travel', { 'w-front-l.travel': 9 }, [0, 0, 0]), [-0.805, 1.18, 0.22 + 0.264]);
  });

  it('stands as it does when nothing has been said of it yet', () => {
    const form = lib.parts['jeep']!.form!;
    // On the ground: its tyres as far under the hubs as they are round, less what they give.
    near(place(form, 'w-rear-r.travel', {}, [0, 0, -0.4]), [0.805, -1.28, -0.022]);
  });

  it('lets one in by its half doors when they are open and not when they are shut', () => {
    const form = lib.parts['jeep']!.form!;
    for (const [door, joint] of [['left', 'door-l'], ['right', 'door-r']] as const) {
      const [, from, to] = form.stations.find((s) => s.paths[0]!.door === door)!.paths[0]!.points as [Vec3Tuple, Vec3Tuple, Vec3Tuple];
      // Over the sill and down to the seat: from the hips to the crown of a person bent to get in.
      const met = (deg: number): number => {
        const solids = solidsOf(form, { [joint]: deg });
        let hit = 0;
        for (let t = 0; t <= 1; t += 0.05) for (const z of [0.05, 0.3, 0.55, 0.8]) if (filled(solids, [from[0] + (to[0] - from[0]) * t, from[1] + (to[1] - from[1]) * t, from[2] + (to[2] - from[2]) * t + z])) hit++;
        return hit;
      };
      expect(met(70), `${door} open`).toBe(0);
      expect(met(0), `${door} shut`).toBeGreaterThan(0);
    }
  });

  it('has room for a tall person in each seat, and the driver has the wheel in hand', () => {
    const form = lib.parts['jeep']!.form!;
    const solids = solidsOf(form, {});
    for (const { id, eye, at } of form.stations) {
      // From the hips to the crown, which is 0.12 m over the eyes, with a hand's breadth of air.
      for (let z = at[2]; z <= eye[2] + 0.12 + 0.04; z += 0.02) for (const x of [-0.1, 0, 0.1]) expect(filled(solids, [eye[0] + x, eye[1], z]), `${id} at ${z.toFixed(2)}`).toBe(false);
    }
    const driver = form.stations.find((s) => s.helm)!;
    expect(driver.handsOn).toBe('handwheel');
    const hub = form.joints.find((j) => j.id === 'handwheel')!;
    for (const [i, side] of [-1, 1].entries()) {
      const hand = driver.hands![i]!;
      expect(Math.hypot(...minus(hand, hub.at)), 'on the rim').toBeCloseTo(0.19, 2);
      expect(Math.sign(hand[0] - hub.at[0]), 'left hand left').toBe(side);
      // An arm is 0.55 m long to the wrist; the shoulders are 0.47 m over the hips.
      expect(Math.hypot(...minus(hand, [driver.at[0] + side * 0.19, driver.at[1], driver.at[2] + 0.47]))).toBeLessThan(0.55);
      expect(filled(solids, driver.feet![i]!), 'feet on the floor, not in it').toBe(false);
    }
    // Who only rides along has nothing to hold.
    expect(form.stations.filter((s) => !s.helm).every((s) => s.hands === null && s.handsOn === undefined)).toBe(true);
  });

  it('is its owner\'s: a crew mate may take it, a stranger may not', () => {
    const jeep = lib.vehicles['jeep']!;
    const crew: Crew = { format: 1, id: 'crew-1', name: 'Ours', members: { ann: 'lead', ben: 'member' }, invited: {} };
    const parked = { owner: 'ann', access: jeep.access ?? DEFAULT_ACCESS[jeep.kind] };
    for (const act of ['use', 'take'] as const) {
      expect(mayUse('ben', parked, act, crewView([crew])), `a crew mate: ${act}`).toBe(true);
      expect(mayUse('cat', parked, act, crewView([crew])), `a stranger: ${act}`).toBe(false);
    }
  });

  it('is driven from one seat on the petrol it carries, and a heavier one takes its place', () => {
    const jeep = lib.vehicles['jeep']!;
    expect(jeep.kind).toBe('ground');
    const def = lib.parts[jeep.parts[0]!.def]!;
    expect(def.form!.stations.filter((s) => s.helm).map((s) => s.profile)).toEqual(['road']);
    // The fuel it burns is one it carries.
    expect(def.resources!.map((r) => r.resource)).toEqual(['Petrol']);
    const heavier: PartDef = { ...structuredClone(def), dryMass: 2500, bounds: { radius: 3, yMin: -3, yMax: 3 } };
    expect(partIdentity(heavier)).toEqual(partIdentity(def));
    expect(vehicleIdentity({ ...jeep, name: 'Another' })).toEqual(vehicleIdentity(jeep));
    const renamed = structuredClone(def);
    renamed.form!.joints[0]!.id = 'other';
    expect(partIdentity(renamed)).not.toEqual(partIdentity(def));
  });
});

describe('a room with doors', () => {
  it('lets a body through an open door and holds it at a shut one, on all four sides', () => {
    const { form } = expandForm(crossing, kits);
    expect(form.doors.map((d) => d.id).sort()).toEqual(['a.door', 'b.door', 'l.door', 'r.door']);
    for (const d of form.doors) {
      // Its leaf listens to a channel of the ring's name.
      expect(caught(form, d.id, { [d.id]: 1 }, 1.95), `${d.id} open`).toBe(0);
      expect(caught(form, d.id, { [d.id]: 0 }, 1.95), `${d.id} shut`).toBeGreaterThan(0);
      expect(caught(form, d.id, {}, 1.95), `${d.id} untouched`).toBeGreaterThan(0);
    }
  });

  it('has no gap in its walls while its doors are shut', () => {
    const { form } = expandForm(crossing, kits);
    const solids = solidsOf(form, {});
    const golden = Math.PI * (3 - Math.sqrt(5));
    for (let i = 0; i < 400; i++) {
      const y = 1 - (2 * i + 1) / 400;
      const r = Math.sqrt(1 - y * y);
      const dir: Vec3Tuple = [r * Math.cos(i * golden), y, r * Math.sin(i * golden)];
      let held = false;
      for (let t = 1.7; t < 4.2 && !held; t += 0.05) held = filled(solids, [dir[0] * t, dir[1] * t, dir[2] * t], 1e-3);
      expect(held, `towards ${dir.map((x) => x.toFixed(2)).join(' ')}`).toBe(true);
    }
  });

  it('knows who is inside', () => {
    const { form } = expandForm(crossing, kits);
    expect(zoneAt(form, { x: 1, y: 2, z: 0.5 })).toBe('room');
    expect(zoneAt(form, { x: 1, y: 3.2, z: 0.5 })).toBe('');
    const dome = expandForm({ ...crossing, zones: [{ ...crossing.zones![0]!, when: { deploy: 1 } }] }, kits).form;
    expect(zoneAt(dome, { x: 1, y: 2, z: 0.5 })).toBe('');
    expect(zoneAt(dome, { x: 1, y: 2, z: 0.5 }, channels({ deploy: 1 }))).toBe('room');
  });

  it('keeps its solids and its mesh cut from the same cells', () => {
    const made = expandForm(crossing, kits);
    const look = expandLook({ form: 'crossing', model: { kit: [] }, paint: {}, walls: { drum: { in: 'panel-white', out: 'blanket-white' } } }, made);
    const walls = (look.model as { kit: LookPiece[] }).kit.filter((p) => p.piece === 'wall');
    const cells = walls.map((w) => (w.args['cells'] as unknown[]).length);
    expect(made.form.solids.filter((s) => s.kind === 'hull').length).toBe(cells.reduce((a, b) => a + b, 0));
    expect(walls[0]!.materials).toEqual({ '*': 'blanket-white', in: 'panel-white' });
    for (const s of made.form.solids) if (s.kind === 'hull') expect(s.points.length).toBeLessThanOrEqual(28);
    expect(made.warnings).toEqual([]);
    expect(expandForm({ ...crossing, walls: crossing.walls!.slice(0, 2) }, kits).warnings).toEqual([expect.stringContaining('"a.door"')]);
  });
});

describe('walls and floors in a kit that is turned', () => {
  const env = { min: [-9, -9, -9] as Vec3Tuple, max: [9, 9, 9] as Vec3Tuple };
  /** A wall of 4 m with its doorway at the very end, and a floor with a well along its edge. */
  const corner: KitDef = {
    id: 'corner',
    params: {},
    form: {
      walls: [{ id: 'wall', kind: 'flat', at: [0, 0, 0], u: [1, 0, 0], v: [0, 0, 1], size: [4, 2.5], thick: 0.2, surface: 'panel', openings: ['door'] }],
      doors: [{ id: 'door', zoneA: '', zoneB: '', at: [3.55, 0, 0], up: [0, 0, 1], width: 0.9, height: 2, joint: null }],
      drive: [{ id: 'floor', surface: 'steel', outline: [[0, 0, 0], [4, 0, 0], [4, 3, 0], [0, 3, 0]], holes: [[[1, 1, 0], [3, 1, 0], [3, 3, 0], [1, 3, 0]]] }],
    },
  };
  const area = (p: readonly Vec3Tuple[]): number => Math.hypot(...p.reduce<Vec3Tuple>((s, a, i) => crossed(a, p[(i + 1) % p.length]!).map((c, k) => c + s[k]!) as Vec3Tuple, [0, 0, 0])) / 2;

  it('stand as they are drawn, whatever the angle', () => {
    for (let deg = 0; deg < 360; deg++) {
      for (const axis of [1, 2]) {
        const rotDeg: Vec3Tuple = [0, axis === 1 ? deg : 0, axis === 2 ? deg : 0];
        const { form } = expandForm({ id: 'x', envelope: env, kits: [{ kit: 'corner', as: 'c', at: [0.3, 0.1, 0], rotDeg }] }, { corner });
        expect(form.solids.length, `the wall and its lintel, turned by ${rotDeg.join(' ')}`).toBe(2);
        expect(form.drive.reduce((s, d) => s + area(d.outline), 0), `the floor less its well, turned by ${rotDeg.join(' ')}`).toBeCloseTo(8, 1);
        for (const d of form.drive) expect(area(d.outline), `no patch is a line, turned by ${rotDeg.join(' ')}`).toBeGreaterThan(0.001);
      }
    }
  });

  it('a round wall may be opened a hair beside a seam, and an end without a door is shut', () => {
    const drum = (from: number): FormDef =>
      expandForm({ id: 'x', envelope: env, walls: [{ id: 'drum', kind: 'drum', at: [0, 0, 0], axis: [0, 1, 0], zero: [1, 0, 0], radius: 2.2, length: 6, wedges: 24, thick: 0.2, surface: 'panel', openings: [[from, -1, 45, 1]] }] }, {}).form;
    for (const from of [14.999, 15, 15.002]) expect(drum(from).solids.length, `from ${from}`).toBe(26);
    const end = expandForm({ id: 'x', envelope: env, walls: [{ id: 'end', kind: 'disc', at: [0, 3, 0], out: [0, 1, 0], up: [0, 0, 1], radius: 2.2, thick: 0.2, surface: 'panel', openings: [] }] }, {}).form;
    for (const [x, z] of [[0, 0], [1.4, 0], [0, 1.9], [-1.2, -1.2]] as const) expect(filled(solidsOf(end, {}), [x, 2.9, z]), `${x} ${z}`).toBe(true);
  });
});

describe('kits', () => {
  /** A leg that folds, with a wheel at its foot; a hut's side with a doorway. */
  const more: Record<string, KitDef> = {
    leg: {
      id: 'leg',
      params: { r: 0.3 },
      form: {
        joints: [{ id: 'fold', type: 'hinge', parent: '', at: [0, 0, 0], axis: [0, 1, 0], range: [0, 90], channel: '.fold' }],
        kits: [{ kit: 'wheel', as: 'wheel', on: 'fold', at: [0.1, 0, -1], args: { r: '$r', steer: 20 } }],
        rest: { '.fold': 0 },
      },
    },
    side: {
      id: 'side',
      params: {},
      form: {
        walls: [{ id: 'wall', kind: 'flat', at: [2, -2, 0], u: [0, 1, 0], v: [0, 0, 1], size: [4, 2.5], thick: 0.2, surface: 'panel', openings: ['door', [0.2, 1, 0.8, 1.6]] }],
        doors: [{ id: 'door', zoneA: '', zoneB: '', at: [2, 0.5, 0], up: [0, 0, 1], width: 0.9, height: 2, joint: null }],
      },
    },
  };
  const box = { min: [-3, -3, -3] as Vec3Tuple, max: [3, 3, 3] as Vec3Tuple };

  it('inside kits: each wheel answers to its own whole name, and legs fold as in a mirror', () => {
    const { form } = expandForm({ id: 'x', envelope: box, kits: [{ kit: 'leg', as: 'gear', at: [-1, 0, 0], mirror: true }] }, { ...kits, ...more });
    expect(form.joints.map((j) => j.channel).sort()).toEqual(['l', 'r'].flatMap((s) => ['fold', 'wheel.spin', 'wheel.steer', 'wheel.travel'].map((c) => `gear-${s}.${c}`)).sort());
    const foot = (side: 'l' | 'r', v: Record<string, number>): Vec3Tuple => place(form, `gear-${side}.wheel.spin`, Object.fromEntries(Object.entries(v).map(([k, x]) => [`gear-${side}.${k}`, x])), [0, 0, 0]);
    near(foot('l', {}), [-0.9, 0, -1]);
    near(foot('r', {}), [0.9, 0, -1]);
    const [l, r] = [foot('l', { fold: 60 }), foot('r', { fold: 60 })];
    near(r, [-l[0], l[1], l[2]]);
    // And folded or not, both still roll forward and steer to the right.
    for (const s of ['l', 'r'] as const) {
      const at = (c: string, v: number, p: Vec3Tuple): Vec3Tuple => minus(place(form, `gear-${s}.wheel.spin`, { [`gear-${s}.${c}`]: v }, p), foot(s, {}));
      expect(at('wheel.spin', 10, [0, 0, 0.3])[1]).toBeGreaterThan(0.05);
      expect(at('wheel.steer', 10, [0, 0.3, 0])[0]).toBeGreaterThan(0.05);
    }
  });

  it('mirrored: a wall keeps its doorway and its thickness on the inner side', () => {
    const { form } = expandForm({ id: 'x', envelope: box, kits: [{ kit: 'side', as: 's', mirror: true }] }, more);
    const solids = solidsOf(form, {});
    for (const s of [1, -1]) {
      expect(filled(solids, [s * 1.9, -0.8, 1]), 'inner side of the wall').toBe(true);
      expect(filled(solids, [s * 2.1, -0.8, 1]), 'outside').toBe(false);
      expect(filled(solids, [s * 1.9, 0.5, 1]), 'doorway').toBe(false);
      expect(filled(solids, [s * 1.9, -1.5, 1.3]), 'window').toBe(false);
      expect(filled(solids, [s * 1.9, 1.5, 1.3]), 'where the other side of a mirrored window would be').toBe(true);
    }
  });

  it('in a row: every one has its number and its place', () => {
    const { form } = expandForm({ id: 'x', envelope: box, kits: [{ kit: 'seat', as: 'row', at: [0, 1, 0], repeat: { count: 3, step: [0, -0.9, 0] } }] }, kits);
    expect(form.stations.map((s) => [s.id, s.at[1]])).toEqual([['row-1', 1], ['row-2', 0.1], ['row-3', -0.8]]);
  });
});

describe('a floor for wheels', () => {
  const outline: [number, number][] = [[-10, 166], [14, 166], [19, 120], [22, 72], [35.4, 64], [35.4, -98], [30, -120], [22, -150], [21, -166.4], [-20, -166.4], [-26, -120], [-39.2, -108], [-41.6, -60], [-42.6, 60], [-42.6, 82], [-26, 112], [-17, 140]].reverse() as [number, number][];
  const lifts: [number, number][] = [[27.2, 49], [27.2, 21], [27.2, -83.5], [-31, -88]];
  const area = (p: readonly Vec3Tuple[]): number => p.reduce((s, a, i) => s + a[0] * p[(i + 1) % p.length]![1] - p[(i + 1) % p.length]![0] * a[1], 0) / 2;
  const deck = (): FormDef =>
    expandForm(
      {
        id: 'ship',
        envelope: { min: [-45, -170, 0], max: [40, 170, 40] },
        drive: [
          {
            id: 'deck',
            role: 'landing',
            axis: [[0, -160, 20], [0, 160, 20]],
            surface: 'deck-nonskid',
            outline: outline.map(([x, y]) => [x, y, 20]),
            holes: lifts.map(([x, y]) => [[-8, -13], [8, -13], [8, 13], [-8, 13]].map(([a, b]) => [x + a!, y + b!, 20] as Vec3Tuple)),
          },
        ],
      },
      {},
    ).form;

  it('is cut into convex patches that leave the lifts open and nothing else', () => {
    const { drive } = deck();
    const within = (p: Vec3Tuple[], x: number, y: number): boolean => p.every((a, i) => (p[(i + 1) % p.length]![0] - a[0]) * (y - a[1]) - (p[(i + 1) % p.length]![1] - a[1]) * (x - a[0]) >= -1e-6);
    for (const d of drive) expect(d.outline.length).toBeLessThanOrEqual(12);
    // Every corner turns the same way, seen from above: the side one stands on.
    for (const { outline: o } of drive) o.forEach((a, i) => expect((o[(i + 1) % o.length]![0] - a[0]) * (o[(i + 2) % o.length]![1] - a[1]) - (o[(i + 1) % o.length]![1] - a[1]) * (o[(i + 2) % o.length]![0] - a[0])).toBeGreaterThan(-1e-3));
    expect(drive.reduce((s, d) => s + area(d.outline), 0)).toBeCloseTo(area(outline.map(([x, y]) => [x, y, 0])) - 4 * 16 * 26, 1);
    for (const [x, y] of lifts) expect(drive.some((d) => within(d.outline, x, y))).toBe(false);
    for (const [x, y] of [[0, 0], [27.2, 35], [-40, 0], [0, 165]] as const) expect(drive.filter((d) => within(d.outline, x, y)).length, `${x} ${y}`).toBeGreaterThan(0);
    // One runway, not one per patch.
    expect(drive.filter((d) => d.role === 'landing').map((d) => d.id)).toEqual(['deck']);
  });
});

describe('a look', () => {
  const look: LookSource = {
    form: 'jeep',
    model: { kit: [{ piece: 'tube', material: '@body', mirror: true, at: [-0.5, 0, 1], args: { radius: 0.03 } }] },
    paint: { body: { default: 'sand', choices: ['sand', 'olive'] } },
    lamps: [{ mark: 'lamp-l', channel: 'lamps.on', kind: 'headlamp' }],
  };
  const jeep = async (): Promise<ReturnType<typeof expandForm>> => expandForm((await read('things/jeep/form.json')) as FormSource, kits);

  it('is no reason to turn a page away, and a shape is', () => {
    const other = (change: (jeep: PartDef) => PartDef): string => hashLibrary({ ...lib, parts: { ...lib.parts, jeep: change(lib.parts['jeep']!) } });
    expect(other((p) => ({ ...p, look: { form: 'jeep', model: { baked: 'x' }, paint: {}, sounds: [], lamps: [], screens: [] } }))).toBe(hashLibrary(lib));
    expect(other((p) => ({ ...p, form: { ...p.form!, solids: p.form!.solids.slice(1) } }))).not.toBe(hashLibrary(lib));
  });

  it('brings the wheels and seats of its form, unless it draws its own', async () => {
    const of = async (s: LookSource): Promise<string[]> => (expandLook(s, await jeep()).model as { kit: LookPiece[] }).kit.map((p) => `${p.piece}${p.mirrored ? ' mirrored' : ''}${p.on ? ` on ${p.on}` : ''}`);
    const all = await of(look);
    expect(all.slice(0, 2)).toEqual(['tube', 'tube mirrored']);
    expect(all.filter((p) => p.startsWith('wheel')).sort()).toEqual(['wheel mirrored on w-front-r.spin', 'wheel mirrored on w-rear-r.spin', 'wheel on w-front-l.spin', 'wheel on w-rear-l.spin']);
    expect((await of({ ...look, skip: ['w-front'] })).filter((p) => p.startsWith('wheel'))).toHaveLength(2);
  });
});

describe('a wrong file is refused by its place', () => {
  const world: Record<string, unknown> = {
    'bodies/a.json': { id: 'a', name: 'A', parent: null, mu: 1, radius: 1, orbit: null },
  };
  const memory = (content: Record<string, unknown>): DefSource => ({ list: async () => Object.keys(content).sort(), read: async (p) => (p in content ? structuredClone(content[p]) : undefined) });
  /** The jeep's own files and the kits, one of them changed. */
  async function load(change: (f: { form: Json; physics: Json; kit: (id: string) => Json; all: Record<string, unknown> }) => void): Promise<DefLibrary> {
    const all: Record<string, unknown> = { ...world };
    for (const f of await files.list()) if (/^(kits\/|things\/jeep\/|surfaces\.json|resources\.json)/.test(f)) all[f] = await files.read(f);
    change({ form: all['things/jeep/form.json'] as Json, physics: all['things/jeep/physics.json'] as Json, kit: (id) => all[`kits/${id}.json`] as Json, all });
    return loadDefs(memory(all));
  }
  const list = (o: Json, name: string): Json[] => o[name] as Json[];
  const named = (o: Json, name: string, id: string): Json => list(o, name).find((e) => (e['id'] ?? e['as']) === id)!;
  const wheelForm = (k: (id: string) => Json): Json => k('wheel')['form'] as Json;

  it('and the right one is not', async () => {
    expect((await load(() => {})).parts['jeep']!.form!.joints).toHaveLength(18);
  });

  type Change = Parameters<typeof load>[0];
  const FORM = 'things/jeep/form.json';
  const PHYSICS = 'things/jeep/physics.json';
  const cases: [what: string, change: Change, file: string, says: RegExp][] = [
    ['a kit there is not', ({ form }) => (named(form, 'kits', 'mate')['kit'] = 'sofa'), FORM, /kits "mate".*no kit "sofa"/],
    ['a parameter the kit has not', ({ form }) => (named(form, 'kits', 'mate')['args'] = { sied: 1 }), FORM, /kits "mate".*no parameter "sied".*side/],
    ['a parameter a kit asks for and does not name', ({ kit }) => (list(wheelForm(kit), 'marks')[0]!['at'] = [0, 0, '-$rr']), 'kits/wheel.json', /marks\[0\].*"-\$rr".*\(r, w/],
    ['a misspelt field', ({ form }) => (named(form, 'joints', 'tailgate')['chanel'] = 'x'), FORM, /joints "tailgate".*"chanel" is not a field/],
    ['a misspelt list', ({ form }) => (form['solid'] = []), FORM, /"solid" is no list of a form/],
    ['a joint without its range', ({ form }) => delete named(form, 'joints', 'tailgate')['range'], FORM, /joints "tailgate".*needs a "range"/],
    ['a joint that hangs on itself', ({ kit }) => (list(wheelForm(kit), 'joints')[0]!['parent'] = 'spin'), 'kits/wheel.json', /joints "travel".*hangs on itself/],
    ['a joint on nothing', ({ form }) => (named(form, 'joints', 'tailgate')['parent'] = 'boot'), FORM, /joints "tailgate".*"parent" names the joint "boot"/],
    ['too long a chain', ({ form }) => { for (let i = 0; i < 7; i++) list(form, 'joints').push({ id: `c${i}`, type: 'spin', parent: i === 0 ? '' : `c${i - 1}`, at: [0, 0, 0], axis: [1, 0, 0], channel: 'x' }); }, FORM, /joints "c6".*over 6 joints/],
    ['two of a name', ({ form }) => (named(form, 'marks', 'lamp-r')['id'] = 'lamp-l'), FORM, /marks "lamp-l".*two marks named "lamp-l"/],
    ['a solid on a joint there is not', ({ form }) => (list(form, 'solids')[3]!['on'] = 'door'), FORM, /solids\[3\].*"on" names the joint "door"/],
    ['a box without a size', ({ form }) => delete list(form, 'solids')[1]!['size'], FORM, /solids\[1\].*"size" must be three lengths over 0, got nothing/],
    ['a surface there is not', ({ form }) => (list(form, 'solids')[0]!['surface'] = 'stel'), FORM, /solids\[0\].*no surface "stel"/],
    ['a hull that is a sheet', ({ form }) => list(form, 'solids').push({ kind: 'hull', surface: 'steel', points: [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0]] }), FORM, /solids\[10\].*one plane/],
    ['a hull of too many corners', ({ form }) => list(form, 'solids').push({ kind: 'hull', surface: 'steel', points: Array.from({ length: 33 }, (_, i) => [i, i * i, 1]) }), FORM, /solids\[10\].*at most 32, got 33/],
    ['too many solids', ({ form }) => { for (let i = 0; i < 400; i++) list(form, 'solids').push({ kind: 'box', surface: 'steel', at: [0, 0, 0], size: [1, 1, 1] }); }, FORM, /"solids".*400 is the most/],
    ['a rest outside a range', ({ form }) => ((form['rest'] as Json)['w-rear-l.travel'] = 0.5), FORM, /"rest": "w-rear-l\.travel" puts the joint "w-rear-l\.travel" at 0\.5/],
    ['a rest of nothing', ({ form }) => ((form['rest'] as Json)['w-raer-l.travel'] = 0.1), FORM, /"rest".*"w-raer-l\.travel"/],
    ['a seat by a door there is not', ({ form }) => ((named(form, 'kits', 'driver')['args'] as Json)['door'] = 'lft'), 'kits/seat.json', /stations.*names the door "lft".*things\/jeep\/form\.json/],
    ['a floor that is bent', ({ form }) => ((list(form, 'drive')[0]!['outline'] as number[][])[2]![2] = 1.2), FORM, /drive "bed".*not flat/],
    ['a floor that crosses itself', ({ form }) => { const o = list(form, 'drive')[0]!['outline'] as number[][]; o.push([0.4, -2.3, 0.95], [-0.7, 0, 0.95]); }, FORM, /drive "bed".*crosses itself/],
    ['a wall round no such door', ({ form }) => (form['walls'] = [{ id: 'w', kind: 'flat', at: [0, 0, 0], u: [1, 0, 0], v: [0, 0, 1], size: [1, 1], thick: 0.1, surface: 'steel', openings: ['hatch'] }]), FORM, /walls "w".*"openings" names the door or pane "hatch"/],
    ['a wall its door is not in', ({ form }) => (form['walls'] = [{ id: 'w', kind: 'flat', at: [5, 5, 5], u: [1, 0, 0], v: [0, 0, 1], size: [1, 1], thick: 0.1, surface: 'steel', openings: ['left'] }]), FORM, /walls "w".*"left" does not touch it/],
    ['a wall as thin as paper', ({ form }) => (form['walls'] = [{ id: 'w', kind: 'flat', at: [0, 0, 0], u: [1, 0, 0], v: [0, 0, 1], size: [1, 1], thick: 0.0001, surface: 'steel', openings: [] }]), FORM, /walls "w".*no body/],
    ['a drive of no joint', ({ physics }) => (named(physics, 'modules', 'tailgate')['joint'] = 'boot'), PHYSICS, /modules "tailgate".*names the joint "boot"/],
    ['a handle nothing moves for', ({ physics }) => (physics['modules'] = list(physics, 'modules').filter((m) => m['id'] !== 'tailgate')), PHYSICS, /no "drive" moves the joint "tailgate"/],
    ['a latch at no mark', ({ physics }) => (named(physics, 'modules', 'hitch')['at'] = 'hook'), PHYSICS, /modules "hitch".*names the mark "hook"/],
    ['a zone nobody has numbers for', ({ physics }) => (physics['zones'] = list(physics, 'zones').filter((z) => z['id'] !== 'cage')), PHYSICS, /"zones" has no "cage"/],
    ['a body without inertia', ({ physics }) => (physics['inertiaShape'] = { kind: 'box' }), PHYSICS, /"inertiaShape\.size" must be three lengths over 0/],
    ['a fuel there is not', ({ physics }) => (list(physics, 'resources')[0]!['resource'] = 'Diesel'), PHYSICS, /no "Diesel"/],
    ['no weight at all', ({ all }) => delete all[PHYSICS], PHYSICS, /is missing/],
    ['a look with a mark there is not', ({ all }) => (all['things/jeep/look.json'] = { form: 'jeep', model: { kit: [] }, lamps: [{ mark: 'lamp', channel: 'x', kind: 'y' }] }), 'things/jeep/look.json', /lamps\[0\].*no mark "lamp"/],
    ['a colour that is no slot', ({ all }) => (all['things/jeep/look.json'] = { form: 'jeep', model: { kit: [{ piece: 'box', material: '@body', args: {} }] } }), 'things/jeep/look.json', /model\.kit\[0\].*"@body" is no slot/],
    ['a material there is not', ({ all }) => { all['things/jeep/look.json'] = { form: 'jeep', model: { kit: [{ piece: 'box', material: 'gold', args: {} }] } }; all['render/materials/base.json'] = [{ id: 'steel', color: [1, 1, 1], metallic: 1, roughness: 0.4, lite: [-1, -1] }]; }, 'things/jeep/look.json', /model\.kit\[0\].*no material "gold"/],
    ['a material that is none', ({ all }) => (all['render/materials/base.json'] = [{ id: 'steel', color: [1, 1, 1], metallic: 2, roughness: 0.4, lite: [-1, -1] }]), 'render/materials/base.json', /materials "steel".*"metallic"/],
  ];
  it.each(cases)('%s', async (_what, change, file, says) => {
    const refused = await load(change).then(
      () => null,
      (e: unknown) => e,
    );
    expect(refused).toBeInstanceOf(DefError);
    expect((refused as DefError).message).toMatch(says);
    expect((refused as DefError).file).toBe(file);
  });

  it('a door in front of a wall without an opening is let pass, and whoever wrote it is told', async () => {
    const wall = (openings: string[]): Json => ({ id: 'side', kind: 'flat', at: [-0.76, 1, 0.95], u: [0, -1, 0], v: [0, 0, 1], size: [2, 0.85], thick: 0.05, surface: 'steel', openings });
    const told = async (openings: string[]): Promise<string[]> => {
      const all: Record<string, unknown> = { ...world };
      for (const f of await files.list()) if (/^(kits\/|things\/jeep\/|surfaces\.json|resources\.json)/.test(f)) all[f] = await files.read(f);
      (all[FORM] as Json)['walls'] = [wall(openings)];
      const said: string[] = [];
      await loadDefs({ ...memory(all), warn: (what) => said.push(what) });
      return said;
    };
    expect(await told(['left'])).toEqual([expect.stringMatching(/things\/jeep\/form\.json: doors "right": no wall/)]);
    expect(await told([])).toHaveLength(2);
    // And the game's own files have none.
    expect(slips).toEqual([]);
  });

  it('a folder named as a part gives it a shape and leaves its numbers', async () => {
    const part = { id: 'drum', name: 'Drum', category: 'tank', dryMass: 500, comOffset: [0, 0, 0], inertiaShape: { kind: 'solidCylinder', r: 1, h: 2 }, bounds: { radius: 1, yMin: -1, yMax: 1 }, attachNodes: [{ id: 'top', pos: [0, 1, 0], dir: [0, 1, 0], size: 2 }], thermal: { surfaces: [] }, joint: { maxAccelG: 10 }, modules: [], visual: null };
    const form = { id: 'drum', envelope: { min: [-1, -1, -1], max: [1, 1, 1] }, ladders: [{ id: 'up', from: [1, -1, 0], to: [1, 1, 0], out: [1, 0, 0], rung: 0.3, foot: null, head: null }], sockets: [{ id: 'side', at: [1, 0, 0], out: [1, 0, 0], cls: 'hose', size: 0.1 }] };
    const content = { ...world, 'parts/drum.json': part, 'things/drum/form.json': form };
    const drum = (await loadDefs(memory(content))).parts['drum']!;
    expect(drum.dryMass).toBe(500);
    expect(drum.form!.ladders.map((l) => l.id)).toEqual(['up']);
    expect(drum.attachNodes.map((n) => n.id)).toEqual(['top', 'side']);
    await expect(loadDefs(memory({ ...content, 'things/drum/physics.json': {} }))).rejects.toThrow(/things\/drum\/physics\.json.*parts\/drum\.json/);
  });
});

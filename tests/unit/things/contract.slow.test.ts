/** Every thing keeps what it promises to whoever walks, sits, drives and looks; and what breaks a promise is told by its name. */
import { describe, expect, it } from 'vitest';
import type { PartChannels } from '@/core/contracts/form';
import { fsDefSource } from '@/core/defs/fsSource';
import type { DefSource } from '@/core/defs/loader';
import { jointPose } from '@/core/form/pose';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import type { Makers, Standing } from '@/sim/settlement/build';
import { jacksAt, stanceOf } from '@/sim/settlement/plan';
import { setOfForm } from '@/sim/support/set';
import { checkThing, type Fault, type Rule } from '@/render/vehicle/kit/check';
import { loadThings, type Loaded } from '../../../tools/things/load';
import { sheetOf } from '../../../tools/things/sheet';
import { timed } from '../../support/speed';

type Json = Record<string, unknown>;

/** The game's definitions with some files of the test's own. */
function over(files: Record<string, Json>): DefSource {
  const real = fsDefSource();
  return { list: async () => [...(await real.list()), ...Object.keys(files)], read: async (file) => files[file] ?? real.read(file) };
}
const box = (at: number[], size: number[], more: Json = {}): Json => ({ kind: 'box', at, size, surface: 'steel', ...more });
const seen = (at: number[], size: number[], more: Json = {}): Json => ({ piece: 'box', material: 'steel', at, args: { size }, ...more });

/** A module made of the kits for rooms: four bunks, a seat, two suits, a door at its end that a switch works, and a rail outside. */
function cabin(): { form: Json; physics: Json; look: Json } {
  return {
    form: {
      id: 'cabin',
      envelope: { min: [-2.35, -2.85, -2.2], max: [2.25, 2.9, 2.35] },
      kits: [
        { kit: 'module-shell', as: 'hull', args: { a: ['door'], b: [] } },
        { kit: 'jacks', as: 'jack' },
        { kit: 'bunk-bay', as: 'low', at: [-1.1, -1.5, -0.65], mirror: true, args: { zone: 'hull.room' } },
        { kit: 'bunk-bay', as: 'high', at: [-1.1, -1.5, 0.35], mirror: true, args: { zone: 'hull.room', down: 1.4, chest: 0.1 } },
        { kit: 'seat-suited', as: 'desk', at: [1.2, 0.4, -0.6], args: { zone: 'hull.room', side: -1.05, down: 0.45, stand: 0.33 } },
        { kit: 'suit-rack', as: 'suit', at: [-1.3, 0.6, -1.05], rotDeg: [0, 0, 90], args: { zone: 'hull.room' }, repeat: { count: 2, step: [0, 0.7, 0] } },
        { kit: 'panel-switch', as: 'switch', at: [0.9, 2.6, 0.2], rotDeg: [0, 0, 180], args: { zone: 'hull.room', joint: 'leaf' } },
        { kit: 'rail-run', as: 'rail', at: [0, -1.5, 2.2] },
      ],
      joints: [{ id: 'leaf', type: 'hinge', parent: '', at: [-0.65, 2.84, 0], axis: [0, 0, 1], range: [0, 100], channel: 'leaf' }],
      doors: [{ id: 'door', zoneA: 'hull.room', zoneB: '', at: [0, 2.7, -1.05], up: [0, 0, 1], width: 1.2, height: 2.1, joint: 'leaf' }],
      solids: [box([0, -2.3, -1.0], [1.2, 0.5, 0.1], { surface: 'floor-room' }), box([0.65, 0, 0], [1.3, 0.06, 2.2], { on: 'leaf' })],
    },
    physics: {
      name: 'Cabin', dryMass: 9000, comOffset: [0, 0, -0.2], inertiaShape: { kind: 'box', size: [4.4, 5.6, 4.4] }, resources: [], crashTolerance: 6, joint: { maxAccelG: 20 },
      modules: [{ type: 'drive', id: 'leaf', joint: 'leaf', rate: 60, soft: 0.2, presets: { shut: 0, open: 100 } }, { type: 'stand', gear: 'suit-moon', count: 2 }],
    },
    look: { form: 'cabin', model: { kit: [seen([0, -2.3, -1.0], [1.2, 0.5, 0.1], { material: 'floor-room', zone: 'hull.room' }), seen([0.65, 0, 0], [1.3, 0.06, 2.2], { on: 'leaf' })] } },
  };
}
async function load({ form, physics, look }: { form: Json; physics: Json; look?: Json } = cabin()): Promise<Loaded> {
  const id = form['id'] as string;
  const [thing] = await loadThings(over({ [`things/${id}/form.json`]: form, [`things/${id}/physics.json`]: physics, ...(look ? { [`things/${id}/look.json`]: look } : {}) }), [id]);
  return thing!;
}
/** Something that only stands there, drawn as it is or not drawn at all. */
const still = (form: Json, kit?: Json[]): { form: Json; physics: Json; look?: Json } => ({
  form: { id: 'still', envelope: { min: [-10, -10, -10], max: [10, 10, 10] }, ...form },
  physics: { name: 'Still', dryMass: 9000, comOffset: [0, 0, 0], inertiaShape: { kind: 'box', size: [4, 10, 4] }, resources: [], crashTolerance: 6, joint: { maxAccelG: 20 }, modules: [] },
  ...(kit ? { look: { form: 'still', model: { kit } } } : {}),
});
const told = (faults: readonly Fault[]): string => faults.map((f) => `${f.rule}: ${f.where} ${f.what}`).join('\n');

describe('the things of the game', () => {
  it('keep what they promise', async () => {
    for (const thing of await loadThings()) expect(told(checkThing(thing).faults), thing.id).toBe('');
  }, 180_000);

  it('are drawn on one sheet', async () => {
    const [car] = await loadThings(undefined, ['jeep']);
    expect(sheetOf(car!).subarray(1, 4).toString()).toBe('PNG');
  });

  timed('are drawn while one waits', async () => {
    const [car] = await loadThings(undefined, ['jeep']);
    const from = performance.now();
    sheetOf(car!);
    expect(performance.now() - from).toBeLessThan(2000);
  });
});

describe('a module made of the kits for rooms', () => {
  it('is closed, and one walks to every bunk, seat, suit and door of it', async () => {
    expect(told(checkThing(await load()).faults)).toBe('');
  });

  it('puts its feet 0.30 to 1.35 m under its keel, 4.8 m apart and past both its ends, and stows them within its own width', async () => {
    const form = (await load()).part.form!;
    const foot = (jack: string, swing: number, down: number): number[] => {
      const { p, q } = jointPose(form, `jack.${jack}`, { names: ['jack.swing', `jack.${jack}`], values: Float64Array.of(swing, down) }, { p: { x: 0, y: 0, z: 0 }, q: { x: 0, y: 0, z: 0, w: 1 } });
      expect(Math.hypot(q.x, q.y)).toBeCloseTo(0, 6);
      return [p.x, p.y, p.z + form.marks.find((m) => m.id === `jack.${jack}`)!.at[2]];
    };
    for (const [jack, x, y] of [['a-l', -1, 1], ['a-r', 1, 1], ['b-l', -1, -1], ['b-r', 1, -1]] as const) {
      for (const down of [0.3, 1.35]) {
        const out = foot(jack, 1, down);
        expect(out[0]).toBeCloseTo(x * 2.4, 2);
        expect(out[1]).toBeCloseTo(y * 3.0, 2);
        expect(out[2]).toBeCloseTo(-2.2 - down, 3);
      }
      const stowed = foot(jack, 0, 0);
      expect(Math.abs(stowed[0]!) + 0.25).toBeLessThanOrEqual(2.2 + 1e-6);
      expect(stowed[2]).toBeCloseTo(-2.2, 6);
    }
  });
});

/** The jacks as a town sees them: on arms turned out, each run out by itself. */
describe('a module on the jacks of the kit', () => {
  const RADIUS = 1e6;
  const NAMES = ['jack.swing', 'jack.a-l', 'jack.a-r', 'jack.b-l', 'jack.b-r'];
  async function standing(down: number): Promise<{ craft: Standing; make: Makers }> {
    const files = cabin();
    files.physics['modules'] = [...(files.physics['modules'] as Json[]), { type: 'drive', id: 'swing', joint: 'jack.a-l-arm', rate: 0.2, soft: 0.5 }, ...NAMES.slice(1).map((joint) => ({ type: 'drive', id: joint, joint, rate: 0.12, soft: 0.4 }))];
    const { part } = await load(files);
    const form = part.form!;
    const channels: PartChannels = { names: NAMES, values: Float64Array.of(1, down, down, down, down) };
    const set = setOfForm({ ...part, form }, { default: 'x', classes: Object.fromEntries(form.solids.map((s) => [s.surface, {}])) } as never);
    const make = { joint: (_: unknown, i: number) => (i === 0 ? { p: v3.zero(), q: quat.identity() } : jointPose(form, form.joints[i - 1]!.id, channels, { p: v3.zero(), q: quat.identity() })) } as unknown as Makers;
    return { craft: { parts: [{ def: part, pos: v3.zero(), rot: quat.identity() }], sets: [{ set }] } as unknown as Standing, make };
  }

  it('stands on four feet, 4.8 by 6 m apart, that reach the ground 0.30 to 1.35 m under its keel, however far they are out now', async () => {
    for (const now of [0, 0.7]) {
      const { craft, make } = await standing(now);
      const stance = stanceOf(craft, make);
      expect(stance.belly).toBeCloseTo(-2.2, 2);
      expect(stance.feet.map((f) => [f.x.toFixed(1), f.y.toFixed(1)].join()).sort()).toEqual(['-2.4,-3.0', '-2.4,3.0', '2.4,-3.0', '2.4,3.0']);
      for (const under of [0.3, 1.35]) {
        const pose = { p: v3.new(0, 0, RADIUS + 2.2 + under), q: quat.identity() };
        for (const out of jacksAt(pose, stance, { radius: RADIUS, height: () => 0 })) expect(out).toBeCloseTo(under, 2);
      }
    }
  });
});

describe('a module with doors on all four sides', () => {
  it('is closed, and one walks from each to every other', async () => {
    for (const x of [1.8, 2.2, 2.3]) {
      const thing = await load(
        still({
          kits: [{ kit: 'module-shell', as: 'hull', args: { sides: [[-31.67, -0.6, 31.67, 0.6], [148.33, -0.6, 211.67, 0.6]] } }],
          sockets: [1, -1].map((s) => ({ id: s > 0 ? 'right' : 'left', at: [s * x, 0, 0], out: [s, 0, 0], up: [0, 0, 1], cls: 'h-seat', size: 2.9 })),
        }),
      );
      expect(told(checkThing(thing).faults), `ports ${x} m out`).toBe('');
    }
  }, 120_000);

  it('is open where nothing is fastened to its side', async () => {
    const thing = await load(still({ kits: [{ kit: 'module-shell', as: 'hull', args: { sides: [[148.33, -0.6, 211.67, 0.6]] } }] }));
    expect(told(checkThing(thing).faults)).toMatch(/room: room "hull\.room" is not closed/);
  });
});

describe('a room with a door at each end and something between them', () => {
  /** `rise`: what lies over the floor from the middle of the hall to its end, at the height of the far door; `ramp`: its slope, degrees. */
  const hall = (rise: number, ramp = 90): Json => {
    const from = 1 - rise / Math.tan((ramp * Math.PI) / 180);
    const wedge = [-2, 2].flatMap((x) => [[x, from, 0], [x, 1, rise], [x, 1, 0]]);
    return {
      zones: [{ id: 'hall', pieces: [{ at: [0, 0, 2], size: [4, 8, 4.2] }], up: [0, 0, 1], volume: 100, sealed: false, sound: 'lined', light: 'cabin-white' }],
      doors: [
        { id: 'a', zoneA: 'hall', zoneB: '', at: [0, -4, 0], up: [0, 0, 1], width: 1.2, height: 2.1, joint: null },
        { id: 'b', zoneA: 'hall', zoneB: '', at: [0, 4, rise], up: [0, 0, 1], width: 1.2, height: 2.1, joint: null },
      ],
      solids: [box([0, 0, -0.1], [4, 10, 0.2]), box([0, 3, rise / 2], [4, 4, rise]), ...(ramp < 90 ? [{ kind: 'hull', points: wedge, surface: 'steel' }] : [])],
    };
  };
  const faults = async (form: Json): Promise<string> => told(checkThing(await load(still(form))).faults);

  it('is walked through over every step and up every slope a suit gets over', async () => {
    for (const step of [0.05, 0.1, 0.25, 0.3]) expect(await faults(hall(step)), `a step of ${step} m`).toBe('');
    for (const slope of [10, 25, 30, 35]) expect(await faults(hall(0.6, slope)), `a slope of ${slope} degrees`).toBe('');
  }, 120_000);

  it('is not where the step is too high or the slope too steep', async () => {
    for (const form of [hall(0.5), hall(1.2, 45)]) expect(await faults(form)).toMatch(/way: door "b" cannot be walked to/);
  });
});

describe('a ladder', () => {
  const ladder = (more: Json): Json => ({ id: 'l', from: [0, 0, 0], to: [0, 0, 3], out: [0, -1, 0], rung: 0.3, foot: [0, -0.6, 0], head: [0, 1, 3], ...more });
  /** A ladder up to a floor 3 m over the ground. */
  const tower = (more: Json, solids: Json[]): Json => ({ ...more, solids: [box([0, 0, -0.1], [6, 6, 0.2]), box([0, 1.5, 2.9], [3, 2.9, 0.2]), ...solids] });
  const faults = async (form: Json): Promise<string> => told(checkThing(await load(still(form))).faults);

  it('is climbed when it is unfolded, whichever way it rests, and through a hatch that opens', async () => {
    for (const rest of [0, 170]) {
      const folding = tower({ rest: { fold: rest }, joints: [{ id: 'fold', type: 'hinge', parent: '', at: [0, 0, 3], axis: [1, 0, 0], range: [0, 170], channel: 'fold' }], ladders: [ladder({ on: 'fold', from: [0, 0, -3], to: [0, 0, 0], foot: null, head: null })] }, [box([0, 0, -1.5], [0.4, 0.04, 3], { on: 'fold' })]);
      expect(await faults(folding), `resting at ${rest} degrees`).toBe('');
    }
    const hatch = tower(
      {
        joints: [{ id: 'lid', type: 'hinge', parent: '', at: [0, -1.2, 1.5], axis: [1, 0, 0], range: [-100, 0], channel: 'lid' }],
        doors: [{ id: 'hatch', zoneA: '', zoneB: '', at: [0, -1.2, 1.5], up: [0, 1, 0], width: 1.2, height: 1.2, joint: 'lid' }],
        ladders: [ladder({})],
      },
      [box([0, 0.55, 0], [1.2, 1.1, 0.05], { on: 'lid' })],
    );
    expect(await faults(hatch)).not.toMatch(/ladder/);
  }, 120_000);

  it('is not climbed into what hangs over it', async () => {
    expect(await faults(tower({ ladders: [ladder({})] }, [box([0, -0.5, 2.4], [1, 1, 0.1])]))).toMatch(/ladder "l" solid 3 .* is in the way of who climbs it, 0\.[0-9] m from its foot/);
  });
});

describe('what is drawn out of doors', () => {
  const pier = (drawn: number): Promise<Loaded> => load(still({ solids: [box([0, 0, -0.5], [4, 10, 1], { surface: 'concrete' })] }, [seen([0, 0, -0.5 - drawn], [4, 10, 1])]));

  it('is a pier one stands on where one sees it', async () => {
    expect(told(checkThing(await pier(0)).faults)).toBe('');
  });
  it('is not one drawn 15 cm under the feet', async () => {
    expect(told(checkThing(await pier(0.15)).faults)).toMatch(/floor: solid 1 .* lies 15 cm under the one that is stood on/);
  });
});

describe('a car', () => {
  type Wheels = { at: number[]; spring: number }[];
  const real = fsDefSource();
  const car = async (change: (form: Json, wheels: Wheels) => void): Promise<string> => {
    const [form, physics] = structuredClone([await real.read('things/jeep/form.json'), await real.read('things/jeep/physics.json')]) as [Json, Json];
    change(form, (physics['modules'] as { type: string; wheels: Wheels }[]).find((m) => m.type === 'wheels')!.wheels);
    return told(checkThing(await load({ form, physics })).faults);
  };

  it('stands on the ground as it is drawn', async () => {
    expect(await car(() => {})).toBe('');
  });
  it('does not with its wheels hanging, hung too high, or on springs too soft for it', async () => {
    expect(await car((form) => delete form['rest'])).toMatch(/wheel "w-front-l" at rest it ends 18 cm under the ground/);
    const high = await car((form, wheels) => {
      for (const kit of (form['kits'] as { kit: string; at: number[] }[]).filter((k) => k.kit === 'wheel')) kit.at[2]! += 0.3;
      for (const w of wheels) w.at[2]! += 0.3;
    });
    expect(high).toMatch(/wheel "w-rear-r" at rest it ends \d+ cm over the ground/);
    expect(await car((_, wheels) => wheels.forEach((w) => (w.spring /= 2)))).toMatch(/wheel "w-front-l" at rest its spring is pressed in .* too far for the weight on it/);
  });
});

describe('a boat', () => {
  /** 10 x 4 m, 1 m of her under water; `up`: how much higher she is drawn. */
  const afloat = async (up: number, mass = 28_000): Promise<string> => {
    const thing = await load(still({ solids: [box([0, 0, up], [4, 10, 2])] }));
    const waterline = { length: 10, beam: 4, draught: 1, depth: 2, cwp: 0.7 };
    const part = { ...thing.part, dryMass: mass, comOffset: [0, 0, up], modules: [{ type: 'hull', waterline, kg: 1 }] } as unknown as Loaded['part'];
    return told(checkThing({ ...thing, part, kind: 'sea' }).faults);
  };
  it('lies in the water at the line she is drawn at', async () => {
    expect(await afloat(0)).toBe('');
    expect(await afloat(0.3)).toMatch(/she floats with the water 30 cm over the line she is drawn at/);
    expect(await afloat(0, 40_000)).toMatch(/her weight sinks/);
  });
});

describe('what is wrong with a thing is told by its name', () => {
  type Files = ReturnType<typeof cabin>;
  const form = <T>(f: Files, list: string): T[] => f.form[list] as T[];
  const planted: { fault: string; rule: Rule; where: RegExp; plant: (f: Files) => void }[] = [
    { fault: 'a hinge at the origin', rule: 'joint', where: /^joint "leaf"$/, plant: loose },
    { fault: 'a chest in the way of a door', rule: 'door', where: /^door "door"$/, plant: (f) => form(f, 'solids').push(box([0.2, 2.2, -0.6], [0.8, 0.4, 0.9])) },
    { fault: 'a floor drawn 3 cm under the one that is stood on', rule: 'floor', where: /at 0 -2\.3 -1\)/, plant: (f) => ((f.look as { model: { kit: { at: number[] }[] } }).model.kit[0]!.at = [0, -2.3, -1.03]) },
    { fault: 'a solid where nothing is drawn', rule: 'skin', where: /at -2\.3 1\.4 0\.9\)/, plant: (f) => form(f, 'solids').push(box([-2.3, 1.4, 0.9], [0.2, 0.2, 0.7])) },
    { fault: 'a wall too thin for its shadow', rule: 'room', where: /^wall "lining"$/, plant: thinSide },
  ];
  /** A hole in the side, and a sheet of 10 cm over it. */
  function thinSide(f: Files): void {
    form<{ args: Json }>(f, 'kits')[0]!.args = { a: ['door'], b: [], sides: [[170, -0.3, 190, 0.3]] };
    f.form['walls'] = [{ id: 'lining', kind: 'flat', at: [-2.2, 0.6, -0.6], u: [0, -1, 0], v: [0, 0, 1], size: [1.2, 1.2], thick: 0.1, surface: 'panel', openings: [] }];
  }
  /** What it turns stays where it was. */
  function loose(f: Files): void {
    form<{ at: number[] }>(f, 'joints')[0]!.at = [0, 0, 0];
    form<{ at: number[] }>(f, 'solids')[1]!.at = [0, 2.84, 0];
    (f.look as { model: { kit: { at: number[] }[] } }).model.kit[1]!.at = [0, 2.84, 0];
  }

  for (const { fault, rule, where, plant } of planted) {
    it(fault, async () => {
      const files = cabin();
      plant(files);
      const { faults } = checkThing(await load(files));
      expect(faults.filter((x) => x.rule === rule && where.test(x.where)), told(faults)).not.toHaveLength(0);
    });
  }
});

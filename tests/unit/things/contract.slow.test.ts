/** Every thing keeps what it promises to whoever walks, sits, drives and looks; and what breaks a promise is told by its name. */
import { describe, expect, it } from 'vitest';
import { jointPose } from '@/core/form/pose';
import { fsDefSource } from '@/core/defs/fsSource';
import type { DefSource } from '@/core/defs/loader';
import { checkThing, type Fault, type Rule } from '@/render/vehicle/kit/check';
import { loadThings, type Loaded } from '../../../tools/things/load';
import { sheetOf } from '../../../tools/things/sheet';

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
        { kit: 'seat-suited', as: 'desk', at: [1.2, 0.4, -0.6], args: { side: -1.05, down: 0.45, stand: 0.33 } },
        { kit: 'suit-rack', as: 'suit', at: [-1.3, 0.6, -1.05], rotDeg: [0, 0, 90], args: { zone: 'hull.room' }, repeat: { count: 2, step: [0, 0.7, 0] } },
        { kit: 'panel-switch', as: 'switch', at: [0.9, 2.6, 0.2], rotDeg: [0, 0, 180], args: { joint: 'leaf' } },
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
async function load(files = cabin()): Promise<Loaded> {
  const [thing] = await loadThings(over({ 'things/cabin/form.json': files.form, 'things/cabin/physics.json': files.physics, 'things/cabin/look.json': files.look }), ['cabin']);
  return thing!;
}
const told = (faults: readonly Fault[]): string => faults.map((f) => `${f.rule}: ${f.where} ${f.what}`).join('\n');

describe('the things of the game', () => {
  it('keep what they promise', async () => {
    for (const thing of await loadThings()) expect(told(checkThing(thing).faults), thing.id).toBe('');
  });

  it('are drawn on one sheet while one waits', async () => {
    const [car] = await loadThings(undefined, ['jeep']);
    const from = performance.now();
    expect(sheetOf(car!).subarray(1, 4).toString()).toBe('PNG');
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

/**
 * The vehicle's and the site's geometry built off the main thread (src/render/vehicle/modelBuild.ts,
 * modelWorker.ts; cold-start, the lead's word for item 2b): for EVERY part of every presentable vehicle,
 * EVERY structure of every pad and every outfit that people wear,
 *
 *   - what crosses from the worker is THE SAME BYTES as the generator's models on the spot (every LOD's arrays;
 *     everything else of a model field for field), and every array of the message is handed over, none copied;
 *   - what the page keeps for itself - the generator run WITHOUT ITS GEOMETRY for its functions (`hollowPart`,
 *     `hollowStructure`) - poses the part and lights it exactly as the whole run does, for the part's own
 *     states at rest and for states the flight brings (fired, deployed, charred, a fairing's petal).
 *
 * The worker runs `buildModels` on the definitions as they crossed to it (a structured clone) and posts the
 * result with `modelsTransfer`; here the same functions run in one process and the message crosses a
 * structured clone with the same transfer list.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { presentableVehicles } from '@/core/access/presentable';
import type { DefLibrary } from '@/core/contracts/defs';
import type { ModuleState } from '@/core/contracts/sim';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { padsOf } from '@/core/defs/sites';
import { PIECES } from '@/render/shared/human';
import { WARDROBE } from '@/render/shared/outfits';
import { generatePart, generateStructure, NEUTRAL_ANIM, type PartAnim, type PartVisual, type PoseInput } from '@/render/vehicle';
import { isPane } from '@/render/vehicle/materials';
import { buildModels, hollowPart, hollowStructure, modelsTransfer, type BuiltModels, type ModelRequest } from '@/render/vehicle/modelBuild';
import { outfitModels, type PersonModel } from '@/render/vehicle/outfitModels';
import { LEVEL_GROUND } from '@/render/vehicle/site/survey';
import type { SiteState } from '@/render/vehicle/site/types';
import { assembleVessel, vesselPartSnapshots } from '@/sim/vessel/public';

let defs: DefLibrary;
let crossedDefs: DefLibrary;
/** Every part of the presentable vehicles, once, with the module states of one of its instances in a stack at rest. */
const parts = new Map<string, readonly ModuleState[]>();
const structures: Extract<ModelRequest, { kind: 'structure' }>[] = [];

beforeAll(async () => {
  defs = await loadDefs(fsDefSource());
  crossedDefs = structuredClone(defs);
  for (const vehicle of presentableVehicles(defs)) {
    for (const p of vesselPartSnapshots(assembleVessel(defs, vehicle.id))) if (!parts.has(p.def)) parts.set(p.def, p.modules);
  }
  for (const site of Object.values(defs.sites)) for (const pad of padsOf(site)) pad.structures.forEach((_, index) => structures.push({ kind: 'structure', siteId: site.id, padId: pad.id, index, levelGround: true }));
});

const same = (a: ArrayBufferView, b: ArrayBufferView): boolean => a.byteLength === b.byteLength && Buffer.from(a.buffer, a.byteOffset, a.byteLength).equals(Buffer.from(b.buffer, b.byteOffset, b.byteLength));

/** A model's arrays against another's (by field), and the rest of it. */
function expectSameModels(crossed: BuiltModels, here: BuiltModels, what: string): { arrays: number; bytes: number } {
  let arrays = 0;
  let bytes = 0;
  expect(Object.keys(crossed), `${what}: the models`).toEqual(Object.keys(here));
  const compare = (a: unknown, b: unknown, where: string): unknown => {
    if (ArrayBuffer.isView(b)) {
      expect(ArrayBuffer.isView(a) && a.constructor === b.constructor && same(a as ArrayBufferView, b), `${where}: the bytes`).toBe(true);
      arrays++;
      bytes += b.byteLength;
      return null;
    }
    if (Array.isArray(b)) return b.map((x, i) => compare((a as unknown[])[i], x, `${where}[${i}]`));
    if (b !== null && typeof b === 'object') return Object.fromEntries(Object.entries(b).map(([k, x]) => [k, compare((a as Record<string, unknown>)[k], x, `${where}.${k}`)]));
    expect(a, where).toEqual(b);
    return b;
  };
  for (const name of Object.keys(here)) compare(crossed[name], here[name], `${what}.${name}`);
  return { arrays, bytes };
}

/** A worker's answer as it reaches the page. */
function cross(models: BuiltModels): BuiltModels {
  const transfer = modelsTransfer(models);
  expect(new Set(transfer).size).toBe(transfer.length);
  const crossed = structuredClone(models, { transfer });
  expect(transfer.every((b) => b.byteLength === 0), 'every array left the worker').toBe(true);
  return crossed;
}

describe("the worker's models", () => {
  it('of every part: the bytes of the generator on the spot, every array handed over', () => {
    let arrays = 0;
    let bytes = 0;
    for (const defId of parts.keys()) {
      const here = generatePart(defs, defs.parts[defId]!).models;
      const got = expectSameModels(cross(buildModels(crossedDefs, { kind: 'part', defId })), here, defId);
      arrays += got.arrays;
      bytes += got.bytes;
    }
    expect(parts.size).toBeGreaterThan(10);
    console.log(`the vehicle: ${parts.size} parts, ${arrays} arrays, ${(bytes / 1e6).toFixed(1)} MB: the worker's are the bytes generated on the spot`);
  }, 120_000);

  it('of every structure of every pad: the bytes of the generator on the spot', () => {
    let arrays = 0;
    let bytes = 0;
    for (const req of structures) {
      const site = defs.sites[req.siteId]!;
      const pad = padsOf(site).find((p) => p.id === req.padId)!;
      const s = pad.structures[req.index]!;
      const here = generateStructure(defs, site, s.model, s.params ?? {}, s, LEVEL_GROUND, pad).models;
      const got = expectSameModels(cross(buildModels(crossedDefs, req)), here, `${req.siteId}/${req.padId}/${s.model}#${req.index}`);
      arrays += got.arrays;
      bytes += got.bytes;
    }
    expect(structures.length).toBeGreaterThan(10);
    console.log(`the site: ${structures.length} structures, ${arrays} arrays, ${(bytes / 1e6).toFixed(1)} MB: the worker's are the bytes generated on the spot`);
  }, 120_000);
});

describe('the people of the worker', () => {
  const outfits = new Map([WARDROBE.clothes, WARDROBE.other, ...WARDROBE.suits.values()].map((o) => [o.id, o]));

  it('are whole at every level, whatever they wear, and a limb on the left is the one on the right', () => {
    for (const [outfit, { faces }] of outfits) {
      const got = cross(buildModels(crossedDefs, { kind: 'person', outfit, open: false })) as Record<string, PersonModel>;
      expectSameModels(got, outfitModels(outfit, false), outfit);
      const models = Object.values(got);
      for (const level of [0, 1, 2, 3]) {
        const there = new Set(models.filter((m) => m.levels.includes(level)).map((m) => m.person.piece));
        // (Far off the hands are the ends of the arms. Without a suit there is nothing to carry on the back.)
        for (const piece of PIECES) if (!(piece === 'pack' && outfit === WARDROBE.clothes.id) && !(level === 3 && piece.startsWith('hand'))) expect(there, `${outfit}, level ${level}`).toContain(piece);
      }
      expect(got['bootL|plain']!.same).toEqual(got['bootR|plain']!.same);
      expect(got['bootL|plain']!.same).not.toEqual(got['shinL|cloth']?.same ?? got['shinL|plain']!.same);
      // Whoever has the visor up has a face behind it, near by.
      const head = Object.values(buildModels(crossedDefs, { kind: 'person', outfit, open: true })) as PersonModel[];
      expect(new Set(head.map((m) => m.person.piece))).toEqual(new Set(['head']));
      expect(head.find((m) => m.person.dye === 'skin')!.levels.slice(0, 2)).toEqual([0, 1]);
      expect(head.flatMap((m) => m.materials.map((x) => x.name))).toContain(faces.skin);
    }
  });

  it('look out through a clear visor, not from behind a mirror', () => {
    for (const [outfit, { faces }] of outfits) {
      for (const open of [false, true]) {
        const head = (Object.values(buildModels(crossedDefs, { kind: 'person', outfit, open })) as PersonModel[]).filter((m) => m.person.piece === 'head');
        const near = (level: number): Set<string> => new Set(head.flatMap(({ levels, lods, materials }) => (levels.includes(level) ? lods[levels.indexOf(level)]!.groups.map((g) => materials[g.material]!.name) : [])));
        for (const level of [0, 1]) {
          // Whoever shows a face has no pane before it, and whoever shows none has a visor.
          const seen = near(level), face = seen.has(faces.skin!);
          expect([face || !open, face ? [...seen].filter(isPane) : seen.has(faces.visor!)], `${outfit}, level ${level}`).toEqual([true, face ? [] : true]);
        }
      }
    }
  });

  it('are not to be had in an outfit nobody has described', () => {
    expect(() => buildModels(crossedDefs, { kind: 'person', outfit: 'nothing', open: false })).toThrow('nothing');
  });
});

describe("the worker's own file", () => {
  it('takes the definitions once, answers each request by its id with every array in the transfer list, and answers a part it cannot build with the generator\'s word', async () => {
    // The worker's scope, as far as the file uses it: its handler, and what it posts.
    const posted: { answer: { id: number; ok: boolean; models?: BuiltModels; error?: string }; transfer: ArrayBuffer[] }[] = [];
    const scope = { onmessage: null as ((ev: { data: unknown }) => void) | null, postMessage: (answer: (typeof posted)[number]['answer'], transfer: ArrayBuffer[]) => void posted.push({ answer, transfer }) };
    const had = Object.getOwnPropertyDescriptor(globalThis, 'self');
    Object.defineProperty(globalThis, 'self', { value: scope, configurable: true, writable: true });
    try {
      await import('@/render/vehicle/modelWorker');
    } finally {
      if (had) Object.defineProperty(globalThis, 'self', had);
      else delete (globalThis as { self?: unknown }).self;
    }
    expect(scope.onmessage).not.toBeNull();
    // (Its first word, that its file is here, answers nothing.)
    posted.length = 0;
    const send = (data: unknown): void => scope.onmessage!({ data: structuredClone(data) });
    const defId = [...parts.keys()][0]!;
    // A request before the definitions: an answer, not a throw.
    send({ t: 'build', id: 1, request: { kind: 'part', defId } });
    expect(posted[0]!.answer).toEqual({ id: 1, ok: false, error: 'the definitions were not sent' });
    send({ t: 'defs', defs });
    send({ t: 'build', id: 2, request: { kind: 'part', defId } });
    send({ t: 'build', id: 3, request: structures[0]! });
    send({ t: 'build', id: 4, request: { kind: 'part', defId: 'no-such-part' } });
    expect(posted.map((p) => [p.answer.id, p.answer.ok])).toEqual([[1, false], [2, true], [3, true], [4, false]]);
    expect(posted[3]!.answer.error).toBe('vehicle: unknown part definition "no-such-part"');
    expect(posted[3]!.transfer).toEqual([]);
    for (const k of [1, 2]) {
      const { answer, transfer } = posted[k]!;
      expect(transfer.length).toBeGreaterThan(0);
      expect(new Set(transfer)).toEqual(new Set(modelsTransfer(answer.models!)));
    }
    expectSameModels(posted[1]!.answer.models!, generatePart(defs, defs.parts[defId]!).models, defId);
  }, 120_000);
});

/** What a visual emits for a state: every item in order, and its lights. */
function posed(visual: PartVisual, input: PoseInput): unknown {
  const items: unknown[] = [];
  visual.pose(input, (model, pos, rot, opts) => items.push({ model, pos: pos ? [...pos] : null, rot: rot ? [...rot] : null, opts: opts ? { ...opts } : null }));
  return { items, lights: visual.lights ? visual.lights(input) : null };
}

/** Module states the flight brings, made from a part's states at rest: every number moved, every flag turned. */
function varied(modules: readonly ModuleState[], k: number): ModuleState[] {
  const move = (value: unknown, key: string): unknown => {
    if (key === 'type') return value;
    if (typeof value === 'boolean') return k % 2 === 1 ? !value : value;
    if (typeof value === 'number') return value + (k === 1 ? 0.37 : k === 2 ? 1 : 2.5);
    if (Array.isArray(value)) return value.map((x) => move(x, ''));
    if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([kk, x]) => [kk, move(x, kk)]));
    return value;
  };
  return modules.map((m) => move(m, '') as ModuleState);
}

describe('a generator run without its geometry', () => {
  it('poses and lights every part as the whole run does, at rest and in the states the flight brings', () => {
    const anims: PartAnim[] = [{ ...NEUTRAL_ANIM }, { nozzleTemp: 1400, soot: 0.6, frost: 0.4, clamp: 0.5, antenna: 1, lamp: 1 }, { nozzleTemp: 600, soot: 1, frost: 0, clamp: 1, antenna: 0.3, lamp: 0.2 }];
    let states = 0;
    for (const [defId, modules] of parts) {
      const def = defs.parts[defId]!;
      const whole = generatePart(defs, def);
      const hollow = hollowPart(defs, defId);
      expect(hollow.sootSeconds, `${defId}: the soot time`).toBe(whole.sootSeconds);
      expect(typeof hollow.lights, `${defId}: lights`).toBe(typeof whole.lights);
      // The hollow run made no geometry.
      for (const model of Object.values(hollow.models)) for (const lod of model.lods) expect(lod.indices.length + lod.positions.length, `${defId}: a hollow model`).toBe(0);
      for (let k = 0; k < 4; k++) {
        for (const anim of anims) {
          for (const panel of [null, 0, 1]) {
            const input: PoseInput = { def, modules: k === 0 ? modules : varied(modules, k), panel, anim };
            expect(posed(hollow, input), `${defId}: state ${k}, panel ${String(panel)}`).toEqual(posed(whole, input));
            states++;
          }
        }
      }
    }
    console.log(`the vehicle: ${parts.size} parts in ${states} states: the hollow run poses and lights each as the whole run`);
  }, 120_000);

  it('poses every structure and gives its lamps as the whole run does', () => {
    const siteStates: SiteState[] = [{ night: 0, arms: 0, crewArm: 0 }, { night: 1, arms: 1, crewArm: 1 }, { night: 0.4, arms: 0.3, crewArm: 0.8 }];
    const emitted = (visual: ReturnType<typeof hollowStructure>, st: SiteState, moving: { arms: boolean; crewArm: boolean }): unknown => {
      const items: unknown[] = [];
      visual.pose(st, (model, pos, rot, opts) => items.push({ model, pos: pos ? [...pos] : null, rot: rot ? [...rot] : null, opts: opts ? { ...opts } : null }), moving);
      return items;
    };
    for (const req of structures) {
      const site = defs.sites[req.siteId]!;
      const pad = padsOf(site).find((p) => p.id === req.padId)!;
      const s = pad.structures[req.index]!;
      const whole = generateStructure(defs, site, s.model, s.params ?? {}, s, LEVEL_GROUND, pad);
      const hollow = hollowStructure(defs, req);
      expect(hollow.lights, `${s.model}#${req.index}: the lamps`).toEqual(whole.lights);
      for (const st of siteStates) for (const moving of [{ arms: false, crewArm: false }, { arms: true, crewArm: true }]) expect(emitted(hollow, st, moving), `${s.model}#${req.index}`).toEqual(emitted(whole, st, moving));
    }
  }, 120_000);
});

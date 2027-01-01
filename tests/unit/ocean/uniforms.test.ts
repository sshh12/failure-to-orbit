/** The block of numbers the sea's shaders read. Were it another size than they say, the picture would stop wherever there is sea. */
import { expect, it } from 'vitest';
import { packOceanUniforms, type OceanFrameData } from '@/render/ocean/uniforms';
import { OCEAN_UNIFORM_VEC4, OCEAN_WAVES_WGSL } from '@/render/ocean/shaders/waves';
import { CASCADE_COUNT, CASCADE_MIPS } from '@/render/ocean/spectrum';
import { FOAM_LEVELS } from '@/render/ocean/foamCriterion';
import { NO_WAKES, WAKE_STACKS, wakeStack } from '@/render/ocean/wakeMap';

/** The place of every field of a struct of the shaders in it, vec4, and its size. */
function layout(name: string): { at: Record<string, number>; size: number } {
  const at: Record<string, number> = {};
  let size = 0;
  const of = (type: string): number => {
    const list = /^array<(.*), (\d+)>$/.exec(type);
    return list ? of(list[1]!) * Number(list[2]) : /^vec4[fu]$/.test(type) ? 1 : layout(type).size;
  };
  const body = new RegExp(`struct ${name} \\{([^}]*)\\}`).exec(OCEAN_WAVES_WGSL)![1]!.replace(/\/\/.*$/gm, '');
  for (const [, field, type] of body.matchAll(/(\w+): (vec4[fu]|\w+(?:<[^>]*>)?),/g)) {
    at[field!] = size;
    size += of(type!);
  }
  return { at, size };
}

const O = { x: 0, y: 0, z: 1 };
const spectrum = { band: { length: 100 }, filteredSlopeFraction: new Array<number>(CASCADE_MIPS).fill(0), slopeVariance: 0, heightVariance: 0, meanOmega: 1 };
const calm = {
  cHat: O, e: O, f: O, rot: new Array(9).fill(0), prevRot: new Array(9).fill(0), refRel: O, refRelPrev: O,
  capRead: {}, swell: { count: 0, dirK: new Float32Array(64), ampPhase: new Float32Array(64) }, swellPrevPhase: new Float32Array(16),
  cascadeOrigin: Array.from({ length: CASCADE_COUNT }, () => [0, 0]), cascades: new Array(CASCADE_COUNT).fill(spectrum), cascadeResidual: new Array(CASCADE_COUNT).fill(0),
  vessels: [], aloft: false, fewRays: false, ripples: [], ripple: {}, wakes: NO_WAKES,
  detail: [0, 1].map(() => ({ origin: [0, 0] })), field: { extent: 1 }, long: { spectrum, copies: [0, 1].map(() => ({ origin: [0, 0] })) },
  surf: {}, foamLevels: Array.from({ length: FOAM_LEVELS }, () => ({ x: 0, y: 0, texel: 1, valid: false })), streak: {},
} as unknown as OceanFrameData;

it('is as long as they take it to be, with everything in its place', () => {
  const { at, size } = layout('OceanUniforms');
  expect(OCEAN_UNIFORM_VEC4).toBe(size);
  const f = new Float32Array(size * 4);
  const u = new Uint32Array(f.buffer);
  const stacks = WAKE_STACKS.map((levels, i) => wakeStack(1000 * i, 0, 0.1, 512, levels, { x: 0, y: 0 }));
  const vessels = [{ x: 0, y: 0, bow: [1, 0], halfBreadth: 1, top: 1, quiet: 0, strength: 0 }, { x: 2, y: 3, bow: [5, 7], halfBreadth: 11, top: 13, quiet: 17, strength: 0.5 }] as OceanFrameData['vessels'];
  packOceanUniforms({ ...calm, vessels, aloft: true, wakes: { size: 512, arms: true, stacks }, streak: { sin: 0.6, cos: 0.8, along: 7, across: 9 } }, f, u);
  const read = (field: string, i = 0): number[] => [...f.slice((at[field]! + i) * 4, (at[field]! + i + 1) * 4)];
  // The first window of the second stack, the stack itself, and what comes long after them.
  expect(read('wake', WAKE_STACKS[0])).toEqual([1000, 0, 4, 512]);
  expect(read('wakeStacks', 1)).toEqual([1000, 0, 4, 1]);
  expect(read('streak')[2]).toBe(7);
  // The second vessel, two of them long: her place and her bow; her breadth, her top, how wide the water about her is quiet, and how much.
  expect(u[at['counts']! * 4 + 1]).toBe(2);
  expect(read('vessels', 2)).toEqual([2, 3, 5, 7]);
  expect(read('vessels', 3)).toEqual([11, 13, 17, 0.5]);
  // Waves that ships make, something in the air, and an image of few rays: a flag each.
  const flags = (arms: boolean, aloft: boolean, fewRays = false): number => {
    packOceanUniforms({ ...calm, aloft, fewRays, wakes: { ...NO_WAKES, arms } }, f, u);
    return u[at['counts']! * 4 + 3]! & 7;
  };
  expect([flags(false, false), flags(true, false), flags(false, true), flags(false, false, true)]).toEqual([0, 1, 2, 4]);
});

/** The graphics card goes while something is being made on it: the page hears of the loss alone, and of no fault beside it. */
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createBufferChecked, createTextureChecked } from '@/render/core/util/gpu';

const unheard: unknown[] = [];
const hear = (e: unknown): void => void unheard.push(e);
beforeEach(() => void process.on('unhandledRejection', hear));
afterEach(() => void process.off('unhandledRejection', hear));

const card = (answers: () => Promise<{ message: string } | null>): GPUDevice =>
  ({ pushErrorScope() {}, popErrorScope: answers, createTexture: () => ({}), createBuffer: () => ({}) }) as unknown as GPUDevice;
const make = async (device: GPUDevice): Promise<string[]> => {
  const said: string[] = [];
  createTextureChecked(device, { label: 'sea', size: [1, 1], format: 'rgba8unorm', usage: 0 }, (m) => said.push(m));
  createBufferChecked(device, { label: 'rows', size: 4, usage: 0 }, (m) => said.push(m));
  await new Promise((resolve) => setTimeout(resolve, 10));
  return said;
};

it('a card that is lost while a texture is made brings no fault of the page with it', async () => {
  expect(await make(card(() => Promise.reject(new Error('Instance dropped in popErrorScope'))))).toEqual([]);
  expect(unheard).toEqual([]);
});

it('what does not fit on a card that is there is said', async () => {
  expect(await make(card(() => Promise.resolve({ message: 'no room' })))).toEqual(['texture sea: validation error: no room', 'texture sea: out of GPU memory: no room', 'buffer rows: out of GPU memory: no room']);
});

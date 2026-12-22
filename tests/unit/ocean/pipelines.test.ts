/**
 * The ocean's pipeline set (src/render/ocean/pipelines.ts): every pipeline is created
 * ahead and asynchronously, `ready()` says whether a frame may use them, and a frame that asks never makes the
 * device create anything synchronously that it has not created asynchronously before.
 */
import { describe, expect, it } from 'vitest';
import { createShaderLibrary } from '@/render/core/shaders/library';
import { OceanPipelines } from '@/render/ocean/pipelines';

function fakeDevice() {
  const log: string[] = [];
  const waiting: (() => void)[] = [];
  const asyncMade = new Set<string>();
  const key = (d: { label: string; vertex?: { module: { code: string } }; compute?: { module: { code: string } } }): string => `${d.label}\n${(d.vertex ?? d.compute)!.module.code}`;
  const sync = (d: Parameters<typeof key>[0]): unknown => {
    // What the real device answers from its cache costs nothing; anything else is a compile on the spot.
    log.push(`${asyncMade.has(key(d)) ? 'cached' : 'SYNC'} ${d.label}`);
    return { label: d.label };
  };
  const later = (d: Parameters<typeof key>[0]): Promise<unknown> => {
    log.push(`async ${d.label}`);
    return new Promise((resolve) => {
      waiting.push(() => {
        asyncMade.add(key(d));
        resolve({ label: d.label });
      });
    });
  };
  const device = {
    createShaderModule: (d: { label: string; code: string }) => ({ label: d.label, code: d.code, getCompilationInfo: () => Promise.resolve({ messages: [] }) }),
    createRenderPipeline: sync,
    createComputePipeline: sync,
    createRenderPipelineAsync: later,
    createComputePipelineAsync: later,
  };
  /** Let every asynchronous creation started so far finish, and the promise chains run. */
  const settle = async (): Promise<void> => {
    for (let round = 0; round < 4; round++) {
      for (const w of waiting.splice(0)) w();
      for (let i = 0; i < 12; i++) await Promise.resolve();
    }
  };
  return { device: device as unknown as GPUDevice, log, settle, waiting };
}

function setup() {
  const d = fakeDevice();
  const errors: string[] = [];
  const lib = createShaderLibrary(d.device, (m) => errors.push(m));
  lib.register('sea', 'const SEA = 1;');
  lib.register('sky', 'const SKY = 1;');
  lib.register('other', 'const OTHER = 1;');
  const pipes = new OceanPipelines(lib, (m) => errors.push(m));
  const surface = pipes.add((module) => {
    const m = module('ocean.surface', '#include "sea"\n#include "sky"\nfn fs() {}');
    return d.device.createRenderPipeline({ label: 'ocean.surface', layout: 'auto', vertex: { module: m, entryPoint: 'vs' } });
  });
  const wake = pipes.add((module) => d.device.createComputePipeline({ label: 'ocean.wake', layout: 'auto', compute: { module: module('ocean.wake', '#include "sea"\nfn wake() {}'), entryPoint: 'wake' } }));
  return { ...d, lib, pipes, surface, wake, errors };
}

describe('the ocean pipeline set', () => {
  it('creates everything ahead and asynchronously on the first ready(), and says ready only when all of it exists', async () => {
    const s = setup();
    expect(s.pipes.current()).toBe(false);
    expect(s.pipes.ready()).toBe(false);
    expect(s.log).toEqual(['async ocean.surface', 'async ocean.wake']);
    // Asked again in the frames meanwhile: nothing more is started, nothing is made on the spot.
    expect(s.pipes.ready()).toBe(false);
    expect(s.pipes.settled()).toBe(false);
    expect(s.log).toHaveLength(2);
    await s.settle();
    expect(s.pipes.ready()).toBe(true);
    expect(s.pipes.settled()).toBe(true);
    // The builds that are kept were answered from what the asynchronous creation made.
    expect(s.log.filter((l) => l.startsWith('SYNC'))).toEqual([]);
    expect(s.log.filter((l) => l.startsWith('cached'))).toEqual(['cached ocean.surface', 'cached ocean.wake']);
    const before = s.log.length;
    s.surface.get();
    s.wake.get();
    expect(s.log).toHaveLength(before);
    expect(s.errors).toEqual([]);
  });

  it('a chunk of one pipeline replaced: not ready, created ahead again, nothing on the spot; a chunk of none: still ready', async () => {
    const s = setup();
    s.pipes.ready();
    await s.settle();
    expect(s.pipes.ready()).toBe(true);
    s.lib.register('other', 'const OTHER = 2;');
    expect(s.pipes.ready()).toBe(true);
    s.log.length = 0;
    s.lib.register('sky', 'const SKY = 2;');
    expect(s.pipes.current()).toBe(false);
    expect(s.pipes.settled()).toBe(false);
    expect(s.pipes.ready()).toBe(false);
    // Only the surface includes the sky.
    expect(s.log).toEqual(['async ocean.surface']);
    expect(s.pipes.ready()).toBe(false);
    await s.settle();
    expect(s.pipes.ready()).toBe(true);
    expect(s.log).toEqual(['async ocean.surface', 'cached ocean.surface']);
  });

  it('a chunk replaced while the creation is under way is followed: ready only with the pipelines of the new source', async () => {
    const s = setup();
    s.pipes.ready();
    s.lib.register('sea', 'const SEA = 2;');
    expect(s.pipes.ready()).toBe(false);
    await s.settle();
    expect(s.pipes.ready()).toBe(true);
    expect(s.log.filter((l) => l.startsWith('SYNC'))).toEqual([]);
    expect(s.log.filter((l) => l.startsWith('async'))).toEqual(['async ocean.surface', 'async ocean.wake', 'async ocean.surface', 'async ocean.wake']);
    // And once more afterwards, with one of the builds made on the spot by a debug hook meanwhile.
    s.lib.register('sea', 'const SEA = 3;');
    s.log.length = 0;
    s.pipes.buildNow();
    expect(s.log).toEqual(['SYNC ocean.surface', 'SYNC ocean.wake']);
    expect(s.pipes.ready()).toBe(true);
    expect(s.pipes.settled()).toBe(true);
  });

  it('a build made on the spot while a creation ahead is under way is kept, and the set is ready when that creation ends', async () => {
    const s = setup();
    s.pipes.ready();
    s.pipes.buildNow();
    expect(s.pipes.settled()).toBe(false);
    await s.settle();
    expect(s.pipes.ready()).toBe(true);
    s.lib.register('sky', 'const SKY = 5;');
    expect(s.pipes.current()).toBe(false);
  });

  it('a build that throws is reported once and nothing is started again', async () => {
    const d = fakeDevice();
    const errors: string[] = [];
    const lib = createShaderLibrary(d.device, () => {});
    const pipes = new OceanPipelines(lib, (m) => errors.push(m));
    pipes.add(() => {
      throw new Error('no such layout');
    });
    expect(pipes.ready()).toBe(false);
    await d.settle();
    expect(pipes.ready()).toBe(false);
    await d.settle();
    expect(errors).toEqual(['ocean: a pipeline could not be built: no such layout']);
    expect(pipes.settled()).toBe(true);
  });
});

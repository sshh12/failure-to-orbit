/**
 * THE METER'S READBACK (round picture-stability 4, item 4; post/exposureMeter.ts MeterReadback): which frames' counts are
 * copied for the read and when their map is asked for, on a fake device that records the copies and the maps. In the
 * live loop the knobs hold (on, every, mapDelay); in deterministic mode every frame is copied and mapped at once, as
 * before the knobs existed (the reference images' metering); `settled` maps what waits.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { HISTOGRAM_BINS } from '@/render/core/post/exposure';
import { ExposureMeter, METER_READBACK_DEFAULT, METER_READBACK_EXACT } from '@/render/core/post/exposureMeter';

interface FakeBuffer {
  label: string;
  size: number;
  mapAsync(): Promise<void>;
  getMappedRange(): ArrayBuffer;
  unmap(): void;
  destroy(): void;
}

function harness(fill?: (words: Uint32Array) => void): { meter: ExposureMeter; frame(): void; copies: FakeBuffer[]; maps: FakeBuffer[]; arrive(): Promise<void>; settle(): Promise<void> } {
  const copies: FakeBuffer[] = [];
  const maps: FakeBuffer[] = [];
  const resolvers: (() => void)[] = [];
  const buffer = (d: { label?: string; size: number }): FakeBuffer => {
    const b: FakeBuffer = {
      label: d.label ?? '',
      size: d.size,
      mapAsync: () => {
        maps.push(b);
        return new Promise<void>((r) => resolvers.push(r));
      },
      getMappedRange: () => {
        const data = new ArrayBuffer(d.size);
        fill?.(new Uint32Array(data));
        return data;
      },
      unmap: () => undefined,
      destroy: () => undefined,
    };
    return b;
  };
  const device = {
    createBindGroupLayout: () => ({}),
    createBuffer: buffer,
    createPipelineLayout: () => ({}),
    createComputePipeline: () => ({}),
    createBindGroup: () => ({}),
    queue: { writeBuffer: () => undefined },
  };
  const shaders = { tracked: <T>(f: () => T) => ({ get: f }), createModule: () => ({}) };
  const meter = new ExposureMeter({ device, frameBindGroupLayout: {} } as never, shaders as never);
  const pass = { setPipeline: () => undefined, setBindGroup: () => undefined, dispatchWorkgroups: () => undefined, end: () => undefined };
  const encoder = { clearBuffer: () => undefined, beginComputePass: () => pass, copyBufferToBuffer: (_s: unknown, _o: number, dst: FakeBuffer) => copies.push(dst) };
  const frameCtx = { renderSize: [64, 64] };
  const perf = { gpuPass: () => undefined };
  const view = {};
  return {
    meter,
    copies,
    maps,
    frame: () => {
      meter.run(encoder as never, frameCtx as never, perf as never, {} as never, view as never, view as never, view as never, view as never, { twoExposures: false, cabinGain: 1 });
      meter.afterTransparent(encoder as never, frameCtx as never, perf as never, {} as never, null);
      meter.afterSubmit();
    },
    // The maps asked for so far arrive (not `settled`, which would also ask for those that wait).
    arrive: async () => {
      for (const r of resolvers.splice(0)) r();
      await new Promise((r) => setTimeout(r, 0));
    },
    settle: async () => {
      const s = meter.settled();
      for (const r of resolvers.splice(0)) r();
      await s;
    },
  };
}

beforeAll(() => {
  const g = globalThis as Record<string, unknown>;
  g['GPUBufferUsage'] ??= { MAP_READ: 1, COPY_SRC: 4, COPY_DST: 8, UNIFORM: 64, STORAGE: 128 };
  g['GPUShaderStage'] ??= { COMPUTE: 4 };
  g['GPUMapMode'] ??= { READ: 1 };
});

describe('the meter\'s readback: its cadence and the delay of its map in the live loop, every frame at once in deterministic mode', () => {
  it('the live loop\'s default (round 5): one frame in three, mapped two frames late; every frame at once in deterministic mode', async () => {
    expect(METER_READBACK_DEFAULT).toEqual({ on: true, every: 3, mapDelay: 2 });
    expect(METER_READBACK_EXACT).toEqual({ on: true, every: 1, mapDelay: 0 });
    const h = harness();
    const seen: [number, number][] = [];
    for (let i = 0; i < 6; i++) {
      h.frame();
      seen.push([h.copies.length, h.maps.length]);
      await h.arrive();
    }
    expect(seen).toEqual([
      [1, 0],
      [1, 0],
      [1, 1],
      [2, 1],
      [2, 1],
      [2, 2],
    ]);
    // Deterministic mode: the waiting reads mapped at once, then every frame copied and mapped at once.
    h.meter.setLive(false);
    h.frame();
    expect([h.copies.length, h.maps.length]).toEqual([3, 3]);
  });

  it('every frame copied and mapped at once (every 1, mapDelay 0): three reads at most under way', async () => {
    const h = harness();
    h.meter.setReadback({ every: 1, mapDelay: 0 });
    for (let i = 0; i < 2; i++) h.frame();
    expect(h.copies.length).toBe(2);
    expect(h.maps).toEqual(h.copies);
    for (let i = 0; i < 3; i++) h.frame();
    expect(h.copies.length).toBe(3);
    await h.arrive();
    h.frame();
    expect(h.copies.length).toBe(4);
    expect(h.maps.length).toBe(4);
  });

  it('every n: one frame in n is copied; mapDelay d: a copy is mapped d frames after its submission', async () => {
    const h = harness();
    h.meter.setReadback({ every: 3, mapDelay: 2 });
    const seen: [number, number][] = [];
    for (let i = 0; i < 9; i++) {
      h.frame();
      seen.push([h.copies.length, h.maps.length]);
      await h.arrive();
    }
    // Copies at frames 0, 3, 6; each mapped two frames later (frames 2, 5, 8).
    expect(seen).toEqual([
      [1, 0],
      [1, 0],
      [1, 1],
      [2, 1],
      [2, 1],
      [2, 2],
      [3, 2],
      [3, 2],
      [3, 3],
    ]);
  });

  it('off: nothing is copied; deterministic mode reads every frame at once whatever the knobs; settled maps what waits', async () => {
    const h = harness();
    h.meter.setReadback({ on: false });
    for (let i = 0; i < 4; i++) h.frame();
    expect(h.copies.length).toBe(0);
    h.meter.setReadback({ on: true, every: 4, mapDelay: 3 });
    h.frame();
    expect([h.copies.length, h.maps.length]).toEqual([1, 0]);
    // A frame-exact capture asks for the reads: the waiting copy is mapped now.
    await h.settle();
    expect(h.maps.length).toBe(1);
    h.meter.setLive(false);
    for (let i = 0; i < 3; i++) {
      h.frame();
      expect([h.copies.length, h.maps.length]).toEqual([2 + i, 2 + i]);
      await h.arrive();
    }
    // Back in the live loop the knobs hold again: one copy in any four frames.
    h.meter.setLive(true);
    for (let i = 0; i < 4; i++) {
      h.frame();
      await h.arrive();
    }
    expect(h.copies.length).toBe(5);
  });

  it('two exposures: the word after the sunlit share is the cabin\'s samples; an interior view evaluated with them states it, an exterior view and one exposure do not', async () => {
    // The buffer: three histograms, the disc's two words, the sunlit share, THE CABIN's SAMPLES, the drawn histogram.
    const at = HISTOGRAM_BINS * 3 + 2 + 1;
    const h = harness((w) => {
      w[10] = 7; // a lit sample in the geometry histogram
      w[at] = 1234;
    });
    h.meter.setLive(false);
    h.frame();
    await h.settle();
    const base = { sunIlluminance: 0, sunVisibility: 0, litObjectInView: false, exposureCompensation: 0, minEv100: null };
    h.meter.evaluate({ ...base, kind: 'interior' }, 0, true);
    expect(h.meter.inputSnapshot()!.cabinSamples).toBe(1234);
    h.meter.evaluate({ ...base, kind: 'interior' }, 0, false);
    expect(h.meter.inputSnapshot()!.cabinSamples).toBeUndefined();
    h.meter.evaluate({ ...base, kind: 'external' }, 0, true);
    expect(h.meter.inputSnapshot()!.cabinSamples).toBeUndefined();
    // The geometry histogram where it was.
    expect(h.meter.inputSnapshot()!.histogram[10]).toBe(7);
  });
});

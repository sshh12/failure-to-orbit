/**
 * THE METER'S READBACK (round picture-stability 4, item 4; post/exposureMeter.ts MeterReadback): which frames' counts are
 * copied for the read and when their map is asked for, on a fake device that records the copies and the maps. In the
 * live loop the knobs hold (on, every, mapDelay); in deterministic mode every frame is copied and mapped at once, as
 * before the knobs existed (the reference images' metering); `settled` maps what waits.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { HISTOGRAM_BINS, luminanceBin } from '@/render/core/post/exposure';
import { ExposureMeter, METER_READBACK_DEFAULT, METER_READBACK_EXACT } from '@/render/core/post/exposureMeter';

interface FakeBuffer {
  label: string;
  size: number;
  mapAsync(): Promise<void>;
  getMappedRange(): ArrayBuffer;
  unmap(): void;
  destroy(): void;
}

function harness(fill?: (words: Uint32Array) => void, size = 64): { meter: ExposureMeter; frame(kind?: 'external' | 'interior'): void; copies: FakeBuffer[]; maps: FakeBuffer[]; arrive(): Promise<void>; settle(): Promise<void> } {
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
  const resources = { get: () => ({}), version: () => 0 };
  const shaders = { tracked: <T>(f: () => T) => ({ get: f }), createModule: () => ({}) };
  const meter = new ExposureMeter({ device, resources, frameBindGroupLayout: {} } as never, shaders as never);
  const pass = { setPipeline: () => undefined, setBindGroup: () => undefined, dispatchWorkgroups: () => undefined, end: () => undefined };
  const encoder = { clearBuffer: () => undefined, beginComputePass: () => pass, copyBufferToBuffer: (_s: unknown, _o: number, dst: FakeBuffer) => copies.push(dst) };
  const perf = { gpuPass: () => undefined };
  const view = {};
  return {
    meter,
    copies,
    maps,
    frame: (kind = 'external') => {
      const frameCtx = { renderSize: [size, size], camera: { kind } };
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
    // The buffer: three histograms, the disc's three words, the sunlit share, THE CABIN's SAMPLES, the drawn histogram.
    const at = HISTOGRAM_BINS * 3 + 3 + 1;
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

  describe('a glow in a cabin\'s windows', () => {
    const SAMPLES = 128 * 128;
    const base = { sunIlluminance: 0, sunVisibility: 0, litObjectInView: false, exposureCompensation: 0, minEv100: null, kind: 'interior' as const };
    const DRAWN = HISTOGRAM_BINS * 3 + 3 + 1 + 1;
    let glow = 0;
    let sparks = 0;
    let panes = 0.25;
    let earth = 0;
    /** A dim cabin, and a part of the frame that the transparent pass made this bright; sparks over a three hundredth; a sunlit planet in a thirtieth. */
    const seat = (): ReturnType<typeof harness> => {
      const h = harness((w) => {
        w[luminanceBin(3)] = w[HISTOGRAM_BINS + luminanceBin(3)] = 0.75 * SAMPLES;
        w[DRAWN + luminanceBin(glow)] = panes * SAMPLES;
        if (sparks > 0) w[DRAWN + luminanceBin(sparks)] = SAMPLES / 300;
        if (earth > 0) w[luminanceBin(earth)] = SAMPLES / 30;
      }, 512);
      h.meter.setLive(false);
      return h;
    };
    const shot = async (h: ReturnType<typeof harness>, level: number, kind: 'external' | 'interior' = 'interior'): Promise<void> => {
      glow = level;
      h.frame(kind);
      await h.settle();
    };

    it('is metered as bright as the frame drew it', async () => {
      const h = seat();
      for (const level of [300, 5000]) {
        await shot(h, level);
        for (let t = 0; t < 8; t += 0.1) h.meter.evaluate(base, 0.1);
        const r = h.meter.last();
        expect(Math.abs(Math.log2(r.farLevel / level)), `${level} cd/m^2`).toBeLessThan(0.1);
        expect(r.farWeight, `${level} cd/m^2`).toBeGreaterThan(0.9);
      }
    });

    it('does not make the cabin pulse with its flicker, or with a thruster that fires past a pane', async () => {
      const h = seat();
      let still = 0;
      const steady = async (level: number, f: number): Promise<void> => {
        await shot(h, level);
        const target = h.meter.evaluate(base, 1 / 60).targetEv100;
        if (f === 90) still = target;
        if (f > 90) expect(Math.abs(target - still), `frame ${f}`).toBeLessThan(0.15);
      };
      // Ten flickers a second by a fifth; then bursts of half a second, five stops brighter, every second.
      for (let f = 0; f < 180; f++) await steady(90 * (1 + 0.22 * Math.sin((f / 6) * 2 * Math.PI)), f);
      for (let f = 0; f < 360; f++) await steady(f % 60 < 30 ? 90 * 32 : 90, f);
    });

    it('nor with the sparks that fly past, as bright as they are', async () => {
      const h = seat();
      await shot(h, 300);
      const still = h.meter.evaluate(base, 1 / 60);
      for (let f = 0; f < 60; f++) {
        sparks = f % 12 < 6 ? 30_000 : 0;
        await shot(h, 300);
        const r = h.meter.evaluate(base, 1 / 60);
        expect(Math.abs(r.targetEv100 - still.targetEv100), `frame ${f}`).toBeLessThan(0.1);
        expect(Math.abs(Math.log2(r.farLevel / still.farLevel)), `frame ${f}`).toBeLessThan(0.2);
      }
      sparks = 0;
    });

    it('is followed when it begins, although the panes mirrored the cabin before', async () => {
      const h = seat();
      // Six stops a second out of the mirrored cabin, then four fifths of a stop.
      for (let t = 0; t < 8; t += 0.1) {
        const level = 0.07 * 2 ** (Math.min(9, 6 * t) + 0.8 * Math.max(0, t - 1.5));
        await shot(h, level);
        const r = h.meter.evaluate(base, 0.1);
        if (t > 3) expect(Math.log2(level / r.farLevel), `after ${t.toFixed(1)} s`).toBeLessThan(1);
      }
    });

    it('is known at once on a look back from the panel to the window', async () => {
      const h = seat();
      const steady = async (seconds: number, level: number): Promise<number> => {
        await shot(h, level);
        for (let t = 0; t < seconds; t += 0.1) h.meter.evaluate(base, 0.1);
        return h.meter.last().farLevel;
      };
      const before = await steady(3, 1600);
      const share = panes;
      panes = 0;
      await steady(8, 1600);
      panes = share;
      await shot(h, 1600);
      expect(Math.abs(Math.log2(h.meter.evaluate(base, 1 / 60).farLevel / before))).toBeLessThan(0.1);
    });

    it('nor does a thruster that fires in front of the panes make the cabin pulse while the glow is faint', async () => {
      const h = seat();
      await shot(h, 12);
      for (let f = 0; f < 60; f++) h.meter.evaluate(base, 1 / 60);
      const still = h.meter.evaluate(base, 1 / 60).targetEv100;
      for (let f = 0; f < 360; f++) {
        await shot(h, f % 120 < 18 ? 330 : 12);
        expect(Math.abs(h.meter.evaluate(base, 1 / 60).targetEv100 - still), `frame ${f}`).toBeLessThan(0.3);
      }
    });

    it('nor does the thruster change how a sunlit planet in the window is exposed', async () => {
      const h = seat();
      const day = { ...base, sunIlluminance: 130_000, sunVisibility: 1, sunDirectShare: 1, sunElevationSin: 0.3, litObjectInView: true, litBodyInView: true };
      earth = 6000;
      await shot(h, 4);
      for (let f = 0; f < 60; f++) h.meter.evaluate(day, 1 / 60);
      const still = h.meter.evaluate(day, 1 / 60);
      expect(still.farWeight).toBeGreaterThan(0.5);
      for (let f = 0; f < 240; f++) {
        await shot(h, f % 120 < 18 ? 330 : 4);
        const r = h.meter.evaluate(day, 1 / 60);
        expect(Math.abs(r.targetEv100 - still.targetEv100), `frame ${f}`).toBeLessThan(0.1);
        expect(Math.abs(Math.log2(r.farLevel / still.farLevel)), `frame ${f}`).toBeLessThan(0.2);
        expect(Math.abs(r.farWeight - still.farWeight), `frame ${f}`).toBeLessThan(0.1);
      }
      earth = 0;
    });

    it('has its say in a sliver of a pane by the sliver\'s size, with no step', async () => {
      const targets: number[] = [];
      for (panes of [0.004, 0.0045, 0.0049, 0.0051, 0.0055, 0.006]) {
        const h = seat();
        await shot(h, 1600);
        targets.push(h.meter.evaluate(base, 1 / 60).targetEv100);
      }
      panes = 0.25;
      targets.slice(1).forEach((t, i) => expect(Math.abs(t - targets[i]!)).toBeLessThan(0.4));
    });

    it('is known at once in a cabin that is cut to, which a thruster that fires just then does not change, and where a sequence starts again', async () => {
      const h = seat();
      const outside = { ...base, kind: 'external' as const };
      h.meter.evaluate(outside, 1 / 60);
      await shot(h, 400_000, 'external');
      for (let f = 0; f < 18; f++) {
        h.meter.evaluate(base, 1 / 60);
        await shot(h, 300);
      }
      expect(Math.abs(Math.log2(h.meter.evaluate(base, 1 / 60).farLevel / 300))).toBeLessThan(0.1);
      for (let f = 0; f < 12; f++) {
        await shot(h, 5000);
        expect(Math.abs(Math.log2(h.meter.evaluate(base, 1 / 60).farLevel / 300)), `frame ${f}`).toBeLessThan(0.1);
      }
      for (let f = 0; f < 60; f++) h.meter.evaluate(base, 1 / 60);
      h.meter.restartSequence();
      await shot(h, 5000);
      expect(Math.abs(Math.log2(h.meter.evaluate(base, 1 / 60).farLevel / 5000))).toBeLessThan(0.1);
    });
  });
});

describe('a craft in orbit behind a mountain at the limb', () => {
  it.each([0, 1, 2])('is exposed for the night it is in although the smooth body lets the star up, and stops down with the first counts that show its first sunlight (it comes %i pictures after a reading of every third)', async (after) => {
    let hidden = 1;
    const h = harness((w) => {
      w[HISTOGRAM_BINS * 3 + 2] = hidden;
    });
    const dt = 1 / 60;
    let ev = 5;
    let target = 5;
    const shot = async (): Promise<void> => {
      h.meter.starShare(1);
      h.frame();
      await h.arrive();
      const sunVisibility = h.meter.discVisibility(1);
      target = h.meter.evaluate({ sunIlluminance: 130_000, sunVisibility, litObjectInView: true, exposureCompensation: 0, minEv100: null, kind: 'external' }, dt).targetEv100;
      ev = h.meter.adapt(ev, target, dt);
    };
    for (let i = 0; i < 300 + after; i++) await shot();
    const night = ev;
    expect(night).toBeLessThan(0);
    hidden = 0;
    await shot();
    expect(target).toBeGreaterThan(night + 12);
    expect(ev).toBeGreaterThan(target - 3.01);
  });
});

describe('a cut between views', () => {
  const world = { sunIlluminance: 0, sunVisibility: 0, litObjectInView: false, exposureCompensation: 0, minEv100: null };
  const DT = 1 / 60;

  it('from outside into the cabin: no picture is shown before the cabin\'s own light is counted, then it stands on what was counted', async () => {
    let bin = 220;
    const h = harness((w) => {
      w[bin] = 256;
      w[HISTOGRAM_BINS + bin] = 256;
      w[HISTOGRAM_BINS * 4 + 5 + bin] = 256; // the scene's own histogram, behind the drawn one
    });
    for (let i = 0; i < 12; i++) {
      h.meter.evaluate({ ...world, kind: 'external' }, DT);
      h.frame();
      await h.arrive();
    }
    const outside = h.meter.evaluate({ ...world, kind: 'external' }, DT).targetEv100;
    expect(h.meter.uncounted).toBe(false);
    h.frame(); // The last picture outside: its counts may still be on their way at the cut.
    h.meter.evaluate({ ...world, kind: 'interior' }, DT);
    expect(h.meter.uncounted).toBe(true);
    await h.arrive();
    h.meter.evaluate({ ...world, kind: 'interior' }, DT);
    expect(h.meter.uncounted).toBe(true);
    expect(h.meter.adapt(outside, 3, DT)).toBe(outside);
    expect(h.meter.adaptCabin(outside, 3, DT)).toBe(outside);
    // The first picture inside is counted in its own frame, whatever the cadence is.
    bin = 90;
    const copied = h.copies.length;
    h.frame();
    expect(h.copies).toHaveLength(copied + 1);
    expect(h.maps.at(-1)).toBe(h.copies.at(-1));
    await h.arrive();
    const cabin = h.meter.evaluate({ ...world, kind: 'interior' }, DT).targetEv100;
    expect(h.meter.uncounted).toBe(false);
    expect(cabin).toBeLessThan(outside - 5);
    expect(h.meter.adapt(outside, cabin, DT)).toBe(cabin);
    expect(h.meter.adaptCabin(outside, cabin, DT)).toBe(cabin);
    // A target that wavers by the width of a count's bin does not take the picture with it.
    expect(h.meter.adapt(cabin + 0.125, cabin, DT)).toBe(cabin + 0.125);
    // An eye again when the cut is over.
    for (let i = 0; i < 60; i++) h.meter.evaluate({ ...world, kind: 'interior' }, DT);
    expect(h.meter.adapt(outside, cabin, DT)).toBeGreaterThan(outside - 1);
  });

  it('between the outside and the map nothing waits: the eye is on its way through one world', () => {
    const h = harness();
    h.meter.evaluate({ ...world, kind: 'external' }, DT);
    h.meter.evaluate({ ...world, kind: 'map' }, DT);
    expect(h.meter.uncounted).toBe(false);
    expect(h.meter.adapt(15, 4, DT)).toBe(4);
  });

  it('a card whose counts never come shows the new view after a quarter of a second all the same; a new sequence is no cut', () => {
    const h = harness();
    h.meter.evaluate({ ...world, kind: 'interior' }, DT);
    h.meter.evaluate({ ...world, kind: 'external' }, DT);
    let t = 0;
    for (; h.meter.uncounted && t < 5; t += DT) h.meter.evaluate({ ...world, kind: 'external' }, DT);
    expect(t).toBeGreaterThan(0.1);
    expect(t).toBeLessThan(0.3);
    h.meter.restartSequence();
    h.meter.evaluate({ ...world, kind: 'interior' }, DT);
    expect(h.meter.uncounted).toBe(false);
    expect(h.meter.cutting).toBe(false);
  });
});

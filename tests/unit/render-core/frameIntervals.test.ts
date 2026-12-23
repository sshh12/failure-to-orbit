/**
 * Dynamic resolution on a device without timestamp queries (src/render/core/post/frameIntervals.ts): the governor
 * driven by the time between frames of a display that refreshes at a fixed rate.
 */
import { describe, expect, it } from 'vitest';
import { FrameIntervals } from '@/render/core/post/frameIntervals';
import { DEFAULT_GOVERNOR, initialGovernorState, type GovernorState } from '@/render/core/post/governor';

const cfg = { ...DEFAULT_GOVERNOR };
const HZ60 = 1000 / 60;

/** `frames` frames of a machine whose GPU takes `full` ms at full quality and scale; a frame is shown at the display's next refresh. */
function play(full: (frame: number) => number, frames: number, o: { displayMs?: number | ((frame: number) => number); cpuMs?: number; stall?: (frame: number) => number; jitterMs?: number } = {}): GovernorState[] {
  const periodAt = typeof o.displayMs === 'function' ? o.displayMs : () => (o.displayMs as number | undefined) ?? HZ60;
  const cpu = o.cpuMs ?? 4;
  const meter = new FrameIntervals();
  let s = initialGovernorState(cfg);
  const out: GovernorState[] = [];
  let shown = 0;
  let ready = 0;
  for (let i = 0; i < frames; i++) {
    const period = periodAt(i);
    const ms = full(i) * s.renderScale ** 2 * s.qualityScale ** 0.5;
    ready = Math.max(ready, shown) + Math.max(ms, cpu) + (o.stall?.(i) ?? 0);
    const at = Math.ceil(ready / period - 1e-6) * period;
    // (The page is told of a frame a little before or after the refresh.)
    const jitter = (k: number): number => (o.jitterMs ?? 0) * Math.sin(k * 12.9898);
    s = meter.step(s, at - shown + jitter(i) - jitter(i - 1), cpu, cfg);
    shown = at;
    ready = at;
    out.push(s);
  }
  return out;
}

const whole = (s: GovernorState): boolean => s.renderScale === 1 && s.qualityScale === 1;

describe('the governor without timestamp queries', () => {
  it('leaves a machine that keeps up alone', () => {
    const s = play(() => 9, 1200);
    expect(s.every((x) => x.renderScale === 1 && x.qualityScale === 1)).toBe(true);
  });

  it('trims a machine that cannot keep up until its frames are on time, and holds that but for a rare try', () => {
    const s = play(() => 30, 9000);
    const settled = s.slice(600);
    const late = settled.filter((x) => 30 * x.renderScale ** 2 * x.qualityScale ** 0.5 > HZ60).length;
    expect(settled.at(-1)!.renderScale).toBeGreaterThan(0.55);
    expect(late / settled.length).toBeLessThan(0.05);
  });

  it('comes back to the full picture when the load has passed', () => {
    const s = play((i) => (i < 600 ? 32 : 8), 3600);
    expect(s[599]!.renderScale).toBeLessThan(0.9);
    expect(s.at(-1)!.renderScale).toBe(1);
    expect(s.at(-1)!.qualityScale).toBe(1);
  });

  it('a display slower than the target costs the picture a third of a second once, whatever its period', () => {
    for (const hz of [30, 40, 48, 50]) {
      const s = play(() => 6, 6000, { displayMs: 1000 / hz, jitterMs: 0.8 });
      expect(s.filter((x) => !whole(x)).length, `${hz} Hz`).toBeLessThanOrEqual(20);
      expect(s.slice(60).every(whole), `${hz} Hz`).toBe(true);
    }
    for (const hz of [59.94, 60, 75, 120, 144]) expect(play(() => 6, 6000, { displayMs: 1000 / hz, jitterMs: 0.8 }).every(whole), `${hz} Hz`).toBe(true);
  });

  it('a power saver that halves the frames in the middle of a flight gives the picture back within seconds, and the target when it ends', () => {
    const s = play((i) => (i < 4000 ? 6 : 12), 6000, { displayMs: (i) => (i >= 1000 && i < 3000 ? 1000 / 30 : HZ60) });
    expect(s.slice(1000, 3000).filter((x) => !whole(x)).length).toBeLessThan(120);
    expect(s.slice(1120).every(whole)).toBe(true);
  });

  it('a display of 30 frames a second does not hide a load that is too much for it', () => {
    const s = play(() => 60, 6000, { displayMs: 1000 / 30 });
    const settled = s.slice(1500);
    expect(settled.filter((x) => 60 * x.renderScale ** 2 * x.qualityScale ** 0.5 > 1000 / 30).length / settled.length).toBeLessThan(0.05);
    expect(settled.at(-1)!.renderScale).toBeGreaterThan(0.55);
  });

  it('a machine slower than four frames a second is trimmed like any other', () => {
    for (const ms of [200, 260, 300, 600, 1500]) {
      const s = play(() => ms, 400);
      expect(s[60]!.renderScale, `${ms} ms`).toBeLessThan(0.75);
      expect(s.at(-1)!.renderScale, `${ms} ms`).toBeLessThan(0.75);
    }
  });

  it('a page that was hidden, or stalls now and then, keeps its picture', () => {
    expect(play(() => 6, 3000, { stall: (i) => (i === 500 ? 60_000 : i % 700 < 2 ? 400 : 0) }).every(whole)).toBe(true);
  });

  it('a slow main thread is not the GPU: nothing is trimmed', () => {
    const s = play(() => 6, 1200, { cpuMs: 28 });
    expect(s.every((x) => x.renderScale === 1 && x.qualityScale === 1)).toBe(true);
  });
});

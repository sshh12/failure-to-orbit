/**
 * Dynamic resolution on a device without timestamp queries (src/render/core/post/frameIntervals.ts): the governor
 * driven by the time between frames of a display that refreshes at a fixed rate.
 */
import { describe, expect, it } from 'vitest';
import { FrameIntervals } from '@/render/core/post/frameIntervals';
import { DEFAULT_GOVERNOR, governorStep, initialGovernorState, type GovernorState } from '@/render/core/post/governor';

const cfg = { ...DEFAULT_GOVERNOR };
const HZ60 = 1000 / 60;

/** `frames` frames of a machine whose GPU takes `full` ms at full quality and scale; a frame is shown at the display's next refresh. */
function play(full: (frame: number) => number, frames: number, o: { displayMs?: number; cpuMs?: number } = {}): GovernorState[] {
  const period = o.displayMs ?? HZ60;
  const cpu = o.cpuMs ?? 4;
  const meter = new FrameIntervals();
  let s = initialGovernorState(cfg);
  const out: GovernorState[] = [];
  let shown = 0;
  let ready = 0;
  for (let i = 0; i < frames; i++) {
    const ms = full(i) * s.renderScale ** 2 * s.qualityScale ** 0.5;
    ready = Math.max(ready, shown) + Math.max(ms, cpu);
    const at = Math.ceil(ready / period - 1e-6) * period;
    s = governorStep(s, meter.load(at - shown, cpu, s, cfg), cfg);
    shown = at;
    ready = at;
    out.push(s);
  }
  return out;
}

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

  it('a display that shows 30 frames a second does not cost the picture its resolution', () => {
    const s = play(() => 6, 3000, { displayMs: 1000 / 30 });
    expect(s.at(-1)!.renderScale).toBe(1);
    expect(s.at(-1)!.qualityScale).toBe(1);
  });

  it('a slow main thread is not the GPU: nothing is trimmed', () => {
    const s = play(() => 6, 1200, { cpuMs: 28 });
    expect(s.every((x) => x.renderScale === 1 && x.qualityScale === 1)).toBe(true);
  });
});

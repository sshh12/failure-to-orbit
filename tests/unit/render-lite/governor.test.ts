/** What the lite renderer draws on a device that keeps up, on one that does not, on one that warms up, and on one that saves power. */
import { describe, expect, it } from 'vitest';
import { createLiteGovernor, stepsOf, type GovernorLimits, type LiteGovernor } from '@/render/lite/governor';

const PHONE: GovernorLimits = { megapixels: 0.9, leastMegapixels: 0.6, hz: 60, lamps: 8 };

/** Plays `seconds` of a device whose frames and script depend on what is drawn. */
function play(g: LiteGovernor, clock: { now: number }, seconds: number, device: (g: LiteGovernor) => { interval: number; script: number; triangles?: number }): void {
  const until = clock.now + seconds * 1000;
  while (clock.now < until) {
    const { interval, script, triangles = 2e5 } = device(g);
    clock.now += interval;
    g.frame({ now: clock.now, intervalMs: interval, leastMs: 1000 / g.load.hz, scriptMs: script, triangles });
  }
}
const starts = (limits = PHONE): [LiteGovernor, { now: number }] => [createLiteGovernor(limits), { now: 0 }];

describe('the pace of the lite renderer', () => {
  it('takes nothing from a device that keeps up', () => {
    const [g, clock] = starts();
    play(g, clock, 120, () => ({ interval: 16.7, script: 5 }));
    expect(g.load).toEqual({ megapixels: 0.9, lamps: 8, hz: 60 });
  });

  it('takes pixels first, then lamps, then every second frame, and says when nothing is left', () => {
    const steps = stepsOf(PHONE);
    expect(steps.map((s) => s.hz)).toEqual([60, 60, 60, 60, 30]);
    expect(steps[steps.length - 1]).toEqual({ megapixels: 0.6, lamps: 4, hz: 30 });
    const [g, clock] = starts();
    play(g, clock, 60, () => ({ interval: 60, script: 20 }));
    expect(g.load).toEqual(steps[steps.length - 1]);
    expect(g.atFloor).toBe(true);
  });

  it('stops at the first step that keeps the pace, and does not go up and down', () => {
    const [g, clock] = starts();
    let changes = 0;
    let last = g.load.megapixels;
    play(g, clock, 240, () => {
      if (g.load.megapixels !== last) changes++;
      last = g.load.megapixels;
      return { interval: g.load.megapixels > 0.8 ? 25 : 16.7, script: 5 };
    });
    expect(g.steps).toBe(1);
    expect(changes).toBe(1);
  });

  it('gives a step back when the load is gone, one at a time', () => {
    const [g, clock] = starts();
    play(g, clock, 5, () => ({ interval: 25, script: 14 }));
    expect(g.steps).toBe(1);
    play(g, clock, 200, () => ({ interval: 16.7, script: 5 }));
    expect(g.steps).toBe(1);
    play(g, clock, 150, () => ({ interval: 16.7, script: 5 }));
    expect(g.steps).toBe(0);
  });

  it('draws less on a phone that warms up, before a frame is missed', () => {
    const [g, clock] = starts();
    play(g, clock, 90, () => ({ interval: 16.7, script: 6 }));
    expect(g.steps).toBe(0);
    play(g, clock, 90, () => ({ interval: 16.7, script: 8 }));
    expect(g.steps).toBe(1);
  });

  it('does not take a busier scene for heat', () => {
    const [g, clock] = starts();
    play(g, clock, 90, () => ({ interval: 16.7, script: 5, triangles: 1e5 }));
    play(g, clock, 90, () => ({ interval: 16.7, script: 7, triangles: 3e5 }));
    expect(g.steps).toBe(0);
  });

  it('a browser that saves power gives thirty frames a second whatever is drawn: the picture keeps its pixels', () => {
    const [g, clock] = starts();
    play(g, clock, 60, () => ({ interval: 33.3, script: 6 }));
    expect(g.saving).toBe(true);
    expect(g.load.megapixels).toBe(0.9);
    play(g, clock, 10, () => ({ interval: 16.7, script: 5 }));
    expect(g.saving).toBe(false);
  });

  it('a page that was away is not a slow one', () => {
    const [g, clock] = starts();
    for (let i = 0; i < 40; i++) {
      play(g, clock, 1.5, () => ({ interval: 16.7, script: 5 }));
      play(g, clock, 1, () => ({ interval: 1500, script: 5 }));
    }
    expect(g.steps).toBe(0);
  });
});

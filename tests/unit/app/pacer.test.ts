/** The frames a device of each class is drawn at on displays of any speed: evenly, and with nothing taken from one that keeps up. */
import { describe, expect, it } from 'vitest';
import { createPacer } from '@/app/device/pacer';
import { DEVICE_CLASSES } from '@/app/device/tier';
import { createLiteGovernor } from '@/render/lite/governor';

/** A device that needs `work` ms for a frame, on a display of `display` beats a second, for `seconds`. */
function play(cls: 'P1' | 'P2', display: number | ((now: number) => number), work: number, seconds = 60) {
  const pacer = createPacer();
  const governor = createLiteGovernor(DEVICE_CLASSES[cls]);
  const drawn: number[] = [];
  let now = 0;
  while (now < seconds * 1000) {
    const beat = 1000 / (typeof display === 'number' ? display : display(now));
    const { hz } = governor.load;
    let busy = 0;
    if (pacer.due(now, hz)) {
      busy = work;
      if (drawn.length > 0) governor.frame({ now, intervalMs: now - drawn[drawn.length - 1]!, leastMs: pacer.intervalMs(hz), scriptMs: Math.min(work, 5), triangles: 2e5 });
      drawn.push(now);
    }
    now += Math.max(1, Math.ceil(busy / beat - 1e-6)) * beat;
  }
  const last = drawn.slice(-120).map((t, i, all) => (i === 0 ? 0 : t - all[i - 1]!)).slice(1);
  return { hz: 1000 / (last.reduce((a, b) => a + b, 0) / last.length), uneven: Math.max(...last) / Math.min(...last), governor };
}

describe('the pace a display allows', () => {
  it.each([
    [60, 60],
    [75, 75],
    [90, 45],
    [120, 60],
    [144, 72],
    [165, 55],
    [240, 60],
  ])('a phone of sixty frames a second that keeps up loses nothing on a display of %i Hz, and is drawn evenly at %i', (display, hz) => {
    const told = play('P2', display, 4);
    expect(told.governor.steps).toBe(0);
    expect(told.hz).toBeCloseTo(hz, 0);
    expect(told.uneven).toBeLessThan(1.05);
  });

  it.each([
    [60, 30],
    [90, 30],
    [120, 30],
  ])('one of thirty is drawn at thirty on a display of %i Hz', (display, hz) => {
    const told = play('P1', display, 4);
    expect([told.governor.steps, Math.round(told.hz)]).toEqual([0, hz]);
  });

  it('a display that changes its beat in the middle of the game is followed', () => {
    for (const [a, b, hz] of [[120, 90, 45], [90, 60, 60], [60, 90, 45], [120, 60, 60]] as const) {
      const told = play('P2', (now) => (now < 20_000 ? a : b), 4);
      expect([told.governor.steps, Math.round(told.hz)], `${a} to ${b}`).toEqual([0, hz]);
      expect(told.uneven, `${a} to ${b}`).toBeLessThan(1.05);
    }
  });

  it('a device too slow for its display is still found out, whatever that display is', () => {
    for (const display of [60, 90, 120]) {
      const { governor } = play('P2', display, 45);
      expect(governor.load.hz, `${display} Hz`).toBe(30);
      expect(governor.atFloor, `${display} Hz`).toBe(true);
    }
  });
});

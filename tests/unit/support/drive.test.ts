/** A lift, a door, a ramp: they arrive, they never jerk, and everybody who looks at one instant sees the same. */
import { describe, expect, it } from 'vitest';
import type { JointDrive } from '@/core/contracts/settlement';
import { driveAfter, drivePeak, drivePose, driveTime, haltDrive } from '@/core/form/drive';

const drive = (from: number, to: number, rate: number): JointDrive => ({ key: { craft: 'ship', part: 'hull' }, joint: 'lift', from, to, rate, at: { tick: 1200 } });

/** Samples a drive finely and says how much its speed and place ever differ from what one sample leads the next to expect. */
function jerk(at: (t: number) => { q: number; v: number; a: number }, until: number): { q: number; v: number; peak: number } {
  const h = 1e-3;
  let q = 0;
  let v = 0;
  let peak = 0;
  for (let t = -0.1; t < until; t += h) {
    const [s, e] = [at(t), at(t + h)];
    q = Math.max(q, Math.abs(e.q - s.q - ((s.v + e.v) / 2) * h));
    v = Math.max(v, Math.abs(e.v - s.v - ((s.a + e.a) / 2) * h));
    peak = Math.max(peak, Math.abs(s.a));
  }
  return { q, v, peak };
}

describe('a powered joint', () => {
  it.each([
    ['a ship lift, 11 m', 0, 11, 0.8, 1.2],
    ['a door that shuts', 1.1, 0, 0.9, 0.4],
    ['a jack set 5 mm higher', 0.6, 0.605, 0.05, 1],
  ])('%s starts and stops without a jerk and arrives', (_name, from, to, rate, soft) => {
    const d = drive(from, to, rate);
    const total = driveTime(d, soft);
    expect(driveAfter(d, soft, 0)).toMatchObject({ q: from, v: 0, done: false });
    expect(driveAfter(d, soft, total)).toMatchObject({ q: to, v: 0, a: 0, done: true });
    const j = jerk((t) => driveAfter(d, soft, t), total + 0.1);
    expect(j.q).toBeLessThan(1e-7);
    expect(j.v).toBeLessThan(1e-5);
    expect(j.peak).toBeLessThanOrEqual(drivePeak(rate, soft) + 1e-9);
    // Half way at half time.
    expect(driveAfter(d, soft, total / 2).q).toBeCloseTo((from + to) / 2, 9);
  });

  it('takes the ship lift 15 seconds, at 0.8 m/s between', () => {
    const d = drive(0, 11, 0.8);
    expect(driveTime(d, 1.2)).toBeCloseTo(14.95, 6);
    expect(drivePose(d, 1.2, { tick: 1200 + 120 * 7 }).v).toBeCloseTo(0.8, 9);
    expect(drivePose({ ...d, at: { upMs: 5000 } }, 1.2, { upMs: 12_000 })).toEqual(drivePose(d, 1.2, { tick: 1200 + 120 * 7 }));
  });

  it('stops for somebody in the way from any moment of its ride: no jump then, at rest within twice its soft time', () => {
    for (const way of [drive(0, 11, 0.8), drive(4, 3.7, 0.8)]) {
      for (let ticks = 0; ticks < 1900; ticks += 37) {
        const now = { tick: 1200 + ticks };
        const halted = haltDrive(way, 1.2, now);
        const [was, is] = [drivePose(way, 1.2, now), drivePose(halted, 1.2, now)];
        expect(is.q).toBeCloseTo(was.q, 9);
        expect(is.v).toBeCloseTo(was.v, 9);
        expect(drivePose(halted, 1.2, { tick: now.tick + 2 * 1.2 * 120 + 1 }).done).toBe(true);
        expect(jerk((t) => driveAfter(halted, 1.2, t), 16).v).toBeLessThan(1e-5);
      }
    }
  });

  it('a joint told to go where it stands is there', () => {
    expect(drivePose(drive(2, 2, 0.5), 1, { tick: 1200 })).toEqual({ q: 2, v: 0, a: 0, done: true });
  });
});

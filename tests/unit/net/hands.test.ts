/** What a hand holds, in bytes: it arrives as it was, moves nothing that hands do not move, and a hand no profile knows is refused. */
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { ChannelDef, ControlProfile, Driver } from '@/core/contracts/control';
import { directionSteps, fullSteps } from '@/core/controls/bind';
import { MAX_CONTROLS_BYTES, packControls, packDrivers, packState, readControls, readDrivers, readState } from '@/core/controls/pack';
import { Gen } from '@/net/codec/schema';

const DIR = 'data/defs/controls/';
const profiles = readdirSync(DIR).map((f) => JSON.parse(readFileSync(DIR + f, 'utf8')) as ControlProfile);
const profile = (id: string): ControlProfile => profiles.find((p) => p.id === id)!;

/** Anywhere a channel can stand, neutral as often as hands leave it so. */
function anywhere(g: Gen, c: ChannelDef): number {
  if (g.chance(0.4)) return 0;
  if (c.range === 'dir') return directionSteps({ x: g.next() - 0.5, y: g.next() - 0.5, z: g.next() - 0.5 });
  const most = c.range === 'flags' && c.flags ? 2 ** c.flags.length - 1 : fullSteps(c);
  return g.pick([most, c.range === 'signed' ? -most : most, g.int(c.range === 'signed' ? -most : 0, most)]);
}
const packed = (pack: typeof packControls, p: ControlProfile, values: readonly number[]): Uint8Array => {
  const out = new Uint8Array(MAX_CONTROLS_BYTES);
  return out.slice(0, pack(p, values, out));
};

describe.each(profiles.map((p) => [p.id, p] as const))('a hand on %s', (id, p) => {
  it('arrives as it was, and leaves switches and the law alone', () => {
    const g = new Gen(id.length * 31);
    for (let i = 0; i < 2000; i++) {
      const hand = p.channels.map((c) => anywhere(g, c));
      const station = p.channels.map((c) => anywhere(g, c));
      const got = [...station];
      expect(readControls(p, packed(packControls, p, hand), got)).toBe(true);
      expect(got).toEqual(p.channels.map((c, k) => (c.by ? station[k] : hand[k])));
      const whole: number[] = [];
      expect(readState(p, packed(packState, p, hand), whole)).toBe(true);
      expect(whole).toEqual(hand);
    }
  });

  it('is refused whole when a byte is missing, one too many, or anything is out of range', () => {
    const g = new Gen(id.length * 37);
    for (let i = 0; i < 2000; i++) {
      const bytes = packed(packControls, p, p.channels.map((c) => anywhere(g, c)));
      const before = p.channels.map((c) => anywhere(g, c));
      const refused = (b: Uint8Array): void => {
        const got = [...before];
        expect(readControls(p, b, got)).toBe(false);
        expect(got).toEqual(before);
      };
      refused(bytes.subarray(0, bytes.length - 1));
      refused(new Uint8Array([...bytes, 0]));
      // Whatever a bent hand is taken for, it is a hand that somebody could have sent.
      const bent = bytes.slice();
      bent[g.int(0, bent.length - 1)]! ^= 1 << g.int(0, 7);
      const got = [...before];
      if (readControls(p, bent, got)) expect(packed(packControls, p, got)).toEqual(bent);
      else expect(got).toEqual(before);
    }
  });
});

it('a hand off the levers is one byte, and one that holds little is little', () => {
  const at = (id: string, hand: Record<string, number>): number => packed(packControls, profile(id), profile(id).channels.map((c) => hand[c.id] ?? 0)).length;
  expect(at('rocket', {})).toBe(1);
  expect(at('rocket', { throttle: 65_535, pitch: -40, yaw: 12 })).toBe(5);
  expect(at('road', { steer: 30, drive: 127 })).toBe(3);
  expect(at('body', { moveX: 127, moveY: 60, turn: 40_000, tilt: 900, buttons: 1 })).toBe(8);
});

it('a channel past its end cannot be sent', () => {
  const p = profile('road');
  expect(() => packed(packControls, p, p.channels.map((c) => (c.id === 'steer' ? 128 : 0)))).toThrow(/steer/);
  expect(() => packed(packControls, p, p.channels.map((c) => (c.id === 'steer' ? 0.5 : 0)))).toThrow(/steer/);
});

it('who moves which group arrives, and nobody is refused', () => {
  const drivers: Driver[] = ['hand', 'plan', 'assist', 'hand', 'plan', 'plan', 'assist', 'plan'];
  const got: Driver[] = [];
  expect(readDrivers(packDrivers(drivers), 8, got)).toBe(true);
  expect(got).toEqual(drivers);
  expect(readDrivers(3, 2, got)).toBe(false);
  expect(readDrivers(16, 2, got)).toBe(false);
});

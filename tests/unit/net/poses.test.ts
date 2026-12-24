/** How exactly things that stand on something, things near and people are seen: within half a step of where they are. */
import { describe, expect, it } from 'vitest';
import type { PeopleMessage, SupportedPose, WireMessage } from '@/core/contracts/wire';
import { assembleFrame, decodeFrame, encodeMessage } from '@/net/codec/framing';
import { HandleTableIn, HandleTableOut } from '@/net/codec/handles';
import { randomMessage } from '@/net/codec/messages';
import { fromSupported, makePose, ofByte, NEAR_ACC_MAX, NEAR_TURN_MAX, quatAngle, supportedPose, toByte } from '@/net/codec/quant';
import { Gen } from '@/net/codec/schema';

const g = new Gen(11);
const within = (m: number): number => (g.next() - 0.5) * 2 * m;
function unit(): { x: number; y: number; z: number; w: number } {
  const q = { x: within(1), y: within(1), z: within(1), w: within(1) };
  const n = Math.hypot(q.x, q.y, q.z, q.w);
  return { x: q.x / n, y: q.y / n, z: q.z / n, w: q.w / n };
}
const empty = (): SupportedPose => ({ frame: 0, px: 0, py: 0, pz: 0, vx: 0, vy: 0, vz: 0, attLargest: 0, qa: 0, qb: 0, qc: 0, wx: 0, wy: 0, wz: 0 });

/** What the other end holds after the bytes. */
function sent<T extends WireMessage>(m: T): T {
  const named = new HandleTableOut();
  const known = new HandleTableIn();
  const bytes = assembleFrame([encodeMessage(m, named)]);
  const names = named.takePending();
  if (names) known.apply(names);
  const f = decodeFrame(bytes, { source: 'server', handles: known });
  if (!f.ok) throw new Error(JSON.stringify(f.error));
  return f.messages[0] as T;
}

describe('a craft on a deck', () => {
  it('stands within an eighth of a millimetre of where it is, through the bytes', () => {
    for (let i = 0; i < 5000; i++) {
      const at = { pos: { x: within(2097), y: within(200), z: within(20) }, vel: { x: within(163), y: within(20), z: within(1) }, att: unit(), rate: { x: within(32), y: within(2), z: within(0.1) } };
      const p = empty();
      expect(supportedPose(5, at, p)).toBe(true);
      const got = sent({ type: 'islandDelta', island: 1, tick: 100, keyTick: 90, vessels: [{ slot: 2, pose: null, supported: p, stations: null, fast: null }] }).vessels[0]!.supported!;
      expect(got).toEqual(p);
      const there = fromSupported(got, makePose());
      for (const k of ['x', 'y', 'z'] as const) {
        expect(Math.abs(there.pos[k] - at.pos[k])).toBeLessThanOrEqual(0.000125 + 1e-9);
        expect(Math.abs(there.vel[k] - at.vel[k])).toBeLessThanOrEqual(0.0025 + 1e-9);
        expect(Math.abs(there.rate[k] - at.rate[k])).toBeLessThanOrEqual(0.0005 + 1e-9);
      }
      expect(quatAngle(there.att, at.att)).toBeLessThan(1.5e-4);
    }
  });

  it('is sent free when it is too far out, too fast or nowhere', () => {
    const at = makePose();
    expect(supportedPose(0, { ...at, pos: { x: 2098, y: 0, z: 0 } }, empty())).toBe(false);
    expect(supportedPose(0, { ...at, vel: { x: 0, y: -164, z: 0 } }, empty())).toBe(false);
    expect(supportedPose(0, { ...at, rate: { x: 0, y: 0, z: 33 } }, empty())).toBe(false);
    expect(supportedPose(0, { ...at, pos: { x: NaN, y: 0, z: 0 } }, empty())).toBe(false);
    expect(supportedPose(0, { ...at, att: { x: NaN, y: 0, z: 0, w: 1 } }, empty())).toBe(false);
  });
});

it('a push and a turn are fine where they are small, and keep their side', () => {
  for (const max of [NEAR_ACC_MAX, NEAR_TURN_MAX]) {
    for (let i = 0; i < 2000; i++) {
      const v = within(1) ** 3 * max;
      const there = ofByte(toByte(v, max), max);
      expect(Math.abs(there - v)).toBeLessThanOrEqual(Math.sqrt(Math.abs(v) * max) / 127 + max / 60_000);
      expect(there * v).toBeGreaterThanOrEqual(0);
    }
    expect(ofByte(toByte(5 * max, max), max)).toBe(max);
  }
});

it('people stand within a millimetre, look within a degree and float as they turn', () => {
  for (let i = 0; i < 3000; i++) {
    const afloat = i % 3 === 0 ? unit() : null;
    const s: PeopleMessage['samples'][number] = { slot: 3, frame: 1, mode: afloat ? 5 : 0, flags: 9, p: { x: within(524), y: within(524), z: within(5) }, v: { x: within(12.7), y: 3, z: 0.01 }, heading: afloat ? 0 : g.int(0, 65_535), pitch: g.int(-32_767, 32_767), q: afloat };
    const got = sent({ type: 'people', tick: 5000, presence: 77, samples: [s] }).samples[0]!;
    for (const k of ['x', 'y', 'z'] as const) {
      expect(Math.abs(got.p![k] - s.p![k])).toBeLessThanOrEqual(0.0005 + 1e-9);
      expect(Math.abs(got.v![k] - s.v![k])).toBeLessThanOrEqual(0.025 + 1e-9);
    }
    const turned = Math.abs(got.heading - s.heading);
    expect(Math.min(turned, 65_536 - turned) * (360 / 65_536)).toBeLessThan(0.18);
    expect(Math.abs(got.pitch - s.pitch) * (90 / 32_767)).toBeLessThan(0.8);
    if (afloat) expect(quatAngle(got.q!, afloat)).toBeLessThan(0.006);
  }
});

it('somebody who stands is not said to move', () => {
  const s = { slot: 0, frame: 0, mode: 0, flags: 0, p: { x: 1, y: 2, z: 3 }, v: { x: 0.01, y: 0, z: -0.02 }, heading: 0, pitch: 0, q: null };
  expect(sent({ type: 'people', tick: 1, presence: 1, samples: [s] }).samples[0]!.v).toBeNull();
});

it('somebody who falls fast arrives with everybody else, where they are', () => {
  const stands: PeopleMessage['samples'][number] = { slot: 0, frame: 1, mode: 0, flags: 0, p: { x: 1, y: 2, z: 3 }, v: null, heading: 640, pitch: 0, q: null };
  const falls = { ...stands, slot: 1, mode: 1, p: { x: -4, y: 5.5, z: 40 }, v: { x: 2, y: 0, z: -30 } };
  const got = sent({ type: 'people', tick: 1, presence: 1, samples: [falls, stands] }).samples;
  expect(got.map((s) => s.p)).toEqual([falls.p, stands.p]);
  expect(got[0]!.v).toEqual({ x: 2, y: 0, z: -12.75 });
  expect(got[1]).toEqual(stands);
  for (const z of [NaN, Infinity]) expect(() => sent({ type: 'people', tick: 1, presence: 1, samples: [{ ...falls, v: { x: 0, y: 0, z } }] })).toThrow(/people/);
});

it('one who comes to stand still is still told where they are, however small what is left of their sway', () => {
  const key = randomMessage('personKey', g);
  for (let k = 0.1; k > 1e-60; k *= 0.7) {
    const got = sent({ ...key, person: { ...key.person, k, timers: { ...key.person.timers, hurt: k }, body: { ...key.person.body, pack: 1e-50 } } });
    expect(got.person.k).toBe(Math.fround(k));
    expect(got.person.timers.hurt).toBe(Math.fround(k));
    expect(got.person.body.pack).toBe(0);
  }
});

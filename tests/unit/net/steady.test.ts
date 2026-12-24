/**
 * The frequent messages leave nothing behind: a phone that has to clean up between two frames drops one, and a server that does so
 * is late for everybody. Growth of the heap over 100,000 of each, with no collection in between; one object apiece would be 1.6 MB.
 */
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { expect, it } from 'vitest';
import type { NearArc, WireMessage, WireStation } from '@/core/contracts/wire';
import { FrameReader, FrameWriter } from '@/net/codec/framing';
import { HandleTableIn, HandleTableOut } from '@/net/codec/handles';

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;
const N = 100_000;
const WARM = 150_000;

function used(): number {
  const m = process.memoryUsage();
  return m.heapUsed + m.arrayBuffers;
}
/** After a warm-up: the pools grow, and the compiler is done. */
function growthOf(once: () => void): number {
  for (let i = 0; i < WARM; i++) once();
  gc();
  gc();
  const before = used();
  for (let i = 0; i < N; i++) once();
  return used() - before;
}

const TICK = 112_582_906_000;
const v = (x: number) => ({ x, y: -3.25, z: 0.125 });
const station: WireStation = {
  index: 0,
  controls: new Uint8Array([7, 255, 255, 20, 30]),
  drivers: 5,
  level: 1,
  setPoints: [
    { kind: 'value', id: 1, value: 1200.5 },
    { kind: 'dir', id: 2, dir: v(0.6), frame: 1 },
    { kind: 'path', id: 3, frame: 2, points: [v(1.5), v(4.5)], speeds: [3.5, 0] },
  ],
  memory: null,
};
const att = { attLargest: 3 as const, qa: 120, qb: -800, qc: 3 };
const free = { coarsePos: false, coarseVel: false, px: 1300, py: -40, pz: 70_000, vx: 3, vy: 4_000_000_000, vz: 5, attAbsolute: false, ...att, wx: 1, wy: 2, wz: 3 };
const arc: NearArc = { island: 40, px: 1_200_000, py: -9_000_000, pz: 5_000_000_000, vx: 12_000, vy: -90_000, vz: 300, ...att, ax: 3, ay: 40, az: 0, thrust: [60_000, 41] };

const cases: Record<string, WireMessage> = {
  'the hand of a pilot': { type: 'input', presence: false, samples: [0, 1, 2, 3].map((i) => ({ seq: 100 + i, applyTick: TICK + 4 * i, station: 1, controls: new Uint8Array([7, 9, i, 20, 30].slice(0, 5 - (i % 2))) })) },
  'a key': {
    type: 'islandKey',
    island: 7,
    tick: TICK,
    vessels: [0, 1, 2].map((slot) => ({ slot, frame: slot === 1 ? 4 : null, pos: v(6.7e6), vel: v(7600.25), att: { x: 0.5, y: 0.5, z: 0.5, w: 0.5 }, rate: v(0.5), acc: slot === 2 ? v(9.5) : null, stations: [{ ...station, memory: [0.5, 12.25] }] })),
  },
  'a delta': {
    type: 'islandDelta',
    island: 7,
    tick: TICK + 60,
    keyTick: TICK,
    vessels: [
      { slot: 0, pose: free, supported: null, stations: [station], fast: new Uint8Array([1, 2, 3, 4]) },
      { slot: 1, pose: null, supported: { frame: 4, px: 8_000_000, py: -1, pz: 2, vx: 3, vy: 4, vz: 5, ...att, wx: 6, wy: 7, wz: 8 }, stations: null, fast: new Uint8Array([1, 2]) },
    ],
  },
  'an answer to a hand': { type: 'inputAck', marginMs: 41.5, stamped: [{ from: 10, to: 40 }, { from: 42, to: 50 }], late: [{ seq: 41, appliedTick: TICK }] },
  'what is near': {
    type: 'near',
    band: 'near',
    tick: TICK,
    vessels: ['a', 'b', 'c', 'd'].map((id, i) => ({ id, arc: i % 2 ? arc : null, supported: i % 2 ? null : { frame: 2, px: 8_000_000, py: 1, pz: 2, vx: 3, vy: 4, vz: 5, ...att, tx: 0, ty: 1, tz: 2, ax: 3, ay: 4, az: 5 }, flameout: false, piloted: true, channels: i === 1 ? new Uint8Array([3, 1, 2]) : null })),
  },
  people: {
    type: 'people',
    tick: TICK,
    presence: 90_000_000,
    samples: [0, 1, 2, 3].map((slot) =>
      slot === 3 ? { slot, frame: 1, mode: 3, flags: 0, p: null, v: null, heading: 0, pitch: 0, q: null } : { slot, frame: 1, mode: slot === 2 ? 5 : 0, flags: 3, p: v(12.5), v: slot === 1 ? null : v(1.25), heading: slot === 2 ? 0 : 6400, pitch: 520, q: slot === 2 ? { x: 0.1, y: 0.1, z: 0.1, w: Math.sqrt(0.97) } : null },
    ),
  },
};

it.each(Object.entries(cases))('%s', (_name, m) => {
  const names = new HandleTableOut();
  const known = new HandleTableIn();
  const fw = new FrameWriter();
  fw.w.table = names;
  const encoded = growthOf(() => {
    fw.begin();
    fw.add(m);
  });
  const given = names.takePending();
  if (given) known.apply(given);
  const frame = fw.finish().slice();
  const reader = m.type === 'input' ? new FrameReader('client', names) : new FrameReader('server', known);
  let seen = 0;
  const visit = (): void => void seen++;
  const decoded = growthOf(() => {
    const err = reader.read(frame, visit);
    if (err) throw new Error(JSON.stringify(err));
  });
  expect(seen).toBe(WARM + N);
  expect(encoded).toBeLessThan(64 * 1024);
  expect(decoded).toBeLessThan(64 * 1024);
});

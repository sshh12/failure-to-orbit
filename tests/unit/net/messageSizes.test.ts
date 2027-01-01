/**
 * What a message weighs. A phone on a slow line and the operator's bill both rest on these: a larger one is a decision, not a
 * detail. Bytes are of the message without its two bytes of code and length, names said once before.
 */
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import type { ControlProfile } from '@/core/contracts/control';
import type { DeltaPose } from '@/core/contracts/net';
import type { NearArc, NearSample, PeopleMessage, WireMessage, WireStation } from '@/core/contracts/wire';
import { MAX_CONTROLS_BYTES, packControls, packState } from '@/core/controls/pack';
import { encodeMessage } from '@/net/codec/framing';
import { HandleTableIn, HandleTableOut } from '@/net/codec/handles';
import { quantizePose, supportedPose, type IslandPose } from '@/net/codec/quant';

const TICK = 112_582_906_000;
const CRAFT = 'c-18f2a1b3c4d5';
const ACCOUNT = 'a-93c0ffee1234';
const VESSEL = 'v-18f2a1b3c4d5';

const out = new HandleTableOut();
const inside = new HandleTableIn();
/** The payload's length once every name in the message is known on both ends. */
function size(m: WireMessage, side: 'up' | 'down' = 'down'): number {
  if (side === 'down') {
    encodeMessage(m, out);
    const names = out.takePending();
    if (names) inside.apply(names);
  }
  const n = encodeMessage(m, side === 'down' ? out : inside).length;
  return n - 1 - (n - 2 < 128 ? 1 : n - 3 < 16_384 ? 2 : 3);
}
function between(n: number, least: number, most: number): void {
  expect(n).toBeGreaterThanOrEqual(least);
  expect(n).toBeLessThanOrEqual(most);
}
for (const id of [CRAFT, ACCOUNT, VESSEL, 'g-18f2a1b3c4d5', 'hull', 'seat', 'cape', 'earth']) out.handleOf(id);
inside.apply(out.takePending()!);

const profile = (id: string): ControlProfile => JSON.parse(readFileSync(`data/defs/controls/${id}.json`, 'utf8')) as ControlProfile;
function hand(id: string, values: Record<string, number>, pack = packControls): Uint8Array {
  const p = profile(id);
  const bytes = new Uint8Array(MAX_CONTROLS_BYTES);
  return bytes.slice(0, pack(p, p.channels.map((c) => values[c.id] ?? 0), bytes));
}
const flying: WireStation = { index: 0, controls: hand('rocket', { throttle: 60_000, pitch: 20, yaw: -31, mode: 1, rcs: 1 }, packState), drivers: 0, level: 1, setPoints: [], memory: null };

it('a hand: 15 bytes at rest, 5 to 12 for each further sample', () => {
  const samples = (id: string, values: Record<string, number>, n: number): number =>
    size({ type: 'input', presence: false, samples: Array.from({ length: n }, (_, i) => ({ seq: 20_000 + i, applyTick: TICK + 4 * i, station: 1, controls: hand(id, values) })) }, 'up');
  expect(samples('rocket', {}, 1)).toBeLessThanOrEqual(15);
  expect(samples('rocket', { throttle: 65_535, pitch: 90, yaw: -20 }, 1)).toBeLessThanOrEqual(19);
  expect(samples('road', { steer: 40, drive: 127 }, 1)).toBeLessThanOrEqual(17);
  const walker = { moveX: 40, moveY: 127, turn: 51_000, tilt: 200, buttons: 2 };
  expect(samples('body', walker, 1)).toBeLessThanOrEqual(22);
  between(samples('rocket', {}, 2) - samples('rocket', {}, 1), 5, 12);
  between(samples('body', walker, 2) - samples('body', walker, 1), 5, 12);
});

it('what a player asks for', () => {
  const cmdId = 300;
  between(size({ type: 'enter', reqId: 1, request: { kind: 'last' } }, 'up'), 2, 40);
  between(size({ type: 'enter', reqId: 1, request: { kind: 'craft', vehicle: 'falcon9-crew', site: 'cape', pad: null, slot: { kind: 'live' }, name: 'Ada Two' } }, 'up'), 6, 40);
  between(size({ type: 'manage', cmdId, ask: { kind: 'settlement', settlement: null, op: { op: 'found', plan: 'moon-village', at: 'shackleton', name: 'Port Ada', owner: ACCOUNT } } }, 'up'), 10, 200);
  between(size({ type: 'manage', cmdId, ask: { kind: 'thing', craft: CRAFT, name: 'Ada', access: { use: 'crew', take: 'crew', edit: 'owner' } } }, 'up'), 10, 200);
  expect(size({ type: 'exit', reqId: 200 }, 'up')).toBe(2);
  expect(size({ type: 'enterCancel', reqId: 200 }, 'up')).toBe(2);
  const act = (arg: Extract<WireMessage, { type: 'act' }>['arg']): number => size({ type: 'act', cmdId, tick: TICK, station: 1, action: 4, arg }, 'up');
  expect(act({ kind: 'none' })).toBeLessThanOrEqual(12);
  between(act({ kind: 'number', value: 0.3 }), 12, 20);
  between(act({ kind: 'part', key: { craft: CRAFT, part: 'hull' } }), 12, 20);
  // (What is used is named by the letters of its verb and item, which no server has named before.)
  between(act({ kind: 'use', key: { craft: CRAFT, part: 'hull' }, verb: 'sit', item: 'seat' }), 12, 26);
  expect(size({ type: 'view', seq: 4, view: { mode: 'follow', craft: CRAFT } }, 'up')).toBe(3);
  between(size({ type: 'view', seq: 4, view: { mode: 'free', clock: ACCOUNT, frame: { kind: 'part', craft: CRAFT, part: 'hull' }, pos: [1, 2, 3], vel: [0, 0, 0] } }, 'up'), 40, 48);
  const goal = size({ type: 'goal', cmdId, ask: { kind: 'set', id: null, enter: null, tasks: [{ craft: CRAFT, goal: { kind: 'orbit', body: 'earth', pe: 2e5, ap: 2e5, plane: 'any' } }, { craft: CRAFT, goal: { kind: 'reach', at: { kind: 'point', body: 'earth', lat: 0.5, lon: 1 }, arrive: 'stop' } }], after: [], coast: 'live' } }, 'up');
  between(goal, 40, 600);
  expect(size({ type: 'want', docs: [{ kind: 'structure', id: VESSEL, revision: 12 }] }, 'up')).toBeLessThanOrEqual(1 + 4);
  expect(size({ type: 'away', on: true }, 'up')).toBe(1);
  expect(size({ type: 'rates', rates: { kind: 'play', budget: 60_000, islandHz: 30, nearHz: 20, peopleHz: 20 } }, 'up')).toBe(8);
});

it('what a player is told of themselves', () => {
  between(size({ type: 'entered', reqId: 3, result: { ok: true, clockId: 'k-18f2a1b3', person: 0, station: 1, profile: 'rocket', craft: CRAFT, say: null } }), 8, 40);
  expect(size({ type: 'enterQueued', reqId: 3, position: 2, etaSeconds: 95, serverMs: 1_766_000_000_123, padClass: 'medium', reason: null })).toBeLessThanOrEqual(12);
  expect(size({ type: 'frames', entries: [{ index: 2, ref: { kind: 'part', craft: CRAFT, part: 'hull' }, anchor: null }] })).toBeLessThanOrEqual(6 + 1);
  expect(size({ type: 'frames', entries: [{ index: 1, ref: { kind: 'body', body: 'earth' }, anchor: { x: 6.4e6, y: 1, z: 2 } }] })).toBeLessThanOrEqual(27 + 1);
});

const pose = (h: number): IslandPose => ({ pos: { x: 6.7e6 + h, y: 1200.5, z: -88 }, vel: { x: 3, y: 7600 - h / 50, z: 0.2 }, att: { x: 0.1, y: 0.2, z: 0.3, w: Math.sqrt(1 - 0.14) }, rate: { x: 0.01, y: -0.002, z: 0.0003 } });

it('one vessel: a key of about a hundred bytes, a delta of about forty, twenty-eight on a deck', () => {
  const key = { slot: 0, frame: null, ...pose(0), acc: null, stations: [{ ...flying, memory: [] }] };
  between(size({ type: 'islandKey', island: 40, tick: TICK, vessels: [key] }), 95, 110);
  const onDeck = size({ type: 'islandKey', island: 40, tick: TICK, vessels: [{ ...key, frame: 3 }] });
  expect(size({ type: 'islandKey', island: 40, tick: TICK, vessels: [key] }) - onDeck).toBe(76 - 65);
  const p: DeltaPose = { coarsePos: false, coarseVel: false, px: 0, py: 0, pz: 0, vx: 0, vy: 0, vz: 0, attLargest: 0, attAbsolute: false, qa: 0, qb: 0, qc: 0, wx: 0, wy: 0, wz: 0 };
  const now = pose(0);
  now.pos.x += 0.02 + (3 * 60) / 120;
  now.pos.y += (7600 * 60) / 120 - 0.01;
  now.vel.x += 0.05;
  now.vel.z -= 0.02;
  now.rate.x += 0.0004;
  now.att = { x: 0.1002, y: 0.2001, z: 0.2999, w: Math.sqrt(1 - 0.1002 ** 2 - 0.2001 ** 2 - 0.2999 ** 2) };
  quantizePose(key, 60, now, p);
  const none = { slot: 0, pose: null, supported: null, stations: null, fast: null };
  expect(size({ type: 'islandDelta', island: 40, tick: TICK + 60, keyTick: TICK, vessels: [{ ...none, pose: p }] })).toBeLessThanOrEqual(47);
  const bare = size({ type: 'islandDelta', island: 40, tick: TICK + 60, keyTick: TICK, vessels: [none] });
  const supported = { frame: 0, px: 0, py: 0, pz: 0, vx: 0, vy: 0, vz: 0, attLargest: 0 as const, qa: 0, qb: 0, qc: 0, wx: 0, wy: 0, wz: 0 };
  supportedPose(3, { ...pose(0), pos: { x: 60, y: -120, z: 21 }, vel: { x: 0, y: 40, z: 0 } }, supported);
  expect(size({ type: 'islandDelta', island: 40, tick: TICK + 60, keyTick: TICK, vessels: [{ ...none, supported }] }) - bare).toBe(28);
  expect(size({ type: 'islandDelta', island: 40, tick: TICK + 60, keyTick: TICK, vessels: [{ ...none, stations: [flying] }] }) - bare).toBeLessThanOrEqual(1 + 16);
});

it('what is near: 31 to 37 bytes in flight, 31 on something, and nothing while it rests', () => {
  const empty = size({ type: 'near', band: 'near', tick: TICK, vessels: [] });
  const one = (v: Partial<NearSample>): number => size({ type: 'near', band: 'near', tick: TICK, vessels: [{ id: VESSEL, arc: null, supported: null, flameout: false, piloted: true, channels: null, ...v }] }) - empty;
  const arc: NearArc = { island: 40, px: 1_200_000, py: -9_000_000, pz: 40_000, vx: 12_000, vy: -90_000, vz: 300, attLargest: 1, qa: 100, qb: -9000, qc: 4000, ax: 3, ay: 40, az: 0, thrust: [] };
  expect(one({ arc })).toBeLessThanOrEqual(37);
  expect(one({ arc: { ...arc, thrust: [60_000] } })).toBeLessThanOrEqual(37);
  expect(one({ supported: { frame: 2, px: 8_000_000, py: -9000, pz: 1, vx: 4000, vy: 1, vz: 0, attLargest: 1, qa: 100, qb: -9000, qc: 4000, tx: 0, ty: 0, tz: 9, ax: 0, ay: 1, az: 0 } })).toBeLessThanOrEqual(31);
  const told = (e: Extract<WireMessage, { type: 'nearSet' }>['entries'][number]): number => size({ type: 'nearSet', tick: TICK, entries: [e] }) - size({ type: 'nearSet', tick: TICK, entries: [] });
  expect(told({ is: 'came', what: 'vessel', id: VESSEL, vehicle: 12, revision: 300, rights: [{ owner: ACCOUNT, access: 5 }] })).toBeLessThanOrEqual(9);
  expect(told({ is: 'rest', id: VESSEL, frame: 2, p: { x: 100, y: 2, z: 1 }, q: { x: 0, y: 0, z: 0, w: 1 }, channels: null })).toBeLessThanOrEqual(19);
  expect(told({ is: 'gone', id: VESSEL })).toBeLessThanOrEqual(3);
});

it('people: ten who walk are 171 bytes, one in a seat is three', () => {
  const walker = (slot: number): PeopleMessage['samples'][number] => ({ slot, frame: 2, mode: 0, flags: 1, p: { x: 12.5 + slot, y: -40, z: 0 }, v: { x: 1.2, y: 0.3, z: 0 }, heading: 9000, pitch: 100, q: null });
  const of = (samples: PeopleMessage['samples']): number => size({ type: 'people', tick: TICK, presence: 90_000_000, samples });
  expect(of([])).toBeLessThanOrEqual(12);
  expect(of(Array.from({ length: 10 }, (_, i) => walker(i)))).toBeLessThanOrEqual(171);
  expect(of([walker(0)]) - of([])).toBeLessThanOrEqual(16);
  expect(of([{ ...walker(0), mode: 5, q: { x: 0.1, y: 0.1, z: 0.1, w: Math.sqrt(0.97) } }]) - of([])).toBeLessThanOrEqual(19);
  expect(of([{ ...walker(0), mode: 3, p: null, v: null }]) - of([])).toBeLessThanOrEqual(4);
  const place = { kind: 'part' as const, craft: CRAFT, part: 'hull' };
  between(size({ type: 'personOp', tick: TICK, slot: 1, body: { op: 'frame', frame: place, p: { x: 12, y: -40.123, z: 3 }, v: { x: 1, y: 0, z: 0 } } }), 12, 40);
  between(size({ type: 'personOp', tick: TICK, slot: 1, body: { op: 'station', key: { craft: CRAFT, part: 'hull' }, item: 'seat', path: 'side', station: 2, from: TICK } }), 12, 40);
  const person = {
    id: ACCOUNT,
    account: ACCOUNT,
    frame: place,
    mode: 'stand' as const,
    p: { x: 1, y: 2, z: 3 },
    v: { x: 1, y: 0, z: 0 },
    base: 500,
    seenTurn: 40_000,
    seenTilt: 3,
    pitch: -200,
    k: 0,
    timers: { coyote: 0, hurt: 0, water: 0, still: 0, tip: 0 },
    q: null,
    up: { x: 0, y: 0, z: 1 },
    hold: null,
    body: { suit: 'seat', helmet: true, lamp: false, boots: false, tool: null, pack: 3, o2: 0.5, hurt: 0, carries: null },
    values: [0, 127, 0, 40_000, 3, 0, 0],
  };
  expect(size({ type: 'personKey', tick: TICK, presence: 90_000_000, heard: 200_000, person })).toBeLessThanOrEqual(100);
  expect(size({ type: 'persons', entries: [{ slot: 1, id: ACCOUNT, account: ACCOUNT, name: 'Valentina', look: { hair: 'short', skin: 'warm' }, suit: null }] })).toBeLessThanOrEqual(60);
});

it('the clock, a wish about it, and what happens to an island', () => {
  expect(size({ type: 'time', cmdId: 300, tick: TICK, request: { kind: 'home' } }, 'up')).toBeLessThanOrEqual(12);
  expect(size({ type: 'time', cmdId: 300, tick: TICK, request: { kind: 'setRate', warpIndex: 3 } }, 'up')).toBeLessThanOrEqual(12);
  expect(size({ type: 'nearOrigin', island: 40, bodyId: 'earth', tick: TICK, r: { x: 6.7e6, y: 1, z: 2 }, v: { x: 0, y: 7600, z: 0 } })).toBeLessThanOrEqual(60);
  const op = { type: 'islandOp' as const, island: 40, epoch: 2, tick: TICK, seq: 90, vesselId: VESSEL, checksum: { partCount: 12, craftHash: 4e9, massKg: 5e5 } };
  between(size({ ...op, body: { op: 'release', a: 0, aPort: 3, b: 1, bPort: 0 } }), 20, 230);
  between(size({ ...op, body: { op: 'split', slot: 0, cutJoints: [4], newVesselIds: [VESSEL, 'v-18f2a1b3c4d6'] } }), 20, 230);
  between(size({ ...op, body: { op: 'pose', slot: 0, r: { x: 6.7e6, y: 1, z: 2 }, v: { x: 0, y: 7600, z: 0 }, q: { x: 0, y: 0, z: 0, w: 1 }, w: { x: 0, y: 0, z: 0 } } }), 20, 230);
});

it('what the world says now and then', () => {
  const goal: Extract<WireMessage, { type: 'goals' }>['goals'][number] = {
    format: 1,
    id: 'g-18f2a1b3c4d5',
    owner: ACCOUNT,
    enter: null,
    craft: CRAFT,
    tasks: [{ craft: CRAFT, goal: { kind: 'reach', at: { kind: 'place', id: 'cape' }, arrive: 'stop' } }],
    task: 0,
    after: [],
    at: 9e7,
    state: 'flying',
    heldBy: null,
    dueUpMs: 9.1e7,
    reason: null,
    leg: { kind: 'coast', say: 'Coasting to the top of the climb', endsAt: TICK },
    coast: 'live',
    learned: {},
    failures: 0,
    endsUpMs: 9.9e7,
    version: 7,
  };
  expect(size({ type: 'goals', goals: [goal], plan: null })).toBeLessThanOrEqual(120);
  expect(size({ type: 'worldThings', seq: 9, slots: [{ entry: 'carrier-jets', k: 2, n: 14, state: 'out', sinceUpMs: 9e7 }] })).toBeLessThanOrEqual(60);
  const members = Object.fromEntries(['a-93c0ffee1234', 'a-93c0ffee1235', 'a-93c0ffee1236'].map((a, i) => [a, i === 0 ? ('lead' as const) : ('member' as const)]));
  expect(size({ type: 'crews', mine: [{ format: 1, id: 'crew-1', name: 'Night Shift', members, invited: {} }], invited: [] })).toBeLessThanOrEqual(60 + 45 * 3);
  const part = size({ type: 'document', kind: 'structure', id: VESSEL, revision: 3, part: 0, parts: 2, blob: { encoding: 'deflate-raw', rawLength: 60_000, bytes: new Uint8Array(8192) } });
  expect(part).toBeLessThanOrEqual(8192 + 16);
  expect(() => size({ type: 'document', kind: 'structure', id: VESSEL, revision: 3, part: 0, parts: 1, blob: { encoding: 'deflate-raw', rawLength: 60_000, bytes: new Uint8Array(8193) } })).toThrow(/document/);
});

/** A CAR ON THE DECK OF A SHIP UNDER WAY, driven over a slow line: what the driver's page shows is what happens, and nothing jumps under them. */
import { beforeAll, describe, expect, it } from 'vitest';
import { type IslandOpBody, type IslandOpMessage, TICKS_PER_SECOND } from '@/core/contracts/net';
import type { IslandKeyMessage } from '@/core/contracts/wire';
import { stepsOf } from '@/core/controls/bind';
import { Prng } from '@/core/math/hash';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { PredictingReplica, RING_STRIDE } from '@/client/net/replica';
import { canonicalPoseOp } from '@/net';
import { DelayLine, roundTripProfile } from '@/net/injector/model';
import { controlProfiles } from '@/sim/control/stations';
import { type AdvanceReport, type InputReceipt, type Island, type IslandInput } from '@/sim/island';
import type { Vessel } from '@/sim/vessel';
import { type AppliedInput, inputAckOf } from '@/universe/messages';
import { type BoxKind, DECK, DECK_TOP, floatingHull, yardSetup } from '../../unit/docking/stacks';
import { controls, input, islandAt, loadLibrary, type Setup } from '../../unit/sim-island/helpers';
import { countrySetup, onDeck, parked } from '../../unit/sim-modules/roads';
import { form } from '../../unit/support/scene';
import { stationsOf } from './harness/stations';

const EVE = 'eve';
const HELM = 'helmsman';
const RTT = 150;
/** The page stands so far ahead of the server that its samples come in time when nothing holds them up, ticks. */
const LEAD = 14;
const CONTROL = 4;
/** What the server can still take back, ticks. */
const OPEN = 64;

let s: Setup;
let plain: Setup;
/** A hundred thousand tonnes with an engine on one side, so that she turns as she goes, and a deck to drive on. */
function steamer(defs: Setup['defs']): BoxKind {
  const modules = Object.values(defs.parts).flatMap((p) => p.modules);
  const seat = modules.find((m) => m.type === 'command' && m.crewCapacity > 0)!;
  const like = modules.find((m) => m.type === 'engine' && m.throttleable);
  if (like?.type !== 'engine') throw new Error('no engine that throttles');
  const { gimbal: _fixed, ...fixed } = like;
  const engine = { ...fixed, thrustVac: 9e8, ispVac: 3e5, ispSL: 3e5, minThrottle: 0.1, nozzles: [{ ...like.nozzles[0]!, pos: [14, -140, -2], dir: [0, -1, 0] }] };
  const floats: NonNullable<BoxKind['buoyancy']> = [];
  for (let i = 0; i < 12; i++) for (const side of [-1, 1]) floats.push({ pos: [12.5 * side, -137.5 + 25 * i, -2], radius: 12.47 });
  const [x, y, z] = DECK;
  return {
    mass: 1e8, size: DECK, buoyancy: floats,
    part: {
      form: form({ solids: [{ kind: 'box', at: [0, 0, DECK_TOP - z / 2], size: [x, y, z], surface: 'deck-nonskid' }] }),
      modules: [seat, engine], resources: like.propellants.map((p) => ({ resource: p.resource, capacity: 5e5, tankBottomY: -2, tankHeight: 4 })),
    } as unknown as BoxKind['part'],
    stages: [{ label: 'Go', icon: 'engine', actions: [{ kind: 'igniteEngines', parts: ['box'] }] }],
  };
}

beforeAll(async () => {
  const defs = await loadLibrary();
  s = yardSetup(defs, { hull: steamer(defs) });
  plain = countrySetup(defs, 'earth');
});

/** The ship on her way with a helmsman, and Eve at the wheel of a car on her deck. */
function underWay(): Island {
  const island = floatingHull(s, 10);
  const say = (i: Parameters<typeof input>[1], who = HELM): void => expect(island.applyInput(input(island.tick, i, who))).toMatchObject({ accepted: true });
  say({ kind: 'seat', vesselId: 'hull', aboard: true });
  say({ kind: 'controls', vesselId: 'hull', controls: controls({ throttle: 1 }), sasHold: null });
  say({ kind: 'command', vesselId: 'hull', command: { kind: 'stage' } });
  for (let i = 0; i < 12 * TICKS_PER_SECOND || island.tick % CONTROL !== 0; i++) island.step();
  const car = onDeck(s, island.member('hull')!.vessel, DECK_TOP, 'jeep', 0, 0);
  return atTheWheel(island, car);
}

/** And at the wheel of one on the open plain. */
const ashore = (): Island => atTheWheel(islandAt(plain, 'earth'), parked(plain, 'earth', 'jeep'));

function atTheWheel(island: Island, car: Vessel): Island {
  island.add(car);
  const part = car.parts[0]!;
  expect(island.applyInput(input(island.tick, { kind: 'station', account: EVE, vesselId: 'car', craftId: null, key: { craft: 'car', part: part.instanceId }, item: part.def.form!.stations!.find((x) => x.helm)!.id, number: 1 }, EVE))).toMatchObject({ accepted: true });
  for (let i = 0; i < TICKS_PER_SECOND; i++) island.step();
  return island;
}

/** What the car is driven on: where it is, how it goes and how its axes lie there. `from`: where it began, for who has no middle. */
function onWhat(island: Island, from: Vec3): { at: Vec3; v: Vec3; q: Quat } {
  const { vessel: car } = island.member('car')!;
  const ship = island.member('hull')?.vessel;
  const { q, r, v, w } = ship ? { ...ship, w: quat.rotate(ship.q, ship.w) } : { q: plain.system.orientation(island.bodyId, island.ut), r: v3.zero(), v: v3.zero(), w: plain.system.spin(island.bodyId) };
  const at = v3.sub(quat.rotateInv(q, v3.sub(car.r, r)), from);
  const over = v3.sub(v3.sub(car.v, v), v3.cross(w, v3.sub(car.r, r)));
  if (ship) return { at, v: quat.rotateInv(q, over), q: quat.mul(quat.conj(q), car.q) };
  // (East and north of where it began, on a body seen from outside.)
  const level = (x: Vec3): Vec3 => ({ x: x.y, y: x.z, z: x.x });
  const turned = (x: Vec3): Vec3 => level(quat.rotateInv(q, x));
  return { at: level(at), v: turned(over), q: quat.mul({ x: -0.5, y: -0.5, z: -0.5, w: 0.5 }, quat.mul(quat.conj(q), car.q)) };
}

interface Hands { steer: number; drive: number; brake: number }
type Sample = Extract<IslandInput, { kind: 'controls' }>['controls'];
const sampleOf = (h: Hands): Sample => {
  const { def, number } = controlProfiles(s.defs).get('road')!;
  return { profile: number, values: def.channels.map((c) => (c.by === undefined ? stepsOf(c, (h as unknown as Record<string, number>)[c.id] ?? 0) : 0)) };
};

/** Somebody who drives about, never quite straight, brakes now and then, and turns back before the edge. */
function joyride(seed: number): (at: Vec3, ahead: Vec3, speed: number, tick: number) => Hands {
  const dice = new Prng(seed);
  let until = -Infinity;
  let h: Hands = { steer: 0, drive: 0, brake: 0 };
  return (at, ahead, speed, tick) => {
    const edge = Math.abs(at.x) > 9 || Math.abs(at.y) > 100;
    if (tick >= until) {
      until = tick + 12 + Math.floor(dice.next() * 70);
      h = { steer: (dice.next() - 0.5) * 1.2, drive: 0.3 + 0.7 * dice.next(), brake: dice.next() < 0.15 ? dice.next() : 0 };
    }
    const drive = speed > 7 ? 0 : h.drive;
    if (!edge) return { ...h, drive };
    const side = ahead.x * -at.y - ahead.y * -at.x;
    return { steer: side > 0 ? -1 : 1, drive: speed > 4 ? 0 : 0.4, brake: speed > 5 ? 0.6 : 0 };
  };
}

interface Way {
  seed: number;
  /** The server speaks so many ticks after a control tick. */
  speaks: number;
  /** Of the line, that a message is held up. */
  stalls?: number;
  /** On the plain, and no ship about. */
  ashore?: boolean;
}

/** Eve's page and the server, with a line between them that takes its time and now and then holds everything up. */
class Drive {
  readonly server: Island;
  private readonly from: Vec3;
  readonly replica: PredictingReplica;
  /** Where the page first showed the car on the deck at each control tick, and where the server has it then when nothing can change that any more. */
  readonly shown = new Map<number, Vec3>();
  readonly settled = new Map<number, Vec3>();
  private readonly lately: { tick: number; at: Vec3 }[] = [];
  /** Each time the picture was put right: how far the car went against the deck, and the ship over the sea, m. */
  readonly jumps: { car: number; ship: number }[] = [];
  late = 0;
  way = 0;
  hands: ReturnType<typeof joyride> | null = null;
  private ms = 0;
  private readonly up: DelayLine;
  private readonly down: DelayLine;
  private readonly going: { atMs: number; seq: number; stamp: number; controls: Sample }[] = [];
  private readonly coming: { atMs: number; tick: number; ack: ReturnType<typeof inputAckOf>; ops: IslandOpMessage[]; key: IslandKeyMessage }[] = [];
  private ops: IslandOpMessage[] = [];
  private applied: AppliedInput[] = [];
  private seq = 0;
  private opSeq = 0;
  private last = '';

  constructor(private readonly on: Way) {
    const line = roundTripProfile(RTT, { stallChance: on.stalls ?? 0.02, stallMs: 1.25 * RTT + 33 });
    this.up = new DelayLine(line.up, on.seed);
    this.down = new DelayLine(line.down, on.seed + 1);
    this.server = on.ashore ? ashore() : underWay();
    this.from = on.ashore ? quat.rotateInv(plain.system.orientation(this.server.bodyId, this.server.ut), this.server.member('car')!.vessel.r) : v3.zero();
    this.replica = new PredictingReplica((on.ashore ? plain : s).deps, EVE, { ringTicks: 120, tailTicks: 720, ringStride: RING_STRIDE });
    this.server.recordOps = true;
    this.replica.enter({ island: 1, islandId: 'i-1', epoch: 1, tick: this.server.tick }, this.server.encode());
  }

  private op(tick: number, vesselId: string, body: IslandOpBody, checksum: IslandOpMessage['checksum'] = null): void {
    this.ops.push({ type: 'islandOp', island: 1, epoch: 1, tick, seq: ++this.opSeq, vesselId, body, checksum });
  }
  private report(r: AdvanceReport): void {
    for (const op of r.ops) this.op(op.tick, op.vesselId, op.body as IslandOpBody, op.checksum);
    if (r.stepped) this.op(r.stepped.first + r.stepped.count, '', { op: 'stepped', first: r.stepped.first, count: r.stepped.count });
  }
  private heard(r: InputReceipt): InputReceipt {
    expect(r.accepted, r.reason).toBe(true);
    if (r.report) this.report(r.report);
    return r;
  }

  /** The hand at the ship's throttle, which this page hears of when it is told. */
  throttle(share: number): void {
    this.heard(this.server.applyInput(input(this.server.tick, { kind: 'controls', vesselId: 'hull', controls: controls({ throttle: share }), sasHold: null }, HELM)));
  }
  /** The ship is where nobody on this page could foresee, and the car with her: `by` in her own axes, m. */
  shift(by: Vec3): void {
    const way = quat.rotate(this.server.member('hull')!.vessel.q, by);
    for (const { slot, vessel: v } of this.server.members) this.server.applyOp(canonicalPoseOp({ op: 'pose', slot, r: v3.add(v.r, way), v: { ...v.v }, q: { ...v.q }, w: { ...v.w } }));
  }

  private key(): IslandKeyMessage {
    const f = Math.fround;
    const { tick } = this.server;
    return { type: 'islandKey', island: 1, tick, vessels: this.server.members.map(({ slot, vessel: v }) => ({ slot, pos: { ...v.r }, vel: { ...v.v }, att: { x: f(v.q.x), y: f(v.q.y), z: f(v.q.z), w: f(v.q.w) }, rate: { x: f(v.w.x), y: f(v.w.y), z: f(v.w.z) }, frame: null, acc: null, stations: stationsOf(v, controlProfiles(s.defs), true) })) };
  }

  private serverStep(): void {
    while (this.going.length > 0 && this.going[0]!.atMs <= this.ms) {
      const { seq, stamp, controls: held } = this.going.shift()!;
      const { tick } = this.server;
      const r = this.heard(this.server.applyInput({ kind: 'controls', tick: stamp, accountId: EVE, seq, station: 1, controls: held }));
      if (stamp < tick) this.late++;
      this.applied.push({ seq, stampTick: stamp, appliedTick: r.appliedTick, atOnce: r.appliedTick === tick });
      if (r.appliedTick < tick) while (this.lately.length > 0 && this.lately.at(-1)!.tick > r.appliedTick) this.lately.pop();
    }
    this.report(this.server.step());
    const { tick } = this.server;
    const kept = this.past(tick);
    if (kept !== null) this.settled.set(kept.tick, kept.at);
    if (tick % CONTROL !== this.on.speaks) return;
    const { arriveMs: atMs } = this.down.schedule(200, this.ms);
    this.coming.push({ atMs, tick, ack: inputAckOf(this.applied, null), ops: this.ops, key: this.key() });
    this.applied = [];
    this.ops = [];
  }
  /** Nothing late comes back behind this any more. (What was taken back is told by the next look at the same tick: a stand of the car is settled when it is old.) */
  private past(tick: number): { tick: number; at: Vec3 } | null {
    if (tick % CONTROL === 0) this.lately.push({ tick, at: onWhat(this.server, this.from).at });
    return this.lately[0] !== undefined && this.lately[0].tick <= tick - OPEN ? this.lately.shift()! : null;
  }

  private hear(): void {
    while (this.coming.length > 0 && this.coming[0]!.atMs <= this.ms) {
      const { tick, ack, ops, key } = this.coming.shift()!;
      for (const { from, to } of ack.stamped) for (let seq = from; seq <= to; seq++) this.replica.confirm(`${seq}`, null);
      for (const { seq, appliedTick } of ack.late) this.replica.confirm(`${seq}`, appliedTick, true);
      for (const op of ops) this.replica.op(op);
      this.replica.key(key);
      this.replica.frame(tick);
    }
  }

  /** One picture of the page, a sixtieth of a second on, and what the server does in the meantime. */
  picture(): void {
    for (let k = 0; k < 2; k++) {
      this.ms += 1000 / TICKS_PER_SECOND;
      this.serverStep();
    }
    this.hear();
    const { replica } = this;
    const put = replica.advance(this.server.tick + LEAD, this.ms);
    expect(replica.needsResync).toBeNull();
    const island = replica.island!;
    if (put !== null) {
      const [hers, its] = ['hull', 'car'].map((id) => put.offsets.get(id));
      // (The car's is against the deck it stands on.)
      if (its !== undefined) expect(its.on).toBe(this.on.ashore ? undefined : 'hull');
      this.jumps.push({ car: v3.len(its?.move ?? v3.zero()), ship: v3.len(hers?.move ?? v3.zero()) });
    }
    const { tick } = replica;
    if (tick % CONTROL > 1) return;
    const { at, v, q } = onWhat(island, this.from);
    if (tick % CONTROL === 0 && !this.shown.has(tick)) this.shown.set(tick, at);
    const ahead = quat.rotate(q, { x: 0, y: 1, z: 0 });
    const over = v3.len(v);
    this.way += over / 30;
    if (this.hands === null) return;
    const held = sampleOf(this.hands(at, ahead, over, tick));
    const says = JSON.stringify(held);
    if (says === this.last) return;
    this.last = says;
    const seq = ++this.seq;
    const stamp = replica.ownInput(`${seq}`, { kind: 'controls', vesselId: 'car', station: 1, controls: held })!;
    this.going.push({ atMs: this.up.schedule(30, this.ms).arriveMs, seq, stamp, controls: held });
  }
  run(seconds: number, each?: () => void): void {
    for (let i = 0; i < seconds * 60; i++) {
      this.picture();
      each?.();
    }
  }
  /** The furthest the page showed the car from where it was on the deck, m. */
  get furthest(): number {
    return Math.max(0, ...[...this.settled].flatMap(([tick, p]) => (this.shown.has(tick) ? [v3.dist(p, this.shown.get(tick)!)] : [])));
  }
}

describe('a car ashore, 150 ms away', () => {
  it('is driven for a minute and is never put right by as much as a millimetre', () => {
    const d = new Drive({ seed: 11, speaks: 0, ashore: true });
    d.hands = joyride(5);
    d.run(60);
    expect(d.way).toBeGreaterThan(100);
    expect(d.late).toBeGreaterThan(2);
    expect(Math.max(0, ...d.jumps.map((j) => j.car))).toBeLessThan(0.001);
    expect(d.settled.size).toBeGreaterThan(1700);
    expect(d.furthest).toBeLessThan(0.001);
  });
});

describe('a car on the deck of a ship under way, 150 ms away', () => {
  it.each([0, 1, 2, 3])('is driven for a minute and is never put right by as much as a millimetre, by a server that speaks %i ticks after their step', (speaks) => {
    const d = new Drive({ seed: 11, speaks });
    d.hands = joyride(5);
    d.run(60);
    expect(d.way).toBeGreaterThan(150);
    // (Of what the driver did some came late: the line held it up.)
    expect(d.late).toBeGreaterThan(5);
    expect(Math.max(0, ...d.jumps.map((j) => j.car))).toBeLessThan(0.001);
    expect(d.settled.size).toBeGreaterThan(1700);
    expect(d.furthest).toBeLessThan(0.001);
    expect(d.replica.stats.resyncs).toBe(0);
  });

  it('the ship is put right by half a metre: the car stays where it is on her deck', () => {
    const d = new Drive({ seed: 3, speaks: 0, stalls: 0 });
    d.hands = joyride(8);
    d.run(5);
    d.shift({ x: 0.5, y: 0, z: 0 });
    d.run(5);
    expect(Math.max(...d.jumps.map((j) => j.ship))).toBeGreaterThan(0.45);
    expect(Math.max(...d.jumps.map((j) => j.car))).toBeLessThan(0.001);
    expect(d.furthest).toBeLessThan(0.001);
  });

  it('another hand is on the throttle of the ship: what the page learns of it late moves the car by no more than its wheels do', () => {
    const d = new Drive({ seed: 11, speaks: 0 });
    d.hands = joyride(5);
    let pictures = 0;
    d.run(30, () => {
      if (++pictures % 300 === 0) d.throttle(pictures % 600 === 0 ? 1 : 0.97);
    });
    expect(d.jumps.length).toBeGreaterThan(3);
    expect(Math.max(...d.jumps.map((j) => j.car))).toBeLessThan(0.01);
    expect(d.furthest).toBeLessThan(0.01);
  });
});

/**
 * One's own person on foot, as the page shows them ahead of the server: on the deck of a ship that floats, drives on and turns under
 * another's hand, over a line of 150 ms that now and then holds everything up. The server's island and the page's replica are the real
 * ones; the server's word on the person goes through the codec, and everything between them takes the time the line takes.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { FrameRef } from '@/core/contracts/frames';
import { type InputAckMessage, type IslandOpBody, type IslandOpMessage, TICKS_PER_SECOND } from '@/core/contracts/net';
import type { Person, PersonOp } from '@/core/contracts/person';
import type { IslandKeyMessage, PersonKeyMessage } from '@/core/contracts/wire';
import { stepsOf as wire } from '@/core/controls/bind';
import { personRulesOf } from '@/core/defs/controls';
import { Prng } from '@/core/math/hash';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { PredictingReplica, RING_STRIDE } from '@/client/net/replica';
import { ownBodyFor, type PersonRing } from '@/client/net/personRing';
import { canonicalPoseOp, decodeFrame, encodeFrame, encodeMessage, HandleTableIn, HandleTableOut } from '@/net';
import { DelayLine, roundTripProfile } from '@/net/injector/model';
import { controlProfiles } from '@/sim/control/stations';
import { type AdvanceReport, encodeIslandInput, type InputReceipt, type Island, type IslandInput, standPerson } from '@/sim/island';
import type { IslandImpl } from '@/sim/island/island';
import { clonePerson, encodePerson } from '@/sim/person/codec';
import { sameFrame } from '@/sim/person/frames';
import { headingOf, uprightIn } from '@/sim/person/heading';
import { sinCos } from '@/sim/person/turns';
import { type AppliedInput, inputAckOf } from '@/universe/messages';
import type { Vessel } from '@/sim/vessel';
import { box, type BoxKind, DECK, DECK_TOP, floatingHull, heldHull, yardSetup } from '../../unit/docking/stacks';
import { controls, input, loadLibrary, type Setup } from '../../unit/sim-island/helpers';
import { stationsOf } from './harness/stations';

const EVE = 'eve';
const HELM = 'helmsman';
const RTT = 150;
/** The page stands so far ahead of the server that its samples come in time when nothing holds them up, ticks. */
const LEAD = 14;
/** What is held up waits as a lost packet does for the next try, ms. */
const HELD = 1.25 * RTT + 33;
const CONTROL = 4;

let s: Setup;

/** A ship of 100,000 t that a drive at her stern pushes on and, off her middle, round. */
function steamer(defs: Setup['defs']): BoxKind {
  const modules = Object.values(defs.parts).flatMap((p) => p.modules);
  const seat = modules.find((m) => m.type === 'command' && m.crewCapacity > 0)!;
  const like = modules.find((m) => m.type === 'engine' && m.throttleable);
  if (like?.type !== 'engine') throw new Error('no engine that throttles');
  const { gimbal: _fixed, ...fixed } = like;
  const engine = { ...fixed, thrustVac: 9e8, ispVac: 3e5, ispSL: 3e5, minThrottle: 0.1, nozzles: [{ ...like.nozzles[0]!, pos: [14, -140, -2], dir: [0, -1, 0] }] };
  const floats: NonNullable<BoxKind['buoyancy']> = [];
  for (let i = 0; i < 12; i++) for (const side of [-1, 1]) floats.push({ pos: [12.5 * side, -137.5 + 25 * i, -2], radius: 12.47 });
  return {
    mass: 1e8, size: DECK, buoyancy: floats,
    part: { modules: [seat, engine], resources: like.propellants.map((p) => ({ resource: p.resource, capacity: 5e5, tankBottomY: -2, tankHeight: 4 })) } as BoxKind['part'],
    stages: [{ label: 'Go', icon: 'engine', actions: [{ kind: 'igniteEngines', parts: ['box'] }] }],
  };
}

beforeAll(async () => {
  const defs = await loadLibrary();
  s = yardSetup(defs, { hull: steamer(defs), plate: { mass: 3e4, size: [8, 8, 0.24] } });
  s.deps = { ...s.deps, rules: { ...s.deps.rules, person: personRulesOf(defs) } };
});

// -------------------------------------------------------------------------------------------------------------- somebody

const DECK_FRAME: FrameRef = { kind: 'part', craft: 'hull', part: 'box' };
const somebody = (at: Vec3): Person => ({
  id: EVE, account: EVE, frame: DECK_FRAME, mode: 'stand', p: at, v: v3.zero(), base: 0, seenTurn: 0, seenTilt: 0, pitch: 0, k: 0,
  timers: { coyote: 0, hurt: 0, water: 0, still: 0, tip: 0 }, q: null, up: v3.unitZ(), hold: null,
  body: { suit: null, helmet: false, lamp: false, boots: false, tool: null, pack: 0, o2: 0, hurt: 0, carries: null }, values: [],
});
const personOf = (island: Island): Person => island.person(EVE)!.person as Person;
const come = (island: Island, at: Vec3): void => {
  expect(island.applyInput(input(island.tick, { kind: 'enter', person: encodePerson(somebody(at)) } as never, EVE))).toMatchObject({ accepted: true });
};

interface Hands { moveX?: number; moveY?: number; turn?: number; run?: boolean; jump?: boolean }
type Sample = Extract<IslandInput, { kind: 'controls' }>['controls'];
function sampleOf(h: Hands): Sample {
  const { def, number } = controlProfiles(s.defs).get('body')!;
  const values = def.channels.map((c) => {
    if (c.id === 'buttons') return (h.jump ? 1 : 0) + (h.run ? 2 : 0);
    const asked = (h as Record<string, number | undefined>)[c.id] ?? 0;
    return c.range === 'angle' ? asked : wire(c, asked);
  });
  return { profile: number, values };
}

/** Somebody who strolls about the deck, looking round all the time, running and jumping now and then, and stays off its edge. */
function stroller(seed: number): (me: Person, tick: number) => Hands {
  const dice = new Prng(seed);
  let until = -Infinity;
  let [angle, run, jumpAt, turn, sway] = [0, false, Infinity, 0, 0];
  const sc = { s: 0, c: 1 };
  return (me, tick) => {
    if (tick >= until) {
      until = tick + 40 + Math.floor(dice.next() * 80);
      angle = Math.abs(me.p.x) > 11 || Math.abs(me.p.y) > 110 ? Math.atan2(-me.p.y, -me.p.x) : dice.next() * 2 * Math.PI;
      run = dice.next() < 0.4;
      jumpAt = dice.next() < 0.45 ? tick + 16 : Infinity;
      sway = (dice.next() - 0.5) * 900;
    }
    turn = (turn + Math.round(sway) + 65536) % 65536;
    const axes = uprightIn(me.frame, me.up);
    const way = { x: Math.cos(angle), y: Math.sin(angle), z: 0 };
    const [x, y] = [v3.dot(axes.right, way), v3.dot(axes.ahead, way)];
    sinCos((me.base + turn) & 65535, sc);
    return { turn, run, moveX: x * sc.c - y * sc.s, moveY: x * sc.s + y * sc.c, jump: tick >= jumpAt && tick < jumpAt + 12 };
  };
}

// ---------------------------------------------------------------------------------------------------------------- the line

interface Shown {
  frame: FrameRef;
  p: Vec3;
}

/** What the server says of a tick, in the order it leaves in. */
interface Said {
  atMs: number;
  tick: number;
  ack: InputAckMessage;
  ops: IslandOpMessage[];
  key: IslandKeyMessage | null;
  body: Uint8Array | null;
}

interface Way {
  seed: number;
  /** Of the line, that a message is held up. */
  stalls?: number;
  /** The server speaks so many ticks after a control tick: by when its process began. */
  speaks?: number;
  /** So many times it has spoken before what it answers is written down and may be told. */
  writes?: number;
}

class Line {
  readonly server: Island;
  readonly replica: PredictingReplica;
  readonly ring: PersonRing;
  /** Where the page first showed them at each control tick, and where the server has them at it when nothing late can change that any more. */
  readonly shown = new Map<number, Shown>();
  readonly settled = new Map<number, Shown>();
  /** Samples that came after their tick. */
  late = 0;
  hands: ((me: Person, tick: number) => Hands) | null = null;
  private ms = 0;
  private readonly began: number;
  private readonly up: DelayLine;
  private readonly down: DelayLine;
  private readonly going: { atMs: number; seq: number; stamp: number; controls: Sample }[] = [];
  private readonly coming: Said[] = [];
  private readonly told = new HandleTableOut();
  private readonly known = new HandleTableIn();
  private ops: IslandOpMessage[] = [];
  private applied: AppliedInput[] = [];
  private readonly unwritten: AppliedInput[][] = [];
  private seq = 0;
  /** The newest sample the server has. */
  private heardTo = 0;
  private next: { tick: number; act: () => void } | null = null;
  /** Of the last sample that was given. */
  stamp: number | null = null;
  /** Until this tick no sample comes through to the server. */
  stuckTo = -Infinity;
  private readonly unsaid: { tick: number; op: IslandOpMessage }[] = [];
  private opSeq = 0;
  private keyDue = true;
  private last: string | null = null;

  constructor(server: Island, private readonly on: Way) {
    const { seed, stalls: stallChance = 0.02 } = on;
    const line = roundTripProfile(RTT, { stallChance, stallMs: HELD });
    this.up = new DelayLine(line.up, seed);
    this.down = new DelayLine(line.down, seed + 1);
    this.server = server;
    server.recordOps = true;
    this.began = server.tick;
    this.ring = ownBodyFor({ accountId: EVE, deps: s.deps, island: () => this.replica.island });
    this.replica = new PredictingReplica(s.deps, EVE, { ringTicks: 120, tailTicks: 720, ringStride: RING_STRIDE, ownBody: this.ring });
    this.replica.enter({ island: 1, islandId: 'i-1', epoch: 1, tick: server.tick }, server.encode());
  }

  get mine(): Person {
    return personOf(this.replica.island!);
  }

  private heard(r: InputReceipt): InputReceipt {
    expect(r.accepted, r.reason).toBe(true);
    if (r.report) this.report(r.report);
    return r;
  }

  private op(tick: number, vesselId: string, body: IslandOpBody, checksum: IslandOpMessage['checksum'] = null): void {
    this.ops.push({ type: 'islandOp', island: 1, epoch: 1, tick, seq: ++this.opSeq, vesselId, body, checksum });
  }

  private report(r: AdvanceReport): void {
    for (const op of r.ops) this.op(op.tick, op.vesselId, op.body as IslandOpBody, op.checksum);
    for (const deed of r.deeds ?? []) this.op(deed.tick, '', { op: 'input', input: encodeIslandInput(deed), ahead: 0 });
    if (r.stepped) this.op(r.stepped.first + r.stepped.count, '', { op: 'stepped', first: r.stepped.first, count: r.stepped.count });
  }

  /** At a tick of the server this happens there. */
  then(tick: number, act: () => void): void {
    expect(tick).toBeGreaterThan(this.server.tick);
    this.next = { tick, act };
  }

  /** Something befell them that the server says. */
  befall(op: PersonOp): void {
    const deed = input(this.server.tick, { kind: 'person', account: EVE, op } as never, 'host');
    this.heard(this.server.applyInput(deed));
    this.op(this.server.tick, '', { op: 'input', input: encodeIslandInput(deed), ahead: 0 });
  }

  /** The ship is where nobody on this page could foresee, and as fast: `by` and `faster` in her own axes, m and m/s. That is told `later`, ticks. */
  shift(by: Vec3, faster = v3.zero(), later = 0): void {
    const { slot, vessel: v } = this.server.member('hull')!;
    const body = canonicalPoseOp({ op: 'pose', slot, r: v3.add(v.r, quat.rotate(v.q, by)), v: v3.add(v.v, quat.rotate(v.q, faster)), q: { ...v.q }, w: { ...v.w } });
    this.op(this.server.tick, 'hull', body, this.server.applyOp(body));
    if (later > 0) this.unsaid.push({ tick: this.server.tick + later, op: this.ops.pop()! });
  }

  /** The ship as she is, whole, with the next control tick. */
  tellShip(): void {
    this.heard(this.server.applyInput(input(this.server.tick, { kind: 'protect', vesselId: 'hull', on: true } as never, 'host')));
  }

  private key(): IslandKeyMessage {
    const f = Math.fround;
    const { slot, vessel: v } = this.server.member('hull')!;
    return { type: 'islandKey', island: 1, tick: this.server.tick, vessels: [{ slot, pos: { ...v.r }, vel: { ...v.v }, att: { x: f(v.q.x), y: f(v.q.y), z: f(v.q.z), w: f(v.q.w) }, rate: { x: f(v.w.x), y: f(v.w.y), z: f(v.w.z) }, frame: null, acc: null, stations: stationsOf(v, controlProfiles(s.defs), true) }] };
  }

  /** The hand at the ship's throttle, which this page hears of when it is told. */
  throttle(share: number): void {
    this.heard(this.server.applyInput(input(this.server.tick, { kind: 'controls', vesselId: 'hull', controls: controls({ throttle: share }), sasHold: null }, HELM)));
    this.keyDue = true;
  }

  private serverStep(): void {
    while (this.going.length > 0 && this.going[0]!.atMs <= this.ms && this.server.tick >= this.stuckTo) {
      const { seq, stamp, controls: held } = this.going.shift()!;
      const { tick } = this.server;
      const r = this.heard(this.server.applyInput({ kind: 'controls', tick: stamp, accountId: EVE, seq, station: 0, controls: held }));
      if (stamp < tick) this.late++;
      this.heardTo = seq;
      this.applied.push({ seq, stampTick: stamp, appliedTick: r.appliedTick, atOnce: r.appliedTick === tick });
    }
    this.report(this.server.step());
    const { tick } = this.server;
    if (this.next?.tick === tick) this.next.act();
    const kept = (this.server as IslandImpl).walks.walk(EVE).steps;
    if (tick % CONTROL === 0 && kept.length === 15) this.settled.set(kept[0]!.tick, kept[0]!.after);
    const { speaks = 0, writes = 0 } = this.on;
    if (tick % CONTROL !== speaks) return;
    while (this.unsaid.length > 0 && this.unsaid[0]!.tick <= tick) this.ops.push(this.unsaid.shift()!.op);
    const second = tick % TICKS_PER_SECOND === speaks;
    const body = second ? this.word({ type: 'personKey', tick, presence: tick, heard: this.heardTo, person: clonePerson(personOf(this.server)) }) : null;
    const { arriveMs: atMs } = this.down.schedule(200, this.ms);
    this.unwritten.push(this.applied);
    const written = this.unwritten.length > writes ? this.unwritten.shift()! : [];
    this.coming.push({ atMs, tick, ack: inputAckOf(written, null), ops: this.ops, key: second || this.keyDue ? this.key() : null, body });
    this.keyDue = false;
    this.applied = [];
    this.ops = [];
  }

  /** As it goes over the wire: the names in it before it, the first time. */
  private word(m: PersonKeyMessage): Uint8Array {
    encodeMessage(m, this.told);
    const names = this.told.takePending();
    return encodeFrame(names ? [names, m] : [m], this.told);
  }

  private hear(): void {
    while (this.coming.length > 0 && this.coming[0]!.atMs <= this.ms) {
      const { tick, ack, ops, key, body } = this.coming.shift()!;
      for (const { from, to } of ack.stamped) for (let seq = from; seq <= to; seq++) this.replica.confirm(`${seq}`, null);
      for (const { seq, appliedTick } of ack.late) this.replica.confirm(`${seq}`, appliedTick, true);
      for (const op of ops) this.replica.op(op);
      if (key !== null) this.replica.key(key);
      this.replica.frame(tick);
      if (body === null) continue;
      const frame = decodeFrame(body, { source: 'server', handles: this.known });
      if (!frame.ok) throw new Error(JSON.stringify(frame.error));
      const word = frame.messages.at(-1) as PersonKeyMessage;
      this.replica.bodyKey(word, new Set(Array.from({ length: this.seq - word.heard }, (_, i) => `${word.heard + 1 + i}`)));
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
    replica.advance(this.server.tick + LEAD, this.ms);
    expect(replica.needsResync).toBeNull();
    const { tick } = replica;
    if (tick % CONTROL > 1 || this.hands === null) return;
    const me = this.mine;
    const held = sampleOf(this.hands(me, tick));
    const at = tick - (tick % CONTROL);
    if (!this.shown.has(at)) this.shown.set(at, { frame: me.frame, p: { ...me.p } });
    const says = JSON.stringify(held);
    if (says === this.last) return;
    this.last = says;
    const seq = ++this.seq;
    const stamp = replica.ownInput(`${seq}`, { kind: 'controls', vesselId: '', station: 0, controls: held })!;
    this.stamp = stamp;
    this.going.push({ atMs: this.up.schedule(30, this.ms).arriveMs, seq, stamp, controls: held });
  }

  /** The furthest the page showed them from where the server has them, since a tick, m. */
  furthest(since = -Infinity): number {
    return Math.max(0, ...[...this.settled].flatMap(([tick, { p }]) => (tick >= since && this.shown.has(tick) ? [v3.dist(p, this.shown.get(tick)!.p)] : [])));
  }

  run(seconds: number, each?: () => void): void {
    for (let i = 0; i < seconds * 60; i++) {
      this.picture();
      each?.();
    }
  }
}

/** The ship on her way, with a helmsman, and Eve on her deck. */
function underWay(): Island {
  const island = floatingHull(s, 10);
  const say = (i: Parameters<typeof input>[1]): void => expect(island.applyInput(input(island.tick, i, HELM))).toMatchObject({ accepted: true });
  say({ kind: 'seat', vesselId: 'hull', aboard: true });
  say({ kind: 'controls', vesselId: 'hull', controls: controls({ throttle: 1 }), sasHold: null });
  say({ kind: 'command', vesselId: 'hull', command: { kind: 'stage' } });
  for (let i = 0; i < 12 * TICKS_PER_SECOND || island.tick % CONTROL !== 0; i++) island.step();
  come(island, { x: 0, y: 0, z: DECK_TOP });
  for (let i = 0; i < TICKS_PER_SECOND; i++) island.step();
  return island;
}

const vesselOf = (island: Island): Vessel => island.member('hull')!.vessel;
const course = (island: Island): Vec3 => quat.rotate(vesselOf(island).q, { x: 0, y: 1, z: 0 });

describe.each([0, 1, 2, 3])('on foot on a ship that turns, by a server that speaks %i ticks after their step', (speaks) => {
  it('sixty seconds of walking, running and jumping: where the page showed them is where the server has them, within two centimetres on the deck', () => {
    const line = new Line(underWay(), { seed: 11, speaks });
    line.hands = stroller(5);
    const from = course(line.server);
    let [way, jumps, pictures, was] = [0, 0, 0, clonePerson(line.mine)];
    line.run(60, () => {
      const me = line.mine;
      way += v3.dist(me.p, was.p);
      if (me.mode === 'air' && was.mode === 'stand') jumps++;
      was = clonePerson(me);
      // (The hand on the throttle is another's: every few seconds the deck goes on by 0.27 m/s2 otherwise than this page took it to, also
      // under whoever is in the air just then.)
      if (++pictures % 300 === 0) line.throttle(pictures % 600 === 0 ? 1 : 0.97);
    });
    // They did walk and jump, she did turn and was put right, and the line did hold samples up.
    expect(way).toBeGreaterThan(100);
    expect(jumps).toBeGreaterThan(20);
    expect(Math.acos(v3.dot(from, course(line.server)))).toBeGreaterThan(1);
    expect(line.replica.stats.corrections).toBeGreaterThan(5);
    expect(line.late).toBeGreaterThan(50);
    expect(line.ring.stats.judged).toBeGreaterThan(40);

    let held = 0;
    for (const [tick, { frame, p }] of line.settled) {
      const shown = line.shown.get(tick);
      if (shown === undefined) continue;
      held++;
      expect(sameFrame(shown.frame, frame), `the frame at ${tick}`).toBe(true);
      expect(v3.dist(shown.p, p), `m from where they are at ${tick}`).toBeLessThan(0.02);
    }
    expect(held).toBeGreaterThan(1700);
    expect(line.ring.stats.largest).toBeLessThan(0.02);
  });

  it.each(['her place', 'her whole state'])('she is put right by half a metre by %s: they stay where they stood on her', (told) => {
    const line = new Line(underWay(), { seed: 3, stalls: 0, speaks });
    line.run(1);
    const stood = clonePerson(line.mine);
    line.shift({ x: 0.5, y: 0, z: 0 }, { x: 0.4, y: 0, z: 0 }, told === 'her place' ? 0 : Infinity);
    if (told !== 'her place') line.tellShip();
    let furthest = 0;
    let largest = 0;
    line.run(1.5, () => {
      furthest = Math.max(furthest, v3.dist(line.mine.p, stood.p), v3.dist(personOf(line.server).p, stood.p));
      largest = Math.max(largest, line.replica.stats.correctionMax);
    });
    expect(largest).toBeGreaterThan(0.45);
    expect(furthest).toBeLessThan(0.001);
    expect(line.mine.mode).toBe('stand');
    expect(line.ring.stats).toMatchObject({ corrections: 0 });
  });

  it.each(['her place', 'her whole state'])('she is put right by %s while they are in the air: they come down where they would have', (told) => {
    const [calm, hit] = [0, 1].map((k) => {
      const line = new Line(underWay(), { seed: 3, stalls: 0, speaks });
      let n = 0;
      line.hands = () => ({ moveY: 0.6, run: true, jump: n++ >= 30 && n < 34 });
      line.run(1.2);
      expect(line.mine.mode).toBe('air');
      if (k === 1) {
        line.shift({ x: 0.3, y: 0.3, z: 0.1 }, v3.zero(), told === 'her place' ? 0 : Infinity);
        if (told !== 'her place') line.tellShip();
      }
      line.run(0.8);
      // (They come down there by themselves: no word of the server had to put them there.)
      expect(line.ring.stats.largest).toBeLessThan(0.02);
      return line.mine;
    });
    expect(hit!.mode).toBe('stand');
    expect(v3.dist(calm!.p, hit!.p)).toBeLessThan(0.02);
  });

  it.each([[1, 0.5], [0.5, 1]])('the helm goes from %f to %f while they are in the air: they come down where the server has them, before it says a word of them', (first, then) => {
    const line = new Line(underWay(), { seed: 3, stalls: 0, speaks });
    if (first !== 1) line.throttle(first);
    // (From one word of the server's to the next there is a second.)
    for (let i = 0; i < 120 && line.ring.stats.judged === 0; i++) line.picture();
    const from = line.replica.tick;
    line.hands = (_, tick) => ({ moveY: tick < from + 84 ? 1 : 0, run: true, jump: tick < from + 12 });
    line.run(0.15);
    expect(line.mine.mode).toBe('air');
    // (Just when the server speaks: what the ship did for some ticks before it is told, nobody here can know.)
    const now = line.server.tick;
    line.then(now + CONTROL - ((now - speaks) % CONTROL), () => line.throttle(then));
    line.run(0.8);
    expect(line.ring.stats.judged).toBe(1);
    const me = clonePerson(line.mine);
    const { tick } = line.replica;
    expect(me.mode).toBe('stand');
    line.run(1);
    expect(v3.dist(me.p, line.settled.get(tick - (tick % CONTROL))!.p)).toBeLessThan(0.002);
  });

  it('she is put right just as they set off: they go off as they asked to, and no ship that is put right costs them a step', () => {
    for (const by of [0.02, 0.5]) {
      for (const wait of [1, 2, 3, 4, 5]) {
        const line = new Line(underWay(), { seed: 3, stalls: 0, speaks });
        line.run(1);
        const from = clonePerson(personOf(line.server));
        line.hands = () => ({ moveY: 1 });
        while (line.stamp === null) line.picture();
        line.then(line.stamp + wait, () => line.shift({ x: by, y: 0, z: 0 }));
        line.run(1.8);
        const [mine, theirs] = [line.mine, personOf(line.server)];
        expect(theirs.p.y - from.p.y, `m they went, the ship put right by ${by} m after ${wait} ticks`).toBeGreaterThan(1.5);
        expect(mine.v.y).toBeCloseTo(theirs.v.y, 2);
        expect(line.furthest(), `m from where they are, the ship put right by ${by} m after ${wait} ticks`).toBeLessThan(0.002);
        expect(line.ring.stats.corrections).toBe(0);
        expect(line.ring.stats.judged).toBeGreaterThan(0);
      }
    }
  });

  it('the server has them elsewhere: they are there with its next word, and the picture slides over without a jerk', () => {
    const line = new Line(underWay(), { seed: 7, stalls: 0, speaks });
    line.hands = () => ({ moveY: 0.5, turn: 9000 });
    line.run(1);
    const eye = (): Vec3 => v3.add(line.mine.p, line.ring.offset(line.replica.tick)?.move ?? v3.zero());
    // Something on the server's side alone moved them: nobody told this page.
    const p = clonePerson(personOf(line.server));
    expect(standPerson(line.server, { ...p, p: v3.add(p.p, { x: 0.3, y: 0, z: 0 }) })).toBe(true);
    let [was, step, slid] = [eye(), 0, 0];
    line.run(2, () => {
      const now = eye();
      step = Math.max(step, v3.dist(now, was));
      was = now;
      if (line.ring.offset(line.replica.tick) !== null) slid++;
    });
    expect(line.ring.stats.corrections).toBe(1);
    expect(line.ring.stats.largest).toBeCloseTo(0.3, 2);
    // (A stride of a picture is a centimetre, and 0.3 m over nine pictures goes by at most twice as fast as on the mean.)
    expect(step).toBeLessThan(0.1);
    expect(slid).toBeGreaterThan(6);
    expect(slid).toBeLessThan(11);
    line.hands = null;
    line.run(0.5);
    line.hands = () => ({ turn: 9000 });
    line.run(1);
    expect(v3.dist(line.mine.p, personOf(line.server).p)).toBeLessThan(0.002);

    // Further than a metre nobody slides: they are where they are.
    const q = clonePerson(personOf(line.server));
    expect(standPerson(line.server, { ...q, p: v3.add(q.p, { x: 3, y: 0, z: 0 }) })).toBe(true);
    let drawnOff = 0;
    line.run(1.5, () => (drawnOff = Math.max(drawnOff, line.ring.offset(line.replica.tick) === null ? 0 : 1)));
    expect(line.ring.stats.largest).toBeCloseTo(3, 1);
    expect(drawnOff).toBe(0);
    expect(v3.dist(line.mine.p, personOf(line.server).p)).toBeLessThan(0.002);
  });

  it('put right by a word of the server, they stay so when it is told only then what had befallen the ship before that word', () => {
    const line = new Line(underWay(), { seed: 7, stalls: 0, speaks });
    let turn = 0;
    line.hands = () => ({ moveY: 0.5, turn: (turn += 60) });
    line.run(1.5);
    const p = clonePerson(personOf(line.server));
    expect(standPerson(line.server, { ...p, p: v3.add(p.p, { x: 0.3, y: 0, z: 0 }) })).toBe(true);
    const word = (Math.floor(line.server.tick / TICKS_PER_SECOND) + 1) * TICKS_PER_SECOND;
    line.then(word - 6, () => line.shift({ x: 0, y: 0.02, z: 0 }, v3.zero(), 30));
    for (let i = 0; i < 120 && line.ring.stats.corrections === 0; i++) line.picture();
    expect(line.ring.stats.corrections).toBe(1);
    const from = line.replica.tick;
    const { rollbacks } = line.replica.stats;
    line.run(0.9);
    expect(line.replica.stats.rollbacks).toBeGreaterThan(rollbacks);
    expect(line.ring.stats.corrections).toBe(1);
    expect(line.furthest(from + CONTROL)).toBeLessThan(0.02);
  });

  it('a word made while what they did was still on its way does not pull them back', () => {
    const line = new Line(underWay(), { seed: 7, stalls: 0, speaks });
    line.hands = () => ({ moveY: 1 });
    line.run(1.1);
    const word = (Math.floor(line.server.tick / TICKS_PER_SECOND) + 1) * TICKS_PER_SECOND;
    // They turn back a sixth of a second before the server's word, which comes to hear of it only after that.
    line.stuckTo = word + 12;
    line.hands = (_, tick) => ({ moveY: tick >= word - 20 ? -1 : 1 });
    line.run(2);
    expect(line.stamp).toBeLessThan(word);
    expect(line.late).toBeGreaterThan(0);
    expect(line.ring.stats.judged).toBeGreaterThan(1);
    expect(line.furthest()).toBeLessThan(0.002);
    expect(line.ring.stats.corrections).toBe(0);
  });

  it('answers that wait until they are written down keep no word of the server from being heard', () => {
    for (const writes of [0, 1, 4, 20]) {
      const line = new Line(underWay(), { seed: 11, stalls: 0, speaks, writes });
      line.hands = stroller(5);
      line.run(4);
      const p = clonePerson(personOf(line.server));
      expect(standPerson(line.server, { ...p, p: v3.add(p.p, { x: 0.5, y: 0, z: 0 }) })).toBe(true);
      const judged = line.ring.stats.judged;
      line.run(4);
      expect(line.ring.stats.judged - judged, `words judged, answers ${writes} control ticks late`).toBeGreaterThanOrEqual(3);
      expect(line.ring.stats.corrections).toBe(1);
      expect(line.furthest(line.server.tick - 2 * TICKS_PER_SECOND), `m apart at the end, answers ${writes} control ticks late`).toBeLessThan(0.02);
    }
  });

  it("what befalls them is the server's to say: they lie where they fell, and get up when it lets them", () => {
    const line = new Line(underWay(), { seed: 7, stalls: 0, speaks });
    line.hands = () => ({ moveY: 1 });
    line.run(1);
    line.befall({ op: 'hurt', hurt: 0.9, cause: 'fall' });
    line.run(0.3);
    expect(line.mine).toMatchObject({ mode: 'down', body: { hurt: 0.9 } });
    line.run(5);
    expect(personOf(line.server).mode).toBe('stand');
    expect(line.mine.mode).toBe('stand');
    line.hands = () => ({});
    line.run(1.5);
    expect(v3.dist(line.mine.p, personOf(line.server).p)).toBeLessThan(0.02);
  });
});

describe('a sample that came late', () => {
  /** Somebody on a deck that lies still, with a low plate on it to step onto, and the hands of six seconds. */
  function deck(off: number): { island: Island; samples: { tick: number; held: Sample }[]; to: number } {
    const island = heldHull(s, 'earth');
    const plate = box(s, 'earth', 'plate', 'plate', DECK_TOP + 0.12, vesselOf(island));
    plate.hold = vesselOf(island).hold;
    plate.surface = 'landed';
    plate.r = v3.add(plate.r, quat.rotate(plate.q, { x: 0, y: 8, z: 0 }));
    island.add(plate);
    while (island.tick % CONTROL !== 0) island.step();
    come(island, { x: 0, y: 0, z: DECK_TOP });
    const samples = Array.from({ length: 40 }, (_, i) => ({ tick: island.tick + off + 16 * i, held: sampleOf({ moveY: i % 9 === 8 ? -1 : 1, moveX: (i % 3) / 4, run: i % 5 === 0, turn: 120 * (i % 7), jump: i % 6 === 5 }) }));
    return { island, samples, to: island.tick + 16 * 45 };
  }
  /**
   * Everybody's samples `late` ticks after their own, or a control tick before it. The frames they were in on the way. `rails`: nothing is
   * under way, and the island goes from one control tick to the next.
   */
  function walked(late: (i: number) => number, rails = false, off = 1, rate = 1): { at: Person; frames: Set<string>; applied: number[] } {
    const { island, samples, to } = deck(off);
    island.canonicalCut = rails;
    island.applyInput(input(island.tick, { kind: 'rate', rate } as never, 'host'));
    let steps = 0;
    const frames = new Set<string>();
    const applied: number[] = [];
    let next = 0;
    while (island.tick < to) {
      while (next < samples.length && samples[next]!.tick + late(next) <= island.tick) {
        const { tick, held } = samples[next]!;
        const r = island.applyInput({ kind: 'controls', tick, accountId: EVE, seq: next + 1, station: 0, controls: held });
        expect(r.accepted).toBe(true);
        applied.push(r.appliedTick - tick);
        next++;
      }
      if (rails && !island.mustIntegrate()) island.advanceTo(island.tick + CONTROL * rate);
      else {
        island.step();
        steps++;
      }
      const { frame } = personOf(island);
      frames.add(frame.kind === 'part' ? frame.craft : frame.kind);
    }
    if (rails) expect(steps).toBe(0);
    return { at: clonePerson(personOf(island)), frames, applied };
  }

  it('counts from when it was given: up to half a second late they are to the bit where they would have been', () => {
    const inTime = walked(() => 0);
    expect(inTime.frames).toEqual(new Set(['hull', 'plate']));
    for (const late of [(): number => 9, (i: number): number => (i % 4) * 17, (): number => 56]) {
      const w = walked(late);
      expect(w.at).toEqual(inTime.at);
      expect(w.applied.every((x) => x === 0)).toBe(true);
    }
  });

  it('so it is too where nothing is under way, whichever tick between two steps it was given for', () => {
    for (const off of [0, 1, 2, 3]) {
      const stepped = walked(() => 0, false, off);
      expect(stepped.frames).toEqual(new Set(['hull', 'plate']));
      const inTime = walked(() => -CONTROL, true, off);
      const late = walked((i) => (i % 5) * 11, true, off);
      expect(v3.dist(inTime.at.p, stepped.at.p), `m from where steps bring them, samples ${off} ticks after a step`).toBeLessThan(1e-6);
      expect(late.at).toEqual(inTime.at);
      expect([...inTime.applied, ...late.applied].every((x) => x === 0)).toBe(true);
    }
  });

  it('and where the clock runs ten times as fast, with more than one sample to a step', () => {
    const inTime = walked(() => -CONTROL, true, 3, 10);
    // (The first of a step in time, the second when the step has been taken.)
    const late = walked((i) => (i % 2 === 0 ? -CONTROL : 40), true, 3, 10);
    expect(late.at).toEqual(inTime.at);
  });

  it('what they took into their hand or gave away since stays so', () => {
    const { island } = deck(0);
    const carry = (carries: string | null): void => expect(island.applyInput(input(island.tick, { kind: 'person', account: EVE, op: { op: 'take', carries } } as never, 'host'))).toMatchObject({ accepted: true });
    const say = (tick: number, seq: number, hands: Hands): InputReceipt => island.applyInput({ kind: 'controls', tick, accountId: EVE, seq, station: 0, controls: sampleOf(hands) });
    say(island.tick, 1, { moveY: 1 });
    for (const [k, carries] of ['crate-7', null, 'crate-8'].entries()) {
      for (let i = 0; i < 30; i++) island.step();
      const stamp = island.tick;
      for (let i = 0; i < 9; i++) island.step();
      carry(carries);
      for (let i = 0; i < 6; i++) island.step();
      expect(say(stamp, 2 + k, { moveY: k % 2 })).toMatchObject({ accepted: true, appliedTick: stamp });
      expect(personOf(island).body.carries).toBe(carries);
    }
  });

  it('later than that it counts from when it came, and the page is told so', () => {
    const { applied } = walked(() => 90);
    expect(applied.every((x) => x === 90)).toBe(true);
  });
});

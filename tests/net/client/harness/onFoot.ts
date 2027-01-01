/** SOMEBODY ON FOOT OVER A LINE: the server's real island and the page's real replica, and between them a line that takes its time and now and then holds everything up. */
import { expect } from 'vitest';
import type { FrameRef } from '@/core/contracts/frames';
import { type InputAckMessage, type IslandOpBody, type IslandOpMessage, TICKS_PER_SECOND } from '@/core/contracts/net';
import type { Person, PersonOp } from '@/core/contracts/person';
import type { IslandKeyMessage, PersonKeyMessage } from '@/core/contracts/wire';
import { stepsOf as wire } from '@/core/controls/bind';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { PredictingReplica, RING_STRIDE } from '@/client/net/replica';
import { ownBodyFor, type PersonRing } from '@/client/net/personRing';
import { canonicalPoseOp, decodeFrame, encodeFrame, encodeMessage, HandleTableIn, HandleTableOut } from '@/net';
import { DelayLine, roundTripProfile } from '@/net/injector/model';
import { controlProfiles } from '@/sim/control/stations';
import { type AdvanceReport, encodeIslandInput, type InputReceipt, type Island, type IslandDeps, type IslandInput } from '@/sim/island';
import type { IslandImpl } from '@/sim/island/island';
import { clonePerson, encodePerson } from '@/sim/person/codec';
import { type AppliedInput, inputAckOf } from '@/universe/messages';
import { controls, input, type Setup } from '../../../unit/sim-island/helpers';
import { stationsOf } from './stations';

export const EVE = 'eve';
export const HELM = 'helmsman';
const RTT = 150;
/** The page stands so far ahead of the server that its samples come in time when nothing holds them up, ticks. */
const LEAD = 14;
/** What is held up waits as a lost packet does for the next try, ms. */
const HELD = 1.25 * RTT + 33;
export const CONTROL = 4;

/** Somebody who stands there, bareheaded. */
export const somebody = (frame: FrameRef, at: Vec3, up: Vec3): Person => ({
  id: EVE, account: EVE, frame, mode: 'stand', p: at, v: v3.zero(), base: 0, seenTurn: 0, seenTilt: 0, pitch: 0, k: 0,
  timers: { coyote: 0, hurt: 0, water: 0, still: 0, tip: 0 }, q: null, up, hold: null,
  body: { suit: null, helmet: false, lamp: false, boots: false, tool: null, pack: 0, o2: 0, hurt: 0, carries: null }, values: [],
});
export const personOf = (island: Island): Person => island.person(EVE)!.person as Person;
export const come = (island: Island, frame: FrameRef, at: Vec3, up = v3.unitZ()): void => {
  expect(island.applyInput(input(island.tick, { kind: 'enter', person: encodePerson(somebody(frame, at, up)) } as never, EVE))).toMatchObject({ accepted: true });
};

export interface Hands { moveX?: number; moveY?: number; turn?: number; run?: boolean; jump?: boolean }
type Sample = Extract<IslandInput, { kind: 'controls' }>['controls'];
export function sampleOf(s: Setup, h: Hands): Sample {
  const { def, number } = controlProfiles(s.defs).get('body')!;
  const values = def.channels.map((c) => {
    if (c.id === 'buttons') return (h.jump ? 1 : 0) + (h.run ? 2 : 0);
    const asked = (h as Record<string, number | undefined>)[c.id] ?? 0;
    return c.range === 'angle' ? asked : wire(c, asked);
  });
  return { profile: number, values };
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

export interface Way {
  seed: number;
  /** Of the line, that a message is held up. */
  stalls?: number;
  /** The server speaks so many ticks after a control tick: by when its process began. */
  speaks?: number;
  /** So many times it has spoken before what it answers is written down and may be told. */
  writes?: number;
}

/**
 * A server's island with somebody on foot in it, and the page that shows them ahead of it. `ship`: the vessel whose place the server
 * tells with its keys. `page`: what the page's island is given, when that is not what the server's has.
 */
export class Line {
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

  constructor(private readonly s: Setup, server: Island, private readonly on: Way, private readonly ship: string, page: IslandDeps = s.deps) {
    const { seed, stalls: stallChance = 0.02 } = on;
    const line = roundTripProfile(RTT, { stallChance, stallMs: HELD });
    this.up = new DelayLine(line.up, seed);
    this.down = new DelayLine(line.down, seed + 1);
    this.server = server;
    server.recordOps = true;
    this.began = server.tick;
    this.ring = ownBodyFor({ accountId: EVE, deps: page, island: () => this.replica.island });
    this.replica = new PredictingReplica(page, EVE, { ringTicks: 120, tailTicks: 720, ringStride: RING_STRIDE, ownBody: this.ring });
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
    this.host({ kind: 'person', account: EVE, op });
  }

  /** What the host does to the island, which is carried to the page. */
  host(what: object): void {
    const deed = input(this.server.tick, what as never, 'host');
    this.heard(this.server.applyInput(deed));
    this.op(this.server.tick, '', { op: 'input', input: encodeIslandInput(deed), ahead: 0 });
  }

  /** The ship is where nobody on this page could foresee, and as fast: `by` and `faster` in her own axes, m and m/s. That is told `later`, ticks. */
  shift(by: Vec3, faster = v3.zero(), later = 0): void {
    const { slot, vessel: v } = this.server.member(this.ship)!;
    const body = canonicalPoseOp({ op: 'pose', slot, r: v3.add(v.r, quat.rotate(v.q, by)), v: v3.add(v.v, quat.rotate(v.q, faster)), q: { ...v.q }, w: { ...v.w } });
    this.op(this.server.tick, this.ship, body, this.server.applyOp(body));
    if (later > 0) this.unsaid.push({ tick: this.server.tick + later, op: this.ops.pop()! });
  }

  /** The ship as she is, whole, with the next control tick. */
  tellShip(): void {
    this.heard(this.server.applyInput(input(this.server.tick, { kind: 'protect', vesselId: this.ship, on: true } as never, 'host')));
  }

  private key(): IslandKeyMessage {
    const f = Math.fround;
    const { slot, vessel: v } = this.server.member(this.ship)!;
    return { type: 'islandKey', island: 1, tick: this.server.tick, vessels: [{ slot, pos: { ...v.r }, vel: { ...v.v }, att: { x: f(v.q.x), y: f(v.q.y), z: f(v.q.z), w: f(v.q.w) }, rate: { x: f(v.w.x), y: f(v.w.y), z: f(v.w.z) }, frame: null, acc: null, stations: stationsOf(v, controlProfiles(this.s.defs), true) }] };
  }

  /** The hand at the ship's throttle, which this page hears of when it is told. */
  throttle(share: number): void {
    this.heard(this.server.applyInput(input(this.server.tick, { kind: 'controls', vesselId: this.ship, controls: controls({ throttle: share }), sasHold: null }, HELM)));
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
    const held = sampleOf(this.s, this.hands(me, tick));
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

/**
 * Joining a town of a hundred modules on a phone: her client has asked for the town and has its walls before it lets her take a step,
 * and a module that somebody sets down is solid for everybody one round trip later. The documents go through the shard's own desk,
 * the session's budget, the codec and a link with its delay.
 */
import { describe, expect, it } from 'vitest';
import type { FrameRef, Motion } from '@/core/contracts/frames';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { Person } from '@/core/contracts/person';
import type { SettlementChange, SettlementDoc, SettlementModule } from '@/core/contracts/settlement';
import type { DocumentMessage, ServerMessage, WantMessage } from '@/core/contracts/wire';
import { personRulesOf } from '@/core/defs/controls';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { Documents, DrawnFrames } from '@/client/net';
import { placed, within } from '@/client/net/tracks';
import { decodeFrame, encodeFrame, encodeMessage, HandleTableIn, HandleTableOut } from '@/net';
import { DelayLine } from '@/net/injector/model';
import { budgetClassOf, DownstreamBudget } from '@/net/session/budget';
import { createBodySystem } from '@/sim/bodies/bodySystem';
import { BodyFrames } from '@/sim/island';
import { stepPerson } from '@/sim/person/step';
import { applyChange } from '@/sim/settlement/change';
import { makersFor } from '@/sim/settlement/makers';
import { placePose } from '@/sim/settlement/plan';
import type { SettlementBody } from '@/sim/settlement/types';
import { StepSupport, type Placed, type Stand } from '@/sim/support/world';
import { WantedOut } from '../../../server/shard/out/documents';
import type { ShardSession } from '../../../server/shard/out/out';
import { moduleOfClass } from '../../unit/settlement/kit';
import { flatTerrain, loadLibrary } from '../../unit/session/fixtures';

const defs = await loadLibrary();
const make = makersFor(defs);
const rules = personRulesOf(defs);
const T0 = 1_000_000 * TICKS_PER_SECOND;
const RTT = 150;
/** One control tick of a person, s. */
const STEP = 1 / 30;
/** The floor of a module over its origin, and its origin over the ground, m. */
const FLOOR = -1.05;
const HIGH = 2.4;
const ORIGIN = { lat: 0.31, lon: 0.52, heading: 0.4 };
const KINDS = ['module-hab', 'module-store', 'module-ops', 'module-commons', 'module-node'];

function moduleAt(body: string, kind: string, craft: string, east: number, north: number): SettlementModule {
  const { radius } = defs.bodies[body]!;
  const { p, q } = placePose(ORIGIN, { at: [east, north], headingDeg: 0 }, radius, radius + HIGH);
  return { ...moduleOfClass(kind, craft, `owner-${craft}`), name: `House ${craft}`, p: v3.toTuple(p), q: quat.toTuple(q) };
}

/** Ten streets of ten, a dozen metres from one to the next. */
const townOn = (body: string): SettlementDoc => ({
  format: 1, id: 'town', name: 'First Light', body, revision: 7, plan: null, site: { id: null, ...ORIGIN }, owner: 'crew', access: moduleOfClass('module-hab', 'x', 'x').access, links: [], claims: [],
  modules: Array.from({ length: 100 }, (_, i) => moduleAt(body, KINDS[i % 5]!, `m${i}`, 12 * (i % 10), 12 * Math.floor(i / 10))),
});

/** The shard's side: the town as it is now and its desk. */
class Town {
  readonly wanted = new WantedOut({ settlement: () => ({ revision: this.doc.revision, text: JSON.stringify(this.doc) }) });
  constructor(public doc: SettlementDoc) {}

  build(module: SettlementModule): void {
    const change: SettlementChange = { settlement: 'town', revision: this.doc.revision + 1, add: [module] };
    this.doc = applyChange(this.doc, change);
    this.wanted.changed(change);
  }
}

/** A phone: half of the budget, half of the memory, and what its link has for it. */
class Phone {
  readonly session = {} as ShardSession;
  readonly budget = new DownstreamBudget({ bytesPerSecond: 30_000 });
  readonly documents = new Documents({ small: true, now: () => this.now, makers: make, arrived: () => undefined, want: (docs) => this.send(docs) });
  private readonly down: DelayLine;
  private readonly up: DelayLine;
  private readonly coming: { atMs: number; bytes: Uint8Array }[] = [];
  private readonly going: { atMs: number; docs: WantMessage['docs'] }[] = [];
  now = 0;
  bytes = 0;
  /** Longest an island delta waited for its turn, ms. */
  waited = 0;
  private offeredAt: number | null = null;
  private readonly told = new HandleTableOut();
  private readonly known = new HandleTableIn();

  constructor(private readonly town: Town, seed: number) {
    const link = { delayMs: RTT / 2, jitterMs: 0, stallChance: 0, stallMs: 0, bytesPerSecond: 500_000 };
    this.down = new DelayLine(link, seed);
    this.up = new DelayLine(link, seed + 1);
  }

  private send(docs: WantMessage['docs']): void {
    this.going.push({ atMs: this.up.schedule(60, this.now).arriveMs, docs });
  }

  /** A sixtieth of a second on both ends. */
  async tick(now: number): Promise<void> {
    this.now = now;
    while (this.going.length > 0 && this.going[0]!.atMs <= now) this.town.wanted.want(this.session, this.going.shift()!.docs);
    const out: ServerMessage[] = [];
    if (this.town.wanted.due(this.session, now)) this.town.wanted.push(this.session, out);
    const messages = new Map<Uint8Array, ServerMessage>();
    const offer = (m: ServerMessage): void => {
      const record = encodeMessage(m, this.told);
      const names = this.told.takePending();
      if (names) offer(names);
      messages.set(record, m);
      this.budget.offer(record, budgetClassOf(m), null, now);
    };
    out.forEach(offer);
    // (The island goes on meanwhile: 400 bytes at 15 Hz.)
    if (Math.floor((now * 15) / 1000) !== Math.floor(((now - 1000 / 60) * 15) / 1000)) {
      this.budget.offer(new Uint8Array(400), 1, 'islandDelta:1', now);
      this.offeredAt ??= now;
    }
    for (const { record } of this.budget.take(now)) {
      const m = messages.get(record);
      this.bytes += m ? record.length : 0;
      if (m === undefined) {
        this.waited = Math.max(this.waited, this.down.schedule(record.length, now).arriveMs - RTT / 2 - this.offeredAt!);
        this.offeredAt = null;
      } else this.coming.push({ atMs: this.down.schedule(record.length, now).arriveMs, bytes: encodeFrame([m], this.told) });
    }
    while (this.coming.length > 0 && this.coming[0]!.atMs <= now) {
      const frame = decodeFrame(this.coming.shift()!.bytes, { source: 'server', handles: this.known });
      if (!frame.ok) throw new Error(JSON.stringify(frame.error));
      for (const m of frame.messages) {
        if (m.type === 'handles') this.known.apply(m);
        else this.documents.handlers.document!(m as DocumentMessage);
      }
      await this.documents.unpacked();
    }
  }
}

/** The solids of a settlement as an island has them near somebody. */
function standOf(body: SettlementBody, doc: SettlementDoc, frames: DrawnFrames): Stand {
  const placedOf = (m: SettlementBody['modules'][number]): Placed[] => {
    const { parts } = make.craft(doc.modules.find((x) => x.craft === m.craft)!);
    return m.sets.flatMap((s) => s.set.groups.map((group): Placed => {
      const joint = make.joint(parts.find((p) => p.instanceId === s.part)!, group.joint);
      const q = quat.mul(m.q, quat.mul(s.q, joint.q));
      return { frame: { kind: 'part', craft: m.craft, part: s.part }, group, p: v3.add(m.p, quat.rotate(m.q, v3.add(s.p, quat.rotate(s.q, joint.p)))), q };
    }));
  };
  return { carrier: -1, at: (sub) => frames.at({ kind: 'body', body: doc.body }, sub), placed: body.modules.flatMap(placedOf) };
}

const still = (p: Vec3, q = quat.identity()): Motion => ({ p, q, v: v3.zero(), w: v3.zero() });

/** Somebody in the town of `documents`, who may take a step once it is all there. */
class Walker {
  readonly person: Person;
  private tick = T0;
  private readonly frames: DrawnFrames;
  private readonly support: StepSupport;
  private readonly heading: number;
  private readonly mu: number;
  private stands: { body: SettlementBody; stand: Stand } | null = null;

  constructor(private readonly documents: Documents, private readonly doc: () => SettlementDoc, private readonly near: SettlementModule, at: Vec3, heading: number) {
    const terrain = flatTerrain(defs);
    const bodies = new BodyFrames(createBodySystem(defs), terrain, {}, 1e12);
    this.mu = bodies.info(this.doc().body).mu;
    this.frames = new DrawnFrames(bodies, [(ref) => this.partOf(ref)], T0);
    this.support = new StepSupport(this.frames, 1000);
    this.heading = Math.round((heading / (2 * Math.PI)) * 65536) & 65535;
    this.person = {
      id: 'eve', account: 'eve', frame: { kind: 'part', craft: near.craft, part: 'hull' }, mode: 'stand', p: at, v: v3.zero(), base: 0, seenTurn: 0, seenTilt: 0, pitch: 0, k: 0,
      timers: { coyote: 0, hurt: 0, water: 0, still: 0, tip: 0 }, q: null, up: v3.unitZ(), hold: null,
      body: { suit: null, helmet: false, lamp: false, boots: false, tool: null, pack: 0, o2: 0, hurt: 0, carries: null }, values: [],
    };
  }

  private partOf(ref: Extract<FrameRef, { kind: 'part' }>): { bodyId: string; state: NonNullable<ReturnType<DrawnFrames['at']>> } | null {
    const doc = this.doc();
    const m = [...doc.modules, this.near].find((x) => x.craft === ref.craft);
    const part = m && make.craft(m).parts.find((p) => p.instanceId === ref.part);
    if (!m || !part) return null;
    const body = this.frames.bodyAt(doc.body, this.frames.tick);
    const hull = placed(body, still(v3.fromTuple(m.p), quat.fromTuple(m.q)));
    const at = placed({ o: hull.p, r: hull.q, v: hull.v, w: hull.w }, still(part.pos, part.rot));
    return { bodyId: doc.body, state: { o: at.p, r: at.q, v: at.v, w: at.w } };
  }

  /** One control tick, against the solids that are here. */
  step(): void {
    const id = this.doc().id;
    const newest = this.documents.newest(id)!;
    const body = this.documents.body(id, newest.revision)!;
    if (this.stands?.body !== body) this.stands = { body, stand: standOf(body, newest, this.frames) };
    this.tick += TICKS_PER_SECOND * STEP;
    this.frames.tick = this.tick - 1;
    this.support.begin(this.tick / TICKS_PER_SECOND, null, [this.stands.stand]);
    stepPerson(this.person, { moveX: 0, moveY: 1, moveZ: 0, roll: 0, turn: this.heading, tilt: 0, jump: false, run: true, duck: false, grip: false, stop: false }, {
      body: newest.body,
      frames: this.frames,
      support: this.support,
      gravity: (at) => v3.scale(at, -this.mu / v3.len(at) ** 3),
      thing: () => null,
      surfaces: Object.values(defs.surfaces.classes),
      gear: () => null,
      room: () => ({ up: v3.unitZ() }),
      others: () => [],
      outside: () => 0,
      craftAt: () => null,
      height: () => ({ ground: 1000, air: true }),
    }, rules, STEP);
  }

  /** Her soles in the axes of the module she began in. */
  get at(): Vec3 {
    const { frame } = this.person;
    const f = this.frames.near(frame, this.frames.tick)!;
    const hull = this.frames.near({ kind: 'part', craft: this.near.craft, part: 'hull' }, this.frames.tick)!;
    return within(hull, placed(f, still(this.person.p))).p;
  }
}

/** Everything a frame at a time until `done`; ms it took. */
async function until(phones: Phone[], from: number, done: () => boolean): Promise<number> {
  for (let now = from; now < from + 20_000; now += 1000 / 60) {
    for (const p of phones) await p.tick(now);
    if (done()) return now - from;
    for (const p of phones) p.documents.ask();
  }
  throw new Error('it never came');
}

// Two bodies of different weight, one of them with air: nothing of a town belongs to the Moon.
describe.each(['moon', 'mars'])('a town of 100 modules on %s, joined on a phone', (body) => {
  it('has walls that stop her from her first step', async () => {
    const town = new Town(townOn(body));
    const phone = new Phone(town, 1);
    const fixtures = [{ id: 'town', revision: 7 }];
    // Until its walls are here nobody takes a step in it: the island's first step waits for that.
    expect(phone.documents.ready(fixtures)).toBe(false);
    const ms = await until([phone], 0, () => phone.documents.ready(fixtures));
    expect(phone.documents.body('town', 7)!.modules.length).toBe(100);
    // (A round trip, and what the link takes for it.)
    expect(ms).toBeLessThan(RTT + 500);
    // The island's own word never waits behind it.
    expect(phone.waited).toBeLessThanOrEqual(50);

    // She stands in the middle of a room and runs, whichever way she looks.
    const hab = town.doc.modules.find((m) => m.craft === 'm45')!;
    for (let k = 0; k < 16; k++) {
      const walker = new Walker(phone.documents, () => town.doc, hab, v3.new(0, 0, FLOOR), (2 * Math.PI * k) / 16);
      let furthest = 0;
      for (let i = 0; i < 90; i++) {
        walker.step();
        const { x, y, z } = walker.at;
        furthest = Math.max(furthest, Math.hypot(x, y));
        const where = `heading ${k}, step ${i}: ${x.toFixed(2)} ${y.toFixed(2)} ${z.toFixed(2)}`;
        // (Half the width of the hull and the length to its closed doors, less her own.)
        expect(Math.abs(x), where).toBeLessThan(2.1);
        expect(Math.abs(y), where).toBeLessThan(2.9);
        expect(z, where).toBeGreaterThan(FLOOR - 0.05);
      }
      // (And she did run.)
      expect(furthest).toBeGreaterThan(0.2);
    }
  });

  it('is told of a new module in one round trip, whoever is there: what was open ground is a wall', async () => {
    const town = new Town(townOn(body));
    const phones = [new Phone(town, 1), new Phone(town, 3)];
    const took = await until(phones, 0, () => phones.map((p) => p.documents.ready([{ id: 'town', revision: 7 }])).every(Boolean));
    const start = took + 1000;
    // East of the last street, where nobody has built.
    const added = moduleAt(body, 'module-hab', 'new', 12 * 9 + 5, 12 * 4);
    const old = phones.map((p) => p.documents.newest('town')!.modules[0]!);
    const blocked = (p: Phone): boolean => p.documents.body('town', p.documents.newest('town')!.revision)!.modules.some((m) => m.craft === 'new');
    expect(phones.some(blocked)).toBe(false);
    town.build(added);
    const ms = await until(phones, start, () => phones.every(blocked));
    expect(ms).toBeLessThanOrEqual(RTT);
    for (const [i, p] of phones.entries()) {
      // Only what changed was sent, and only what changed was built anew.
      expect(p.documents.newest('town')!.modules[0]).toBe(old[i]);
      const walker = new Walker(p.documents, () => town.doc, added, v3.new(0, 0, FLOOR), Math.PI / 2);
      for (let k = 0; k < 90; k++) {
        walker.step();
        expect(Math.abs(walker.at.x)).toBeLessThan(2.1);
        expect(walker.at.z).toBeGreaterThan(FLOOR - 0.05);
      }
    }
  });
});

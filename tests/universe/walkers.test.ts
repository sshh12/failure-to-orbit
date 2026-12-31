/** People on foot in the running world: they come in where they ask to stand, meet, climb into what stands there, get out, and leave nothing behind them that runs. */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { Person } from '@/core/contracts/person';
import type { EnterRequest } from '@/core/contracts/things';
import type { ServerMessage } from '@/core/contracts/wire';
import { stepsOf as wire } from '@/core/controls/bind';
import { MAX_CONTROLS_BYTES, packControls } from '@/core/controls/pack';
import { v3, type Vec3 } from '@/core/math/vec3';
import { controlProfiles } from '@/sim/control/stations';
import type { UniverseHost } from '@/universe/host';
import type { Universe } from '@/universe/universe';
import type { StoreBatch } from '../../server/db/store';
import { makeRig, type Rig } from '../unit/server/rig';
import { flatTerrain, loadLibrary } from '../unit/session/fixtures';
import { LEVEL, yard } from './yard';

let defs: DefLibrary;
let body: string;

beforeAll(async () => {
  defs = yard(await loadLibrary());
  body = defs.sites['yard']!.bodyId;
});

class Game {
  private readonly sessions = new Map<string, number>();
  private count = 100;

  constructor(readonly a: Rig) {}

  static async new(): Promise<Game> {
    return new Game(await makeRig(null, { defs, upMs: 3_600_000, terrain: flatTerrain(defs, { [body]: LEVEL }) }));
  }

  /** The process is gone and another one has taken over; everybody's page is back. */
  async restart(): Promise<Game> {
    const next = new Game(await this.a.restart(2, { upMs: undefined, terrain: flatTerrain(defs, { [body]: LEVEL }) }));
    next.count = this.count;
    for (const who of this.sessions.keys()) await next.open(who, true);
    return next;
  }

  private get core(): { dir: { u: Universe }; host: UniverseHost } {
    return this.a.core as unknown as { dir: { u: Universe }; host: UniverseHost };
  }
  get u(): Universe {
    return this.core.dir.u;
  }
  get host(): UniverseHost {
    return this.core.host;
  }

  /** The tick a page is at. (An island where nothing happens stands behind it.) */
  private get now(): number {
    return Math.ceil(this.u.liveTick());
  }

  async open(who: string, resume = false): Promise<void> {
    const n = ++this.count;
    this.sessions.set(who, n);
    this.a.tell({ t: 'open', session: n, accountId: who, callsign: who.toUpperCase(), token: `${who}-token`, resume });
    await this.a.run(0.2);
  }

  async come(who: string, request: EnterRequest): Promise<{ ok: boolean; reason?: string }> {
    if (!this.sessions.has(who)) await this.open(who);
    const reqId = ++this.count;
    this.a.client(this.sessions.get(who)!, { type: 'enter', reqId, request });
    await this.a.run(1);
    return this.a.seat(this.sessions.get(who)!, reqId)!.result as never;
  }

  /** To the menu, and the page is closed. */
  async leave(who: string): Promise<void> {
    this.a.client(this.sessions.get(who)!, { type: 'exit', reqId: ++this.count });
    await this.a.run(0.2);
    this.a.tell({ t: 'lost', session: this.sessions.get(who)!, over: false });
    this.sessions.delete(who);
    await this.a.run(0.2);
  }

  /** The line of somebody's page is cut. */
  cut(who: string): void {
    this.a.tell({ t: 'lost', session: this.sessions.get(who)!, over: false });
  }

  told<T extends ServerMessage['type']>(who: string, type: T): Extract<ServerMessage, { type: T }>[] {
    return (this.a.messages.get(this.sessions.get(who)!) ?? []).filter((m): m is Extract<ServerMessage, { type: T }> => m.type === type);
  }

  islandOf(who: string) {
    return [...this.host.islands.values()].find((h) => h.island.person(who) !== null) ?? null;
  }

  person(who: string): Person {
    return this.islandOf(who)!.island.person(who)!.person as Person;
  }

  /** Where they are, in the axes that turn with the ground. */
  at(who: string): Vec3 {
    const { frame, p } = this.person(who);
    return frame.kind === 'body' ? p : this.u.present!.whereIs(who)!.p;
  }

  /** Their hands, for so long: what a page sends thirty times a second. Then they let go. */
  async hold(who: string, hands: Partial<Record<string, number>>, seconds: number): Promise<void> {
    const { def } = controlProfiles(defs).get(this.u.rules.person!.profile)!;
    const { seenTurn } = this.person(who);
    const out = new Uint8Array(MAX_CONTROLS_BYTES);
    const send = (h: Partial<Record<string, number>>): void => {
      const values = def.channels.map((c) => (c.id === 'turn' ? seenTurn : c.range === 'flags' ? 0 : wire(c, h[c.id] ?? 0)));
      this.a.client(this.sessions.get(who)!, { type: 'input', presence: false, samples: [{ seq: ++this.count, applyTick: this.now + 4, station: 0, controls: out.slice(0, packControls(def, values, out)) }] });
    };
    for (let t = 0; t < seconds; t += 1 / 30) {
      send(hands);
      await this.a.run(1 / 30);
    }
    send({});
    await this.a.run(0.3);
  }

  /** They press Use on something, or a button of the seat they are in. What they read when nothing came of it. */
  async use(who: string, craft: string, part: string, verb: string, item: string): Promise<string | null> {
    const station = this.islandOf(who)!.island.seatOf(who)?.number ?? 0;
    const cmdId = ++this.count;
    this.a.client(this.sessions.get(who)!, { type: 'act', cmdId, tick: this.now, station, action: 0, arg: { kind: 'use', key: { craft, part }, verb, item } } as never);
    await this.a.run(0.2);
    const said = this.a.said.find((m) => m.t === 'cmd' && m.cmdId === cmdId);
    if (said?.t !== 'cmd') throw new Error(`${who} was told nothing`);
    return said.ok ? null : said.reason!;
  }

  async leaveSeat(who: string): Promise<string | null> {
    const seat = this.islandOf(who)!.island.seatOf(who)!;
    return this.use(who, seat.part!.craft, seat.part!.part, 'leave', seat.item!);
  }
}

/** How often a person's row has been written since. */
function watchPeople(u: Universe): { row(): number } {
  const { storage } = u as unknown as { storage: { write(batch: StoreBatch, ...rest: unknown[]): void } };
  const write = storage.write.bind(storage);
  let n = 0;
  storage.write = (batch, ...rest) => {
    n += batch.writes.filter((w) => w.kind === 'row' && w.table === 'person').length;
    write(batch, ...rest);
  };
  return { row: () => n };
}

const QUAY: EnterRequest = { kind: 'place', place: 'quay' };
const FIELD: EnterRequest = { kind: 'place', place: 'field' };

describe('somebody without a ship', () => {
  it('stands where they asked to, in an island of their own, and walks as their hands say', async () => {
    const g = await Game.new();
    expect(await g.come('ann', QUAY)).toMatchObject({ ok: true });
    expect(g.person('ann').mode).toBe('stand');
    // Their page is given the island they are in.
    expect(g.told('ann', 'islandEnter').at(-1)!.islandId).toBe(g.islandOf('ann')!.id);
    const from = g.at('ann');
    await g.hold('ann', { moveY: 1 }, 3);
    const way = v3.dist(g.at('ann'), from);
    expect(way).toBeGreaterThan(3);
    expect(way).toBeLessThan(8);
    expect(g.told('ann', 'inputDropped')).toEqual([]);
  });

  it('meets whoever comes in beside them, and is not kept with whoever is far away', async () => {
    const g = await Game.new();
    await g.come('ann', QUAY);
    await g.come('bob', QUAY);
    expect(g.islandOf('bob')!.id).toBe(g.islandOf('ann')!.id);
    expect(g.host.islands.size).toBe(1);
    await g.come('cid', FIELD);
    expect(g.islandOf('cid')!.id).not.toBe(g.islandOf('ann')!.id);
  });

  it('costs nothing while they stand, and is where they stood after a restart', async () => {
    let g = await Game.new();
    await g.come('ann', QUAY);
    await g.come('bob', QUAY);
    await g.hold('ann', { moveY: 1 }, 1.03);
    await g.a.run(5);
    const { island } = g.islandOf('ann')!;
    expect(island.everybodyRests()).toBe(true);
    const { row } = watchPeople(g.u);
    await g.a.run(5);
    expect(row()).toBe(0);
    const [ann, bob] = [g.at('ann'), g.at('bob')];
    g = await g.restart();
    await g.a.run(2);
    expect(v3.dist(g.at('ann'), ann)).toBeLessThan(1e-6);
    expect(v3.dist(g.at('bob'), bob)).toBeLessThan(1e-6);
    expect(g.islandOf('ann')!.id).toBe(g.islandOf('bob')!.id);
    await g.hold('ann', { moveY: 1 }, 1);
    expect(v3.dist(g.at('ann'), ann)).toBeGreaterThan(1);
  });

  it('stands still when their line is cut, and is gone when they do not come back', async () => {
    const g = await Game.new();
    await g.come('ann', QUAY);
    g.cut('ann');
    await g.a.run(1);
    expect(g.islandOf('ann')).not.toBeNull();
    for (let i = 0; i < 80; i++) await g.a.jump(5);
    expect(g.host.islands.size).toBe(0);
  });

  it('leaves the server nothing to do when they go', async () => {
    const g = await Game.new();
    await g.come('ann', QUAY);
    await g.come('bob', QUAY);
    await g.hold('ann', { moveY: 1 }, 1);
    await g.leave('ann');
    expect(g.host.islands.size).toBe(1);
    await g.leave('bob');
    expect(g.host.islands.size).toBe(0);
    // (It lets go of the ground some minutes after the last has gone.)
    for (let i = 0; i < 150; i++) await g.a.jump(5);
    expect((await g.a.state()).resting).toBe(true);
  });
});

describe('a car that stands there', () => {
  it('is theirs to climb into, to drive and to get out of', async () => {
    const g = await Game.new();
    await g.come('ann', QUAY);
    await g.come('bob', QUAY);
    expect(await g.use('ann', 'cars#0', 'chassis', 'sit', 'driver')).toBe(null);
    await g.a.run(6);
    const pilot = g.u.pilots.get('ann')!;
    expect(g.person('ann').mode).toBe('station');
    expect(pilot.vesselId).not.toBeNull();
    const car = g.islandOf('ann')!.island.member(pilot.vesselId!)!;
    expect(car.pilot).toBe('ann');
    // Who stood beside it is still with them.
    expect(g.islandOf('bob')!.id).toBe(g.islandOf('ann')!.id);
    expect(await g.leaveSeat('ann')).toBe(null);
    await g.a.run(5);
    expect(g.u.pilots.get('ann')!.vesselId).toBeNull();
    expect(g.person('ann').mode).toBe('stand');
    expect(g.islandOf('ann')!.island.seatOf('ann')).toBeNull();
    // Beside the car, not where it left the world. (They look at its wheel, so they go backwards.)
    const from = g.at('ann');
    await g.hold('ann', { moveY: -1 }, 1);
    expect(v3.dist(g.at('ann'), from)).toBeGreaterThan(0.5);
  });

  it('is let go when everybody has walked away from it, and nobody loses their island', async () => {
    const g = await Game.new();
    await g.come('ann', QUAY);
    expect(await g.use('ann', 'cars#0', 'chassis', 'sit', 'driver')).toBe(null);
    await g.a.run(6);
    expect(g.person('ann').mode).toBe('station');
    const id = g.u.pilots.get('ann')!.vesselId!;
    expect(await g.leaveSeat('ann')).toBe(null);
    await g.a.run(3);
    expect(g.u.vessel(id)!.status).toBe('unattended');
    await g.come('ann', FIELD);
    await g.a.run(12);
    expect(g.u.vessel(id)!.status).toBe('passive');
    expect(g.islandOf('ann')!.island.members.length).toBe(0);
    // Nobody can see it any more: it is one of those at home again.
    await g.a.run(70);
    expect(g.u.vessel(id)).toBeNull();
    expect(g.islandOf('ann')!.island.persons.length).toBe(1);
  });
});

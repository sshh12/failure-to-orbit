/**
 * SOMEBODY AWAY FROM THEIR PAGE, and the server's core they have left things to: on clocks the test moves, with a server that sleeps when
 * nothing is due and can be stopped hard.
 */
import { createNetStores, type Orders, type SettledResult } from '@/client/link';
import { applyStoreMessage } from '@/client/link/stores';
import type { DefLibrary } from '@/core/contracts/defs';
import type { GoalRecord } from '@/core/contracts/plan';
import type { SettlementDoc } from '@/core/contracts/settlement';
import type { ClientMessage } from '@/core/contracts/wire';
import { v3, type Vec3 } from '@/core/math/vec3';
import { utOfTick } from '@/sim/clock';
import { makeOrbit, propagate } from '@/sim/orbit';
import type { Vessel } from '@/sim/vessel';
import type { UniverseHost } from '@/universe/host';
import { CensusBook } from '@/universe/messages';
import type { Universe } from '@/universe/universe';
import type { Crew } from '../../../bots/missions/mission';
import { Clock, Player, type Page, type PlayerLink } from '../../../bots/player';
import { atOnce } from '../../../server/shard/agentHost';
import type { Planner } from '../../../server/shard/agents';
import { makeRig, type Rig } from '../../unit/server/rig';
import { flatTerrain } from '../../unit/session/fixtures';

const ACCOUNT = 'acc-ann';
/** Nobody asks more often whether the server may sleep, s; it is woken so long before what it is to do, s. */
const ASKS_S = 10;
const EARLY_S = 60;
/** A step of the clocks while the server sleeps, s. */
const NAP_S = 30;

/** The plans are made beside the shard: it has flown on when one is there. */
const beside: Planner = async (from) => {
  await new Promise((r) => setImmediate(r));
  return atOnce(from, { name: '', looks: false });
};

/** The server and the wall clock, and somebody whose page is open or closed. */
export class World implements Page {
  /** s since the beginning, whether the server slept or not. */
  up = 0;
  /** s the page was open; how often the server was up again, after a sleep, how often of that for the page alone, and after it was stopped. */
  open_s = 0;
  woken = 0;
  roused = 0;
  stopped = 0;
  /** What the owner has scrapped. */
  readonly scrapped: string[] = [];
  /** A look at each second in which the server is at work; true: it is stopped there, if the page is closed. */
  each: () => boolean = () => false;
  readonly stores = createNetStores();
  readonly clock = new Clock(() => this.up);
  private session = 0;
  private isOpen = false;
  private wanted = true;
  private read = 0;
  private cmd = 0;
  /** s it has slept already, of one that sleeps. */
  private slept = 0;

  constructor(private rig: Rig) {}

  static async on(defs: DefLibrary): Promise<World> {
    const world = new World(await makeRig(null, { rules: 'default', plan: beside, terrain: flatTerrain(defs, { earth: -100, moon: 0 }) }));
    await world.goesOn();
    return world;
  }

  get online(): boolean {
    return this.isOpen;
  }
  private get core(): { dir: { u: Universe }; host: UniverseHost } {
    return this.rig.core as unknown as { dir: { u: Universe }; host: UniverseHost };
  }
  get u(): Universe {
    return this.core.dir.u;
  }
  /** The vessel that holds a craft, while it is flown; undefined: it stands or coasts by itself. */
  flown(craft: string): Vessel | undefined {
    const rec = [...this.u.vessels.values()].find((v) => v.crafts.some((c) => c.craftId === craft));
    return rec && this.core.host.islandOfMember(rec.id)?.island.member(rec.id)?.vessel;
  }
  /** m between two crafts now, each where it is worked on: the row of one that flies is behind it. */
  apart(a: string, b: string): number {
    const { u } = this;
    const { host } = this.core;
    const now = u.liveTick();
    const at = (craft: string): Vec3 => {
      const rec = [...u.vessels.values()].find((v) => v.crafts.some((c) => c.craftId === craft))!;
      const h = host.islandOfMember(rec.id);
      const m = h?.island.member(rec.id);
      if (!h || !m) {
        const { far, object } = host.farObject(rec.id)!;
        return host.farStateAt(far, object, now).r;
      }
      const { bodyId, tick } = h.island;
      const { origin } = h.island.environmentOf(rec.id) ?? {};
      const { r, v, exact } = host.memberStateAt(h, m, now);
      const [p, goes] = origin ? [v3.add(r, origin.r), v3.add(v, origin.v)] : [r, v];
      return exact ? p : propagate(makeOrbit(bodyId, u.system.body(bodyId).mu, p, goes, utOfTick(tick)), utOfTick(now)).r;
    };
    return v3.dist(at(a), at(b));
  }
  state(): ReturnType<Rig['state']> {
    return this.rig.state();
  }
  get settlements(): SettlementDoc[] {
    return this.kept<SettlementDoc>('settlement');
  }
  /** As they are written down: what is left of them when the server ends now. */
  get goals(): GoalRecord[] {
    return this.kept<GoalRecord>('goal');
  }
  /** What the server sleeps for; undefined: it is awake. */
  get sleeps() {
    return this.rig.last('slept');
  }

  close(): void {
    this.rig.tell({ t: 'lost', session: this.session, over: false });
    this.wanted = this.isOpen = false;
  }
  open(): Promise<void> {
    this.wanted = true;
    return this.clock.until('the page is open', () => this.isOpen, 60);
  }

  readonly orders: Orders = {
    goals: this.stores.goals,
    plans: this.stores.plans,
    upNow: () => this.u.up,
    goal: (ask) => this.asks((cmdId) => ({ type: 'goal', cmdId, ask })),
    takeBack: () => Promise.resolve({ ok: true }),
    settle: (settlement, op) => this.asks((cmdId) => ({ type: 'manage', cmdId, ask: { kind: 'settlement', settlement, op } })),
  };

  async scrap(craft: string): Promise<SettledResult> {
    this.scrapped.push(craft);
    return this.asks((cmdId) => ({ type: 'manage', cmdId, ask: { kind: 'scrap', craft } }));
  }

  async goesOn(): Promise<void> {
    const asleep = this.sleeps;
    if (asleep !== undefined) {
      const due = asleep.wakes === null ? Infinity : (asleep.wakes.upMs - asleep.upMs) / 1000 - EARLY_S;
      if (!this.wanted && this.slept < due) {
        const nap = Math.min(NAP_S, due - this.slept);
        this.slept += nap;
        this.up += nap;
        return;
      }
      this.rig = await this.rig.restart(this.slept, { upMs: asleep.upMs + this.slept * 1000 });
      if (this.slept < due) this.roused++;
      this.slept = 0;
      this.woken++;
    }
    if (this.wanted && !this.isOpen) {
      this.rig.tell({ t: 'open', session: ++this.session, accountId: ACCOUNT, callsign: 'ANN', token: 'tok', resume: false });
      this.read = 0;
      this.stores.goals.set([]);
      this.stores.ships.set([]);
      this.isOpen = true;
    }
    if (!this.wanted && Math.round(this.up) % ASKS_S === 0) this.rig.tell({ t: 'sleep', aheadMs: 2 * EARLY_S * 1000 });
    await this.rig.run(1);
    this.up++;
    if (this.isOpen) {
      this.open_s++;
      const told = this.rig.messages.get(this.session) ?? [];
      for (; this.read < told.length; this.read++) applyStoreMessage(this.stores, told[this.read]!);
    }
    if (this.each() && !this.isOpen) {
      // (Whatever it was doing, only what is written down is left of it.)
      this.rig = await this.rig.restart(20);
      this.stopped++;
    }
  }

  /** Time goes on until `work` is done. */
  async through<T>(work: Promise<T>): Promise<T> {
    let over = false;
    const end = (): void => void (over = true);
    work.then(end, end);
    while (!over) {
      await this.goesOn();
      this.clock.look();
      // (What the wait's end set off is said before time goes on.)
      await new Promise((r) => setImmediate(r));
    }
    return work;
  }

  private async asks(message: (cmdId: number) => ClientMessage): Promise<SettledResult> {
    const cmdId = ++this.cmd;
    this.rig.client(this.session, message(cmdId));
    const answer = () => this.rig.said.find((m): m is Extract<typeof m, { t: 'cmd' }> => m.t === 'cmd' && m.cmdId === cmdId);
    await this.clock.until('the answer to a command', () => answer() !== undefined, 10);
    const { ok, reason, founded } = answer()!;
    return ok ? { ok: true, ...(founded === undefined ? {} : { founded }) } : { ok: false, reason: reason ?? 'Refused' };
  }

  private kept<T>(table: 'goal' | 'settlement'): T[] {
    return [...(this.rig.stored.rows.get(table)?.values() ?? [])].flatMap((row) => (row === null ? [] : [JSON.parse(String(row)) as T]));
  }
}

/** The owner at the page, who never sits in a ship. */
const linkOf = (world: World, defs: DefLibrary): PlayerLink => ({
  accountId: ACCOUNT,
  callsign: 'ANN',
  defs,
  stores: world.stores,
  universe: {
    spawn: () => Promise.reject(new Error('it launches by goals')),
    attach: () => Promise.reject(new Error('it launches by goals')),
    detach: () => Promise.resolve({ ok: true }),
    abandon: (craft) => world.scrap(craft),
  },
  session: null,
  get online() {
    return world.online;
  },
  stuck: null,
  sits: () => undefined,
  drive: () => undefined,
  page: world,
  close: () => Promise.resolve(world.close()),
});

/** The owner alone, for a mission: `said` is what its journal says, with the hour. */
export function crewOf(world: World, defs: DefLibrary, said: string[]): Crew {
  const done = new Map<string, unknown>();
  return {
    players: [new Player(linkOf(world, defs), world.clock)],
    clock: world.clock,
    journal: {
      async step<T>(name: string, work: () => Promise<T>): Promise<T> {
        if (!done.has(name)) done.set(name, await work());
        return done.get(name) as T;
      },
      result: <T>(name: string) => done.get(name) as T | undefined,
      note: (what) => said.push(`${(world.up / 3600).toFixed(2)} h ${what}`),
    },
    documents: {
      live: () => Promise.resolve({ pads: [] }),
      census: (body) => Promise.resolve(new CensusBook(world.u, 4, 8).snapshot(body)),
    },
  };
}

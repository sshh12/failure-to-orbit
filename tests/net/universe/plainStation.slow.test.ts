/**
 * A STATION BUILT WITH THE PAGE CLOSED: the bots' own mission (bots/missions/station.ts) against the server's core, on clocks the test
 * moves. Its owner orders five launches and goes away; the server launches, docks and brings its tugs down, sleeps between the burns, is
 * stopped hard while one of them is flying in to a port, and has nothing left to do in the end.
 */
import { beforeAll, expect, it } from 'vitest';
import { createNetStores, type Orders, type SettledResult } from '@/client/link';
import { applyStoreMessage } from '@/client/link/stores';
import type { DefLibrary } from '@/core/contracts/defs';
import type { GoalRecord } from '@/core/contracts/plan';
import type { SettlementDoc } from '@/core/contracts/settlement';
import type { ClientMessage } from '@/core/contracts/wire';
import type { Universe } from '@/universe/universe';
import { CensusBook } from '@/universe/messages';
import type { Crew } from '../../../bots/missions/mission';
import { station } from '../../../bots/missions/station';
import { look, type PublicDocuments } from '../../../bots/observe';
import { Clock, Player, type Page, type PlayerLink } from '../../../bots/player';
import { makeRig, type Rig } from '../../unit/server/rig';
import { flatTerrain, loadLibrary } from '../../unit/session/fixtures';

const ACCOUNT = 'acc-ann';
/** Nobody asks more often whether the server may sleep, s; it is woken so long before what it is to do, s. */
const ASKS_S = 10;
const EARLY_S = 60;
/** A step of the clocks while the server sleeps, s. */
const NAP_S = 30;

/** The server and the wall clock, and somebody whose page is open or closed. */
class World implements Page {
  /** s since the beginning, whether the server slept or not. */
  up = 0;
  /** s the page was open; how often the server was up again, after a sleep and after it was stopped. */
  open_s = 0;
  woken = 0;
  stopped = 0;
  /** A look at each second in which the server is at work. */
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
    const world = new World(await makeRig(null, { rules: 'default', terrain: flatTerrain(defs, { earth: -100, moon: 0 }) }));
    await world.goesOn();
    return world;
  }

  get online(): boolean {
    return this.isOpen;
  }
  get u(): Universe {
    return (this.rig.core as unknown as { dir: { u: Universe } }).dir.u;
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
    goal: (ask) => this.asks((cmdId) => ({ type: 'goal', cmdId, ask })),
    settle: (settlement, op) => this.asks((cmdId) => ({ type: 'manage', cmdId, ask: { kind: 'settlement', settlement, op } })),
  };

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
    } else if (this.each()) {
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
    abandon: (craft) => Promise.reject(new Error(`nothing goes wrong, and ${craft} is to be scrapped`)),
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

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadLibrary();
});

it('five launches make one station with its owner away, and then the server has nothing to do for it', async () => {
  const world = await World.on(defs);
  const mission = station({ plan: 'plain-station', site: 'madrakah' });
  const players = [new Player(linkOf(world, defs), world.clock)];
  const said: string[] = [];
  const documents: PublicDocuments = {
    live: () => Promise.resolve({ pads: [] }),
    census: (body) => Promise.resolve(new CensusBook(world.u, 4, 8).snapshot(body)),
  };
  const crew: Crew = { players, clock: world.clock, journal: { step: (_name, work) => work(), note: (what) => said.push(`${(world.up / 3600).toFixed(2)} h ${what}`) }, documents };
  // It is stopped once: with one that has only a few metres to go before a port.
  world.each = () => world.stopped === 0 && world.goals.some((g) => g.leg?.kind === 'approach-axis');
  await world.through(mission.fly(crew));
  const story = said.join('\n');

  expect(mission.missing(players, await look(defs, documents, ['earth'])), story).toEqual([]);
  expect(world.stopped).toBe(1);
  expect(world.woken).toBeGreaterThan(3);
  // Each piece came up once, with a tug of its own, and is entered at its place.
  const goals = world.goals;
  expect(goals.map((g) => [g.state, g.reason]), story).toEqual(goals.map(() => ['done', null]));
  const filled = world.settlements[0]!.filled!;
  expect(new Set(goals.map((g) => g.craft)).size).toBe(5);
  expect(Object.keys(filled).sort()).toEqual(['core', 'hab', 'node-2', 'ops', 'store']);
  // It took more than a day, of which its owner was there for some minutes.
  expect(world.up).toBeGreaterThan(86_400);
  expect(world.open_s).toBeLessThan(world.up / 100);

  // Nobody is there, and nothing of it is worked on: the server goes to sleep, and no goal wakes it.
  world.close();
  await world.through(world.clock.until('the server sleeps', () => world.sleeps !== undefined, 1800));
  expect(world.sleeps!.wakes?.kind).not.toBe('goalDue');
  await world.through(world.clock.pause(86_400));
  await world.through(world.open());
  const { rows, islands } = await world.state();
  expect(islands).toEqual([]);
  const pieces = Object.values(filled);
  const whole = rows.filter((r) => r.crafts.some((c) => pieces.includes(c.craftId)));
  expect(whole).toHaveLength(1);
  expect(whole[0]).toMatchObject({ status: 'passive', clockId: null });
  expect(whole[0]!.crafts.map((c) => c.craftId).sort()).toEqual([...pieces].sort());
}, 3_600_000);

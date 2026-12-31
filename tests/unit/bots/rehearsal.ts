/**
 * The missions of the headless players on the virtual clock: the same players and hands as on a server that runs, each
 * behind a 150 ms link of its own, on the product's shard behind the product's gateway (`ShardRig`).
 */
import type { DefLibrary } from '@/core/contracts/defs';
import { CensusBook } from '@/universe/messages';
import type { Crew } from '../../../bots/missions/mission';
import { Clock, Player, type AtTheControls, type PlayerLink } from '../../../bots/player';
import { makeShardRig, type ShardRig } from '../../net/client/harness/shard';
import { profileOf, World, type Bot } from '../../net/client/harness/world';

/** The players' waits are looked at this often, s. */
const LOOK_S = 0.1;

class BotLink implements PlayerLink {
  readonly stuck = null;
  readonly accountId: string;
  readonly callsign: string;
  readonly stores: PlayerLink['stores'];
  readonly universe: PlayerLink['universe'];
  constructor(
    private readonly bot: Bot,
    readonly defs: DefLibrary,
  ) {
    this.accountId = bot.accountId;
    this.callsign = bot.accountId.toUpperCase();
    ({ stores: this.stores, universe: this.universe } = bot.session);
  }
  get online(): boolean {
    return this.stores.link.get().state === 'online';
  }
  get session() {
    const { session } = this.bot;
    return session.seatState.kind === 'seated' && session.replica.island ? session : null;
  }
  sits(): void {}
  drive(by: AtTheControls): void {
    this.bot.pilot = (s, commands) => by.control(s, commands);
    this.bot.onFrame = (s) => by.frame(s);
  }
  close(): Promise<void> {
    this.bot.session.dispose();
    this.bot.hidden = true;
    return Promise.resolve();
  }
}

export interface Rehearsal {
  world: World<ShardRig>;
  crew: Crew;
  /** What the mission noted on the way. */
  said: string[];
  /** Time goes on until `work` is done. */
  through<T>(work: Promise<T>): Promise<T>;
}

export async function rehearse(defs: DefLibrary, callsigns: readonly string[]): Promise<Rehearsal> {
  const world = await World.on({ scenario: 'qa-leo', defs }, makeShardRig);
  await world.server.start();
  const said: string[] = [];
  const clock = new Clock(() => world.scheduler.now() / 1000);
  const players = callsigns.map((name, i) => {
    world.server.u.account(name);
    return new Player(new BotLink(world.addBot(name, profileOf('rtt150', i + 1)), defs), clock);
  });
  // (No publisher stands before the rig: the documents are taken from the directory that would build them.)
  const { u } = world.server;
  const book = new CensusBook(u, 4, 8);
  const crew: Crew = {
    players,
    clock,
    journal: { step: (_name, work) => work(), result: () => undefined, note: (what) => said.push(what) },
    documents: { live: () => Promise.resolve({ pads: Object.keys(defs.sites).flatMap((id) => u.padStates(id)) }), census: (id) => Promise.resolve(book.snapshot(id)) },
  };
  return {
    world,
    crew,
    said,
    async through(work) {
      let over = false;
      const end = (): void => void (over = true);
      work.then(end, end);
      while (!over) {
        await world.run(LOOK_S);
        clock.look();
        // (What the wait's end set off is said before time goes on.)
        await new Promise((r) => setImmediate(r));
      }
      return work;
    },
  };
}

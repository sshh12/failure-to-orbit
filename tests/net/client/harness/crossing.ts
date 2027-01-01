/**
 * TWO SHIPS UNDER WAY ON THE OPEN SEA OF THE GAME, A JET ON THE DECK OF ONE AND ITS PILOT ON A PAGE OF THEIR OWN, against the product's
 * shard behind the product's gateway. The pilot sees what the page shows and presses what the page has.
 */
import type { ActionArg } from '@/core/contracts/control';
import type { HookModuleState } from '@/core/contracts/machines';
import { DEFAULT_UNIVERSE_RULES } from '@/core/contracts/net';
import { personRulesOf } from '@/core/defs/controls';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { NetSession } from '@/client/net';
import type { InjectorProfile } from '@/net/injector/model';
import { controlProfiles } from '@/sim/control/stations';
import type { Island } from '@/sim/island';
import { type Vessel } from '@/sim/vessel';
import { type Cockpit, type Deck, look, type Seen } from '../../../unit/sim-modules/deckPilot';
import { type Harbour, SEA } from '../../../unit/sim-modules/harbour';
import { type Course, deckOf, handsOn, openSea, shipAt, standing } from '../../../unit/sim-modules/twoShips';
import { makeShardRig, type ShardRig } from './shard';
import { type Bot, library, profileOf, World } from './world';

/** The depth of the sea, m. */
const DEEP = 4000;

export class Crossing {
  private constructor(
    readonly world: World<ShardRig>,
    readonly sea: Harbour,
  ) {}

  static async begin(): Promise<Crossing> {
    const sea = openSea(await library());
    const world = await World.on({ scenario: 'qa-leo', defs: sea.defs, rules: { ...DEFAULT_UNIVERSE_RULES, person: personRulesOf(sea.defs) }, heights: { [SEA]: -DEEP } }, makeShardRig);
    await world.server.start();
    return new Crossing(world, sea);
  }

  enter(vessel: Vessel, owner: string): void {
    const { u, host } = this.world.server;
    for (const c of vessel.crafts) {
      c.ownerId = owner;
      c.joinedTick = u.liveTick();
    }
    u.account(owner);
    host.enter(vessel, SEA, u.liveTick(), u.live.id, { seated: true });
    host.settle();
  }

  /** A ship on her way, and somebody at her helm who set her course and looks at another page. */
  async ship(id: string, course: Course): Promise<void> {
    const who = `helm-${id}`;
    this.enter(shipAt(this.sea, id, course, this.world.server.u.liveTick()), who);
    const bot = this.world.addBot(who, profileOf('rtt50'));
    await this.world.seat(bot, id);
    for (const [key, value] of [['heading', course.heading], ['cruise', course.speed]] as const) {
      const r = bot.session.act(key, { kind: 'number', value });
      if (!r.ok) throw new Error(r.reason);
    }
    await this.world.run(1);
    bot.hidden = true;
  }

  islandOf(id: string): Island {
    return this.world.server.host.islandOfMember(id)!.island;
  }

  /** A jet on the deck of a ship. */
  jet(id: string, on: string, x: number, y: number, heading = 0, fuel = 1, owner = 'ann'): void {
    this.enter(standing(this.sea, this.islandOf(on), id, on, x, y, heading, fuel), owner);
  }

  /** A jet in the air, `out` m astern of a ship on the line to her wires, and on its way to her at a height over the sea. */
  inbound(id: string, to: string, out: number, height: number, speed: number, fuel = 1, owner = 'ann'): void {
    const island = this.islandOf(to);
    const ship = island.member(to)!.vessel;
    const deck = deckOf(this.sea.defs);
    const aim = v3.add(ship.r, quat.rotate(ship.q, deck.aim));
    const top = v3.normalize(aim);
    const up = v3.normalize(v3.addScaled(aim, v3.normalize(v3.reject(quat.rotate(ship.q, deck.along), top)), -out));
    const nose = v3.normalize(v3.reject(quat.rotate(ship.q, deck.along), up));
    const spin = this.sea.system.spin(SEA);
    const v = standing(this.sea, island, id, to, 0, 0, 0, fuel);
    v.r = v3.scale(up, this.sea.radius + height);
    v.v = v3.addScaled(v3.cross(spin, v.r), nose, speed);
    v.q = quat.fromBasis(v3.cross(nose, up), nose, up);
    v.w = quat.rotateInv(v.q, spin);
    this.enter(v, owner);
  }

  async page(who: string, seat: string, line: InjectorProfile): Promise<Bot> {
    const bot = this.world.addBot(who, line);
    await this.world.seat(bot, seat);
    return bot;
  }
}

/** A lever that was pushed is the hand's for so long, s: then it is where the assist may have put it, as `createHands` has it. */
const PUSHED = 0.5;

/** The seat of a pilot as their page has it. `frame` at every picture: the page says at each where its levers stand. */
export function seatOf(sea: Harbour, session: NetSession, who: string): Cockpit & { frame(): void } {
  const { number, def } = [...controlProfiles(sea.defs).values()].find((p) => p.def.id === 'aircraft')!;
  let levers: Readonly<Record<string, number>> = {};
  let at = -Infinity;
  const say = (): void => {
    const { island } = session.replica;
    const pushed = (island?.tick ?? 0) - at < PUSHED * 120;
    const now = pushed ? levers : Object.fromEntries(Object.entries(levers).filter(([id]) => def.channels.find((c) => c.id === id)!.rest === 'spring'));
    session.setHands({ profile: number, values: handsOn(def, now, island?.seatOf(who)?.station?.controls.values) });
  };
  return {
    frame: say,
    hands(next) {
      levers = next;
      at = session.replica.island?.tick ?? 0;
      say();
    },
    press(key, arg: ActionArg = { kind: 'none' }) {
      const r = session.act(key, arg);
      return r.ok ? null : (r.reason ?? 'refused');
    },
  };
}

/** What the page shows its pilot; null: not all of the ships are to be seen yet. */
export function shownOn(sea: Harbour, session: NetSession, jet: string, decks: Readonly<Record<string, Deck>>, from: number): Seen | null {
  const { island } = session.replica;
  const own = island?.member(jet)?.vessel;
  if (!island || !own) return null;
  const { vessels } = session.peek();
  const ships: Record<string, Pick<Vessel, 'r' | 'v' | 'q'>> = {};
  for (const id of Object.keys(decks)) {
    const ship = island.member(id)?.vessel ?? vessels.find((v) => v.id === id);
    if (!ship) return null;
    ships[id] = ship;
  }
  return look((island.tick - from) / 120, own, ships, decks, sea.system.spin(SEA), sea.radius);
}

export const hookOf = (v: Vessel): HookModuleState => v.parts.flatMap((p) => p.modules).find((m): m is HookModuleState => m.type === 'hook')!;

/** Where a craft is on the deck of a ship, in her axes. */
export function aboard(island: Island, ship: string, craft: string): Vec3 | null {
  const [s, c] = [ship, craft].map((id) => island.member(id)?.vessel);
  return s && c ? quat.rotateInv(s.q, v3.sub(c.r, s.r)) : null;
}

/**
 * WHOEVER IS ON THE DECK OF A SHIP UNDER WAY ON THE OPEN SEA: somebody on foot, somebody at the wheel of a car and somebody in an aircraft,
 * each on a page of their own against the product's shard behind its gateway, and somebody who looks on from another ship. What each page
 * shows is held against where the server has everybody in the end, in the axes of the deck.
 */
import type { ControlProfile } from '@/core/contracts/control';
import { DEFAULT_UNIVERSE_RULES, TICKS_PER_SECOND } from '@/core/contracts/net';
import type { SimSnapshot } from '@/core/contracts/sim';
import { stepsOf } from '@/core/controls/bind';
import { personRulesOf } from '@/core/defs/controls';
import { Prng } from '@/core/math/hash';
import { quat, type Quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { PersonRing } from '@/client/net/personRing';
import { type InjectorProfile, roundTripProfile } from '@/net/injector/model';
import { utOfTick } from '@/sim/clock';
import { controlProfiles } from '@/sim/control/stations';
import type { Island, IslandInput } from '@/sim/island';
import type { IslandImpl } from '@/sim/island/island';
import { assembleVessel, computeMassProps, seededCraftIds, type Vessel } from '@/sim/vessel';
import { standsAt } from '../../../../tools/plan/ground';
import { type Harbour, harbour, SEA, ship } from '../../../unit/sim-modules/harbour';
import { onDeck } from '../../../unit/sim-modules/roads';
import { TICK0 } from '../../../unit/sim-island/helpers';
import { Feet, TURN } from './feet';
import { makeShardRig, type ShardRig } from './shard';
import { type Bot, library, World } from './world';

const SHIP = 'fleet-carrier';
/** The depth of the sea, m, and how far off the one who looks on is. */
const DEEP = 4000;
const AWAY = { x: 6900, y: 4000 };
/**
 * Everybody turns back at the edge of a field of their own on the deck, m: what collides is the server's to tell. `y`: its middle, `half`
 * of its width and of its length (`ends`). The jet takes 12 m more to come about, and the deck is narrower there.
 */
const FIELD = { car: { y: -60, half: 14, ends: 38 }, jet: { y: 50, half: 6, ends: 22 }, walker: { y: -5, half: 14, ends: 38 } } as const;
/** Where the car stands that the walker came in, across the deck, m. */
const CART = 18;

/** Who walks is shown as they were within so many ticks of the picture. */
const ON_FOOT = { before: 72, after: 8 } as const;
/** A hand is on its levers within four pictures of 60 a second, ms: there is no wait in it. */
export const AT_ONCE = 70;
/** Two pictures of one's own page follow each other so soon, ticks. */
const ON_OWN_PAGE = 6;

export type Rider = 'walker' | 'car' | 'jet';
export const RIDERS: readonly Rider[] = ['walker', 'car', 'jet'];
const PILOTS: Readonly<Record<Rider, string>> = { walker: 'wim', car: 'eve', jet: 'ivo' };

type Levers = Readonly<Record<string, number>>;

/** 150 ms there and back, 30 ms of jitter, and two in a hundred messages lost on the way and sent once more. */
export const lineOf = (seed: number): InjectorProfile => roundTripProfile(150, { jitterMs: 30, stallChance: 0.02, stallMs: 1.25 * 150 + 33, seed });

/** One place in a picture: the tick it is a picture of, and where that is on the deck. */
interface Shown {
  tick: number;
  p: Vec3;
}

export const share = (of: readonly number[], q: number): number => of.toSorted((a, b) => a - b)[Math.floor(q * (of.length - 1))] ?? NaN;

export class Riders {
  readonly pages = new Map<Rider, Bot>();
  /** Where the server has everybody, by its tick, once nothing can change that any more. */
  private readonly ways = new Map<Rider, Map<number, Vec3>>(RIDERS.map((r) => [r, new Map()]));
  /** What each page showed of each, the one on the other ship as 'looker'. */
  private readonly shown = new Map<string, Shown[]>();
  /** Of each movement of a hand on the levers of a craft, how long it takes until the craft has it, or what the hand did after it, ms: also of one that it never had. */
  readonly lag = { car: [] as number[], jet: [] as number[] };
  /** How far each went on the deck, m, and how many samples of theirs came too late for their tick. */
  readonly went = new Map<Rider, number>(RIDERS.map((r) => [r, 0]));
  late = 0;

  private constructor(
    readonly world: World<ShardRig>,
    readonly sea: Harbour,
    private readonly looker: Bot | null,
  ) {}

  /** `looks`: somebody looks on from another ship. `settles`: so long the ships lie in the swell before anybody comes, s. */
  static async begin(seed: number, { looks = true, settles = 20 }: { looks?: boolean; settles?: number } = {}): Promise<Riders> {
    const open = harbour(await library(), 1, DEEP, false);
    const sea = { ...open, deps: { ...open.deps, rules: { ...open.deps.rules, person: personRulesOf(open.defs) } } };
    const world = await World.on({ scenario: 'qa-leo', defs: sea.defs, rules: { ...DEFAULT_UNIVERSE_RULES, person: personRulesOf(sea.defs) }, heights: { [SEA]: -DEEP } }, makeShardRig);
    await world.server.start();
    const all = new Riders(world, sea, looks ? world.addBot('looker', lineOf(seed)) : null);
    for (const [id, lie, bot] of [['ship', { x: 0, y: 0, heading: 30 * DEG, speed: 14 }, world.addBot('helm', roundTripProfile(50))], ['other', { ...AWAY, heading: 200 * DEG, speed: 10 }, all.looker]] as const) {
      if (bot === null) continue;
      all.enter(all.underWay(id, lie), bot.accountId);
      await world.seat(bot, id);
      for (const [key, value] of [['heading', lie.heading], ['cruise', lie.speed]] as const) {
        const r = bot.session.act(key, { kind: 'number', value });
        if (!r.ok) throw new Error(r.reason);
      }
    }
    // (Nobody looks at the helmsman's page.)
    world.bots.find((b) => b.accountId === 'helm')!.hidden = true;
    await world.run(settles);
    return all;
  }

  private get island(): Island {
    return this.world.server.host.islandOfMember('ship')!.island;
  }

  private underWay(id: string, lie: { x: number; y: number; heading: number; speed: number }): Vessel {
    const v = ship(this.sea, SHIP, id, lie);
    const turn = quat.normalize(quat.mul(this.sea.system.orientation(SEA, utOfTick(this.world.server.u.liveTick())), quat.conj(this.sea.system.orientation(SEA, utOfTick(TICK0)))));
    v.r = quat.rotate(turn, v.r);
    v.v = quat.rotate(turn, v.v);
    v.q = quat.normalize(quat.mul(turn, v.q));
    return v;
  }

  private enter(vessel: Vessel, owner: string): void {
    const { u, host } = this.world.server;
    for (const c of vessel.crafts) {
      c.ownerId = owner;
      c.joinedTick = u.liveTick();
    }
    u.account(owner);
    host.enter(vessel, SEA, u.liveTick(), u.live.id, { seated: true });
    host.settle();
  }

  /** The height of the deck over the origin of the ship, m. */
  private get top(): number {
    return this.sea.defs.parts['carrier-hull']!.form!.marks.find((m) => m.id === 'c1-from')!.at[2];
  }

  /** Everybody comes to stand on the deck, and each has their page. */
  async board(seed: number, settles = 6): Promise<void> {
    const deck = this.island.member('ship')!.vessel;
    this.enter(onDeck(this.sea, deck, this.top, 'jeep', 0, FIELD.car.y, 0, 'car'), PILOTS.car);
    // (Whoever walks came in a car, which stands there from then on.)
    this.enter(onDeck(this.sea, deck, this.top, 'jeep', CART, FIELD.walker.y, 0, 'cart'), PILOTS.walker);
    const jet = assembleVessel(this.sea.defs, 'carrier-jet', { stagesAlreadyFired: 0, craft: { craftId: 'jet', ownerId: PILOTS.jet, joinedTick: TICK0, ids: seededCraftIds() } });
    jet.id = 'jet';
    computeMassProps(jet);
    jet.surface = 'none';
    const at = { x: 0, y: FIELD.jet.y, z: this.top + standsAt(this.sea.defs, 'carrier-jet') };
    jet.q = deck.q;
    jet.w = quat.rotateInv(jet.q, quat.rotate(deck.q, deck.w));
    jet.r = v3.add(deck.r, quat.rotate(deck.q, at));
    jet.v = v3.add(deck.v, quat.rotate(deck.q, v3.cross(deck.w, at)));
    this.enter(jet, PILOTS.jet);
    for (const [i, who] of (['car', 'jet'] as const).entries()) {
      const bot = this.world.addBot(PILOTS[who], lineOf(seed + 2 * i));
      await this.world.seat(bot, who);
      this.pages.set(who, bot);
    }
    const walker = this.world.addBot(PILOTS.walker, lineOf(seed + 4));
    this.pages.set('walker', walker);
    await this.world.seat(walker, 'cart');
    await this.world.run(1);
    new Feet(this.sea.defs, walker.session).use(walker.last!, 'leave');
    const engine = this.pages.get('jet')!.session.act('engine', { kind: 'none' });
    if (!engine.ok) throw new Error(engine.reason);
    await this.world.run(settles);
  }

  /** What is written down from here on: what the server makes of everybody, and what every page shows of them. */
  private record(): void {
    this.world.server.host.taps.push({
      inputTaken: (_id: string, input: IslandInput, receipt: { accepted: boolean; appliedTick: number }) => {
        const who = RIDERS.find((r) => PILOTS[r] === input.accountId);
        if (who === undefined || !receipt.accepted || receipt.appliedTick >= this.island.tick) return;
        // (It counts from when it was made: what the server had of them since then is made anew.)
        this.late++;
        const way = this.ways.get(who)!;
        for (const t of way.keys()) if (t > receipt.appliedTick) way.delete(t);
      },
      advanced: () => {
        const { island } = this;
        const deck = island.member('ship')!.vessel;
        for (const who of ['car', 'jet'] as const) {
          const m = island.member(who);
          if (m === null) throw new Error(`${who} is not on the ship any more`);
          this.ways.get(who)!.set(island.tick, quat.rotateInv(deck.q, v3.sub(m.vessel.r, deck.r)));
        }
        // (Of somebody on foot the island keeps the last steps, also those it has taken anew.)
        for (const { tick, after } of (island as IslandImpl).walks.walk(PILOTS.walker).steps) if (after.frame.kind === 'part' && after.frame.craft === 'ship') this.ways.get('walker')!.set(tick, { ...after.p });
      },
    } as unknown as ShardRig['host']['taps'][number]);
    for (const [who, bot] of [...this.pages, ['looker', this.looker] as const]) {
      if (bot === null) continue;
      const own = who === 'looker' ? null : who;
      const hands = own === null ? null : this.hands(own, bot);
      bot.cost = { advance: [], snapshot: [] };
      bot.onFrame = (s) => {
        hands?.(s);
        this.see(who, bot, s);
      };
    }
  }

  private see(viewer: string, bot: Bot, s: SimSnapshot): void {
    const deck = s.vessels.find((v) => v.id === 'ship');
    if (!deck) return;
    const on = (p: Vec3): Vec3 => quat.rotateInv(deck.q, v3.sub(p, deck.rRoot));
    // (The picture stands a part of a tick behind the newest one; what another ship carries is shown as it was at its own time.)
    const back = (bot.session as unknown as { lag: number }).lag * TICKS_PER_SECOND;
    const now = s.time.myTick - back;
    const near = bot.session.near.statesAt(s.time.myTick);
    for (const id of ['car', 'jet'] as const) {
      const v = s.vessels.find((x) => x.id === id);
      if (v) this.saw(viewer, id, { tick: bot.session.replica.island?.member(id) ? now : (near.get(id)?.at ?? NaN) - back, p: on(v.rRoot) });
    }
    const walker = s.people?.find((p) => p.id === PILOTS.walker);
    if (walker) this.saw(viewer, 'walker', { tick: now, p: on(walker.poseRoot.p) });
  }

  private saw(viewer: string, id: Rider, at: Shown): void {
    const key = `${viewer} ${id}`;
    const list = this.shown.get(key) ?? [];
    if (viewer === id && list.length > 0) this.went.set(id, this.went.get(id)! + v3.dist(list[list.length - 1]!.p, at.p));
    list.push(at);
    this.shown.set(key, list);
  }

  /** What the hands of somebody do: now this way and now that, and back before the end of their field. */
  private hands(who: Rider, bot: Bot): (s: SimSnapshot) => void {
    const dice = new Prng(who === 'car' ? 5 : who === 'jet' ? 9 : 13);
    const field = FIELD[who];
    const middle = { x: 0, y: field.y, z: 0 };
    let next = 0;
    let [levers, turn, sway]: [Levers, number, number] = [{}, 0, 0];
    /** Every way the hand has been, and from when; and the first of them the craft was not seen to have yet. */
    const held: { at: string; ms: number }[] = [];
    let first = 0;
    const profile = [...controlProfiles(this.sea.defs).values()].find((p) => p.def.id === { car: 'road', jet: 'aircraft', walker: 'body' }[who])!;
    // (What a button moves stands where the craft has it, whatever the hand is at.)
    const ofHand = (values: readonly number[]): string => String(profile.def.channels.map((c, i) => (c.by === undefined ? values[i] : '')));
    return (s) => {
      const deck = s.vessels.find((v) => v.id === 'ship');
      const { myTick: tick } = s.time;
      const me = who === 'walker' ? s.people?.find((p) => p.own)?.poseRoot : s.vessels.find((v) => v.id === who);
      if (!deck || !me) return;
      const [r, q]: [Vec3, Quat] = 'rRoot' in me ? [me.rRoot, me.q] : [me.p, me.q];
      const at = quat.rotateInv(deck.q, v3.sub(r, deck.rRoot));
      // (The axes of a person have x ahead, and those of a craft y.)
      const ahead = quat.rotate(quat.mul(quat.conj(deck.q), q), who === 'walker' ? v3.unitX() : v3.unitY());
      const back = v3.sub(middle, at);
      const side = ahead.x * back.y - ahead.y * back.x > 0 ? -1 : 1;
      const out = Math.abs(at.x) > field.half || Math.abs(back.y) > field.ends;
      const anew = tick >= next;
      if (anew) next = tick + 30 + Math.floor(dice.next() * 90);
      let now: Levers;
      if (who === 'walker') {
        if (anew) [levers, sway] = [{ moveX: dice.next() - 0.5, moveY: dice.next() < 0.2 ? 0 : 1 }, (dice.next() - 0.5) * 900];
        turn = (turn + Math.round(out && Math.abs(Math.atan2(ahead.x * back.y - ahead.y * back.x, v3.dot(ahead, { ...back, z: 0 }))) > 0.3 ? side * 250 : sway / 4) + TURN) % TURN;
        now = { ...levers, turn };
      } else {
        const on = quat.rotateInv(deck.q, v3.sub((me as SimSnapshot['vessels'][number]).vRoot, deck.vRoot));
        const fast = v3.len(on);
        if (anew) levers = who === 'car' ? { steer: (dice.next() - 0.5) * 1.2, drive: 0.3 + 0.7 * dice.next(), brake: dice.next() < 0.15 ? dice.next() : 0 } : { yaw: dice.next() - 0.5, power: 0.25 + 0.15 * dice.next(), brake: dice.next() < 0.2 ? 0.6 : 0 };
        now = out ? { ...levers, [who === 'car' ? 'steer' : 'yaw']: side, brake: fast > 4 ? 0.5 : 0 } : { ...levers };
        if (fast > (who === 'car' ? 7 : 4)) now = { ...now, [who === 'car' ? 'drive' : 'power']: 0 };
      }
      const station = bot.session.replica.island?.seatOf(bot.accountId)?.station ?? null;
      const values = sampleOf(profile.def, now, station?.controls.values);
      if (who !== 'walker') {
        // (By the clock and not by ticks: a page whose line gets worse goes further ahead, several ticks in one picture.)
        const ms = this.world.scheduler.now();
        const lag = this.lag[who];
        const has = ofHand(station?.controls.values ?? []);
        for (let k = first; k < held.length; k++) lag[k] = ms - held[k]!.ms;
        if (held.at(-1)?.at === has) first = held.length;
        else first = Math.max(first, held.findIndex((h, k) => k >= first && h.at === has) + 1);
        if (held.at(-1)?.at !== ofHand(values)) held.push({ at: ofHand(values), ms });
      }
      bot.session.setHands({ profile: profile.number, values });
    };
  }

  async ride(seconds: number): Promise<void> {
    this.record();
    await this.world.run(seconds);
    // (What is late for the last of it has come by then.)
    await this.world.run(1);
  }

  /**
   * Where a craft was at a tick, which may lie inside one. What the server did anew, when a sample counted from when it was made, it
   * does not say tick by tick: that is taken from the page of its own pilot, which is held to agree with the server wherever it does.
   */
  private was(id: Rider, tick: number): Vec3 | null {
    const way = this.ways.get(id)!;
    const t = Math.floor(tick);
    const [a, b] = [way.get(t), way.get(t + 1)];
    if (a && b) return v3.lerp(a, b, tick - t);
    const own = this.shown.get(`${id} ${id}`)!;
    const i = own.findIndex((x) => x.tick > tick);
    if (i <= 0 || own[i]!.tick - own[i - 1]!.tick > ON_OWN_PAGE) return null;
    const [c, d] = [own[i - 1]!, own[i]!];
    return v3.lerp(c.p, d.p, (tick - c.tick) / (d.tick - c.tick));
  }

  /** How far each picture of `id` on the page of `viewer` was from where they were, m: of somebody on foot, from the way they went just then. */
  off(viewer: Rider | 'looker', id: Rider): number[] {
    const steps = [...this.ways.get('walker')!].sort(([a], [b]) => a - b);
    return (this.shown.get(`${viewer} ${id}`) ?? []).flatMap(({ tick, p }) => {
      if (id !== 'walker') {
        const was = this.was(id, tick);
        return was === null ? [] : [v3.dist(p, was)];
      }
      // (One's own page is ahead of the server and shows at the end what has not been yet, and others show at first what was before this was written down.)
      if (tick > steps[steps.length - 1]![0] || tick - ON_FOOT.before < steps[0]![0]) return [];
      let off = Infinity;
      let i = Math.max(1, steps.findIndex(([t]) => t > tick - ON_FOOT.before));
      for (; i < steps.length && steps[i - 1]![0] < tick + ON_FOOT.after; i++) {
        const [a, b] = [steps[i - 1]![1], steps[i]![1]];
        const d = v3.sub(b, a);
        const u = v3.lenSq(d) === 0 ? 0 : Math.max(0, Math.min(1, v3.dot(v3.sub(p, a), d) / v3.lenSq(d)));
        off = Math.min(off, v3.dist(p, v3.addScaled(a, d, u)));
      }
      return off < Infinity ? [off] : [];
    });
  }

  /** The largest correction of one's own, in the axes of what bears them, m, and how many there were. */
  put(who: Rider): { largest: number; count: number } {
    const { session } = this.pages.get(who)!;
    if (who === 'walker') {
      const { corrections, largest } = (session as unknown as { ownBody: PersonRing }).ownBody.stats;
      return { largest, count: corrections };
    }
    return { largest: Math.max(0, ...session.correctionLog.map((c) => c.own)), count: session.correctionLog.filter((c) => c.own > 0).length };
  }
}

/** A sample of the channels: what is not named is let go, or stays as it stands. */
export function sampleOf(def: ControlProfile, levers: Levers, stands: readonly number[] = []): number[] {
  return def.channels.map((c, i) => {
    if (c.by !== undefined) return 0;
    const hand = levers[c.id];
    if (c.range === 'angle') return hand ?? 0;
    if (hand !== undefined) return stepsOf(c, hand);
    return c.rest === 'latched' ? (stands[i] ?? 0) : 0;
  });
}

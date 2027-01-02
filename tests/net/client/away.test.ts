/**
 * THE PAGE IS PUT AWAY AND TAKEN OUT AGAIN, whatever its player is at and for however long: the page's own link to the universe, on a
 * phone, against the product's shard behind the product's gateway, on a virtual clock.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { PHONE_RATES } from '@/client/link';
import { createUniverseLink, type UniverseLink } from '@/app/universeLink';
import type { NetSession } from '@/client/net';
import { stepsOf } from '@/core/controls/bind';
import { NEUTRAL_CONTROLS } from '@/core/contracts/controls';
import { type DefLibrary, WARP_LEVELS } from '@/core/contracts/defs';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { SimSnapshot } from '@/core/contracts/sim';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { decodeFrame, encodeMessage } from '@/net/codec/framing';
import { HandleTableIn, HandleTableOut } from '@/net/codec/handles';
import { specOf } from '@/net/codec/messages';
import { ClientSession } from '@/net/session/client';
import type { WireMessage } from '@/core/contracts/wire';
import type { FlightEnd } from '@/shell';
import { controlProfiles } from '@/sim/control/stations';
import { WorldRoster } from '@/sim/world/roster';
import { LEVEL, yard } from '../../universe/yard';
import { memoryStorage, type IdentityStorage } from '@/client/identity';
import { AccountService } from '../../unit/client/accountService';
import { TestGateway } from '../../unit/net/helpers/gateway';
import { flyBreakup } from '../../unit/net/helpers/breakup';
import { loadLibrary } from '../../unit/session/fixtures';
import { setup } from '../../unit/sim-island/helpers';
import { Feet, themselves } from './harness/feet';
import { rigPlatform } from './harness/page';
import { ShardRig } from './harness/shard';
import { library, World } from './harness/world';

const STEP = 1 / 30;
/** Keys are made outside the virtual clock: what waits for one may take so long of the real one, ms. */
const REAL_MS = 5_000;

let pages: Page[] = [];
afterEach(() => {
  for (const p of pages) p.link.dispose();
  pages = [];
});

const sizeOf = (m: WireMessage): number => encodeMessage(m, new HandleTableOut()).length;

/** What comes down to somebody. */
class Meter {
  private readonly frames: { at: number; bytes: number; islands: number }[] = [];
  /** `islands`: what of it are islands sent whole, which every entry has beside its budget. */
  put(at: number, bytes: number, islands = 0): void {
    this.frames.push({ at, bytes, islands });
  }
  /** Bytes a second in the last so many seconds. */
  last(now: number, seconds: number): number {
    const from = now - seconds * 1000;
    return this.frames.reduce((sum, f) => (f.at >= from ? sum + f.bytes : sum), 0) / seconds;
  }
  /** Bytes a second in the worst stretch of so many seconds, the islands sent whole left out. */
  worst(seconds: number): number {
    let [sum, most, first] = [0, 0, 0];
    for (const f of this.frames) {
      sum += f.bytes - f.islands;
      for (let old = this.frames[first]!; old.at <= f.at - seconds * 1000; old = this.frames[++first]!) sum -= old.bytes - old.islands;
      most = Math.max(most, sum);
    }
    return most / seconds;
  }
}

class Page {
  readonly link: UniverseLink;
  readonly ends: FlightEnd[] = [];
  readonly down = new Meter();
  /** When it was told how what moves around its player moves on, ms. */
  readonly moved: number[] = [];
  hidden = false;
  last: SimSnapshot | null = null;
  /** The throttle in the player's hand, which the game states with every frame; null: they hold none. */
  lever: number | null = null;
  yaw = 0;

  constructor(
    readonly world: World<ShardRig>,
    readonly service: AccountService,
    small = true,
    private readonly keys: IdentityStorage = memoryStorage(),
  ) {
    const platform = rigPlatform(world, service, null, keys);
    this.link = createUniverseLink({
      defs: { hash: world.server.defsHash, rules: world.defs.rules ?? {} },
      platform: {
        ...platform,
        small,
        openSocket: (url) => {
          const t = platform.openSocket(url);
          const listen = t.setHandler.bind(t);
          const handles = new HandleTableIn();
          t.setHandler = (h) =>
            listen({
              ...h,
              frame: (bytes) => {
                const read = decodeFrame(bytes, { source: 'server', handles });
                this.down.put(world.scheduler.now(), bytes.length, read.ok ? read.messages.reduce((n, m) => (m.type === 'islandEnter' ? n + sizeOf(m) : n), 0) : 0);
                if (read.ok && read.messages.some((m) => m.type === 'islandDelta' || m.type === 'islandKey')) this.moved.push(world.scheduler.now());
                h.frame(bytes);
              },
            });
          return t;
        },
      },
      reportError: (m) => expect.unreachable(m),
      onFlightEnd: (end) => this.ends.push(end),
    });
    void this.link.flightReady({ defs: world.defs, terrain: world.clientTerrain(), ground: { sets: [], bakeOf: () => Promise.resolve(null) } });
    pages.push(this);
  }

  /** Another page of the same browser. */
  beside(): Page {
    return new Page(this.world, this.service, false, this.keys);
  }

  get net(): NetSession {
    return this.link.session!;
  }
  get online(): boolean {
    return this.link.stores.link.get().state === 'online';
  }

  /** One frame, as the game makes it while somebody looks. */
  private frame(): void {
    if (this.hidden || !this.link.session?.replica.island) return;
    if (this.last?.readouts.leverClosed) this.lever = 0;
    if (this.lever !== null) this.net.setControls({ ...NEUTRAL_CONTROLS, throttle: this.lever, yaw: this.yaw });
    this.net.advance(STEP);
    this.last = this.net.snapshot();
  }

  /** Time passes, with the frames of all pages, until `done`; the seconds it took. (Keys are made outside the virtual clock.) */
  async runs(seconds: number, done?: () => boolean): Promise<number> {
    const from = this.world.scheduler.now();
    const real = Date.now() + (done ? REAL_MS : 0);
    for (let t = 0; t < seconds || Date.now() < real; t += STEP) {
      if (done?.()) return (this.world.scheduler.now() - from) / 1000;
      if (done) await new Promise((resolve) => setTimeout(resolve, 1));
      await this.world.run(STEP);
      for (const p of pages) p.frame();
    }
    if (done) expect.unreachable(`it did not come within ${seconds} s: ${String(done)}`);
    return seconds;
  }

  async signs(name: string): Promise<string> {
    await this.runs(10, () => this.online);
    const made = this.link.identity.create(name);
    await this.runs(5, () => this.link.identity.callsign() !== null && this.online && this.link.session !== null);
    await made;
    return this.service.tables.account.at(-1)!.id;
  }

  puts(away: boolean): void {
    this.hidden = away;
    this.link.setHidden(away);
  }
}

const QUAY = { kind: 'place', place: 'quay' } as const;
const SHIP = { vehicleId: 'solstice-kestrel', stagesAlreadyFired: 3 };

async function begin(): Promise<{ world: World<ShardRig>; page: Page; who: string }> {
  const service = new AccountService();
  const defs = yard(await library());
  const world = await World.on({ scenario: 'qa-leo', defs, rules: defs.rules!['default']!, heights: { [defs.sites['yard']!.bodyId]: LEVEL } }, (c) => new ShardRig(c, service.accounts));
  await world.server.start();
  const page = new Page(world, service);
  return { world, page, who: await page.signs('heron-1') };
}

/** Somebody by the cars of the yard, on their feet. */
async function afoot(page: Page): Promise<Feet> {
  let said: { ok: boolean } | null = null;
  void page.link.universe.enter(QUAY).then((r) => (said = r));
  await page.runs(10, () => said !== null && page.net.seatState.kind === 'onFoot');
  expect(said).toMatchObject({ ok: true });
  await page.runs(1);
  return new Feet(page.world.defs, page.net);
}

/** Where a car is at home; the first is the nearest. */
const carOf = ({ world }: Page, n = 0): Vec3 => new WorldRoster(world.defs, { slot: () => null, ground: () => LEVEL, settlement: () => null }).homeInBody('cars', n, 0)!.p;

/** At its wheel. */
async function takesTheWheel(page: Page, feet: Feet, car = carOf(page)): Promise<void> {
  await page.runs(20, () => {
    feet.towards(page.last!, car);
    return feet.offer(page.last!, 'sit') !== undefined;
  });
  feet.go(0);
  await page.runs(0.5);
  feet.use(page.last!, 'sit');
  await page.runs(8, () => page.net.seatState.kind === 'seated');
  await page.runs(4);
  page.link.fly({ vesselId: page.last!.activeVesselId!, name: 'Car' });
}

const road = (defs: DefLibrary, drive: number) => {
  const { def, number } = controlProfiles(defs).get('road')!;
  return { profile: number, values: def.channels.map((c) => (c.id === 'drive' ? stepsOf(c, drive) : 0)) };
};

/** Where the server has somebody, in the body they are on. */
const there = (w: World<ShardRig>, who: string): Vec3 => w.server.u.present!.whereIs(who)!.p;
/** Where the page shows whom it is of, there. */
function shown(page: Page): Vec3 {
  const s = page.last!;
  const body = s.bodies.find((b) => b.id === page.world.defs.sites['yard']!.bodyId)!;
  return quat.rotate(quat.conj(body.qFixedToRoot), v3.sub(themselves(s).poseRoot.p, body.rRoot));
}

/** The line of a page that is not looked at: whether it has one, and what comes down it. */
const sockets = (w: World<ShardRig>): number => w.server.gateway!.stats.sockets;

/** The page is put away for so long and taken out again; how soon its player has the world again, s. */
async function sleeps(page: Page, seconds: number, back: () => boolean = () => page.online): Promise<number> {
  page.puts(true);
  await page.runs(Math.min(seconds, 59));
  expect(sockets(page.world)).toBe(1);
  // (Once the server has heard of it. It sent nearly two thousand a second before.)
  expect(page.down.last(page.world.scheduler.now(), Math.min(seconds, 59) - 1)).toBeLessThan(50);
  if (seconds > 60) {
    await page.runs(seconds - 59);
    expect(sockets(page.world)).toBe(0);
    expect(page.world.server.fatal).toEqual([]);
  }
  page.puts(false);
  return page.runs(10, back);
}

/** Somebody at the helm of a ship of theirs, on an orbit round the earth. */
async function atTheHelm(page: Page, who: string, apoapsisAltitude = 400e3, periapsisAltitude = apoapsisAltitude): Promise<string> {
  const { world } = page;
  const orbit = { bodyId: 'earth', periapsisAltitude, apoapsisAltitude, inclinationDeg: 20, lanDeg: 0, argPeDeg: 0, trueAnomalyDeg: 180 };
  const { made } = await world.server.seed({ form: 'vehicles', orbit, crafts: [{ ...SHIP, ownerId: who, name: 'Heron' }] });
  const { vesselId } = made.map((m) => (m.ok ? m : expect.unreachable(m.error)))[0]!;
  let said: { ok: boolean } | null = null;
  void page.link.universe.attach(vesselId).then((r) => (said = r));
  await page.runs(10, () => said !== null && page.net.seatState.kind === 'seated');
  page.link.fly({ vesselId, name: 'Heron' });
  await page.runs(2);
  return vesselId;
}

/** As much, its engine running. */
async function underPower(page: Page, who: string): Promise<string> {
  const vesselId = await atTheHelm(page, who);
  [page.lever, page.yaw] = [1, 0.5];
  page.net.commands.stage();
  await page.runs(3);
  expect(flown(page.world, vesselId)).toMatchObject({ throttle: 1, appliedControls: { yaw: expect.closeTo(0.5, 1) } });
  return vesselId;
}
/** The ship as the server flies it; undefined once nothing moves it and its island has closed. */
const flown = (w: World<ShardRig>, vesselId: string) => [...w.server.host.islands.values()].map(({ island }) => island.member(vesselId)?.vessel).find((v) => v);

describe('a page that is put away and taken out again', () => {
  it.each([5, 90])('after %i s: the car its player drove stands where it rolled out, they sit in it, and the first touch drives it', async (away) => {
    const { world, page, who } = await begin();
    await takesTheWheel(page, await afoot(page));
    page.net.setHands(road(world.defs, 1));
    await page.runs(4);
    const began = there(world, who);
    const car = page.last!.activeVesselId;
    page.puts(true);
    await page.runs(4);
    page.puts(false);
    const stood = there(world, who);
    expect(v3.dist(began, stood)).toBeGreaterThan(5);
    expect(await sleeps(page, away)).toBeLessThan(0.3);
    await page.runs(1);
    expect(page.net.seatState).toEqual({ kind: 'seated', vesselId: car });
    expect(v3.dist(there(world, who), stood)).toBeLessThan(0.02);
    expect(v3.dist(shown(page), there(world, who))).toBeLessThan(0.02);
    page.net.setHands(road(world.defs, 1));
    await page.runs(3);
    expect(v3.dist(there(world, who), stood)).toBeGreaterThan(3);
    // (What is on their screen is ahead of the server by the time their hand needs to it.)
    expect(v3.dist(shown(page), there(world, who))).toBeLessThan(1);
    expect(page.ends).toEqual([]);
  });

  it.each([90, 600])('after %i s: whoever stood somewhere stands there, and walks on', async (away) => {
    const { world, page, who } = await begin();
    const feet = await afoot(page);
    await takesTheWheel(page, feet);
    feet.use(page.last!, 'leave');
    await page.runs(6, () => page.net.seatState.kind === 'onFoot');
    await page.runs(4);
    const stood = there(world, who);
    expect(await sleeps(page, away, () => page.online && page.net.seatState.kind === 'onFoot')).toBeLessThan(0.5);
    await page.runs(1);
    expect(v3.dist(there(world, who), stood)).toBeLessThan(0.01);
    expect(v3.dist(shown(page), there(world, who))).toBeLessThan(0.01);
    // (Away from the car.)
    feet.towards(page.last!, v3.addScaled(stood, v3.sub(stood, carOf(page)), 10));
    await page.runs(3);
    expect(v3.dist(there(world, who), stood)).toBeGreaterThan(1);
    expect(page.ends).toEqual([]);
  });

  it('after a phone call, and after the next: whoever sat in a car that is anybody\'s is beside it, where it was fetched back to, and can walk', async () => {
    const { world, page, who } = await begin();
    const feet = await afoot(page);
    await takesTheWheel(page, feet);
    const sat = there(world, who);
    page.net.setHands(road(world.defs, 1));
    await page.runs(4);
    for (let call = 0; call < 2; call++) {
      await sleeps(page, 600, () => page.online && page.net.seatState.kind === 'onFoot');
      await page.runs(1);
      const stood = there(world, who);
      expect(v3.dist(stood, sat)).toBeLessThan(10);
      expect(v3.dist(shown(page), stood)).toBeLessThan(0.01);
      feet.towards(page.last!, v3.addScaled(stood, v3.sub(stood, carOf(page)), 10));
      await page.runs(3);
      feet.go(0);
      await page.runs(3);
      expect(v3.dist(there(world, who), stood)).toBeGreaterThan(1);
      expect(page.ends).toEqual([]);
    }
  });

  it.each([5, 90, 600])('after %i s: the ship its player flew from afar was steered by nobody meanwhile, and is theirs to fly on', async (away) => {
    const { world, page, who } = await begin();
    const vesselId = await underPower(page, who);
    page.puts(true);
    await page.runs(1);
    // (The stick springs back. The throttle stays where it was left: a burn goes on while its pilot looks something up.)
    expect(flown(world, vesselId)).toMatchObject({ throttle: 1, appliedControls: { yaw: 0 } });
    page.puts(false);
    await page.runs(1);
    expect(await sleeps(page, away, () => page.online && page.net.seatState.kind === 'seated' && page.net.replica.island?.member(vesselId) !== undefined)).toBeLessThan(1);
    page.yaw = 0;
    await page.runs(1);
    expect(page.last!.activeVesselId).toBe(vesselId);
    // (Nobody came back to the burn in time: its engine was shut, and is not lit by a lever that still stood open on the page.)
    expect(flown(world, vesselId)?.throttle ?? 0).toBe(away < 60 ? 1 : 0);
    expect(page.lever).toBe(away < 60 ? 1 : 0);
    page.lever = 0.5;
    await page.runs(3);
    expect(flown(world, vesselId)!.throttle).toBeCloseTo(0.5, 2);
    expect(page.ends).toEqual([]);
  });

  it('in a warp: whoever looks something up for a moment asks the server for nothing when they are back, and has their ship when the warp ends', async () => {
    const { world, page, who } = await begin();
    const vesselId = await atTheHelm(page, who);
    const rate = (): number => page.last!.warp.factor;
    expect(page.net.commands.setWarpLevel(WARP_LEVELS.indexOf(100)).ok).toBe(true);
    await page.runs(10, () => rate() === 100);
    await sleeps(page, 5);
    const before = page.net.netStats().resyncsAsked;
    await page.runs(40);
    expect(rate()).toBe(100);
    expect(page.net.netStats().resyncsAsked).toBe(before);
    expect(page.net.commands.setWarpLevel(0).ok).toBe(true);
    await page.runs(10, () => rate() === 1);
    page.lever = 0.5;
    page.net.commands.stage();
    await page.runs(3);
    expect(flown(world, vesselId)!.throttle).toBeCloseTo(0.5, 2);
  });

  it.each([40, 90, 300])('after %i s: whoever lost their ship meanwhile is told so, and sees the world go on', async (away) => {
    const { world, page, who } = await begin();
    // (The crew dies of it, and what is left of her flies on.)
    const vesselId = await atTheHelm(page, who, 1_500, -3e6);
    await sleeps(page, away);
    expect(flown(world, vesselId)).toBeUndefined();
    await page.runs(1);
    expect(page.net.seatState).toEqual({ kind: 'gone', vesselId });
    expect(page.link.stores.feed.get().map((f) => f.text)).toContainEqual(expect.stringContaining('lost its crew'));
    const late = (): number => world.server.u.liveTick() / TICKS_PER_SECOND - page.last!.simUt;
    await page.runs(0.5);
    // (As it is now, and not what the page would have made of the fall by itself.)
    expect(Math.abs(late())).toBeLessThan(0.5);
    expect(page.last!.vessels.filter((v) => v.parts.length > 0 && !world.server.u.vessels.has(v.id)).map((v) => v.id)).toEqual([]);
    const at = page.last!.simUt;
    await page.runs(3);
    expect(page.last!.simUt - at).toBeGreaterThan(2.9);
    expect(Math.abs(late())).toBeLessThan(0.5);
  });

  it('flicked through on the way to another app, it is what it was left as', async () => {
    const { world, page, who } = await begin();
    await takesTheWheel(page, await afoot(page));
    // (More words of it in a moment than the server listens to: what counts is the last.)
    for (let i = 0; i < 20; i++) page.puts(i % 2 === 0);
    await page.runs(2);
    const stood = there(world, who);
    page.net.setHands(road(world.defs, 1));
    await page.runs(3);
    expect(v3.dist(there(world, who), stood)).toBeGreaterThan(3);
    expect(v3.dist(shown(page), there(world, who))).toBeLessThan(1);
    page.puts(true);
    await page.runs(2);
    for (let i = 0; i < 20; i++) page.puts(i % 2 === 1);
    await page.runs(2);
    expect(await sleeps(page, 20)).toBeLessThan(0.3);
  });

  it('whoever has no flight is signed in again, and may go anywhere', async () => {
    const { world, page } = await begin();
    await sleeps(page, 600);
    await afoot(page);
    expect(sockets(world)).toBe(1);
  });

  it('a server that was started again meanwhile has them where they were', async () => {
    const { world, page, who } = await begin();
    await afoot(page);
    page.link.fly({ vesselId: null, name: 'Quay' });
    await page.runs(3);
    const stood = there(world, who);
    page.puts(true);
    await page.runs(70);
    await world.server.restart(20);
    await page.runs(20);
    expect(sockets(world)).toBe(0);
    page.puts(false);
    await page.runs(10, () => page.online && page.net.seatState.kind === 'onFoot');
    await page.runs(2);
    expect(v3.dist(there(world, who), stood)).toBeLessThan(0.05);
    expect(v3.dist(shown(page), there(world, who))).toBeLessThan(0.05);
  });

  it('a page that turned to watching after another took over is on no line while it is hidden, takes nothing, and may take it all back', async () => {
    const { world, page, who } = await begin();
    await takesTheWheel(page, await afoot(page));
    const other = page.beside();
    await other.runs(10, () => other.online && page.link.stores.link.get().state === 'takenOver');
    other.link.fly({ vesselId: world.server.u.pilots.get(who)!.vesselId!, name: 'Car' });
    page.link.watch();
    await page.runs(10, () => page.online);
    expect(other.online).toBe(true);
    page.puts(true);
    await page.runs(2);
    expect(sockets(world)).toBe(1);
    page.puts(false);
    await page.runs(5, () => page.online);
    expect([sockets(world), other.online]).toEqual([2, true]);
    page.link.takeBack();
    await page.runs(10, () => page.online && other.link.stores.link.get().state === 'takenOver');
  });
});

/** A session of the page on its own, signed in, and what its driver would be told to do since. */
function signedIn(): { c: ClientSession; opened(): number } {
  const c = new ClientSession({ build: 'b', defsHash: 'd', cpuScore: null, accountId: 'a', random: () => 0.5 });
  c.tick(0);
  c.connect();
  c.transportOpen();
  c.messages([{ type: 'challenge', nonce: new Uint8Array(8), serverId: 'gw' }]);
  c.signed(new Uint8Array(2));
  c.messages([{ type: 'welcome', session: 'tok', callsign: 'A', rates: PHONE_RATES, liveTick: 0, serverMs: 0, upMs: 0, resumed: null }]);
  expect(c.phase).toBe('online');
  c.drain();
  return { c, opened: () => c.drain().filter((a) => a.kind === 'open').length };
}

describe('the line of a hidden page', () => {
  it('a phone that slept through the end of its socket connects with its first breath, and not before', () => {
    const { c, opened } = signedIn();
    c.away(true);
    // (Nothing of the page runs while the phone sleeps.)
    c.tick(3_600_000);
    expect(opened()).toBe(0);
    expect(c.nextDeadline()).toBeNull();
    c.away(false);
    expect(opened()).toBe(1);
  });

  /** For how many of so many seconds its line stands. */
  const online = (c: ClientSession, from: number, seconds: number): number => {
    for (let t = from; t < from + seconds; t++) {
      c.tick(t * 1000);
      if (c.phase !== 'online') return t - from;
      c.messages([{ type: 'pong', seq: t }]);
    }
    return seconds;
  };

  it('whoever waits for a place on a full server has it when their turn comes, looked at or not, and a minute to come back to it', () => {
    const c = new ClientSession({ build: 'b', defsHash: 'd', cpuScore: null, accountId: 'a', random: () => 0.5 });
    const knocks = (): void => {
      c.transportOpen();
      c.messages([{ type: 'challenge', nonce: new Uint8Array(8), serverId: 'gw' }]);
      c.signed(new Uint8Array(2));
    };
    c.tick(0);
    c.connect();
    c.away(true);
    for (let t = 0; t < 300; t += 5) {
      c.tick(t * 1000);
      expect(c.phase, `after ${t} s`).toBe('connecting');
      knocks();
      c.messages([{ type: 'refused', reason: 'full', text: 'The server is full.', retryAfterMs: 5000, queue: { position: 1, etaSeconds: 300 } }]);
    }
    c.tick(300_000);
    knocks();
    c.messages([{ type: 'welcome', session: 'tok', callsign: 'A', rates: PHONE_RATES, liveTick: 0, serverMs: 0, upMs: 0, resumed: null }]);
    expect(online(c, 301, 300)).toBe(59);
  });

  it('whoever waits for a launch keeps their place, looked at or not, and has a minute to come back to their ship', () => {
    const { c } = signedIn();
    const reqId = c.enter({ kind: 'craft', vehicle: 'v', site: 's', pad: 'p', slot: { kind: 'live' }, name: 'n' });
    c.messages([{ type: 'enterQueued', reqId, position: 1, etaSeconds: 300, serverMs: 0, padClass: 'heavy', reason: null }]);
    expect(c.launchQueue).not.toBeNull();
    c.away(true);
    expect(online(c, 1, 300)).toBe(300);
    c.messages([{ type: 'entered', reqId, result: { ok: true, clockId: 'live', person: 0, station: 0, profile: 'rocket', craft: 'c', say: null } }]);
    expect(online(c, 301, 300)).toBe(59);
  });
});

/** A phone whose player sits in one of 31 ships that fly side by side, each with its pilot; the ships. */
async function inACrowd(): Promise<{ world: World<ShardRig>; page: Page; ships: string[] }> {
  const { world, page, who } = await begin();
  const body = world.defs.bodies['earth']!;
  const ALTITUDE = 400e3;
  const apart = (i: number): number => ((i * 150) / (body.radius + ALTITUDE)) * (180 / Math.PI);
  const { made } = await world.server.seed(...Array.from({ length: 31 }, (_, i) => ({ form: 'vehicles' as const, orbit: { bodyId: 'earth', periapsisAltitude: ALTITUDE, apoapsisAltitude: ALTITUDE, inclinationDeg: 20, lanDeg: 0, argPeDeg: 0, trueAnomalyDeg: 180 + apart(i - 15) }, crafts: [{ ...SHIP, ownerId: i === 15 ? who : `pilot-${i}`, name: `S${i}` }] })));
  const ships = made.map((m) => (m.ok ? m.vesselId : expect.unreachable(m.error)));
  const { u, host } = world.server;
  for (const [i, vesselId] of ships.entries()) {
    if (i === 15) continue;
    u.connect(`pilot-${i}`, `PILOT-${i}`);
    expect(u.attach(`pilot-${i}`, vesselId, null)).toMatchObject({ ok: true });
  }
  host.settle();
  void page.link.universe.attach(ships[15]!);
  await page.runs(10, () => page.net.seatState.kind === 'seated');
  return { world, page, ships };
}

describe('what a device asked for is the most that it gets', () => {
  it('a page that is hidden and shown in turn pays for the islands it is sent, one that was away for long does not', async () => {
    const { enter, steps } = flyBreakup(setup(await loadLibrary()), 4, 1, 0.5, 1);
    /** What the budget holds less for the island of a page that was hidden for so long. */
    const paid = (hiddenMs: number): number => {
      const gw = new TestGateway({}, () => undefined);
      gw.at(1000);
      gw.push(enter);
      gw.push(steps[0]!.key!);
      for (let t = 2000; t <= 10_000; t += 1000) gw.at(t);
      gw.session.messages([{ type: 'away', on: true }]);
      for (let t = 0; t <= hiddenMs; t += 1000) gw.at(10_000 + t);
      gw.session.messages([{ type: 'away', on: false }]);
      const before = gw.session.budget.balance;
      gw.push(enter);
      return before - gw.session.budget.balance;
    };
    expect(paid(1000)).toBeGreaterThanOrEqual(sizeOf(enter));
    expect(paid(30_000)).toBe(0);
  });

  /** Ten seconds of any flight. */
  const SPAN_S = 10;

  it('a phone with thirty flown ships around its own gets no more in any ten seconds, and shows them all', async () => {
    const { page, ships } = await inACrowd();
    await page.runs(25);
    expect(page.last!.vessels.filter((v) => ships.includes(v.id))).toHaveLength(ships.length);
    console.log(`the worst ten seconds: ${(page.down.worst(SPAN_S) / 1000).toFixed(1)} kB/s`);
    expect(page.down.worst(SPAN_S)).toBeLessThan(PHONE_RATES.budget);
  });

  it.each([1, 8])('a phone among as many that is not looked at for %i s sees its own ship move at once when it is, ten times a second, and again after the next glance', async (away) => {
    const { world, page } = await inACrowd();
    await page.runs(15);
    for (let glance = 0; glance < 3; glance++) {
      page.puts(true);
      await page.runs(away);
      page.puts(false);
      const shown = world.scheduler.now();
      await page.runs(3);
      const told = [shown, ...page.moved.filter((at) => at > shown), world.scheduler.now()];
      const longest = Math.max(...told.slice(1).map((at, i) => at - told[i]!));
      console.log(`glance ${glance}: the longest silence ${longest.toFixed(0)} ms, ${((told.length - 2) / 3).toFixed(1)} a second`);
      // (The way there and back, and one that came a little late.)
      expect(longest).toBeLessThan(350);
      expect(told.length - 2).toBeGreaterThanOrEqual(28);
    }
  });

  it('nor does it while ships break up around it, one after the other, and a whole town is still on its way', async () => {
    const { budget } = PHONE_RATES;
    /** Bytes of it with every step, in records of this kind. */
    const TOWN = 800;
    const DOCUMENT = specOf('document').code;
    const s = setup(await loadLibrary());
    const [offered, sent] = [new Meter(), new Meter()];
    const gw = new TestGateway({}, ({ atMs, record, type }) => sent.put(atMs, record.length, type === 'islandEnter' ? record.length : 0));
    gw.at(1000);
    gw.session.messages([{ type: 'rates', rates: { ...PHONE_RATES, budget } }]);
    let now = 1000;
    for (; now < 20_000; now += 500) gw.at(now);
    for (const island of [1, 2, 3]) {
      const { enter, steps } = flyBreakup(s, 4, island, 12, island, { beside: island + 10 });
      gw.at(now);
      gw.push(enter);
      for (const { ops, key, delta } of steps) {
        now += 1000 / 60;
        gw.at(now);
        offered.put(now, TOWN);
        gw.session.budget.offer(new Uint8Array(TOWN).fill(DOCUMENT), 3, null, now);
        for (const m of [...ops, key, delta]) {
          if (m === null) continue;
          offered.put(now, sizeOf(m));
          gw.push(m);
        }
      }
    }
    console.log(`the worst ten seconds: ${(offered.worst(SPAN_S) / 1000).toFixed(1)} kB/s to be told, ${(sent.worst(SPAN_S) / 1000).toFixed(1)} told`);
    expect(offered.worst(SPAN_S)).toBeGreaterThan(budget);
    expect(sent.worst(SPAN_S)).toBeLessThan(budget);
  });
});

describe('whoever has lost their ship beside a friend', () => {
  const ORBIT = { bodyId: 'earth', periapsisAltitude: 400e3, apoapsisAltitude: 400e3, inclinationDeg: 20, lanDeg: 0, argPeDeg: 0 };

  async function two(): Promise<{ world: World<ShardRig>; page: Page; who: string; friend: Page; friendIs: string }> {
    const { world, page, who } = await begin();
    const friend = new Page(world, page.service);
    return { world, page, who, friend, friendIs: await friend.signs('crane-2') };
  }

  /** Two ships on one orbit, a little over a hundred metres apart, each with its pilot. */
  async function sideBySide(): Promise<{ world: World<ShardRig>; page: Page; own: string; friend: Page; theirs: string }> {
    const { world, page, who, friend, friendIs } = await two();
    const { made } = await world.server.seed(
      ...[who, friendIs].map((ownerId, i) => ({ form: 'vehicles' as const, orbit: { ...ORBIT, trueAnomalyDeg: 180 + i * 0.001 }, crafts: [{ ...SHIP, ownerId, name: 'Heron' }] })),
    );
    const [own, theirs] = made.map((m) => (m.ok ? m.vesselId : expect.unreachable(m.error)));
    for (const [p, vesselId] of [[page, own!], [friend, theirs!]] as const) {
      void p.link.universe.attach(vesselId);
      await p.runs(10, () => p.net.seatState.kind === 'seated');
      p.link.fly({ vesselId, name: 'Heron' });
    }
    await page.runs(2);
    return { world, page, own: own!, friend, theirs: theirs! };
  }

  /** It is blown to pieces, and nothing of it is left. */
  function ends(w: World<ShardRig>, vesselId: string): void {
    const [islandId, { island }] = [...w.server.host.islands].find(([, h]) => h.island.member(vesselId) !== null)!;
    w.server.u.effect({ kind: 'islandInput', islandId, input: { kind: 'destruct', vesselId, tick: island.tick, accountId: '', seq: 0 } });
  }

  const seen = (page: Page, vesselId: string) => page.last!.vessels.find((v) => v.id === vesselId && v.parts.length > 0);
  /** Time passes, and it is in every picture. */
  async function keepsInSight(page: Page, vesselId: string, seconds: number): Promise<void> {
    for (let t = 0; t < seconds; t += STEP) {
      await page.runs(STEP);
      expect(seen(page, vesselId), `${t.toFixed(2)} s`).toBeDefined();
    }
  }

  it('sees the friend\'s ship all the time it coasts, when nothing is sent of it for seconds, and what it does after that', async () => {
    const { world, page, own, friend, theirs } = await sideBySide();
    ends(world, own);
    await keepsInSight(page, theirs, 20);
    expect(page.net.seatState).toEqual({ kind: 'gone', vesselId: own });
    const whole = seen(page, theirs)!.parts.length;
    friend.net.commands.stage();
    await keepsInSight(page, theirs, 2);
    expect(seen(page, theirs)!.parts.length).toBe(flown(world, theirs)!.parts.length);
    expect(seen(page, theirs)!.parts.length).toBeLessThan(whole);
  });

  it('sees the friend\'s car all the time it stands, and how it drives off', async () => {
    const { world, page, friend } = await two();
    await takesTheWheel(friend, await afoot(friend));
    const theirs = friend.last!.activeVesselId!;
    // (Out of the way to the next one.)
    friend.net.setHands(road(world.defs, 1));
    await friend.runs(4);
    friend.net.setHands(road(world.defs, 0));
    await friend.runs(6);
    await takesTheWheel(page, await afoot(page), carOf(page, 1));
    ends(world, page.last!.activeVesselId!);
    await keepsInSight(page, theirs, 20);
    expect(page.net.seatState.kind).toBe('gone');
    const place = (p: Page): Vec3 => {
      const body = p.last!.bodies.find((b) => b.id === world.defs.sites['yard']!.bodyId)!;
      return quat.rotateInv(body.qFixedToRoot, v3.sub(seen(p, theirs)!.rRoot, body.rRoot));
    };
    const stood = place(page);
    friend.net.setHands(road(world.defs, 1));
    await keepsInSight(page, theirs, 3);
    expect(v3.dist(place(page), stood)).toBeGreaterThan(3);
    expect(v3.dist(place(page), place(friend))).toBeLessThan(1);
  });

  it.each([40, 90])('and was away for %i s meanwhile: sees the friend where they are now, from the first picture on', async (away) => {
    const { world, page, own, theirs } = await sideBySide();
    page.puts(true);
    await page.runs(3);
    ends(world, own);
    await page.runs(away);
    page.puts(false);
    await page.runs(10, () => page.online);
    await keepsInSight(page, theirs, 5);
    expect(page.net.seatState).toEqual({ kind: 'gone', vesselId: own });
    expect(Math.abs(world.server.u.liveTick() / TICKS_PER_SECOND - page.last!.simUt)).toBeLessThan(0.5);
  });

  it('and has the friend out of the picture by a mistake about the island: has them back as soon as anything is heard of them', async () => {
    const { world, page, own, friend, theirs } = await sideBySide();
    ends(world, own);
    await keepsInSight(page, theirs, 1);
    page.net.replica.closed();
    await page.runs(3);
    expect(seen(page, theirs)).toBeUndefined();
    friend.net.commands.stage();
    await page.runs(1);
    await keepsInSight(page, theirs, 3);
  });
});

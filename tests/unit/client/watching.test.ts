/** WHAT SOMEBODY SEES WHO ONLY LOOKS ON, on the product's shard behind its gateway: what the page asks to see is what it shows, whatever the line does and whatever becomes of the ship. */
import { describe, expect, it } from 'vitest';
import { NetSession, WATCH_RATES } from '@/client/net';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { SimSnapshot } from '@/core/contracts/sim';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { makeShardRig, type ShardRig } from '../../net/client/harness/shard';
import { Bot, library, profileOf, World } from '../../net/client/harness/world';
import { KESTREL, STILL } from './meetScene';

const HOME = 'earth';
const ALTITUDE = 400_000;

/** Ann's ships on one orbit, `gap` metres from each to the next. */
async function fleet(n: number, gap: number): Promise<{ world: World<ShardRig>; ships: string[] }> {
  const defs = await library();
  const world = await World.on({ scenario: 'qa-leo', defs }, makeShardRig);
  await world.server.start();
  world.server.u.account('ann');
  const { made } = await world.server.seed(
    ...Array.from({ length: n }, (_, i) => ({
      form: 'vehicles' as const,
      orbit: { bodyId: HOME, periapsisAltitude: ALTITUDE, apoapsisAltitude: ALTITUDE, inclinationDeg: 28.5, lanDeg: 0, argPeDeg: 0, trueAnomalyDeg: (i * gap) / (defs.bodies[HOME]!.radius + ALTITUDE) / DEG },
      crafts: [{ vehicleId: KESTREL.vehicleId, stagesAlreadyFired: KESTREL.stagesAlreadyFired, ownerId: 'ann' }],
    })),
  );
  return { world, ships: made.map((m) => (m.ok ? m.craftIds[0]! : expect.fail(m.error))) };
}

/** Eve's page, which only looks. `shown`: whether anybody has it before them when it is opened. */
function onlooker(world: World<ShardRig>, shown = true): Bot {
  world.botOptions = () => ({ rates: WATCH_RATES });
  const bot = new Bot(world, 'eve', profileOf('rtt50', 9), 5);
  world.botOptions = () => ({});
  bot.hidden = !shown;
  if (!shown) bot.session.away(true);
  world.bots.push(bot);
  bot.line.start();
  return bot;
}

const drawn = (page: Bot): string[] => page.last!.vessels.map((v) => v.id).sort();
/** The camera beside a place about the body, on the clock that is shown. */
const beside = (page: Bot, p: Vec3): Parameters<NetSession['look']>[0] => ({ mode: 'free', clock: page.last!.time.clockId!, frame: { kind: 'orbit', body: HOME }, pos: [p.x, p.y, p.z], vel: [0, 0, 0] });
/** Metres from the eye to a vessel, in one picture. */
const toEye = (s: SimSnapshot, id: string): number => v3.dist(s.viewer!.eyeRoot.p, s.vessels.find((v) => v.id === id)!.rRoot);

describe('a page that only looks on', () => {
  it('shows the last of many ships that are stepped through quickly', async () => {
    const { world, ships } = await fleet(8, 4_000_000);
    const page = onlooker(world);
    page.session.look({ mode: 'follow', craft: ships[0]! });
    await world.run(4);
    expect(page.last!.followedVesselId).toBe(ships[0]);
    for (const craft of ships.slice(1)) {
      page.session.look({ mode: 'follow', craft });
      await world.run(0.03);
    }
    await world.run(3);
    expect(page.last!.followedVesselId).toBe(ships.at(-1));
    expect(drawn(page)).toEqual([ships.at(-1)]);
  }, 60_000);

  it('shows what is where the camera came to rest, though the line stood while it moved', async () => {
    const { world, ships } = await fleet(2, 4_000_000);
    const page = onlooker(world);
    const placeOf = async (craft: string): Promise<Vec3> => {
      page.session.look({ mode: 'follow', craft });
      await world.run(4);
      return page.last!.vessels.find((v) => v.id === craft)!.r;
    };
    const there = await placeOf(ships[1]!);
    const here = await placeOf(ships[0]!);
    // Every word of the page waits, and arrives in one moment.
    page.link.at(-1)!.stall('up', 2000);
    for (let i = 1; i <= 150; i++) {
      page.session.look(beside(page, v3.lerp(here, there, i / 150)));
      await world.run(1 / 60);
    }
    await world.run(4);
    // (Not so long that the line was given up: a new one is told everything anew.)
    expect(world.server.gateway!.stats.accepted).toBe(1);
    expect(drawn(page)).toEqual([ships[1]]);
  }, 60_000);

  it('goes on showing what is about a ship that is no more, and shows it again when the page comes back', async () => {
    const { world, ships } = await fleet(2, 500);
    const [lost, other] = ships as [string, string];
    const owner = world.addBot('ann', profileOf('rtt50', 3));
    const page = onlooker(world);
    page.session.look({ mode: 'follow', craft: lost });
    await world.run(4);
    expect(drawn(page)).toEqual([lost, other].sort());
    let without = 0;
    let furthest = 0;
    page.onFrame = (s) => {
      if (!s.vessels.some((v) => v.id === other)) without++;
      else furthest = Math.max(furthest, toEye(s, other));
    };
    void owner.session.universe.abandon(lost);
    await world.run(20);
    // The eye goes on beside the one that is left: they were on one orbit.
    expect({ drawn: drawn(page), without }).toEqual({ drawn: [other], without: 0 });
    expect(furthest).toBeLessThan(700);
    expect(page.last!.viewer!.mode).toBe('follow');
    expect(page.last!.followedVesselId).toBeNull();

    page.onFrame = null;
    page.hidden = true;
    page.session.away(true);
    await world.run(30);
    page.hidden = false;
    page.session.away(false);
    await world.run(4);
    expect(drawn(page)).toEqual([other]);
    expect(toEye(page.last!, other)).toBeLessThan(700);
  }, 60_000);

  it('comes home in time with the ship it follows, and sees it fly on there', async () => {
    const { world, ships } = await fleet(1, 0);
    const { server } = world;
    const ship = ships[0]!;
    const pilot = world.addBot('ann', profileOf('rtt50', 3));
    await world.seat(pilot, ship);
    const page = onlooker(world);
    page.session.look({ mode: 'follow', craft: ship });
    await world.run(3);
    const ahead = (): number => (page.last!.time.myTick - server.u.liveTick()) / TICKS_PER_SECOND;
    pilot.session.commands.jump!({ tick: server.u.liveTick() + 30 * 3600 * TICKS_PER_SECOND });
    await world.run(3);
    expect(ahead()).toBeGreaterThan(29 * 3600);
    expect(drawn(page)).toEqual([ship]);

    pilot.session.commands.home!();
    await world.run(1);
    expect(server.u.pilots.get('ann')!.clockId).toBe(server.u.live.id);
    expect(Math.abs(ahead())).toBeLessThan(1);
    let judged = 0;
    let furthest = 0;
    page.onFrame = (s) => {
      const truth = server.poses.get(`${ship}@${s.time.myTick}`);
      const v = s.vessels.find((x) => x.id === ship)!;
      if (!truth) return;
      judged++;
      furthest = Math.max(furthest, v3.dist(truth.r, v3.addScaled(v.r, v.v, s.simUt - s.ut)));
    };
    pilot.pilot = () => ({ ...STILL, throttle: 1 });
    await world.run(4);
    expect(judged).toBeGreaterThan(100);
    expect(furthest).toBeLessThan(1);
  }, 60_000);

  it('may be opened while the game still loads: what is near is there with its first picture, and again after a visit to the menu', async () => {
    const { world, ships } = await fleet(2, 500);
    const page = onlooker(world);
    // (The link alone, as the menu has it.)
    const leave = (): void => {
      NetSession.prototype.dispose.call(page.session);
      world.bots.length = 0;
    };
    leave();
    page.line.viewing.look({ mode: 'follow', craft: ships[0]! });
    for (let visit = 0; visit < 2; visit++) {
      await world.run(4);
      Object.assign(page, { session: new NetSession({ link: page.line, defs: world.defs, terrain: world.clientTerrain() }) });
      world.bots.push(page);
      await world.run(1);
      expect(page.last!.followedVesselId).toBe(ships[0]);
      expect(drawn(page)).toEqual([...ships].sort());
      leave();
    }
    expect(world.server.gateway!.stats.accepted).toBe(1);
  }, 60_000);

  it('is on no line while nobody has it before them, also when it was opened so', async () => {
    const { world, ships } = await fleet(1, 0);
    const page = onlooker(world, false);
    page.session.look({ mode: 'follow', craft: ships[0]! });
    await world.run(60);
    expect(world.server.gateway!.stats.accepted).toBe(0);
    page.hidden = false;
    page.session.away(false);
    await world.run(4);
    expect(world.server.gateway!.stats.accepted).toBe(1);
    expect(page.last!.followedVesselId).toBe(ships[0]);
  }, 60_000);

  it('says that the picture stands when the line is lost, and speaks of no controls to somebody who has none', async () => {
    const { world, ships } = await fleet(1, 0);
    const page = onlooker(world);
    page.session.look({ mode: 'follow', craft: ships[0]! });
    await world.run(4);
    page.socket.disconnect();
    await world.run(0.1);
    const { state, reason } = page.session.stores.link.get();
    expect(state).toBe('reconnecting');
    expect(reason).toMatch(/^The picture is held where everything was last seen/);
    expect(reason).not.toContain('controls');
    await world.run(4);
    expect(page.session.stores.link.get().state).toBe('online');
    expect(drawn(page)).toEqual([ships[0]]);
  }, 60_000);
});

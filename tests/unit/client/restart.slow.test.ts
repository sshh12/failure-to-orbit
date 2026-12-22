/**
 * THE SERVER IS STARTED AGAIN UNDER PILOTS IN FLIGHT, killed or redeployed, and a link that goes while the server runs on: the
 * picture holds, the flight goes on from the server's state at once, and no ship is harmed. The product's shard and gateway in
 * process, sessions behind 150 ms, the page's own autopilot.
 */
import { describe, expect, it } from 'vitest';
import { createFlightSwitch, type FlightSwitch } from '@/app/flightSwitch';
import type { DefLibrary, ScenarioDef } from '@/core/contracts/defs';
import { FlightLossWatch } from '@/pilot/flightLoss';
import { OrbitAutopilot } from '@/pilot/orbitAutopilot';
import { analyzeVehicle } from '@/sim/vessel/analyze';
import { makeShardRig, type ShardRig } from '../../net/client/harness/shard';
import { library, profileOf, World, type Bot } from '../../net/client/harness/world';

const LAUNCH = 'fleet-azimuth-pathfinder';
/** Dynamic pressure times angle of attack this rocket stands with room to spare, Pa rad: a climb without an outage keeps under a kilopascal. */
const SAFE_LOAD = 5000;

interface Pilot {
  bot: Bot;
  vesselId: string;
  sim: FlightSwitch;
  autopilot: OrbitAutopilot;
  watch: FlightLossWatch;
  /** The worst load on the server's craft since the last look, Pa rad; the longest the picture stood with the link up, s. */
  load: number;
  stood: number;
}

/** `names` on pads side by side, their ships flown by the autopilot. */
async function climb(...names: string[]): Promise<{ world: World<ShardRig>; pilots: Pilot[] }> {
  const defs = await library();
  const base = defs.scenarios[LAUNCH]!;
  const pads = defs.sites[base.site]!.pads;
  const wide = pads.filter((p) => p.class === pads.find((q) => q.id === base.pad)!.class);
  const scenarios: Record<string, ScenarioDef> = { ...defs.scenarios };
  names.forEach((name, i) => (scenarios[`climb-${name}`] = { ...base, id: `climb-${name}`, milestones: [], pad: wide[i]!.id }));
  const lib: DefLibrary = { ...defs, scenarios };
  const world = await World.on({ scenario: `climb-${names[0]!}`, defs: lib }, makeShardRig);
  await world.server.start();
  const crafts: string[] = [];
  for (const name of names) crafts.push((await world.server.addScenarioCraft(`climb-${name}`, name, { seated: false })).vesselId);
  const pilots: Pilot[] = [];
  for (const [i, name] of names.entries()) {
    const bot = world.addBot(name, profileOf('rtt150', 3 + i));
    await world.seat(bot, crafts[i]!);
    const sim = createFlightSwitch(bot.session);
    const p: Pilot = { bot, vesselId: crafts[i]!, sim, autopilot: new OrbitAutopilot(sim, () => undefined), watch: new FlightLossWatch(), load: 0, stood: 0 };
    expect(p.autopilot.engage(analyzeVehicle(lib, lib.vehicles[base.vehicle]!))).toBeNull();
    look(world, p);
    pilots.push(p);
  }
  return { world, pilots };
}

function look(world: World<ShardRig>, p: Pilot): void {
  let tick = -1;
  let since = 0;
  p.bot.pilot = () => {
    p.autopilot.tick();
    return null;
  };
  p.bot.onFrame = (s) => {
    const online = p.bot.session.stores.link.get().state === 'online';
    p.watch.update(s, !online);
    const now = world.scheduler.now();
    if (p.bot.session.replica.tick !== tick || !online) {
      tick = p.bot.session.replica.tick;
      since = now;
    } else p.stood = Math.max(p.stood, (now - since) / 1000);
    const aero = craftOf(world, p)?.aero;
    if (aero) p.load = Math.max(p.load, aero.q * aero.aoa);
  };
}

const craftOf = (world: World<ShardRig>, p: Pilot) => world.server.host.islandOfMember(p.vesselId)?.island.member(p.vesselId)?.vessel ?? null;
const clear = (pilots: Pilot[]): void => {
  for (const p of pilots) p.load = p.stood = 0;
};

/** How far the picture went on while the link was down, s. */
async function outage(world: World<ShardRig>, pilots: Pilot[], seconds: number): Promise<number[]> {
  const from = pilots.map((p) => p.bot.session.replica.tick);
  await world.run(seconds);
  return pilots.map((p, i) => (p.bot.session.replica.tick - from[i]!) / 120);
}

/** `seconds` after the link is back: the ships fly, whole, on the live clock, and the picture did not stand for long. */
async function flown(world: World<ShardRig>, pilots: Pilot[], seconds: number, what: string): Promise<void> {
  clear(pilots);
  await world.run(seconds);
  for (const p of pilots) {
    const s = p.sim.peek();
    const line = `${what}: ${p.bot.accountId} stood ${p.stood.toFixed(2)} s, worst load ${p.load.toFixed(0)} Pa rad, ${(s.readouts.altitudeAsl / 1000).toFixed(1)} km, ${s.readouts.speedSurface.toFixed(0)} m/s, ${JSON.stringify(p.watch.damage ?? p.watch.loss)}`;
    console.log(line);
    expect(craftOf(world, p), line).not.toBeNull();
    expect(p.watch.damage ?? p.watch.loss, line).toBeNull();
    expect(p.autopilot.engaged, line).toBe(true);
    expect(p.load, line).toBeLessThan(SAFE_LOAD);
    expect(p.stood, line).toBeLessThan(2);
    // Neither is moved in time against the other: both are at the live clock.
    expect(s.time, line).toMatchObject({ clockId: 'live', relation: 'live', rate: 1 });
    expect(Math.abs(s.time.offset), line).toBeLessThan(60);
  }
}

describe('the server is started again under pilots in the climb', () => {
  it('two pilots side by side, the process killed as they pitch over, at the greatest dynamic pressure, at the stage separation and in the upper stage\'s burn: the pictures hold and both flights go on, whole, within two seconds, however long it was away', async () => {
    const { world, pilots } = await climb('ann', 'bob');
    for (const [flying, away, what] of [
      [28, 30, 'pitching over'],
      [35, 13, 'the greatest dynamic pressure'],
      [73, 2, 'the separation'],
      [60, 100, "the upper stage's burn"],
    ] as const) {
      await world.run(flying);
      world.server.kill();
      for (const ran of await outage(world, pilots, away)) expect(ran, what).toBeLessThan(1.8);
      const before = pilots.map((p) => p.sim.peek().readouts.met);
      await world.server.revive();
      await flown(world, pilots, 15, `${what}, ${away} s away`);
      // The mission clock did not count the outage.
      pilots.forEach((p, i) => expect(Math.abs(p.sim.peek().readouts.met - before[i]! - 15), what).toBeLessThan(6));
    }
    for (const p of pilots) p.bot.session.dispose();
  }, 900_000);

  it('a planned redeploy of a newer build: the picture stops with the server\'s goodbye, and the page\'s next session flies the ship on under the same autopilot', async () => {
    const { world, pilots } = await climb('ann');
    const p = pilots[0]!;
    await world.run(70);
    const met = p.sim.peek().readouts.met;
    await world.server.drain();
    expect((await outage(world, pilots, 20))[0]).toBeLessThan(0.3);
    world.server.build = 'build-next';
    await world.server.revive(true);
    await world.run(5, () => p.bot.session.stores.link.get().state === 'incompatible');
    p.bot.pilot = null;
    p.bot.onFrame = null;
    const next = world.addBot('ann', profileOf('rtt150', 9));
    await world.seat(next, p.vesselId);
    p.sim.use(next.session);
    p.bot = next;
    look(world, p);
    await flown(world, pilots, 40, 'a newer build');
    // Her own mission time goes on, though the page's session never saw her lift off.
    expect(Math.abs(p.sim.peek().readouts.met - met - 40)).toBeLessThan(6);
    next.session.dispose();
  }, 300_000);

  it('the link goes while the server runs on: the ship flies steady without her pilot, and he finds her whole where she is', async () => {
    const { world, pilots } = await climb('ann');
    for (const [flying, away, what] of [
      [28, 30, 'pitching over'],
      [10, 100, 'the greatest dynamic pressure'],
    ] as const) {
      await world.run(flying);
      clear(pilots);
      world.server.reachable = false;
      pilots[0]!.bot.socket.disconnect();
      const met = pilots[0]!.sim.peek().readouts.met;
      expect((await outage(world, pilots, away))[0], what).toBeLessThan(1.8);
      expect(pilots[0]!.load, what).toBeLessThan(SAFE_LOAD);
      world.server.reachable = true;
      await flown(world, pilots, 15, `${what}, ${away} s without a link`);
      // She was flown on meanwhile.
      expect(pilots[0]!.sim.peek().readouts.met - met, what).toBeGreaterThan(away + 10);
    }
    pilots[0]!.bot.session.dispose();
  }, 300_000);

  it('by hand, with the stick over as the process dies: the ship goes on without the turn', async () => {
    const { world, pilots } = await climb('ann');
    const p = pilots[0]!;
    await world.run(60);
    let stick = 0.4;
    p.bot.pilot = () => ({ pitch: stick, yaw: 0, roll: 0, translate: { x: 0, y: 0, z: 0 }, throttle: 1 });
    await world.run(0.4);
    world.server.kill();
    await outage(world, pilots, 13);
    stick = 0;
    await world.server.revive();
    clear(pilots);
    await world.run(20);
    const line = `by hand: stood ${p.stood.toFixed(2)} s, worst load ${p.load.toFixed(0)} Pa rad`;
    console.log(line);
    expect(p.watch.damage ?? p.watch.loss, line).toBeNull();
    expect(p.load, line).toBeLessThan(2 * SAFE_LOAD);
    expect(p.stood, line).toBeLessThan(2);
    p.bot.session.dispose();
  }, 300_000);

  it('a pilot who does not come back is waited for, the others are told so and for how long, and then they fly on', async () => {
    const { world, pilots } = await climb('ann', 'bob');
    await world.run(40);
    world.server.kill();
    await outage(world, pilots, 10);
    pilots[1]!.bot.session.dispose();
    await world.server.revive();
    const ann = pilots[0]!.bot.session;
    const said: number[] = [];
    let silent = 0;
    pilots[0]!.stood = 0;
    await world.run(world.rules.time.resumeWindow + 3, () => {
      const t = ann.peek().time;
      if (ann.stores.link.get().state !== 'online') return false;
      if (t.rate === 0) said.push(Number(/Waiting for the other pilots: (\d+) s at most/.exec(t.limitedBy?.text ?? '')?.[1] ?? Number.NaN));
      else if (pilots[0]!.stood > 2 && said.length === 0) silent++;
      return false;
    });
    expect(silent).toBe(0);
    expect(said.length).toBeGreaterThan(0);
    expect(said.every((s) => s >= 1 && s <= world.rules.time.resumeWindow), `${said.slice(0, 5).join()}`).toBe(true);
    expect(said.at(-1)).toBeLessThan(said[0]!);
    clear([pilots[0]!]);
    await world.run(5);
    expect(ann.peek().time.rate).toBe(1);
    expect(pilots[0]!.stood).toBeLessThan(1);
    ann.dispose();
  }, 300_000);
});

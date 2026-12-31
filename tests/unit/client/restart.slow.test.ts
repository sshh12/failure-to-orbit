/**
 * THE SERVER IS STARTED AGAIN UNDER PILOTS IN FLIGHT, killed or redeployed, and a link that goes while the server runs on: the
 * picture holds, the flight goes on from the server's state at once, and no ship is harmed. The product's shard and gateway in
 * process, sessions behind 150 ms, the page's own autopilot.
 */
import { describe, expect, it } from 'vitest';
import { createFlightSwitch, type FlightSwitch } from '@/app/flightSwitch';
import type { ControlInputs } from '@/core/contracts/controls';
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

/** Two pads a kilometre apart: ships that stand there are in one island. */
const NEIGHBOURS = { site: 'madrakah', pads: ['lc-11', 'lc-12'] };

/** `names` on pads side by side (each in an island of its own, or at `NEIGHBOURS`), their ships flown by the autopilot. */
async function climb(names: string[], at: typeof NEIGHBOURS | null = null): Promise<{ world: World<ShardRig>; pilots: Pilot[] }> {
  const defs = await library();
  const base = defs.scenarios[LAUNCH]!;
  const pads = defs.sites[base.site]!.pads;
  const wide = at?.pads ?? pads.filter((p) => p.class === pads.find((q) => q.id === base.pad)!.class).map((p) => p.id);
  const scenarios: Record<string, ScenarioDef> = { ...defs.scenarios };
  names.forEach((name, i) => (scenarios[`climb-${name}`] = { ...base, id: `climb-${name}`, milestones: [], site: at?.site ?? base.site, pad: wide[i]! }));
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
    const p: Pilot = { bot, vesselId: crafts[i]!, sim, autopilot: new OrbitAutopilot(sim, () => undefined), watch: new FlightLossWatch(lib.bodies), load: 0, stood: 0 };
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

/** The page loads anew: the pilot's next session takes the ship up under the same autopilot. */
async function reload(world: World<ShardRig>, p: Pilot, seed: number): Promise<void> {
  p.bot.pilot = p.bot.onFrame = null;
  p.bot.session.dispose();
  const next = world.addBot(p.bot.accountId, profileOf('rtt150', seed));
  await world.seat(next, p.vesselId);
  p.sim.use(next.session);
  p.bot = next;
  look(world, p);
}

/** One ship of a scenario, flown by hand. */
async function byHand(scenario: string): Promise<{ world: World<ShardRig>; p: Pilot }> {
  const defs = await library();
  const lib: DefLibrary = { ...defs, scenarios: { ...defs.scenarios, hand: { ...defs.scenarios[scenario]!, id: 'hand', milestones: [] } } };
  const world = await World.on({ scenario: 'hand', defs: lib }, makeShardRig);
  await world.server.start();
  const { vesselId } = await world.server.addScenarioCraft('hand', 'ann', { seated: false });
  const bot = world.addBot('ann', profileOf('rtt150', 3));
  await world.seat(bot, vesselId);
  const sim = createFlightSwitch(bot.session);
  const p: Pilot = { bot, vesselId, sim, autopilot: new OrbitAutopilot(sim, () => undefined), watch: new FlightLossWatch(lib.bodies), load: 0, stood: 0 };
  look(world, p);
  return { world, p };
}

/** The link goes for `seconds` while the server runs on. */
async function unlinked(world: World<ShardRig>, p: Pilot, seconds: number): Promise<void> {
  world.server.reachable = false;
  p.bot.socket.disconnect();
  await world.run(seconds);
  world.server.reachable = true;
}

const levers = (throttle: number, pitch = 0): ControlInputs => ({ pitch, yaw: 0, roll: 0, translate: { x: 0, y: 0, z: 0 }, throttle });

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
    const { world, pilots } = await climb(['ann', 'bob']);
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
    const { world, pilots } = await climb(['ann']);
    const p = pilots[0]!;
    await world.run(70);
    const met = p.sim.peek().readouts.met;
    await world.server.drain();
    expect((await outage(world, pilots, 20))[0]).toBeLessThan(0.3);
    world.server.build = 'build-next';
    await world.server.revive(true);
    await world.run(5, () => p.bot.session.stores.link.get().state === 'incompatible');
    await reload(world, p, 9);
    await flown(world, pilots, 40, 'a newer build');
    // Her own mission time goes on, though the page's session never saw her lift off.
    expect(Math.abs(p.sim.peek().readouts.met - met - 40)).toBeLessThan(6);
    p.bot.session.dispose();
  }, 300_000);

  it('the link goes while the server runs on: the ship flies steady without her pilot, and he finds her whole where she is', async () => {
    const { world, pilots } = await climb(['ann']);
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
    const { world, pilots } = await climb(['ann']);
    const p = pilots[0]!;
    await world.run(60);
    let stick = 0.4;
    p.bot.pilot = () => levers(1, stick);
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
    const { world, pilots } = await climb(['ann', 'bob']);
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

  it('what a pilot orders while the flights wait for another is not refused: a ship on her pad lifts off when the wait is over', async () => {
    const { world, pilots } = await climb(['ann', 'bob']);
    const [ann, bob] = pilots as [Pilot, Pilot];
    ann.bot.pilot = () => levers(1);
    await world.run(20);
    const pad = ann.sim.peek().readouts.altitudeAsl;
    world.server.kill();
    await outage(world, pilots, 10);
    bob.bot.session.dispose();
    await world.server.revive();
    await world.run(world.rules.time.resumeWindow, () => ann.sim.peek().time.limitedBy !== null && ann.bot.session.stores.link.get().state === 'online');
    expect(ann.sim.peek().time.rate).toBe(0);
    const refusals: string[] = [];
    const onFrame = ann.bot.onFrame!;
    ann.bot.onFrame = (s, ...rest) => {
      for (const e of s.events) if (e.type === 'commandResult' && !e.ok) refusals.push(e.reason ?? '');
      onFrame(s, ...rest);
    };
    expect(ann.sim.commands.setRcsEnabled(true)).toMatchObject({ ok: true });
    expect(ann.sim.commands.stage()).toMatchObject({ ok: true });
    await world.run(world.rules.time.resumeWindow + 10);
    expect(refusals).toEqual([]);
    const craft = craftOf(world, ann)!;
    expect(craft.rcsEnabled).toBe(true);
    expect(ann.sim.peek().readouts.altitudeAsl - pad).toBeGreaterThan(20);
    ann.bot.session.dispose();
  }, 300_000);

  it('two ships in one island, one pilot not back in time: the other flies on when the window is over, on the live clock, and the ship without a pilot flies on beside him', async () => {
    const { world, pilots } = await climb(['ann', 'bob'], NEIGHBOURS);
    await world.run(40);
    const islandOf = (p: Pilot): string => world.server.host.islandOfMember(p.vesselId)!.id;
    expect(islandOf(pilots[0]!)).toBe(islandOf(pilots[1]!));
    world.server.kill();
    await outage(world, pilots, 13);
    pilots[1]!.bot.session.dispose();
    await world.server.revive();
    await world.run(world.rules.time.resumeWindow + 1);
    await flown(world, [pilots[0]!], 60, 'the other pilot stayed away');
    expect(world.server.u.pilot('bob')).toMatchObject({ connected: false, clockId: 'live' });
    expect(craftOf(world, pilots[1]!)!.parts.length).toBe(craftOf(world, pilots[0]!)!.parts.length);
    pilots[0]!.bot.session.dispose();
  }, 300_000);

  it('a newer build, one page back after 15 s and the other after 26 s: both ships fly on from the same moment, at the same time', async () => {
    const { world, pilots } = await climb(['ann', 'bob'], NEIGHBOURS);
    await world.run(40);
    await world.server.drain();
    await world.run(5);
    world.server.build = 'build-next';
    await world.server.revive(true);
    await world.run(15);
    await reload(world, pilots[0]!, 9);
    expect(pilots[0]!.sim.peek().time.limitedBy?.text).toMatch(/^Waiting for the other pilots: \d+ s at most$/);
    await world.run(11);
    await reload(world, pilots[1]!, 10);
    await flown(world, pilots, 20, 'a newer build, one page late');
    for (const p of pilots) p.bot.session.dispose();
  }, 300_000);
});

describe('the link goes under a pilot who flies by hand', () => {
  it.each(['retrograde', 'stability'] as const)('in the climb with the SAS off, last set to %s, for two seconds: the ship is held where it points, and the pilot is told that the SAS is on', async (mode) => {
    const { world, p } = await byHand(LAUNCH);
    let launched = false;
    p.bot.pilot = (s, commands) => {
      if (!launched && s.readouts.throttle > 0.9) {
        launched = true;
        commands.stage();
      }
      return levers(1);
    };
    await world.run(45);
    p.bot.session.commands.setSasMode(mode);
    p.bot.session.commands.setSasEnabled(false);
    await world.run(1);
    const parts = craftOf(world, p)!.parts.length;
    p.load = 0;
    await unlinked(world, p, 2);
    await world.run(15);
    expect(p.watch.damage ?? p.watch.loss).toBeNull();
    expect(craftOf(world, p)!.parts.length).toBe(parts);
    expect(p.load).toBeLessThan(SAFE_LOAD);
    expect(p.sim.peek().readouts).toMatchObject({ sasEnabled: true, sasMode: 'stability' });
    expect(p.bot.session.stores.feed.get().map((e) => e.text).filter((t) => t.includes('SAS'))).toEqual(['The SAS was switched on to hold your craft steady while the connection was lost.']);
    p.bot.session.dispose();
  }, 300_000);

  it('in a deorbit burn, for 100 s: the engines stop soon after, and the ship still comes down where a pilot can bring it home', async () => {
    const { world, p } = await byHand('fleet-kestrel-entry');
    let frame = 0;
    p.bot.pilot = (_s, commands) => {
      if (frame++ === 0) commands.setSasEnabled(true);
      if (frame === 30) commands.setSasMode('retrograde');
      return levers(0);
    };
    await world.run(60);
    p.bot.pilot = () => levers(1);
    const periapsis = (): number => p.sim.peek().readouts.periapsisAltitude / 1000;
    const from = periapsis();
    const t0 = world.scheduler.now();
    await world.run(300, () => periapsis() < 60);
    const perSecond = ((from - periapsis()) * 1000) / (world.scheduler.now() - t0);
    const at = periapsis();
    p.bot.pilot = () => levers(0);
    await unlinked(world, p, 100);
    await world.run(5);
    const line = `periapsis ${from.toFixed(0)} km, ${at.toFixed(0)} km when the link went, ${periapsis().toFixed(0)} km after it; ${perSecond.toFixed(1)} km a second of burn`;
    console.log(line);
    const { lossTimeout, engineCheck } = world.rules.disconnect;
    expect(craftOf(world, p)!.appliedControls.throttle).toBe(0);
    expect((at - periapsis()) / perSecond, line).toBeLessThan(lossTimeout + engineCheck + 2);
    p.bot.session.dispose();
  }, 300_000);
});

describe('the link goes for 100 s in the upper stage\'s burn', () => {
  it.each([200, 250])('at T+%i s: the autopilot takes the ship up where it is and brings it to orbit whole', async (at) => {
    const { world, pilots } = await climb(['ann']);
    const p = pilots[0]!;
    await world.run(at);
    await unlinked(world, p, 100);
    await world.run(600, () => !p.autopilot.engaged);
    const { periapsisAltitude, apoapsisAltitude } = p.sim.peek().readouts;
    const line = `T+${at}: periapsis ${(periapsisAltitude / 1000).toFixed(0)} km, apoapsis ${(apoapsisAltitude / 1000).toFixed(0)} km, ${JSON.stringify(p.watch.damage ?? p.watch.loss)}`;
    console.log(line);
    expect(p.watch.damage ?? p.watch.loss, line).toBeNull();
    expect(periapsisAltitude, line).toBeGreaterThan(150_000);
    expect(apoapsisAltitude, line).toBeLessThan(400_000);
    p.bot.session.dispose();
  }, 900_000);
});

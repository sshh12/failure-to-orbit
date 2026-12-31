/**
 * SOMEBODY WATCHES A MISSION on the product's shard behind its gateway, in process and on one clock the test moves: two ships that meet
 * and dock, a launch to its first staging, and one that breaks up, looked at from a page that sits in none of them. What the
 * mission does is, tick by tick, what it does with nobody watching; and a server that is watched is, when they leave, as idle as it was.
 *
 *   npm run test:net -- part=watched
 */
import { describe, expect, it } from 'vitest';
import { WATCH_RATES } from '@/client/net';
import type { DefLibrary } from '@/core/contracts/defs';
import type { SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import { DEG } from '@/core/math/scalar';
import { v3 } from '@/core/math/vec3';
import { fliesIn, toOrbit, waits } from '../../../bots/pilots';
import { KESTREL, PELICAN, STILL } from '../../unit/client/meetScene';
import { makeShardRig, type ShardRig } from '../client/harness/shard';
import { library, profileOf, World, type Bot } from '../client/harness/world';

const LAUNCH = 'fleet-solstice-kestrel';
const HOME = 'earth';
const ALTITUDE = 400_000;
/** Metres between the two that meet. */
const GAP = 30;

const orbit = (defs: DefLibrary, along: number) => ({ bodyId: HOME, periapsisAltitude: ALTITUDE, apoapsisAltitude: ALTITUDE, inclinationDeg: 28.5, lanDeg: 0, argPeDeg: 0, trueAnomalyDeg: along / (defs.bodies[HOME]!.radius + ALTITUDE) / DEG });
const partsOf = (v: VesselSnapshot): string[] => v.parts.map((p) => `${p.craftId}/${p.instanceId}`).sort();

/** Another page of `account`, which only looks. */
function watcherOf(world: World<ShardRig>, account: string): Bot {
  const was = world.botOptions;
  world.botOptions = (id) => ({ ...was(id), rates: WATCH_RATES });
  const bot = world.addBot(account, profileOf('rtt50', 9));
  world.botOptions = was;
  return bot;
}

/** What a watcher's page drew of one craft, frame by frame, beside where the server had it. */
class Seen {
  parts = 0;
  frames = 0;
  gone = 0;
  /** Frames that drew some part of any ship in two ships. */
  twice = 0;
  /** Frames the server's record had the tick of, and the largest distance between the two in one of them, m. */
  judged = 0;
  worst = 0;

  constructor(readonly craftId: string, private readonly server: ShardRig) {}

  note(s: SimSnapshot): void {
    const parts = s.vessels.flatMap(partsOf);
    if (new Set(parts).size < parts.length) this.twice++;
    const v = s.vessels.find((x) => x.crafts.some((c) => c.id === this.craftId));
    if (!v) {
      if (this.frames > 0) this.gone++;
      return;
    }
    this.frames++;
    this.parts = v.parts.length;
    const truth = this.server.poses.get(`${v.id}@${s.time.myTick}`);
    if (!truth) return;
    this.judged++;
    this.worst = Math.max(this.worst, v3.dist(truth.r, v3.addScaled(v.r, v.v, s.simUt - s.ut)));
  }
}

interface Flown {
  hashes: Map<string, string>;
  ship: string;
  watcher: Bot | null;
}

/** Bob and Cat meet in orbit and dock, and Ann launches. `watched`: by another page of Ann's, which looks at them and then at her launch. */
async function mission(defs: DefLibrary, watched: boolean, look?: (watcher: Bot, at: { launch: string; met: string }, server: ShardRig) => { docked: () => void; staged: () => void }): Promise<Flown> {
  const world = await World.on({ scenario: LAUNCH, defs }, makeShardRig);
  await world.server.start();
  for (const id of ['ann', 'bob', 'cat']) world.server.u.account(id);
  const { made } = await world.server.seed(
    ...[{ ship: KESTREL, owner: 'bob', along: 0 }, { ship: PELICAN, owner: 'cat', along: GAP }].map(({ ship, owner, along }) => ({ form: 'vehicles' as const, orbit: orbit(defs, along), crafts: [{ vehicleId: ship.vehicleId, stagesAlreadyFired: ship.stagesAlreadyFired, ownerId: owner }] })),
  );
  const [bobs, cats] = made.map((m) => (m.ok ? { vesselId: m.vesselId, craftId: m.craftIds[0]! } : expect.fail(m.error)));
  const launch = await world.server.addScenarioCraft(LAUNCH, 'ann');
  const [ann, bob, cat] = ['ann', 'bob', 'cat'].map((id, i) => world.addBot(id, profileOf('rtt50', 3 + i)));
  await world.seat(ann!, launch.vesselId);
  await world.seat(bob!, bobs!.vesselId);
  await world.seat(cat!, cats!.vesselId);

  const watcher = watched ? watcherOf(world, 'ann') : null;
  const says = watcher && look ? look(watcher, { launch: launch.vesselId, met: cats!.craftId }, world.server) : null;
  const hashes = new Map<string, string>();
  const run = async (seconds: number, until?: () => boolean): Promise<void> => {
    // (The server's record goes back half a minute.)
    for (let left = seconds; left > 0 && !until?.(); left -= 5) {
      await world.run(Math.min(5, left), until);
      for (const [key, hash] of world.server.hashes) hashes.set(key, hash);
    }
  };
  const ports = { bob: `${bobs!.craftId}/${KESTREL.nose}`, cat: `${cats!.craftId}/${PELICAN.nose}` };
  await run(2);
  const flight = fliesIn(defs, ports.bob, ports.cat);
  bob!.pilot = flight.hand;
  cat!.pilot = waits(ports.cat, ports.bob);
  await run(300, () => flight.pilot.done || flight.pilot.failure !== null);
  expect(flight.pilot.failure).toBeNull();
  expect(flight.pilot.done).toBe(true);
  await run(3);
  says?.docked();
  const climb = toOrbit(defs);
  ann!.pilot = climb.hand;
  const staged = (): boolean => ann!.events.some(({ event: e }) => e.type === 'stageFired' && e.stageIndex > 0 && e.vesselId === launch.vesselId);
  await run(400, staged);
  expect(staged()).toBe(true);
  await run(4);
  says?.staged();
  return { hashes, ship: world.server.u.pilots.get('bob')!.vesselId!, watcher };
}

describe('a mission that is watched', () => {
  it('is seen whole from one page - the two that dock, the launch, the staging - and is to the last bit the mission nobody watched', async () => {
    const defs = await library();
    let launch!: Seen;
    let met!: Seen;
    let before = 0;
    let stack = 0;
    let joined = '';
    const stages: string[] = [];
    const flown = await mission(defs, true, (watcher, at, server) => {
      launch = new Seen(at.launch, server);
      met = new Seen(at.met, server);
      const { session } = watcher;
      // Whoever looks on sits in nothing, and is where what they follow is.
      const nobody = (s: SimSnapshot, of: Seen): void => {
        expect(s.activeVesselId).toBeNull();
        if (of.frames > 0) expect(s.viewer).toMatchObject({ mode: 'follow', personId: null, station: null, person: null, offers: [] });
      };
      session.look({ mode: 'follow', craft: at.met });
      watcher.onFrame = (s) => {
        met.note(s);
        nobody(s, met);
        if (before === 0) before = met.parts;
      };
      return {
        docked: () => {
          const s = watcher.last!;
          const ship = s.vessels.find((v) => v.id === s.followedVesselId)!;
          joined = ship.id;
          expect(ship.links).toHaveLength(1);
          expect(ship.crafts.map((c) => c.ownerCallsign).sort()).toEqual(['BOB', 'CAT']);
          expect(met.parts).toBeGreaterThan(before);
          // (While the page asks what the new ship is made of, it goes on drawing what it knows.)
          expect(met.gone).toBe(0);
          session.look({ mode: 'follow', craft: at.launch });
          watcher.onFrame = (x) => {
            launch.note(x);
            nobody(x, launch);
            if (stack === 0) stack = launch.parts;
            for (const e of x.events) if (e.type === 'stageFired' && e.vesselId === at.launch) stages.push(e.label);
          };
        },
        staged: () => {
          const s = watcher.last!;
          expect(s.followedVesselId).toBe(at.launch);
          expect(s.viewer!.frame).toMatchObject({ kind: 'part', craft: at.launch });
          expect(stages.length).toBeGreaterThan(1);
          // What was dropped is seen beside what flies on, and the page draws the parts the server has.
          expect(launch.parts).toBeLessThan(stack);
          expect(launch.gone).toBe(0);
          const truth = server.host.vesselOf(at.launch)!.vessel;
          expect(partsOf(s.vessels.find((v) => v.id === at.launch)!)).toEqual(truth.parts.map((p) => `${truth.crafts[p.craft]!.craftId}/${p.instanceId}`).sort());
        },
      };
    });
    const { watcher } = flown;
    for (const seen of [met, launch]) {
      expect(seen.judged).toBeGreaterThan(0.9 * seen.frames);
      expect(seen.twice).toBe(0);
    }
    console.log(`watched: the launch in ${launch.frames} frames, ${launch.judged} of them beside the server's record, at most ${launch.worst.toFixed(3)} m from it; the two that met in ${met.frames}, ${met.judged} of them, at most ${met.worst.toFixed(3)} m`);
    expect(launch.worst).toBeLessThan(0.5);
    expect(met.worst).toBeLessThan(0.05);
    expect(joined).toBe(flown.ship);

    const alone = await mission(defs, false);
    expect(alone.ship).toBe(flown.ship);
    expect(alone.hashes.size).toBeGreaterThan(20_000);
    expect([...flown.hashes].filter(([key, hash]) => alone.hashes.get(key) !== hash)).toEqual([]);
    expect(flown.hashes.size).toBe(alone.hashes.size);
  });
});

describe('a launch that goes wrong', () => {
  it.each([
    ['low over the pad', 240, 1],
    ['in the thick of the air', 900, 2],
  ])('is seen to its end, %s: what is left of the ship stays in the picture of its pilot and of who watches for as long as there is anything of it', async (_, over, pieces) => {
    const defs = await library();
    const world = await World.on({ scenario: LAUNCH, defs }, makeShardRig);
    await world.server.start();
    world.server.u.account('ann');
    const { vesselId } = await world.server.addScenarioCraft(LAUNCH, 'ann');
    const others = new Set([...world.server.u.vessels.keys()].filter((id) => id !== vesselId));
    const ann = world.addBot('ann', profileOf('rtt50', 3));
    await world.seat(ann, vesselId);
    const watcher = watcherOf(world, 'eve');
    watcher.session.look({ mode: 'follow', craft: vesselId });
    await world.run(3);
    expect(watcher.last!.followedVesselId).toBe(vesselId);
    // Off the pad, and over on its side.
    let frame = 0;
    ann.pilot = (_, commands) => {
      frame++;
      if (frame === 5) commands.stage();
      return { ...STILL, pitch: frame > over ? 1 : 0, throttle: 1 };
    };
    const lost = (): boolean => watcher.last!.followedVesselId === null;
    await world.run(240, lost);
    expect(lost()).toBe(true);
    let furthest = 0;
    watcher.onFrame = (s) => {
      for (const v of s.vessels) furthest = Math.max(furthest, v3.dist(v.rRoot, s.viewer!.eyeRoot.p));
    };
    // How long the server has had each piece, and how long it was missing from each picture without a break, s.
    const had = new Map<string, number>();
    const missing = { pilot: new Map<string, number>(), watcher: new Map<string, number>() };
    const longest = { pilot: 0, watcher: 0 };
    let before = world.scheduler.now();
    await world.run(8, () => {
      const passed = (world.scheduler.now() - before) / 1000;
      before = world.scheduler.now();
      const left = [...world.server.u.vessels.values()].filter((v) => !others.has(v.id) && v.status !== 'tombstone').map((v) => v.id);
      for (const id of left) had.set(id, (had.get(id) ?? 0) + passed);
      for (const [who, s] of [['pilot', ann.last], ['watcher', watcher.last]] as const) {
        for (const id of left) {
          const gone = s!.vessels.some((v) => v.id === id) ? 0 : (missing[who].get(id) ?? 0) + passed;
          missing[who].set(id, gone);
          longest[who] = Math.max(longest[who], gone);
        }
      }
      return false;
    });
    // (Some of it lasts: else nothing was looked at.)
    expect([...had.values()].filter((s) => s > 1).length).toBeGreaterThanOrEqual(pieces);
    // (The line there and the slow turn that says what came near.)
    expect(longest.watcher).toBeLessThan(1.5);
    expect(longest.pilot).toBeLessThan(1.5);
    expect(furthest).toBeLessThan(5000);
  });
});

describe('a server that is watched', () => {
  it('steps nothing for it, lets a hidden page go and takes it back when it is shown, and is as idle as before when it leaves', async () => {
    const defs = await library();
    const world = await World.on({ scenario: 'qa-leo', defs }, makeShardRig);
    const { server } = world;
    await server.start();
    server.u.account('ann');
    const { made } = await server.seed({ form: 'vehicles', orbit: orbit(defs, 0), crafts: [{ vehicleId: KESTREL.vehicleId, stagesAlreadyFired: KESTREL.stagesAlreadyFired, ownerId: 'ann', name: 'Heron' }] });
    const craft = made[0]!.ok ? made[0]!.craftIds[0]! : expect.fail('no craft');
    await world.run(5);
    const state = () => ({ idle: (server.core as unknown as { calm: boolean }).calm, islands: server.host.islands.size, clocks: server.u.clocks.size, pilots: server.u.pilots.size, accounts: server.u.accounts.size, sockets: server.gateway!.stats.sockets, watching: server.gateway!.stats.watching });
    const before = state();
    expect(before).toMatchObject({ idle: true, islands: 0, sockets: 0 });

    const page = watcherOf(world, 'ann');
    page.session.look({ mode: 'follow', craft });
    await world.run(10);
    expect(page.last).toMatchObject({ activeVesselId: null, followedVesselId: craft, viewer: { mode: 'follow' } });
    expect(page.last!.vessels.map((v) => [v.name, v.crafts.map((c) => c.ownerCallsign)])).toEqual([['Heron (seeded)', ['ann']]]);
    expect(page.session.stores.ships.get().map((x) => x.craftId)).toEqual([craft]);
    expect(state()).toEqual({ ...before, idle: false, sockets: 1, watching: 1 });

    page.hidden = true;
    page.session.away(true);
    await world.run(2);
    expect(state()).toEqual(before);
    page.hidden = false;
    page.session.away(false);
    await world.run(5);
    expect(state()).toMatchObject({ islands: 0, watching: 1 });
    expect(page.last!.followedVesselId).toBe(craft);
    expect(page.session.stores.link.get().state).toBe('online');

    // From a place beside it that moves with the camera, on the same clock.
    const at = page.last!.vessels.find((v) => v.id === craft)!;
    const clock = page.last!.time.clockId!;
    for (let i = 0; i < 60; i++) {
      page.session.look({ mode: 'free', clock, frame: { kind: 'orbit', body: HOME }, pos: [at.r.x + 200 + i, at.r.y, at.r.z], vel: [at.v.x, at.v.y, at.v.z] });
      await world.run(1 / 60);
    }
    await world.run(1);
    expect(page.last!.viewer).toMatchObject({ mode: 'free', frame: { kind: 'orbit', body: HOME } });
    expect(page.last!.followedVesselId).toBeNull();
    expect(page.last!.vessels.map((v) => v.id)).toEqual([craft]);

    // What only a pilot may do is refused on the page, and the line stays.
    expect(await page.session.universe.attach(craft)).toMatchObject({ ok: false });
    await world.run(1);
    expect(page.session.stores.link.get().state).toBe('online');
    expect(server.gateway!.stats.accepted).toBe(2);

    page.session.dispose();
    world.bots.length = 0;
    await world.run(2);
    expect(state()).toEqual(before);
  });
});

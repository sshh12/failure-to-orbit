/**
 * A UNIVERSE THAT IS KEPT, LOOKED AT BY THUMB: a town with a garden, a station overhead, all read back from the store by the product's
 * shard, and a phone whose owner only looks on, behind the product's gateway. They get about by themselves, and nothing there is otherwise
 * for it.
 */
import { describe, expect, it } from 'vitest';
import { padFrameFixed } from '@/camera';
import { WATCH_RATES } from '@/client/net';
import type { SettlementDoc, SettlementModule } from '@/core/contracts/settlement';
import type { SimSnapshot } from '@/core/contracts/sim';
import type { TerrainProvider } from '@/core/contracts/terrain';
import { padLocationOf } from '@/core/defs/sites';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { placePose } from '@/sim/settlement/plan';
import { copyStored } from '@/universe/stored';
import { makeShardRig, type ShardRig } from '../../net/client/harness/shard';
import { library, profileOf, World, type Bot } from '../../net/client/harness/world';
import { menuCamera, Onlook } from '../camera/onlook';
import { moduleOfClass } from '../settlement/kit';
import { KESTREL } from './meetScene';

const HOME = 'earth';
const GROUND = 45;
/** Another world, which a page holds nothing of until it is asked for, and then this much later, ms; and its ground, m. */
const AWAY_BODY = 'mars';
const AWAY_GROUND = 2000;
const COMES_IN = 1500;
/** So much lower its ground seems where the finest of its heights are not in, m. */
const COARSE = 50;
const HIGH = 2.4;
/** From the pad to the town, m. */
const AWAY = 3000;
const GARDEN = 'garden';

/** The page's ground as in a browser: no heights of the other world before a slot holds it, the finest where a disc does, and none once nothing does. */
function lateGround(world: World<ShardRig>): { terrain: TerrainProvider; held: ReadonlyMap<string, unknown> } {
  type Disc = { dir: Vec3; radius: number } | null;
  const held = new Map<string, Disc>();
  const wanted = new Map<string, Disc>();
  const inner = world.clientTerrain();
  const here = (body: string): boolean => body !== AWAY_BODY || held.size > 0;
  const fine = (dir: Vec3): boolean => [...held.values()].some((d) => d !== null && v3.angle(d.dir, dir) * world.defs.bodies[AWAY_BODY]!.radius < d.radius);
  const release = (slot: string): void => {
    wanted.delete(slot);
    held.delete(slot);
  };
  const load = (body: string, slot: string, disc: Disc): Promise<{ ok: true }> => {
    // (A slot holds one body.)
    if (body !== AWAY_BODY) release(slot);
    else wanted.set(slot, disc);
    return new Promise((resolve) => world.scheduler.setTimer(body === AWAY_BODY ? COMES_IN : 0, () => {
      if (body === AWAY_BODY && wanted.get(slot) === disc) held.set(slot, disc);
      resolve({ ok: true });
    }));
  };
  const known = (body: string, height: number): number => (here(body) ? height : expect.unreachable(`no heights of ${body} are in`));
  const terrain: TerrainProvider = {
    ...inner,
    bodyLoaded: here,
    heightAt: (body, dir, band) => known(body, inner.heightAt(body, dir, band)) - (body === AWAY_BODY && !fine(dir) ? COARSE : 0),
    stableHeightAt: (body, dir, band) => known(body, inner.stableHeightAt(body, dir, band)),
    stableSurfaceBoundAt: (body) => known(body, COARSE),
    loadBody: (body, slot) => load(body, slot, null),
    loadDisc: (body, dir, radius, slot) => load(body, slot, { dir, radius }),
    release,
  };
  return { terrain, held };
}

interface Visit {
  world: World<ShardRig>;
  page: Bot;
  eye: Onlook;
  station: string;
  /** What holds the other world's ground on the page. */
  held: ReadonlyMap<string, unknown>;
  /** Looked at, in every picture of the page. */
  each: ((s: SimSnapshot) => void) | null;
}

async function visit(): Promise<Visit> {
  const defs = await library();
  const world = await World.on({ scenario: 'qa-leo', defs, heights: { [HOME]: GROUND, [AWAY_BODY]: AWAY_GROUND } }, makeShardRig);
  const { server } = world;
  await server.start();
  server.u.account('ann');
  // The town, three kilometres east of the pad; the garden is its second module.
  const site = defs.sites['ka-lae']!;
  const at = padLocationOf(site, 'lc-1');
  const r = defs.bodies[HOME]!.radius;
  const origin = { lat: at.latDeg * DEG, lon: at.lonDeg * DEG + AWAY / (r * Math.cos(at.latDeg * DEG)), heading: 0 };
  const modules = ['node', GARDEN, 'hab'].map((craft, i): SettlementModule => {
    const { p, q } = placePose(origin, { at: [0, 30 * (i - 1)], headingDeg: 0 }, r, r + GROUND + HIGH);
    return { ...moduleOfClass('module-hab', craft, 'ann'), slot: craft === GARDEN ? 'garden-1' : null, p: v3.toTuple(p), q: quat.toTuple(q) };
  });
  const town: SettlementDoc = { format: 1, id: 'first-light', name: 'First Light', body: HOME, revision: 1, plan: null, site: { id: null, ...origin }, owner: 'ann', access: modules[0]!.access, modules, links: [], claims: [] };
  (server.core as unknown as { towns: { open(doc: SettlementDoc): void } }).towns.open(town);
  const { made } = await server.seed({
    form: 'vehicles',
    orbit: { bodyId: HOME, periapsisAltitude: 400_000, apoapsisAltitude: 400_000, inclinationDeg: 28.5, lanDeg: 0, argPeDeg: 0, trueAnomalyDeg: 120 },
    crafts: [{ vehicleId: KESTREL.vehicleId, stagesAlreadyFired: KESTREL.stagesAlreadyFired, ownerId: 'ann', name: 'High Harbour' }],
  });
  const station = made[0]!.ok ? made[0]!.craftIds[0]! : expect.fail('no station');
  await world.run(6);
  // The process is another one from here on: what is there is what was written down.
  await server.restart(5);
  // (For a while it holds seats open for whoever was there before.)
  await world.run(20);

  world.botOptions = () => ({ rates: WATCH_RATES });
  const { terrain, held } = lateGround(world);
  world.clientTerrain = () => terrain;
  const page = world.addBot('eve', profileOf('rtt50', 9));
  const eye = new Onlook(defs, terrain);
  eye.ask = (view) => page.session.look(view);
  const out: Visit = { world, page, eye, station, held, each: null };
  page.onFrame = (s) => {
    // (As the page does: nothing is looked at before the session has a picture.)
    if (page.session.tick === 0 || !out.each) return;
    eye.see(s, 1 / 60);
    out.each(s);
  };
  return out;
}

const gardenAt = (s: SimSnapshot): Vec3 | null => s.standing?.find((x) => x.craft === GARDEN)?.poseRoot.p ?? null;
const menuOver = (s: SimSnapshot): ReturnType<typeof menuCamera> => {
  const b = s.bodies.find((x) => x.id === HOME)!;
  return menuCamera({ ...b.rRoot, x: b.rRoot.x + 9e6 }, quat.fromTo(v3.unitZ(), v3.unitX()));
};

/** All that is written down of things, people and places, and what the process holds in memory for them. */
function kept({ world: { server } }: Visit): unknown {
  const { rows, vessels, removed, islands, parked } = copyStored(server.store);
  const tables = [...rows].filter(([table]) => table !== 'meta').map(([table, docs]) => [table, [...docs].sort(([a], [b]) => (a < b ? -1 : 1))]);
  return JSON.parse(JSON.stringify({ tables, vessels: [...vessels], removed: [...removed], islands: [...islands.keys()], parked: [...parked], held: { islands: server.host.islands.size, clocks: server.u.clocks.size, pilots: server.u.pilots.size, accounts: server.u.accounts.size } }));
}

describe('somebody who only looks on, by thumb', () => {
  it('is from the pad at the garden of a town in under a minute, sees the station overhead at a word, and nothing in the world is otherwise for it', async () => {
    const v = await visit();
    const { world, page, eye, station } = v;
    const before = kept(v);
    for (const thing of [GARDEN, station]) expect(JSON.stringify(before)).toContain(thing);
    let begun = false;
    let seconds = 0;
    let lowest = Infinity;
    let hand: (s: SimSnapshot) => void = () => undefined;
    v.each = (s) => {
      if (!begun) {
        begun = true;
        eye.looking.begin(menuOver(s), { site: 'ka-lae', pad: 'lc-1' }, 'the pad', s, eye.views);
      }
      seconds += 1 / 60;
      const b = s.bodies.find((x) => x.id === HOME)!;
      lowest = Math.min(lowest, v3.dist(eye.camera!.positionRoot, b.rRoot) - world.defs.bodies[HOME]!.radius - GROUND);
      hand(s);
    };
    await world.run(8);
    expect(begun).toBe(true);
    expect(eye.looking.reading.height).toBeLessThan(150);
    expect(page.last!.viewer).toMatchObject({ mode: 'free', frame: { kind: 'body', body: HOME }, person: null });

    // Up, round to the town, toward it, and the button for the last of the way.
    seconds = 0;
    const near = (): number => v3.dist(gardenAt(page.last!) ?? page.last!.bodies[0]!.rRoot, eye.camera!.positionRoot);
    eye.press('c');
    await world.run(20, () => eye.looking.reading.height > 400);
    eye.release();
    await world.run(5, () => gardenAt(page.last!) !== null);
    let turned = false;
    hand = (s) => void (turned ||= eye.turnTo(gardenAt(s)!));
    await world.run(10, () => turned);
    hand = () => undefined;
    eye.stick(0, 1);
    await world.run(40, () => near() < 150);
    eye.letGo();
    eye.press('use');
    await world.run(0.1);
    eye.release();
    await world.run(4);
    expect(seconds).toBeLessThan(60);
    expect(near()).toBeLessThan(60);
    expect(eye.looking.reading.speed).toBe(0);
    expect(lowest).toBeGreaterThan(1.5);
    expect(page.last!.standing!.filter((x) => x.settlement !== null).map((x) => x.craft).sort()).toEqual(['garden', 'hab', 'node']);

    // The station is on the other side of the sky, and not in the picture yet.
    expect(page.last!.vessels).toEqual([]);
    eye.looking.choose({ kind: 'craft', craft: station }, 'High Harbour', page.last!, eye.views);
    await world.run(12);
    expect(eye.notes).toEqual([]);
    expect(page.last!.followedVesselId).toBe(station);
    const ship = page.last!.vessels.find((x) => x.id === station)!;
    expect(v3.dist(ship.rRoot, eye.camera!.positionRoot)).toBeLessThan(6 * ship.boundingRadius);

    page.session.dispose();
    world.bots.length = 0;
    await world.run(6);
    expect(kept(v)).toEqual(before);
  }, 120_000);

  it('goes from the station down to a pad on one way, and Back leads beside the station again', async () => {
    const v = await visit();
    const { world, page, eye, station } = v;
    let begun = false;
    let hand: (s: SimSnapshot) => void = () => undefined;
    v.each = (s) => {
      if (!begun) eye.looking.begin(menuOver(s), { craft: station }, 'High Harbour', s, eye.views);
      begun = true;
      hand(s);
    };
    await world.run(12);
    const ship = (): SimSnapshot['vessels'][number] | undefined => page.last!.vessels.find((x) => x.id === station);
    const beside = (): number => v3.dist(ship()!.rRoot, eye.camera!.positionRoot) / ship()!.boundingRadius;
    eye.player.hands.set('view.speed', 0.1);
    eye.stick(1, 0);
    await world.run(0.5);
    eye.letGo();
    await world.run(1);
    expect(eye.views.mode).toBe('free');
    const stood = beside();
    expect(stood).toBeLessThan(6);

    const site = world.defs.sites['ka-lae']!;
    const at = padLocationOf(site, 'lc-1');
    const { u } = padFrameFixed(1, at.latDeg, at.lonDeg, 0);
    const toPad = (s: SimSnapshot): number => {
      const b = s.bodies.find((x) => x.id === HOME)!;
      return v3.dist(eye.camera!.positionRoot, v3.add(b.rRoot, quat.rotate(b.qFixedToRoot, v3.scale(u, world.defs.bodies[HOME]!.radius + GROUND))));
    };
    eye.looking.choose({ kind: 'place', body: HOME, dir: u, height: GROUND, name: 'the pad' }, 'the pad', page.last!, eye.views);
    let was = toPad(page.last!);
    let gone = Infinity;
    hand = (s) => {
      const now = toPad(s);
      expect(now).toBeGreaterThan(0.7 * was);
      if (!ship()) gone = Math.min(gone, now);
      was = now;
    };
    await world.run(8);
    hand = () => undefined;
    expect(was).toBeLessThan(150);
    expect(ship()).toBeUndefined();

    eye.looking.hands({ view: {}, page: ['view.back'] }, eye.camera, page.last!, eye.views);
    await world.run(10);
    expect(eye.notes).toEqual([]);
    expect(beside()).toBeCloseTo(stood, 1);
  }, 120_000);

  it('comes down by thumb over another world whose heights the page gets only then, never under its ground, and lets go of them when it leaves', async () => {
    const v = await visit();
    const { world, page, eye, held } = v;
    const radius = world.defs.bodies[AWAY_BODY]!.radius;
    let begun = false;
    let lowest = Infinity;
    v.each = (s) => {
      if (!begun) eye.looking.begin(menuOver(s), { site: 'ka-lae', pad: 'lc-1' }, 'the pad', s, eye.views);
      begun = true;
      lowest = Math.min(lowest, v3.dist(eye.camera!.positionRoot, s.bodies.find((x) => x.id === AWAY_BODY)!.rRoot) - radius - AWAY_GROUND);
    };
    await world.run(6);
    expect(held.size).toBe(0);
    eye.looking.choose({ kind: 'body', body: AWAY_BODY }, '', page.last!, eye.views);
    await world.run(7);
    eye.player.hands.set('view.speed', 1);
    eye.stick(0, 1);
    await world.run(40, () => eye.looking.reading.height < 20);
    eye.letGo();
    await world.run(1);
    expect(held.size).toBeGreaterThan(0);
    expect(eye.looking.reading.height).toBeLessThan(20);
    expect(eye.looking.reading.height).toBeCloseTo(lowest, 0);
    expect(lowest).toBeGreaterThan(1.5);

    eye.looking.hands({ view: {}, page: ['view.back'] }, eye.camera, page.last!, eye.views);
    await world.run(8);
    expect(eye.looking.reading.height).toBeLessThan(150);
    expect(held.size).toBe(0);
  }, 120_000);
});

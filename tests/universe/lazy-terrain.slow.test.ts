/**
 * THE GROUND OF AN AWAY BODY UNDER THE HOST (island-core hand-off 5.6; lead instruction of 2026-12-01). A body
 * outside the launch sites' systems has heights only while an island or a far set holds it, and neither moves
 * while what it needs is not in. On the staged, Sun-rooted library and the baked tiles, through `UniverseHost`:
 *  - an island that comes into an away body's sphere on rails ADVANCES to the hand-over, HOLDS there until the
 *    body is in, RESUMES, and is at every slice the island of a host whose provider had the body from the start
 *    (the same hash, the same fate at the same instant); a wait that is answered is no overload (U18 is not
 *    invoked); a host that does not await is behind, held for terrain, and holds its clock again when the body
 *    is in;
 *  - a load the provider REFUSES for its byte budget holds that island alone: its pilot is told in the
 *    provider's words, the neighbour on the same clock runs on, and room made by the neighbour's leaving
 *    brings the refused body in;
 *  - every island the host retires gives its slot back: the provider holds nothing after the last one.
 * Skipped without the baked tiles.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { DEFAULT_UNIVERSE_RULES, type UniverseRules } from '@/core/contracts/net';
import type { SimEvent } from '@/core/contracts/sim';
import type { TileSource } from '@/core/contracts/terrain';
import { v3, type Vec3 } from '@/core/math/vec3';
import { createBodySystem, type BodySystem } from '@/sim/bodies/bodySystem';
import { utOfTick } from '@/sim/clock';
import { assembleVessel, createCraft, seededCraftIds, structureOf, type Vessel } from '@/sim/vessel';
import { createPart, emptyVessel } from '@/sim/vessel/assemble';
import type { TerrainAuthority } from '@/terrain';
import { restoreHost, UniverseHost, type HostFate } from '@/universe/host';
import { ManualTime, MemoryStorage } from '@/universe/memory';
import type { Effect } from '@/universe/records';
import { restoreUniverse, Universe } from '@/universe/universe';
import { createRealTerrain, loadLibraryOver } from '../../tools/sim/realWorld';
import { controls, TICK0, VEHICLE } from '../unit/sim-island/helpers';
import { hasTiles, passOver, terrainOf } from '../unit/sim-island/lazyGround';

const TPS = 120;
const MIB = 1024 * 1024;
const SITE: Vec3 = v3.normalize({ x: 0.48, y: -0.6, z: 0.64 });

interface Lab {
  u: Universe;
  host: UniverseHost;
  time: ManualTime;
  terrain: TerrainAuthority;
  events: SimEvent[];
  fates: HostFate[];
  effects: Effect[];
  /** A crewed capsule of `owner` at a state about a body, entered at the live tick and its pilot seated. */
  fly(id: string, owner: string, bodyId: string, r: Vec3, v: Vec3): string;
  /** Move up-time by `seconds` in slices of `slice` seconds; the executor awaits the terrain that is on its way. */
  run(seconds: number, slice?: number, each?: () => void): Promise<void>;
}

function capsule(defs: DefLibrary, craftId: string, owner: string, r: Vec3, v: Vec3): Vessel {
  const vessel = assembleVessel(defs, VEHICLE, { stagesAlreadyFired: 7, craft: { craftId, joinedTick: TICK0, ids: seededCraftIds() } });
  vessel.r = v3.clone(r);
  vessel.v = v3.clone(v);
  vessel.hold = null;
  vessel.surface = 'none';
  vessel.anchor = null;
  for (const c of vessel.crafts) c.ownerId = owner;
  return vessel;
}

/** One part as a vessel of its own (debris: nobody can command it). */
function fragment(defs: DefLibrary, id: string, r: Vec3, v: Vec3): Vessel {
  const def = defs.parts['meridian-interstage-2']!;
  const piece = emptyVessel(id, def.name, createCraft(defs.vehicles[VEHICLE]!, { craftId: id }));
  piece.parts.push(createPart(def.id, def, 'debris'));
  piece.r = v3.clone(r);
  piece.v = v3.clone(v);
  structureOf(piece);
  return piece;
}

function lab(defs: DefLibrary, system: BodySystem, terrain: TerrainAuthority, rules: UniverseRules = DEFAULT_UNIVERSE_RULES, storage: MemoryStorage | null = null): Lab {
  const time = new ManualTime(1_000_000, 1_900_000_000_000);
  const u = new Universe({ defs, system, rules, time, storage: storage ?? new MemoryStorage(), epochTick: TICK0 });
  const host = new UniverseHost({ universe: u, terrain });
  const out: Lab = {
    u,
    host,
    time,
    terrain,
    events: [],
    fates: [],
    effects: [],
    fly(id, owner, bodyId, r, v) {
      u.account(owner);
      host.enter(capsule(defs, id, owner, r, v), bodyId, u.liveTick());
      u.connect(owner, owner.toUpperCase());
      const seat = u.attach(owner, id);
      if (!seat.ok) throw new Error(`${owner} could not be seated in ${id}: ${seat.reason}`);
      host.settle();
      return u.vessel(id)!.islandId!;
    },
    async run(seconds, slice = 1, each) {
      for (let done = 0; done < seconds; done += slice) {
        time.advance(Math.round(slice * 1000));
        await host.runAwaited({ upMs: time.upMs() });
        each?.();
      }
    },
  };
  host.listener = { events: (_s, events) => void out.events.push(...events), gone: (f) => void out.fates.push(f), effect: (e) => void out.effects.push(e) };
  return out;
}

describe.skipIf(!hasTiles('iapetus', 'mimas'))('the ground of an away body under the host', () => {
  let defs: DefLibrary;
  let system: BodySystem;
  beforeAll(async () => {
    defs = await loadLibraryOver();
    system = createBodySystem(defs);
  });

  /** A capsule that comes into Iapetus's sphere from outside it (given about the planet) on a course into the ground at 3 km/s. */
  function inbound(): { bodyId: string; r: Vec3; v: Vec3; seconds: number } {
    const info = system.body('iapetus');
    const pass = passOver(system, 'iapetus', SITE, -50_000, 3000, 1.05 * info.soiRadius! - info.radius, TICK0);
    const moon = system.stateRelParent('iapetus', utOfTick(TICK0));
    return { bodyId: info.parentId!, r: v3.add(pass.r, moon.r), v: v3.add(pass.v, moon.v), seconds: pass.periapsisUt - utOfTick(TICK0) };
  }

  async function arrival(lazy: boolean): Promise<{ lb: Lab; hashes: string[]; loadedAtStart: boolean; loadTick: number | null; crossing: number | null; behind: boolean }> {
    const terrain = await terrainOf(defs, 'iapetus', lazy);
    const loadedAtStart = terrain.bodyLoaded('iapetus');
    const lb = lab(defs, system, terrain);
    const start = inbound();
    const islandId = lb.fly('alpha', 'ann', start.bodyId, start.r, start.v);
    const hashes: string[] = [];
    let loadTick: number | null = null;
    let behind = false;
    await lb.run(Math.ceil(start.seconds / 60) * 60 + 120, 60, () => {
      const h = lb.host.islands.get(islandId);
      if (h) hashes.push(`${h.island.tick} ${h.island.bodyId} ${h.island.hash()}`);
      if (loadTick === null && terrain.bodyLoaded('iapetus') && h) loadTick = h.island.tick;
      if (lb.u.pilots.get('ann')?.clockId !== undefined && lb.u.pilots.get('ann')!.clockId !== 'live' && lb.u.pilots.get('ann')!.clockId !== null) behind = true;
    });
    const crossing = lb.events.find((e) => e.type === 'soiChange');
    return { lb, hashes, loadedAtStart, loadTick, crossing: crossing ? Math.round(crossing.ut * TPS) : null, behind };
  }

  it('an island that comes into the sphere of a lazy body advances to the hand-over, holds until the body is in, resumes, and is the island of a host that had the body from the start', async () => {
    const lazy = await arrival(true);
    const resident = await arrival(false);
    expect(lazy.loadedAtStart).toBe(false);
    expect(resident.loadedAtStart).toBe(true);
    // It advanced on rails about the planet to the hand-over into the moon's sphere, and went on about the moon.
    expect(lazy.crossing).not.toBeNull();
    expect(lazy.crossing!).toBeGreaterThan(TICK0 + 300 * TPS);
    expect(lazy.hashes.some((h) => h.includes(' saturn '))).toBe(true);
    expect(lazy.hashes.some((h) => h.includes(' iapetus '))).toBe(true);
    // The body was asked for at the hand-over (the new conic comes below the top) and was in by the end of that slice.
    expect(lazy.loadTick).not.toBeNull();
    expect(lazy.loadTick!).toBeGreaterThanOrEqual(lazy.crossing!);
    expect(lazy.loadTick!).toBeLessThan(lazy.crossing! + 2 * 60 * TPS);
    // It met the ground: the same fate at the same instant, and the same island at the end of every slice on the way.
    expect(lazy.lb.fates.map((f) => `${f.vesselId} ${f.reason} ${f.bodyId} @${f.ut}`)).toEqual(resident.lb.fates.map((f) => `${f.vesselId} ${f.reason} ${f.bodyId} @${f.ut}`));
    expect(lazy.lb.fates).toHaveLength(1);
    expect(lazy.lb.fates[0]).toMatchObject({ vesselId: 'alpha', bodyId: 'iapetus' });
    expect(lazy.hashes.length).toBeGreaterThan(100);
    const first = lazy.hashes.findIndex((h, i) => h !== resident.hashes[i]);
    expect(first, `first slice at which the two differ: ${first}: ${lazy.hashes[first]} / ${resident.hashes[first]}`).toBe(-1);
    expect(lazy.hashes.length).toBe(resident.hashes.length);
    // A wait that is answered is no overload: the pilot never left the live clock.
    expect(lazy.behind).toBe(false);
    // The island is gone with its vessel: nothing holds the body.
    expect(lazy.lb.host.islands.size).toBe(0);
    // (A holder's name at the authority is `<policy name>/<slot>`: the slots as their owner calls them; request island-core-9.)
    expect(lazy.lb.terrain.holdings().flatMap((h) => h.slots).map((s) => s.replace(/^policy-[0-9]+[/]/, '')).filter((s) => s.startsWith('body:'))).toEqual([]);
    expect(lazy.lb.terrain.holdings().flatMap((h) => h.slots)).toEqual([]);
    lazy.lb.host.dispose();
    expect(lazy.lb.terrain.holdings()).toEqual([]);
    expect(lazy.lb.terrain.bodyLoaded('iapetus')).toBe(false);
  }, 900_000);

  it('a host that does not await is held for terrain (U18): the island stands, a held advance is no journal row, its pilot is told; with the body in it holds its clock again', async () => {
    const terrain = await terrainOf(defs, 'iapetus', true);
    const lb = lab(defs, system, terrain);
    const info = system.body('iapetus');
    const top = terrain.elevationRange('iapetus').max;
    // A circular orbit under the ground gate (the top + the regime's altitude + 100 m): within reach of the ground from its first look.
    const r0 = info.radius + top + 500;
    const islandId = lb.fly('alpha', 'ann', 'iapetus', { x: r0, y: 0, z: 0 }, { x: 0, y: Math.sqrt(info.mu / r0), z: 0 });
    const h = lb.host.islands.get(islandId)!;
    const tick = h.island.tick;
    // The executor, never awaiting: the island does not move, and nothing spins. A wait of under half a second is hers to make good.
    const passes = (n: number): void => {
      for (let k = 0; k < n; k++) {
        lb.time.advance(100);
        lb.host.run({ upMs: lb.time.upMs() });
      }
    };
    passes(4);
    expect(lb.u.pilots.get('ann')!.clockId).toBe('live');
    passes(3);
    expect(h.island.tick).toBe(tick);
    expect(lb.host.terrainPending()).not.toBeNull();
    expect(lb.host.terrainRefusals()).toEqual([]);
    // A step asked of it all the same answers HELD and is not journaled; a rails advance is not made.
    const rows = lb.host.journalOf(islandId).length;
    expect(lb.host.step(islandId)).toMatchObject({ held: true });
    expect(lb.host.advanceTo(islandId, tick + 600)).toBeNull();
    expect(h.island.tick).toBe(tick);
    expect(lb.host.journalOf(islandId).filter((r) => r.kind === 'step' || r.kind === 'advance')).toHaveLength(0);
    expect(lb.host.journalOf(islandId).length).toBe(rows);
    // The wait lasted longer than that: the island is behind, held for terrain, on a clock of its own that stands.
    const pilot = lb.u.pilots.get('ann')!;
    const own = lb.u.clocks.get(pilot.clockId!)!;
    expect(own.id).not.toBe('live');
    expect(own).toMatchObject({ behind: true, rate: 0 });
    expect(own.limitedBy).toMatchObject({ kind: 'held', text: 'Behind: held for terrain' });
    expect(lb.effects.some((e) => e.kind === 'notice' && e.notice === 'behind' && e.accountIds.includes('ann'))).toBe(true);
    // The body comes in: the island's clock runs again from where it stood, and the island with it.
    await lb.host.terrainPending();
    expect(terrain.bodyLoaded('iapetus')).toBe(true);
    // (The craft coasts alone: its island rests between the looks of formation, `claim.neighbourRefresh` apart, and goes on at each.)
    await lb.run(lb.u.rules.claim.neighbourRefresh + 2, 0.1);
    expect(own.rate).toBe(1);
    expect(h.island.tick).toBeGreaterThan(tick + 4 * TPS);
    expect(h.island.tick).toBeLessThanOrEqual(lb.u.tickOf(own));
    expect(h.behind).toBe(false);
    expect(lb.u.rejoinOffer('ann')).toMatchObject({ kind: 'rejoin' });
    lb.host.dispose();
    expect(terrain.holdings()).toEqual([]);
  }, 300_000);

  /**
   * Ann on the live clock low over Iapetus, and a piece of debris of the live clock on its way into the ground;
   * `withBob`: bob on a PRIVATE clock low over the same body, with a piece of debris that clock paces, until
   * his side leaves. The slots of terrain holders are the provider's names: each island holds the body under
   * its own id and each far set under its clock's.
   */
  async function twoClocks(withBob: boolean): Promise<{ lb: Lab; hashes: string[]; fate: string[]; slotsWhileBoth: string[]; slotsAfterBob: string[] }> {
    const terrain = await terrainOf(defs, 'iapetus', true);
    // (The debris of this test is one light part: with no mass under the fragment limit it lives to its fate, not 60 s.)
    const lb = lab(defs, system, terrain, { ...DEFAULT_UNIVERSE_RULES, contact: { ...DEFAULT_UNIVERSE_RULES.contact, fragmentMassLimit: 0 } });
    const info = system.body('iapetus');
    const r0 = info.radius + terrain.elevationRange('iapetus').max + 500;
    const speed = Math.sqrt(info.mu / r0);
    const annIsland = lb.fly('alpha', 'ann', 'iapetus', { x: r0, y: 0, z: 0 }, { x: 0, y: speed, z: 0 });
    const a = passOver(system, 'iapetus', SITE, -50_000, 500, 60_000, lb.u.liveTick());
    lb.host.enter(fragment(defs, 'junk-a', a.r, a.v), 'iapetus', lb.u.liveTick());
    let bobIsland = '';
    let bobClock = '';
    if (withBob) {
      lb.fly('beta', 'bob', 'iapetus', { x: -r0, y: 0, z: 0 }, { x: 0, y: -speed, z: 0 });
      // Bob asks for physics warp: he forks onto a private clock, and his island is an island of that clock.
      expect(lb.u.timeRequest('bob', lb.u.liveTick(), { kind: 'setRate', warpIndex: 1 }).ok).toBe(true);
      lb.host.settle();
      bobClock = lb.u.pilots.get('bob')!.clockId!;
      bobIsland = lb.u.vessel('beta')!.islandId!;
      expect(bobClock).not.toBe('live');
      const b = passOver(system, 'iapetus', v3.normalize({ x: -0.3, y: 0.7, z: -0.5 }), -50_000, 520, 90_000, lb.u.tickOf(lb.u.clocks.get(bobClock)!));
      lb.host.enter(fragment(defs, 'junk-b', b.r, b.v), 'iapetus', lb.u.tickOf(lb.u.clocks.get(bobClock)!), bobClock);
    }
    const hashes: string[] = [];
    const record = (): void => {
      const h = lb.host.islands.get(annIsland);
      if (h) hashes.push(`${h.island.tick} ${h.island.hash()}`);
    };
    await lb.run(20, 0.1, record);
    // The names as their owners call them: a policy that puts a name of its own before its slots at the authority
    // (one policy per host, a new number for every policy made) is taken off, so that two runs can be compared.
    const slots = (): string[] =>
      terrain
        .holdings()
        .flatMap((h) => h.slots)
        .map((s) => s.replace(/^policy-[0-9]+[/]/, ''))
        .sort();
    const slotsWhileBoth = slots();
    if (withBob) {
      // Bob's side leaves: his craft and his clock's debris are removed, his island and his clock's far set are let go.
      expect(lb.u.leave('bob').ok).toBe(true);
      lb.host.settle();
      lb.u.remove('beta', 'expired', true);
      lb.u.remove('junk-b', 'expired', true);
      lb.host.settle();
      expect(lb.host.islands.has(bobIsland)).toBe(false);
    }
    await lb.run(1, 0.1, record);
    const slotsAfterBob = slots();
    await lb.run(Math.ceil(a.periapsisUt - lb.u.liveTick() / TPS) + 30, 0.1, record);
    return { lb, hashes, fate: lb.fates.filter((f) => f.vesselId === 'junk-a').map((f) => `${f.reason} @${f.ut} ${f.latitude} ${f.longitude}`), slotsWhileBoth, slotsAfterBob };
  }

  it('two clocks about one away body over one provider: each island and each far set holds it under its own name; the side of one clock leaves, and the other steps on as if it had been alone; nothing is held after both', async () => {
    const alone = await twoClocks(false);
    const both = await twoClocks(true);
    // While both were there: an island and a far set of each clock held the body, four names in all.
    expect(alone.slotsWhileBoth.filter((s) => s.startsWith('body:') || s.startsWith('far:'))).toHaveLength(2);
    const held = both.slotsWhileBoth.filter((s) => s.startsWith('body:') || s.startsWith('far:'));
    expect(held).toHaveLength(4);
    expect(new Set(held).size).toBe(4);
    expect(held.filter((s) => s.startsWith('far:')).sort()).toEqual([expect.stringMatching(/^far:c[0-9]+:iapetus$/), 'far:live:iapetus']);
    // After bob's side left, the live clock's island and far set hold it as when they were alone.
    expect(both.slotsAfterBob).toEqual(alone.slotsAfterBob);
    expect(both.lb.terrain.bodyLoaded('iapetus')).toBe(true);
    // Ann's island is the island of the run without bob at every slice, before he left and after; the live clock's
    // debris met the ground at the same instant, at the same place.
    expect(both.hashes.length).toBe(alone.hashes.length);
    expect(both.hashes.length).toBeGreaterThan(400);
    const first = both.hashes.findIndex((h, i) => h !== alone.hashes[i]);
    expect(first, `first slice at which ann's island differs: ${first}`).toBe(-1);
    expect(alone.fate).toHaveLength(1);
    expect(alone.fate[0]).toMatch(/^impact /);
    expect(both.fate).toEqual(alone.fate);
    expect(both.lb.host.terrainRefusals()).toEqual([]);
    // Ann leaves too: nothing holds the body after both.
    for (const run of [alone, both]) {
      expect(run.lb.u.leave('ann').ok).toBe(true);
      run.lb.host.settle();
      run.lb.u.remove('alpha', 'expired', true);
      run.lb.host.settle();
      await run.lb.run(1, 0.1);
      expect(run.lb.host.islands.size).toBe(0);
      expect(run.lb.terrain.holdings()).toEqual([]);
      expect(run.lb.terrain.bodyLoaded('iapetus')).toBe(false);
    }
  }, 600_000);

  it('a load over the budget is a refusal that holds ONE island: its pilot is told in the provider\'s words, the neighbour runs on, and room made by the neighbour brings the body in', async () => {
    // Room for one away body with a craft near its ground, not for two.
    const terrain = await createRealTerrain(defs, { bodies: ['iapetus', 'mimas'], preload: 'launchSystems', cacheBytes: 30 * MIB });
    const lb = lab(defs, system, terrain);
    const low = (bodyId: string): { r: Vec3; v: Vec3 } => {
      const info = system.body(bodyId);
      const r0 = info.radius + terrain.elevationRange(bodyId).max + 500;
      return { r: { x: r0, y: 0, z: 0 }, v: { x: 0, y: Math.sqrt(info.mu / r0), z: 0 } };
    };
    const a = low('iapetus');
    const first = lb.fly('alpha', 'ann', 'iapetus', a.r, a.v);
    await lb.run(2, 0.1);
    expect(terrain.bodyLoaded('iapetus')).toBe(true);
    const b = low('mimas');
    const second = lb.fly('beta', 'bob', 'mimas', b.r, b.v);
    const stuck = lb.host.islands.get(second)!;
    const tick = stuck.island.tick;
    lb.effects.length = 0;
    await lb.run(3, 0.1);
    // The second island holds; the refusal is the provider's own answer.
    expect(terrain.bodyLoaded('mimas')).toBe(false);
    expect(stuck.island.tick).toBe(tick);
    const refusals = lb.host.terrainRefusals();
    expect(refusals).toHaveLength(1);
    expect(refusals[0]).toMatchObject({ islandId: second, bodyId: 'mimas' });
    expect(refusals[0]!.text).toMatch(/^Terrain memory is full: mimas needs /);
    // Its pilot is told, once, and the time strip says why the clock stands (U18: held).
    const told = lb.effects.filter((e): e is Extract<Effect, { kind: 'notice' }> => e.kind === 'notice' && e.accountIds.includes('bob') && /^Terrain memory is full/.test(e.text));
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({ notice: 'behind', vesselIds: ['beta'] });
    const bobClock = lb.u.clocks.get(lb.u.pilots.get('bob')!.clockId!)!;
    expect(bobClock).toMatchObject({ behind: true, rate: 0 });
    expect(bobClock.limitedBy).toMatchObject({ kind: 'held', text: refusals[0]!.text });
    // The neighbour is not affected: on the live clock, at the live tick.
    const near = lb.host.islands.get(first)!;
    expect(lb.u.pilots.get('ann')!.clockId).toBe('live');
    // (It coasts alone: it rests behind the live clock by less than a look of formation, and is not behind, U18.)
    expect(near.behind).toBe(false);
    expect(near.terrainHold ?? false).toBe(false);
    expect(lb.u.liveTick() - near.island.tick).toBeLessThanOrEqual(lb.u.rules.claim.neighbourRefresh * TPS);
    // The neighbour leaves and its craft is removed: its island is retired, its slots are given back, and the
    // refused request is asked again and comes in.
    expect(lb.u.leave('ann').ok).toBe(true);
    lb.host.settle();
    lb.u.remove('alpha', 'expired', true);
    lb.host.settle();
    expect(lb.host.islands.has(first)).toBe(false);
    // (Long enough for the island that was held, which coasts alone and rests between the looks of formation, to go on.)
    await lb.run(lb.u.rules.claim.neighbourRefresh + 2, 0.1);
    expect(terrain.bodyLoaded('mimas')).toBe(true);
    expect(lb.host.terrainRefusals()).toEqual([]);
    expect(stuck.island.tick).toBeGreaterThan(tick);
    expect(bobClock.rate).toBe(1);
    expect(terrain.holdings().map((h) => h.bodyId)).toEqual(['mimas']);
    // Retired islands leave no slot: after the last one the provider holds nothing.
    expect(lb.u.leave('bob').ok).toBe(true);
    lb.host.settle();
    lb.u.remove('beta', 'expired', true);
    lb.host.settle();
    expect(lb.host.islands.size).toBe(0);
    expect(terrain.holdings().flatMap((h) => h.slots).map((s) => s.replace(/^policy-[0-9]+[/]/, '')).filter((s) => s.startsWith('body:') || s.startsWith('vessel:'))).toEqual([]);
    lb.host.dispose();
    expect(terrain.holdings()).toEqual([]);
    expect(terrain.loadedBodies().filter((id) => id === 'iapetus' || id === 'mimas')).toEqual([]);
  }, 300_000);

  // A TERRAIN REFUSAL DURING A RESTORE (15.4, U18; the lead's item for builder F4). The universe is killed while two
  // islands fly low over two away bodies; the restarted process is given a terrain authority whose memory holds
  // ONE of the two. `restoreHost` must come back: the island whose body fits is replayed to its durable tick; the
  // other stands with the rest of its journal, nothing looks at it, the executor holds it for terrain and tells
  // THE SEAT TAKEN AGAIN INSIDE A BODY'S LOAD (the session switch's review 1, finding 1; builder F9). A craft within
  // reach of an away body's ground; its pilot leaves the seat: the island is dissolved and lets go of the body, the
  // far set asks for it again. The pilot takes the seat again before that load is in: the far set does not give
  // up an object that waits for its body, and `UniverseHost.moveIn` returned: the island the directory opened for
  // the seat stayed empty for good, the row said attended, and the craft fell on rails, unflown.

  /** ann in a capsule 30 km over Iapetus at 0.6 of the circular speed (its conic meets the ground), the body in; she leaves the seat and takes it again at once. */
  async function seatTakenAgain(storage: MemoryStorage | null = null) {
    const terrain = await terrainOf(defs, 'iapetus', true);
    const lb = lab(defs, system, terrain, DEFAULT_UNIVERSE_RULES, storage);
    const info = system.body('iapetus');
    const radius = info.radius + 30_000;
    const first = lb.fly('alpha', 'ann', 'iapetus', { x: radius, y: 0, z: 0 }, { x: 0, y: 0.6 * Math.sqrt(info.mu / radius), z: 0 });
    // (THE FIRST SEAT IS THE SAME CASE: the craft was entered a call before, its far set's request for the body is
    // in flight, and the island of the seat waits for the craft until the body is in.)
    await lb.run(30, 0.5);
    expect(terrain.bodyLoaded('iapetus')).toBe(true);
    expect(lb.host.islands.get(first)?.island.member('alpha')?.pilot ?? null).toBe('ann');
    // SHE LEAVES THE SEAT (U16, an explicit leave): her island is dissolved and lets go of the body, and the far set
    // that holds the craft now waits for the body it needs.
    expect(lb.u.leave('ann').ok).toBe(true);
    lb.host.settle();
    // (This near the ground the craft is flown on unattended, in an island of its own: the island of the seat is
    // gone all the same, and no island holds the craft: it waits in the far set for the body.)
    expect(['passive', 'unattended']).toContain(lb.u.vessel('alpha')!.status);
    expect(lb.host.islands.has(first)).toBe(false);
    expect(lb.host.islandOfMember('alpha')).toBeNull();
    const far = lb.host.farObject('alpha')!;
    expect(far.far.lagging(far.object)).toBe(true);
    // THE HOLD WAS HANDED OVER (review 1, finding 11; `UniverseHost.handingOver`): the body was not given back when
    // the island let go, and is not read again; the far set's own request is answered at the next await.
    expect(terrain.bodyLoaded('iapetus')).toBe(true);
    // SHE TAKES IT AGAIN, AT ONCE: the directory gives the seat and opens an island for it.
    expect(lb.u.attach('ann', 'alpha')).toMatchObject({ ok: true });
    lb.host.settle();
    expect(terrain.bodyLoaded('iapetus')).toBe(true);
    const row = lb.u.vessel('alpha')!;
    expect(row.status).toBe('attended');
    const islandId = row.islandId!;
    const hosted = lb.host.islands.get(islandId)!;
    const openedAt = hosted.island.tick;
    // NOT IN YET, AND THE ISLAND DOES NOT MOVE (the far set's request is never answered within the call that made
    // it, 5.6): a step is answered held, which means no step was made; the tick stands; a `settle()` changes nothing.
    expect(hosted.island.member('alpha')).toBeNull();
    expect(lb.host.farObject('alpha')).not.toBeNull();
    expect(lb.host.step(islandId)?.held).toBe(true);
    lb.host.settle();
    expect(hosted.island.member('alpha')).toBeNull();
    expect(hosted.island.tick).toBe(openedAt);
    expect(lb.host.terrainPending()).not.toBeNull();
    return { lb, terrain, islandId, openedAt };
  }

  it('the seat taken again while the craft waits in the far set for its body: the body is not given back in between; the island opened for the seat is held, not stepped, until the far set\'s request is answered; then the craft is in its island at the tick the hold ended, attended, its pilot at the helm and her levers taken', async () => {
    const { lb, islandId, openedAt } = await seatTakenAgain();
    const hosted = lb.host.islands.get(islandId)!;
    // AS A SESSION DRIVES IT: it holds its clock while its craft is outside its
    // island, makes no step, and gives the host its turn with `settle()`. THE REQUEST IS ANSWERED (the body never
    // left memory: the answer is the next await): that `settle()` moves the craft in, at the tick the island stood at.
    expect(hosted.island.member('alpha')).toBeNull();
    const pending = lb.host.terrainPending();
    if (pending) await pending;
    lb.host.settle();
    expect(hosted.island.member('alpha')).not.toBeNull();
    expect(hosted.island.tick).toBe(openedAt);
    // (The island then asks for the body under its own hold, which is never in within the call that asks, 5.6:
    // its first step follows that answer. A held report means no step was made.)
    let stepped = lb.host.step(islandId);
    for (let k = 0; k < 8 && stepped?.held; k++) {
      const pending = lb.host.terrainPending();
      if (pending) await pending;
      stepped = lb.host.step(islandId);
    }
    expect(stepped?.held ?? true).toBe(false);
    expect(hosted.island.tick).toBe(openedAt + 1);
    const m = hosted.island.member('alpha');
    expect(m).not.toBeNull();
    expect(lb.host.farObject('alpha')).toBeNull();
    expect(m!.pilot).toBe('ann');
    expect(m!.attended).toBe(true);
    expect(hosted.island.seatOf('ann')).not.toBeNull();
    // AT THE TICK THE HOLD ENDED: the vessel entered at the tick the island was opened at (it never stepped empty), then the island went on.
    const journal = lb.host.journalOf(islandId);
    expect(journal.filter((r) => r.kind === 'add').map((r) => r.tick)).toEqual([openedAt]);
    // (Its pilot's seat, which the directory had stamped while the craft waited, was given after the craft was in.)
    const kinds = journal.map((r) => (r.kind === 'input' ? `input:${(r.input as { kind: string }).kind}` : r.kind));
    expect(kinds.indexOf('input:station')).toBeGreaterThan(kinds.indexOf('add'));
    // UNDER THE PILOT'S LEVERS.
    const answer = lb.host.input('ann', { kind: 'controls', vesselId: 'alpha', controls: controls({ pitch: 0.5 }), sasHold: null });
    expect(answer.acceptance.accepted).toBe(true);
    expect(answer.receipt?.accepted ?? true).toBe(true);
    for (let k = 0; k < 8; k++) lb.host.step(islandId);
    expect(hosted.island.seatOf('ann')!.controls.pitch).toBeCloseTo(0.5, 2);
    // The directory and the host agree: the row is that island's, and the island holds the vessel.
    expect(lb.u.vessel('alpha')).toMatchObject({ status: 'attended', islandId });
    expect(lb.fates).toEqual([]);
    lb.host.dispose();
  }, 120_000);

  it('the process dies while the craft still waits to move in: the restored host holds the island for it and moves it in when the body is in, with the seat the directory had given', async () => {
    const storage = new MemoryStorage(Infinity, null, true);
    const { lb, islandId, openedAt } = await seatTakenAgain(storage);
    expect(lb.host.islands.get(islandId)!.island.member('alpha')).toBeNull();
    lb.u.flush(true);
    const stored = storage.read()!;
    lb.host.dispose();
    const terrain2 = await terrainOf(defs, 'iapetus', true);
    const time2 = new ManualTime(stored.upMs, stored.wallMs);
    const u2 = restoreUniverse({ defs, system, rules: DEFAULT_UNIVERSE_RULES, time: time2, storage: new MemoryStorage(Infinity, stored, true), epochTick: TICK0 }, stored);
    const host2 = await restoreHost({ universe: u2, terrain: terrain2 }, stored);
    expect(host2.restoredInexact).toEqual([]);
    const hosted = host2.islands.get(islandId)!;
    expect(hosted.island.member('alpha')).toBeNull();
    // The restored host holds the island for the craft, and makes the move-in when the body is in (the looks of a step).
    let stepped = host2.step(islandId);
    for (let k = 0; k < 16 && stepped?.held; k++) {
      const pending = host2.terrainPending();
      if (pending) await pending;
      stepped = host2.step(islandId);
    }
    expect(stepped?.held ?? true).toBe(false);
    const m = hosted.island.member('alpha');
    expect(m).not.toBeNull();
    expect(m!.pilot).toBe('ann');
    expect(hosted.island.seatOf('ann')).not.toBeNull();
    expect(host2.journalOf(islandId).filter((r) => r.kind === 'add').map((r) => r.tick)).toEqual([openedAt]);
    expect(hosted.island.tick).toBeGreaterThan(openedAt);
    host2.dispose();
  }, 120_000);

  // A MOVE-IN THAT WAITED IS MADE UNDER THE HAND-OVER HOLD (the session switch's review 2, finding 1; builder F10).
  // `moveInWaiting` made the move-in outside `handingOver`: `FarSet.take` let go of the far set's slot, the body's
  // last holder, the authority gave the body back, and the island read it again at its next look. THE TILES READ
  // ARE THE TEST (the review's counts on Callisto and Mercury: 253 against 126, 129 against 0).

  /** A lazy provider of Iapetus alone that counts the tiles it reads from disk. */
  async function counted(): Promise<{ terrain: TerrainAuthority; reads: () => number }> {
    let n = 0;
    const terrain = await createRealTerrain(defs, {
      bodies: ['iapetus'],
      preload: 'launchSystems',
      wrapSource: (s: TileSource): TileSource => ({
        manifest: (tileset) => s.manifest(tileset),
        tile: (tileset, layer, key) => {
          n++;
          return s.tile(tileset, layer, key);
        },
        file: (tileset, rel) => s.file(tileset, rel),
      }),
    });
    return { terrain, reads: () => n };
  }

  it('a move-in that waited for its body is made under the hand-over hold: the body of a craft whose seat was taken while it loaded is read once (the tiles of a craft nobody sat in, and the disc under it), and a seat left and taken again in one turn reads nothing', async () => {
    const info = system.body('iapetus');
    const radius = info.radius + 30_000;
    const r: Vec3 = { x: radius, y: 0, z: 0 };
    const v: Vec3 = { x: 0, y: 0.6 * Math.sqrt(info.mu / radius), z: 0 };
    // R1c, THE CONTROL: the craft is entered and nobody takes its seat; its far set asks for the body and it is read.
    const control = await counted();
    const lc = lab(defs, system, control.terrain);
    lc.u.account('ann');
    lc.host.enter(capsule(defs, 'alpha', 'ann', r, v), 'iapetus', lc.u.liveTick());
    lc.host.settle();
    await lc.run(10, 0.5);
    expect(control.terrain.bodyLoaded('iapetus')).toBe(true);
    const once = control.reads();
    expect(once).toBeGreaterThan(50);
    lc.host.dispose();
    // R1, THE SEAT TAKEN WHILE THE BODY LOADS (`fly`: entered, and seated in the next call): the move-in waits for
    // the far set's request and is made when it is answered. THE BODY NEVER LEAVES MEMORY ONCE IT IS IN.
    const taken = await counted();
    const lb = lab(defs, system, taken.terrain);
    const first = lb.fly('alpha', 'ann', 'iapetus', r, v);
    let wasIn = false;
    let lost = 0;
    await lb.run(10, 0.5, () => {
      const now = taken.terrain.bodyLoaded('iapetus');
      if (wasIn && !now) lost++;
      wasIn = wasIn || now;
    });
    expect(lb.host.islands.get(first)?.island.member('alpha')?.pilot ?? null).toBe('ann');
    expect(lost, 'the body is not given back between the far set and the island of the seat').toBe(0);
    // (What the island of the seat reads beyond the far set's load is the ground under its craft, a tile or two.)
    expect(taken.reads() - once, `the body of the awaited craft is read once: ${taken.reads()} tiles against the control's ${once}`).toBeLessThanOrEqual(4);
    // R2, THE SEAT LEFT AND TAKEN AGAIN IN ONE TURN (no await between: the move-in waits for the far set's request).
    await lb.run(20, 0.5);
    const before = taken.reads();
    expect(lb.u.leave('ann').ok).toBe(true);
    lb.host.settle();
    expect(lb.u.attach('ann', 'alpha')).toMatchObject({ ok: true });
    lb.host.settle();
    const islandId = lb.u.vessel('alpha')!.islandId!;
    expect(lb.host.islands.get(islandId)!.island.member('alpha')).toBeNull();
    let out = 0;
    for (let k = 0; k < 16; k++) {
      const pending = lb.host.terrainPending();
      if (pending) await pending;
      lb.host.settle();
      if (!taken.terrain.bodyLoaded('iapetus')) out++;
      const stepped = lb.host.step(islandId);
      if (!taken.terrain.bodyLoaded('iapetus')) out++;
      if (stepped && !stepped.held) break;
    }
    expect(lb.host.islands.get(islandId)!.island.member('alpha')?.pilot ?? null).toBe('ann');
    expect(out, 'the body stays in memory across the move-in that waited').toBe(0);
    // (Measured: one tile, the finer ground under the craft where it is 20 s later; the body's own load is the control's 126, and was 129 here before the cure.)
    expect(taken.reads() - before, `a seat left and taken again in one turn does not read the body again (the control's load is ${once} tiles)`).toBeLessThanOrEqual(2);
    if (process.env.MOVE_IN_REPORT) process.stderr.write(`MOVE-IN: the control read ${once} tiles; the seat taken while the body loads ${before} in all; the seat left and taken again in one turn ${taken.reads() - before} more\n`);
    lb.host.dispose();
    expect(taken.terrain.loadedBodies().filter((id) => id === 'iapetus')).toEqual([]);
  }, 300_000);

  // its pilot in the provider's words; the first runs on. With room it replays its tail and goes on.
  it('a terrain refusal during a restore:with the memory one body short the island whose body fits is restored exactly and runs on, the other stands with the rest of its journal, is held and its pilot is told; when room is made it replays its tail and goes on', async () => {
    const low = (bodyId: string, terrain: TerrainAuthority): { r: Vec3; v: Vec3 } => {
      const info = system.body(bodyId);
      const r0 = info.radius + terrain.elevationRange(bodyId).max + 500;
      return { r: { x: r0, y: 0, z: 0 }, v: { x: 0, y: Math.sqrt(info.mu / r0), z: 0 } };
    };
    // THE FIRST LIFE: room for both bodies, and a store that keeps what it is handed.
    const roomy = await createRealTerrain(defs, { bodies: ['iapetus', 'mimas'], preload: 'launchSystems', cacheBytes: 512 * MIB });
    const storage = new MemoryStorage(Infinity, null, true);
    const time = new ManualTime(1_000_000, 1_900_000_000_000);
    const u = new Universe({ defs, system, rules: DEFAULT_UNIVERSE_RULES, time, storage, epochTick: TICK0 });
    const host = new UniverseHost({ universe: u, terrain: roomy });
    const fly = (id: string, owner: string, bodyId: string): string => {
      const s = low(bodyId, roomy);
      u.account(owner);
      host.enter(capsule(defs, id, owner, s.r, s.v), bodyId, u.liveTick());
      u.connect(owner, owner.toUpperCase());
      expect(u.attach(owner, id).ok).toBe(true);
      host.settle();
      return u.vessel(id)!.islandId!;
    };
    const first = fly('alpha', 'ann', 'iapetus');
    const second = fly('beta', 'bob', 'mimas');
    // (Thirteen seconds: each craft coasts alone, so its island rests between the looks of formation, and the
    // journal of each holds at least one rails advance, which a replay cannot make without the ground of its body.)
    for (let k = 0; k < 130; k++) {
      time.advance(100);
      await host.runAwaited({ upMs: time.upMs() });
    }
    expect(roomy.bodyLoaded('iapetus') && roomy.bodyLoaded('mimas')).toBe(true);
    const lived = { a: host.islands.get(first)!.island, b: host.islands.get(second)!.island };
    expect(lived.b.tick).toBeGreaterThan(TICK0);
    const at = { a: { tick: lived.a.tick, hash: lived.a.hash() }, b: { tick: lived.b.tick, hash: lived.b.hash() } };
    // THE KILL, and a process that comes back with memory for one away body.
    u.flush(true);
    const stored = storage.read()!;
    host.dispose();
    const tight = await createRealTerrain(defs, { bodies: ['iapetus', 'mimas'], preload: 'launchSystems', cacheBytes: 30 * MIB });
    const time2 = new ManualTime(stored.upMs, stored.wallMs);
    const u2 = restoreUniverse({ defs, system, rules: DEFAULT_UNIVERSE_RULES, time: time2, storage: new MemoryStorage(Infinity, stored, true), epochTick: TICK0 }, stored);
    const host2 = await restoreHost({ universe: u2, terrain: tight }, stored);
    const effects: Effect[] = [];
    host2.listener = { effect: (e) => void effects.push(e) };
    expect(host2.restoredInexact).toEqual([]);
    expect(tight.bodyLoaded('iapetus')).toBe(true);
    expect(tight.bodyLoaded('mimas')).toBe(false);
    // The island whose body fits is the island that was killed, to the hash. The other stands with its journal's rest.
    const a2 = host2.islands.get(first)!;
    const b2 = host2.islands.get(second)!;
    expect(a2.tail ?? null).toBeNull();
    expect({ tick: a2.island.tick, hash: a2.island.hash() }).toEqual(at.a);
    expect(b2.tail?.length ?? 0).toBeGreaterThan(0);
    expect(b2.island.tick).toBeLessThanOrEqual(at.b.tick);
    // The universe goes on: bob's island is held for terrain (U18) and he is told why; ann's runs on.
    u2.socketBack('ann');
    u2.socketBack('bob');
    host2.settle();
    const stood = b2.island.tick;
    for (let k = 0; k < 130; k++) {
      time2.advance(100);
      await host2.runAwaited({ upMs: time2.upMs() });
    }
    const refusals = host2.terrainRefusals();
    expect(refusals).toHaveLength(1);
    expect(refusals[0]).toMatchObject({ islandId: second, bodyId: 'mimas' });
    expect(b2.island.tick).toBe(stood);
    expect(b2.terrainHold).toBe(true);
    const told = effects.filter((e): e is Extract<Effect, { kind: 'notice' }> => e.kind === 'notice' && e.accountIds.includes('bob') && /^Terrain memory is full/.test(e.text));
    expect(told).toHaveLength(1);
    expect(u2.pilots.get('ann')!.clockId).toBe('live');
    expect(a2.behind).toBe(false);
    expect(a2.island.tick).toBeGreaterThan(at.a.tick);
    // ROOM IS MADE (the neighbour leaves and its craft is removed): the body comes in, the tail is replayed to
    // the island that was killed, and the island goes on from there.
    expect(u2.leave('ann').ok).toBe(true);
    host2.settle();
    u2.remove('alpha', 'expired', true);
    host2.settle();
    let replayed: string | null = null;
    for (let k = 0; k < 10 * (DEFAULT_UNIVERSE_RULES.claim.neighbourRefresh + 2); k++) {
      time2.advance(100);
      await host2.runAwaited({ upMs: time2.upMs() });
      if (replayed === null && !b2.tail && b2.island.tick === at.b.tick) replayed = b2.island.hash();
    }
    expect(tight.bodyLoaded('mimas')).toBe(true);
    expect(b2.tail ?? null).toBeNull();
    expect(host2.terrainRefusals()).toEqual([]);
    expect(b2.island.tick).toBeGreaterThanOrEqual(at.b.tick);
    // (Where the replay ended at the tick of the kill and was seen there, it is the island that was killed.)
    if (replayed !== null) expect(replayed).toBe(at.b.hash);
    host2.dispose();
  }, 300_000);
});

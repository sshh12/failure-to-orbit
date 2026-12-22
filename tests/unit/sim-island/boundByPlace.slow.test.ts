/**
 * THE TERRAIN REGIME BEGINS WHERE THE GROUND UNDER A MEMBER NEEDS IT (the lead's decision of 2026-12-01; hand-off
 * 0.4 "by place", invariant 12; docs/handoff/solar-system-sim.md R2.10). The radar altitude at which the regime
 * begins is max(rules, (bound + margin) / 0.65) with the bound AT THE MEMBER'S OWN SUB-POINT (the terrain
 * authority's `stableSurfaceBoundAt`), on every body, the Earth and the Moon included. On the baked tiles:
 *  - a descent onto the highest real relief of the Earth above its stable surface (K2 and Dhaulagiri, the
 *    record's first real mountains: more than 2 km of ground above the stable surface) and onto the Moon's worst
 *    place outside its polar pattern ends in contact AT the ground: the craft's centre of mass is never under
 *    the collision surface before the first contact, by more than it travels in a step. On the rules' altitude
 *    alone (the host's bound null, as the home bodies were until now) the same descent onto K2 is hundreds of
 *    metres inside the mountain before anything is met: the fault this closes;
 *  - the same hash at every control tick with every tile about the descent resident and loaded on demand;
 *  - no step: along a track from a plain into the mountains at 1.5 km of radar altitude the trigger, and with it
 *    the blended height a member reads, changes continuously: per tick by no more than the stated bound.
 * Skipped without the baked tiles.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { DEFAULT_UNIVERSE_RULES, TICKS_PER_SECOND } from '@/core/contracts/net';
import type { SimEvent } from '@/core/contracts/sim';
import { latLonToDir } from '@/core/geo/cubeSphere';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { createBodySystem, type BodySystem } from '@/sim/bodies/bodySystem';
import { utOfTick } from '@/sim/clock';
import { BodyFrames, comStateOf, createIsland, HAND_OVER_FROM, HAND_OVER_TO, IslandEnv, REGIME_GROUND_MARGIN, regimeAltitude, type GroundOptions } from '@/sim/island';
import { assembleVessel, seededCraftIds, structureOf, type Vessel } from '@/sim/vessel';
import type { TerrainAuthority } from '@/terrain';
import { createRealTerrain, loadLibrary, repoRoot } from '../../../tools/sim/realWorld';
import { TICK0, VEHICLE } from './helpers';
import { hasTiles } from './lazyGround';

const RULES = DEFAULT_UNIVERSE_RULES;
const H = RULES.terrain.requestRadarAltitude;
const DEG = Math.PI / 180;
const DT = 1 / TICKS_PER_SECOND;
const CONTACT: readonly SimEvent['type'][] = ['touchdown', 'partDestroyed', 'explosion', 'crewLost', 'vesselRemoved'];

function capsule(defs: DefLibrary, craftId: string, r: Vec3, v: Vec3): Vessel {
  const vessel = assembleVessel(defs, VEHICLE, { stagesAlreadyFired: 7, craft: { craftId, joinedTick: TICK0, ids: seededCraftIds() } });
  vessel.r = v3.clone(r);
  vessel.v = v3.clone(v);
  vessel.hold = null;
  vessel.surface = 'none';
  vessel.anchor = null;
  return vessel;
}

describe.skipIf(!hasTiles('earth', 'moon'))('the trigger of the terrain regime by place', () => {
  let defs: DefLibrary;
  let system: BodySystem;
  let scout: TerrainAuthority;
  beforeAll(async () => {
    defs = await loadLibrary();
    system = createBodySystem(defs);
    scout = await createRealTerrain(defs);
  });

  /** Where, within `reach` metres of a place, the real ground stands highest above the stable surface (the scout has the detail there afterwards, under the slot). */
  async function highestAbove(bodyId: string, about: Vec3, reach: number, slot: string): Promise<{ dir: Vec3; above: number }> {
    const radius = system.body(bodyId).radius;
    await scout.loadDisc(bodyId, about, reach + 1500, slot);
    const east = v3.normalize(v3.cross({ x: 0, y: 0, z: 1 }, about));
    const north = v3.cross(about, east);
    let best = { dir: about, above: -Infinity };
    const n = Math.round(reach / 100);
    for (let i = -n; i <= n; i++) {
      for (let j = -n; j <= n; j++) {
        const dir = v3.normalize(v3.add(about, v3.add(v3.scale(east, (i * 100) / radius), v3.scale(north, (j * 100) / radius))));
        const above = scout.heightAt(bodyId, dir, 2) - scout.stableHeightAt(bodyId, dir, 0);
        if (above > best.above) best = { dir, above };
      }
    }
    return best;
  }

  interface Descent {
    events: SimEvent[];
    hashes: string[];
    /** The least height of the centre of mass above the collision surface under it at the start of a step, up to the step of the first contact, m. */
    least: number;
    /** That height, and the speed over the ground, at the start of the step of the first contact. */
    atContact: number;
    speedAtContact: number;
    requests: number;
    bounding: number;
  }
  /**
   * The crewed capsule let fall onto `target` (body-fixed) from `aboveStable` metres over the stable surface, at
   * rest over the ground but for 30 m/s of descent; a host's loop (the terrain the island asks for is awaited).
   * `resident`: every tile about the descent is in the island's provider from the start. `ground`: the host's own
   * bound. The heights it is measured against are the scout's (another provider, with the detail loaded there).
   */
  async function descend(bodyId: string, target: Vec3, aboveStable: number, resident: boolean, ground?: GroundOptions): Promise<Descent> {
    const terrain = await createRealTerrain(defs);
    if (resident) await terrain.loadDisc(bodyId, target, 6000, 'test:resident');
    const info = system.body(bodyId);
    const up = quat.rotate(system.orientation(bodyId, utOfTick(TICK0)), target);
    const r = v3.scale(up, info.radius + scout.stableHeightAt(bodyId, target, 0) + aboveStable);
    const island = createIsland({ defs, system, terrain, rules: RULES, ...(ground ? { ground } : {}) }, { id: 'd', tick: TICK0, bodyId });
    const vessel = capsule(defs, 'alpha', r, v3.addScaled(v3.cross(info.spin, r), up, -30));
    const bounding = structureOf(vessel).boundingRadius;
    island.add(vessel, { pilot: 'p', attended: true });
    const out: Descent = { events: [], hashes: [], least: Infinity, atContact: NaN, speedAtContact: NaN, requests: 0, bounding };
    let after = 0;
    for (let k = 0; k < 9000 && island.members.length > 0 && after < 240; k++) {
      if (island.terrainPending() !== null) {
        out.requests++;
        for (let p = island.terrainPending(); p !== null; p = island.terrainPending()) await p;
      }
      const m = island.member('alpha');
      let gap = NaN;
      let speed = NaN;
      if (m && Number.isNaN(out.atContact)) {
        const com = comStateOf(m.vessel);
        const dirFixed = quat.rotateInv(system.orientation(bodyId, island.ut), v3.normalize(com.r));
        gap = v3.len(com.r) - info.radius - scout.heightAt(bodyId, dirFixed);
        speed = v3.len(v3.sub(com.v, v3.cross(info.spin, com.r)));
        if (gap < out.least) out.least = gap;
      }
      const report = island.step();
      if (report.held) continue;
      for (const e of report.events) out.events.push(e);
      if (Number.isNaN(out.atContact) && report.events.some((e) => CONTACT.includes(e.type))) {
        out.atContact = gap;
        out.speedAtContact = speed;
      }
      if (!Number.isNaN(out.atContact)) after++;
      if (island.tick % 4 === 0) out.hashes.push(island.hash());
    }
    return out;
  }

  /** The descent ended in contact AT the ground: never under it by more than a step's travel, and not above it either. */
  function expectContactAtTheGround(d: Descent, what: string): void {
    expect(d.events.some((e) => e.type === 'touchdown' || e.type === 'partDestroyed'), `${what}: contact`).toBe(true);
    const travel = d.speedAtContact * DT;
    // never below the ground: the centre of mass is above the collision surface at the start of every step, the one of the first contact included
    expect(d.least, `${what}: the deepest the centre of mass came before the first contact`).toBeGreaterThan(-travel);
    // and AT it: the first contact is made within the craft's own size and one step's travel of the surface
    expect(d.atContact, `${what}: the height of the centre of mass at the first contact`).toBeLessThan(d.bounding + travel + 0.5);
  }

  it.each([
    ['K2', 35.88, 76.51],
    ['Dhaulagiri', 28.7, 83.49],
  ] as const)('the Earth, %s: a descent onto ground that stands more than 2 km above the stable surface meets it at the ground', async (name, latDeg, lonDeg) => {
    const peak = await highestAbove('earth', latLonToDir(latDeg * DEG, lonDeg * DEG), 3000, `test:${name}`);
    // the fault's condition: real ground the rules' 2 km alone answers from the stable surface (wholly above 0.9 x 2 km, in part down to 0.65 x 2 km)
    expect(peak.above).toBeGreaterThan(HAND_OVER_FROM * H);
    const bound = scout.stableSurfaceBoundAt('earth', peak.dir, 0)!;
    expect(bound).toBeGreaterThanOrEqual(peak.above);
    const trigger = regimeAltitude(new BodyFrames(system, scout).base('earth'), H, 2, peak.dir);
    expect(trigger).toBeCloseTo((bound + REGIME_GROUND_MARGIN) / HAND_OVER_TO, 9);
    expect(HAND_OVER_TO * trigger).toBeGreaterThan(peak.above);
    const d = await descend('earth', peak.dir, trigger + 300, false);
    expectContactAtTheGround(d, name);
    expect(d.requests).toBeGreaterThan(0);
    console.info(`earth, ${name}: the ground stands ${peak.above.toFixed(0)} m above the stable surface, the bound there ${bound.toFixed(0)} m, the regime from ${trigger.toFixed(0)} m; first contact with the centre of mass ${d.atContact.toFixed(2)} m above the surface at ${d.speedAtContact.toFixed(0)} m/s (least before it ${d.least.toFixed(2)} m)`);
  }, 600_000);

  it('the Earth, K2 on the rules altitude alone (the bound null, as it was): the craft is hundreds of metres inside the mountain before anything is met', async () => {
    const peak = await highestAbove('earth', latLonToDir(35.88 * DEG, 76.51 * DEG), 3000, 'test:K2');
    const trigger = regimeAltitude(new BodyFrames(system, scout).base('earth'), H, 2, peak.dir);
    const old = await descend('earth', peak.dir, trigger + 300, false, { stableSurfaceBound: () => null });
    expect(old.least).toBeLessThan(-300);
    console.info(`earth, K2, the rules' altitude alone: the centre of mass came ${(-old.least).toFixed(0)} m under the collision surface before the first contact`);
  }, 600_000);

  it("the Moon's worst place outside its polar pattern: a descent meets the ground at the ground", async () => {
    const record = JSON.parse(readFileSync(path.join(repoRoot, 'tools', 'bodies', 'sources', 'terrain-bounds-home.json'), 'utf8')) as { bodies: { moon: { worst: { latDeg: number; lonDeg: number; bound: number }[] } } };
    const place = record.bodies.moon.worst.find((w) => Math.abs(w.latDeg) < 87);
    expect(place).toBeDefined();
    const peak = await highestAbove('moon', latLonToDir(place!.latDeg * DEG, place!.lonDeg * DEG), 3000, 'test:moon');
    const bound = scout.stableSurfaceBoundAt('moon', peak.dir, 0)!;
    expect(bound).toBeGreaterThanOrEqual(peak.above);
    const trigger = regimeAltitude(new BodyFrames(system, scout).base('moon'), H, 2, peak.dir);
    const d = await descend('moon', peak.dir, trigger + 300, false);
    expectContactAtTheGround(d, 'the Moon');
    console.info(`moon, ${place!.latDeg} ${place!.lonDeg}: the ground stands ${peak.above.toFixed(0)} m above the stable surface, the bound there ${bound.toFixed(0)} m, the regime from ${trigger.toFixed(0)} m; first contact ${d.atContact.toFixed(2)} m above the surface at ${d.speedAtContact.toFixed(0)} m/s (least ${d.least.toFixed(2)} m)`);
  }, 600_000);

  it('the descent onto K2: the same hash at every control tick with every tile about it resident and loaded on demand', async () => {
    const peak = await highestAbove('earth', latLonToDir(35.88 * DEG, 76.51 * DEG), 3000, 'test:K2');
    const trigger = regimeAltitude(new BodyFrames(system, scout).base('earth'), H, 2, peak.dir);
    const all = await descend('earth', peak.dir, trigger + 300, true);
    const onDemand = await descend('earth', peak.dir, trigger + 300, false);
    expect(onDemand.requests).toBeGreaterThan(0);
    expect(onDemand.hashes.length).toBeGreaterThan(300);
    expect(onDemand.hashes.length).toBe(all.hashes.length);
    const first = onDemand.hashes.findIndex((h, i) => h !== all.hashes[i]);
    expect(first, `first control tick at which the two differ: ${first}`).toBe(-1);
  }, 600_000);

  it('no step: from a plain into the mountains at 1.5 km over the stable surface the trigger and the height a member reads change continuously', async () => {
    // From the Tarim basin (38.6 N 77.0 E: a plain) south to K2, 240 m/s over the ground: a great circle, a point a tick.
    const from = latLonToDir(38.6 * DEG, 77.0 * DEG);
    const to = latLonToDir(35.88 * DEG, 76.51 * DEG);
    const info = system.body('earth');
    const arc = Math.acos(v3.dot(from, to));
    const normal = v3.normalize(v3.cross(from, to));
    const tangent = v3.cross(normal, from);
    const at = (angle: number): Vec3 => v3.add(v3.scale(from, Math.cos(angle)), v3.scale(tangent, Math.sin(angle)));
    // the detail the regime would have asked for along the track
    const slots = Math.ceil((arc * info.radius) / 20_000);
    for (let k = 0; k <= slots; k++) await scout.loadDisc('earth', at((arc * k) / slots), 16_000, `test:track:${k}`);
    const frames = new BodyFrames(system, scout);
    const base = frames.base('earth');
    const env = new IslandEnv(scout, H);
    const record = JSON.parse(readFileSync(path.join(repoRoot, 'tools', 'bodies', 'sources', 'terrain-bounds-home.json'), 'utf8')) as { bodies: { earth: { field: { changePerMetreOfGround: number } } } };
    const perMetre = record.bodies.earth.field.changePerMetreOfGround;
    const speed = 240;
    const stepGround = speed * DT;
    const count = Math.floor((arc * info.radius) / stepGround);
    const radar = 1500;
    const band = 30;
    const ut = utOfTick(TICK0);
    const q = system.orientation('earth', ut);
    let last: { trigger: number; share: number; read: number; stable: number; fine: number } | null = null;
    let lowest = Infinity;
    let highest = 0;
    let most = 0;
    let mostTrigger = 0;
    let mostRead = 0;
    for (let k = 0; k <= count; k++) {
      const dir = at((k * stepGround) / info.radius);
      const stable = scout.stableHeightAt('earth', dir, band);
      const fine = scout.heightAt('earth', dir, band);
      const trigger = regimeAltitude(base, H, band, dir);
      // the member's environment, as the island aims it: 1.5 km over the stable surface under it
      frames.aim(env, 'earth', v3.scale(quat.rotate(q, dir), info.radius + stable + radar), ut);
      const read = env.terrainHeight(dir, band);
      const share = Math.min(1, Math.max(0, (HAND_OVER_FROM * trigger - radar) / ((HAND_OVER_FROM - HAND_OVER_TO) * trigger)));
      // what the member reads is the blend of the two surfaces by the trigger under it
      expect(Math.abs(read - (stable + share * (fine - stable)))).toBeLessThan(1e-6);
      if (last !== null) {
        // the trigger itself: by no more than the bound's change per metre of ground allows
        const dTrigger = Math.abs(trigger - last.trigger);
        expect(dTrigger).toBeLessThanOrEqual((perMetre * stepGround) / HAND_OVER_TO + 1e-9);
        // what the trigger's change moves the reading by, beyond the two surfaces' own change under the track:
        // (fine - stable) x the change of the share, and the share changes by at most 4 radar / trigger^2 per metre of trigger
        const moved = Math.abs((share - last.share) * (fine - stable));
        const allowed = ((4 * radar) / Math.min(trigger, last.trigger) ** 2) * dTrigger * Math.abs(fine - stable) + 1e-9;
        expect(moved).toBeLessThanOrEqual(allowed);
        if (moved > most) most = moved;
        if (dTrigger > mostTrigger) mostTrigger = dTrigger;
        const dRead = Math.abs(read - last.read);
        if (dRead > mostRead) mostRead = dRead;
      }
      if (trigger < lowest) lowest = trigger;
      if (trigger > highest) highest = trigger;
      last = { trigger, share, read, stable, fine };
    }
    // the track does cross the edge of a region of high bound: the rules' altitude on the plain, twice that in the mountains
    expect(lowest).toBe(H);
    expect(highest).toBeGreaterThan(2 * H);
    // no step: a tick moves the reading by less than the ground itself does under a craft at this speed (0.3 m a tick is a slope of 15 %)
    expect(most).toBeLessThan(0.3);
    console.info(
      `earth, Tarim to K2 at ${speed} m/s, ${count} ticks: the trigger from ${lowest.toFixed(0)} to ${highest.toFixed(0)} m, at most ${mostTrigger.toFixed(4)} m a tick (allowed ${((perMetre * stepGround) / HAND_OVER_TO).toFixed(4)}); ` +
        `the reading moves by at most ${most.toFixed(4)} m a tick from the trigger's change (${(most * 4).toFixed(3)} m a pilot tick), ${mostRead.toFixed(3)} m a tick in all`,
    );
  }, 600_000);
});

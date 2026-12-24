/**
 * `FlightSession.universe`, `.stores` and `.planning` of the LocalSession over the universe, and the seat
 * (hand-off 1.G items 2, 3, 4 and 7): spawning on the pads of both sites (Practice has its own pads and never
 * queues), the class rule's refusal with its reason, attach, detach and cycling within the rules' seat reach,
 * a vessel nobody can be seated in, the time requests of a universe of one, the stores the menu, the map and
 * the HUD read (JSON-shaped: no tick is Infinity or NaN), and the in-process planning service.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { presentableVehicleIds } from '@/core/access/presentable';
import type { DefLibrary } from '@/core/contracts/defs';
import { padLimitsOf, padLocationOf } from '@/core/defs/sites';
import type { CensusEntry } from '@/core/contracts/net';
import type { PlanningKey, SeatResult, SpawnRequest } from '@/core/contracts/session';
import type { SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import type { TerrainProvider } from '@/core/contracts/terrain';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { createLocalSession, type LocalUniverseSession } from '@/session';
import { analyzeVehicle } from '@/sim/vessel/analyze';
import { orbiter } from '../sim-island/helpers';
import { comState, controls, flatTerrain, loadLibrary, orbitScenario, withScenario } from './fixtures';
import { inconsistencies } from './helpers';
import { fliesFromPad } from '@/universe/kinds';

const TPS = 120;
const CAPSULE = 7;
const PILOT = 'local';
const RANK = { light: 0, medium: 1, heavy: 2 } as const;

let defs: DefLibrary;
let terrain: TerrainProvider;
let muEarth: number;
let rEarth: number;

beforeAll(async () => {
  const base = await loadLibrary();
  defs = withScenario(base, orbitScenario(base.scenarios['lunar-direct']!, 't-orbit', 'earth', 300_000, 300_000, CAPSULE));
  terrain = flatTerrain(defs, { earth: 21.62, moon: -1900 });
  muEarth = defs.bodies['earth']!.mu;
  rEarth = defs.bodies['earth']!.radius;
});

async function session(scenarioId: string): Promise<LocalUniverseSession> {
  const sim = createLocalSession(defs, scenarioId, { terrain });
  await sim.ready;
  return sim;
}

const active = (s: SimSnapshot): VesselSnapshot => s.vessels.find((v) => v.id === s.activeVesselId)!;
const byId = (s: SimSnapshot, id: string): VesselSnapshot | undefined => s.vessels.find((v) => v.id === id);
const ok = (r: SeatResult): Extract<SeatResult, { ok: true }> => {
  expect(r).toMatchObject({ ok: true });
  return r as Extract<SeatResult, { ok: true }>;
};
const no = (r: SeatResult): Extract<SeatResult, { ok: false }> => {
  expect(r.ok).toBe(false);
  return r as Extract<SeatResult, { ok: false }>;
};
const request = (vehicleId: string, site: string, pad: string, name = 'Test craft'): SpawnRequest => ({ vehicleId, site, pad, slot: { kind: 'live' }, name });
/** The pads of a site that take the vehicle: its mass and diameter (`analyzeVehicle`) within the limits of the pad (its class's in the rules, or the pad's own). */
function padsFor(site: string, vehicleId: string): string[] {
  const rules = defs.rules!['local']!;
  const caps = analyzeVehicle(defs, defs.vehicles[vehicleId]!, { rules, launchBodyId: defs.sites[site]!.bodyId });
  return defs.sites[site]!.pads.filter((p) => caps.massWet <= padLimitsOf(p, rules).maxLiftoffMass && caps.diameter <= padLimitsOf(p, rules).maxDiameter).map((p) => p.id);
}
const padFor = (site: string, vehicleId: string): string => padsFor(site, vehicleId)[0]!;
/** Every number of a value, with its path: a document a wire or a file carries has no Infinity and no NaN in it. */
function nonFinite(value: unknown, at = ''): string[] {
  if (typeof value === 'number') return Number.isFinite(value) ? [] : [`${at} = ${value}`];
  if (Array.isArray(value)) return value.flatMap((x, i) => nonFinite(x, `${at}[${i}]`));
  if (value instanceof Map) return [...value].flatMap(([k, x]) => nonFinite(x, `${at}.${String(k)}`));
  if (value !== null && typeof value === 'object') return Object.entries(value).flatMap(([k, x]) => nonFinite(x, `${at}.${k}`));
  return [];
}

describe('universe.spawn in Practice', () => {
  it('every vehicle of the fleet, the presentable ones among them, at either site: assembled on a pad that takes it, the pilot seated in it at once, nothing ever waits; a craft never flown to is rolled back by the next launch', async () => {
    const sim = await session('t-orbit');
    const u = sim.directory;
    const vehicles = Object.keys(defs.vehicles).filter((id) => fliesFromPad(defs.vehicles[id])).sort();
    expect(vehicles.length).toBeGreaterThanOrEqual(8);
    expect(presentableVehicleIds(defs).length).toBeGreaterThan(0);
    for (const id of presentableVehicleIds(defs)) expect(vehicles).toContain(id);
    const sites = Object.keys(defs.sites).sort();
    expect(sites.length).toBe(2);
    let previous: string | null = null;
    let launched = 0;
    for (const site of sites) {
      for (const vehicleId of vehicles) {
        const pad = padFor(site, vehicleId);
        expect(sim.stores.launchQueue.get()).toBeNull();
        const answer = ok(await sim.universe.spawn(request(vehicleId, site, pad, `Craft ${++launched}`)));
        // At once, on the live clock, and nothing of it waited: the store is null and a cancel finds nothing.
        expect(answer.clockId).toBe('live');
        expect(sim.stores.launchQueue.get()).toBeNull();
        expect(await sim.universe.cancelSpawn()).toMatchObject({ ok: false, reason: expect.stringMatching(/No launch request is waiting/) as unknown as string });
        const s = sim.peek();
        expect(s.activeVesselId).toBe(answer.vesselId);
        const v = active(s);
        expect(v).toMatchObject({ name: `Craft ${launched}`, vehicleId, bodyId: defs.sites[site]!.bodyId, situation: 'prelaunch', translationMode: 'landed', presence: 'solid' });
        expect(sim.island.member(v.id)).toMatchObject({ pilot: PILOT, attended: true });
        // It stands on the pad it was asked for: on the ground, at the pad's place of the site.
        const where = padLocationOf(defs.sites[site]!, pad);
        expect(Math.abs(s.readouts.latitude - (where.latDeg * Math.PI) / 180)).toBeLessThan(2e-5);
        expect(Math.abs(s.readouts.longitude - (where.lonDeg * Math.PI) / 180)).toBeLessThan(2e-5);
        expect(s.readouts.altitudeRadar).toBeLessThan(200);
        // The directory: a row of the account's, attended on the live clock, with command; the pads store has it on that pad, held for a seat not yet flown to.
        expect(u.vessels.get(answer.vesselId)).toMatchObject({ status: 'attended', clockId: 'live', landed: true });
        expect(u.pilots.get(PILOT)).toMatchObject({ vesselId: answer.vesselId, clockId: 'live' });
        sim.universe.subscribe({ padSites: [site] });
        const state = sim.stores.pads.get().find((p) => p.padId === pad)!;
        expect(state).toMatchObject({ siteId: site, state: 'reserved', accountId: PILOT, vesselId: answer.vesselId, nextCohortTick: null });
        // The craft of the launch before, never flown to, went back to the hangar: gone from the universe and from the snapshot.
        if (previous !== null) {
          expect(u.vessels.has(previous)).toBe(false);
          expect(byId(s, previous)).toBeUndefined();
        }
        expect(inconsistencies(sim)).toEqual([]);
        previous = answer.vesselId;
      }
    }
    expect(launched).toBe(vehicles.length * 2);
    // The last one flies: a live input is the session's flying to it; the pad is occupied, and free once the craft has
    // CLEARED it (the rules' pads.clearAltitude over it; until then the pad was free once
    // the craft had left its clamps, and 150 m up it was free).
    const last = previous!;
    sim.setControls(controls({ throttle: 1 }));
    expect(sim.commands.stage().ok).toBe(true);
    const padId = sim.stores.pads.get().find((p) => p.vesselId === last)!.padId;
    const padState = () => sim.stores.pads.get().find((p) => p.padId === padId);
    expect(padState()).toMatchObject({ state: 'occupied', vesselId: last });
    for (let k = 0; k < 30 * TPS && sim.peek().readouts.altitudeRadar < 150; k++) sim.step();
    expect(sim.peek().readouts.altitudeRadar).toBeGreaterThan(100);
    expect(padState(), '150 m up it still stands on its pad').toMatchObject({ state: 'occupied', vesselId: last });
    for (let k = 0; k < 120 * TPS && padState()?.state !== 'free'; k++) sim.step();
    expect(padState()).toMatchObject({ state: 'free', vesselId: null, freeAtTick: null });
    expect(sim.peek().readouts.altitudeAsl).toBeGreaterThan(defs.rules!['local']!.pads.clearAltitude);
    expect(inconsistencies(sim)).toEqual([]);
  }, 120_000);

  it('a vehicle too large for the class of the pad is refused with the reason and a pad that takes it; so are an unknown site, pad or vehicle and a slot that is not now; nothing changes', async () => {
    const sim = await session('t-orbit');
    const heavy = Object.keys(defs.vehicles)
      .filter((id) => fliesFromPad(defs.vehicles[id]))
      .map((id) => ({ id, caps: analyzeVehicle(defs, defs.vehicles[id]!, { rules: defs.rules!['local']! }) }))
      .sort((a, b) => b.caps.massWet - a.caps.massWet)[0]!;
    expect(heavy.caps.padClass).not.toBe('light');
    const light = defs.sites['ka-lae']!.pads.find((p) => p.class === 'light')!;
    const before = sim.stateHash();
    const refusal = no(await sim.universe.spawn(request(heavy.id, 'ka-lae', light.id)));
    expect(refusal.reason).toMatch(/is too large for .*: this light pad takes \d+ t and [\d.]+ m$/);
    expect(refusal.reason).toContain(defs.vehicles[heavy.id]!.name);
    // The alternative is a pad of the site whose class takes it.
    expect(refusal.alternative).toMatchObject({ site: 'ka-lae', slot: { kind: 'live' } });
    const offered = defs.sites['ka-lae']!.pads.find((p) => p.id === (refusal.alternative as { pad: string }).pad)!;
    expect(RANK[offered.class]).toBeGreaterThanOrEqual(RANK[heavy.caps.padClass]);
    expect(padsFor('ka-lae', heavy.id)).toContain(offered.id);
    expect(no(await sim.universe.spawn(request(heavy.id, 'nowhere', 'lc-1'))).reason).toMatch(/No such site/);
    expect(no(await sim.universe.spawn(request(heavy.id, 'ka-lae', 'lc-99'))).reason).toMatch(/has no pad lc-99/);
    expect(no(await sim.universe.spawn(request('no-such-rocket', 'ka-lae', 'lc-1'))).reason).toMatch(/No such vehicle/);
    const later = no(await sim.universe.spawn({ ...request(heavy.id, 'ka-lae', offered.id), slot: { kind: 'cohort', tick: sim.tick + 36_000 } }));
    expect(later.reason).toMatch(/Practice launches now/);
    expect(later.alternative).toEqual({ site: 'ka-lae', pad: offered.id, slot: { kind: 'live' } });
    expect(sim.stateHash()).toBe(before);
    expect(sim.stores.launchQueue.get()).toBeNull();
    expect(sim.peek().vessels).toHaveLength(1);
    // And the offered pad takes it.
    ok(await sim.universe.spawn(request(heavy.id, 'ka-lae', offered.id)));
  });

  // (THE PRACTICE LAUNCH QUEUE'S CASE IS GONE - request session-switch-14, the lead's ruling (a) of 2026-12-08: a launch
  // from the seat leaves it, and the craft on its pad goes back to the hangar at the commit point. It was built on a
  // state no LocalSession can reach any more - one pilot holding two pads, a flown craft she had left standing on its
  // pad - so no launch of a LocalSession waits for its pad (`ClientStores.launchQueue` is always null there:
  // tests/unit/session/leaveOnPad.test.ts). The queue is a shared universe's, and its cases are tests/universe's.)

  it('a craft on its pad holds no pad against a launch from its seat (request session-switch-14: flown or not): asked for the pad it stands on, the new craft stands there at once and the old one went back to the hangar', async () => {
    const sim = await session('lunar-direct');
    sim.universe.subscribe({ padSites: ['ka-lae'] });
    const heaviest = sim.scenario.vehicle;
    const heavyPads = padsFor('ka-lae', heaviest).filter((id) => id !== sim.stores.pads.get().find((p) => p.vesselId === sim.active!.id)!.padId);
    expect(heavyPads.length).toBeGreaterThan(0);
    const padOf = (vesselId: string): string | undefined => sim.stores.pads.get().find((p) => p.vesselId === vesselId)?.padId;
    const first = ok(await sim.universe.spawn(request(heaviest, 'ka-lae', heavyPads[0]!, 'Never flown')));
    const again = ok(await sim.universe.spawn(request(heaviest, 'ka-lae', heavyPads[0]!, 'In its place')));
    expect(sim.stores.launchQueue.get()).toBeNull();
    expect(padOf(again.vesselId)).toBe(heavyPads[0]);
    expect(sim.directory.vessels.has(first.vesselId)).toBe(false);
    expect(v3.dist(byId(sim.peek(), again.vesselId)!.r, active(sim.peek()).r)).toBe(0);
    expect(inconsistencies(sim)).toEqual([]);
  });
});

describe('the seat: attach, detach, cycling, and a vessel nobody can be seated in', () => {
  /** The low-orbit session with a second ship of the pilot's `gap` metres from the first. */
  async function two(gap: number): Promise<{ sim: LocalUniverseSession; first: string }> {
    const sim = await session('t-orbit');
    const own = comState(active(sim.peek()));
    const second = orbiter(defs, 'second', CAPSULE, muEarth, rEarth + 300_000);
    second.name = 'Second';
    second.r = v3.add(active(sim.peek()).r, v3.scale(v3.normalize(v3.cross(own.r, own.v)), gap));
    second.v = v3.clone(active(sim.peek()).v);
    second.q = quat.clone(active(sim.peek()).q);
    sim.addVessel(second, 'earth');
    for (let k = 0; k < 8; k++) sim.step();
    return { sim, first: sim.active!.id };
  }

  it('detach leaves the seat (U16), the clock goes on and nothing steers; attach takes it again; a craft out of reach is attached to from anywhere', async () => {
    const { sim, first } = await two(60_000);
    const u = sim.directory;
    sim.commands.setSasEnabled(true);
    sim.setControls(controls({ throttle: 0.5 }));
    for (let k = 0; k < 4; k++) sim.step();
    expect(await sim.universe.detach()).toEqual({ ok: true });
    expect(u.pilots.get(PILOT)).toMatchObject({ vesselId: null });
    expect(u.vessels.get(first)!.status).not.toBe('attended');
    expect(await sim.universe.detach()).toMatchObject({ ok: false, reason: 'The session has no seat' });
    // The craft is in view still, its throttle closed by the leave; the clock goes on; controls given now steer nothing.
    const tick = sim.tick;
    sim.setControls(controls({ throttle: 1 }));
    for (let k = 0; k < 240; k++) sim.step();
    expect(sim.tick).toBe(tick + 240);
    expect(byId(sim.peek(), first)!.thrust).toBe(0);
    expect(inconsistencies(sim)).toEqual([]);
    // The other craft of the account, 60 km off (beyond the seat reach of a cycle): attached to from the menu.
    expect(sim.commands.cycleActiveVessel(1).ok).toBe(false);
    const taken = ok(await sim.universe.attach('second'));
    expect(taken).toEqual({ ok: true, vesselId: 'second', clockId: 'live' });
    expect(sim.peek().activeVesselId).toBe('second');
    expect(u.vessels.get('second')).toMatchObject({ status: 'attended', clockId: 'live' });
    expect(sim.island.member('second')).toMatchObject({ pilot: PILOT, attended: true });
    // And back, to the craft it left; a clock other than the live one does not exist in Practice.
    expect(no(await sim.universe.attach(first, 'c-other'))).toMatchObject({ reason: 'Practice has one clock, the live clock', alternative: { clockId: 'live' } });
    ok(await sim.universe.attach(first));
    expect(sim.peek().activeVesselId).toBe(first);
    expect(no(await sim.universe.attach('nobody')).reason).toMatch(/No such vessel/);
    for (let k = 0; k < 16; k++) sim.step();
    expect(inconsistencies(sim)).toEqual([]);
  });

  it("cycling takes the seat of another craft of the pilot's within the rules' seat reach, and not beyond it", async () => {
    const reach = defs.rules!['local']!.claim.seatReach;
    const near = await two(reach * 0.5);
    expect(near.sim.commands.cycleActiveVessel(1)).toEqual({ ok: true });
    expect(near.sim.peek().activeVesselId).toBe('second');
    expect(near.sim.directory.pilots.get(PILOT)).toMatchObject({ vesselId: 'second' });
    expect(near.sim.snapshot().events.some((e) => e.type === 'activeVesselChanged' && e.vesselId === 'second' && e.previousVesselId === near.first)).toBe(true);
    expect(near.sim.commands.cycleActiveVessel(-1)).toEqual({ ok: true });
    expect(near.sim.peek().activeVesselId).toBe(near.first);
    expect(inconsistencies(near.sim)).toEqual([]);
    const far = await two(reach * 1.5);
    expect(far.sim.commands.cycleActiveVessel(1)).toMatchObject({ ok: false, reason: 'No other controllable vessel in range' });
    expect(far.sim.peek().activeVesselId).toBe(far.first);
  });

  it('a vessel nobody can be seated in: attaching to it is refused and the pilot keeps the seat it has; cycling never offers it; when the pilot craft is gone the session follows the piece without a seat', async () => {
    const sim = await session('qa-leo');
    const u = sim.directory;
    const own = sim.active!.id;
    expect(sim.commands.stage().ok).toBe(true);
    for (let k = 0; k < 1200 && sim.peek().vessels.length < 2; k++) sim.step();
    const piece = sim.peek().vessels.find((v) => v.id !== own)!;
    expect(piece.controllable).toBe(false);
    // U8b: the directory seats an account only in a craft of its own with command. The refusal changes nothing.
    sim.setControls(controls({ throttle: 0.3 }));
    const hash = sim.stateHash();
    const island = sim.island.hash();
    expect(no(await sim.universe.attach(piece.id))).toEqual({ ok: false, reason: 'Not a craft of this account with a command part', alternative: null });
    expect(sim.stateHash()).toBe(hash);
    expect(sim.island.hash()).toBe(island);
    expect(u.pilots.get(PILOT)).toMatchObject({ vesselId: own });
    expect(sim.island.seatOf(PILOT)!.controls.throttle).toBeCloseTo(0.3, 4);
    expect(sim.commands.cycleActiveVessel(1)).toMatchObject({ ok: false });
    expect(sim.peek().activeVesselId).toBe(own);
    // The pilot's craft is gone (the directory removes it): the session follows the piece that is left, without a seat.
    sim.setControls(controls());
    u.remove(own, 'destroyed', true);
    sim.universeHost.settle();
    for (let k = 0; k < 8; k++) sim.step();
    const s = sim.peek();
    // WATCHED IS NOT SEATED (the lead's decision after review 2, finding 7): the piece is what the view follows, and
    // it is nobody's vessel: no vessel is named as flown, and the blocks of the seat are the neutral ones.
    expect(s.followedVesselId).toBe(piece.id);
    expect(s.activeVesselId).toBeNull();
    expect(byId(s, piece.id)).toMatchObject({ controllable: false });
    expect(s.appliedControls).toEqual(controls());
    expect(s.readouts.altitudeAsl).toBe(0);
    expect(s.staging).toEqual({ nextStage: 0, stages: [], lockout: false });
    expect(s.patches).toEqual({ current: [], planned: [] });
    expect(byId(s, own)).toBeUndefined();
    expect(u.pilots.get(PILOT)).toMatchObject({ vesselId: null });
    expect(s.mission).toMatchObject({ failed: true, failureReason: 'Every command part was lost' });
    // Nothing can be commanded from there, and nothing throws.
    expect(sim.commands.stage().ok).toBe(false);
    sim.setControls(controls({ throttle: 1 }));
    for (let k = 0; k < 120; k++) sim.step();
    expect(sim.universeHost.islandOfMember(piece.id)?.island.seatOf(PILOT) ?? null).toBeNull();
    expect(inconsistencies(sim)).toEqual([]);
  });
});

describe('the time requests of a universe of one', () => {
  it('warpTo runs the clock at the highest rate its situation admits and stops on the tick; jump takes a quiescent craft to a tick in one call; hold stops the clock; what needs another pilot is refused', async () => {
    const sim = await session('t-orbit');
    const c = sim.commands;
    const t0 = sim.tick;
    // warpTo: ten minutes ahead, flown by the real-time loop; it ends at 1x on exactly that tick.
    expect(c.warpTo!(t0 + 600 * TPS)).toEqual({ ok: true });
    expect(sim.peek().warp.index).toBeGreaterThan(3);
    for (let k = 0; k < 20_000 && sim.tick < t0 + 600 * TPS; k++) sim.advance(1 / 60);
    expect(sim.tick).toBe(t0 + 600 * TPS);
    expect(sim.peek().warp.index).toBe(0);
    expect(c.warpTo!(sim.tick)).toMatchObject({ ok: false });
    // jump: a quiescent craft, no event before the tick: there in one call.
    const t1 = sim.tick;
    expect(c.jump!({ tick: t1 + 3600 * TPS })).toEqual({ ok: true });
    expect(sim.tick).toBe(t1 + 3600 * TPS);
    expect(sim.directory.liveTick()).toBe(sim.tick);
    expect(c.jump!({ clockId: 'live' })).toEqual({ ok: true });
    expect(c.jump!({ clockId: 'c7' })).toMatchObject({ ok: false, reason: 'Practice has one clock, the live clock' });
    // Not while the craft burns.
    sim.setControls(controls({ throttle: 1 }));
    for (let k = 0; k < 240; k++) sim.step();
    if (active(sim.peek()).thrust > 0) {
      expect(c.jump!({ tick: sim.tick + 6000 })).toMatchObject({ ok: false, reason: expect.stringMatching(/^Cannot jump: the craft is not quiescent/) as unknown as string });
      expect(c.hold!(true)).toMatchObject({ ok: false, reason: expect.stringMatching(/^Cannot hold: the craft is not quiescent/) as unknown as string });
    }
    sim.setControls(controls());
    for (let k = 0; k < 2400 && sim.needsIntegration; k++) sim.step();
    // hold: rate 0; the frames go by and the clock stands; leaving it, the clock runs again.
    expect(c.hold!(true)).toEqual({ ok: true });
    const held = sim.tick;
    for (let k = 0; k < 120; k++) sim.advance(1 / 60);
    expect(sim.tick).toBe(held);
    expect(sim.peek().time.rate).toBe(0);
    expect(c.hold!(false)).toEqual({ ok: true });
    for (let k = 0; k < 120; k++) sim.advance(1 / 60);
    expect(sim.tick).toBeGreaterThan(held + 100);
    expect(sim.peek().time.rate).toBe(1);
    // Nobody else is here.
    for (const r of [c.link!('vega'), c.unlink!('vega'), c.follow!('vega'), c.meet!('vega', sim.tick + 100), c.askAdvance!('x')]) expect(r).toMatchObject({ ok: false, reason: expect.stringMatching(/Nobody else/) as unknown as string });
    expect(c.follow!(null)).toEqual({ ok: true });
    expect(c.replyProposal!('p1', true).ok).toBe(false);
    expect(inconsistencies(sim)).toEqual([]);
  });

  it('a jump past an event is refused, and the latest clean tick is offered in the time strip', async () => {
    const sim = await session('t-orbit');
    // A second ship of the pilot's whose conic meets the air half a revolution on: its entry is an event of the clock.
    const second = orbiter(defs, 'second', CAPSULE, muEarth, rEarth + 300_000, { x: 0, y: 0, z: 400_000 }, { x: 0, y: -100, z: 0 });
    sim.addVessel(second, 'earth');
    const event = sim.far.nextRunTick();
    expect(Number.isFinite(event)).toBe(true);
    const target = event + 600 * TPS;
    const tick = sim.tick;
    const refusal = sim.commands.jump!({ tick: target });
    expect(refusal.ok).toBe(false);
    expect(refusal.reason).toMatch(/^Cannot jump past an event \d+ s ahead: the latest clean tick is \d+$/);
    expect(sim.tick).toBe(tick);
    const offers = sim.peek().time.offers;
    expect(offers).toHaveLength(1);
    expect(offers[0]).toMatchObject({ kind: 'jump', toClockId: null });
    const clean = (offers[0] as { toTick: number }).toTick;
    expect(clean).toBeLessThan(event);
    expect(clean).toBeGreaterThan(tick);
    // The offered jump is one the session accepts, and the offer is gone once the clock has moved.
    expect(sim.commands.jump!({ tick: clean })).toEqual({ ok: true });
    expect(sim.tick).toBe(clean);
    expect(sim.peek().time.offers).toEqual([]);
  });
});

describe('the stores of a LocalSession', () => {
  it('link local, the rules in force, no launch queue, nobody else; the census has an entry per row with its patches, horizon and limit ticks as a document carries them; My Ships lists the craft of the account', async () => {
    const sim = await session('t-orbit');
    const st = sim.stores;
    expect(st.link.get()).toMatchObject({ state: 'local', rttMs: null, durableTick: null, reason: null });
    expect(st.rules.get()).toBe(sim.rules);
    expect(st.launchQueue.get()).toBeNull();
    expect(st.roster.get()).toEqual([]);
    expect(st.prompts.get()).toEqual([]);
    expect(st.assembly.get()).toBeNull();
    expect(st.presence.get().summary).toEqual({ online: 1, flying: 1, byBody: { earth: 1 }, queued: 0 });
    // A second ship whose conic meets the air, and a craft on a pad: three rows, three kinds of entry.
    const second = orbiter(defs, 'second', CAPSULE, muEarth, rEarth + 300_000, { x: 0, y: 0, z: 400_000 }, { x: 0, y: -100, z: 0 });
    second.name = 'Second';
    sim.addVessel(second, 'earth');
    const own = sim.active!.id;
    let told = 0;
    const off = st.census.subscribe(() => told++);
    const version = st.census.version;
    const pad = ok(await sim.universe.spawn(request(presentableVehicleIds(defs)[0]!, 'madrakah', padFor('madrakah', presentableVehicleIds(defs)[0]!), 'On the pad')));
    expect(st.census.version).toBeGreaterThan(version);
    expect(told).toBeGreaterThan(0);
    off();
    const census = st.census.get();
    expect([...census.keys()].sort()).toEqual([...sim.directory.vessels.keys()].sort());
    expect(st.census.get()).toBe(census);
    // No tick, and no other number, is Infinity or NaN: the census is a document.
    expect(nonFinite(census)).toEqual([]);
    expect(JSON.parse(JSON.stringify([...census.values()]))).toEqual([...census.values()]);
    const orbiting = census.get(own) as CensusEntry;
    expect(orbiting).toMatchObject({ vesselId: own, kind: 'ship', bodyId: 'earth', landed: null, ownerIds: [PILOT], reservedBy: null, limitTick: null, horizonTick: null, expiresWallMs: null });
    expect(orbiting.patches.length).toBeGreaterThan(0);
    expect(orbiting.patches[0]).toMatchObject({ bodyId: 'earth', forecast: true });
    expect(orbiting.patches[0]!.conic.e).toBeLessThan(0.01);
    expect(Number.isSafeInteger(orbiting.chainEndTick)).toBe(true);
    // The ship that will meet the air has a horizon: a tick, after its head.
    const falling = census.get('second') as CensusEntry;
    expect(falling.name).toBe('Second');
    expect(falling.clockId).toBeNull();
    expect(falling.horizonTick).not.toBeNull();
    expect(falling.horizonTick!).toBeGreaterThan(falling.headTick);
    expect(Math.abs(falling.horizonTick! - sim.far.nextRunTick())).toBeLessThan(2 * TPS);
    // The craft on its pad is at rest: no patches, where it stands, no horizon.
    const resting = census.get(pad.vesselId) as CensusEntry;
    expect(resting).toMatchObject({ patches: [], horizonTick: null, clockId: 'live', name: 'On the pad' });
    expect(resting.landed).toMatchObject({ bodyId: 'earth' });
    // The subscription narrows the census to the spheres asked for.
    sim.universe.subscribe({ censusBodies: ['moon'] });
    expect(st.census.get().size).toBe(0);
    sim.universe.subscribe({ censusBodies: ['earth', 'moon'] });
    expect(st.census.get().size).toBe(3);
    // My Ships: the craft on its pad was NEVER FLOWN and is no ship yet (`ShipRecord`: a seat on a pad, which the pads
    // store states as 'reserved'); the two that circle are, each with its orbit.
    expect(st.ships.get().map((x) => x.vesselId).sort()).toEqual([own, 'second'].sort());
    // The first live input is the session's flying to it: it is a ship from then on, flown here.
    sim.setControls(controls({ throttle: 0.001 }));
    sim.setControls(controls());
    const ships = st.ships.get();
    expect(nonFinite(ships)).toEqual([]);
    expect(ships.map((x) => x.vesselId).sort()).toEqual([own, pad.vesselId, 'second'].sort());
    expect(ships.find((x) => x.vesselId === pad.vesselId)).toMatchObject({ sessionState: 'flownHere', flownBy: PILOT, name: 'On the pad', situation: 'prelaunch', orbit: null, presence: 'solid' });
    expect(ships.find((x) => x.vesselId === own)).toMatchObject({ sessionState: 'idle', flownBy: null, bodyId: 'earth', surface: null });
    expect(ships.find((x) => x.vesselId === own)!.orbit!.periapsisAltitude).toBeGreaterThan(250_000);
    expect(ships.find((x) => x.vesselId === own)!.expiry.atWallMs).toBeNull();
    // The feed has the launch; renaming a craft is in the census and in the snapshot; an abandoned craft is gone.
    expect(st.feed.get().at(-1)).toMatchObject({ kind: 'launch', vesselIds: [pad.vesselId], provisional: false });
    expect(await sim.universe.rename(pad.vesselId, 'Renamed')).toEqual({ ok: true });
    expect(st.census.get().get(pad.vesselId)!.name).toBe('Renamed');
    expect(byId(sim.peek(), pad.vesselId)!.name).toBe('Renamed');
    expect((await sim.universe.rename('nobody', 'x')).ok).toBe(false);
    expect(await sim.universe.abandon('second')).toEqual({ ok: true });
    expect(st.census.get().has('second')).toBe(false);
    expect(byId(sim.peek(), 'second')).toBeUndefined();
    expect(st.ships.get().map((x) => x.vesselId)).not.toContain('second');
    expect(inconsistencies(sim)).toEqual([]);
    // The one the pilot sits in as well: nobody is seated then, and the universe runs on.
    expect(await sim.universe.abandon(pad.vesselId)).toEqual({ ok: true });
    for (let k = 0; k < 240; k++) sim.advance(1 / 60);
    expect(sim.peek().activeVesselId).toBeNull();
    expect(st.ships.get().map((x) => x.vesselId)).toEqual([own]);
    // In orbit as on the pad.
    expect(ok(await sim.universe.attach(own)).vesselId).toBe(own);
    expect(await sim.universe.abandon(own)).toEqual({ ok: true });
    for (let k = 0; k < 240; k++) sim.advance(1 / 60);
    expect(sim.peek().activeVesselId).toBeNull();
    expect(sim.peek().vessels).toEqual([]);
    expect(st.ships.get()).toEqual([]);
    expect(inconsistencies(sim)).toEqual([]);
  });
});

describe('the in-process planning service', () => {
  it('patches as the snapshot has them, keyed by revision; closest approaches and the proximity plot against an independent propagation; launch windows from a pad; the markers of a conic', async () => {
    const sim = await session('t-orbit');
    const p = sim.planning;
    const second = orbiter(defs, 'second', CAPSULE, muEarth, rEarth + 300_000, { x: 0, y: 0, z: 40_000 }, { x: 0, y: 0, z: 3 });
    sim.addVessel(second, 'earth');
    for (let k = 0; k < 8; k++) sim.step();
    const s = sim.peek();
    const own = active(s);
    const key: PlanningKey = { vesselId: own.id, vesselRevision: own.revision, target: { kind: 'vessel', id: 'second' }, targetRevision: sim.stores.census.get().get('second')!.revision };
    // The active vessel's patches are the snapshot's.
    const patches = await p.predictPatches({ ...key, target: null, targetRevision: 0 });
    expect(patches.current.length).toBe(s.patches.current.length);
    // (The snapshot's were predicted a few ticks ago, these from the state now: the same conic to the rounding of its elements.)
    expect(Math.abs(patches.current[0]!.conic.p / s.patches.current[0]!.conic.p - 1)).toBeLessThan(1e-9);
    expect(patches.current[0]!.endReason).toBe(s.patches.current[0]!.endReason);
    expect(patches.current[0]!.bodyId).toBe('earth');
    // A key of another revision is superseded; an unknown vessel is an error of its own.
    await expect(p.predictPatches({ ...key, vesselRevision: own.revision + 7 })).rejects.toMatchObject({ name: 'PlanningSuperseded' });
    await expect(p.closestApproaches({ ...key, targetRevision: key.targetRevision + 1 })).rejects.toMatchObject({ name: 'PlanningSuperseded' });
    await expect(p.predictPatches({ ...key, vesselId: 'nobody' })).rejects.toThrow(/no vessel/);
    // Closest approaches: against the two conics propagated by hand.
    const approaches = await p.closestApproaches(key, { count: 2 });
    expect(approaches.length).toBeGreaterThan(0);
    const a = approaches[0]!;
    expect(a.ut).toBeGreaterThanOrEqual(s.simUt);
    expect(a.self.bodyId).toBe('earth');
    expect(Math.abs(v3.dist(a.self.r, a.target.r) - a.distance)).toBeLessThan(1e-3);
    const plot = await p.proximityPlot(key, s.simUt, 6000, 601);
    expect(plot.samples).toHaveLength(601);
    expect(plot.step).toBe(10);
    const at = plot.samples[plot.closestIndex]!;
    const closest = Math.hypot(at.radial, at.along, at.cross);
    for (const x of plot.samples) expect(Math.hypot(x.radial, x.along, x.cross)).toBeGreaterThanOrEqual(closest);
    // The first sample is where the two are now: 40 km apart, across the track.
    const first = plot.samples[0]!;
    expect(Math.abs(Math.hypot(first.radial, first.along, first.cross) - v3.dist(comState(own).r, comState(byId(s, 'second')!).r))).toBeLessThan(1);
    expect(Math.abs(first.cross)).toBeGreaterThan(30_000);
    // The approach found is not farther than the closest sample of the plot inside its span.
    if (a.ut <= s.simUt + 6000) expect(a.distance).toBeLessThanOrEqual(closest + 1);
    // Launch windows from a pad of the scenario's site: toward the Moon within a month, and into the plane of the second ship within a day.
    const moon = await p.launchWindows('ka-lae', 'lc-1', { kind: 'body', id: 'moon' }, 0, s.simUt, s.simUt + 30 * 86400);
    expect(moon.length).toBeGreaterThan(0);
    for (const w of moon) {
      expect(w.ut).toBeGreaterThanOrEqual(s.simUt);
      expect(w.azimuthDeg).toBeGreaterThanOrEqual(0);
      expect(w.azimuthDeg).toBeLessThan(360);
      expect(nonFinite(w)).toEqual([]);
    }
    // (The second ship circles near the equator: the pad, 19 degrees north, never passes through its plane. A ship on a plane inclined 60 degrees: twice a day.)
    expect(await p.launchWindows('ka-lae', 'lc-1', { kind: 'vessel', id: 'second' }, key.targetRevision, s.simUt, s.simUt + 86400)).toEqual([]);
    const speed = Math.sqrt(muEarth / (rEarth + 300_000));
    sim.addVessel(orbiter(defs, 'inclined', CAPSULE, muEarth, rEarth + 300_000, v3.zero(), { x: 0, y: -0.5 * speed, z: Math.sin(Math.PI / 3) * speed }), 'earth');
    const plane = await p.launchWindows('ka-lae', 'lc-1', { kind: 'vessel', id: 'inclined' }, sim.stores.census.get().get('inclined')!.revision, s.simUt, s.simUt + 86400);
    expect(plane.length).toBeGreaterThanOrEqual(2);
    expect(plane.length).toBeLessThanOrEqual(3);
    for (const w of plane) {
      expect(w).toMatchObject({ relativeInclination: 0 });
      expect(w.azimuthDeg).toBeGreaterThanOrEqual(0);
      expect(w.azimuthDeg).toBeLessThan(360);
      expect(nonFinite(w)).toEqual([]);
    }
    // One crossing heads north of east and the other south of east: the two azimuths mirror each other about due east.
    expect(Math.abs(((plane[0]!.azimuthDeg + plane[1]!.azimuthDeg) % 360) - 180)).toBeLessThan(1);
    await expect(p.launchWindows('ka-lae', 'lc-99', { kind: 'body', id: 'moon' }, 0, s.simUt, s.simUt + 10)).rejects.toThrow(/no pad/);
    // The markers of the pilot's own conic over one revolution: its apsides among them.
    const conic = s.patches.current[0]!.conic;
    const markers = await p.describeConic('earth', conic, s.simUt, s.simUt + conic.period!, null, 0);
    expect(markers.some((m) => m.kind === 'periapsis')).toBe(true);
    expect(markers.some((m) => m.kind === 'apoapsis')).toBe(true);
    for (const m of markers) expect(m.ut).toBeGreaterThanOrEqual(s.simUt);
  });
});

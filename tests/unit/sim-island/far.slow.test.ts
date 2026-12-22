/**
 * The objects of a clock outside its island (src/sim/island/far.ts; ARCHITECTURE 6.2, 7.3).
 *  - A piece in the Reduced tier steps at 2 Hz. Whoever compares it with states of a tick, or takes it into
 *    an island at a tick, gets its state AT that tick, not at its last half-second step (fix round, finding
 *    4; request lead-12: at 11 km/s the stale state was 1,833 m behind).
 *  - The Reduced tier is for debris only (lead decision, fix round, finding 8): a vessel somebody can
 *    command, or with crew aboard, a deployed chute, a docked craft, or one the host protects, is never a
 *    2 Hz point mass. `receive` refuses it; one whose conic meets the air asks its host for a run.
 *  - A far set that a restored host makes again takes each member AS IT WAS (`adopt`, request island-core-10):
 *    the vessel by value and the fields the set kept about it, nothing decided anew. Made so at seeded points of
 *    these flights it is the live set in every field and in everything the next advances do; `add` would decide
 *    another tier in the request's two cases, which are flown here.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { PartDef } from '@/core/contracts/defs';
import type { SimEvent } from '@/core/contracts/sim';
import { hashLibrary } from '@/core/defs/hash';
import { Prng } from '@/core/math/hash';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { ceilTick, utOfTick } from '@/sim/clock';
import { BodyFrames, comStateOf, FarSet, isDebris, orbitOf, type FarObject, type FarSink, type Island, type RailsEvent } from '@/sim/island';
import { computeMassProps, createCraft, decodeVessel, encodeVessel, libraryResolver, structureOf, type Vessel } from '@/sim/vessel';
import { createPart, emptyVessel } from '@/sim/vessel/assemble';
import { viewOfFar } from '@/sim/view/host';
import { islandAt, loadLibrary, orbiter, PILOT, setup, TICK0, VEHICLE, type Setup } from './helpers';

/** What a host's store holds of one far member: the vessel by value (the vessel codec) and the fields the far set kept about it. */
interface StoredFar {
  bytes: Uint8Array;
  bodyId: string;
  tier: 'rails' | 'reduced';
  waiting: boolean;
  conic: { r0: Vec3; v0: Vec3; t0: number } | null;
  railsEvent: RailsEvent | null;
  reducedTick: number;
  bornTick: number;
  revision: number;
  order: number;
}

/** What a far set told its host, in order. */
interface FarLog {
  lines: string[];
  sink: FarSink;
}

function farLog(): FarLog {
  const lines: string[] = [];
  return {
    lines,
    sink: {
      event: (e: SimEvent) => void lines.push(`event ${JSON.stringify(e)}`),
      removed: (o, reason, ut) => void lines.push(`removed ${o.vessel.id} ${reason} ${ut}`),
      needsRun: (o, tick) => void lines.push(`needsRun ${o.vessel.id} ${tick}`),
    },
  };
}

describe('the far set', () => {
  let s: Setup;
  let mu: number;
  let radius: number;
  beforeAll(async () => {
    s = setup(await loadLibrary());
    mu = s.system.body('earth').mu;
    radius = s.system.body('earth').radius;
  });

  /** One part as a vessel of its own, on the circular orbit of `r0`, `along` metres ahead on the track. */
  function fragment(id: string, def: PartDef, r0: number, along: number): Vessel {
    const v = emptyVessel(id, def.name, createCraft(s.defs.vehicles[VEHICLE]!, { craftId: id }));
    v.parts.push(createPart(def.id, def, 'debris'));
    v.r = { x: r0, y: along, z: 0 };
    v.v = { x: 0, y: Math.sqrt(mu / r0), z: 0 };
    structureOf(v);
    return v;
  }

  function world(): { island: Island; far: FarSet; frames: BodyFrames; asked: FarObject[] } {
    const frames = new BodyFrames(s.system, s.deps.terrain);
    const asked: FarObject[] = [];
    const far = new FarSet(frames, { event: () => undefined, removed: () => undefined, needsRun: (o) => void asked.push(o) });
    return { island: islandAt(s, 'earth'), far, frames, asked };
  }

  it('a Reduced piece is compared and admitted with its state at the tick: 1.8 km ahead of a craft at orbital speed it does not join, and taken between two of its steps it is where the tick says', () => {
    const { island, far } = world();
    // 120 km up: inside the atmosphere's top, nearly no air.
    const r0 = radius + 120_000;
    island.add(orbiter(s.defs, 'alpha', 7, mu, r0), { pilot: PILOT, attended: true });
    const piece = fragment('piece', s.defs.parts['meridian-interstage-2']!, r0, 1800);
    const o = far.add(piece, 'earth', TICK0, { bornTick: TICK0, revision: 0, orbit: null, railsEvent: null, order: 1 });
    expect(o.tier).toBe('reduced');
    let joined = 0;
    for (let k = 0; k < 58; k++) {
      island.step();
      far.step(island.tick);
      if (island.tick % 4 === 0) joined += far.joinInto(island, island.tick);
    }
    // The craft moved 3.8 km in those 58 ticks; a piece read at its last step would have seemed to come within the join distance.
    expect(joined).toBe(0);
    expect(o.reducedTick).toBe(TICK0);
    // Taken now, 58 ticks after its last step: its state is the state of this tick (still 1.8 km ahead, on the same orbit).
    const taken = far.take('piece', island.tick)!;
    expect(taken.reducedTick).toBe(island.tick);
    const range = v3.dist(taken.vessel.r, island.stateOf('alpha')!.r);
    expect(Math.abs(range - 1800)).toBeLessThan(20);
    expect(v3.dist(taken.vessel.v, island.stateOf('alpha')!.v)).toBeLessThan(5);
  });

  it('only debris is reduced: a crewed capsule in the air is refused by receive and stays a member; in vacuum it leaves on its conic; a bare stage is taken either way', () => {
    const { island, far } = world();
    const low = radius + 100_000;
    island.add(orbiter(s.defs, 'alpha', 7, mu, low), { pilot: PILOT, attended: true });
    island.add(orbiter(s.defs, 'bravo', 7, mu, low, { x: 0, y: 5000, z: 0 }));
    island.add(fragment('stage', s.defs.parts['meridian-interstage-2']!, low, 9000));
    expect(isDebris(island.member('bravo')!.vessel)).toBe(false);
    expect(isDebris(island.member('stage')!.vessel)).toBe(true);
    expect(far.receive(island, 'bravo', 1)).toBeNull();
    expect(island.member('bravo')).not.toBeNull();
    const stage = far.receive(island, 'stage', 2)!;
    expect(stage.tier).toBe('reduced');
    // The host's own reasons (a target, an owner's session) protect a vessel that the structure calls debris.
    const { island: other, far: guarded } = world();
    other.add(orbiter(s.defs, 'alpha', 7, mu, low), { pilot: PILOT, attended: true });
    other.add(fragment('stage', s.defs.parts['meridian-interstage-2']!, low, 9000));
    guarded.protect = (v) => v.id === 'stage';
    expect(guarded.receive(other, 'stage', 1)).toBeNull();
    // In vacuum nothing is reduced: the capsule leaves the island on its conic, passive.
    const { island: high, far: passive } = world();
    const up = radius + 400_000;
    high.add(orbiter(s.defs, 'alpha', 7, mu, up), { pilot: PILOT, attended: true });
    high.add(orbiter(s.defs, 'bravo', 7, mu, up, { x: 0, y: 5000, z: 0 }));
    const left = passive.receive(high, 'bravo', 1)!;
    expect(left.tier).toBe('rails');
    expect(left.orbit).not.toBeNull();
  });

  it('a rails advance of the clock does not skip or freeze debris in the air: the Reduced tier carries it in its whole steps, to the state and the fate that stepping every tick gives', () => {
    const run = (advance: boolean): { after: { x: number; y: number; z: number }; fate: { reason: string; ut: number } | null } => {
      const frames = new BodyFrames(s.system, s.deps.terrain);
      let fate: { reason: string; ut: number } | null = null;
      const far = new FarSet(frames, { event: () => undefined, removed: (_o, reason, ut) => void (fate = { reason, ut }) });
      // A bare stage at 90 km at six tenths of the circular speed: it falls through the air.
      const stage = fragment('stage', s.defs.parts['meridian-interstage-2']!, radius + 90_000, 0);
      stage.v = { x: 0, y: 0.6 * Math.sqrt(mu / (radius + 90_000)), z: 0 };
      const o = far.add(stage, 'earth', TICK0, { bornTick: TICK0, revision: 0, orbit: null, railsEvent: null, order: 0 });
      expect(o.tier).toBe('reduced');
      if (advance) far.advanceTo(TICK0 + 7200);
      else for (let k = 1; k <= 7200; k++) far.step(TICK0 + k);
      const after = v3.clone(o.vessel.r);
      for (let t = TICK0 + 7200; !o.removed && t < TICK0 + 120 * 3600; ) {
        t += advance ? 120 * 300 : 1;
        if (advance) far.advanceTo(t);
        else far.step(t);
      }
      return { after, fate };
    };
    const stepped = run(false);
    const advanced = run(true);
    // A minute on it has come down kilometres, and is where the steps put it, to the bit.
    expect(radius + 90_000 - v3.len(advanced.after)).toBeGreaterThan(5_000);
    expect(advanced.after).toEqual(stepped.after);
    expect(advanced.fate).not.toBeNull();
    expect(advanced.fate).toEqual(stepped.fate);
  });

  it('a commandable craft on rails whose conic meets the air is not reduced: it waits at the entry for the run its host is asked for', () => {
    const { far, asked } = world();
    // A capsule on an ellipse from 400 km down to 60 km: it meets the top of the air within half a revolution.
    const ra = radius + 400_000;
    const rp = radius + 60_000;
    const capsule = orbiter(s.defs, 'bravo', 7, mu, ra);
    capsule.v = { x: 0, y: Math.sqrt((2 * mu * rp) / (ra * (ra + rp))), z: 0 };
    const o = far.add(capsule, 'earth', TICK0, { bornTick: TICK0, revision: 0, orbit: null, railsEvent: null, order: 0 });
    expect(o.tier).toBe('rails');
    expect(o.railsEvent?.kind).toBe('atmosphere');
    far.advanceTo(TICK0 + 120 * 3600);
    expect(o.tier).toBe('rails');
    expect(o.waiting).toBe(true);
    expect(asked).toEqual([o]);
    // It stands at the top of the air, at the tick of its entry, until it is taken.
    const top = s.defs.bodies['earth']!.atmosphere!.simTop;
    expect(Math.abs(v3.len(o.vessel.r) - radius - top)).toBeLessThan(2000);
    const at = v3.clone(o.vessel.r);
    far.advanceTo(TICK0 + 120 * 7200);
    expect(v3.dist(o.vessel.r, at)).toBe(0);
    expect(asked).toHaveLength(1);
    // A host whose island is about another body cannot run it: it is HELD there, never reduced, and is shown where it stands.
    const elsewhere = islandAt(s, 'moon');
    expect(far.runsInto(elsewhere, TICK0 + 120 * 7200)).toBe(0);
    far.advanceTo(TICK0 + 120 * 9000, elsewhere);
    expect(o.waiting).toBe(true);
    expect(o.tier).toBe('rails');
    expect(v3.dist(o.vessel.r, at)).toBe(0);
    const shown = viewOfFar(far, o, TICK0 + 120 * 9000)!;
    expect(shown.mode).toBe('integrated');
    expect(v3.dist(shown.r, at)).toBe(0);
    // The island of its own body takes it at the tick it is asked: it flies on from its entry state, at full fidelity.
    const home = islandAt(s, 'earth');
    expect(far.runsInto(home, TICK0)).toBe(1);
    expect(home.member('bravo')!.tier).toBe('full');
    // The same ellipse flown by a bare stage: the Reduced tier takes it and flies it on.
    const { far: other, asked: none } = world();
    const stage = fragment('stage', s.defs.parts['meridian-interstage-2']!, ra, 0);
    stage.v = v3.clone(capsule.v);
    const d = other.add(stage, 'earth', TICK0, { bornTick: TICK0, revision: 0, orbit: null, railsEvent: null, order: 0 });
    other.advanceTo(TICK0 + 120 * 3600);
    expect(none).toHaveLength(0);
    expect(d.waiting).toBe(false);
    expect(d.tier === 'reduced' || d.removed).toBe(true);
  });

  // ------------------------------------------------------------------ made again member by member (`adopt`)

  /** What a store holds of the set's members: each vessel by value and the fields kept about it. */
  function stored(far: FarSet): StoredFar[] {
    const defsHash = hashLibrary(s.defs);
    return far.objects
      .filter((o) => !o.removed)
      .map((o) => ({
        bytes: encodeVessel(o.vessel, { defsHash }),
        bodyId: o.bodyId,
        tier: o.tier,
        waiting: o.waiting,
        conic: o.orbit ? { r0: v3.clone(o.orbit.r0), v0: v3.clone(o.orbit.v0), t0: o.orbit.t0 } : null,
        railsEvent: o.railsEvent ? { ...o.railsEvent } : null,
        reducedTick: o.reducedTick,
        bornTick: o.bornTick,
        revision: o.revision,
        order: o.order,
      }));
  }

  const revive = (m: StoredFar): Vessel => decodeVessel(m.bytes, { resolver: libraryResolver(s.defs) }).vessel;

  /** A far set made again from a store, member by member, through `adopt`. */
  function rebuilt(members: readonly StoredFar[], frames: BodyFrames, sink: FarSink, protect: FarSet['protect']): FarSet {
    const far = new FarSet(frames, sink);
    far.protect = protect;
    for (const m of members) {
      far.adopt(revive(m), m.bodyId, { tier: m.tier, waiting: m.waiting, orbit: m.conic ? orbitOf(frames, m.bodyId, { r: m.conic.r0, v: m.conic.v0 }, m.conic.t0) : null, railsEvent: m.railsEvent, reducedTick: m.reducedTick, bornTick: m.bornTick, revision: m.revision, order: m.order });
    }
    return far;
  }

  /** Everything a far set holds of its members, and its next run. */
  function picture(far: FarSet): unknown {
    const run = far.nextRun();
    return {
      nextRun: run ? { tick: run.tick, id: run.object.vessel.id } : null,
      nextRunTick: far.nextRunTick(),
      held: far.terrainHeld(),
      members: far.objects
        .filter((o) => !o.removed)
        .map((o) => ({
          id: o.vessel.id,
          bodyId: o.bodyId,
          tier: o.tier,
          waiting: o.waiting,
          conic: o.orbit ? { r0: o.orbit.r0, v0: o.orbit.v0, t0: o.orbit.t0, period: o.orbit.period } : null,
          railsEvent: o.railsEvent,
          reducedTick: o.reducedTick,
          bornTick: o.bornTick,
          revision: o.revision,
          order: o.order,
          controllable: o.controllable,
          ground: o.ground,
          r: o.vessel.r,
          v: o.vessel.v,
          q: o.vessel.q,
          temps: o.vessel.parts.map((p) => p.temps.slice()),
          sun: o.vessel.sun,
        })),
    };
  }

  /** One part as debris whose centre of mass is `along` metres up its own +Y from its origin. */
  function longFragment(id: string, def: PartDef, along: number): Vessel {
    const v = emptyVessel(id, def.name, createCraft(s.defs.vehicles[VEHICLE]!, { craftId: id }));
    const part = createPart(def.id, def, 'debris');
    part.pos = { x: 0, y: along, z: 0 };
    v.parts.push(part);
    structureOf(v);
    computeMassProps(v);
    return v;
  }

  /** The ellipse of the entry tests: from 400 km down to 60 km, started at its apoapsis. */
  function onEntryEllipse(v: Vessel): Vessel {
    const ra = radius + 400_000;
    const rp = radius + 60_000;
    v.r = { x: ra, y: 0, z: 0 };
    v.v = { x: 0, y: Math.sqrt((2 * mu * rp) / (ra * (ra + rp))), z: 0 };
    v.hold = null;
    v.surface = 'none';
    v.anchor = null;
    return v;
  }

  it('a far set made again member by member through `adopt` is the live one: at seeded points of a debris fall, of two entries and of a coast, every field of every member, the next run, and all that the advances to the end do', () => {
    const frames = new BodyFrames(s.system, s.deps.terrain);
    const make = (far: FarSet): void => {
      const from = (order: number): { bornTick: number; revision: number; orbit: null; railsEvent: null; order: number } => ({ bornTick: TICK0 - 40 * order, revision: order, orbit: null, railsEvent: null, order });
      // A bare stage falling through the air at 90 km (Reduced from the start, to its fate).
      const stage = fragment('stage', s.defs.parts['meridian-interstage-2']!, radius + 90_000, 0);
      stage.v = { x: 0, y: 0.6 * Math.sqrt(mu / (radius + 90_000)), z: 0 };
      far.add(stage, 'earth', TICK0, from(3));
      // A capsule and a bare stage on the ellipse that meets the air: the one waits at its entry, the other is Reduced from there.
      far.add(onEntryEllipse(orbiter(s.defs, 'bravo', 7, mu, radius)), 'earth', TICK0, from(1));
      far.add(onEntryEllipse(fragment('shard', s.defs.parts['meridian-interstage-2']!, radius, 0)), 'earth', TICK0, from(4));
      // A capsule on a circular orbit at 400 km: it coasts, and its conic is looked at again every revolution.
      far.add(orbiter(s.defs, 'coaster', 7, mu, radius + 400_000, { x: 0, y: 9000, z: 0 }), 'earth', TICK0, from(2));
    };
    const live = farLog();
    const far = new FarSet(frames, live.sink);
    make(far);
    expect(far.objects.map((o) => o.vessel.id)).toEqual(['bravo', 'coaster', 'stage', 'shard']);
    // The flight: seeded stretches of single ticks and of rails advances, for two hours and a half.
    const rng = new Prng(20261202);
    const end = TICK0 + 120 * 9000;
    const twins: { far: FarSet; log: FarLog; since: number; at: number }[] = [];
    let tick = TICK0;
    let points = 0;
    const tiersSeen = new Set<string>();
    while (tick < end) {
      // A store written here, and a far set made again from it.
      const members = stored(far);
      const log = farLog();
      const twin = rebuilt(members, frames, log.sink, far.protect);
      expect(picture(twin), `made again at tick ${tick - TICK0}`).toEqual(picture(far));
      for (const o of far.objects) if (!o.removed) tiersSeen.add(o.waiting ? 'waiting' : o.orbit ? 'conic' : o.tier);
      twins.push({ far: twin, log, since: live.lines.length, at: tick });
      points++;
      const single = rng.next() < 0.3;
      const to = Math.min(end, tick + (single ? 1 + Math.floor(40 * rng.next()) : 1 + Math.floor(120 * 600 * rng.next())));
      for (const x of [far, ...twins.map((t) => t.far)]) {
        if (single) for (let k = tick + 1; k <= to; k++) x.step(k);
        else x.advanceTo(to);
        x.compact();
      }
      tick = to;
      // Every set that was made again goes on as the live one: the same members in the same states, the same things told.
      const want = picture(far);
      for (const t of twins) {
        expect(picture(t.far), `made again at tick ${t.at - TICK0}, at tick ${tick - TICK0}`).toEqual(want);
        expect(t.log.lines).toEqual(live.lines.slice(t.since));
      }
    }
    expect(points).toBeGreaterThan(30);
    // The flight met every way a member is held, and both fates.
    expect([...tiersSeen].sort()).toEqual(['conic', 'reduced', 'waiting']);
    expect(live.lines.filter((l) => l.startsWith('removed')).length).toBeGreaterThanOrEqual(2);
    expect(live.lines.filter((l) => l.startsWith('needsRun'))).toHaveLength(1);
  }, 120_000);

  it('the two cases in which `add` would decide another tier than the member has: a waiting ship and a Reduced piece whose origin is above the top of the air while the centre of mass is below it, and a Reduced piece that is protected now', () => {
    const frames = new BodyFrames(s.system, s.deps.terrain);
    const top = s.defs.bodies['earth']!.atmosphere!.simTop;
    const altitude = (r: Vec3, tick: number): number => frames.altitudeAt('earth', r, utOfTick(tick));
    const from = { bornTick: TICK0 - 500, revision: 3, orbit: null, railsEvent: null, order: 0 };
    // Where the ellipse meets the air: the direction the centre of mass offset is turned along, so that the origin stands above it.
    const probe = new FarSet(frames, farLog().sink);
    const scout = probe.add(onEntryEllipse(orbiter(s.defs, 'scout', 4, mu, radius)), 'earth', TICK0, from);
    const entryTick = ceilTick(scout.railsEvent!.ut);
    probe.advanceTo(entryTick);
    const down = v3.neg(v3.normalize(comStateOf(scout.vessel).r));
    const turned = (v: Vessel): Vessel => {
      onEntryEllipse(v);
      expect(v3.len(v.mp.com)).toBeGreaterThan(3);
      v.q = quat.fromTo(v3.normalize(v.mp.com), down);
      return v;
    };

    // CASE 1a: a ship that waits at its entry.
    const liveShip = farLog();
    const ships = new FarSet(frames, liveShip.sink);
    const ship = ships.add(turned(orbiter(s.defs, 'ship', 4, mu, radius)), 'earth', TICK0, from);
    ships.advanceTo(TICK0 + 120 * 3600);
    expect(ship.waiting).toBe(true);
    expect(altitude(ship.vessel.r, ship.reducedTick)).toBeGreaterThan(top);
    expect(altitude(comStateOf(ship.vessel).r, ship.reducedTick)).toBeLessThan(top);
    const shipStore = stored(ships);
    // `add` looks at the origin: the ship is out of the air for it, and it is put on a new conic.
    const asAdded = new FarSet(frames, farLog().sink).add(revive(shipStore[0]!), 'earth', ship.reducedTick, { ...from, revision: ship.revision });
    expect(asAdded.waiting).toBe(false);
    expect(asAdded.orbit).not.toBeNull();
    expect(asAdded.revision).toBe(ship.revision + 1);
    // `adopt` takes it as it was, and tells nobody; the island that then runs it flies the same flight.
    const againShip = farLog();
    const shipsAgain = rebuilt(shipStore, frames, againShip.sink, ships.protect);
    expect(picture(shipsAgain)).toEqual(picture(ships));
    expect(againShip.lines).toEqual([]);
    const flown = [ships, shipsAgain].map((set) => {
      const island = islandAt(s, 'earth');
      island.add(orbiter(s.defs, 'alpha', 7, mu, radius + 400_000), { pilot: PILOT, attended: true });
      expect(set.runsInto(island, island.tick)).toBe(1);
      for (let k = 0; k < 240; k++) island.step();
      expect(island.member('ship')!.mode).toBe('integrated');
      return island.hash();
    });
    expect(flown[1]).toBe(flown[0]);

    // CASE 1b: a piece of debris in the tick it entered the Reduced tier.
    const livePiece = farLog();
    const pieces = new FarSet(frames, livePiece.sink);
    const piece = pieces.add(turned(longFragment('piece', s.defs.parts['meridian-interstage-2']!, 9)), 'earth', TICK0, from);
    pieces.advanceTo(ceilTick(piece.railsEvent!.ut));
    expect(piece.tier).toBe('reduced');
    expect(altitude(piece.vessel.r, piece.reducedTick)).toBeGreaterThan(top);
    expect(altitude(comStateOf(piece.vessel).r, piece.reducedTick)).toBeLessThan(top);
    const pieceStore = stored(pieces);
    const pieceAdded = new FarSet(frames, farLog().sink).add(revive(pieceStore[0]!), 'earth', piece.reducedTick, { ...from, revision: piece.revision });
    expect(pieceAdded.tier).toBe('rails');
    expect(pieceAdded.revision).toBe(piece.revision + 1);
    const againPiece = farLog();
    const piecesAgain = rebuilt(pieceStore, frames, againPiece.sink, pieces.protect);
    expect(picture(piecesAgain)).toEqual(picture(pieces));
    const sincePiece = livePiece.lines.length;
    for (let t = piece.reducedTick; !piece.removed && t < TICK0 + 120 * 7200; ) {
      t += 120 * 20;
      pieces.advanceTo(t);
      piecesAgain.advanceTo(t);
      expect(picture(piecesAgain)).toEqual(picture(pieces));
    }
    expect(piece.removed).toBe(true);
    expect(againPiece.lines).toEqual(livePiece.lines.slice(sincePiece));
    expect(againPiece.lines.some((l) => l.startsWith('removed piece'))).toBe(true);

    // CASE 2: a piece that was debris when it entered the Reduced tier, and that a session targets now.
    const liveStage = farLog();
    const stages = new FarSet(frames, liveStage.sink);
    const stage = fragment('stage', s.defs.parts['meridian-interstage-2']!, radius + 90_000, 0);
    stage.v = { x: 0, y: 0.6 * Math.sqrt(mu / (radius + 90_000)), z: 0 };
    const falling = stages.add(stage, 'earth', TICK0, from);
    stages.advanceTo(TICK0 + 1337);
    stages.protect = (v) => v.id === 'stage';
    expect(falling.tier).toBe('reduced');
    const stageStore = stored(stages);
    // `add` asks what the host protects: the piece would wait for a run, and the host would be asked for one.
    const asked = farLog();
    const guarded = new FarSet(frames, asked.sink);
    guarded.protect = stages.protect;
    expect(guarded.add(revive(stageStore[0]!), 'earth', falling.reducedTick, { ...from, revision: falling.revision }).waiting).toBe(true);
    expect(asked.lines).toEqual([`needsRun stage ${falling.reducedTick}`]);
    const againStage = farLog();
    const stagesAgain = rebuilt(stageStore, frames, againStage.sink, stages.protect);
    expect(picture(stagesAgain)).toEqual(picture(stages));
    expect(againStage.lines).toEqual([]);
    const sinceStage = liveStage.lines.length;
    for (let t = TICK0 + 1337; !falling.removed && t < TICK0 + 120 * 3600; ) {
      t += 77;
      stages.advanceTo(t);
      stagesAgain.advanceTo(t);
      expect(picture(stagesAgain)).toEqual(picture(stages));
    }
    expect(falling.removed).toBe(true);
    expect(againStage.lines).toEqual(liveStage.lines.slice(sinceStage));
  }, 120_000);

  it('`adopt` refuses a state the far set never holds, and decides nothing about one it does', () => {
    const frames = new BodyFrames(s.system, s.deps.terrain);
    const log = farLog();
    const far = new FarSet(frames, log.sink);
    const base = { tier: 'rails' as const, waiting: false, orbit: null, railsEvent: null, reducedTick: TICK0, bornTick: TICK0, revision: 0, order: 0 };
    const free = (): Vessel => orbiter(s.defs, 'bravo', 7, mu, radius + 400_000);
    const conic = orbitOf(frames, 'earth', comStateOf(free()), utOfTick(TICK0));
    const event: RailsEvent = { ut: utOfTick(TICK0) + 100, kind: 'recheck', nextBodyId: null };
    expect(() => far.adopt(free(), 'earth', base)).toThrow(/has a conic, or waits/);
    expect(() => far.adopt(free(), 'earth', { ...base, railsEvent: event })).toThrow(/an event without a conic/);
    expect(() => far.adopt(free(), 'earth', { ...base, orbit: conic, waiting: true })).toThrow(/a conic is that of a free vessel/);
    expect(() => far.adopt(free(), 'earth', { ...base, orbit: conic, tier: 'reduced' })).toThrow(/a conic is that of a free vessel/);
    expect(() => far.adopt(free(), 'earth', { ...base, tier: 'reduced', waiting: true })).toThrow(/does not wait/);
    const held = free();
    held.hold = 'ground';
    expect(() => far.adopt(held, 'earth', { ...base, waiting: true })).toThrow(/held on its body/);
    expect(far.objects).toHaveLength(0);
    // In vacuum, far above the air, in an order of its own: as given, whatever `add` would have made of it.
    const high = far.adopt(free(), 'earth', { ...base, tier: 'reduced', order: 7, revision: 5 });
    const first = far.adopt(orbiter(s.defs, 'alpha', 7, mu, radius + 400_000), 'earth', { ...base, orbit: conic, railsEvent: event, order: 2 });
    expect(high.tier).toBe('reduced');
    expect(high.revision).toBe(5);
    expect(first.orbit).toBe(conic);
    expect(first.railsEvent).toBe(event);
    expect(far.objects.map((o) => o.vessel.id)).toEqual(['alpha', 'bravo']);
    expect(log.lines).toEqual([]);
  });
});

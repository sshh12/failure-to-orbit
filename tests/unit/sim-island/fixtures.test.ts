/**
 * A TOWN IN THE WAY of what flies, drives and lands: it stops a craft and holds one up, on the server and on the pilot's own page
 * at the same place, and it is the settlement's keeper who is told of the blow.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { PartDef } from '@/core/contracts/defs';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { utOfTick } from '@/sim/clock';
import { decodeIsland, followSchedule, joinRuns, nextControlTick, nextGridTick, type AdvanceReport, type AppliedOp, type Island, type ScheduleLog } from '@/sim/island';
import { bodyOf } from '@/sim/settlement/build';
import { StepSupport, type Stand } from '@/sim/support/world';
import { stepVessel, structureOf, type Vessel } from '@/sim/vessel';
import { createPart } from '@/sim/vessel/assemble';
import type { PartRuntime } from '@/sim/vessel/types';
import { makersOf, moduleOfClass } from '../settlement/kit';
import { controls, input, islandAt, loadLibrary, replicaAgrees, setup, stepBoth, TICK0, type Setup } from './helpers';
import { block, Documents, fly, inSite, lander, near, ROOF, seen, siteOn, TOWN, withTown, type Site } from './town';

let s: Setup;
beforeAll(async () => {
  const defs = await loadLibrary();
  s = setup(defs);
});

// ----------------------------------------------------------------------------------------------------------- walls

describe('a wall', () => {
  it('stops a craft at the same place on the server and on its page, and the craft is whole', () => {
    const site = siteOn(s, 'moon');
    const w = withTown(s, new Documents(block(site, 14, 0, 2, 3)));
    const server = islandAt(w, 'moon');
    const page = islandAt(w, 'moon', 'predict');
    server.recordOps = true;
    for (const island of [server, page]) {
      expect(near(island, 1).accepted).toBe(true);
      island.add(lander(s, site, 3.2, 0, 3, { x: 1, y: 0.1, z: 0 }));
    }
    const pending: AppliedOp[] = [];
    let farthest = -Infinity;
    let worst = 0;
    for (let k = 0; k < 1200; k++) {
      stepBoth(server, page, pending);
      const a = server.members[0]!.vessel;
      const b = page.members[0]!.vessel;
      worst = Math.max(worst, v3.dist(a.r, b.r), v3.dist(a.v, b.v));
      farthest = Math.max(farthest, seen(s, site, server, a).x);
    }
    expect(worst).toBe(0);
    // The wall begins 9.6 m east; the feet stand out 6.8 m round about (4.8 + 0.4 along an axis).
    expect(farthest).toBeGreaterThan(2);
    expect(farthest).toBeLessThan(6);
    expect(server.members[0]!.vessel.parts).toHaveLength(lander(s, site, 0, 0, 0, v3.zero()).parts.length);
  });

  it('and another craft at once: the page has both where the server has them', () => {
    const site = siteOn(s, 'moon');
    const w = withTown(s, new Documents(block(site, 14, 0, 2, 3)));
    const server = islandAt(w, 'moon');
    const page = islandAt(w, 'moon', 'predict');
    server.recordOps = server.compactOutcomes = true;
    for (const island of [server, page]) {
      near(island, 1);
      island.add(lander(s, site, 3.2, 0, 3, { x: 0.8, y: 0, z: 0 }, 'near'));
      island.add(lander(s, site, -8, 0.5, 3, { x: 2.2, y: 0, z: 0 }, 'pusher'));
    }
    const pending: AppliedOp[] = [];
    let met = false;
    for (let k = 0; k < 1500; k++) {
      stepBoth(server, page, pending);
      met ||= server.inContact('near');
      if (server.tick % 4 === 0) expect(replicaAgrees(server, page), `tick ${k}`).toBeNull();
    }
    expect(met).toBe(true);
    expect(seen(s, site, server, server.members[0]!.vessel).x).toBeLessThan(6);
  });

  it('is not there for a craft that nobody told of it', () => {
    const site = siteOn(s, 'moon');
    const island = islandAt(withTown(s, new Documents(block(site, 14, 0, 2, 3))), 'moon');
    const v = lander(s, site, 0, 0, 40, { x: 0, y: 0, z: 0 });
    island.add(v);
    fly(island, 5);
    expect(near(island, null).reason).toBe('No such settlement is near');
  });
});

// ----------------------------------------------------------------------------------------------------------- roofs

/** The legs' compression, m, and the hold of a lander that has come to rest. */
const rest = (v: Vessel): { legs: number[]; hold: string | null; parts: number } => ({ legs: structureOf(v).fitted.legs.flatMap((l) => l.state.compression.slice()), hold: v.hold?.kind ?? null, parts: v.parts.length });

async function settled(island: Island): Promise<Vessel> {
  // (An away body: its ground is asked for, and is there a moment later.)
  await island.terrainPending();
  for (let k = 0; k < 60 * 120 && island.members[0]!.vessel.hold === null; k++) island.step();
  return island.members[0]!.vessel;
}

describe('a roof', () => {
  it('carries a lander on its legs as the ground does, and it comes to rest there', async () => {
    for (const body of ['moon', 'mars']) {
      const site = siteOn(s, body);
      const g = s.defs.bodies[body]!.mu / site.radius ** 2;
      const sink = { x: 0, y: 0, z: -1 };
      const ground = islandAt(s, body);
      ground.add(lander(s, site, 0, 0, 0.5, sink));
      const roof = islandAt(withTown(s, new Documents(block(site, 0, 0, 5, 3))), body);
      near(roof, 1);
      roof.add(lander(s, site, 0, 0, ROOF + 0.5, sink));
      const [a, b] = [rest(await settled(ground)), rest(await settled(roof))];
      expect(b.hold, body).toBe('asleep');
      expect(b.parts).toBe(a.parts);
      expect(a.legs[0]).toBeGreaterThan(0.02);
      a.legs.forEach((c, i) => expect(Math.abs(b.legs[i]! - c), `${body}, gravity ${g}`).toBeLessThan(0.02));
      const over = seen(s, site, roof, roof.members[0]!.vessel).z - seen(s, site, ground, ground.members[0]!.vessel).z;
      expect(Math.abs(over - ROOF)).toBeLessThan(0.03);
    }
  });

  it('that rises takes up who stands on it, asleep or not, and sets them down at the same place on the page', async () => {
    const site = siteOn(s, 'moon');
    const w = withTown(s, machineAt(site, 0, LIFT));
    const server = islandAt(w, 'moon');
    server.recordOps = true;
    near(server, 1);
    server.add(lander(s, site, 0, 0, 1.1, { x: 0, y: 0, z: -0.5 }));
    const v = await settled(server);
    const low = seen(s, site, server, v).z;
    expect(v.hold?.kind).toBe('asleep');
    const page = decodeIsland(w.deps, server.encode(), { mode: 'predict' });
    // (It sets off a while after the word of it: a craft that wakes too early lies down again.)
    for (const island of [server, page]) setOff(island, 3, 0.5, server.tick + 600);
    const pending: AppliedOp[] = [];
    let worst = 0;
    for (let k = 0; k < 600 + 900 + 1200; k++) {
      stepBoth(server, page, pending);
      worst = Math.max(worst, v3.dist(server.members[0]!.vessel.r, page.members[0]!.vessel.r));
    }
    const up = server.members[0]!.vessel;
    expect(up.parts).toHaveLength(v.parts.length);
    expect(seen(s, site, server, up).z - low).toBeCloseTo(3, 1);
    expect(seen(s, site, server, up).x).toBeCloseTo(0, 1);
    expect(worst).toBeLessThan(2e-4);
  });
});

/** A machine with one piece that slides. */
interface Slide {
  axis: [number, number, number];
  at: [number, number, number];
  size: [number, number, number];
}
/** A deck on a hoist, its top 0.8 m over the ground until it rises. */
const LIFT: Slide = { axis: [0, 0, 1], at: [0, 0, 0.3], size: [16, 16, 1] };
/** A gate that slides east. */
const GATE: Slide = { axis: [1, 0, 0], at: [0, 0, 3], size: [1, 12, 6] };

function machineAt(site: Site, x: number, { axis, at, size }: Slide): Documents {
  const mat = makersOf().craft(moduleOfClass('mat', 'machine', 'crew'));
  const def = {
    id: 'machine', name: 'Machine', category: 'structure', dryMass: 9000, comOffset: [0, 0, 0], inertiaShape: { kind: 'box', size: [16, 1, 16] }, bounds: { radius: 8, yMin: 0, yMax: 1 }, attachNodes: [], thermal: { surfaces: [] }, joint: { maxAccelG: 10 }, visual: null,
    modules: [{ type: 'drive', id: 'slide', joint: 'slide', rate: 0.5, soft: 0.5 }],
    form: { ...mat.parts[0]!.def.form, joints: [{ id: 'slide', type: 'slide', parent: '', at: [0, 0, 0], axis, range: [0, 8], channel: 'slide' }], solids: [{ kind: 'box', on: 'slide', at, size, surface: 'metal' }] },
  } as unknown as PartDef;
  const doc = block(site, 0, 0, 1, 1);
  const p = inSite(site, x, 0, 0);
  const docs = new Documents({ ...doc, modules: [{ ...doc.modules[0]!, craft: 'machine', p: [p.x, p.y, p.z], parts: {} }] });
  docs.make.craft = () => ({ parts: [createPart('hull', def, '')], craft: mat.craft });
  return docs;
}
function setOff(island: Island, to: number, rate: number, tick = island.tick): void {
  const drive = { key: { craft: 'machine', part: 'hull' }, joint: 'slide', from: 0, to, rate, at: { tick } };
  expect(island.applyInput(input(island.tick, { kind: 'fixtureState', id: TOWN, stateSeq: 1, patch: { drives: [drive] } } as never, 'host')).accepted).toBe(true);
}

describe('what moves on its way to a craft that sleeps', () => {
  /** A server with a lander asleep at the middle of the site and a machine `x` m east of it, and a page of it. */
  async function asleepBy(x: number, slide: Slide, height: number): Promise<{ site: Site; server: Island; page: Island }> {
    const site = siteOn(s, 'moon');
    const w = withTown(s, machineAt(site, x, slide));
    const server = islandAt(w, 'moon');
    server.recordOps = server.compactOutcomes = true;
    near(server, 1);
    server.add(lander(s, site, 0, 0, height, v3.zero()));
    expect((await settled(server)).hold?.kind).toBe('asleep');
    return { site, server, page: decodeIsland(w.deps, server.encode(), { mode: 'predict' }) };
  }

  it('pushes it along when it comes there long after it set off, and leaves it whole and at rest', async () => {
    const { site, server, page } = await asleepBy(-10, GATE, 0.05);
    const from = seen(s, site, server, server.members[0]!.vessel);
    const parts = server.members[0]!.vessel.parts.length;
    for (const island of [server, page]) setOff(island, 8, 0.5);
    const pending: AppliedOp[] = [];
    let slept = false;
    for (let k = 0; k < 120 * 26; k++) {
      stepBoth(server, page, pending);
      slept ||= k < 960 && server.members[0]!.vessel.hold?.kind === 'asleep';
      if (server.tick % 4 === 0) expect(replicaAgrees(server, page), `tick ${k}`).toBeNull();
    }
    const v = server.members[0]!.vessel;
    // (It lay down again while the gate was far, or this would show nothing.)
    expect(slept).toBe(true);
    // The gate's face ends 1.5 m west of where the middle was, and the feet stand out about 5 m.
    expect(seen(s, site, server, v).x - from.x).toBeGreaterThan(3);
    expect(v.parts).toHaveLength(parts);
    expect(v.hold?.kind).toBe('asleep');
  });

  it('takes it up however slowly it rises', async () => {
    const { site, server } = await asleepBy(0, LIFT, 1);
    const from = seen(s, site, server, server.members[0]!.vessel).z;
    setOff(server, 0.4, 0.02);
    for (let k = 0; k < 120 * 20; k++) {
      server.step();
      expect(server.members[0]!.vessel.hold, `tick ${k}`).toBeNull();
    }
    fly(server, 120 * 5);
    expect(seen(s, site, server, server.members[0]!.vessel).z - from).toBeCloseTo(0.4, 1);
    expect(server.members[0]!.vessel.hold?.kind).toBe('asleep');
  });

  /** So fast that the whole way of the deck lies between two landings of the island. */
  const RATE = 1000;
  it('takes it up when it sets off while time runs faster, and the page is told of it as it happens', async () => {
    const { site, server, page } = await asleepBy(0, LIFT, 1);
    const from = seen(s, site, server, server.members[0]!.vessel).z;
    const start = nextControlTick(server.tick + 1200);
    for (const island of [server, page]) {
      island.canonicalCut = true;
      setOff(island, 3, 0.5, start);
      island.applyInput(input(island.tick, { kind: 'rate', rate: RATE } as never, 'host'));
    }
    // (Where the island may land at this rate: else it would stand short of it.)
    const end = nextGridTick(server.tick + 3600, RATE);
    const log: ScheduleLog = { ops: [], runs: [] };
    let landings = 0;
    while (server.tick < end) {
      const report = server.mustIntegrate() ? server.step() : server.advanceTo(end);
      if (server.tick < start && !report.stepped) landings++;
      log.ops.push(...report.ops);
      log.runs = joinRuns([...log.runs, ...(report.stepped ? [report.stepped] : [])]);
      if (server.tick % 4 !== 0) continue;
      followSchedule(page, log, server.tick, { cut: 'canonical' });
      expect(replicaAgrees(server, page), `tick ${server.tick - start}`).toBeNull();
    }
    // (The word of it wakes the craft for a moment; from there the island coasts to where it sets off.)
    expect(landings).toBeLessThan(5);
    expect(seen(s, site, server, server.members[0]!.vessel).z - from).toBeCloseTo(3, 1);
  });
});

describe('a floor under way', () => {
  it('is stood on by the law of the ground: a lander comes to rest on a barge and goes where it goes', () => {
    const site = siteOn(s, 'moon');
    const island = islandAt(s, 'moon');
    island.add(lander(s, site, 0, 0, 0.5, { x: 0, y: 0, z: -1 }));
    const v = lander(s, site, 0, 0, ROOF + 0.4, { x: 2, y: 0, z: -1 });
    // A deck of rooms that slides east at 2 m/s.
    const deck = bodyOf(block(site, 0, 0, 7, 5), makersOf());
    const spin = s.system.spin('moon');
    let tick = TICK0;
    const east = quat.rotate(site.q, { x: 1, y: 0, z: 0 });
    const barge: Stand = {
      carrier: 0,
      at(sub) {
        const t = (tick - TICK0 + sub / 4) / 120;
        const q = s.system.orientation('moon', utOfTick(tick) + sub / 480);
        const o = quat.rotate(q, v3.addScaled(deck.centre, east, 2 * t));
        return { o, r: q, v: v3.add(v3.cross(spin, o), quat.rotate(q, v3.scale(east, 2))), w: quat.rotateInv(q, spin) };
      },
      placed: deck.modules.flatMap((m) => m.sets.flatMap((x) => x.set.groups.filter((g) => g.joint === 0).map((group) => ({ frame: { kind: 'part' as const, craft: m.craft, part: x.part }, group, p: v3.add(v3.sub(m.p, deck.centre), quat.rotate(m.q, x.p)), q: quat.mul(m.q, x.q) })))),
    };
    const support = new StepSupport({ at: () => null }, 1000);
    const env = islandAt(s, 'moon');
    const stand = env.add(v).vessel;
    const surfaces = Object.values(s.defs.surfaces.classes);
    for (; tick < TICK0 + 1200; tick++) {
      support.begin(utOfTick(tick), null, [barge]);
      const e = Object.assign(Object.create(Object.getPrototypeOf(env.environmentOf(stand.id)!)) as object, env.environmentOf(stand.id)!, { ut: utOfTick(tick), qFixedToInertial: s.system.orientation('moon', utOfTick(tick)) });
      stepVessel(stand, e as never, controls(), 1 / 120, { pairContact: true, support, surfaces });
      island.step();
    }
    const legs = rest(stand).legs;
    rest(island.members[0]!.vessel).legs.forEach((c, i) => expect(Math.abs(legs[i]! - c)).toBeLessThan(0.02));
    const q = quat.conj(quat.mul(s.system.orientation('moon', utOfTick(tick)), site.q));
    const over = quat.rotate(q, v3.sub(stand.v, v3.cross(spin, stand.r)));
    expect(over.x).toBeCloseTo(2, 2);
    expect(quat.rotate(q, stand.r).x).toBeCloseTo(20, 0);
  });
});

// ------------------------------------------------------------------------------------------------- what is told

describe('a town near an island', () => {
  it('is the same after the island was stored and read again, and after it was put back, in the middle of a touch', () => {
    const site = siteOn(s, 'moon');
    const w = withTown(s, new Documents(block(site, 14, 0, 2, 3)));
    const island = islandAt(w, 'moon');
    near(island, 1);
    island.add(lander(s, site, 3.2, 0, 3, { x: 1, y: 0.1, z: 0 }));
    fly(island, 170);
    const saved = island.saveState();
    const again = decodeIsland(w.deps, island.encode());
    expect(again.fixtures.map((f) => [f.id, f.revision])).toEqual([[TOWN, 1]]);
    expect(again.hash()).toBe(island.hash());
    fly(island, 200);
    fly(again, 200);
    expect(again.hash()).toBe(island.hash());
    const end = island.hash();
    island.restoreState(saved);
    fly(island, 200);
    expect(island.hash()).toBe(end);
  });

  it('holds the first step of a page back until its document is there, and no step after that', async () => {
    const site = siteOn(s, 'moon');
    const docs = new Documents(block(site, 0, 0, 5, 3));
    const late = new Documents();
    const server = islandAt(withTown(s, docs), 'moon');
    near(server, 1);
    server.add(lander(s, site, 0, 0, ROOF + 0.05, v3.zero()));
    await settled(server);
    const page = decodeIsland(withTown(s, late).deps, server.encode(), { mode: 'predict' });
    expect(page.step().held).toBe(true);
    expect(page.tick).toBe(server.tick);
    late.put(block(site, 0, 0, 5, 3));
    expect(page.step().held).toBe(false);
    expect(near(page, 2).accepted).toBe(true);
    expect(page.step().held).toBe(false);
  });

  it('wakes who sleeps beside the module that changes, and nobody else', async () => {
    const site = siteOn(s, 'moon');
    const first = block(site, 0, 0, 1, 1);
    const docs = new Documents(first);
    const island = islandAt(withTown(s, docs), 'moon');
    near(island, 1);
    island.add(lander(s, site, 12, 0, 0.05, v3.zero(), 'beside'));
    island.add(lander(s, site, 60, 0, 0.05, v3.zero(), 'away'));
    for (let k = 0; k < 7200 && island.members.some((m) => m.vessel.hold === null); k++) island.step();
    const holds = (): (string | null)[] => island.members.map((m) => m.vessel.hold?.kind ?? null);
    expect(island.members.map((m) => m.vessel.id)).toEqual(['away', 'beside']);
    expect(holds()).toEqual(['asleep', 'asleep']);
    docs.put({ ...first, revision: 2, name: 'Second Light' });
    near(island, 2);
    island.step();
    expect(holds()).toEqual(['asleep', 'asleep']);
    docs.put({ ...first, revision: 3, modules: [{ ...first.modules[0]!, parts: { hull: { gone: true } } }] });
    near(island, 3);
    expect(holds()).toEqual(['asleep', null]);
  });

  it('is told of a blow and is not changed by it; the craft breaks by what it met', () => {
    const site = siteOn(s, 'moon');
    const w = withTown(s, new Documents(block(site, 14, 0, 2, 3)));
    const island = islandAt(w, 'moon');
    near(island, 1);
    const v = lander(s, site, 0, 0, 1, { x: 14, y: 0, z: 0 });
    island.add(v);
    const parts = v.parts.length;
    const strikes: NonNullable<AdvanceReport['strikes']> = [];
    const kinds = new Set<string>();
    fly(island, 240, (r) => {
      strikes.push(...(r.strikes ?? []));
      for (const e of r.events) kinds.add(e.type);
    });
    expect(strikes.length).toBeGreaterThan(0);
    for (const x of strikes) {
      expect(x.settlement).toBe(TOWN);
      expect(x.key.craft).toMatch(/^room-/);
      expect(x.damage).toBeGreaterThan(0);
      expect(x.damage).toBeLessThanOrEqual(1);
    }
    expect(kinds).toContain('collision');
    expect(kinds).toContain('partDestroyed');
    expect(island.member('lander')?.vessel.parts.length ?? 0).toBeLessThan(parts);
    expect(island.fixtures.map((f) => f.revision)).toEqual([1]);
  });
});

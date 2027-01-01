/** Written down and made again, a craft flies as the one that never stopped; and in no night of docking, pumping, building and restarting is a craft or a kilogram lost or made. */
import { beforeAll, describe, expect, it } from 'vitest';
import type { AssemblyLink, Flow } from '@/core/contracts/assembly';
import type { DefLibrary } from '@/core/contracts/defs';
import type { LinkDoc, SettlementModule } from '@/core/contracts/settlement';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { settleFlows, startFlow, type ReachInput } from '@/sim/assembly';
import { BodyFrames } from '@/sim/island';
import { modulesOf, vesselOf as lifted } from '@/sim/settlement/anchor';
import { holdOn } from '@/sim/support/hold';
import type { Makers } from '@/sim/settlement/build';
import { buildCraft, craftDocOf } from '@/sim/settlement/craft';
import { computeMassProps, dockFace, dockMerge, originOf, separateVessel, snapPose, undock, type PartRuntime, type StepContext, type Vessel } from '@/sim/vessel';
import { ruinIn } from '@/sim/vessel/ruin';
import { mayBeParked, readDocument, VESSEL_DOCUMENT } from '@/universe/documents';
import { placeOf, VesselDocuments } from '@/universe/host/documents';
import { dice } from '../assembly/build';
import { ferry, hub, offsetTug, partIndex } from '../sim-vessel/dockingFixtures';
import { controls, input, islandAt, loadLibrary, PILOT, setup, TICK0, type Setup, type Unstamped } from '../sim-island/helpers';
import { again, fleet, free, load, pipedLibrary, stock } from './documentsKit';

let s: Setup;
let frames: BodyFrames;
beforeAll(async () => {
  s = setup(pipedLibrary(await loadLibrary()));
  frames = new BodyFrames(s.system, s.deps.terrain);
});

/** A minute with the next stage fired, the engines up and the stick moved now and then. */
function fly(vessel: Vessel, body: string, ticks = 3600): Vessel {
  const island = islandAt(s, body);
  const vesselId = vessel.id;
  const { vessel: flown } = island.add(vessel, { pilot: PILOT });
  const say = (i: Unstamped): void => void island.applyInput(input(island.tick, i));
  say({ kind: 'command', vesselId, command: { kind: 'sas', on: true } });
  for (let t = 0; t < ticks; t++) {
    if (t === 60) say({ kind: 'command', vesselId, command: { kind: 'stage' } });
    if (t % 300 === 0) say({ kind: 'controls', vesselId, controls: controls({ throttle: 1, pitch: t % 900 === 0 ? 0.1 : 0, roll: t % 1200 === 0 ? 0.05 : 0 }), sasHold: null });
    island.step();
  }
  return flown;
}

describe('a craft made again from its document', () => {
  it('flies the same minute within a millimetre, in space and in the air', () => {
    const { radius } = s.defs.bodies['earth'] as { radius: number };
    for (const [id, fired] of fleet(s.defs)) {
      for (const [where, h, speed] of [['space', 400e3, 7600], ['air', 9e3, 260]] as const) {
        const v = free(stock(s.defs, id, fired), radius + h, speed);
        const b = fly(again(v, 'earth', s.defs).vessel, 'earth');
        const a = fly(v, 'earth');
        const what = `${id} after ${fired} stages in ${where}`;
        expect(b.parts.length, what).toBe(a.parts.length);
        expect(v3.len(v3.sub(a.r, b.r)), what).toBeLessThan(1e-3);
      }
    }
  }, 180_000);
});

describe('where a craft goes back to when its flight cannot be read', () => {
  /** A hub with a ferry on either side, written down on its orbit, and what the store holds after `then` was done to it on a path of that speed. */
  function undocked(speed: number, then: (docs: VesselDocuments, all: Vessel[], tick: number) => void): Map<string, string> {
    const store = new Map<string, string>();
    const docs = new VesselDocuments({ defs: s.defs, frames, batch: () => 1, write: (id, doc) => void (doc === null ? store.delete(id) : store.set(id, doc)) });
    const v = free(hub(s.defs, 'hub'), 7e6, 7546);
    for (const [name, port] of [['first', 'hub/port-top'], ['second', 'hub/port-bottom']] as const) {
      const guest = free(ferry(s.defs, name), 7e6, 7546);
      const [a, b] = [partIndex(v, port), partIndex(guest, `${name}/port`)];
      dockMerge(v, guest, a, b, TICK0, snapPose(v, guest, a, b));
    }
    docs.flies(v, null, 'earth', TICK0, TICK0, true);
    docs.close();
    v.v = { x: 0, y: speed, z: 0 };
    const born = undock(v, v.links.length - 1, 200, { ut: TICK0 / 120, env: null, instant: false, events: [], spawned: [] });
    then(docs, [v, ...born], TICK0 + 12_000);
    docs.close();
    return store;
  }
  const place = (text: string): ReturnType<typeof placeOf> => {
    const read = readDocument(VESSEL_DOCUMENT, text);
    return read.ok ? placeOf(read.doc, s.defs, frames) : null;
  };

  it.each([['into the ground', 3000], ['off for good', 12_000]])('one of three that undocks on a path %s goes back to the orbit the three were on, and so do the others, whoever is written first', (_, speed) => {
    for (const turned of [false, true]) {
      const store = undocked(speed, (docs, all, tick) => (turned ? all.reverse() : all).forEach((v) => docs.flies(v, null, 'earth', tick, tick, false)));
      expect(store.size).toBe(2);
      for (const text of store.values()) {
        const back = place(text)!;
        expect(back.adrift).toBe(false);
        expect(back.doc.tick).toBe(TICK0);
        expect(Math.abs(v3.len(back.at(TICK0).v) - 7546)).toBeLessThan(5);
      }
    }
  });

  it('a ship left on such a path is there, and is back on its orbit when that flight cannot be read', () => {
    const store = undocked(3000, (docs, all, tick) => all.forEach((v) => docs.rests(v, 'earth', tick, tick)));
    for (const text of store.values()) {
      expect(v3.len(load(text, s.defs).vessel.v)).toBeLessThan(3100);
      expect(place(text)).toMatchObject({ adrift: false, doc: { tick: TICK0 } });
    }
  });
});

// ------------------------------------------------------------------------------------------------------- the nights

const BODY = 'earth';
const ORBIT = 7e6;

/** A universe as its store has it: what is written when a batch is closed is all there is after a restart. */
class Night {
  tick = TICK0;
  /** `flown`: an island has it, so nobody writes it down for the time that passes. */
  vessels = new Map<string, { vessel: Vessel; flown: boolean }>();
  town: { modules: SettlementModule[]; links: LinkDoc[] } = { modules: [], links: [] };
  readonly store = { parked: new Map<string, string>(), town: '' };
  readonly did = new Map<string, number>();
  private docs!: VesselDocuments;

  constructor(private defs: DefLibrary, private readonly rnd: () => number) {
    this.host(defs);
    for (let i = 0; i < 5; i++) {
      const v = free([ferry, hub, offsetTug][i % 3]!(defs, `craft-${i}`), ORBIT, 7500);
      for (const p of v.parts) p.resources = p.resources.map((kg) => kg * rnd());
      computeMassProps(v);
      this.vessels.set(v.id, { vessel: v, flown: false });
    }
    this.batch();
  }

  private host(defs: DefLibrary): void {
    this.defs = defs;
    this.docs = new VesselDocuments({ defs, frames, batch: () => 1, write: (id, doc) => void (doc === null ? this.store.parked.delete(id) : this.store.parked.set(id, doc)) });
  }

  private readonly documentOf = (v: Vessel, craft: number): ReturnType<typeof craftDocOf> => craftDocOf(this.defs, v, craft);
  private readonly make = { craft: (doc) => buildCraft(this.defs, doc) } as Partial<Makers> as Makers;
  private pick = <T>(all: readonly T[]): T | undefined => all[Math.floor(this.rnd() * all.length)];
  private context = (): StepContext => ({ ut: this.tick / 120, env: null, instant: false, events: [], spawned: [] });
  private count = (what: string): void => void this.did.set(what, (this.did.get(what) ?? 0) + 1);

  private drop(id: string): void {
    this.vessels.delete(id);
    this.docs.gone(id);
  }

  /** Ports of a vessel nothing is docked to. */
  private ports = (v: Vessel): number[] => v.parts.flatMap((p, i) => (dockFace(p) !== null && !v.links.some((l) => l.a === i || l.b === i) ? [i] : []));

  dock(): void {
    const [a, b] = [this.pick([...this.vessels.values()]), this.pick([...this.vessels.values()])];
    // (Ports close at a crawl: two that pass each other at kilometres a second do not meet.)
    if (!a || !b || a === b || v3.dist(a.vessel.v, b.vessel.v) > 10) return;
    const [pa, pb] = [this.pick(this.ports(a.vessel)), this.pick(this.ports(b.vessel))];
    if (pa === undefined || pb === undefined) return;
    const was = [a.vessel.id, b.vessel.id];
    dockMerge(a.vessel, b.vessel, pa, pb, this.tick, snapPose(a.vessel, b.vessel, pa, pb));
    for (const id of was) if (id !== a.vessel.id) this.drop(id);
    this.vessels.set(a.vessel.id, { vessel: a.vessel, flown: true });
    this.count('dock');
  }

  undock(): void {
    const a = this.pick([...this.vessels.values()].filter((x) => x.vessel.links.length > 0));
    if (!a) return;
    const link = Math.floor(this.rnd() * a.vessel.links.length);
    if (dockFace(a.vessel.parts[a.vessel.links[link]!.a]!) === null) return;
    this.divided(a, () => undock(a.vessel, link, 200, this.context()));
    this.count('undock');
  }

  /** A stage goes: a cut through a joint of the vehicle. */
  part(): void {
    const a = this.pick([...this.vessels.values()]);
    const joint = a && this.pick(a.vessel.parts.flatMap((p, i) => (p.parent >= 0 ? [i] : [])));
    if (!a || joint === undefined) return;
    this.divided(a, () => separateVessel(a.vessel, [joint], [], this.context()));
    this.count('part');
  }

  private divided(a: { vessel: Vessel }, divide: () => Vessel[]): void {
    const was = a.vessel.id;
    const born = divide();
    if (a.vessel.id !== was) this.drop(was);
    this.vessels.set(a.vessel.id, { vessel: a.vessel, flown: true });
    for (const vessel of born) {
      expect(this.vessels.has(vessel.id), `two vessels "${vessel.id}"`).toBe(false);
      this.vessels.set(vessel.id, { vessel, flown: true });
    }
  }

  /** A burn that leaves it on a path into the ground, or off for good; its pilot may step out there. */
  burn(): void {
    const a = this.pick([...this.vessels.values()]);
    if (!a) return;
    a.vessel.v = { x: 0, y: this.rnd() < 0.5 ? 3000 : 12000, z: 0 };
    a.flown = this.rnd() < 0.5 || !mayBeParked(a.vessel);
    this.count('burn');
  }

  pump(): void {
    const a = this.pick([...this.vessels.values()].filter((x) => x.vessel.crafts.length > 1));
    const [from, to] = [this.pick(a?.vessel.crafts ?? []), this.pick(a?.vessel.crafts ?? [])];
    if (!a || !from || !to || from === to) return;
    const links = a.vessel.links.map((l): AssemblyLink => ({ ...l, join: 'mated', gap: 0 }));
    const input: ReachInput = { assemblies: [{ parts: a.vessel.parts, crafts: a.vessel.crafts, links }], berths: [], shut: () => false };
    const flows: Flow[] = [];
    const flow = startFlow(input, flows, { id: 1, from: from.craftId, to: to.craftId, mix: null, kg: null, by: 'ann' }, this.tick, (r) => r);
    if (typeof flow === 'string') return;
    this.tick += Math.ceil(this.rnd() * 4000);
    settleFlows(input, flows, this.tick);
    computeMassProps(a.vessel);
    this.count('pump');
  }

  anchor(): void {
    const a = this.pick([...this.vessels.values()].filter((x) => x.vessel.crafts.every((c) => ruinIn(c.vehicle) === null)));
    if (!a) return;
    const { vessel } = a;
    const up = v3.normalize({ x: this.rnd() - 0.5, y: this.rnd() - 0.5, z: this.rnd() - 0.5 });
    Object.assign(vessel, { hold: holdOn('asleep', { kind: 'body', body: 'moon' }, v3.scale(up, 6.4e6), quat.fromTo({ x: 0, y: 1, z: 0 }, up)) });
    const { modules, links } = modulesOf(vessel, this.documentOf, this.make);
    this.town.modules.push(...modules);
    this.town.links.push(...links);
    this.drop(vessel.id);
    this.count('anchor');
  }

  latch(): void {
    const [a, b] = [this.pick(this.town.modules), this.pick(this.town.modules)];
    if (!a || !b || a === b || this.town.links.some((l) => [l.a.craft, l.b.craft].includes(a.craft) && [l.a.craft, l.b.craft].includes(b.craft))) return;
    this.town.links.push({ a: { craft: a.craft, part: a.root }, b: { craft: b.craft, part: b.root }, roll: 0, join: 'latch', gap: 0.2 });
    this.count('latch');
  }

  lift(): void {
    const m = this.pick(this.town.modules);
    if (!m || this.defs.vehicles[m.vehicle] === undefined) return;
    const vessel = lifted(m, 'moon', this.make);
    expect(this.vessels.has(vessel.id), `two vessels "${vessel.id}"`).toBe(false);
    this.town.modules = this.town.modules.filter((x) => x !== m);
    this.town.links = this.town.links.filter((l) => l.a.craft !== m.craft && l.b.craft !== m.craft);
    free(vessel, ORBIT, 7500);
    this.vessels.set(vessel.id, { vessel, flown: false });
    // (What a town lets go of is written down with the deed, before anybody flies it off.)
    this.docs.rests(vessel, BODY, this.tick, this.tick);
    this.count('lift');
  }

  /** What was done since the last one is written, all of it or nothing. */
  batch(): void {
    this.tick += 120;
    for (const x of this.vessels.values()) {
      if (x.flown) this.docs.flies(x.vessel, null, BODY, this.tick, this.tick, false);
      else if (!this.docs.rests(x.vessel, BODY, this.tick, this.tick)) throw new Error(`${x.vessel.id} cannot be put away`);
    }
    this.docs.close();
    this.store.town = JSON.stringify(this.town);
  }

  /** Another build: no flight can be read, and everything is what its document says. */
  restart(defs: DefLibrary): void {
    this.host(defs);
    this.town = JSON.parse(this.store.town) as Night['town'];
    this.vessels = new Map();
    for (const [id, text] of this.store.parked) {
      const { vessel } = this.docs.read(text, BODY);
      this.docs.remember(vessel, text);
      this.vessels.set(id, { vessel, flown: false });
    }
    this.count('restart');
  }
}

/** Every craft, every part by where it was launched, and all there is in tanks: of what the store holds, by the definitions that know everything. */
function census(night: Night, defs: DefLibrary): { crafts: string[]; parts: string[]; kg: Map<string, number> } {
  const crafts: string[] = [];
  const parts: string[] = [];
  const kg = new Map<string, number>();
  const count = (v: Pick<Vessel, 'crafts' | 'parts'>): void => {
    crafts.push(...v.crafts.map((c) => c.craftId));
    for (const p of v.parts) {
      const from = originOf(v as Vessel, p);
      parts.push(`${from.craft}/${from.name} ${p.def.id}`);
      tanks(p, kg);
    }
  };
  for (const text of night.store.parked.values()) count(load(text, defs).vessel);
  for (const m of (JSON.parse(night.store.town) as Night['town']).modules) {
    const { craft, parts: own } = buildCraft(defs, m);
    count({ crafts: [craft], parts: own.map((p) => ({ ...p, craft: 0 })) });
  }
  return { crafts: crafts.sort(), parts: parts.sort(), kg };
}
const tanks = (p: PartRuntime, kg: Map<string, number>): void => p.def.resources?.forEach((r, k) => void kg.set(r.resource, (kg.get(r.resource) ?? 0) + p.resources[k]!));

describe('a thousand nights', () => {
  it('of docks, latches, anchors, pumps, burns and starts of other builds in between leave every craft and every kilogram there once, with a place to go back to', () => {
    const { defs } = s;
    const hubless: DefLibrary = { ...defs, vehicles: Object.fromEntries(Object.entries(defs.vehicles).filter(([id]) => id !== 'test-hub')) };
    const stage = defs.parts['heron-ascent-stage']!;
    const heavier: DefLibrary = { ...defs, parts: { ...defs.parts, [stage.id]: { ...stage, dryMass: stage.dryMass + 100 } } };
    const did = new Map<string, number>();
    for (let n = 0; n < 1000; n++) {
      const rnd = dice(n + 1);
      const night = new Night(defs, rnd);
      const before = census(night, defs);
      const deeds = [() => night.dock(), () => night.dock(), () => night.undock(), () => night.part(), () => night.pump(), () => night.pump(), () => night.anchor(), () => night.latch(), () => night.lift(), () => night.burn()];
      for (let k = 0; k < 25; k++) {
        night.tick++;
        deeds[Math.floor(rnd() * deeds.length)]!();
        if (rnd() < 0.3) continue;
        night.batch();
        if (rnd() < 0.25) night.restart([defs, hubless, heavier][Math.floor(rnd() * 3)]!);
      }
      night.batch();
      for (const [id, text] of night.store.parked) {
        const read = readDocument(VESSEL_DOCUMENT, text);
        expect(read.ok && placeOf(read.doc, defs, frames), `night ${n + 1}: where "${id}" goes back to`).toMatchObject({ adrift: false });
      }
      night.restart(defs);
      night.batch();

      const after = census(night, defs);
      const what = `night ${n + 1}`;
      expect(new Set(after.crafts).size, what).toBe(after.crafts.length);
      expect(after.crafts, what).toEqual(expect.arrayContaining(before.crafts));
      expect(after.parts, what).toEqual(before.parts);
      for (const [resource, kg] of before.kg) expect(after.kg.get(resource), `${what}: ${resource}`).toBeCloseTo(kg, 6);
      const docked = new Set(night.town.modules.map((m) => m.craft));
      for (const l of night.town.links) expect([docked.has(l.a.craft), docked.has(l.b.craft)], what).toEqual([true, true]);
      for (const [k, c] of night.did) did.set(k, (did.get(k) ?? 0) + c);
    }
    for (const deed of ['dock', 'undock', 'part', 'pump', 'anchor', 'latch', 'lift', 'burn', 'restart']) expect(did.get(deed) ?? 0, deed).toBeGreaterThan(200);
  }, 120_000);
});

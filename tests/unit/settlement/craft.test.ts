/** A craft that was parked is the craft that was parked, whatever has happened to it, by this build and by a later one. */
import { readdirSync, readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary, PartDef } from '@/core/contracts/defs';
import { v3 } from '@/core/math/vec3';
import { decodeVessel, dockMerge, encodeVessel, fireNextStage, libraryResolver, snapPose, undock, vesselMass, vesselStateHash, type Vessel } from '@/sim/vessel';
import { TICK0 } from '../sim-island/helpers';
import { ferry, hub, partIndex, partPoses } from '../sim-vessel/dockingFixtures';
import { loadLibrary, makeEnv } from '../sim-vessel/helpers';
import { again, fleet, free, load, pipedLibrary, stock } from './documentsKit';

let stockDefs: DefLibrary;
let defs: DefLibrary;
beforeAll(async () => {
  stockDefs = await loadLibrary();
  defs = pipedLibrary(stockDefs);
});

const ORBIT = 7e6;
/** A ferry on the upper port of a hub, turned about the port. */
function pair(): Vessel {
  const base = free(hub(defs, 'hub'), ORBIT, 7500);
  const guest = free(ferry(defs, 'ferry'), ORBIT, 7500);
  dockMerge(base, guest, partIndex(base, 'hub/port-top'), partIndex(guest, 'ferry/port'), TICK0, snapPose(base, guest, partIndex(base, 'hub/port-top'), partIndex(guest, 'ferry/port')));
  return base;
}

function expectSame(back: Vessel, v: Vessel, what = v.id): void {
  expect(back.id, what).toBe(v.id);
  expect(back.parts.map((p) => p.instanceId), what).toEqual(v.parts.map((p) => p.instanceId));
  expect(back.crafts.map((c) => [c.craftId, c.ownerId, c.name, c.parent, c.nextStage]), what).toEqual(v.crafts.map((c) => [c.craftId, c.ownerId, c.name, c.parent, c.nextStage]));
  expect(back.links.map((l) => [l.a, l.b]), what).toEqual(v.links.map((l) => [l.a, l.b]));
  expect(vesselMass(back), what).toBeCloseTo(vesselMass(v), 6);
  const [a, b] = [partPoses([v]), partPoses([back])];
  for (const [key, pose] of a) expect(v3.dist(b.get(key)!.pos, pose.pos), `${what}: ${key}`).toBeLessThan(1e-6);
}

describe('a craft to its document and back', () => {
  it('is the same craft, whichever of its stages are gone, and its document says the same of it again', () => {
    for (const [id, fired] of fleet(defs)) {
      const v = free(stock(defs, id, fired), ORBIT, 7500);
      const { vessel, text, dropped } = again(v, 'earth', defs);
      const what = `${id} after ${fired} stages`;
      expect(dropped, what).toEqual([]);
      expectSame(vessel, v, what);
      expect(again(vessel, 'earth', defs).text, what).toBe(text);
    }
  });

  it('keeps what a ship has used, worn, heated and lost of its crew', () => {
    const v = free(stock(defs, 'solstice-kestrel', 0), ORBIT, 7500);
    const tank = v.parts.find((p) => p.resources.some((kg) => kg > 0))!;
    tank.resources = tank.resources.map((kg) => kg / 3);
    v.parts[1]!.wear = 0.4;
    v.parts[1]!.temps = v.parts[1]!.temps.map(() => 700);
    const cabin = v.parts.find((p) => (p.command?.crew.length ?? 0) > 0)!;
    cabin.command!.crew = cabin.command!.crew.slice(1);
    const { vessel } = again(v, 'earth', defs);
    const same = (p: Vessel['parts'][number]): Vessel['parts'][number] => vessel.parts.find((x) => x.instanceId === p.instanceId)!;
    expect(same(tank).resources).toEqual(tank.resources);
    expect(same(v.parts[1]!)).toMatchObject({ wear: 0.4, temps: v.parts[1]!.temps });
    expect(same(cabin).command!.crew).toEqual(cabin.command!.crew);
  });

  it('keeps every piece a launch leaves behind, clamps and petals among them', () => {
    for (const vehicle of Object.values(stockDefs.vehicles)) {
      const v = free(stock(defs, vehicle.id, 0), ORBIT, 7500);
      const pieces: Vessel[] = [];
      for (let n = 0; n < vehicle.stages.length; n++) {
        v.crafts[0]!.stageLockout = 0;
        v.crafts[0]!.pending = [];
        const { ok, spawned } = fireNextStage(v, Object.assign(makeEnv(), { ut: TICK0 / 120 + n }));
        if (ok) pieces.push(...spawned);
      }
      expect(pieces.length > 0, `${vehicle.id} leaves something behind if it has stages`).toBe(vehicle.stages.length > 0);
      for (const piece of pieces) {
        piece.contact.anyContact = false;
        const { vessel, dropped } = again(piece, 'earth', defs);
        expect(dropped).toEqual([]);
        expectSame(vessel, piece);
      }
    }
  });

  it('holds two docked ships as they were joined, and they part again as they would have', () => {
    const v = pair();
    const { vessel } = again(v, 'earth', defs);
    expectSame(vessel, v);
    const apart = (x: Vessel): Vessel[] => [x, ...undock(x, 0, 500, { ut: 0, env: null, instant: false, events: [], spawned: [] })];
    const [a, b] = [apart(v), apart(vessel)];
    expect(b.map((x) => x.id)).toEqual(a.map((x) => x.id));
    a.forEach((x, i) => expect(v3.dist(b[i]!.v, x.v)).toBeLessThan(1e-6));
  });
});

describe('a craft by the definitions of a later build', () => {
  it('has the parts that build has: a heavier one weighs more, and a bigger tank holds what was in the old one', () => {
    const v = pair();
    const was = defs.parts['heron-ascent-stage']!;
    const bigger: PartDef = { ...was, dryMass: was.dryMass + 250, resources: was.resources!.map((r) => ({ ...r, capacity: r.capacity * 2 })) };
    const { vessel, dropped } = again(v, 'earth', defs, { ...defs, parts: { ...defs.parts, [was.id]: bigger } });
    expect(dropped).toEqual([]);
    const tanks = (x: Vessel): number[][] => x.parts.filter((p) => p.def.id === was.id).map((p) => p.resources);
    // (Full of what the old tank held is what "as built" meant: a new tank is as built too.)
    for (const kg of tanks(vessel).flat()) expect(kg).toBeGreaterThan(0);
    expect(vesselMass(vessel)).toBeGreaterThanOrEqual(vesselMass(v) + 500 - 1e-6);
  });

  it('a ship whose vehicle is gone is a solid box of her size that keeps her owner, is flown and stored, and is whole again when the vehicle is back', () => {
    const v = pair();
    const { text } = again(v, 'earth', defs);
    const without: DefLibrary = { ...defs, vehicles: Object.fromEntries(Object.entries(defs.vehicles).filter(([id]) => id !== 'test-ferry')) };
    const ruin = load(text, without);
    expect(ruin.dropped).toContain('test-ferry');
    expect(ruin.vessel.crafts.map((c) => [c.craftId, c.ownerId])).toEqual(v.crafts.map((c) => [c.craftId, c.ownerId]));
    expect(ruin.vessel.links).toHaveLength(1);
    expect(Math.abs(vesselMass(ruin.vessel) - vesselMass(v))).toBeLessThan(1);
    expect(ruin.vessel.parts.at(-1)!.def.collision).toHaveLength(1);

    const refs = libraryResolver(without);
    const flown = decodeVessel(encodeVessel(ruin.vessel, { refs, defsHash: '' }), { resolver: refs }).vessel;
    expect(vesselStateHash(flown)).toBe(vesselStateHash(ruin.vessel));

    const parkedAgain = again(flown, 'earth', without).text;
    expectSame(load(parkedAgain, defs).vessel, v);
  });
});

describe('the documents an earlier build wrote', () => {
  const DIR = 'tests/fixtures/documents';
  it('each make their vessel, with nothing left out', () => {
    const files = readdirSync(DIR);
    expect(files).not.toEqual([]);
    for (const file of files) {
      const text = readFileSync(`${DIR}/${file}`, 'utf8');
      const { vessel, dropped } = load(text, defs);
      expect(dropped, file).toEqual([]);
      expect(vessel.crafts.map((c) => c.craftId), file).toEqual((JSON.parse(text) as { crafts: { craft: string }[] }).crafts.map((c) => c.craft));
    }
  });
});

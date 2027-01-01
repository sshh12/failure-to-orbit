/** A driver on a slow line: what the host takes of them late, what it tells them of it, and what the journal makes of it after a restart. */
import { expect, it } from 'vitest';
import { DEFAULT_CHECKPOINT_CADENCE } from '@/core/contracts/universe';
import { stepsOf as wire } from '@/core/controls/bind';
import { packControls } from '@/core/controls/pack';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { controlProfiles } from '@/sim/control/stations';
import { holdHere } from '@/sim/support/hold';
import { assembleVessel, computeMassProps, seededCraftIds } from '@/sim/vessel';
import { type HostOptions, replayJournal } from '@/universe/host';
import { HostMessages } from '@/universe/messages';
import { withBoxes } from '../unit/docking/stacks';
import { countrySetup, parked } from '../unit/sim-modules/roads';
import { loadLibrary, PILOT } from '../unit/sim-island/helpers';
import { EPOCH } from './fixtures';
import { hostRig } from './hostRig';

/** A jeep on a country road of a running host, its driver at the wheel. */
async function road(checkpoints?: HostOptions['checkpoints']) {
  const lib = withBoxes(await loadLibrary(), { wall: { mass: 1e8, size: [30, 4, 10] } });
  // (The directory seats a pilot where there is a place to command from.)
  const seat = Object.values(lib.parts).flatMap((p) => p.modules).find((m) => m.type === 'command' && m.crewCapacity > 0)!;
  const jeep = lib.parts['jeep']!;
  const defs = { ...lib, parts: { ...lib.parts, jeep: { ...jeep, modules: [...jeep.modules, seat] } } };
  const s = countrySetup(defs, 'earth');
  const rg = await hostRig(s.deps.rules, { recordOps: true, padDuties: false, terrain: s.deps.terrain, ...(checkpoints && { checkpoints }) }, { defs, system: s.system, epochTick: EPOCH });
  const car = parked(s, 'earth', 'jeep');
  car.crafts[0]!.ownerId = PILOT;
  rg.u.account(PILOT);
  rg.host.enter(car, 'earth', rg.u.liveTick());
  const { islandId } = rg.seat(PILOT, 'car');
  await rg.fly(0.5);
  const island = (): NonNullable<ReturnType<typeof rg.island>> => rg.island('car')!;
  const { def } = controlProfiles(defs).get('road')!;
  const said = (of: Record<string, number>): Uint8Array => {
    const bytes = new Uint8Array(256);
    return bytes.slice(0, packControls(def, def.channels.map((c) => wire(c, of[c.id] ?? 0)), bytes));
  };
  const hands = (of: Record<string, number>, late: number) =>
    rg.host.input(PILOT, { kind: 'sample', vesselId: 'car', station: 1, controls: said(of) }, rg.u.liveTick() - late);
  return { rg, s, defs, islandId, island, hands };
}

it('a late hand at the wheel counts from when it moved, its page is told so, and a restart drives the same way', async () => {
  const { rg, islandId, island, hands } = await road();
  const feed = new HostMessages(rg.host);
  hands({ drive: 1 }, 0);
  await rg.fly(1);
  let checkpoint = rg.host.checkpoint(islandId)!;
  await rg.fly(0.5);
  feed.take(PILOT);
  const fates: string[] = [];
  const stamps: number[] = [];
  for (let k = 0; k < 20; k++) {
    await rg.fly(0.1);
    const late = [3, 17, 8, 40][k % 4]!;
    const { fate, receipt } = hands({ drive: 1, steer: Math.sin(k) / 2 }, late);
    fates.push(fate!);
    stamps.push(island().tick - receipt!.appliedTick);
    // (The island is written down in the middle of it, and nothing goes back behind that.)
    if (k === 9) checkpoint = rg.host.checkpoint(islandId)!;
  }
  expect(fates.filter((f) => f === 'atStamp').length).toBeGreaterThan(15);
  expect(stamps.filter((t) => t > 30).length).toBeGreaterThan(2);
  rg.u.flush(true);
  const acks = feed.take(PILOT).flatMap((m) => (m.type === 'inputAck' ? [m] : []));
  expect(acks.flatMap((m) => m.late).length).toBe(fates.filter((f) => f === 'atOnce').length);

  const replayed = replayJournal(rg.host.islandDeps, checkpoint.bytes, rg.host.journalOf(islandId, checkpoint.journalIndex));
  expect(replayed.tick).toBe(island().tick);
  expect(replayed.hash()).toBe(island().hash());
}, 120_000);

it('whoever drives while the server writes everything down has their late hands counted from when they moved as well', async () => {
  const EVERY = 480;
  const { rg, hands } = await road({ ...DEFAULT_CHECKPOINT_CADENCE, ticks: EVERY });
  const written = new Set<number>();
  /** The page is 6 ticks ahead, its words take 3, now and then one takes 20, and none overtakes another. */
  const onTheWay: { comes: number; stamp: number; steer: number }[] = [];
  const fates: string[] = [];
  const from = rg.u.liveTick();
  for (let t = 0, made = 0; t < 11 * EVERY; t = rg.u.liveTick() - from) {
    for (; made <= t; made += 4) onTheWay.push({ comes: Math.max(onTheWay.at(-1)?.comes ?? 0, made + (made % 76 === 0 ? 20 : 3)), stamp: made + 6, steer: Math.sin(made / 30) / 2 });
    while (onTheWay.length > 0 && onTheWay[0]!.comes <= t) {
      const { stamp, steer } = onTheWay.shift()!;
      fates.push(hands({ drive: 0.3, steer }, t - stamp).fate!);
    }
    await rg.fly(1 / 120);
    written.add(rg.host.islandOfMember('car')!.checkpointTick);
  }
  expect(written.size).toBeGreaterThan(8);
  expect(fates.filter((f) => f === 'atStamp').length).toBeGreaterThan(50);
  expect(fates.filter((f) => f === 'atOnce')).toEqual([]);
}, 120_000);

it('a driver brakes before a wall, and a word from before that comes late: the host goes on, and the car is where it was', async () => {
  const LATE = 54;
  const NOSE = 2;
  /** With a wall across the road so far ahead of the car; null: none. How far the car has come since, before the late word and after it. */
  const ride = async (ahead: number | null) => {
    const { rg, s, defs, island, hands } = await road();
    hands({ drive: 1 }, 0);
    await rg.fly(5.4);
    const { r, q } = island().member('car')!.vessel;
    const spin = s.system.spin('earth');
    const from = { r: v3.clone(r), q: quat.clone(q), tick: island().tick };
    const come = (): number => {
      const { r: at } = island().member('car')!.vessel;
      const turned = quat.fromRotVec(v3.scale(spin, (island().tick - from.tick) / 120));
      return v3.dist(at, quat.rotate(turned, from.r));
    };
    if (ahead !== null) {
      const wall = assembleVessel(defs, 'wall', { stagesAlreadyFired: 0, craft: { craftId: 'wall', ownerId: 'nobody', joinedTick: 0, ids: seededCraftIds() } });
      computeMassProps(wall);
      wall.q = quat.clone(q);
      wall.w = quat.rotateInv(q, spin);
      wall.r = v3.add(r, quat.rotate(q, { x: 0, y: ahead + NOSE + 2, z: 0 }));
      wall.v = v3.cross(spin, wall.r);
      wall.hold = holdHere('fixed');
      wall.surface = 'landed';
      island().add(wall);
    }
    await rg.fly(0.6);
    hands({ drive: -1 }, 0);
    await rg.fly(LATE / 120);
    const before = come();
    const { fate } = hands({ drive: 1 }, LATE);
    return { rg, island, fate, before, after: come() };
  };
  const free = await ride(null);
  expect(free.fate).toBe('atStamp');
  expect(free.after - free.before).toBeGreaterThan(0.5);

  const { rg, island, fate, before, after } = await ride((free.before + free.after) / 2);
  expect(fate).toBe('atOnce');
  expect(after).toBe(before);
  expect(island().seatOf(PILOT)?.vesselId).toBe('car');
  // (At that speed the wall is not to be missed any more: what comes of it is told when it comes.)
  const lost = (): number => rg.events.filter((e) => e.type === 'vesselRemoved' && e.vesselId === 'car').length;
  expect(lost()).toBe(0);
  await rg.fly(1);
  expect(lost()).toBe(1);
}, 120_000);

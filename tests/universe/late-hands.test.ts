/** A driver on a slow line: what the host takes of them late, what it tells them of it, and what the journal makes of it after a restart. */
import { expect, it } from 'vitest';
import { stepsOf as wire } from '@/core/controls/bind';
import { packControls } from '@/core/controls/pack';
import { controlProfiles } from '@/sim/control/stations';
import { replayJournal } from '@/universe/host';
import { HostMessages } from '@/universe/messages';
import { countrySetup, parked } from '../unit/sim-modules/roads';
import { loadLibrary, PILOT } from '../unit/sim-island/helpers';
import { EPOCH } from './fixtures';
import { hostRig } from './hostRig';

it('a late hand at the wheel counts from when it moved, its page is told so, and a restart drives the same way', async () => {
  const lib = await loadLibrary();
  // (The directory seats a pilot where there is a place to command from.)
  const seat = Object.values(lib.parts).flatMap((p) => p.modules).find((m) => m.type === 'command' && m.crewCapacity > 0)!;
  const jeep = lib.parts['jeep']!;
  const defs = { ...lib, parts: { ...lib.parts, jeep: { ...jeep, modules: [...jeep.modules, seat] } } };
  const s = countrySetup(defs, 'earth');
  const rg = await hostRig(s.deps.rules, { recordOps: true, padDuties: false, terrain: s.deps.terrain }, { defs, system: s.system, epochTick: EPOCH });
  const feed = new HostMessages(rg.host);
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

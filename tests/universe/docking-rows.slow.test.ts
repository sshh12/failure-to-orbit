/**
 * THE HOST FOLLOWS A HARD DOCK AND AN UNDOCK (request universe-directory-28; ARCHITECTURE 3, 7.5;
 * `UniverseHost.docked` and `.undocked`, switch `host.docks`).
 *
 * Docking inside one island is the island's (src/sim/island/docking.ts): at a hard dock it merges two members
 * into one, the absorbed member is gone without a departure, and the merged vessel has the id the rule of ids
 * gives it. Nothing told the directory: the row of the absorbed vessel stood, attended by a pilot the island had
 * seated in the merged vessel, the merged vessel had no row under its id, and a craft that undocked alone met a
 * row of its id that nobody reopened.
 *
 * The flight is the docking pilot's (src/pilot/dockingPilot.ts, through the snapshot, the levers and the commands
 * alone, as tests/unit/docking/dockingPilot.test.ts flies it): a ferry that starts docked undocks, comes back,
 * hard-docks, undocks again. THE DIRECTORY IS LOOKED AT AFTER EVERY STEP, and whenever its vessels changed: the
 * rows that are vessels with their craft, the tombstones with what they name, where the pilot's session is
 * seated, and whether the rows of the island are the island's members.
 *
 *   the ferry is the base     (a light target) the two single rows become tombstones that name the new assembly,
 *                             whose row is the merged vessel's and holds the pilot; an undock REOPENS both
 *                             single rows under their own ids.
 *   the ferry is absorbed     (a station heavier than the ferry) the same rows at the dock, and the pilot's
 *                             session is seated on the assembly: whoever asks the directory for her vessel
 *                             finds one.
 *
 * WHAT A SESSION MAKES OF IT IS THE SESSION'S (src/session/local.ts: its roster keeps the emptied object of the
 * absorbed vessel, and its active vessel is the absorbed one when the pilot's own was absorbed, until it follows
 * the `docked` event): this suite asserts the host's half, and in the second flight nothing past the dock.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { createDockingPilot } from '@/pilot';
import { isAssemblyId } from '@/sim/vessel';
import type { UniverseHost } from '@/universe/host';
import type { Universe } from '@/universe/universe';
import { armTargetPort, FERRY_PORT, tandemLibrary } from '../unit/docking/dockSession';
import { active, flatTerrain, loadLibrary, makeSim } from '../unit/session/fixtures';
import { rule } from './mutation';

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadLibrary();
});

/** What a `LocalSession` holds of its universe, as this suite looks at it. */
interface Inside {
  directory: Universe;
  universeHost: UniverseHost;
}

/** The two craft of the scenario: the ferry the pilot sits in, and what its port is mated to. */
const FERRY = 't-dock-tandem';
const OTHER = 't-dock-tandem-2';

interface Look {
  /** The rows that are vessels (no tombstone), as `<id>:<status>[<craft ids>]`, sorted; and the tombstones with what they name. */
  live: string[];
  tombs: string[];
  /** The vessel the directory has the pilot's session in. */
  pilotAt: string | null;
  /** The directory's rows of every island are that island's members. */
  rowsAreMembers: boolean;
}

/** The flight, looked at whenever the directory's vessels changed (the first look: the start). `threw`: what ended it before the pilot was done, if anything did. */
async function flight(target: 'station' | 'buoy'): Promise<{ looks: Look[]; done: boolean; threw: string | null }> {
  const { lib, scenario } = tandemLibrary(defs, target);
  const sim = await makeSim(lib, scenario, flatTerrain(lib));
  // THE TARGET'S PORT IS ARMED BY ITS OWNER (request universe-directory-39; craft sovereignty, contact-docking's
  // c5b034cf: the docking pilot arms only its own port): by value in the session's island at the start, and one
  // step so that the view sees it, as the scenario's owner would have.
  armTargetPort(sim);
  sim.step();
  const inside = sim as unknown as Inside;
  const port = active(sim.peek()).parts.find((x) => x.instanceId === FERRY_PORT)!;
  const pilot = createDockingPilot(lib, scenario, { ownPort: `${port.craftId}/${port.instanceId}` });
  const looks: Look[] = [];
  let last = '';
  const look = (): void => {
    const u = inside.directory;
    const live: string[] = [];
    const tombs: string[] = [];
    for (const r of u.vessels.values()) {
      if (r.status === 'tombstone') tombs.push(`${r.id}->${r.mergedInto ?? (r.splitInto ?? []).join('+')}`);
      else live.push(`${r.id}:${r.status}[${r.crafts.map((c) => c.craftId).join(',')}]`);
    }
    const now = live.sort().join(' ');
    if (now === last) return;
    last = now;
    let rowsAreMembers = true;
    for (const h of inside.universeHost.islands.values()) {
      const rows = [...(u.islands.get(h.id)?.vessels ?? [])].sort();
      if (rows.join(' ') !== h.island.members.map((m) => m.vessel.id).sort().join(' ')) rowsAreMembers = false;
    }
    looks.push({ live, tombs: tombs.sort(), pilotAt: u.pilots.get('local')?.vesselId ?? null, rowsAreMembers });
  };
  look();
  let threw: string | null = null;
  try {
    for (let ticks = 0; ticks < 9000 && !pilot.done && pilot.failure === null; ticks++) {
      sim.setControls(pilot.update(sim.snapshot(), sim.commands, 4 / 120));
      for (let i = 0; i < 4; i++) {
        sim.step();
        look();
      }
    }
  } catch (error) {
    threw = `${(error as Error).name}: ${(error as Error).message}`;
    look();
  }
  return { looks, done: pilot.done && pilot.failure === null, threw };
}

describe('the host follows a hard dock and an undock: the directory\'s rows and the pilot\'s seat (request universe-directory-28)', () => {
  rule('host.docks', 'the ferry is the base of the dock: at the hard dock the two single rows are tombstones that name the new assembly, whose row holds both craft and the pilot; an undock reopens both rows under their own ids; at every change the rows of the island are its members', async () => {
    const f = await flight('buoy');
    expect(f.threw).toBeNull();
    expect(f.done).toBe(true);
    expect(f.looks).toHaveLength(4);
    const [start, parted, docked, again] = f.looks;
    // THE START: one vessel of the two craft, an assembly by its id.
    expect(start!.live).toHaveLength(1);
    const first = start!.live[0]!.split(':')[0]!;
    expect(isAssemblyId(first)).toBe(true);
    // THE FIRST UNDOCK: that assembly is a tombstone that names its pieces; each craft has the row of its own id, the pilot in the ferry's.
    expect(parted!.live).toEqual([`${OTHER}:unattended[${OTHER}]`, `${FERRY}:attended[${FERRY}]`]);
    expect(parted!.tombs).toEqual([`${first}->${FERRY}+${OTHER}`]);
    expect(parted!.pilotAt).toBe(FERRY);
    // THE HARD DOCK: one vessel, an assembly of a new id (a function of the two ids and the tick of the dock), with both craft and the pilot; the two single rows name it.
    expect(docked!.live).toHaveLength(1);
    const assembly = docked!.live[0]!.split(':')[0]!;
    expect(isAssemblyId(assembly)).toBe(true);
    expect(assembly).not.toBe(first);
    expect(docked!.live).toEqual([`${assembly}:attended[${FERRY},${OTHER}]`]);
    expect(docked!.tombs).toEqual(expect.arrayContaining([`${FERRY}->${assembly}`, `${OTHER}->${assembly}`]));
    expect(docked!.pilotAt).toBe(assembly);
    // THE SECOND UNDOCK: both craft are vessels of their own ids again, their rows REOPENED, the assembly a tombstone that names them.
    expect(again!.live).toEqual([`${OTHER}:unattended[${OTHER}]`, `${FERRY}:attended[${FERRY}]`]);
    expect(again!.tombs).toEqual(expect.arrayContaining([`${assembly}->${FERRY}+${OTHER}`]));
    expect(again!.tombs).toHaveLength(2);
    expect(again!.pilotAt).toBe(FERRY);
    // At every change the directory's rows of the island are the island's members.
    expect(f.looks.map((l) => l.rowsAreMembers)).toEqual([true, true, true, true]);
  }, 600_000);

  it('the ferry is absorbed by the dock (a station heavier than the ferry): the same rows at the dock, and the pilot\'s session is seated on the assembly', async () => {
    const f = await flight('station');
    // (What the session does after the dock is the session's: this flight is looked at up to the dock.)
    expect(f.looks.length).toBeGreaterThanOrEqual(3);
    const [, parted, docked] = f.looks;
    expect(parted!.pilotAt).toBe(FERRY);
    expect(docked!.live).toHaveLength(1);
    const assembly = docked!.live[0]!.split(':')[0]!;
    expect(isAssemblyId(assembly)).toBe(true);
    // (The station is the base: its craft is the assembly's first.)
    expect(docked!.live).toEqual([`${assembly}:attended[${OTHER},${FERRY}]`]);
    expect(docked!.tombs).toEqual(expect.arrayContaining([`${FERRY}->${assembly}`, `${OTHER}->${assembly}`]));
    expect(docked!.pilotAt).toBe(assembly);
    expect(docked!.rowsAreMembers).toBe(true);
    // The lineage: whoever holds the id of the ferry is led to the assembly.
  }, 600_000);
});

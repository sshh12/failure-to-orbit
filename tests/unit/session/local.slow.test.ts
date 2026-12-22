/**
 * LocalSession over the in-process universe (`createSession`, `createLocalSession`): a scripted flight on the
 * real tiles. Until session-switch (MIGRATION_V2 step 4.3) these flights were compared, to the bit, with the
 * same flights on the single-clock host `World`, which is gone; what the first one pins is what both hosts
 * had on the day of the switch (2026-12-02: the same control ticks, steps, vessels, milestones and session
 * hash; the attended craft equal to the bit at every 25th control tick). The whole mission against the
 * trajectory guard is tests/unit/session/mission.test.ts and tests/mission (minutes).
 */
import { describe, expect, it } from 'vitest';
import { createLocalSession, createSession, LocalUniverseSession } from '@/session';
import { replayJournal } from '@/universe/host';
import { flyOn } from './helpers';
import { hasAllTiles } from '../sim-island/lazyGround';

describe.skipIf(!hasAllTiles())('the session over the in-process universe', () => {
  it('the ascent to the first stage separation: the control ticks, steps, vessels, milestones and session hash the single-clock host had at the switch; one pilot on the live clock, every vessel a row', async () => {
    const local = await flyOn(createSession, 'lunar-direct', 'STAGE_SEP_1');
    expect(local.sim).toBeInstanceOf(LocalUniverseSession);
    expect(local.run.reason).toBe('until');
    expect(local.run.stats.ticks).toBe(6643);
    expect(local.run.stats.steps).toBe(22791);
    expect(local.run.stats.railsAdvances).toBe(946);
    expect(local.run.last.milestones.map((m) => m.id)).toEqual(['LIFTOFF', 'MAX_Q', 'STAGE_SEP_1']);
    expect(local.run.last.vessels.map((v) => [v.id, v.name, v.situation])).toEqual([
      ['meridian-lunar', 'Meridian / Heron / Kestrel lunar stack', 'flying'],
      ['meridian-lunar~clamp-1', 'Launch clamps', 'landed'],
      ['meridian-lunar~interstage-1', 'Meridian M-1', 'flying'],
    ]);
    expect(local.debris).toEqual([]);
    expect(local.hash).toBe('16fd40b66be8e5f4');
    // The universe behind it: one pilot on the live clock, which reads the island's tick; every vessel a row.
    const s = local.sim as LocalUniverseSession;
    const u = s.directory;
    expect(u.pilots.get('local')).toMatchObject({ clockId: 'live', vesselId: local.run.last.activeVesselId });
    expect(u.liveTick()).toBe(Math.round(local.run.finalUt * 120));
    for (const v of local.run.last.vessels) expect(u.vessels.has(v.id)).toBe(true);
  }, 300_000);

  it('journal replay: the island of the pilot restored from a checkpoint taken in the ascent and given the journal up to the parking orbit has the hash of the island that flew (stage separations, the pieces leaving the island, the controls and commands of the pilot, steps and rails landings)', async () => {
    let session: LocalUniverseSession | null = null;
    let checkpoint: { bytes: Uint8Array; journalIndex: number; tick: number } | null = null;
    let islandId = '';
    const flown = await flyOn(
      (defs, scenarioId, options) => (session = createLocalSession(defs, scenarioId, options)),
      'lunar-direct',
      'EARTH_ORBIT',
      (_s, k) => {
        if (k !== 3000 || !session) return;
        // 100 s into the flight, on the first stage: from here every call on the island is kept.
        islandId = session.island.id;
        session.universeHost.retainJournal = true;
        checkpoint = session.universeHost.checkpoint(islandId);
      },
    );
    expect(flown.run.reason).toBe('until');
    const s = session!;
    const cp = checkpoint!;
    expect(s.island.id).toBe(islandId);
    const rows = s.universeHost.journalOf(islandId, cp.journalIndex);
    const kinds = new Set(rows.map((r) => (r.kind === 'input' ? `input:${(r.input as { kind: string }).kind}` : r.kind)));
    for (const kind of ['step', 'input:controls', 'input:command', 'remove', 'margins']) expect([...kinds]).toContain(kind);
    expect(s.island.tick - cp.tick).toBeGreaterThan(40_000);
    const replayed = replayJournal(s.universeHost.islandDeps, cp.bytes, rows);
    expect(replayed.tick).toBe(s.island.tick);
    expect(replayed.members.map((m) => m.vessel.id)).toEqual(s.island.members.map((m) => m.vessel.id));
    expect(replayed.hash()).toBe(s.island.hash());
  }, 300_000);
});

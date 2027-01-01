/**
 * The ground round a pad as a launch begins on it, whoever launches: a craft parked there is towed out of the blast and who sits
 * nearby is told, before the rocket leaves.
 */
import { describe, expect, it } from 'vitest';
import type { ScenarioDef } from '@/core/contracts/defs';
import type { ServerMessage } from '@/core/contracts/wire';
import { DEG } from '@/core/math/scalar';
import { utOfTick } from '@/sim/clock';
import { awaitStartTerrain, placeStart, settleLanded, warmStartSurface } from '@/sim/island/start';
import type { UniverseHost } from '@/universe/host';
import { padsOf } from '@/universe/pads';
import type { Universe } from '@/universe/universe';
import { board, input, levers } from '../../support/words';
import { loadLibrary } from '../session/fixtures';
import { makeRig, type Rig } from './rig';

const VEHICLE = 'solstice-kestrel';
/** Its stages that are gone: the capsule alone stands there. */
const CAPSULE = 3;

const open = (r: Rig, session: number, id: string): void => r.tell({ t: 'open', session, accountId: `acc-${id}`, callsign: id.toUpperCase(), token: `tok-${id}`, resume: false });
const warned = (r: Rig, session: number): string[] => (r.messages.get(session) ?? []).filter((m): m is Extract<ServerMessage, { type: 'notice' }> => m.type === 'notice' && /about to begin/.test(m.text)).map((m) => m.text);

/** A pad of a shard's universe, and what stands about it. */
function about(r: Rig, site: string, padId: string) {
  const { host, dir } = r.core as unknown as { host: UniverseHost; dir: { u: Universe } };
  const { u } = dir;
  const pad = padsOf(u).get(`${site}/${padId}`)!;
  const { radius } = host.frames.info(pad.bodyId);
  return {
    pad,
    state: () => u.padStates(site).find((p) => p.padId === padId)!,
    rocket: () => u.vessels.get(u.padStates(site).find((p) => p.padId === padId)!.vesselId!),
    /** How far from the pad a craft stands, m. */
    away: (id: string): number => {
      const row = u.vessels.get(id)!;
      return Math.hypot(row.x - pad.latitude, (row.y - pad.longitude) * Math.cos(pad.latitude)) * radius;
    },
    /** A capsule of `owner` that stands `west` m west of the pad with nobody in it. */
    park: async (owner: string, west: number): Promise<string> => {
      const defs = await loadLibrary();
      const tick = Math.ceil(u.liveTick());
      const sc: ScenarioDef = { id: 'parked', name: 'Parked', vehicle: VEHICLE, site, startUt: utOfTick(tick), start: { kind: 'landed', bodyId: pad.bodyId, latDeg: pad.latitude / DEG, lonDeg: (pad.longitude - west / (radius * Math.cos(pad.latitude))) / DEG }, stagesAlreadyFired: CAPSULE, target: null, suggestedLanding: null, milestones: [] };
      const ids = { craftId: u.craftIds.next(VEHICLE), ids: u.craftIds };
      const probe = placeStart(defs, host.frames, sc, padId, ids, tick, false);
      await awaitStartTerrain(defs, host.frames, host.policy, u.rules, sc, padId, probe.bodyId, probe.vessel, utOfTick(tick));
      const placed = placeStart(defs, host.frames, sc, padId, ids, tick, true);
      settleLanded(host.frames, sc, placed, tick);
      for (const c of placed.vessel.crafts) c.ownerId = owner;
      u.account(owner);
      host.enter(placed.vessel, placed.bodyId, tick, u.live.id, { seated: false });
      warmStartSurface(host.frames, placed.bodyId, placed.vessel, utOfTick(tick));
      host.settle();
      return placed.vessel.id;
    },
  };
}

describe('a launch with others near its pad', () => {
  it('of Auto, with the page closed: what is parked there is towed and who sits there is told before the rocket leaves', async () => {
    const r = await makeRig(null, { rules: 'default' });
    open(r, 1, 'ann');
    open(r, 2, 'bob');
    await r.run(0.3);
    const range = about(r, 'ka-lae', 'lc-1');
    const parked = await range.park('acc-eve', 120);
    const manned = await range.park('acc-bob', 250);
    r.client(2, board(1, manned));
    await r.run(1);
    expect(r.seat(2)!.result).toMatchObject({ ok: true });
    r.client(1, { type: 'goal', cmdId: 1, ask: { kind: 'set', id: null, enter: { kind: 'craft', vehicle: VEHICLE, site: 'ka-lae', pad: 'lc-1', slot: { kind: 'live' }, name: 'A' }, tasks: [{ craft: 'mine', goal: { kind: 'orbit', body: 'earth', pe: 195e3, ap: 215e3, plane: 'any' } }], after: [], coast: 'soon' } });
    await r.run(0.1);
    r.tell({ t: 'lost', session: 1, over: false });
    for (let t = 0; t < 30 && range.state().range === 'open'; t += 0.1) await r.run(0.1);
    // (What is said is on its way for a pass.)
    await r.run(0.1);
    expect(range.rocket()).toMatchObject({ landed: true, liftoffTick: null });
    expect(range.away(parked)).toBeGreaterThan(range.pad.towRadius);
    expect(range.away(manned)).toBeLessThan(range.pad.towRadius);
    expect(warned(r, 2)).toHaveLength(1);
  }, 60_000);

  it('of a rocket that the site keeps ready, by whoever boarded it: the lever begins the count, though it comes late, and closed again ends it', async () => {
    const r = await makeRig(null, { rules: 'default' });
    open(r, 1, 'ann');
    await r.run(0.3);
    const range = about(r, 'ka-lae', 'lc-9');
    const parked = await range.park('acc-eve', 100);
    r.client(1, board(1, range.state().vesselId!));
    await r.run(1);
    r.client(1, input(levers(1, (await r.liveTick()) + 12, 0)));
    await r.run(2);
    expect(range.state()).toMatchObject({ state: 'occupied', range: 'open' });
    r.client(1, input(levers(2, (await r.liveTick()) - 12, 255)));
    await r.run(0.3);
    expect(range.state().range).toBe('count');
    expect(range.away(parked)).toBeGreaterThan(range.pad.towRadius);
    r.client(1, input(levers(3, (await r.liveTick()) - 12, 0)));
    await r.run(0.3);
    expect(range.state().range).toBe('open');
  }, 60_000);

  it('is begun by whoever steers and by nobody beside them: a passenger with an open lever neither begins the count nor keeps it', async () => {
    const r = await makeRig(null, { rules: 'default' });
    open(r, 1, 'ann');
    open(r, 2, 'bob');
    await r.run(0.3);
    const range = about(r, 'ka-lae', 'lc-9');
    const parked = await range.park('acc-eve', 100);
    const craft = range.state().vesselId!;
    r.client(1, board(1, craft));
    await r.run(1);
    r.client(1, { type: 'manage', cmdId: 5, ask: { kind: 'thing', craft, access: { use: 'anyone', take: 'anyone', edit: 'owner' } } });
    await r.run(1);
    r.client(2, board(1, craft));
    await r.run(1);
    expect(r.seat(2)!.result).toMatchObject({ ok: true });
    r.client(2, input(levers(1, (await r.liveTick()) + 12, 255)));
    await r.run(1);
    expect(range.state().range).toBe('open');
    expect(range.away(parked)).toBeLessThan(range.pad.towRadius);
    r.client(1, input(levers(1, (await r.liveTick()) + 12, 255)));
    await r.run(1);
    expect(range.state().range).toBe('count');
    r.client(1, input(levers(2, (await r.liveTick()) + 12, 0)));
    await r.run(1);
    expect(range.state().range).toBe('open');
  }, 60_000);
});

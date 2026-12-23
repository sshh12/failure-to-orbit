/**
 * TWO FRIENDS MEET, DOCK, SHARE A SHIP AND PART, each behind a 150 ms link, on the product's shard and gateway. One
 * flight from the first metre to the last: every case goes on where the one before it stopped.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { SimEvent, VesselSnapshot } from '@/core/contracts/sim';
import { v3 } from '@/core/math/vec3';
import { library } from '../../net/client/harness/world';
import { fliesIn, KESTREL, meet, own, PELICAN, portState, STILL, waits, type Friend, type Meeting } from './meetScene';

let defs: DefLibrary;
let m: Meeting;
let ann: Friend;
let bob: Friend;
let ship = '';

const TOLD: ReadonlySet<SimEvent['type']> = new Set<SimEvent['type']>(['dockCapture', 'docked', 'undocked', 'captureLost', 'activeVesselChanged', 'vesselRemoved', 'jointBroken', 'partDestroyed']);
/** What a pilot was told of docks since the last call. */
const heard = new Map<Friend, number>();
function told(f: Friend): string[] {
  const from = heard.get(f) ?? 0;
  heard.set(f, f.bot.events.length);
  return f.bot.events
    .slice(from)
    .map((e) => e.event)
    .filter((e) => TOLD.has(e.type))
    .map((e) => e.type);
}
const view = (f: Friend): VesselSnapshot => own(f.bot.session.peek())!;
const refusals = (f: Friend): string[] => f.bot.events.flatMap(({ event: e }) => (e.type === 'commandResult' && !e.ok ? [e.reason ?? ''] : []));
const seat = (f: Friend): string | null => m.world.server.u.pilots.get(f.bot.accountId)?.vesselId ?? null;
/** Both draw the same ship, of the same parts, at the same place at the same tick, under the same helm. */
function sameShip(): void {
  const [a, b] = [ann.bot, bob.bot].map((x) => x.session.replica.island!);
  expect(a!.members.map((x) => x.vessel.id).sort()).toEqual(b!.members.map((x) => x.vessel.id).sort());
  for (const x of a!.members) expect(b!.member(x.vessel.id)!.vessel.parts.map((p) => p.instanceId)).toEqual(x.vessel.parts.map((p) => p.instanceId));
  expect(view(ann).helm).toEqual(view(bob).helm);
}

beforeAll(async () => {
  defs = await library();
  m = await meet(defs, { ann: KESTREL, bob: PELICAN }, { gap: 30 });
  ({ ann, bob } = m);
}, 120_000);
afterAll(() => {
  ann?.bot.session.dispose();
  bob?.bot.session.dispose();
});

describe('two friends meet in orbit', () => {
  it('one flies in by her instruments and docks to the other: both are told of one capture and one dock, and sit in one ship', async () => {
    const flight = fliesIn(defs, ann.port, bob.port);
    ann.bot.pilot = flight.hand;
    bob.bot.pilot = waits(bob.port, ann.port);
    await m.world.run(300, () => flight.pilot.done || flight.pilot.failure !== null);
    expect(flight.pilot.failure).toBeNull();
    expect(flight.pilot.report).toMatchObject({ captures: 1, docks: 1, lost: [] });
    await m.world.run(1);
    ann.bot.pilot = bob.bot.pilot = () => STILL;
    ship = view(ann).id;
    expect(view(bob).id).toBe(ship);
    // (A capture is told for each of its two ports.)
    expect(told(ann)).toEqual(['dockCapture', 'dockCapture', 'docked', 'activeVesselChanged']);
    expect(told(bob)).toEqual(['dockCapture', 'dockCapture', 'docked']);
    expect(view(ann).crafts.map((c) => c.ownerCallsign).sort()).toEqual(['ANN', 'BOB']);
    for (const f of [ann, bob]) {
      expect(portState(f.bot.session.peek(), f.port)?.state).toBe('hard');
      expect(f.bot.stats).toMatchObject({ resyncsAsked: 0, reversals: 0, checksumMismatches: 0 });
      expect(f.bot.stats.corrections.maxSize).toBeLessThan(0.05);
    }
    sameShip();
  }, 300_000);

  it('the heavier ship keeps the helm; the guest is told who has it, and steers nothing', async () => {
    expect(view(ann).helm).toMatchObject({ accountId: 'bob', callsign: 'BOB', craftId: bob.craftId });
    const before = { ...view(ann).q };
    ann.bot.pilot = () => ({ ...STILL, throttle: 1, pitch: 1 });
    expect(ann.bot.session.commands.setSasEnabled(false)).toEqual({ ok: false, reason: 'BOB has the helm' });
    expect(ann.bot.session.commands.setRcsEnabled(false).ok).toBe(false);
    await m.world.run(3);
    expect(view(ann).thrust).toBe(0);
    expect(ann.bot.session.peek().readouts.sasEnabled).toBe(true);
    expect(Math.abs(before.x * view(ann).q.x + before.y * view(ann).q.y + before.z * view(ann).q.z + before.w * view(ann).q.w)).toBeGreaterThan(0.9999);
    ann.bot.pilot = () => STILL;
    // Her own craft stays hers to command.
    expect(ann.bot.session.commands.armPort!(ann.port, false).ok).toBe(true);
    await m.world.run(1);
    expect(portState(bob.bot.session.peek(), ann.port)?.armed).toBe(false);
    ann.bot.session.commands.armPort!(ann.port, true);
    await m.world.run(1);
    expect(refusals(ann)).toEqual([]);
  }, 120_000);

  it('the pilot at the helm leaves: the guest has it at once; back, he is the guest, in his own craft', async () => {
    let left: { ok: boolean } | null = null;
    void bob.bot.session.universe.detach().then((r) => (left = r));
    await m.world.run(3);
    expect(left).toMatchObject({ ok: true });
    expect(view(ann).id).toBe(ship);
    expect(view(ann).helm).toMatchObject({ accountId: 'ann', callsign: 'ANN', craftId: ann.craftId });
    ann.bot.session.commands.setSasEnabled(false);
    await m.world.run(1);
    expect(ann.bot.session.peek().readouts.sasEnabled).toBe(false);
    ann.bot.session.commands.setSasEnabled(true);
    await m.world.seat(bob.bot, ship);
    await m.world.run(1);
    expect(view(bob).id).toBe(ship);
    sameShip();
    expect(view(bob).helm.accountId).toBe('ann');
  }, 120_000);

  it('a lost connection changes nothing: she is back at the helm of the same ship', async () => {
    ann.bot.socket.close(4000, 'gone');
    await m.world.run(6);
    expect(ann.bot.session.stores.link.get().state).toBe('online');
    expect([seat(ann), seat(bob), view(ann).id, view(ann).helm.accountId]).toEqual([ship, ship, ship, 'ann']);
    sameShip();
  }, 120_000);

  it('the server is killed while they are docked: both come back to the one ship, where it was', async () => {
    const was = m.world.server.host.islandOfMember(ship)!.island.member(ship)!.vessel;
    const parts = was.parts.length;
    await m.world.server.restart(20);
    await m.world.run(25);
    for (const f of [ann, bob]) expect(f.bot.session.stores.link.get().state).toBe('online');
    expect([seat(ann), seat(bob), view(ann).id, view(bob).id]).toEqual([ship, ship, ship, ship]);
    expect(view(ann).parts).toHaveLength(parts);
    expect(view(ann).links).toHaveLength(1);
    expect(view(ann).helm.accountId).toBe('ann');
    sameShip();
    for (const f of [ann, bob]) told(f);
  }, 120_000);

  it('one asks for a warp: nothing moves before the other has said yes; then both go; neither can be taken along by a jump of the other', async () => {
    const clocks = () => ['ann', 'bob'].map((who) => m.world.server.u.clocks.get(m.world.server.u.pilots.get(who)!.clockId!)!);
    const live = m.world.server.u.live;
    const card = (f: Friend): string[] => f.bot.session.stores.prompts.get().map((p) => p.text);
    ann.bot.session.commands.setWarpLevel(1);
    await m.world.run(1);
    expect(clocks()).toEqual([live, live]);
    expect([card(ann), card(bob)]).toEqual([[], ['ANN asks you to warp together, at 2x']]);
    bob.bot.session.commands.replyProposal!(bob.bot.session.stores.prompts.get()[0]!.id, true);
    await m.world.run(5);
    expect(clocks().map((c) => [c === live, c.rate])).toEqual([[false, 2], [false, 2]]);
    expect(card(bob)).toEqual([]);
    sameShip();
    bob.bot.session.commands.setWarpLevel(0);
    await m.world.run(1);
    expect(clocks().map((c) => c.rate)).toEqual([1, 1]);
    ann.bot.session.commands.jump!({ tick: ann.bot.session.peek().time.myTick + 3600 * 120 });
    await m.world.run(1);
    expect(refusals(ann).at(-1)).toBe('BOB is docked to you: undock first');
    sameShip();
  }, 120_000);

  it('the guest undocks: each has the own ship back and flies it, and sees the other drift away', async () => {
    expect(bob.bot.session.commands.undock!(bob.port).ok).toBe(true);
    await m.world.run(6);
    expect([view(ann).id, view(bob).id]).toEqual([ann.vesselId, bob.vesselId]);
    expect([view(ann).helm.accountId, view(bob).helm.accountId]).toEqual(['ann', 'bob']);
    expect([seat(ann), seat(bob)]).toEqual([ann.vesselId, bob.vesselId]);
    expect(told(ann).filter((t) => t === 'undocked')).toHaveLength(1);
    expect(told(bob).filter((t) => t === 'undocked')).toHaveLength(1);
    const apart = (f: Friend): number => {
      const [a, b] = f.bot.session.peek().vessels;
      return v3.dist(a!.r, b!.r);
    };
    const gap = apart(ann);
    await m.world.run(5);
    expect(apart(ann)).toBeGreaterThan(gap + 0.3);
    expect(apart(bob)).toBeCloseTo(apart(ann), 1);
    const refused = refusals(bob).length;
    for (const f of [ann, bob]) {
      f.bot.session.commands.setSasEnabled(true);
      f.bot.session.commands.setSasMode('prograde');
    }
    await m.world.run(2);
    for (const f of [ann, bob]) expect(f.bot.session.peek().readouts.sasMode).toBe('prograde');
    expect(refusals(bob)).toHaveLength(refused);
  }, 120_000);

  it('with the other ship as the target, prograde and retrograde follow the drift between them: a push against it brings her to a stop beside him', async () => {
    const { commands } = ann.bot.session;
    const push = { ...STILL, translate: { x: 0, y: 1, z: 0 } };
    /** What the server has between the two, m/s. */
    const drift = (): number => {
      const [a, b] = [ann, bob].map((f) => m.world.server.host.islandOfMember(f.vesselId)!.island.member(f.vesselId)!.vessel);
      return v3.dist(a!.v, b!.v);
    };
    expect(commands.setTarget({ kind: 'vessel', id: bob.vesselId }).ok).toBe(true);
    commands.setSasMode('antiTarget');
    await m.world.run(60);
    ann.bot.pilot = () => push;
    await m.world.run(20, () => drift() > 1.5);
    ann.bot.pilot = () => STILL;
    await m.world.run(1);
    expect(drift()).toBeGreaterThan(1.4);

    expect(commands.setNavballMode('target').ok).toBe(true);
    commands.setSasMode('retrograde');
    await m.world.run(60);
    ann.bot.pilot = () => push;
    await m.world.run(30, () => ann.bot.session.peek().readouts.target!.relSpeed! < 0.3);
    ann.bot.pilot = () => STILL;
    await m.world.run(1);
    expect(drift()).toBeLessThan(0.4);
  }, 180_000);

  it('apart by a few metres, each warps when they like: the other is not asked and stays', async () => {
    await m.world.run(10);
    ann.bot.session.commands.setWarpLevel(1);
    await m.world.run(3);
    expect([ann, bob].map((f) => f.bot.session.peek().time.rate)).toEqual([2, 1]);
    expect(bob.bot.session.stores.prompts.get()).toEqual([]);
  }, 120_000);
});

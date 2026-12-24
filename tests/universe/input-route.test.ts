/**
 * AN ACKNOWLEDGEMENT SAYS WHAT HAPPENED AND AT WHICH TICK (netcode-client;
 * builder F10). `UniverseHost.input` answered every accepted input "applied at tick T" and no more:
 *
 *   ITEM 2, THE ROUTE. An input that finds its island BEFORE its stamp is queued, and a quiescent island makes
 *   one step for it at the stamp; one that finds the island AT its stamp is applied at once and no step is made.
 *   The two do not leave the same island (island-core's invariant 9: the step count, and whatever that one step
 *   does), and both were acknowledged "applied at its stamp": a predicting replica, which queued, could not know.
 *
 *   ITEM 1, THE INPUT THAT IS NEVER APPLIED. An input queued for a later tick goes with the island's queue when
 *   its vessel leaves the island before that tick (a rate above the physics warp hands the vessel to the
 *   directory at the island's tick). It had been answered "applied", and nothing answered again.
 *
 * NOW the host's `inputApplied` tell says the fate of the input (`InputFate`): 'queued', 'atOnce', 'refused',
 * and later 'dropped' with the tick the vessel left at. No member of the wire: `inputAck.late` carries an input
 * applied at once with its applied tick, also when that is its stamp, and a dropped input is the wire's
 * `inputDropped { reason: 'refused' }` (a lever sample) or a `commandResult` that is not ok (a command), which
 * the session layer makes from `HostMessages.dropped`.
 */
import { describe, expect, it } from 'vitest';
import { WARP_LEVELS } from '@/core/contracts/defs';
import type { InputAckMessage } from '@/core/contracts/net';
import { v3 } from '@/core/math/vec3';
import { decodeIsland } from '@/sim/island';
import { HostMessages } from '@/universe/messages';
import type { InputFate } from '@/universe/host';
import { controls } from '../unit/sim-island/helpers';
import { FERRY } from './hostRig';
import { rigWithMessages } from './replica';

interface Told {
  /** Whose input (where a case tells several accounts' apart). */
  account?: string;
  seq: number;
  stampTick: number;
  appliedTick: number;
  fate: InputFate;
}

async function scene() {
  const { rg, feed } = await rigWithMessages();
  rg.ship('alpha', 'ann', v3.zero(), v3.zero(), FERRY);
  rg.seat('ann', 'alpha');
  await rg.fly(1);
  const told: Told[] = [];
  rg.host.taps.push({ inputApplied: (_account, _island, seq, stampTick, appliedTick, fate) => void told.push({ seq, stampTick, appliedTick, fate }) });
  const acks = (): InputAckMessage[] => feed.take('ann').filter((m): m is InputAckMessage => m.type === 'inputAck');
  /** Every acknowledgement is written before it is told: the batch of its row is made durable here. */
  const written = (): void => {
    rg.u.flush(true);
  };
  return { rg, feed, told, acks, written };
}

describe('an acknowledgement says what happened and at which tick (request universe-directory-17)', () => {
  it('the route: an input that finds its island before its stamp is told queued and is acknowledged as stamped; one that finds the island AT its stamp is told applied at once and is acknowledged under `late` with its stamp as the applied tick; one that arrives after its stamp is late as before. The two routes do not leave the same island, which is why a replica must know', async () => {
    const { rg, told, acks, written } = await scene();
    const h = rg.host.islandOfMember('alpha')!;
    const lever = (pitch: number) => ({ kind: 'controls' as const, vesselId: 'alpha', controls: controls({ pitch }), sasHold: null });
    // AT ITS STAMP: the island is roused to its clock's tick, and the input is stamped with that tick.
    const now = rg.u.liveTick();
    const at = rg.host.input('ann', lever(0.25), now);
    expect(h.island.tick).toBe(now);
    expect(at.fate).toBe('atOnce');
    expect(at.receipt?.appliedTick).toBe(now);
    // BEFORE ITS STAMP: queued for three ticks on.
    const ahead = rg.host.input('ann', lever(0.5), now + 3);
    expect(ahead.fate).toBe('queued');
    expect(ahead.receipt?.appliedTick).toBe(now + 3);
    // AFTER ITS STAMP: applied at the island's tick, as before.
    const late = rg.host.input('ann', lever(0.75), now - 5);
    expect(late.fate).toBe('atOnce');
    expect(late.receipt?.appliedTick).toBe(now);
    expect(told).toEqual([
      { seq: at.seq, stampTick: now, appliedTick: now, fate: 'atOnce' },
      { seq: ahead.seq, stampTick: now + 3, appliedTick: now + 3, fate: 'queued' },
      { seq: late.seq, stampTick: now - 5, appliedTick: now, fate: 'atOnce' },
    ]);
    // THE WIRE'S `inputAck` (no member of it changed): what was applied at once is under `late` with the tick it
    // was applied at, ALSO WHEN THAT TICK IS ITS STAMP; only an input that waited for its stamp is `stamped`.
    written();
    const ack = acks();
    expect(ack.flatMap((m) => m.late)).toEqual([
      { seq: at.seq, appliedTick: now },
      { seq: late.seq, appliedTick: now },
    ]);
    expect(ack.flatMap((m) => m.stamped)).toEqual([{ from: ahead.seq, to: ahead.seq }]);
  }, 120_000);

  it('why the route must be told: of two copies of one coasting island, the one that holds an input in its queue makes a step at the stamp, the one that is given it at the stamp makes none, and they are not the same island after', async () => {
    const { rg } = await scene();
    const bytes = rg.host.islandOfMember('alpha')!.island.encode();
    const queued = decodeIsland(rg.host.islandDeps, bytes);
    const atOnce = decodeIsland(rg.host.islandDeps, bytes);
    expect(queued.mustIntegrate()).toBe(false);
    const stamp = queued.tick + 4;
    const sample = queued.inputOf('ann', { kind: 'controls', controls: controls({ roll: 0.5 }), sasHold: null }, { tick: stamp, seq: 99 });
    const bring = (island: typeof queued, tick: number): number => {
      let steps = 0;
      for (let k = 0; k < 64 && island.tick < tick; k++) {
        if (island.mustIntegrate()) {
          island.step();
          steps++;
        } else island.advanceTo(tick);
      }
      expect(island.tick).toBe(tick);
      return steps;
    };
    // QUEUED: it lands on rails at the stamp, where the input is due, and steps from there.
    expect(queued.applyInput(sample)).toMatchObject({ accepted: true, appliedTick: stamp });
    const stepsQueued = bring(queued, stamp + 1);
    // AT ONCE: it stands at the stamp when the input comes.
    bring(atOnce, stamp);
    expect(atOnce.applyInput(sample)).toMatchObject({ accepted: true, appliedTick: stamp });
    const stepsAtOnce = bring(atOnce, stamp + 1);
    expect(stepsQueued).toBe(stepsAtOnce + 1);
    expect(queued.hash()).not.toBe(atOnce.hash());
  }, 120_000);

  it('an input queued for a tick after its vessel leaves the island is told DROPPED at the tick the vessel left: a command stamped ahead, then a rate above the physics warp that hands the craft to the directory before the stamp. The craft that cruises does not have the command, the acknowledgement that was waiting is withdrawn, and the session layer is handed the drop', async () => {
    const { rg, feed, told, acks, written } = await scene();
    const h = rg.host.islandOfMember('alpha')!;
    const now = rg.u.liveTick();
    // (An input that is applied before the craft leaves is not spoken of again.)
    const first = rg.host.input('ann', { kind: 'controls', vesselId: 'alpha', controls: controls({ pitch: 0.1 }), sasHold: null }, now);
    expect(first.fate).toBe('atOnce');
    // The pilot's SAS command, stamped eight ticks ahead (her lead), and her levers a tick before it.
    const lever =rg.host.input('ann', { kind: 'controls', vesselId: 'alpha', controls: controls({ pitch: 0.5 }), sasHold: null }, now + 7);
    const sas = rg.host.input('ann', { kind: 'command', vesselId: 'alpha', command: { kind: 'sas', on: true } }, now + 8);
    expect([lever.fate, sas.fate]).toEqual(['queued', 'queued']);
    expect(rg.island('alpha')!.member('alpha')!.vessel.sas.enabled).toBe(false);
    // In the same instant she asks for 100x: the craft is handed to the directory at the island's tick, before both stamps.
    expect(rg.u.timeRequest('ann', now, { kind: 'setRate', warpIndex: WARP_LEVELS.indexOf(100) }).ok).toBe(true);
    rg.host.settle();
    expect(rg.host.islandOfMember('alpha')).toBeNull();
    expect(rg.u.vessel('alpha')!.status).toBe('cruising');
    // NEVER APPLIED, AND SAID SO: each with the tick the craft left its island at.
    const left = h.island.tick;
    expect(left).toBeLessThan(now + 7);
    expect(told.slice(3)).toEqual([
      { seq: lever.seq, stampTick: now + 7, appliedTick: left, fate: 'dropped' },
      { seq: sas.seq, stampTick: now + 8, appliedTick: left, fate: 'dropped' },
    ]);
    // The acknowledgements that waited for their batch are withdrawn (nothing says "applied"), and the drops are handed to the session layer once.
    written();
    const ack = acks();
    expect(ack.flatMap((m) => [...m.late.map((l) => l.seq), ...m.stamped.flatMap((s) => [s.from, s.to])])).toEqual([first.seq]);
    expect(feed.dropped('ann')).toEqual([
      { seq: lever.seq, stampTick: now + 7, tick: left, reason: 'refused' },
      { seq: sas.seq, stampTick: now + 8, tick: left, reason: 'refused' },
    ]);
    expect(feed.dropped('ann')).toEqual([]);
    // The craft the cruise ends with does not have the command.
    rg.run(1);
    expect(rg.u.timeRequest('ann', rg.u.tickOf(rg.u.clocks.get(rg.u.pilots.get('ann')!.clockId!)!), { kind: 'setRate', warpIndex: 0 }).ok).toBe(true);
    rg.host.settle();
    await rg.fly(1);
    expect(rg.island('alpha')?.member('alpha')?.vessel.sas.enabled).toBe(false);
  }, 120_000);

  // WHAT F10 LEFT OPEN, BOTH COVERED BY F11. (1) THE CRAFT STAYS AND THE PILOT GOES: nothing left the island, so
  // nothing of `dropQueued` saw it; the island refused the queued input at its stamp and said so nowhere.
  it('a pilot who leaves the helm before the stamp of inputs she was told are queued, while her craft stays in its island (it burns on, unattended): each is told DROPPED at the tick she left the helm, the acknowledgements that waited are withdrawn, the session layer is handed the drops once, and the craft that flies on does not have the command', async () => {
    const { rg, feed, told, acks, written } = await scene();
    const h = rg.host.islandOfMember('alpha')!;
    // She burns: her craft is integrated, and stays in its island when she leaves (U16: an unattended run).
    expect(rg.host.input('ann', { kind: 'controls', vesselId: 'alpha', controls: controls({ throttle: 1 }), sasHold: null }).fate).toBe('atOnce');
    await rg.fly(0.5);
    expect(h.island.mustIntegrate()).toBe(true);
    const now = h.island.tick;
    const lever = rg.host.input('ann', { kind: 'controls', vesselId: 'alpha', controls: controls({ throttle: 1, pitch: 0.5 }), sasHold: null }, now + 7);
    const sas = rg.host.input('ann', { kind: 'command', vesselId: 'alpha', command: { kind: 'sas', on: true } }, now + 8);
    expect([lever.fate, sas.fate]).toEqual(['queued', 'queued']);
    // IN THE SAME INSTANT SHE LEAVES THE SEAT. The craft is not taken from its island: it is flown on, nobody aboard.
    expect(rg.u.leave('ann').ok).toBe(true);
    rg.host.settle();
    expect(rg.host.islandOfMember('alpha')?.id).toBe(h.id);
    expect(rg.u.vessel('alpha')!.status).toBe('unattended');
    expect(h.island.member('alpha')!.pilot).toBeNull();
    // NEVER APPLIED, AND SAID SO: each with the tick she left the helm at, before both stamps.
    const dropped = told.filter((t) => t.fate === 'dropped');
    expect(dropped.map((t) => t.seq)).toEqual([lever.seq, sas.seq]);
    const left = dropped[0]!.appliedTick;
    expect(left).toBeGreaterThanOrEqual(now);
    expect(left).toBeLessThan(now + 7);
    expect(dropped).toEqual([
      { seq: lever.seq, stampTick: now + 7, appliedTick: left, fate: 'dropped' },
      { seq: sas.seq, stampTick: now + 8, appliedTick: left, fate: 'dropped' },
    ]);
    // No acknowledgement says "applied" of either, and the drops are handed to the session layer once.
    written();
    const named = acks().flatMap((m) => [...m.late.map((l) => l.seq), ...m.stamped.flatMap((s) => [s.from, s.to])]);
    expect(named).not.toContain(lever.seq);
    expect(named).not.toContain(sas.seq);
    expect(feed.dropped('ann')).toEqual([
      { seq: lever.seq, stampTick: now + 7, tick: left, reason: 'refused' },
      { seq: sas.seq, stampTick: now + 8, tick: left, reason: 'refused' },
    ]);
    expect(feed.dropped('ann')).toEqual([]);
    // The craft that flies on past both stamps does not have the command.
    await rg.fly(0.5);
    const after = rg.host.vesselOf('alpha')!.vessel;
    expect(rg.host.islandOfMember('alpha')?.island.tick ?? Infinity).toBeGreaterThan(now + 8);
    expect(after.sas.enabled).toBe(false);
  }, 120_000);

  // (2) A RESTORED HOST: what it had answered 'queued' was in memory alone (the island's queue is in the island's
  // bytes, what was said of it was nowhere), so an input a client had been told is queued, and that was dropped
  // after a restart, was never spoken of again. It is in the island's document now, in the batch of the input.
  it('a host that was killed and restored knows what its islands\' queues were answered: two inputs told queued and acknowledged as stamped, the process dies and starts again, then a rate above the physics warp hands the craft to the directory before both stamps: each is told DROPPED by the restored host, and its session layer is handed the drops', async () => {
    const { rg, feed, acks, written } = await scene();
    const now = rg.u.liveTick();
    expect(rg.host.input('ann', { kind: 'controls', vesselId: 'alpha', controls: controls({ pitch: 0.1 }), sasHold: null }, now).fate).toBe('atOnce');
    const lever = rg.host.input('ann', { kind: 'controls', vesselId: 'alpha', controls: controls({ pitch: 0.5 }), sasHold: null }, now + 7);
    const sas = rg.host.input('ann', { kind: 'command', vesselId: 'alpha', command: { kind: 'sas', on: true } }, now + 8);
    expect([lever.fate, sas.fate]).toEqual(['queued', 'queued']);
    // Durable, and acknowledged as stamped: the client holds both as inputs that will be applied at their stamps.
    written();
    expect(acks().flatMap((m) => m.stamped)).toEqual([{ from: lever.seq, to: sas.seq }]);
    expect(feed.dropped('ann')).toEqual([]);
    // THE PROCESS DIES AND STARTS AGAIN: a new host over the store, a new assembler of its messages.
    await rg.restore();
    const restored = new HostMessages(rg.host);
    const told: Told[] = [];
    rg.host.taps.push({ inputApplied: (_account, _island, seq, stampTick, appliedTick, fate) => void told.push({ seq, stampTick, appliedTick, fate }) });
    const h = rg.host.islandOfMember('alpha')!;
    expect(h.island.tick).toBeLessThan(now + 7);
    // She asks for 100x: the craft is handed to the directory at the island's tick, before both stamps.
    expect(rg.u.timeRequest('ann', rg.u.liveTick(), { kind: 'setRate', warpIndex: WARP_LEVELS.indexOf(100) }).ok).toBe(true);
    rg.host.settle();
    expect(rg.host.islandOfMember('alpha')).toBeNull();
    const left = h.island.tick;
    expect(left).toBeLessThan(now + 7);
    expect(told).toEqual([
      { seq: lever.seq, stampTick: now + 7, appliedTick: left, fate: 'dropped' },
      { seq: sas.seq, stampTick: now + 8, appliedTick: left, fate: 'dropped' },
    ]);
    expect(restored.dropped('ann')).toEqual([
      { seq: lever.seq, stampTick: now + 7, tick: left, reason: 'refused' },
      { seq: sas.seq, stampTick: now + 8, tick: left, reason: 'refused' },
    ]);
  }, 120_000);

  // RESTATED BY universe F24 (2026-12-15) FOR THE ISLAND's LAW OF contact-docking's 0b2e11a2
  // (A PILOT's INPUT IS ADDRESSED TO HER SEAT). Until then Ann's levers naming Bob's ship were refused ('Not aboard this vessel');
  // from 0b2e11a2 they are hers - applied to the ship her seat is in, whatever id they state - and red here on b35f2623's export
  // (green on 2803e142's). The island refuses such an input from an account WITH NO SEAT in it: Cy's, here.
  it('an input the island does not take is told refused and is not acknowledged as applied', async () => {
    // Bob flies his own ship 150 m away: one island. Cy is connected and seated nowhere.
    const { rg, feed } = await rigWithMessages();
    rg.ship('alpha', 'ann', v3.zero(), v3.zero(), FERRY);
    rg.ship('beta', 'bob', { x: 0, y: 150, z: 0 }, v3.zero(), FERRY);
    rg.seat('ann', 'alpha');
    rg.seat('bob', 'beta');
    rg.u.connect('cy', 'CY');
    await rg.fly(3);
    expect(rg.host.islandOfMember('beta')!.id).toBe(rg.host.islandOfMember('alpha')!.id);
    const told: Told[] = [];
    rg.host.taps.push({ inputApplied: (account, _island, seq, stampTick, appliedTick, fate) => void told.push({ account, seq, stampTick, appliedTick, fate }) });
    const acks = (accountId: string): InputAckMessage[] => feed.take(accountId).filter((m): m is InputAckMessage => m.type === 'inputAck');
    const seqs = (ack: InputAckMessage[]): number[] => ack.flatMap((m) => [...m.late.map((l) => l.seq), ...m.stamped.flatMap((s) => [s.from, s.to])]);
    const refused = rg.host.input('cy', { kind: 'controls', vesselId: 'beta', controls: controls({ pitch: 1 }), sasHold: null });
    expect(refused.acceptance.accepted).toBe(true);
    expect(refused.receipt?.accepted).toBe(false);
    expect(refused.fate).toBe('refused');
    expect(told[told.length - 1]).toMatchObject({ account: 'cy', seq: refused.seq, fate: 'refused' });
    // (Ann's levers naming Bob's ship are hers: applied at once to the ship her seat is in.)
    const hers = rg.host.input('ann', { kind: 'controls', vesselId: 'beta', controls: controls({ pitch: 1 }), sasHold: null });
    expect(hers.fate).toBe('atOnce');
    const island = rg.host.islandOfMember('alpha')!.island;
    expect([island.seatOf('ann')!.vesselId, island.seatOf('ann')!.controls.pitch, island.seatOf('bob')!.controls.pitch], 'latched in HER seat on alpha; Bob\'s untouched').toEqual(['alpha', 1, 0]);
    const applied = rg.host.input('ann', { kind: 'controls', vesselId: 'alpha', controls: controls({ pitch: 0.5 }), sasHold: null });
    expect(applied.fate).toBe('atOnce');
    rg.u.flush(true);
    expect(seqs(acks('cy')), 'the refused input is not acknowledged').toEqual([]);
    expect(seqs(acks('ann'))).toEqual([hers.seq, applied.seq]);
    expect(feed.dropped('cy')).toEqual([]);
    expect(feed.dropped('ann')).toEqual([]);
  }, 120_000);
});

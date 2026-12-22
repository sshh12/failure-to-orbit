/**
 * THE GATEWAY'S WORD THAT A SESSION'S BUDGET LET A STATE FORM GO, AT THE SHARD (`ToShard` `replicaLost`; request
 * server-persistence-16, contact-docking's d3dced20): the shard tells the island that A SENDER DID NOT DELIVER AN
 * OUTCOME (`Island.outcomeLost`), not that a replica holds the island whole (`Island.replicaLost`: the word of an
 * `islandEnter`). The two differ for a member the island has NO TWIN of (a piece it no longer follows: its last
 * outcome put it right and its twin was let go) and for one HELD ON THE BODY: of a replica that holds the member
 * to the bit nothing is due; a replica that lost the member's last word is put right by nothing but a whole
 * outcome, and the member's next state form would be a difference against a state it never had.
 *
 * THE FLIGHT (one isolate; the island is read where it stands, which no worker allows): the scenario's stack
 * lifts off its pad, burns four seconds, closes its throttle and falls back on the flat stand-in for ground,
 * the compact contact outcome on (`COMPACT_OUTCOMES`). From the first part that breaks, one member at a time
 * that is not the pilot's craft, has no outcome due and is in no contact is said lost by the gateway's message.
 * READ: every operation the session is sent (the shard's frames, decoded: no budget stands between), and what
 * the island says is due of the member after a pass in which no time passes (the message is carried out, no
 * tick is stepped).
 */
import { describe, expect, it } from 'vitest';
import type { IslandEnterMessage, IslandOpMessage, ServerMessage } from '@/core/contracts/net';
import { isStateOutcome, type Island } from '@/sim/island';
import { makeRig } from './rig';

interface Hosted {
  id: string;
  island: Island;
}

/** A member said lost: where the island stood, how many operations the session had been sent, and what the island said of it then. */
interface Said {
  vesselId: string;
  atTick: number;
  atOp: number;
  /** Held on the body when it was said lost (asleep, on its clamps). */
  held: boolean;
  /** Ticks since the session was last sent an operation of it; null when it never was. */
  quiet: number | null;
  /** `Island.outcomePending` after the message was carried out and before the next tick. */
  due: boolean;
}

const sample = (seq: number, applyTick: number, throttle: number) => ({ seq, applyTick, sasHold: null, throttle, pitch: 0, yaw: 0, roll: 0, tx: 0, ty: 0, tz: 0 });

describe('a state form that a session\'s budget let go, at the shard', () => {
  it('THE GATEWAY\'S `replicaLost` IS `Island.outcomeLost`: a member of a wreck that the island has no twin of, and one HELD ON THE BODY, is due a whole outcome at once and told WHOLE at the next control tick; no member said lost is told a state form before a whole outcome', async () => {
    const rig = await makeRig(null, { compactOutcomes: true });
    const islands = (): Hosted[] => [...(rig.core as unknown as { host: { islands: Map<string, Hosted> } }).host.islands.values()];
    rig.tell({ t: 'open', session: 1, accountId: 'acc-1', callsign: 'ANN', token: 'tok-1', resume: false });
    await rig.run(0.2);
    rig.client(1, { type: 'spawn', reqId: 1, request: { vehicleId: 'meridian-lunar', site: 'ka-lae', pad: 'lc-1', slot: { kind: 'live' }, name: 'Stack' } });
    await rig.run(0.5);
    // (A launch is booked before its seat and seated by the directory's effect - request universe-directory-45 way (a).)
    const seat = rig.seat(1, 1)!;
    expect(seat.result).toMatchObject({ ok: true });
    const own = (seat.result as { vesselId: string }).vesselId;
    const sent = (): ServerMessage[] => rig.messages.get(1) ?? [];
    const number = (sent().find((m) => m.type === 'islandEnter') as IslandEnterMessage).island;
    // Lift-off by staging at full throttle, four seconds of thrust, then the throttle closed: the stack falls back.
    const t0 = await rig.liveTick();
    rig.client(1, { type: 'input', samples: [sample(1, t0 + 12, 255)] }, { type: 'command', cmdId: 1, tick: t0 + 12, command: { kind: 'stage' } });
    await rig.run(4);
    const t1 = await rig.liveTick();
    rig.client(1, { type: 'input', samples: [sample(2, t1 + 12, 0)] });
    const ops = (): IslandOpMessage[] => sent().filter((m): m is IslandOpMessage => m.type === 'islandOp');
    const broken = (): boolean => ops().some((m) => m.body.op === 'destroy' || m.body.op === 'split');
    for (let s = 0; s < 120 && !broken(); s++) await rig.run(1);
    expect(broken(), 'the stack broke within two minutes of its fall').toBe(true);

    // ONE MEMBER AT A TIME, the clock moved BEFORE each pass from here on (the island stands at the clock after it):
    // a member of which nothing is due and that is in no contact is said lost by the gateway's message; a pass in
    // which no time passes carries the message out; then four control ticks.
    const said: Said[] = [];
    const done = new Set<string>([own]);
    const step = 1 / 30;
    for (let pass = 0; pass < 30 * 14; pass++) {
      await rig.jump(step);
      const h = islands().find((x) => x.island.members.some((m) => m.vessel.id === own));
      if (!h) break;
      const pick = h.island.members.find((m) => !done.has(m.vessel.id) && !h.island.outcomePending(m.vessel.id) && !h.island.inContact(m.vessel.id));
      if (!pick) continue;
      const id = pick.vessel.id;
      done.add(id);
      const before = ops();
      const last = before.filter((m) => m.vesselId === id).at(-1);
      const atTick = h.island.tick;
      rig.tell({ t: 'replicaLost', island: number, vesselId: id });
      await rig.jump(0);
      expect(h.island.tick, 'no tick is stepped by a pass in which no time passes').toBe(atTick);
      said.push({ vesselId: id, atTick, atOp: before.length, held: pick.vessel.hold !== null, quiet: last ? atTick - last.tick : null, due: h.island.outcomePending(id) });
      for (let k = 0; k < 4; k++) await rig.jump(step);
    }
    // The rest of the flight, to the end of the island or twelve seconds on.
    for (let s = 0; s < 12 && islands().length > 0; s++) await rig.run(1);

    const all = ops();
    const lines: string[] = [];
    let wholeAtOnce = 0;
    for (const x of said) {
      const mine = all.slice(x.atOp).filter((m) => m.vesselId === x.vesselId);
      const first = mine.find((m) => m.body.op === 'outcome');
      const form = first && first.body.op === 'outcome' ? (isStateOutcome(first.body.member) ? 'state' : 'whole') : null;
      // THE LAW OF THE FORM: the first outcome a member is told after it was said lost is WHOLE (a state form is a
      // difference against what a replica holds, and the island was told that it does not know that).
      expect(form === null || form === 'whole', `${x.vesselId}: the first outcome after it was said lost is a ${form} form (+${first ? first.tick - x.atTick : 0} ticks)`).toBe(true);
      // DUE AT ONCE, by the island's own word: then it is the next thing the session is sent of the member, whole,
      // stamped at the next control tick (within two of them, whatever tick the island stood at).
      const atOnce = first !== undefined && form === 'whole' && mine[0] === first && first.tick > x.atTick && first.tick - x.atTick <= 8;
      if (x.due) expect(atOnce, `${x.vesselId}: an outcome was due at once and ${first ? `the first one came ${first.tick - x.atTick} ticks on` : 'none came'}`).toBe(true);
      if (x.due && atOnce) wholeAtOnce++;
      lines.push(`${x.vesselId}${x.held ? ' (HELD ON THE BODY)' : ''}, ${x.quiet === null ? 'never told before' : `last told ${x.quiet} ticks before`}: due at once ${x.due}; ${first ? `first outcome ${form} at +${first.tick - x.atTick} ticks` : mine.length > 0 ? `no outcome, then ${mine[0]!.body.op}` : 'nothing more of it'}`);
    }
    const held = said.filter((x) => x.held);
    const due = said.filter((x) => x.due);
    console.log(`the gateway's replicaLost at the shard: ${said.length} member(s) said lost when nothing was due of them and they were in no contact; ${due.length} DUE AT ONCE by the island's word (${due.filter((x) => x.held).length} held on the body, ${due.filter((x) => !x.held).length} not), each told WHOLE at the next control tick (${wholeAtOnce}); ${held.length} held member(s) said lost\n  ${lines.join('\n  ')}`);
    expect(said.length).toBeGreaterThanOrEqual(3);
    // WHAT `Island.replicaLost` DID NOT DO: a member the island has no twin of is due at once ...
    expect(due.filter((x) => !x.held).length).toBeGreaterThan(0);
    // ... AND SO IS A MEMBER HELD ON THE BODY (a launch clamp that stands on the pad: told nothing for a contact).
    expect(held.length).toBeGreaterThan(0);
    expect(held.every((x) => x.due)).toBe(true);
    expect(wholeAtOnce).toBe(due.length);
    expect(rig.logged.filter((l) => l['event'] === 'fatal')).toEqual([]);
  }, 600_000);
});

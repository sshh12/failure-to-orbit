/**
 * THE ENTER THAT ANSWERS A CLIENT's `resync` IS PAID IN FULL (review 2 of server-persistence, finding 8; src/net/session/
 * server.ts `resyncAnswerDue`, budget.ts `OfferInfo.enterCharged`). An island sent whole is outside the downstream budget up
 * to `islandEnterFreeBytes` (256 kB: joining an island is not charged); the reviewer's client asked again twice a second and
 * was sent 15.6 kB/s of an island of one craft that the budget never charged. Held on the REAL `ServerSession`: the same
 * enter offered to two sessions, one of which asked for it with a `resync`: the one that asked pays its bytes, the other
 * nothing; the enter after it (no resync before it) is free again.
 */
import { describe, expect, it } from 'vitest';
import type { ServerMessage } from '@/core/contracts/wire';
import { randomMessage } from '@/net/codec/messages';
import { Gen } from '@/net/codec/schema';
import { encodeMessage } from '@/net/codec/framing';
import { TestGateway } from './helpers/gateway';
import { NARROW } from './helpers/narrow';
import { HandleTableOut } from '@/net/codec/handles';

const sizeOf = (m: ServerMessage): number => encodeMessage(m, new HandleTableOut()).length;

/** The largest of five hundred random enters (the codec's own generator). */
function enterOf(): Extract<ServerMessage, { type: 'islandEnter' }> {
  let best: Extract<ServerMessage, { type: 'islandEnter' }> | null = null;
  for (let seed = 1; seed < 500; seed++) {
    const m = randomMessage('islandEnter', new Gen(seed));
    if (best === null || sizeOf(m) > sizeOf(best)) best = m;
  }
  return best!;
}

describe('a resync is paid from the session\'s budget', () => {
  it('THE ENTER THAT ANSWERS A RESYNC IS CHARGED ITS BYTES; one that answers nothing is free (up to the allowance), and so is the next', () => {
    const enter = enterOf();
    const bytes = sizeOf(enter);
    const asked = new TestGateway(NARROW, () => undefined);
    const plain = new TestGateway(NARROW, () => undefined);
    for (const gw of [asked, plain]) gw.at(1000);
    asked.session.messages([{ type: 'resync', island: enter.island, epoch: enter.epoch, tick: enter.tick, reason: 'ring' }]);
    expect(asked.session.resyncs.ring).toBe(1);
    const before = [asked.session.budget.balance, plain.session.budget.balance];
    for (const gw of [asked, plain]) {
      gw.push(enter);
      gw.at(1001);
    }
    const paid = [before[0]! - asked.session.budget.balance, before[1]! - plain.session.budget.balance];
    console.log(`an enter of ${bytes} B: the session that asked for it paid ${paid[0]!.toFixed(0)} B of its bucket, the other ${paid[1]!.toFixed(0)} B`);
    // (The bucket refills between the two reads by the same few bytes for both: the difference is the enter's charge.)
    expect(paid[0]! - paid[1]!).toBeGreaterThanOrEqual(bytes - 1);
    // The enter after it, with no resync of its own, is free again.
    const again = asked.session.budget.balance;
    asked.push({ ...enter, tick: enter.tick + 4 });
    asked.at(1002);
    expect(again - asked.session.budget.balance).toBeLessThan(bytes / 2);
  });
});

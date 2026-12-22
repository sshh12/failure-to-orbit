/**
 * A PROMPT WAITS FOR THE BATCH THAT HELD ITS DECISION, NOT FOR THE NEWEST (request universe-directory-33;
 * `DirectoryDocuments.take`, part 3).
 *
 * Part 3 of a take (the own clock's message, the live clock's, the prompts) was told only when the store's
 * `durableSeq` had reached the directory's CURRENT `writeSeq` (`provisionalNow`). An island in flight writes a batch
 * every pass, and a store says a batch durable after the pass that handed it over: WHILE ANY ISLAND OF THE SHARD
 * FLEW, NO SESSION WAS EVER TOLD A PROMPT. NOW each part-3 message is worded where the decision that changed it was
 * told (the host's point in its sequence, as part 1's decisions are) and kept with the batch that held it
 * (`writeSeq` then); a take tells, of each kind, the newest whose batch is durable. THE LAW STAYS: nothing is told
 * before the batch that decided it is durable (15.1; review 1, finding 3).
 *
 * THE SCENE: Ann flies under thrust (her island reports, and a batch is written, every pass); Bob sits in his ship
 * 5 km away. A gateway's passes: the host runs, then each session's take (which hands the pass's batch to the
 * store). The store takes every batch and makes it durable only when the case says so (`MemoryStorage.lag`).
 * Bob asks Ann to link: a prompt for Ann, decided in batch P.
 */
import { describe, expect, it } from 'vitest';
import type { ServerMessage } from '@/core/contracts/net';
import { v3 } from '@/core/math/vec3';
import { HostMessages } from '@/universe/messages';
import { FERRY, hostRig } from './hostRig';
import { wireExact } from './replica';

const linkPrompts = (messages: readonly ServerMessage[]): number => messages.filter((m) => m.type === 'prompts' && m.prompts.some((p) => p.kind === 'link')).length;

describe('a prompt waits for the batch that held its decision (request universe-directory-33)', () => {
  it('WHILE AN ISLAND FLIES: a prompt whose batch is not durable is not told; once that batch is durable it is told at the next take, while the batches after it are not durable; and with a store one batch behind at every take, it is told two passes after it was asked', async () => {
    const rg = await hostRig(undefined, { padDuties: false });
    const feed = new HostMessages(rg.host);
    rg.ship('alpha', 'ann', v3.zero(), v3.zero(), FERRY);
    rg.ship('beta', 'bob', { x: 0, y: 5000, z: 0 }, v3.zero(), FERRY);
    rg.seat('ann', 'alpha');
    rg.seat('bob', 'beta');
    let k = 0;
    /** One pass of a gateway: the host runs, then each session's take. Ann's messages; Bob's in `bobSaid`. */
    let bobSaid: ServerMessage[] = [];
    const pass = async (): Promise<ServerMessage[]> => {
      rg.time.advance(k++ % 3 === 2 ? 34 : 33);
      await rg.host.runAwaited({ upMs: rg.time.upMs() });
      const ann = feed.take('ann');
      bobSaid = feed.take('bob');
      return ann;
    };
    rg.host.input('ann', { kind: 'controls', vesselId: 'alpha', controls: wireExact({ throttle: 1 }), sasHold: null });
    for (let i = 0; i < 10; i++) await pass();
    // THE STORE TAKES EVERY BATCH AND MAKES NONE DURABLE until it is told.
    rg.storage.lag(true);
    const link = rg.u.timeRequest('bob', rg.u.liveTick(), { kind: 'link', accountId: 'ann' });
    expect(link.ok).toBe(true);
    /** The batch that holds the decision. */
    const p = rg.u.writeSeq;
    // NOT DURABLE: twenty passes of flight, a batch each, and the store durable up to the batch before the prompt's.
    rg.storage.settle(p - 1);
    let told = 0;
    const written: number[] = [];
    for (let i = 0; i < 20; i++) {
      told += linkPrompts(await pass());
      written.push(rg.storage.batches[rg.storage.batches.length - 1]!.seq);
    }
    expect(rg.storage.durableSeq).toBe(p - 1);
    // (The island flew: a batch every pass.)
    expect(written[written.length - 1]! - p).toBeGreaterThanOrEqual(19);
    expect(told, 'a prompt told before its batch was durable').toBe(0);
    // ITS BATCH IS DURABLE, THE TWENTY AFTER IT ARE NOT: told at the next take.
    rg.storage.settle(p);
    const next = await pass();
    expect(rg.storage.durableSeq).toBe(p);
    expect(rg.u.writeSeq).toBeGreaterThan(p + 19);
    expect(linkPrompts(next), 'the prompt, its batch durable and the later ones not').toBe(1);
    expect(next.find((m) => m.type === 'prompts')).toMatchObject({ prompts: [{ id: link.proposalId, kind: 'link', fromCallsign: 'BOB' }] });
    // ONCE: not told again by the takes after it.
    rg.storage.settle();
    for (let i = 0; i < 5; i++) expect(linkPrompts(await pass())).toBe(0);
    // A STORE ONE BATCH BEHIND AT EVERY TAKE (the server's rig while anything flies: every batch is durable once the
    // pass that handed it over is done; the server's scratch case b15/promptHeld): Ann declines; then SHE, flying,
    // asks Bob, who sits, to link: a prompt for the session of a pilot whose own island does not fly.
    expect(rg.u.timeRequest('ann', rg.u.liveTick(), { kind: 'reply', proposalId: link.proposalId!, accept: false })).toMatchObject({ ok: true });
    for (let i = 0; i < 3; i++) {
      await pass();
      rg.storage.settle();
    }
    const asked = rg.u.timeRequest('ann', rg.u.liveTick(), { kind: 'link', accountId: 'bob' });
    expect(asked).toMatchObject({ ok: true });
    let after: number | null = null;
    for (let i = 1; i <= 6 && after === null; i++) {
      await pass();
      // (At every take the newest batch, the pass's own, is not durable.)
      expect(rg.storage.durableSeq).toBeLessThan(rg.u.writeSeq);
      if (linkPrompts(bobSaid) > 0) after = i;
      rg.storage.settle();
    }
    expect(after, 'passes from the ask to the prompt, the store one batch behind').toBe(2);
    expect(bobSaid.find((m) => m.type === 'prompts')).toMatchObject({ prompts: [{ id: asked.proposalId, kind: 'link', fromCallsign: 'ANN' }] });
    rg.host.dispose();
  }, 120_000);
});

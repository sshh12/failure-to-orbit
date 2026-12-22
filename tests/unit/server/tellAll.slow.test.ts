/**
 * ONE CALL OF THE DOOR A PASS FOR ALL SESSIONS (server/shard/core.ts `ShardCore.pass`, server/shard/directory.ts
 * `DirectoryDoor.tellAll`): the core makes EVERY session's island part first (each one's `IslandStream.take`
 * hands what is unwritten to the store) and hands them over in one call; the directory's half then tells the
 * sessions in order. THAT ORDER IS SAFE ONLY WHILE TELLING A SESSION MARKS NOTHING IN THE DIRECTORY: a mark that
 * an earlier session's documents leave stands, unflushed, before every later session's
 * `DirectoryDocuments.take`, which finds the directory provisional and holds that session's clocks and prompts
 * (part 3) every pass for as long as the earlier session is seated (request universe-directory-31 item 2: until
 * the universe's d5c6ee43 the own clock's message of a flying session wrote a row of `chain`).
 *
 * Three sessions in this order: two pilots seated on two pads of one site, and a third session open in the menu.
 *
 *   ON THEIR PADS   the first pilot asks to link with the second: THE PROMPT IS TOLD TO THE LATER SESSION by the
 *                   third pass after the request (the first writes the request's batch, which is durable when the
 *                   pass's batches have left; the second pass on 517bd7a2, the third before the universe's
 *                   67bb83ac; the order of one call a session tells it at the same pass).
 *   ONE FLIES       the first lifts off and flies four seconds under thrust: AT EVERY PASS EACH SESSION'S TAKE
 *                   FINDS THE DIRECTORY AT THE WRITE NUMBER THE PASS'S FIRST TAKE FOUND (nothing a session is told
 *                   marks the directory before the next one's take); and in the air the first asks to link with the
 *                   third, whose prompt is told BY THE THIRD PASS AFTER THE REQUEST (the second on 517bd7a2), while
 *                   the first flies (a batch every pass: since the universe's 67bb83ac a prompt waits for the batch
 *                   of its own decision, request universe-directory-33; until it no prompt was told while an island
 *                   flew).
 *   THE TWIN        the same flight with the universe's `chain.read` switched off (a document's read of the coast
 *                   of a row an island flies extends and keeps the chain, as before d5c6ee43): a later session's
 *                   take finds the directory marked by the earlier session's telling at some of the passes under
 *                   thrust (13 of 113 on 2f7c018d, 23 of 113 on 517bd7a2: the passes at which the island's report
 *                   moved the row's head).
 */
import { describe, expect, it } from 'vitest';
import type { ClientMessage } from '@/core/contracts/net';
import { DirectoryDocuments } from '@/universe/messages';
import { switchRulesOff } from '@/universe/ruleSwitch';
import { makeRig } from './rig';

const LEAD = 18;
const settled = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** One `DirectoryDocuments.take` made where a session is told (with the stream's take of the pass): the pass, the account, the directory's write and durable numbers. */
interface Take {
  pass: number;
  account: string;
  write: number;
  durable: number;
}

interface Flown {
  shape: string;
  linkAnswered: boolean;
  /** Passes from the link request's to the pass whose frame told the second session the prompt (null: never within 30). */
  promptAfter: number | null;
  /** The takes of those passes, as text. */
  padTakes: string;
  /** In the air: whether the first pilot's link request to the third session was taken, and the passes to the frame that told the third its prompt (null: never within 30). */
  flyingLinkAnswered: boolean;
  promptWhileFlying: number | null;
  /** The passes under thrust with every session told, and those at which a later session's take found another write number than the first. */
  passesFlying: number;
  marked: { pass: number; writes: string }[];
  provisionalFlying: number;
  takesFlying: number;
}

async function flight(chainReadOff: boolean): Promise<Flown> {
  const restore = chainReadOff ? switchRulesOff(['chain.read']) : (): void => undefined;
  const proto = DirectoryDocuments.prototype as unknown as { take: (accountId: string, of?: unknown) => unknown };
  const take = proto.take;
  const takes: Take[] = [];
  let pass = 0;
  proto.take = function (this: { universe: { writeSeq: number; storage: { durableSeq: number } } }, accountId: string, of?: unknown) {
    if (of !== undefined && of !== null) takes.push({ pass, account: accountId, write: this.universe.writeSeq, durable: this.universe.storage.durableSeq });
    return take.call(this, accountId, of);
  };
  try {
    const a = await makeRig(null, { rules: 'default' });
    const step = async (): Promise<void> => {
      pass++;
      await a.run(1 / 30 - 0.001);
      await settled();
    };
    for (const [n, pad] of [[1, 'lc-1'], [2, 'lc-2']] as const) {
      a.tell({ t: 'open', session: n, accountId: `acc-${n}`, callsign: `PILOT${n}`, token: `tok-${n}`, resume: false });
      for (let k = 0; k < 6; k++) await step();
      a.client(n, { type: 'subscribe', change: { padSites: ['ka-lae'] } }, { type: 'spawn', reqId: 1, request: { vehicleId: 'meridian-lunar', site: 'ka-lae', pad, slot: { kind: 'live' }, name: `Pad ${n}` } });
      for (let k = 0; k < 15; k++) await step();
    }
    // The third session: open in the menu, no craft (a pilot record all the same: a link request can name it).
    a.tell({ t: 'open', session: 3, accountId: 'acc-3', callsign: 'PILOT3', token: 'tok-3', resume: false });
    for (let k = 0; k < 6; k++) await step();
    /** Passes from `askedAt` to the frame that told `session` a link prompt of PILOT1 after its `from`-th message (null: none within 30). */
    const promptOf = (session: number, from: number, askedAt: number): number | null =>
      (a.messages.get(session) ?? []).slice(from).some((m) => m.type === 'prompts' && m.prompts.some((p) => p.kind === 'link' && p.fromCallsign === 'PILOT1')) ? pass - askedAt : null;
    const answered = (cmdId: number): boolean => (a.said.find((m) => m.t === 'cmd' && m.session === 1 && m.cmdId === cmdId) as { ok: boolean } | undefined)?.ok === true;
    // ON THEIR PADS: the first pilot asks to link with the second; the prompt is a LATER session's.
    let t0 = await a.liveTick();
    const askedAt = pass;
    const from = (a.messages.get(2) ?? []).length;
    a.client(1, { type: 'time', cmdId: 30, tick: t0 + LEAD, request: { kind: 'link', accountId: 'acc-2' } });
    let promptAfter: number | null = null;
    for (let k = 0; k < 30 && promptAfter === null; k++) {
      await step();
      promptAfter = promptOf(2, from, askedAt);
    }
    const padTakes = takes.filter((t) => t.pass > askedAt && t.pass <= pass).map((t) => `pass +${t.pass - askedAt} ${t.account} write ${t.write} durable ${t.durable}`).join('; ');
    // ONE FLIES: the first lifts off, a lever sample every pass, four seconds; a second into the climb it asks to
    // link with the third session.
    t0 = await a.liveTick();
    let seq = 0;
    const lever = (k: number): ClientMessage => ({ type: 'input', samples: [{ seq: ++seq, applyTick: t0 + LEAD + 4 * k, sasHold: null, throttle: 255, pitch: 0, yaw: 0, roll: 0, tx: 0, ty: 0, tz: 0 }] });
    a.client(1, lever(0), { type: 'command', cmdId: 31, tick: t0 + LEAD, command: { kind: 'stage' } });
    const flyingFrom = pass + 1;
    let askedFlying = 0;
    let fromFlying = 0;
    let promptWhileFlying: number | null = null;
    for (let k = 1; k <= 120; k++) {
      await step();
      a.client(1, lever(k));
      if (k === 30) {
        askedFlying = pass;
        fromFlying = (a.messages.get(3) ?? []).length;
        a.client(1, { type: 'time', cmdId: 32, tick: t0 + LEAD + 4 * k, request: { kind: 'link', accountId: 'acc-3' } });
      }
      if (k > 30 && k <= 60 && promptWhileFlying === null) promptWhileFlying = promptOf(3, fromFlying, askedFlying);
    }
    // (From the pass whose island first stood off the pad on: the lever's lead and the stage's.)
    const lifted = takes.filter((t) => t.pass >= flyingFrom + LEAD / 4 + 2);
    const byPass = new Map<number, Take[]>();
    for (const t of lifted) byPass.set(t.pass, [...(byPass.get(t.pass) ?? []), t]);
    const told = [...byPass.entries()].filter(([, list]) => list.map((t) => t.account).join() === 'acc-1,acc-2,acc-3');
    const marked = told.filter(([, list]) => list.some((t) => t.write !== list[0]!.write)).map(([p, list]) => ({ pass: p, writes: list.map((t) => `${t.account} write ${t.write} durable ${t.durable}`).join(', ') }));
    return { shape: a.shape, linkAnswered: answered(30), promptAfter, padTakes, flyingLinkAnswered: answered(32), promptWhileFlying, passesFlying: told.length, marked, provisionalFlying: lifted.filter((t) => t.durable < t.write).length, takesFlying: lifted.length };
  } finally {
    proto.take = take;
    restore();
  }
}

describe('one call of the door a pass for all sessions', () => {
  it('A LATER SESSION\'S CLOCKS AND PROMPTS ARE NOT HELD BY AN EARLIER SESSION\'S TELLING: on their pads the second pilot is told the first one\'s link request by the third pass after it; while the first flies, every session\'s take finds the directory as the first take of the pass found it, and the third session is told the flying pilot\'s link request by the third pass after it (THE TWIN, `chain.read` off: a later take finds it marked)', async () => {
    const on = await flight(false);
    const off = await flight(true);
    console.log(`one call of the door a pass (${on.shape}): the link prompt told to the later session on the pads ${on.promptAfter} pass(es) after it was asked (${on.padTakes}), while the first flies ${on.promptWhileFlying}; under thrust ${on.passesFlying} passes with every session told, a later take finding another write number at ${on.marked.length}; takes provisional while it flies ${on.provisionalFlying} of ${on.takesFlying}. THE TWIN, chain.read off: prompts after ${off.promptAfter} and ${off.promptWhileFlying}, marked at ${off.marked.length} of ${off.passesFlying} passes (the first: ${off.marked[0]?.writes ?? 'none'})`);
    // ON THEIR PADS: the request was taken and its prompt is told to the later session by the third pass after it.
    expect(on.linkAnswered).toBe(true);
    expect(on.promptAfter).not.toBeNull();
    expect(on.promptAfter!).toBeLessThanOrEqual(3);
    // ONE FLIES: no session's telling marks the directory before the next session's take, and a later session's
    // prompt is told while the first pilot flies.
    expect(on.passesFlying).toBeGreaterThan(90);
    expect(on.marked).toEqual([]);
    expect(on.flyingLinkAnswered).toBe(true);
    expect(on.promptWhileFlying).not.toBeNull();
    expect(on.promptWhileFlying!).toBeLessThanOrEqual(3);
    // THE TWIN: with a document read that writes, the later take finds the directory marked, and this case sees it.
    expect(off.passesFlying).toBeGreaterThan(90);
    expect(off.marked.length).toBeGreaterThan(0);
  }, 600_000);
});

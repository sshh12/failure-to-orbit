/**
 * RECORDS AND POSITIONS (the lead's decision of 2026-12-15, points 1 and 2; src/net/session/
 * budget.ts "RECORDS AND POSITIONS", src/net/session/server.ts `RECORD_KINDS`, `setClosing`). On a link whose burst is
 * spent and whose structural loan is at its cap (so that nothing but a record's own rule can send it), held on the REAL
 * `ServerSession`:
 *   - WHAT ENDS OR CHANGES WHAT A MEMBER IS, IS A RECORD: a whole outcome that names a kind that changes the member (a
 *     joint broken, a part destroyed, a sleep, ...), the first outcome of a vessel a split made, and the outcome the host
 *     names the end of a following - each leaves IN THE FLUSH OF ITS OFFER, in the order offered, once, never replaced;
 *     a position of the member that waited before it goes (the record is the member later);
 *   - WHAT ONLY SAYS WHERE A MEMBER IS NOW, IS A POSITION: an outcome with no kind (a contact's difference), or with a
 *     touchdown or a splash alone, waits for the outcomes' floor and a later one takes its place;
 *   - an outcome the host names the end of a following AFTER it was offered leaves the latest-wins lane in the next flush.
 */
import { describe, expect, it } from 'vitest';
import type { WireThresholdOutcome } from '@/core/contracts/net';
import type { IslandOpBody, ServerMessage } from '@/core/contracts/wire';
import { assembleFrame, decodeFrame } from '@/net/codec/framing';
import { TestGateway, type Sent } from './helpers/gateway';
import { NARROW } from './helpers/narrow';
import { blobOf } from './helpers/onWire';

type Op = Extract<ServerMessage, { type: 'islandOp' }>;
const decodeOne = (record: Uint8Array): ServerMessage => decodeFrame(assembleFrame([record]), { source: 'server' }).messages[0] as ServerMessage;

const ISLAND = 1;
let opSeq = 0;
const op = (vesselId: string, tick: number, body: IslandOpBody): Op => ({ type: 'islandOp', island: ISLAND, epoch: 0, tick, seq: ++opSeq, vesselId, body, checksum: null });
/** A WHOLE outcome of `vesselId` (its blob's first byte is not 0: not the state form), `bytes` long. */
const whole = (vesselId: string, slot: number, tick: number, outcomes: WireThresholdOutcome[], bytes = 2000): Op => op(vesselId, tick, { op: 'outcome', slot, outcomes, whole: true, member: blobOf(new Uint8Array(bytes).map((_, i) => (i === 0 ? 7 : (tick + i) & 0xff))) });

/** What left, in order: `<vessel>@<tick>` for an outcome, `op:<kind>` for any other operation - but the scene's own debris (`atTheCap`), which leaves at its floor share whenever it can. */
function left(sent: Sent[]): string[] {
  return sent.flatMap((s) => {
    if (s.type !== 'islandOp') return [];
    const m = decodeOne(s.record) as Op;
    if (m.vesselId.startsWith('debris-')) return [];
    return [m.body.op === 'outcome' ? `${m.vesselId}@${m.tick}` : `op:${m.body.op}`];
  });
}

/**
 * A session on the product's rules but for the burst (spent: `burstSeconds` 0, so no structure reserve either), its
 * structural loan brought TO ITS CAP by twenty positions of debris (2 kB each, the loan's 30 kB of any record's): from
 * here on nothing pays an outcome but its floor share, and a record's own rule.
 */
function atTheCap(): { gw: TestGateway; sent: Sent[] } {
  const sent: Sent[] = [];
  const gw = new TestGateway({ ...NARROW, burstSeconds: 0 }, (s) => sent.push(s));
  gw.at(1000);
  for (let k = 1; k <= 20; k++) gw.push(whole(`debris-${k}`, 10 + k, 100, []));
  gw.at(1033);
  const stats = gw.session.budget.stats;
  expect(stats.capHeld, 'the loan is at its cap: positions wait for it').toBeGreaterThan(0);
  expect(gw.session.budget.outcomesWaiting).toBeGreaterThan(0);
  sent.length = 0;
  return { gw, sent };
}

describe('records and positions on a spent burst (request server-persistence-25)', () => {
  it('WHAT ENDS OR CHANGES WHAT A MEMBER IS, IS A RECORD: behind an operation the loan\'s cap holds, a joint broken leaves in the flush of its offer WITH WHAT MUST PRECEDE IT (paid as a carried input is, past the cap); a part destroyed and a sleep each in the flush of their offer, in order, once; a position of the member offered between them waits and is taken by the next record', () => {
    const { gw, sent } = atTheCap();
    // (An operation of 13 kB that nothing pays now: the loan is at its cap, and a record of more than two seconds of the
    // budget waits for a full bucket.)
    gw.push(op('wreck', 100, { op: 'replace', slot: 9, vessel: { encoding: 'raw', rawLength: 13000, bytes: new Uint8Array(13000).fill(3) } }));
    gw.at(1066);
    expect(left(sent), 'the operation waits for the cap').toEqual([]);
    gw.push(whole('bob', 1, 104, ['jointBroken']));
    gw.at(1100);
    expect(left(sent), 'the joint broken, in the flush of its offer, with the operation before it').toEqual(['op:replace', 'bob@104']);
    expect(gw.session.budget.stats.recordsForced, 'paid beyond the cap, as a carried input is: the record and what preceded it').toBe(2);
    gw.push(whole('bob', 1, 108, []));
    gw.at(1133);
    expect(left(sent), 'a position waits').toEqual(['op:replace', 'bob@104']);
    gw.push(whole('bob', 1, 112, ['partDestroyed', 'touchdown']));
    gw.push(whole('carl', 2, 112, ['asleep']));
    gw.at(1166);
    expect(left(sent), 'the part destroyed and the sleep, in the order offered').toEqual(['op:replace', 'bob@104', 'bob@112', 'carl@112']);
    const stats = gw.session.budget.stats;
    console.log(`records ${stats.records}, forced ${stats.recordsForced} (${stats.recordsForcedBytes} B), positions taken ${stats.positionsTaken}, held for the cap ${stats.capHeld}, the loan's peak ${Math.round(stats.loanPeakBytes)} B`);
    expect(stats.records).toBe(3);
    expect(stats.positionsTaken, "bob's position at 108 is older than his record at 112: it goes").toBe(1);
    // NEVER SENT TWICE, NOTHING OF IT LATER: to the end of the stream bob@108 never leaves, the records once each.
    for (let t = 1200; t <= 40_000; t += 33) gw.at(t);
    const all = left(sent);
    expect(all.filter((x) => x === 'bob@104' || x === 'bob@112' || x === 'carl@112')).toEqual(['bob@104', 'bob@112', 'carl@112']);
    expect(all).not.toContain('bob@108');
  });

  it('WHAT ONLY SAYS WHERE A MEMBER IS NOW, IS A POSITION: an outcome with no kind and one with a touchdown alone wait for the outcomes\' floor, and the member\'s next takes the waiting one\'s place', () => {
    const { gw, sent } = atTheCap();
    gw.push(whole('bob', 1, 104, []));
    gw.push(whole('carl', 2, 104, ['touchdown']));
    gw.at(1066);
    expect(left(sent), 'behind the debris of an earlier round, under the cap').toEqual([]);
    gw.push(whole('bob', 1, 108, []));
    gw.push(whole('carl', 2, 108, ['splash']));
    for (let t = 1100; t <= 60_000; t += 33) gw.at(t);
    const all = left(sent);
    expect(all.filter((x) => x.startsWith('bob@') || x.startsWith('carl@')).sort(), 'the later of each, once; the earlier replaced').toEqual(['bob@108', 'carl@108']);
    expect(gw.session.budget.stats.records).toBe(0);
  });

  it('A SPLIT\'S NEW VESSEL: its first outcome within a control tick of the split is a record and leaves in the flush of its offer, after the split; its next is a position', () => {
    const { gw, sent } = atTheCap();
    gw.push(op('bob', 104, { op: 'split', slot: 1, cutJoints: [1], newVesselIds: ['bob', 'bob~2'] }));
    gw.push(whole('bob~2', 3, 106, []));
    gw.at(1066);
    expect(left(sent)).toEqual(['op:split', 'bob~2@106']);
    gw.push(whole('bob~2', 3, 112, []));
    gw.at(1100);
    expect(left(sent), 'the piece\'s second outcome is a position: it waits').toEqual(['op:split', 'bob~2@106']);
  });

  it('THE END OF A FOLLOWING, NAMED BY THE HOST: before its offer it is a record at once; after it (the word went null later) the waiting outcome leaves in the next flush; named after it left, nothing more is sent', () => {
    const { gw, sent } = atTheCap();
    gw.session.setClosing([{ island: ISLAND, vesselId: 'carl', tick: 104 }]);
    gw.push(whole('carl', 2, 104, []));
    gw.at(1066);
    expect(left(sent), 'named before its offer').toEqual(['carl@104']);
    gw.push(whole('dave', 4, 108, []));
    gw.at(1100);
    expect(left(sent), 'a position, waiting').toEqual(['carl@104']);
    gw.session.setClosing([{ island: ISLAND, vesselId: 'dave', tick: 108 }]);
    expect(gw.session.budget.stats.recordsPromoted).toBe(1);
    gw.at(1133);
    expect(left(sent), 'named while it waited: it leaves in the next flush').toEqual(['carl@104', 'dave@108']);
    // (A mark of an outcome that is gone - or of another island - moves nothing.)
    gw.session.setClosing([{ island: ISLAND, vesselId: 'carl', tick: 104 }, { island: 9, vesselId: 'dave', tick: 108 }]);
    for (let t = 1166; t <= 20_000; t += 33) gw.at(t);
    expect(left(sent).filter((x) => x === 'carl@104' || x === 'dave@108')).toEqual(['carl@104', 'dave@108']);
  });

  it('RECORDS KEEP THEIR ORDER WITH THE OPERATIONS: a record, a destroy of another member, a record - in that order, each in the flush of its offer; a state form is not a record (it is reliable already)', () => {
    const { gw, sent } = atTheCap();
    gw.push(whole('bob', 1, 104, ['crewLost']));
    gw.push(op('carl', 104, { op: 'destroy', slot: 2, parts: [3], cause: 'collision' }));
    gw.push(whole('dave', 4, 104, ['awake']));
    gw.at(1066);
    expect(left(sent)).toEqual(['bob@104', 'op:destroy', 'dave@104']);
    const form = op('erin', 108, { op: 'outcome', slot: 5, outcomes: ['jointBroken'], whole: false, member: blobOf(new Uint8Array(100).map((_, i) => (i === 0 ? 0 : i === 1 ? 1 : i & 0xff))) });
    gw.push(form);
    expect(gw.session.budget.stats.records, 'a state form is counted as a state form, not a record').toBe(2);
    expect(gw.session.budget.stats.stateOutcomes).toBe(1);
  });
});

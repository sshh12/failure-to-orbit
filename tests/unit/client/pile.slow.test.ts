/**
 * THE CLIENT MEETING THE PILE (review 1 of netcode-client, finding 5). Since contact-docking's 57c41887 an
 * authoritative island WELDS touching debris when a step's contact pairs are over its budget: on the wire the
 * welded piece's `remove` (reason 'removed') directly followed by the other piece's `replace` at the same tick
 * (it now has both pieces' parts). Since contact-docking's 3a66d9f1 A WELD RETIRES THE WELDED PIECE'S ID: should
 * the two part again, the piece that breaks off is a new vessel under an id of its own generation
 * (`alpha~vela-2v~2`), and the retired id is never borne again, by the server or by a replica.
 *
 * WHAT A WELD IS IN THE PICTURE (stated here and in tests/net/client/harness/world.ts, `Bot.rejoined`): two pieces
 * of wreckage become one body, AND THE TWO OPERATIONS ARE ONE EVENT: the body that takes the other gains its
 * parts in the frame in which the welded vessel is gone, and no frame stands between the two (which would draw
 * the welded piece's parts in neither body, or in both). The welded vessel's id is not drawn again. If the
 * server breaks the body again the piece is on screen under its new id from the tick it came into being. NONE
 * OF IT IS A REVERSAL, AND NOTHING VANISHES OR IS DRAWN TWICE: no frame draws fewer parts than the server's
 * island holds at its tick and held through the second before, nor more than it held through that second.
 *
 * WHAT THE CASE WAS BEFORE 3a66d9f1 (the lead's word): "a welded piece came back under its id at least once" was
 * the case's own precondition, AND THAT WAS THE FAULT ITSELF: one id for two craft. It is restated to what is
 * now true and stronger.
 *
 * WHY "THROUGH THE SECOND BEFORE" (found by the thousand seeds on 039f659d, where the count was held at the tick
 * alone: seeds 66 and 123, staging behind a stalled link): the one thing that ADDS parts to an island is a
 * fairing jettisoned into its panels, by the pilot's own stage; a structural command is shown where the
 * server's answer says (the presentation rule: a re-time), and behind a stall the answer comes after the
 * picture has drawn the tick. Those frames drew the fairing whole where the server held four panels: nothing
 * that was drawn is gone. They are counted apart (`partsLate`), not held.
 *
 * THE SCENES. THE FIRST CASE STANDS ON A SCENE THAT WELDS BY CONSTRUCTION (builder 9, the lead's word on contact-docking's
 * 22c51866: it stood on seed 1116 of the line, a seeded wreck that welded as the simulation happened to make it):
 * tests/unit/docking/wreckScenes.ts' "A PILE THE WELD RULE TAKES" - under its stated pair budget the panel of the pile
 * is welded into its tower at the first control tick (`pile~fairing#panel0` retired), and a 12 t piece of another
 * wreck strikes the tower and breaks the panel off again within the first second as `pile~fairing#panel0~2`. IT IS
 * FLOWN AT THE REPLICA'S LEVEL: the client's `PredictingReplica` a lead ahead of the scene's island flown as a server
 * flies one (`recordOps`, `compactOutcomes`), its operations a way late, on both copiers. Not through the harness's
 * universe: a vessel entered there by value is a materialised copy, and the universe opens a clearing pair (contact
 * off) between it and what it overlaps (claims.ts `materialise`, U5) - a pile that starts in contact is not a pile
 * there. Seed 1116 flies on in the line (seeds 1000 to 1251), held by its faults. The others: seed 171 (a weld of
 * three pieces behind 300 ms, broken again four seconds later, until the crash law: it welds nothing now, and no staging of
 * the line does - restated below) and seed 66 (a stage behind a stalled link at 150 ms).
 *
 * THE SCENE OF THE SECOND CASE CHANGED AND THE LAW DID NOT (the lead's word on contact-docking's 78693abb). It was
 * seed 450, builder 7's budget seed: its wreck welded only because a part a collision named destroyed flew on
 * in a cut-off piece and bounced on a clamp for five seconds (the fault 78693abb cured: what the event says
 * destroyed IS destroyed). On that tree seed 450 welds nothing. EVERY CASE ASSERTS ITS SCENE FIRST, BY ITS COUNT
 * (the server welded; an id was retired; a welded body was broken again where the case needs it): a wreck that
 * the simulation changes fails there and says so, and the picture's assertions are never vacuous.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { IslandOpBody, IslandOpMessage } from '@/core/contracts/net';
import { codecCopier, PredictingReplica, stateCopier } from '@/client/net/replica';
import type { Vessel } from '@/sim/vessel';
import { faultsOf, reversalRun, runOf, type RunResult } from '../../net/client/harness/reversalRuns';
import { library } from '../../net/client/harness/world';
import { islandOf, pileTheWeldRuleTakes, shedPieces } from '../docking/wreckScenes';
import { loadLibrary, PILOT, replicaAgrees, setup, type Setup } from '../sim-island/helpers';

let defs: DefLibrary;
let s: Setup;
let pieces: Vessel[];
const runs = new Map<number, RunResult>();

beforeAll(async () => {
  defs = await library();
  s = setup(await loadLibrary());
  pieces = shedPieces(s);
  for (const seed of [171, 66]) runs.set(seed, await reversalRun(defs, seed));
}, 300_000);

/** The replica stands this many ticks ahead of the server, and an operation reaches it this many ticks after the server made it (150 ms). */
const LEAD = 18;
const WAY = 9;

interface PileFlight {
  welds: { vesselId: string; into: string; tick: number }[];
  retired: string[];
  /** The ticks at which the replica, after its advance, held a retired id as a member, past the tick its weld reached it. */
  retiredHeld: number[];
  /** Replica states whose parts in all were fewer than, or more than, the server's at every tick of the window the link explains. */
  missing: number[];
  doubled: number[];
  /** When the re-broken piece first stood in the replica's island, and the tick the server made it. */
  reborn: { id: string; serverTick: number; replicaTick: number | null } | null;
  asked: string[];
  checksumMismatches: number;
  agreesAtEnd: string | null;
  members: string[];
  serverMembers: string[];
}

function flyPile(copier: 'state' | 'codec'): PileFlight {
  const scene = pileTheWeldRuleTakes(s, pieces);
  const deps = { ...s.deps, rules: scene.rules };
  const server = islandOf(s.deps, scene);
  server.recordOps = true;
  server.compactOutcomes = true;
  // (By the server's schedule, as a stream of protocol 9 carries it: request contact-docking-6.)
  const replica = new PredictingReplica(deps, PILOT, { ringTicks: 120, tailTicks: 720, copier: copier === 'state' ? stateCopier : codecCopier, followSchedule: true });
  replica.enter({ island: 1, islandId: server.id, epoch: 1, tick: server.tick }, server.encode());
  const total = (i: { members: readonly { vessel: Vessel }[] }): number => i.members.reduce((n, m) => n + m.vessel.parts.length, 0);
  const serverParts = new Map<number, number>([[server.tick, total(server)]]);
  const queue: { at: number; fn: () => void }[] = [];
  const out: PileFlight = { welds: [], retired: [], retiredHeld: [], missing: [], doubled: [], reborn: null, asked: [], checksumMismatches: 0, agreesAtEnd: null, members: [], serverMembers: [] };
  const replicaParts: { tick: number; parts: number }[] = [];
  let seq = 0;
  const scheduleOf = (r: ReturnType<typeof server.step>, now: number, way: number): { at: number; fn: () => void }[] => {
    const out: { at: number; fn: () => void }[] = [];
    if (r.stepped) {
      const m: IslandOpMessage = { type: 'islandOp', island: 1, epoch: 1, tick: r.stepped.first + r.stepped.count, seq: ++seq, vesselId: '', body: { op: 'stepped', first: r.stepped.first, count: r.stepped.count }, checksum: null };
      out.push({ at: now + way, fn: () => replica.op(m) });
    }
    if (now % 4 === 0) out.push({ at: now + way, fn: () => replica.frame(now) });
    return out;
  };
  // (One tick of the server as a host makes it: a step while a member must be integrated, else the rails advance a tick.)
  const serverTick = (): ReturnType<typeof server.step> => (server.mustIntegrate() ? server.step() : server.advanceTo(server.tick + 1));
  const tick = (): void => {
    const r = serverTick();
    serverParts.set(server.tick, total(server));
    for (const w of r.merged ?? []) out.welds.push({ vesselId: w.vesselId, into: w.intoVesselId, tick: server.tick });
    for (const a of r.arrivals) if (out.reborn === null && /~[0-9]+$/.test(a.vesselId)) out.reborn = { id: a.vesselId, serverTick: server.tick, replicaTick: null };
    for (const op of r.ops) {
      const m: IslandOpMessage = { type: 'islandOp', island: 1, epoch: 1, tick: op.tick, seq: ++seq, vesselId: op.vesselId, body: op.body as IslandOpBody, checksum: op.checksum };
      queue.push({ at: server.tick + WAY, fn: () => replica.op(m) });
    }
    // THE SCHEDULE: the run of the step as its record, and a frame of every control tick behind it.
    queue.push(...scheduleOf(r, server.tick, WAY));
    for (;;) {
      const i = queue.findIndex((x) => x.at <= server.tick);
      if (i < 0) break;
      queue.splice(i, 1)[0]!.fn();
    }
    replica.advance(server.tick + LEAD);
    if (replica.needsResync) {
      out.asked.push(replica.needsResync);
      replica.needsResync = null;
      const at = server.tick;
      const bytes = server.encode();
      queue.push({ at: server.tick + 2 * WAY, fn: () => void replica.enter({ island: 1, islandId: server.id, epoch: 1, tick: at }, bytes) });
    }
    const mine = replica.island!;
    replicaParts.push({ tick: mine.tick, parts: total(mine) });
    // (THE IDS A WELD ENDED: the welds' own - request netcode-client-14: since the identity step, contact-docking's 7ba4d2f0,
    // `Island.retiredIds()` is always empty; an id a weld ended is never borne again by construction.)
    for (const weld of out.welds) {
      if (server.tick >= weld.tick + WAY + 1 && mine.member(weld.vesselId)) out.retiredHeld.push(mine.tick);
    }
    if (out.reborn && out.reborn.replicaTick === null && mine.member(out.reborn.id)) out.reborn.replicaTick = server.tick;
  };
  for (let k = 0; k < scene.ticks; k++) tick();
  // Everything delivered: the server brought to the replica's tick, what it made on the way handed over at once (stamped
  // at or before the replica's tick: the replica takes it back and flies it again), and the two held against each other
  // by the law of a contact's outcomes.
  for (let k = 0; k < 4 * WAY; k++) tick();
  const at = replica.tick;
  while (server.tick < at) {
    const r = serverTick();
    serverParts.set(server.tick, total(server));
    for (const op of r.ops) queue.push({ at: 0, fn: () => replica.op({ type: 'islandOp', island: 1, epoch: 1, tick: op.tick, seq: ++seq, vesselId: op.vesselId, body: op.body as IslandOpBody, checksum: op.checksum }) });
    queue.push(...scheduleOf(r, server.tick, 0).map((x) => ({ ...x, at: 0 })));
  }
  for (const q of queue.splice(0)) q.fn();
  // (The frame of the tick both stand at: the server's schedule is known to it.)
  replica.frame(at);
  replica.advance(at);
  // THE PARTS IN ALL, state by state, against the server's over the window a link explains: the ticks from where the
  // server's word could have reached the replica (a lead and a way behind) to the replica's own.
  for (const p of replicaParts) {
    const window: number[] = [];
    for (let t = p.tick - LEAD - 2 * WAY - 4; t <= p.tick; t++) if (serverParts.has(t)) window.push(serverParts.get(t)!);
    if (window.length === 0) continue;
    if (p.parts < Math.min(...window)) out.missing.push(p.tick);
    if (p.parts > Math.max(...window)) out.doubled.push(p.tick);
  }
  out.retired = [...server.retiredIds()];
  out.checksumMismatches = replica.stats.checksumMismatches;
  out.agreesAtEnd = replica.island!.tick === server.tick ? replicaAgrees(server, replica.island!) : `the replica at ${replica.island!.tick}, the server at ${server.tick}`;
  out.members = replica.island!.members.map((m) => m.vessel.id);
  out.serverMembers = server.members.map((m) => m.vessel.id);
  return out;
}

const lineOf = (r: RunResult): string =>
  `seed ${r.seed} (${r.kind} at ${r.profile}): the server welded ${r.pile!.welded} time(s) and retired ${JSON.stringify(r.pile!.retired)}; ${r.pile!.brokeOff} piece(s) broke off a body a weld had made (the soonest ${r.pile!.soonestBreakTicks} ticks after the weld): ${JSON.stringify(r.pile!.pieces)}; a retired id borne again on the server ${r.pile!.retiredBorneAgain} time(s), drawn again on screen ${JSON.stringify(r.pile!.retiredDrawnAfter)}; ON SCREEN: pieces rejoined that the server had not welded ${r.rejoined}, vessels the server held that vanished and came back ${r.reappeared}, frames with fewer parts than the server's island ${r.partsMissing}, with more ${r.partsDoubled}; reversals ${r.reversals}; ${JSON.stringify(r.pieceFaults)}`;

describe('the client meeting the pile', () => {
  for (const copier of ['state', 'codec'] as const) {
    it(`A PILE THE WELD RULE TAKES (by construction), the replica a lead ahead on the ${copier} copier: the weld's two operations are ONE EVENT (no state of the replica with a part missing or held twice), A RETIRED ID NEVER RETURNS, the re-broken panel stands in the replica under the id of its generation from no tick before the server made it; no island asked for, no checksum mismatch, and at the end the replica IS the server's island, to the bit (by the server's schedule: request contact-docking-6)`, () => {
      const f = flyPile(copier);
      const line = `welds ${JSON.stringify(f.welds)}; retired ${JSON.stringify(f.retired)}; the re-broken piece ${JSON.stringify(f.reborn)}; replica states holding a retired id after its weld reached it ${f.retiredHeld.length}; with parts missing ${f.missing.length}, held twice ${f.doubled.length} (first ${f.missing[0] ?? '-'} / ${f.doubled[0] ?? '-'}); the island asked for ${f.asked.length} time(s) ${JSON.stringify(f.asked.map((x) => x.slice(0, 140)))}; checksum mismatches ${f.checksumMismatches}; at the end ${f.members.join(', ')}, against the server ${f.agreesAtEnd ?? 'agrees'}`;
      console.log(`[pile] the scene, ${copier}: ${line}`);
      // THE SCENE IS ONE, BY ITS GUARANTEES: the panel welded into the tower, its id ended by the weld, and broken off again under
      // the id of its generation. (RESTATED BY BUILDER 16, request netcode-client-14: the identity step of contact-docking's
      // 7ba4d2f0 - the island remembers no ids, `retiredIds()` is [] by its contract; the id a weld ends is the weld's own, never
      // a member's again, on the server or in the replica.)
      expect(f.welds[0], line).toMatchObject({ vesselId: 'pile~fairing#panel0', into: 'pile~les' });
      expect(f.retired, line).toEqual([]);
      expect(f.serverMembers, line).not.toContain('pile~fairing#panel0');
      expect(f.reborn?.id, line).toBe('pile~fairing#panel0~2');
      // A RETIRED ID NEVER RETURNS, and the piece of its generation is in the replica from no tick before the server made it.
      expect(f.retiredHeld, line).toEqual([]);
      expect(f.reborn!.replicaTick, line).not.toBeNull();
      expect(f.reborn!.replicaTick!, line).toBeGreaterThanOrEqual(f.reborn!.serverTick);
      expect(f.members, line).toContain('pile~fairing#panel0~2');
      expect(f.members, line).not.toContain('pile~fairing#panel0');
      // THE WELD IS ONE EVENT: no state of the replica between its remove and its replace.
      expect(f.missing, line).toEqual([]);
      expect(f.doubled, line).toEqual([]);
      // Nothing it was sent failed to apply: no island asked for, no checksum mismatch, and at the end the replica holds the
      // server's members, part for part.
      expect(f.asked, line).toEqual([]);
      expect(f.checksumMismatches, line).toBe(0);
      expect(f.members, line).toEqual(f.serverMembers);
      // AND TO THE BIT, BY THE SERVER'S SCHEDULE (request contact-docking-6; protocol 9's `stepped` record; builder 10).
      // Before it (builder 9, found here): the server's island stepped EVERY member while its pile was in a contact the
      // replica does not solve, where the replica's island advanced on rails; the piloted capsule 60 m off, in no contact,
      // ended 4 steps short of the server's and its parts' temperatures differed. The replica now advances every tick whose
      // schedule it has been sent by that schedule (tests/unit/client/schedule.test.ts holds every settled control tick).
      expect(f.agreesAtEnd, line).toBeNull();
    }, 120_000);
  }

  /**
   * RESTATED BY BUILDER 16 (request netcode-client-13; the crash law of contact-docking's 9fbf205a). This was "three pieces are
   * welded into one in one tick and one breaks off again seconds later" - the picture of a weld over the wire behind 300 ms.
   * UNDER THE LAW SEED 171'S STACK BREAKS UP AND NOTHING WELDS (welded 0; the replica its server's at every settled tick: 0 of 408
   * unexplained, each stream, builder 16's probe), AND NO SEED OF THE LINE WELDS: every staging of seeds 0 to 1,497 (500 runs, every
   * profile; out/scratch/netcode-client/b16/weld-all-*-bd8c5507.txt) welds nothing, where 171 did before the law. So the case holds
   * what the seed flies now - a staging's wreck behind 300 ms, the picture by the line's rules - and THE WELD'S PICTURE IS HELD AT
   * THE REPLICA'S LEVEL ONLY, by the two shared-scene cases above (A PILE THE WELD RULE TAKES: the weld one event, an ended id
   * never back, the re-broken piece from no tick before the server's). A weld flown over the wire waits for a scene that makes
   * one there (the hand-off says so).
   */
  it('seed 171, behind 300 ms: under the crash law the stack breaks up and nothing welds; the picture holds the line - no piece rejoined, none vanished and back, no frame with a part missing or drawn twice, no fault', () => {
    const r = runs.get(171)!;
    console.log(`[pile] ${lineOf(r)}`);
    expect(`${runOf(171).kind}/${runOf(171).profile}`).toBe('staging/rtt300');
    // THE SCENE, FIRST, BY ITS COUNT: a break-up (pieces the server's island held), and no weld.
    expect(r.serverOutcomes['vesselRemoved'] ?? 0, lineOf(r)).toBeGreaterThan(0);
    expect(r.pile!.welded, lineOf(r)).toBe(0);
    // THE PICTURE.
    expect(r.rejoined, lineOf(r)).toBe(0);
    expect(r.reappeared, lineOf(r)).toBe(0);
    expect(r.partsMissing, lineOf(r)).toBe(0);
    expect(r.partsDoubled, lineOf(r)).toBe(0);
    expect(faultsOf(r), lineOf(r)).toEqual([]);
  });

  it("seed 66: a stage behind a stalled link is shown where the server's answer says; the frames between drew the fairing whole where the server held its panels (counted apart), and no part that was drawn is missing in any frame", () => {
    const r = runs.get(66)!;
    console.log(`[pile] ${lineOf(r)}; frames without parts the server's island had gained within the second before ${r.partsLate}; structural commands re-timed ${r.retimed}`);
    expect(`${runOf(66).kind}/${runOf(66).profile}`).toBe('staging/rtt150-stalls');
    // THE CASE IS ONE: a structural command was shown later than the tick the server made it at, and frames drew the tick without it.
    expect(r.retimed, lineOf(r)).toBeGreaterThan(0);
    expect(r.partsLate!, lineOf(r)).toBeGreaterThan(0);
    expect(r.partsLate!, lineOf(r)).toBeLessThan(60);
    // THE PICTURE.
    expect(r.partsMissing, lineOf(r)).toBe(0);
    expect(r.partsDoubled, lineOf(r)).toBe(0);
    expect(r.rejoined, lineOf(r)).toBe(0);
    expect(r.reappeared, lineOf(r)).toBe(0);
    expect(r.reversals, lineOf(r)).toBe(0);
    expect(faultsOf(r), lineOf(r)).toEqual([]);
  });
});

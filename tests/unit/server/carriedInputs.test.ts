/**
 * PROTOCOL 10's CARRIER ON THE SHARD (the universe's `MessagesOptions.carryInputs`,
 * F19's 8aa0d66a): the shard's stream states `carryInputs: true` (server/shard/core.ts `streamOf`), so every input
 * an island takes of a carried kind reaches the other sessions aboard as ONE `islandOp` whose body is
 * `{ op: 'input' }` IN PLACE OF THE ISLAND SAID AGAIN (protocol 9's stream sent an `islandEnter` for each). The session
 * layer sends it as a control record (src/net/session/budget.ts, "CARRIED INPUTS"; its case under a budget at its
 * cap: tests/unit/net/outcomeOrder.test.ts).
 *
 * THE SCENE (the request's, with a timer for its protect): Ann and Bob each attach to a parked capsule of the seeding
 * step, 12 m apart on one circular orbit of 400 km: one island. Ann's session is watched while Bob leaves his seat and
 * takes it again, switches his SAS on (the helm's), loses his socket and resumes (the island's `timer`), and
 * switches his lights. Ann is sent each as an `input` operation of its kind, stamped at the tick the island took it,
 * once, and NO `islandEnter` from the first to the last; Bob is not sent his own commands. (A `protect` is the
 * host's for a PIECE of debris a pilot targets or sits in, and the operator's seeding step puts no piece into an
 * island: the universe's tests/universe/input-carrier.test.ts carries it to three replicas.)
 */
import { called } from '../../support/said';
import { describe, expect, it } from 'vitest';
import type { ServerMessage } from '@/core/contracts/wire';
import { decodeIslandInput, type IslandInput } from '@/sim/island';
import type { FromShard, Seed } from '../../../server/link/messages';
import { loadLibrary } from '../session/fixtures';
import { makeRig } from './rig';
import { board, press } from '../../support/words';

const SITE = 'ka-lae';
/** A command's stamp ahead of the live clock, ticks (the flight log's). */
const LEAD = 18;

type Op = Extract<ServerMessage, { type: 'islandOp' }>;

describe('protocol 10\'s carrier on the shard (request server-persistence-20)', () => {
  it('A SEAT, THE HELM, A TIMER AND ANOTHER PILOT\'S LIGHTS REACH A SESSION ABOARD AS `input` OPERATIONS, NO `islandEnter` FOR ANY: Ann watches Bob leave his seat and take it again, switch his SAS on, lose his socket and resume, and switch his lights, in one island', async () => {
    const defs = await loadLibrary();
    const bodyId = defs.sites[SITE]!.bodyId;
    const a = await makeRig(null, { rules: 'default' });
    const run = async (seconds: number): Promise<void> => {
      for (let n = Math.round(seconds * 30); n > 0; n--) {
        await a.run(1 / 30 - 0.001);
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    };
    const orbit = (nu: number): Extract<Seed, { form: 'vehicles' }>['orbit'] => ({ bodyId, periapsisAltitude: 400_000, apoapsisAltitude: 400_000, inclinationDeg: 20, lanDeg: 0, argPeDeg: 0, trueAnomalyDeg: nu });
    a.tell({ t: 'open', session: 1, accountId: 'acc-1', callsign: 'ANN', token: 'tok-1', resume: false }, { t: 'open', session: 2, accountId: 'acc-2', callsign: 'BOB', token: 'tok-2', resume: false });
    await run(0.2);
    // (1e-4 degrees of a 6,771 km orbit: 11.8 m.)
    const seeded = await a.seed(
      { form: 'vehicles', orbit: orbit(60), crafts: [{ vehicleId: 'solstice-kestrel', stagesAlreadyFired: 4, ownerId: 'acc-1', name: 'Ann' }] },
      { form: 'vehicles', orbit: orbit(60.0001), crafts: [{ vehicleId: 'solstice-kestrel', stagesAlreadyFired: 4, ownerId: 'acc-2', name: 'Bob' }] },
    );
    const ids = seeded.made.map((m, i) => {
      if (!m.ok) throw new Error(`seed ${i} was refused: ${m.error}`);
      return m.vesselId;
    });
    const [ann, bob] = ids as [string, string];
    a.client(1, board(1, ann));
    a.client(2, board(1, bob));
    await run(1.5);
    const island = (await a.islands()).find((i) => i.members.includes(ann));
    // THE PRECONDITION: one island holds both ships, both pilots aboard.
    expect(island?.members.slice().sort(), 'one island holds Ann\'s ship and Bob\'s').toEqual([ann, bob].sort());
    const from = { ann: a.messages.get(1)!.length, bob: a.messages.get(2)!.length, bob3: 0 };
    const saidFrom = a.said.length;

    // BOB LEAVES HIS SEAT AND TAKES IT AGAIN; SWITCHES HIS SAS ON (the helm's); HIS SOCKET IS LOST AND HE RESUMES
    // (the island's `timer`); SWITCHES HIS LIGHTS.
    a.client(2, { type: 'exit', reqId: 2 });
    await run(0.5);
    a.client(2, board(3, bob));
    await run(0.5);
    const station = a.said.flatMap((m) => (m.t === 'entered' && m.session === 2 && m.result.ok ? [m.result.station] : [])).at(-1)!;
    a.client(2, press(4, (await a.liveTick()) + LEAD, { kind: 'sas', on: true }, station));
    await run(0.5);
    a.tell({ t: 'lost', session: 2, over: false });
    await run(0.5);
    a.tell({ t: 'open', session: 3, accountId: 'acc-2', callsign: 'BOB', token: 'tok-2', resume: true });
    await run(0.5);
    from.bob3 = a.messages.get(3)?.length ?? 0;
    a.client(3, press(5, (await a.liveTick()) + LEAD, { kind: 'lights' }, station));
    await run(1);
    const answers = a.said.slice(saidFrom).filter((m): m is Extract<FromShard, { t: 'entered' }> => m.t === 'entered' && m.session === 2).map((m) => m.result);
    const annSaw = a.messages.get(1)!.slice(from.ann);
    const bobSaw = [...a.messages.get(2)!.slice(from.bob), ...(a.messages.get(3) ?? []).slice(from.bob3)];
    const carried = (list: ServerMessage[]): { op: Op; input: IslandInput }[] => list.flatMap((m) => (m.type === 'islandOp' && m.body.op === 'input' ? [{ op: m, input: decodeIslandInput(m.body.input) }] : []));
    const word = (i: IslandInput): string => (i.kind === 'station' ? 'seat on' : i.kind === 'exit' ? 'seat off' : i.kind === 'timer' ? `timer ${i.timer}` : called(i));
    const ann_ = carried(annSaw);
    const bob_ = carried(bobSaw);
    console.log(`carried to Ann: ${ann_.map((c) => `${word(c.input)}@${c.op.tick} (${c.op.vesselId || '-'}, ${c.op.body.op === 'input' ? c.op.body.input.length : 0} B)`).join(', ')}; to Bob: ${bob_.map((c) => word(c.input)).join(', ')}; islandEnter to Ann ${annSaw.filter((m) => m.type === 'islandEnter').length}, to Bob ${bobSaw.filter((m) => m.type === 'islandEnter').length}; Bob's seat answers ${JSON.stringify(answers)}`);
    console.log(`Ann's window: ${annSaw.map((m) => (m.type === 'islandEnter' ? `ENTER@${m.tick}[${m.members.join('+')}]` : m.type === 'islandOp' ? `${m.body.op === 'input' ? word(decodeIslandInput(m.body.input)) : m.body.op}@${m.tick}` : m.type === 'islandKey' || m.type === 'islandDelta' ? '' : m.type)).filter((x) => x !== '').join(' ')}`);
    // NO ISLAND SAID AGAIN TO ANN FOR ANY CARRIED INPUT. The one `islandEnter` of the window is the RE-ADMISSION of
    // Bob's ship (a craft left unattended in orbit leaves the island - its `remove` - and, beside an attended one, is
    // admitted again: the host's `add` call, which the universe does not carry, `UNCARRIED`); from Bob's seat taken
    // again to the end, none.
    const at = (f: (m: ServerMessage) => boolean): number => annSaw.findIndex(f);
    const enters = annSaw.flatMap((m, i) => (m.type === 'islandEnter' ? [i] : []));
    const removed = at((m) => m.type === 'islandOp' && m.body.op === 'remove' && m.vesselId === bob);
    const seatOn = at((m) => m.type === 'islandOp' && m.body.op === 'input' && word(decodeIslandInput(m.body.input)) === 'seat on');
    expect(enters.length, 'islandEnter to Ann in the window: the re-admission alone').toBe(1);
    expect(removed, 'Bob\'s ship left the island before it').toBeGreaterThanOrEqual(0);
    expect(removed).toBeLessThan(enters[0]!);
    expect(enters[0]!, 'the re-admission comes before the seat is taken again').toBeLessThan(seatOn);
    // EACH AS AN `input` OPERATION OF ITS KIND, ONCE, IN ORDER, stamped at the tick the island took it (its own stamp).
    const words = ann_.map((c) => word(c.input));
    expect(words.filter((w) => w === 'seat off').length, 'Bob\'s seat left, carried once').toBe(1);
    expect(words.filter((w) => w === 'seat on').length, 'Bob\'s seat taken again, carried once').toBe(1);
    expect(words.indexOf('seat off')).toBeLessThan(words.indexOf('seat on'));
    expect(words.filter((w) => w === 'command sas').length, 'Bob\'s SAS, carried once').toBe(1);
    expect(words.filter((w) => w.startsWith('timer ')).length, 'Bob\'s socket lost: the island\'s timer, carried').toBeGreaterThanOrEqual(1);
    expect(words.filter((w) => w === 'command lights').length, 'Bob\'s lights, carried once').toBe(1);
    for (const c of ann_) expect(c.op.tick, `${word(c.input)}: the operation's stamp is the input's`).toBe(c.input.tick);
    // NEVER TO THE AUTHOR OF A COMMAND: Bob is not sent his own SAS or lights.
    expect(bob_.filter((c) => c.input.kind === 'act').length, 'Bob\'s own command not sent back to him').toBe(0);
  }, 300_000);
});

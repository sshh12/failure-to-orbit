/**
 * EXPIRY WITH AN INJECTED WALL CLOCK, ON THE STAGING RULES, THROUGH A REAL SHARD CORE (ARCHITECTURE 15.5, 6.2;
 * the brief's expiry row and the idle row's last sentence). The rules are the universe's (src/universe/expiry.ts,
 * with its own suites); what is proven HERE is the server's part: the wall clock the shard is given is the one
 * the rules read, the sweep runs where the server lets it run (before the first document of a quiet spell, and
 * in the passes of a busy shard), what it decides leaves in a batch with its reason, and up-time, not wall time,
 * is what the directory's timers count across an outage.
 *
 * The vessels are made by THE SEEDING STEP (server/shard/seed.ts; the operator's `POST /ops/seed`): nothing over
 * the wire parks a craft off its pad. The staging rule set runs the retention table 1,440 times faster (a day
 * is a minute): 840 s for an owner's craft, 120 s for what is nobody's, 5 s for debris and wrecks, 5,400 s for
 * an account. WHAT IS NOT HERE, AND WHY: "fragments under 50 kg" is the island's rule (src/sim), a RESERVED
 * vessel (U4) cannot be met by a sweep in one isolate (the host's reservation is answered within the call: it
 * waits for the directory seam's real worker), a helm request has no mechanics on this server yet (docking over
 * the wire: contact-docking), and the worldlines' sampled arcs are the universe's own table.
 */
import { describe, expect, it } from 'vitest';
import type { UniverseRules } from '@/core/contracts/net';
import type { LiveAnswer, Seed, StatusAnswer } from '../../../server/link/messages';
import { SEEDED_MARK } from '../../../server/shard/seed';
import { loadLibrary } from '../session/fixtures';
import { makeRig, type Rig, type ShardState } from './rig';

const AU = 1.495978707e11;
const orbit = (nu: number, alt = 400_000): Extract<Seed, { form: 'vehicles' }>['orbit'] => ({ bodyId: 'earth', periapsisAltitude: alt, apoapsisAltitude: alt, inclinationDeg: 20, lanDeg: 0, argPeDeg: 0, trueAnomalyDeg: nu });
const FERRY = { vehicleId: 'solstice-kestrel', stagesAlreadyFired: 4 };
const rowShip = (ownerId: string | null, nu: number, name: string): Seed => ({ form: 'row', kind: 'ship', crafts: [{ vehicleId: 'solstice-kestrel', ownerId, command: true, name }], massKg: 8000, radius: 4, at: { orbit: orbit(nu) } });
const rowDebris = (ownerId: string | null, nu: number, name: string): Seed => ({ form: 'row', kind: 'debris', crafts: [{ vehicleId: 'solstice-kestrel', ownerId, command: false, name }], massKg: 800, radius: 2, at: { orbit: orbit(nu, 500_000) } });

const open = (r: Rig, session: number, id: string): void => r.tell({ t: 'open', session, accountId: `acc-${id}`, callsign: id.toUpperCase(), token: `tok-${id}`, resume: false });
const ids = (made: Awaited<ReturnType<Rig['seed']>>): string[] =>
  made.made.map((m) => {
    if (!m.ok) throw new Error(`a seed was not made: ${m.error}`);
    return m.vesselId;
  });
const rowOf = (st: ShardState, id: string): ShardState['rows'][number] | undefined => st.rows.find((r) => r.id === id);
const reasonOf = (r: Rig, id: string): string | undefined => r.stored.removed.get(id)?.reason;
/** Both clocks `seconds` later, and a third of a second of passes there (what a busy shard does all the time). */
async function later(r: Rig, seconds: number): Promise<ShardState> {
  await r.jump(seconds);
  await r.run(0.3);
  return r.state();
}

describe('expiry on the staging rules with an injected wall clock, through a shard core (ARCHITECTURE 15.5)', () => {
  it('THE IDLE ROW: what fell due while the shard rested and nobody asked is applied BEFORE THE FIRST DOCUMENT IS ANSWERED, leaves in a batch with its reason, and the shard stays at rest', async () => {
    const a = await makeRig(null, { rules: 'staging', idleReleaseS: 20 });
    open(a, 1, 'a');
    await a.run(0.2);
    const [parked, assembly, debris, nobodys] = ids(
      await a.seed(
        { form: 'vehicles', orbit: orbit(0), crafts: [{ ...FERRY, ownerId: 'acc-a', name: 'Parked' }] },
        { form: 'vehicles', orbit: orbit(40), crafts: [{ vehicleId: 'solstice-atoll', stagesAlreadyFired: 4, ownerId: 'acc-a' }, { ...FERRY, ownerId: 'acc-a' }, { vehicleId: 'solstice-pelican', stagesAlreadyFired: 4, ownerId: 'acc-a' }] },
        rowDebris(null, 90, 'Stage'),
        { form: 'vehicles', orbit: orbit(120), crafts: [{ ...FERRY, ownerId: null, name: 'Nobody' }] },
      ),
    );
    let st = await a.state();
    // The fixtures are what they are said to be, MARKED SEEDED: a ship and an assembly of three craft by value, a piece of debris, a ship of nobody's.
    expect(st.seeded).toEqual([parked, assembly, debris, nobodys]);
    expect(rowOf(st, assembly!)).toMatchObject({ kind: 'assembly', status: 'passive', clockId: null });
    expect(rowOf(st, assembly!)!.crafts.map((c) => c.craftId)).toHaveLength(3);
    for (const row of st.rows) for (const c of row.crafts) expect(c.name.endsWith(SEEDED_MARK)).toBe(true);
    expect(rowOf(st, debris!)!.expiry.rule).toBe('debrisRetention');
    expect(rowOf(st, nobodys!)!.expiry.rule).toBe('unownedCraftRetention');
    // No seed is on a clock: a parked ship does not keep the shard from resting.
    expect(st.rows.every((r) => r.clockId === null)).toBe(true);

    // The pilot goes; the shard rests (the session's grace is a timer of the directory: the shard is back for it and rests again).
    a.tell({ t: 'lost', session: 1, over: false });
    await a.run(1);
    for (let i = 0; i < 8 && !(a.core.resting && (await a.state()).pilots.length === 0); i++) await a.jump(30);
    st = await a.state();
    expect(st.resting).toBe(true);
    expect(st.pilots).toEqual([]);
    // A SPELL IN WHICH NOBODY ASKS: both removals fell due long ago (5 s, 120 s) and nothing swept.
    await a.jump(300);
    await a.jump(300);
    st = await a.state();
    expect(st.documents).toEqual({ asked: 0, sweeps: 0, swept: 0 });
    expect(st.rows.map((r) => r.id).sort()).toEqual([parked, assembly, debris, nobodys].sort());
    expect(a.stored.removed.size).toBe(0);
    const batchesBefore = a.said.filter((m) => m.t === 'batch').length;

    // THE FIRST DOCUMENT: the sweep ran first, and the answer already counts without the two.
    const live = await a.ask<LiveAnswer>('live');
    expect(live.lobby.sweptNow).toBe(2);
    expect(live.lobby.passive).toBe(2);
    st = await a.state();
    expect(st.documents).toMatchObject({ asked: 1, sweeps: 1, swept: 2 });
    expect(st.rows.map((r) => r.id).sort()).toEqual([parked, assembly].sort());
    // ... with the right reason, in a batch that left with the answer (the store has it).
    expect(reasonOf(a, debris!)).toBe('expired');
    expect(reasonOf(a, nobodys!)).toBe('expired');
    expect(a.said.filter((m) => m.t === 'batch').length).toBeGreaterThan(batchesBefore);
    expect(a.stored.vessels.has(debris!)).toBe(false);
    const said = a.logged.find((l) => l.event === 'sweep-before-document') as { removed: { vesselId: string; reason: string }[] };
    expect(said.removed.map((r) => `${r.vesselId}:${r.reason}`).sort()).toEqual([`${debris}:expired`, `${nobodys}:expired`].sort());
    // The shard did not wake its ground for the document, and the owner's ship and assembly stand (840 s after the session's end is not yet).
    expect(st.resting).toBe(true);
    expect(rowOf(st, parked!)!.expiry.rule).toBe('craftRetention');
  });

  it('the rows of 15.5 fire in a busy shard, each with its reason: debris and a wreck, an escape beyond the lost distance, an owner\'s craft lapsing to nobody\'s and going, a docked craft becoming unowned-attached and never going alone, the anchor passing, the assembly going whole after its last owner, the account deleted; what is attended or whose owner is online never goes', async () => {
    const a = await makeRig(null, { rules: 'staging' });
    for (const [n, id] of [[1, 'a'], [2, 'b'], [3, 'c']] as const) open(a, n, id);
    await a.run(0.2);
    const [single, assembly, flown, kept, debris, wreck, escaping] = ids(
      await a.seed(
        { form: 'vehicles', orbit: orbit(0), crafts: [{ ...FERRY, ownerId: 'acc-a', name: 'Single' }] },
        { form: 'vehicles', orbit: orbit(40), crafts: [{ vehicleId: 'solstice-atoll', stagesAlreadyFired: 4, ownerId: 'acc-a', name: 'Core' }, { ...FERRY, ownerId: 'acc-b', name: 'Ferry' }, { vehicleId: 'solstice-pelican', stagesAlreadyFired: 4, ownerId: 'acc-a', name: 'Tug' }] },
        { form: 'vehicles', orbit: orbit(180), crafts: [{ ...FERRY, ownerId: 'acc-c', name: 'Flown' }] },
        rowShip('acc-c', 120, 'Kept'),
        rowDebris(null, 90, 'Stage'),
        { form: 'row', kind: 'wreck', crafts: [{ vehicleId: 'solstice-kestrel', ownerId: null, command: false, name: 'Wreck' }], massKg: 800, radius: 2, at: { bodyId: 'earth', landed: true, r: { x: 0.1, y: 0.2, z: 0 }, v: { x: 0, y: 0, z: 0 } } },
        { form: 'row', kind: 'ship', crafts: [{ vehicleId: 'solstice-kestrel', ownerId: 'acc-c', command: true, name: 'Escaping' }], massKg: 8000, radius: 4, at: { bodyId: 'sun', landed: false, r: { x: 101 * AU, y: 0, z: 0 }, v: { x: 9000, y: 0, z: 0 } } },
      ),
    );
    // C takes the seat of its seeded ship: an island that coasts, attended for the whole of what follows.
    a.client(3, { type: 'attach', reqId: 5, vesselId: flown!, clockId: null });
    await a.run(1);
    expect(a.last('seat')!.result).toMatchObject({ ok: true, vesselId: flown });
    let st = await a.state();
    expect(rowOf(st, flown!)).toMatchObject({ status: 'attended', expiry: { rule: 'attended', atWallMs: null } });
    expect(rowOf(st, assembly!)!.anchor).toBe(rowOf(st, assembly!)!.crafts[0]!.craftId);
    const [core, ferry, tug] = rowOf(st, assembly!)!.crafts.map((c) => c.craftId) as [string, string, string];
    // A escaping craft beyond the lost distance went in the first sweep, whoever owns it: reason `lost`.
    expect(reasonOf(a, escaping!)).toBe('lost');

    // A's socket is lost now; B and C stay.
    a.tell({ t: 'lost', session: 1, over: false });
    st = await later(a, 10);
    // DEBRIS AND A LANDED WRECK: 5 s each on these rules, reason `expired`.
    expect(reasonOf(a, debris!)).toBe('expired');
    expect(reasonOf(a, wreck!)).toBe('expired');
    // A's session ends with its grace (120 s of up-time); 840 s of wall time after that its craft lapse.
    st = await later(a, 130);
    expect(st.pilots.map((p) => p.accountId).sort()).toEqual(['acc-b', 'acc-c']);
    const lapseAt = rowOf(st, single!)!.expiry.atWallMs!;
    expect(rowOf(st, single!)!.expiry.rule).toBe('craftRetention');
    // (My Ships' date: the lapse and then the time as nobody's craft, 840 s + 120 s after the session's end.)
    expect((lapseAt - a.wall()) / 1000).toBeGreaterThan(900);
    expect((lapseAt - a.wall()) / 1000).toBeLessThan(960);
    st = await later(a, 700);
    expect(rowOf(st, single!)!.crafts[0]!.ownerId).toBe('acc-a');
    expect(rowOf(st, assembly!)!.crafts.map((c) => c.ownerId)).toEqual(['acc-a', 'acc-b', 'acc-a']);

    // THE LAPSE: A's single craft is nobody's; A's two docked craft are UNOWNED-ATTACHED and still part of the
    // assembly; THE ANCHOR PASSES to the most senior craft with an unexpired owner (B's).
    st = await later(a, 150);
    expect(rowOf(st, single!)!.crafts[0]!.ownerId).toBe(null);
    expect(rowOf(st, single!)!.expiry.rule).toBe('unownedCraftRetention');
    const asm = rowOf(st, assembly!)!;
    expect(asm.crafts.map((c) => [c.craftId, c.ownerId])).toEqual([[core, null], [ferry, 'acc-b'], [tug, null]]);
    expect(asm.anchor).toBe(ferry);
    expect(asm.expiry).toMatchObject({ atWallMs: null, protectedBy: 'B' });
    expect(a.stored.removed.has(assembly!)).toBe(false);
    // 120 s as nobody's: the single craft goes, reason `expired`; the docked ones do not go alone.
    st = await later(a, 130);
    expect(reasonOf(a, single!)).toBe('expired');
    expect(rowOf(st, assembly!)!.crafts).toHaveLength(3);

    // B goes: grace, 840 s, and its craft lapses too; the assembly has no unexpired owner and goes WHOLE 120 s later.
    a.tell({ t: 'lost', session: 2, over: false });
    await a.run(0.3);
    st = await later(a, 130);
    st = await later(a, 830);
    expect(rowOf(st, assembly!)!.crafts.map((c) => c.ownerId)).toEqual([null, 'acc-b', null]);
    // (The date My Ships and the census show for it: its last owner's lapse and 120 s, about 130 s from here.)
    const wholeAt = (rowOf(st, assembly!)!.expiry.atWallMs! - a.wall()) / 1000;
    expect(wholeAt).toBeGreaterThan(100);
    expect(wholeAt).toBeLessThan(135);
    st = await later(a, 100);
    expect(rowOf(st, assembly!)!.crafts).toHaveLength(3);
    st = await later(a, 40);
    expect(rowOf(st, assembly!)).toBeUndefined();
    expect(reasonOf(a, assembly!)).toBe('expired');
    for (const craftId of [core, ferry, tug]) expect(st.rows.some((r) => r.crafts.some((c) => c.craftId === craftId))).toBe(false);

    // THROUGH ALL OF IT, 2,400 s on a table whose longest retention is 840: the craft C sits in and the ship C left
    // parked are there (attended; "kept while its owner is online").
    expect(rowOf(st, flown!)).toMatchObject({ status: 'attended', expiry: { rule: 'attended', atWallMs: null } });
    expect(rowOf(st, kept!)).toMatchObject({ status: 'passive', expiry: { atWallMs: null } });
    expect(rowOf(st, kept!)!.expiry.reasonText).toMatch(/online/);

    // THE ACCOUNT WITH NO SHIPS: A is deleted 5,400 s after its last session (asked of the store: the row is gone).
    const accountsOf = (): string[] => [...(a.stored.rows.get('account')?.keys() ?? [])].sort();
    expect(accountsOf()).toContain('acc-a');
    await later(a, 3000);
    await later(a, 600);
    expect(accountsOf()).not.toContain('acc-a');
    expect(accountsOf()).toContain('acc-c');
    expect(a.logged.filter((l) => l.event !== 'seeded')).toEqual([]);
  });

  it('the budgets and the slots: debris beyond 24 pieces of one account goes oldest first with reason `limit`, and an eleventh craft is not launched until one is abandoned', async () => {
    const a = await makeRig(null, { rules: 'staging' });
    open(a, 1, 'c');
    await a.run(0.2);
    const pieces = ids(await a.seed(...Array.from({ length: 26 }, (_, i) => rowDebris('acc-c', i * 5, `Piece ${i + 1}`))));
    await a.run(0.3);
    let st = await a.state();
    // The first sweep after them: two too many, the oldest two (equal ages: by id) go with reason `limit`.
    const gone = pieces.filter((id) => a.stored.removed.has(id));
    expect(gone).toHaveLength(2);
    for (const id of gone) expect(reasonOf(a, id)).toBe('limit');
    expect(gone).toEqual([...pieces].sort().slice(0, 2));
    expect(st.rows.filter((r) => r.kind === 'debris')).toHaveLength(24);
    // 5 s later the rest has expired as debris does.
    st = await later(a, 6);
    expect(st.rows.filter((r) => r.kind === 'debris')).toHaveLength(0);
    for (const id of pieces.filter((id) => !gone.includes(id))) expect(reasonOf(a, id)).toBe('expired');

    // TEN CRAFT OF ONE ACCOUNT: the eleventh launch is refused with the question which to abandon, and goes once one is.
    const ships = ids(await a.seed(...Array.from({ length: 10 }, (_, i) => rowShip('acc-c', i * 7, `Ship ${i + 1}`))));
    await a.run(0.2);
    const spawn = { type: 'spawn', request: { vehicleId: 'meridian-lunar', site: 'ka-lae', pad: 'lc-1', slot: { kind: 'live' }, name: 'Eleven' } } as const;
    a.client(1, { ...spawn, reqId: 1 });
    await a.run(0.5);
    // (A refusal is the shard's answer to the call; a launch that is let is booked and seated by the directory's effect -
    // request universe-directory-45 way (a): `seat` reads either.)
    const refused = a.seat(1, 1)!.result as { ok: boolean; reason: string };
    expect(refused.ok).toBe(false);
    expect(refused.reason).toMatch(/abandon/i);
    st = await a.state();
    const craftId = rowOf(st, ships[0]!)!.crafts[0]!.craftId;
    a.client(1, { type: 'command', cmdId: 2, tick: await a.liveTick(), command: { kind: 'abandon', craftId } });
    await a.run(0.3);
    expect(a.last('cmd')).toMatchObject({ cmdId: 2, ok: true });
    a.client(1, { ...spawn, reqId: 3 });
    await a.run(0.5);
    expect(a.seat(1, 3)).toMatchObject({ reqId: 3, result: { ok: true } });
  });

  it('THE PRESSURE RULE: above the start of pressure the ships of single-session accounts that left go before any launch is refused, with reason `pressure`, down to the threshold; nobody inside its floor goes', async () => {
    const defs = await loadLibrary();
    const staging = defs.rules!['staging']!;
    // The staging rules with a lobby of 20 objects (the rule's mechanism at a size a unit case can fill: pressure from 14).
    const rulesDoc: UniverseRules = { ...staging, expiry: { ...staging.expiry, lobbyObjectCap: 20 } };
    const a = await makeRig(null, { rulesDoc });
    const n = 18;
    for (let i = 0; i < n; i++) open(a, i + 1, `p${i}`);
    await a.run(0.2);
    const ships = ids(await a.seed(...Array.from({ length: n }, (_, i) => rowShip(`acc-p${i}`, i * 9, `Ship ${i + 1}`))));
    // Everybody leaves; their sessions end with the grace. (Nobody is connected: the sweep runs before a document.)
    a.tell(...Array.from({ length: n }, (_, i) => ({ t: 'lost' as const, session: i + 1, over: false })));
    await a.run(0.5);
    await a.jump(125);
    let status = await a.ask<StatusAnswer>('status');
    // Inside the floor of a single-session account (60 s after its last session) nobody goes, though the lobby is over the threshold.
    expect(status.lobby.passive).toBe(n);
    expect(a.stored.removed.size).toBe(0);
    await a.jump(30);
    status = await a.ask<StatusAnswer>('status');
    expect(a.stored.removed.size).toBe(0);
    // Past the floor and the notice: down to the threshold (70 % of 20), reason `pressure`, and no further.
    await a.jump(60);
    status = await a.ask<StatusAnswer>('status');
    await a.jump(10);
    status = await a.ask<StatusAnswer>('status');
    expect(status.lobby.passive).toBe(14);
    const gone = ships.filter((id) => a.stored.removed.has(id));
    expect(gone).toHaveLength(4);
    for (const id of gone) expect(reasonOf(a, id)).toBe('pressure');
    const said = a.logged.filter((l) => l.event === 'sweep-before-document') as { pressured: number; removed: { reason: string }[] }[];
    expect(said.some((l) => l.pressured > 0)).toBe(true);
    // A launch was never refused for the cap: a new pilot is seated.
    open(a, 99, 'new');
    await a.run(0.2);
    a.client(99, { type: 'spawn', reqId: 1, request: { vehicleId: 'meridian-lunar', site: 'ka-lae', pad: 'lc-1', slot: { kind: 'live' }, name: 'New' } });
    await a.run(0.5);
    expect(a.seat(99, 1)).toMatchObject({ reqId: 1, result: { ok: true } });
  });

  it('UP-TIME TIMERS DO NOT RUN ACROSS A 40 s OUTAGE: a pad held for a pilot who has not flown and a session\'s reconnect grace end by up-time, 40 s of wall time later than a wall clock would end them; the outage is in the store', async () => {
    const a = await makeRig(null, { rules: 'default' });
    const rules = a.last('ready')!.rules;
    expect(rules.pads.reservationHold).toBe(90);
    expect(rules.disconnect.reconnectGrace).toBe(120);
    open(a, 1, 'd');
    open(a, 2, 'e');
    await a.run(0.2);
    a.client(1, { type: 'spawn', reqId: 1, request: { vehicleId: 'meridian-lunar', site: 'ka-lae', pad: 'lc-1', slot: { kind: 'live' }, name: 'Held' } });
    await a.run(0.5);
    const craft = (a.seat(1, 1)!.result as { vesselId: string }).vesselId;
    // E's socket is lost at about 1 s of up-time: its grace ends at about 121 s.
    a.tell({ t: 'lost', session: 2, over: false });
    await a.run(9);
    const before = await a.state();
    expect(before.pilots.map((p) => p.accountId).sort()).toEqual(['acc-d', 'acc-e']);

    // THE PROCESS DIES and is back 40 s of wall time later: up-time goes on from the store's last batch.
    const b = await a.restart(40);
    let st = await b.state();
    expect(st.upMs).toBeLessThan(before.upMs + 1500);
    expect(b.last('ready')!.outageMs).toBeGreaterThanOrEqual(40_000);
    // (Under the hour from which an outage moves the retention dates, `expiry.outageExtensionThreshold`: none is recorded.)
    expect(b.stored.outages).toEqual([]);
    // 45 s of up-time later it is 95 s and more on the wall since the seat (the hold is 90 s): THE CRAFT IS ON ITS PAD.
    await b.run(45);
    st = await b.state();
    expect(st.upMs).toBeLessThan(60_000);
    expect(b.wall() - a.wall()).toBeGreaterThanOrEqual(85_000);
    expect(rowOf(st, craft)).toMatchObject({ pad: 'ka-lae/lc-1' });
    // By 100 s of up-time the pad has taken its craft back (9.4: rolled back, not expired).
    await b.run(45);
    st = await b.state();
    expect(rowOf(st, craft)).toBeUndefined();
    expect(reasonOf(b, craft)).toBe('rolledBack');
    // E's grace: its session stands at 100 s of up-time (140 s on the wall since its socket went) and has ended by 140 s.
    expect(st.pilots.map((p) => p.accountId)).toContain('acc-e');
    await b.run(40);
    st = await b.state();
    expect(st.pilots.map((p) => p.accountId)).not.toContain('acc-e');
  });
});

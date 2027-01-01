/** People who own things together: asked in, in, out again; what a crew owns, and what is nobody's. All of it as a player asks for it, over the wire. */
import { beforeAll, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { Access } from '@/core/contracts/assembly';
import type { TimeRequest } from '@/core/contracts/net';
import type { ClientMessage, ManageMessage, ServerMessage } from '@/core/contracts/wire';
import type { Universe } from '@/universe/universe';
import { makeRig, type Rig } from '../unit/server/rig';
import { loadLibrary } from '../unit/session/fixtures';

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadLibrary();
});

const SHIP = 'solstice-kestrel';
const FRIENDS: Access = { use: 'crew', take: 'crew', edit: 'crew' };
const session = new Map<string, number>();
let count = 0;

const uOf = (a: Rig): Universe => (a.core as unknown as { dir: { u: Universe } }).dir.u;
async function open(a: Rig, ...who: string[]): Promise<void> {
  for (const accountId of who) {
    session.set(accountId, ++count);
    a.tell({ t: 'open', session: count, accountId, callsign: accountId.toUpperCase(), token: `${accountId}-${count}`, resume: false });
  }
  await a.run(0.3);
}
/** What the player reads of what they asked: null, it is done. */
async function manage(a: Rig, who: string, ask: ManageMessage['ask']): Promise<string | null> {
  const cmdId = ++count;
  a.client(session.get(who)!, { type: 'manage', cmdId, ask } as ClientMessage);
  await a.run(0.3);
  const answer = () => a.said.find((m) => m.t === 'cmd' && m.cmdId === cmdId);
  // (An answer is told once what it rests on is stored, a second later at most.)
  for (let i = 0; i < 10 && !answer(); i++) await a.run(0.3);
  const said = answer();
  if (said?.t !== 'cmd') throw new Error(`${who} was told nothing`);
  return said.ok ? null : said.reason!;
}
const told = <T extends ServerMessage['type']>(a: Rig, who: string, type: T) => (a.messages.get(session.get(who)!) ?? []).filter((m): m is Extract<ServerMessage, { type: T }> => m.type === type);
const crews = (a: Rig, who: string) => told(a, who, 'crews').at(-1)!;
async function ship(a: Rig, owner: string, name = 'Lander'): Promise<string> {
  const { made } = await a.seed({ form: 'vehicles', orbit: { bodyId: Object.values(defs.sites)[0]!.bodyId, periapsisAltitude: 700_000 + 1000 * ++count, apoapsisAltitude: 900_000 + 1000 * count, inclinationDeg: 20, lanDeg: 0, argPeDeg: 0, trueAnomalyDeg: 0 }, crafts: [{ vehicleId: SHIP, stagesAlreadyFired: 4, ownerId: owner, name }] });
  if (!('craftIds' in made[0]!)) throw new Error('not made');
  return made[0].craftIds[0]!;
}
async function take(a: Rig, who: string, craft: string): Promise<string | null> {
  const reqId = ++count;
  a.client(session.get(who)!, { type: 'enter', reqId, request: { kind: 'station', craft } });
  for (let i = 0; i < 10 && !a.seat(session.get(who)!, reqId); i++) await a.run(0.3);
  const { result } = a.seat(session.get(who)!, reqId)!;
  return result.ok ? null : result.reason;
}
async function exit(a: Rig, who: string): Promise<void> {
  a.client(session.get(who)!, { type: 'exit', reqId: ++count });
  await a.run(0.6);
}
const owner = (a: Rig, craft: string): string | null | undefined => [...uOf(a).vessels.values()].flatMap((r) => r.crafts).find((c) => c.craftId === craft)?.ownerId;

/** Ann leads a crew with a lander of its own. */
async function crewed(): Promise<{ a: Rig; crew: string; lander: string }> {
  const a = await makeRig(null, { defs });
  await open(a, 'ann', 'bob', 'cid');
  const lander = await ship(a, 'ann');
  expect(await manage(a, 'ann', { kind: 'crew', crew: null, name: 'The Diggers' })).toBeNull();
  const crew = crews(a, 'ann').mine[0]!.id;
  expect(await manage(a, 'ann', { kind: 'thing', craft: lander, owner: crew, access: FRIENDS })).toBeNull();
  return { a, crew, lander };
}

it('everybody hears of their crews at the start, also that they have none', async () => {
  const a = await makeRig(null, { defs });
  await open(a, 'ann');
  expect(told(a, 'ann', 'crews')).toEqual([{ type: 'crews', mine: [], invited: [] }]);
});

it('Bob is asked in, accepts, and opens the crew\'s lander; Cid does not', async () => {
  const { a, crew, lander } = await crewed();
  expect(await take(a, 'bob', lander)).not.toBeNull();
  expect(await manage(a, 'ann', { kind: 'crew', crew, invite: 'bob' })).toBeNull();
  expect(crews(a, 'bob')).toMatchObject({ mine: [], invited: [{ crew, name: 'The Diggers', by: 'ann' }] });
  // Asked is not in.
  expect(await take(a, 'bob', lander)).not.toBeNull();
  expect(await manage(a, 'bob', { kind: 'crew', crew, answer: true })).toBeNull();
  for (const who of ['ann', 'bob']) expect(crews(a, who).mine).toMatchObject([{ id: crew, members: { ann: 'lead', bob: 'member' }, invited: {} }]);
  expect(crews(a, 'cid')).toEqual({ type: 'crews', mine: [], invited: [] });
  expect(await take(a, 'bob', lander)).toBeNull();
  expect(uOf(a).pilots.get('bob')!.vesselId).not.toBeNull();
  expect(await take(a, 'cid', lander)).not.toBeNull();
});

it('the lead leaves and the crew goes on: who joined first leads it, over a restart too, and what it owns stays its own', async () => {
  const { a, crew, lander } = await crewed();
  for (const who of ['bob', 'cid']) {
    expect(await manage(a, 'ann', { kind: 'crew', crew, invite: who })).toBeNull();
    expect(await manage(a, who, { kind: 'crew', crew, answer: true })).toBeNull();
  }
  expect(await manage(a, 'ann', { kind: 'crew', crew, remove: 'ann' })).toBeNull();
  expect(crews(a, 'ann')).toEqual({ type: 'crews', mine: [], invited: [] });
  expect(crews(a, 'cid').mine).toMatchObject([{ members: { bob: 'lead', cid: 'member' } }]);
  expect(await take(a, 'ann', lander)).not.toBeNull();
  await a.run(0.5);
  const b = await a.restart(30);
  await open(b, 'ann', 'bob', 'cid');
  expect(crews(b, 'bob').mine).toMatchObject([{ id: crew, name: 'The Diggers', members: { bob: 'lead', cid: 'member' } }]);
  expect(owner(b, lander)).toBe(crew);
  // A crew is no player: nobody is made of its name.
  expect(uOf(b).accounts.has(crew)).toBe(false);
  expect(await take(b, 'cid', lander)).toBeNull();
  expect(await manage(b, 'bob', { kind: 'crew', crew, name: 'The Dug' })).toBeNull();
  expect(crews(b, 'cid').mine[0]!.name).toBe('The Dug');
});

it('whoever is out of a crew, put out or by themselves, has the places back of the ships they gave it; the lead has them, and can scrap the ships', async () => {
  const rulesDoc = structuredClone(defs.rules!['local']!);
  rulesDoc.expiry.shipSlots = 2;
  for (const by of ['ann', 'bob']) {
    const a = await makeRig(null, { defs, rulesDoc });
    await open(a, 'ann', 'bob');
    const given = [await ship(a, 'bob', 'One'), await ship(a, 'bob', 'Two')];
    await manage(a, 'ann', { kind: 'crew', crew: null, name: 'The Diggers' });
    const crew = crews(a, 'ann').mine[0]!.id;
    await manage(a, 'ann', { kind: 'crew', crew, invite: 'bob' });
    await manage(a, 'bob', { kind: 'crew', crew, answer: true });
    for (const craft of given) expect(await manage(a, 'bob', { kind: 'thing', craft, owner: crew })).toBeNull();
    const launch = async (who: string): Promise<string | null> => {
      const reqId = ++count;
      a.client(session.get(who)!, { type: 'enter', reqId, request: { kind: 'craft', vehicle: SHIP, site: 'ka-lae', pad: 'lc-1', slot: { kind: 'live' }, name: 'Next' } });
      for (let i = 0; i < 30 && !a.seat(session.get(who)!, reqId); i++) await a.run(0.3);
      const { result } = a.seat(session.get(who)!, reqId)!;
      return result.ok ? null : result.reason;
    };
    // A crew is no way round a quota.
    expect(await launch('bob')).toMatch(/^All 2 ship slots are in use/);
    expect(await manage(a, by, { kind: 'crew', crew, remove: 'bob' })).toBeNull();
    expect(given.map((craft) => owner(a, craft))).toEqual([crew, crew]);
    expect(await launch('bob')).toBeNull();
    expect(told(a, 'ann', 'notice').map((m) => m.text)).toContain('What BOB gave The Diggers counts on your slots now');
    expect(await launch('ann')).toMatch(/^All 2 ship slots are in use/);
    for (const craft of given) expect(await manage(a, 'ann', { kind: 'scrap', craft })).toBeNull();
    await exit(a, 'bob');
    expect(await launch('ann')).toBeNull();
  }
});

it('a crew that everybody left is no more, and its things are whoever\'s asks first', async () => {
  const { a, crew, lander } = await crewed();
  expect(await manage(a, 'bob', { kind: 'claim', craft: lander })).toBe('It belongs to somebody');
  expect(await manage(a, 'ann', { kind: 'crew', crew, remove: 'ann' })).toBeNull();
  expect(owner(a, lander)).toBeNull();
  expect(uOf(a).crewBook.size).toBe(0);
  expect(await manage(a, 'bob', { kind: 'claim', craft: lander })).toBeNull();
  expect(owner(a, lander)).toBe('bob');
  expect(await manage(a, 'cid', { kind: 'claim', craft: lander })).toBe('It belongs to somebody');
  expect(await manage(a, 'bob', { kind: 'claim', craft: lander })).toBe('It is yours already');
  expect(await take(a, 'bob', lander)).toBeNull();
});

it('only the lead asks people in, puts them out and names the crew; and hands that on', async () => {
  const { a, crew } = await crewed();
  await manage(a, 'ann', { kind: 'crew', crew, invite: 'bob' });
  // Who is only asked decides nothing but that; who is not asked does not even learn that there is such a crew.
  expect(await manage(a, 'bob', { kind: 'crew', crew, name: 'Mine' })).toBe('You are not in it yet: accept first');
  expect(await manage(a, 'cid', { kind: 'crew', crew, answer: true })).toBe('You are in no such crew');
  await manage(a, 'bob', { kind: 'crew', crew, answer: true });
  const no = 'Only ANN can do that: they lead The Diggers';
  expect(await manage(a, 'bob', { kind: 'crew', crew, invite: 'cid' })).toBe(no);
  expect(await manage(a, 'bob', { kind: 'crew', crew, remove: 'ann' })).toBe(no);
  expect(await manage(a, 'bob', { kind: 'crew', crew, lead: 'bob' })).toBe(no);
  expect(await manage(a, 'ann', { kind: 'crew', crew, invite: 'nobody-at-all' })).toBe('Nobody here is called that');
  expect(uOf(a).accounts.has('nobody-at-all')).toBe(false);
  expect(await manage(a, 'ann', { kind: 'crew', crew, lead: 'bob' })).toBeNull();
  expect(await manage(a, 'bob', { kind: 'crew', crew, remove: 'ann' })).toBeNull();
  expect(crews(a, 'bob').mine).toMatchObject([{ members: { bob: 'lead' } }]);
  expect(crews(a, 'ann').mine).toEqual([]);
});

it('two who fly at one time and become a crew decide on that time together from then on', async () => {
  const a = await makeRig(null, { defs });
  await open(a, 'ann', 'bob');
  const u = uOf(a);
  for (const who of ['ann', 'bob']) expect(await take(a, who, await ship(a, who))).toBeNull();
  const time = async (who: string, request: TimeRequest): Promise<void> => {
    const cmdId = ++count;
    a.client(session.get(who)!, { type: 'time', cmdId, tick: u.tickOf(u.clocks.get(u.pilots.get(who)!.clockId!)!), request });
    await a.run(1);
    expect(a.said.find((m) => m.t === 'cmd' && m.cmdId === cmdId), request.kind).toMatchObject({ ok: true });
  };
  await time('ann', { kind: 'jumpToTick', tick: u.liveTick() + 3600 * 120 });
  await time('ann', { kind: 'invite', accountId: 'bob' });
  await time('bob', { kind: 'reply', proposalId: [...u.pendingLinks.keys()][0]!, accept: true });
  const bound = (): boolean[] => [...u.clocks.get(u.pilots.get('ann')!.clockId!)!.members.values()].map((m) => m.bound);
  expect(bound()).toEqual([false, false]);
  await manage(a, 'ann', { kind: 'crew', crew: null, name: 'The Diggers' });
  const crew = crews(a, 'ann').mine[0]!.id;
  await manage(a, 'ann', { kind: 'crew', crew, invite: 'bob' });
  expect(await manage(a, 'bob', { kind: 'crew', crew, answer: true })).toBeNull();
  expect(bound()).toEqual([true, true]);
});

it('one who flies the crew\'s ship and is put out of the crew flies on, and does not get in again', async () => {
  const { a, crew, lander } = await crewed();
  await manage(a, 'ann', { kind: 'crew', crew, invite: 'bob' });
  await manage(a, 'bob', { kind: 'crew', crew, answer: true });
  expect(await take(a, 'bob', lander)).toBeNull();
  expect(await manage(a, 'ann', { kind: 'crew', crew, remove: 'bob' })).toBeNull();
  expect(uOf(a).pilots.get('bob')!.vesselId).not.toBeNull();
  await exit(a, 'bob');
  expect(await take(a, 'bob', lander)).not.toBeNull();
});

it('whoever says no is left in peace: no second question for an hour, not by taking the first one back and not from another crew', async () => {
  const { a, crew } = await crewed();
  const heard = (): number => told(a, 'bob', 'notice').filter((n) => n.text.includes('asks you into the crew')).length;
  expect(await manage(a, 'ann', { kind: 'crew', crew, invite: 'bob' })).toBeNull();
  // While it stands, asking again is no fault, and nothing is heard of it.
  expect(await manage(a, 'ann', { kind: 'crew', crew, invite: 'bob' })).toBeNull();
  expect(await manage(a, 'bob', { kind: 'crew', crew, answer: false })).toBeNull();
  expect(await manage(a, 'ann', { kind: 'crew', crew, invite: 'bob' })).toBe('You asked BOB not long ago: you can again in 1 h');
  expect(crews(a, 'bob').invited).toEqual([]);
  await manage(a, 'ann', { kind: 'crew', crew: null, name: 'Rude Words' });
  const other = crews(a, 'ann').mine.find((c) => c.id !== crew)!.id;
  expect(await manage(a, 'ann', { kind: 'crew', crew: other, invite: 'bob' })).toMatch(/^You asked BOB not long ago/);
  expect(heard()).toBe(1);
  // Somebody else is asked at once.
  expect(await manage(a, 'ann', { kind: 'crew', crew, invite: 'cid' })).toBeNull();
  expect(await manage(a, 'ann', { kind: 'crew', crew, remove: 'cid' })).toBeNull();
  expect(await manage(a, 'ann', { kind: 'crew', crew, invite: 'cid' })).toMatch(/^You asked CID not long ago/);
  await a.jump(3600);
  await a.run(0.3);
  expect(await manage(a, 'ann', { kind: 'crew', crew, invite: 'bob' })).toBeNull();
  expect(heard()).toBe(2);
  // Who was welcome is asked into the next crew without a wait.
  expect(await manage(a, 'bob', { kind: 'crew', crew, answer: true })).toBeNull();
  expect(await manage(a, 'ann', { kind: 'crew', crew: other, invite: 'bob' })).toBeNull();
  expect(crews(a, 'bob').invited).toMatchObject([{ crew: other }]);
});

it('an invitation that nobody answers is gone after a week', async () => {
  const { a, crew } = await crewed();
  await manage(a, 'ann', { kind: 'crew', crew, invite: 'bob' });
  await a.jump(7 * 86_400 + 10);
  await a.run(0.3);
  expect(crews(a, 'bob').invited).toEqual([]);
  expect(await manage(a, 'bob', { kind: 'crew', crew, answer: true })).toBe('You are in no such crew');
});

it('nobody is in more than eight crews', async () => {
  const a = await makeRig(null, { defs });
  await open(a, 'ann', 'bob');
  for (let i = 0; i < 8; i++) expect(await manage(a, 'ann', { kind: 'crew', crew: null, name: `Crew ${'ABCDEFGH'[i]}` })).toBeNull();
  expect(await manage(a, 'ann', { kind: 'crew', crew: null, name: 'One More' })).toBe('You are in 8 crews already: leave one first');
  expect(await manage(a, 'bob', { kind: 'crew', crew: null, name: 'Bobs' })).toBeNull();
  const { id } = crews(a, 'bob').mine[0]!;
  await manage(a, 'bob', { kind: 'crew', crew: id, invite: 'ann' });
  expect(await manage(a, 'ann', { kind: 'crew', crew: id, answer: true })).toBe('You are in 8 crews already: leave one first');
  expect(await manage(a, 'ann', { kind: 'crew', crew: id, answer: false })).toBeNull();
  expect(crews(a, 'ann').invited).toEqual([]);
});

it('whatever a page asks for, another\'s things stay another\'s and nothing is made of a wrong request', async () => {
  const { a, crew, lander } = await crewed();
  const before = JSON.stringify([...uOf(a).crewBook]);
  const asks: ManageMessage['ask'][] = [
    { kind: 'thing', craft: lander, owner: 'bob' },
    { kind: 'thing', craft: lander, name: 'Stolen' },
    { kind: 'thing', craft: lander, access: { use: 'anyone', take: 'anyone', edit: 'crew' } },
    { kind: 'thing', craft: '__proto__', name: 'Nothing' },
    { kind: 'claim', craft: lander },
    { kind: 'claim', craft: Object.keys(defs.world!.roster)[0]! },
    { kind: 'claim', craft: `${Object.keys(defs.world!.roster)[0]!}#0` },
    { kind: 'claim', craft: 'constructor' },
    { kind: 'crew', crew, answer: true },
    { kind: 'crew', crew, remove: 'bob' },
    { kind: 'crew', crew: '__proto__', answer: true },
    { kind: 'crew', crew: null },
    { kind: 'crew', crew: null, invite: 'ann' },
    { kind: 'crew', crew: null, name: 'Two At Once', invite: 'ann' },
  ];
  for (const ask of asks) expect(await manage(a, 'bob', ask), JSON.stringify(ask)).toEqual(expect.any(String));
  expect(JSON.stringify([...uOf(a).crewBook])).toBe(before);
  expect(owner(a, lander)).toBe(crew);
  expect(Object.keys(uOf(a).crewBook.get(crew)!.members)).toEqual(['ann']);
  // Names that every object has are nobody's either.
  for (const invite of ['constructor', '__proto__', 'toString']) expect(await manage(a, 'ann', { kind: 'crew', crew, invite })).toBe('Nobody here is called that');
});

const ships = (a: Rig, who: string) => told(a, who, 'ships').at(-1)!;
const lent = (a: Rig, who: string): string[] => (ships(a, who).shared ?? []).map((s) => `${s.ship.name.replace(' (seeded)', '')} of ${s.ownerId}`);

it('Bob reads of the ships he may fly once he is in the crew, and no more of them once he is out', async () => {
  const { a, crew } = await crewed();
  await ship(a, 'ann', 'Hopper');
  await manage(a, 'ann', { kind: 'crew', crew, invite: 'bob' });
  await a.run(12);
  // Asked is not in, and what is one's own is not lent to one.
  expect(lent(a, 'bob')).toEqual([]);
  expect(lent(a, 'ann')).toEqual([`Lander of ${crew}`]);
  await manage(a, 'bob', { kind: 'crew', crew, answer: true });
  // (At once, as a player sees it: well before the interval at which ships are told anyway.)
  await a.run(1);
  expect(lent(a, 'bob')).toEqual([`Lander of ${crew}`, 'Hopper of ann']);
  expect(ships(a, 'bob').ships).toEqual([]);
  expect(lent(a, 'cid')).toEqual([]);
  // What is said of a crew's ship names no pilot who is none.
  expect(JSON.stringify(ships(a, 'bob').shared!.map((s) => s.ship))).not.toContain(crew);
  await manage(a, 'ann', { kind: 'crew', crew, remove: 'bob' });
  await a.run(12);
  expect(lent(a, 'bob')).toEqual([]);
});

it('a ship that its owner keeps to themselves is not among those the others may fly; given to the crew it is', async () => {
  const { a, crew } = await crewed();
  const own = await ship(a, 'ann', 'Hopper');
  await manage(a, 'ann', { kind: 'crew', crew, invite: 'bob' });
  await manage(a, 'bob', { kind: 'crew', crew, answer: true });
  await manage(a, 'ann', { kind: 'thing', craft: own, access: { use: 'owner', take: 'owner', edit: 'owner' } });
  await a.run(12);
  expect(lent(a, 'bob')).toEqual([`Lander of ${crew}`]);
  expect(await manage(a, 'ann', { kind: 'thing', craft: own, owner: crew })).toBeNull();
  await a.run(12);
  expect(lent(a, 'bob').sort()).toEqual([`Hopper of ${crew}`, `Lander of ${crew}`]);
  expect(await take(a, 'bob', own)).toBeNull();
});

it('somebody is asked in by the callsign that is read of them, however it is written', async () => {
  const { a, crew } = await crewed();
  expect(await manage(a, 'ann', { kind: 'crew', crew, invite: 'Bob' })).toBeNull();
  expect(crews(a, 'bob').invited).toMatchObject([{ crew }]);
  expect(await manage(a, 'ann', { kind: 'crew', crew, invite: 'ZEBRA' })).toBe('Nobody here is called that');
});

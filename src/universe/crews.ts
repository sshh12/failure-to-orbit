/**
 * CREWS: people who own things together. A crew is a record with a name, its members and those who were asked. Everything it may do
 * with a thing is `mayUse`'s to say; here is who gets in, who gets out, and what becomes of a crew's things when nobody is left.
 *
 * One who has gone from the game goes from their crews too: a crew is never kept by somebody who is not there.
 */
import type { CrewId, AccountId } from '@/core/contracts/ids';
import type { Crew } from '@/core/contracts/things';
import type { DocumentFormat } from '@/core/contracts/versions';
import type { CrewsMessage, ManageMessage } from '@/core/contracts/wire';
import { spanText } from '@/core/spans';
import { crewsOf, linked, type Edited } from './access';
import type { UniverseCore } from './core';
import { giveTo } from './keep';
import { dropLapsedCooldowns, linkBegun, linkEnded } from './timeRules';

export type CrewAsk = Extract<ManageMessage['ask'], { kind: 'crew' }>;

/** Crews of an account, and people in a crew with those who were asked. */
const CREWS_MOST = 8;
const MEMBERS_MOST = 64;
/** How long somebody may think about it, ms of up-time. */
const INVITED_MS = 7 * 86_400_000;
/** How long one who has asked somebody in waits before they ask the same person anew, ms of up-time: whoever says no is left in peace, and so is whoever is asked and un-asked by turns. */
const ASK_AGAIN_MS = 3_600_000;
const NAME_MOST = 32;

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

export const CREW_DOCUMENT: DocumentFormat<Crew> = {
  kind: 'crew',
  format: 1,
  upgrade: {},
  check(doc): doc is Crew {
    if (!isRecord(doc) || typeof doc['id'] !== 'string' || typeof doc['name'] !== 'string' || !isRecord(doc['members']) || !isRecord(doc['invited'])) return false;
    return Object.values(doc['members']).every((r) => r === 'lead' || r === 'member') && Object.values(doc['invited']).every((t) => typeof t === 'number');
  },
};

const refuse = (reason: string): Edited => ({ ok: false, reason });
const DONE: Edited = { ok: true };

const has = (of: Crew['members'] | Crew['invited'], account: AccountId): boolean => Object.hasOwn(of, account);
const leadOf = (c: Crew): AccountId | null => Object.keys(c.members).find((a) => c.members[a] === 'lead') ?? null;
const countOf = (u: UniverseCore, account: AccountId): number => [...u.crewBook.values()].filter((c) => has(c.members, account)).length;

/** The answers about crews follow their records; and the crafts of one whose people changed are other people's to use from here. */
function changed(u: UniverseCore, crew: Crew, people: boolean): void {
  u.touch('crew', crew.id);
  if (!people) return;
  u.crews = crewsOf(u.crewBook.values());
  for (const id of [...(u.owned.get(crew.id) ?? [])].sort()) {
    const rec = u.vessels.get(id);
    if (rec) u.writeRow(rec);
  }
}

/**
 * What somebody gave to a crew counts for them because a crew is no way round a quota. Once they are out they can neither take it back nor
 * scrap it, so it counts for whoever leads: they can.
 */
function passQuota(u: UniverseCore, crew: Crew, from: AccountId, to: AccountId): void {
  let any = false;
  for (const id of [...(u.owned.get(crew.id) ?? [])].sort()) {
    const rec = u.vessels.get(id);
    const given = rec?.crafts.filter((c) => c.ownerId === crew.id && c.placedBy === from) ?? [];
    if (given.length === 0) continue;
    u.unindexOwners(rec!);
    for (const c of given) c.placedBy = to;
    u.indexOwners(rec!);
    any = true;
  }
  if (any) tell(u, [to], `What ${u.callsignOf(from)} gave ${crew.name} counts on your slots now`);
}

/** Somebody is in it no longer. The first who joined leads one that lost its lead; the things of one that lost everybody are nobody's. */
function goes(u: UniverseCore, crew: Crew, account: AccountId): void {
  const led = crew.members[account] === 'lead';
  delete crew.members[account];
  const [next, ...others] = Object.keys(crew.members);
  if (next !== undefined) {
    if (led) crew.members[next] = 'lead';
    passQuota(u, crew, account, leadOf(crew)!);
    changed(u, crew, true);
    if (u.accounts.has(account)) for (const mate of [next, ...others]) if (!linked(u, account, mate)) linkEnded(u, account, mate);
    return;
  }
  for (const id of [...(u.owned.get(crew.id) ?? [])].sort()) {
    const rec = u.vessels.get(id);
    for (const c of rec?.crafts ?? []) if (c.ownerId === crew.id) giveTo(u, rec!, c, null);
  }
  u.crewBook.delete(crew.id);
  u.crews = crewsOf(u.crewBook.values());
}

const tell = (u: UniverseCore, accountIds: AccountId[], text: string): void => void (accountIds.length > 0 && u.effect({ kind: 'notice', accountIds, notice: 'info', text, vesselIds: [], untilUpMs: null }));

function nameOf(asked: string): string | null {
  const name = asked.trim();
  return name === '' || name.length > NAME_MOST ? null : name;
}

/** An account asks something of a crew. One act a message: more than one is refused whole. */
export function askCrew(u: UniverseCore, account: AccountId, ask: CrewAsk): Edited {
  const acts = [ask.name, ask.invite, ask.answer, ask.remove, ask.lead].filter((x) => x !== undefined).length;
  if (acts !== 1) return refuse('Ask one thing of a crew at a time');
  if (ask.crew === null) return found(u, account, ask);
  const crew = u.crewBook.get(ask.crew);
  // (Who has nothing to do with a crew is not told that there is one.)
  if (!crew || !(has(crew.members, account) || invitedUntil(u, crew, account) !== null)) return refuse('You are in no such crew');
  if (ask.answer !== undefined) return answer(u, account, crew, ask.answer);
  if (!has(crew.members, account)) return refuse('You are not in it yet: accept first');
  if (ask.remove !== undefined && ask.remove === account) {
    tell(u, Object.keys(crew.members).filter((a) => a !== account), `${u.callsignOf(account)} left ${crew.name}`);
    goes(u, crew, account);
    return DONE;
  }
  if (crew.members[account] !== 'lead') return refuse(`Only ${u.callsignOf(leadOf(crew)!)} can do that: they lead ${crew.name}`);
  if (ask.name !== undefined) {
    const name = nameOf(ask.name);
    if (name === null) return refuse('Give it another name');
    crew.name = name;
    changed(u, crew, false);
  } else if (ask.invite !== undefined) return invite(u, crew, ask.invite);
  else if (ask.remove !== undefined) {
    if (has(crew.members, ask.remove)) {
      tell(u, [ask.remove], `You are no longer in ${crew.name}`);
      goes(u, crew, ask.remove);
    } else if (has(crew.invited, ask.remove)) {
      delete crew.invited[ask.remove];
      changed(u, crew, false);
    } else return refuse('They are not in it');
  } else {
    const next = ask.lead!;
    if (!has(crew.members, next)) return refuse('They are not in it');
    if (next === account) return DONE;
    crew.members[account] = 'member';
    crew.members[next] = 'lead';
    changed(u, crew, true);
    tell(u, [next], `You lead ${crew.name} now`);
  }
  return DONE;
}

function found(u: UniverseCore, account: AccountId, ask: CrewAsk): Edited {
  const name = ask.name === undefined ? null : nameOf(ask.name);
  if (name === null) return refuse('Give it a name');
  if (countOf(u, account) >= CREWS_MOST) return refuse(`You are in ${CREWS_MOST} crews already: leave one first`);
  let id: CrewId;
  do id = `crew-${u.nextNumber()}`;
  while (u.accounts.has(id));
  const crew: Crew = { format: 1, id, name, members: { [account]: 'lead' }, invited: {} };
  u.crewBook.set(id, crew);
  changed(u, crew, true);
  return DONE;
}

/** Until when an invitation of an account stands; null: there is none. */
function invitedUntil(u: UniverseCore, crew: Crew, account: AccountId): number | null {
  const until = has(crew.invited, account) ? crew.invited[account]! : 0;
  return until > u.up ? until : null;
}

/** Somebody asked in by a player who reads their callsign, or by a page that knows their account. */
function accountOf(u: UniverseCore, who: string): AccountId | null {
  if (u.accounts.has(who)) return who;
  const called = who.toUpperCase();
  for (const a of u.accounts.values()) if (a.callsign.toUpperCase() === called) return a.id;
  return null;
}

const askedIn = (who: AccountId): string => `crew:${who}`;

function invite(u: UniverseCore, crew: Crew, asked: string): Edited {
  const who = accountOf(u, asked);
  if (who === null) return refuse('Nobody here is called that');
  if (has(crew.members, who)) return refuse(`${u.callsignOf(who)} is in it already`);
  dropLapsed(u, crew);
  if (!has(crew.invited, who) && Object.keys(crew.members).length + Object.keys(crew.invited).length >= MEMBERS_MOST) return refuse(`${crew.name} is full: ${MEMBERS_MOST} people are in it or asked`);
  // (Asked again and again they hear it once.)
  if (!has(crew.invited, who)) {
    const lead = leadOf(crew)!;
    dropLapsedCooldowns(u, lead);
    // (By who asks and not by crew: another crew is quickly made.)
    const { cooldowns } = u.account(lead);
    const wait = (cooldowns.get(askedIn(who)) ?? 0) - u.up;
    if (wait > 0) return refuse(`You asked ${u.callsignOf(who)} not long ago: you can again in ${spanText(Math.ceil(wait / 1000))}`);
    cooldowns.set(askedIn(who), u.up + ASK_AGAIN_MS);
    u.touch('account', lead);
    tell(u, [who], `${u.callsignOf(lead)} asks you into the crew ${crew.name}`);
  }
  crew.invited[who] = u.up + INVITED_MS;
  changed(u, crew, false);
  return DONE;
}

function answer(u: UniverseCore, account: AccountId, crew: Crew, yes: boolean): Edited {
  if (invitedUntil(u, crew, account) === null) return refuse(`You are in ${crew.name} already`);
  if (yes && countOf(u, account) >= CREWS_MOST) return refuse(`You are in ${CREWS_MOST} crews already: leave one first`);
  delete crew.invited[account];
  if (!yes) {
    changed(u, crew, false);
    return DONE;
  }
  // (Who was welcome may be asked into the next crew at once.)
  const lead = leadOf(crew)!;
  if (u.account(lead).cooldowns.delete(askedIn(account))) u.touch('account', lead);
  const mates = Object.keys(crew.members);
  tell(u, mates, `${u.callsignOf(account)} is in ${crew.name} now`);
  const strangers = mates.filter((a) => !linked(u, account, a));
  crew.members[account] = 'member';
  changed(u, crew, true);
  for (const mate of strangers) linkBegun(u, account, mate);
  return DONE;
}

function dropLapsed(u: UniverseCore, crew: Crew): void {
  const lapsed = Object.keys(crew.invited).filter((a) => invitedUntil(u, crew, a) === null || !u.accounts.has(a));
  for (const a of lapsed) delete crew.invited[a];
  if (lapsed.length > 0) changed(u, crew, false);
}

/** Invitations nobody answered are gone, and so are members whose account is: now and then, while somebody is here. */
export function tidyCrews(u: UniverseCore): void {
  for (const crew of [...u.crewBook.values()]) {
    dropLapsed(u, crew);
    for (const a of Object.keys(crew.members)) if (!u.accounts.has(a) && u.crewBook.has(crew.id)) goes(u, crew, a);
  }
}

/** What an account is told: its own crews whole, and where it is asked in. */
export function crewsFor(u: UniverseCore, account: AccountId): CrewsMessage {
  const mine: Crew[] = [];
  const invited: CrewsMessage['invited'] = [];
  for (const crew of [...u.crewBook.values()].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    if (has(crew.members, account)) mine.push(crew);
    const until = invitedUntil(u, crew, account);
    if (until !== null) invited.push({ crew: crew.id, name: crew.name, by: leadOf(crew)!, untilUpMs: until });
  }
  return { type: 'crews', mine: structuredClone(mine), invited };
}

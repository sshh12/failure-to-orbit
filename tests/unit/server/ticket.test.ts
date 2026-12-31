/**
 * The ticket that carries an account from a browser into the page installed from it: the server's own routes, the page host's
 * own cookie, and two storages of one phone. (The same statements on a real Postgres: tests/net/server/tickets.test.ts.)
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { DeviceIdentity, Handover, httpIdentityApi, memoryStorage, pageCookie, type IdentityStorage } from '@/client/identity';
import { AccountService } from '../client/accountService';
import { cookieHost, Jar, PAGE } from '../client/cookieHost';

const { subtle } = globalThis.crypto;
const MIN = 60_000;
const LIFE = 30 * 24 * 60 * MIN;

let service: AccountService;
beforeEach(() => (service = new AccountService()));

/** One storage of a phone: the browser's, or an installed page's. */
async function open(installed: boolean, jar = new Jar(), storage: IdentityStorage = memoryStorage()) {
  const device = await DeviceIdentity.open({ storage, api: httpIdentityApi(service.endpoints), subtle });
  const handover = new Handover({ device, cookie: pageCookie(cookieHost(jar, service.asked), PAGE), installed });
  return { device, handover, jar };
}
type Opened = Awaited<ReturnType<typeof open>>;

/** A browser that is played in, with the game in view. */
async function playedIn(callsign: string): Promise<Opened> {
  const b = await open(false);
  expect(await b.device.create(callsign)).toEqual({ ok: true });
  await b.handover.look();
  return b;
}
/** The page is put on the home screen: the cookies as they stand now, and an empty storage. */
const install = (from: Opened): Promise<Opened> => open(true, from.jar.copy());

async function ticketIn(jar: Jar): Promise<string> {
  const t = await pageCookie(cookieHost(jar), PAGE).take();
  if (t === null) throw new Error('no ticket in this jar');
  return t;
}

/** Whether a gateway lets this page in as its account. */
async function letIn(p: Opened): Promise<boolean> {
  const nonce = crypto.getRandomValues(new Uint8Array(16));
  const me = p.device.sessionIdentity();
  return (await service.accounts.verify({ accountId: me.accountId, nonce, serverId: 'lobby', build: 'b1', cpuScore: 1, watching: false, signature: await me.sign(nonce, 'lobby', 'b1') })) !== null;
}

describe('a page installed from the browser', () => {
  it('is flown by the same pilot at its first start, without a question, and the browser goes on as before', async () => {
    const safari = await playedIn('KESTREL');
    const app = await install(safari);
    await app.handover.look();
    expect(app.device.accountId).toBe(safari.device.accountId);
    expect(app.device.callsign()).toBe('KESTREL');
    expect(app.handover.arrival).toBe('none');
    expect([await letIn(app), await letIn(safari)]).toEqual([true, true]);
    expect(service.tables.account).toHaveLength(1);
    // Each has a key of its own, and the installed page has let go of the ticket.
    expect(service.tables.credential).toHaveLength(2);
    expect(app.jar.header).toBe('');
  });

  it('can be installed on a second screen a while later: the browser has another ticket by then', async () => {
    const safari = await playedIn('KESTREL');
    await (await install(safari)).handover.look();
    service.now += 5 * MIN;
    await safari.handover.look();
    const second = await install(safari);
    await second.handover.look();
    expect(second.device.accountId).toBe(safari.device.accountId);
  });

  it('opened only a week later it has its pilot, with the browser untouched since', async () => {
    const app = await install(await playedIn('KESTREL'));
    service.now += 7 * 24 * 60 * MIN;
    await app.handover.look();
    expect(app.device.callsign()).toBe('KESTREL');
  });

  it('OPENED WHEN ITS TIME IS OVER it says so, and has its pilot as soon as the game was looked at in the browser again', async () => {
    const storage = memoryStorage();
    const jar = new Jar();
    const safari = await open(false, jar, storage);
    await safari.device.create('KESTREL');
    await safari.handover.look();
    const app = await install(safari);
    service.now += LIFE;
    await app.handover.look();
    expect([app.handover.arrival, app.device.accountId]).toEqual(['lapsed', null]);
    await (await open(false, jar, storage)).handover.look();
    await app.handover.look();
    expect([app.handover.arrival, app.device.callsign()]).toEqual(['none', 'KESTREL']);
  });

  it('is good at any moment while the game is played in the browser, however long that goes on, and has minutes left then', async () => {
    const safari = await playedIn('KESTREL');
    let due = 0;
    for (let t = 0; t < 90; t++) {
      if (service.now >= due) due = service.now + (await safari.handover.look())!;
      service.now += MIN;
    }
    const app = await install(safari);
    service.now += 5 * MIN;
    await app.handover.look();
    expect(app.device.callsign()).toBe('KESTREL');
    expect(service.tables.device_ticket).toHaveLength(1);
  });

  it('whose answer was lost on its way is let in when it asks again; one that finds no server keeps asking', async () => {
    const safari = await playedIn('KESTREL');
    const app = await install(safari);
    service.open = false;
    expect(await app.handover.look()).toBeGreaterThan(0);
    expect(app.handover.arrival).toBe('asking');
    service.open = true;
    service.loseAnswerOf = '/api/device';
    expect(await app.handover.look()).toBeGreaterThan(0);
    expect(app.device.accountId).toBeNull();
    expect(await app.handover.look()).toBeNull();
    expect(app.device.accountId).toBe(safari.device.accountId);
    expect(await letIn(app)).toBe(true);
    expect(service.tables.credential).toHaveLength(2);
  });

  it('that brings no ticket, or one of an account that is gone, is told so and becomes nobody', async () => {
    const without = await open(true);
    await without.handover.look();
    expect([without.handover.arrival, without.device.accountId]).toEqual(['absent', null]);
    const safari = await playedIn('KESTREL');
    const app = await install(safari);
    await safari.device.deleteAccount();
    await app.handover.look();
    expect([app.handover.arrival, app.device.accountId]).toEqual(['absent', null]);
  });
});

describe('a ticket', () => {
  it('WORKS ONCE: whoever brings it second gets nothing, also with an account of their own, and it is never good again', async () => {
    const safari = await playedIn('KESTREL');
    const ticket = await ticketIn(safari.jar);
    const app = await install(safari);
    const copy = await install(safari);
    await app.handover.look();
    await copy.handover.look();
    expect([copy.handover.arrival, copy.device.accountId]).toEqual(['absent', null]);
    const thief = await playedIn('HERON');
    expect(await thief.device.join(ticket)).toMatchObject({ ok: false, status: 410 });
    // Its own browser asks for more time, and is given another one.
    const next = await safari.device.ticket(ticket);
    expect(next.ok && next.ticket).not.toBe(ticket);
    expect(await copy.device.join(ticket)).toMatchObject({ ok: false, status: 410 });
    expect(service.tables.credential).toHaveLength(3);
  });

  it('LASTS THIRTY DAYS, and no longer unless the browser it came from vouches for it', async () => {
    const safari = await playedIn('KESTREL');
    const ticket = await ticketIn(safari.jar);
    const thief = await playedIn('HERON');
    service.now += LIFE;
    expect(await thief.device.join(ticket)).toMatchObject({ ok: false, status: 409 });
    // Nobody else can vouch for it: another account that names it is given a ticket of its own.
    const theirs = await thief.device.ticket(ticket);
    expect(theirs.ok && theirs.ticket).not.toBe(ticket);
    expect(await thief.device.join(ticket)).toMatchObject({ ok: false, status: 409 });
    const fresh = await playedIn('MERLIN');
    const app = await install(fresh);
    service.now += LIFE - 1;
    await app.handover.look();
    expect(app.device.callsign()).toBe('MERLIN');
  });

  it('LETS ONE OF TWO DEVICES IN that bring it in the same instant', async () => {
    const safari = await playedIn('KESTREL');
    const pages = [await install(safari), await install(safari)];
    // (Both have read that the ticket is good before either has used it.)
    const { query } = service.tables;
    let reading = 0;
    let both: () => void;
    const met = new Promise<void>((resolve) => (both = resolve));
    service.tables.query = async (text, values) => {
      const got = await query(text, values);
      if (text.includes('from device_ticket t join account') && reading < 2) {
        if (++reading === 2) both();
        await met;
      }
      return got;
    };
    await Promise.all(pages.map((p) => p.handover.look()));
    expect(pages.map((p) => p.device.accountId !== null).sort()).toEqual([false, true]);
    expect(service.tables.credential).toHaveLength(2);
  });

  it('is in no address, no script\'s cookie and no table, so no log, link, referrer or dump gives it away', async () => {
    const safari = await playedIn('KESTREL');
    const ticket = await ticketIn(safari.jar);
    const app = await install(safari);
    await app.handover.look();
    expect(app.device.accountId).not.toBeNull();
    expect(service.asked.some((url) => url.includes('/device'))).toBe(true);
    expect(service.asked.filter((url) => url.includes(ticket))).toEqual([]);
    expect(safari.jar.toScripts.size).toBe(0);
    const kept = JSON.stringify(service.tables, (_, v: unknown) => (typeof v === 'object' && v !== null && 'type' in v && v.type === 'Buffer' ? Buffer.from((v as unknown as { data: number[] }).data).toString('latin1') : v));
    expect(kept).toContain('KESTREL');
    expect(kept).not.toContain(ticket);
    expect(kept).not.toContain(Buffer.from(ticket, 'base64url').toString('latin1'));
    // An address that carries one does nothing.
    expect(await service.api.handle({ method: 'GET', path: '/api/device', body: null, authorization: null, address: '203.0.113.9' })).toMatchObject({ status: 405 });
  });

  it('is not guessed: an address has a few tries an hour, whatever it brings, and a neighbour is let in meanwhile', async () => {
    const safari = await playedIn('KESTREL');
    const guesser = await open(true);
    const answers: (number | null)[] = [];
    for (let k = 0; k < 40; k++) {
      const guess = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
      const r = await guesser.device.join(k % 2 ? guess : guess.slice(1));
      answers.push(r.ok ? 200 : r.status);
    }
    expect(new Set(answers.slice(0, 20))).toEqual(new Set([410]));
    expect(new Set(answers.slice(20))).toEqual(new Set([429]));
    service.address = '203.0.113.9';
    const app = await install(safari);
    await app.handover.look();
    expect(app.device.callsign()).toBe('KESTREL');
  });

  it('is given to the account\'s own key alone, and a request that was overheard is no use twice', async () => {
    const safari = await playedIn('KESTREL');
    const thief = await playedIn('HERON');
    const api = httpIdentityApi(service.endpoints);
    const id = safari.device.accountId!;
    const signed = async (by: Opened, sentence: string): Promise<[string, Uint8Array]> => {
      const c = await api.challenge();
      if (!c.ok) throw new Error(c.reason);
      return [c.nonce, await by.device.sign(new TextEncoder().encode(`${sentence}:${c.nonce}`), '', '')];
    };
    expect(await api.ticket(id, null, ...(await signed(thief, `ticket:${id}`)))).toMatchObject({ ok: false, status: 401 });
    // What was signed for something else is no word for a ticket, and the other way round.
    expect(await api.ticket(id, null, ...(await signed(safari, `renew:${id}`)))).toMatchObject({ ok: false, status: 401 });
    expect(await api.renewRecoveryCode(id, ...(await signed(safari, `ticket:${id}`)))).toMatchObject({ ok: false, status: 401 });
    const once = await signed(safari, `ticket:${id}`);
    expect(await api.ticket(id, null, ...once)).toMatchObject({ ok: true });
    expect(await api.ticket(id, null, ...once)).toMatchObject({ ok: false, status: 401 });
  });

  it('is one of a few: whoever is played in many browsers keeps the newest, and a stranger cannot use up what an account may ask for', async () => {
    const safari = await playedIn('KESTREL');
    const thief = await playedIn('HERON');
    const api = httpIdentityApi(service.endpoints);
    const id = safari.device.accountId!;
    for (let k = 0; k < 30; k++) expect(await api.ticket(id, null, 'no nonce', new Uint8Array(64))).toMatchObject({ ok: false, status: 401 });
    const first = await ticketIn(safari.jar);
    const tickets: string[] = [];
    for (let k = 0; k < 6; k++) {
      service.now += MIN;
      const t = await safari.device.ticket(null);
      if (t.ok) tickets.push(t.ticket);
    }
    expect(tickets).toHaveLength(6);
    expect(service.tables.device_ticket.filter((t) => t.account_id === id)).toHaveLength(5);
    expect(await thief.device.join(first)).toMatchObject({ ok: false, status: 410 });
    const app = await open(true);
    expect(await app.device.join(tickets.at(-1)!)).toEqual({ ok: true });
  });
});

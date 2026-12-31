/**
 * The account's tickets and the reports of devices as statements of a real Postgres: what one transaction of two that come at
 * the same instant is given, when a ticket lapses, what is left of an account that ends, and how many rows stay. (What a
 * player meets is held in process: tests/unit/server/ticket.test.ts.)
 */
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FieldReports } from '../../../server/api/fieldReports';
import { Accounts, TICKET_LIFE_S } from '../../../server/gate/identity';
import { scratchLobby } from './stack';

const LIMITS = { createBurst: 50, createPerAddressHour: 50, recoverPerAddressHour: 10, renameDays: 30, slowHashesAtOnce: 1, slowHashesWaiting: 1 };
const MIN = 60_000;
const LIFE = TICKET_LIFE_S * 1000;
type Write = (fn: (c: pg.Client) => Promise<void>) => Promise<void>;

let lobby: Awaited<ReturnType<typeof scratchLobby>>;
const clients: pg.Client[] = [];
/** A process of its own: its transactions run beside everybody else's. */
async function server(): Promise<{ accounts: Accounts; write: Write }> {
  const c = new pg.Client({ connectionString: lobby.url });
  await c.connect();
  await c.query(`set search_path to ${lobby.schema}, public`);
  clients.push(c);
  const write: Write = async (fn) => {
    await c.query('begin');
    try {
      await fn(c);
      await c.query('commit');
    } catch (e) {
      await c.query('rollback');
      throw e;
    }
  };
  return { accounts: new Accounts(lobby.db, write, LIMITS), write };
}
const rows = async <T extends pg.QueryResultRow>(text: string, values: unknown[] = []): Promise<T[]> => (await clients[0]!.query<T>(text, values)).rows;

beforeAll(async () => {
  lobby = await scratchLobby('tickets');
  await server();
});
afterAll(async () => {
  for (const c of clients) await c.end();
  await lobby?.dispose();
});

function newKey(): { publicKey: Uint8Array; privateKey: KeyObject } {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return { publicKey: new Uint8Array(publicKey.export({ type: 'spki', format: 'der' }).subarray(-65)), privateKey };
}

async function player(accounts: Accounts, callsign: string) {
  const key = newKey();
  const made = await accounts.create(callsign, key.publicKey, '10.0.0.1', Date.now());
  if (!made.ok) throw new Error(made.reason);
  const { accountId } = made;
  const ticket = async (held: string | null, now: number): Promise<string> => {
    const { nonce } = accounts.challenges.issue(now);
    const got = await accounts.ticket(accountId, held, nonce, new Uint8Array(sign('sha256', Buffer.from(`ticket:${accountId}:${nonce}`), { key: key.privateKey, dsaEncoding: 'ieee-p1363' })), now);
    if (!got.ok) throw new Error(got.reason);
    return got.ticket;
  };
  return { accountId, ticket };
}

describe('tickets in the database', () => {
  it('OF TEN PAGES THAT BRING ONE TICKET AT THE SAME INSTANT, over as many connections, one is let in; it is answered again and nobody else is', async () => {
    const servers = await Promise.all(Array.from({ length: 5 }, server));
    const now = Date.now();
    for (let round = 0; round < 10; round++) {
      const p = await player(servers[0]!.accounts, `Kestrel-${round}`);
      const ticket = await p.ticket(null, now);
      const keys = Array.from({ length: 10 }, () => newKey().publicKey);
      const answers = await Promise.all(keys.map((k, i) => servers[i % 5]!.accounts.join(ticket, k, `10.1.${round}.${i}`, now)));
      const first = answers.findIndex((a) => a.ok);
      expect(answers.map((a) => (a.ok ? 200 : a.status)).sort()).toEqual([200, ...Array<number>(9).fill(410)]);
      expect(answers[first]).toEqual({ ok: true, accountId: p.accountId, callsign: `KESTREL-${round}` });
      expect(await rows('select label from credential where account_id = $1 order by id', [p.accountId])).toEqual([{ label: 'first device' }, { label: 'installed page' }]);
      expect(await servers[1]!.accounts.join(ticket, keys[first]!, '10.2.0.1', now + 60 * MIN)).toMatchObject({ ok: true, accountId: p.accountId });
      expect(await servers[1]!.accounts.join(ticket, keys[(first + 1) % 10]!, '10.2.0.1', now)).toMatchObject({ ok: false, status: 410 });
    }
  });

  it('a ticket lapses after its time to the millisecond, is good again when its own browser vouches for it, and never once it was used', async () => {
    const { accounts } = await server();
    const p = await player(accounts, 'Merlin');
    const other = await player(accounts, 'Heron');
    const now = Date.now();
    const ticket = await p.ticket(null, now);
    const key = newKey().publicKey;
    expect(await accounts.join(ticket, key, '10.3.0.1', now + LIFE)).toMatchObject({ ok: false, status: 409 });
    expect(await other.ticket(ticket, now + LIFE + MIN)).not.toBe(ticket);
    expect(await accounts.join(ticket, key, '10.3.0.1', now + LIFE + MIN)).toMatchObject({ ok: false, status: 409 });
    expect(await p.ticket(ticket, now + LIFE + 2 * MIN)).toBe(ticket);
    expect(await accounts.join(ticket, key, '10.3.0.1', now + 2 * LIFE + 2 * MIN - 1)).toMatchObject({ ok: true, callsign: 'MERLIN' });
    expect(await p.ticket(ticket, now + 2 * LIFE + 2 * MIN)).not.toBe(ticket);
    expect(await accounts.join(ticket, newKey().publicKey, '10.3.0.1', now + 2 * LIFE + 2 * MIN)).toMatchObject({ ok: false, status: 410 });
  });

  it('an account keeps its five newest, and takes them with it when it ends', async () => {
    const { accounts, write } = await server();
    const p = await player(accounts, 'Osprey');
    const now = Date.now();
    const made: string[] = [];
    for (let k = 0; k < 7; k++) made.push(await p.ticket(null, now + k * MIN));
    expect(await rows('select 1 from device_ticket where account_id = $1', [p.accountId])).toHaveLength(5);
    const at = now + 7 * MIN;
    expect(await accounts.join(made[1]!, newKey().publicKey, '10.4.0.1', at)).toMatchObject({ ok: false, status: 410 });
    expect(await accounts.join(made[2]!, newKey().publicKey, '10.4.0.1', at)).toMatchObject({ ok: true });
    await write(async (c) => void (await c.query('delete from account where id = $1', [p.accountId])));
    expect(await rows('select 1 from device_ticket where account_id = $1', [p.accountId])).toHaveLength(0);
  });
});

describe('reports of devices in the database', () => {
  it('the five hundred newest are kept; one with text the database cannot hold is refused and leaves nothing', async () => {
    const reports = new FieldReports((await server()).write);
    const send = (body: unknown, k = 0) => reports.take({ kind: 'probe', code: `n-${k}`, body }, `10.5.${k >> 8}.${k & 255}`, Date.now());
    for (let k = 0; k < 505; k++) expect(await send({ k, said: 'Союз 🚀' }, k)).toMatchObject({ ok: true });
    const kept = await rows<{ code: string; body: unknown }>('select code, body from field_report order by id');
    expect(kept).toHaveLength(500);
    expect(kept[0]).toEqual({ code: 'n-5', body: { k: 5, said: 'Союз 🚀' } });
    for (const said of ['\u0000', '\ud800']) expect(await send({ said }, 600)).toMatchObject({ ok: false, status: 400 });
    expect(await rows('select 1 from field_report')).toHaveLength(500);
  });
});

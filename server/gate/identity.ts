/**
 * IDENTITY: an account is a record with one or more credentials; today the one kind
 * is `deviceKey`, an ECDSA P-256 public key the client made on first Play. To connect, the client signs
 * `nonce || serverId || build` (the server's nonce bytes, then the two strings in UTF-8) with SHA-256; the
 * signature is the 64 bytes r || s that WebCrypto makes. No cookie, no password, NO E-MAIL; anonymous by the
 * user's decision. THE GATEWAY'S CHALLENGE AND THE API'S ACCOUNT ARE ONE ACCOUNT: this class is both.
 *
 * Callsigns: unique without regard to case (`citext`; what one may be: ./callsign.ts); one rename in thirty days.
 * Account creation and recovery attempts are limited per address and hour.
 *
 * THE RECOVERY CODE: 100 bits, stored as a slow hash (scrypt). An account has none until its player asks for one, each
 * new one ends the one before, and it is shown once. Entering it on a new device binds that device's key to the account;
 * the device then asks for a new one. It is written as 20 characters of Crockford
 * base32 in four groups and read without regard to case, hyphens and spaces. The hash is also how the account
 * is found, so it is salted with one constant: a code of 100 random bits needs no salt of its own against a
 * table, and the slow hash bounds what a stolen dump gives away.
 *
 * THE TICKET: a page on a phone's home screen has a storage of its own, so it starts without the key of the browser it was
 * installed from. The browser leaves it a ticket (deploy/roles/deviceTicket.ts carries it): 256 random bits, kept here as
 * their hash alone, good for one key. A ticket nobody vouches for lapses in thirty days. The browser it came from vouches
 * for it again while the game is looked at there, each time with a proof of its own key, so a page that is first opened
 * months after it was installed is let in once the game has been open in the browser again. What is spent is never revived.
 */
import { createHash, randomBytes, randomUUID, scrypt, webcrypto } from 'node:crypto';
import type pg from 'pg';
import type { IdentityProof } from '@/net';
import type { Db } from '../db/pool';
import { AddressCount, AddressRate } from '../pub/budget';
import { checkCallsign } from './callsign';

/** An uncompressed P-256 point: 0x04, X, Y. */
const RAW_KEY_BYTES = 65;
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const CODE_CHARS = 20;
const HASH_PREFIX = 'scrypt15$';
const HASH_SALT = 'fto-recovery-v1';

/** How long a ticket is honoured after the browser it came from vouched for it, s: whoever installs the page today and opens it next week is let in. */
export const TICKET_LIFE_S = 30 * 86_400;
/** Tickets of one account at a time, one for each browser it is played in; the one vouched for longest ago goes. */
const TICKETS_PER_ACCOUNT = 5;
/** What an account may ask for (a page that stays open asks every few minutes), and an address try, in an hour and at once. */
const TICKET_REQUESTS = { perHour: 60, burst: 10 };
const TICKET_TRIES = { perHour: 60, burst: 20 };
/** 32 bytes as base64url. */
const TICKET = /^[A-Za-z0-9_-]{43}$/;
/** (Nothing slow: 256 random bits are not guessed from their hash.) */
const ticketHash = (ticket: string): Buffer => createHash('sha256').update(ticket).digest();

export function proofBytes(nonce: Uint8Array, serverId: string, build: string): Uint8Array {
  const enc = new TextEncoder();
  const a = enc.encode(serverId);
  const b = enc.encode(build);
  const out = new Uint8Array(nonce.length + a.length + b.length);
  out.set(nonce, 0);
  out.set(a, nonce.length);
  out.set(b, nonce.length + a.length);
  return out;
}

/** Whether `signature` (r || s) is the device key's over `message` (ECDSA P-256, SHA-256). */
export async function verifySignature(publicKey: Uint8Array, signature: Uint8Array, message: Uint8Array): Promise<boolean> {
  if (publicKey.length !== RAW_KEY_BYTES || signature.length !== 64) return false;
  try {
    const key = await webcrypto.subtle.importKey('raw', publicKey, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    return await webcrypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, signature, message);
  } catch {
    return false;
  }
}

export function verifyDeviceKey(publicKey: Uint8Array, proof: Pick<IdentityProof, 'nonce' | 'serverId' | 'build' | 'signature'>): Promise<boolean> {
  return verifySignature(publicKey, proof.signature, proofBytes(proof.nonce, proof.serverId, proof.build));
}

/** A new recovery code: 100 random bits as `XXXXX-XXXXX-XXXXX-XXXXX`. */
export function newRecoveryCode(random: (n: number) => Uint8Array = (n) => new Uint8Array(randomBytes(n))): string {
  const bytes = random(13);
  let bits = 0n;
  for (const b of bytes) bits = (bits << 8n) | BigInt(b);
  let out = '';
  for (let i = 0; i < CODE_CHARS; i++) {
    if (i > 0 && i % 5 === 0) out += '-';
    out += CROCKFORD[Number((bits >> BigInt(5 * i)) & 31n)];
  }
  return out;
}

/** The 20 characters of a code as typed (case, hyphens and spaces do not count; O is 0, I and L are 1); null for anything else. */
export function normaliseRecoveryCode(text: string): string | null {
  const s = text.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  if (s.length !== CODE_CHARS) return null;
  for (const ch of s) if (!CROCKFORD.includes(ch)) return null;
  return s;
}

/** The slow hash a code is stored and found by (scrypt, N = 2^15: about a tenth of a second and 32 MB on the thread pool, never on the main thread). */
export function hashRecoveryCode(code: string): Promise<string> {
  const normal = normaliseRecoveryCode(code);
  if (normal === null) return Promise.reject(new Error('not a recovery code'));
  return new Promise((resolve, reject) => {
    scrypt(normal, HASH_SALT, 32, { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (e, key) => (e ? reject(e) : resolve(HASH_PREFIX + key.toString('base64'))));
  });
}

type Refused = { ok: false; status: number; reason: string; retryAfterS?: number };
export type CreateResult = { ok: true; accountId: string; callsign: string } | Refused;
export type RecoverResult = CreateResult;
export type JoinResult = CreateResult;
export type RenewResult = { ok: true; recoveryCode: string } | Refused;
export type TicketResult = { ok: true; ticket: string; expiresInS: number } | Refused;
export type RenameResult = { ok: true; callsign: string } | Refused;
export type DeleteResult = { ok: true } | Refused;

export interface AccountLimitsOptions {
  /** Accounts one address may create: this many at once, refilled at so many an hour; and the recovery codes it may try in an hour. */
  createBurst: number;
  createPerAddressHour: number;
  recoverPerAddressHour: number;
  /** Days between two renames of an account (25). */
  renameDays: number;
  /** How many slow hashes of recovery codes run at once, and how many more may wait (beyond: 429). */
  slowHashesAtOnce: number;
  slowHashesWaiting: number;
  /** How many users may wait on the spare connection when a proof's keys are asked for (review 2, finding 11): beyond, the query is refused at once (absent: no bound). */
  authQueueMax?: number;
}

const isKey = (publicKey: Uint8Array): boolean => publicKey.length === RAW_KEY_BYTES && publicKey[0] === 4;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);

/**
 * THE SERVER'S NONCES FOR THE PROOFS OF THE API (review 1, finding 3). Outside a session an account is proved
 * by its device key's signature over a sentence; a sentence that is constant (`renew:<accountId>`) is a key
 * that works for ever once it was seen: replayed, it handed out a fresh recovery code, and with the code a
 * stranger's device was bound to the account. So every such sentence ends with a nonce THE SERVER HANDED OUT
 * (`GET /api/challenge`), which is SPENT WHEN IT IS PRESENTED, whatever the outcome, and lapses by itself: a
 * proof is good once, for two minutes. Kept in memory (a restart forgets them: a client asks again), bounded.
 */
export class Challenges {
  private readonly open = new Map<string, number>();
  readonly counts = { issued: 0, spent: 0, refused: 0 };

  constructor(
    private readonly lifeS = 120,
    private readonly max = 20_000,
  ) {}

  issue(now: number): { nonce: string; expiresInS: number } {
    // (Bounded: what has lapsed goes first, then the oldest.)
    if (this.open.size >= this.max) for (const [k, until] of this.open) if (until <= now || this.open.size >= this.max) this.open.delete(k);
    const nonce = Buffer.from(webcrypto.getRandomValues(new Uint8Array(18))).toString('base64url');
    this.open.set(nonce, now + this.lifeS * 1000);
    this.counts.issued++;
    return { nonce, expiresInS: this.lifeS };
  }

  /** True once for a nonce this server handed out and that has not lapsed; the nonce is gone either way. */
  spend(nonce: unknown, now: number): boolean {
    const until = typeof nonce === 'string' ? this.open.get(nonce) : undefined;
    if (typeof nonce === 'string') this.open.delete(nonce);
    if (until === undefined || until <= now) {
      this.counts.refused++;
      return false;
    }
    this.counts.spent++;
    return true;
  }

  get outstanding(): number {
    return this.open.size;
  }
}

/**
 * THE SLOW HASH IS A BOUNDED RESOURCE (review 1, finding 4): a recovery code's hash is 99 ms of a pool thread,
 * and whoever can ask for them without bound takes the cores the simulation runs on (48 recoveries at once: 3.9
 * vCPU while they lasted). So at most `atOnce` hashes run, at most `waiting` more wait their turn, and one beyond
 * that is REFUSED (the caller answers 429): the bound does not depend on any address.
 */
export class SlowHashes {
  private running = 0;
  private readonly queue: (() => void)[] = [];
  readonly counts = { run: 0, waited: 0, refused: 0 };

  constructor(
    private readonly atOnce: number,
    private readonly waiting: number,
  ) {}

  /** `fn` when its turn comes; null when even the queue is full. */
  async run<T>(fn: () => Promise<T>): Promise<T | null> {
    if (this.running >= this.atOnce) {
      if (this.queue.length >= this.waiting) {
        this.counts.refused++;
        return null;
      }
      this.counts.waited++;
      await new Promise<void>((resolve) => this.queue.push(resolve));
    } else this.running++;
    try {
      this.counts.run++;
      return await fn();
    } finally {
      // (The turn passes to whoever waits; else one runs less.)
      const next = this.queue.shift();
      if (next) next();
      else this.running--;
    }
  }
}

const BUSY: Refused = { ok: false, status: 429, reason: 'Too many account requests at once: try again in a moment', retryAfterS: 2 };

const SPENT: Refused = { ok: false, status: 401, reason: 'That took too long: try again' };
const STRANGER: Refused = { ok: false, status: 401, reason: 'The server does not know this browser' };
const NO_KEY: Refused = { ok: false, status: 400, reason: 'The device key must be an uncompressed P-256 point (65 bytes)' };
/** A ticket that was used, or that this server never made. The answer is the same: whoever guesses learns nothing. */
const NO_TICKET: Refused = { ok: false, status: 410, reason: 'This page cannot take a pilot over from the browser any more' };
/** (Another status: it may be good again, and the page that holds it waits for that.) */
const LAPSED: Refused = { ok: false, status: 409, reason: 'Open the game for a moment in the browser you have flown in, then come back here' };

export class Accounts {
  private readonly created: AddressRate;
  private readonly recoveries: AddressCount;
  private readonly ticketRequests = new AddressRate(TICKET_REQUESTS.perHour, TICKET_REQUESTS.burst);
  private readonly ticketTries = new AddressRate(TICKET_TRIES.perHour, TICKET_TRIES.burst);
  readonly counts = { created: 0, recovered: 0, recoverFailed: 0, joined: 0, joinFailed: 0, renewed: 0, renamed: 0, deleted: 0, limited: 0 };
  /** The nonces the proofs of ticket, renew, rename and delete are signed over (`GET /api/challenge`). */
  readonly challenges = new Challenges();
  /** The slow hashes of recovery codes: a few at once, a few waiting, the rest refused. */
  readonly slow: SlowHashes;

  constructor(
    private readonly db: Db,
    /** A write transaction of the directory on its spare connection (fenced by the lease's token; it moves the dump's marker). */
    private readonly write: (fn: (c: pg.Client) => Promise<void>) => Promise<void>,
    private readonly limits: AccountLimitsOptions,
  ) {
    this.created = new AddressRate(limits.createPerAddressHour, limits.createBurst);
    this.recoveries = new AddressCount(limits.recoverPerAddressHour, 3_600_000);
    this.slow = new SlowHashes(limits.slowHashesAtOnce, limits.slowHashesWaiting);
  }

  private async keysOf(accountId: string): Promise<{ callsign: string; keys: Uint8Array[] } | null> {
    if (!UUID.test(accountId)) return null;
    // (Bounded: past `authQueueMax` users waiting on the spare connection this query is refused at once, `DbBusy`, and the
    // handshake is answered busy - review 2's finding 11; the connection's statement timeout bounds the query itself.)
    const rows = await this.db.use(
      'spare',
      async (c) =>
        (
          await c.query<{ callsign: string; public_key: Buffer }>(
            `select a.callsign, k.public_key from account a join credential k on k.account_id = a.id
              where a.id = $1::uuid and k.kind = 'deviceKey' and k.revoked_at is null`,
            [accountId],
          )
        ).rows,
      this.limits.authQueueMax !== undefined ? { queueMax: this.limits.authQueueMax } : {},
    );
    return rows.length === 0 ? null : { callsign: rows[0]!.callsign, keys: rows.map((r) => new Uint8Array(r.public_key)) };
  }

  /** The account of a proof whose signature one of its device keys made; null for anything else. */
  async verify(proof: IdentityProof): Promise<{ accountId: string; callsign: string } | null> {
    const a = await this.keysOf(proof.accountId);
    if (!a) return null;
    for (const key of a.keys) if (await verifyDeviceKey(key, proof)) return { accountId: proof.accountId, callsign: a.callsign };
    return null;
  }

  /** Whether one of the account's device keys signed `message`: what ticket, renew, rename and delete ask instead of a session. */
  private async signedBy(accountId: string, signature: Uint8Array, message: string): Promise<{ callsign: string } | null> {
    const a = await this.keysOf(accountId);
    if (!a) return null;
    for (const key of a.keys) if (await verifySignature(key, signature, utf8(message))) return { callsign: a.callsign };
    return null;
  }

  /**
   * A new account with its first device key. The callsign of an account that has this very key is answered as its
   * making was: the answer was lost, and the page asks again. `unlimited`: the operator's bulk provisioning (no address limit).
   */
  async create(callsignGiven: string, publicKey: Uint8Array, address: string, now: number, unlimited = false): Promise<CreateResult> {
    const sign = checkCallsign(callsignGiven);
    if (!sign.ok) return { ok: false, status: 400, reason: sign.reason };
    if (!isKey(publicKey)) return NO_KEY;
    if (!unlimited) {
      const wait = this.created.take(address, now);
      if (wait !== null) {
        this.counts.limited++;
        return { ok: false, status: 429, reason: 'Too many accounts were made from this address: try again later', retryAfterS: wait };
      }
    }
    const id = randomUUID();
    try {
      // (A write of the directory like every other: in a transaction that holds the lease's token, 15.3.)
      await this.write(async (c) => {
        await c.query('insert into account (id, callsign) values ($1::uuid, $2)', [id, sign.callsign]);
        await c.query(`insert into credential (account_id, kind, public_key, label) values ($1::uuid, 'deviceKey', $2, 'first device')`, [id, Buffer.from(publicKey)]);
      });
    } catch (e) {
      if ((e as { code?: string }).code !== '23505') throw e;
      const own = await this.db.use('reader', async (c) => (await c.query<{ id: string }>('select a.id from account a join credential k on k.account_id = a.id where a.callsign = $1 and k.public_key = $2 and k.revoked_at is null', [sign.callsign, Buffer.from(publicKey)])).rows[0]);
      return own ? { ok: true, accountId: own.id, callsign: sign.callsign } : { ok: false, status: 409, reason: 'That callsign is taken' };
    }
    this.counts.created++;
    return { ok: true, accountId: id, callsign: sign.callsign };
  }

  /** A recovery code typed on a new device: its key is bound to the code's account. The code goes on working until the device has a new one (`renew`), so an answer that is lost can be asked for again. */
  async recover(code: string, publicKey: Uint8Array, address: string, now: number): Promise<RecoverResult> {
    if (!isKey(publicKey)) return NO_KEY;
    // (Every attempt counts, the right ones too: a code is not something to try a thousand of.)
    const wait = this.recoveries.take(address, now);
    if (wait !== null) {
      this.counts.limited++;
      return { ok: false, status: 429, reason: 'Too many recovery codes were tried from this address in the last hour', retryAfterS: wait };
    }
    const hash = normaliseRecoveryCode(code) === null ? '' : await this.slow.run(() => hashRecoveryCode(code));
    if (hash === null) return BUSY;
    // (Looked up before the writer is asked: a code that is not known writes nothing.)
    const got = await this.db.use('reader', async (c) => (await c.query<{ id: string; callsign: string }>('select a.id, a.callsign from recovery r join account a on a.id = r.account_id where r.code_hash = $1', [hash])).rows[0]);
    if (!got) {
      this.counts.recoverFailed++;
      return { ok: false, status: 401, reason: 'That recovery code is not known' };
    }
    await this.write(async (c) => {
      await c.query(
        `insert into credential (account_id, kind, public_key, label) select $1::uuid, 'deviceKey', $2, 'recovered device'
          where not exists (select 1 from credential where account_id = $1::uuid and public_key = $2)`,
        [got.id, Buffer.from(publicKey)],
      );
    });
    this.counts.recovered++;
    return { ok: true, accountId: got.id, callsign: got.callsign };
  }

  /**
   * The ticket of the browser whose device key signed utf8('ticket:' + accountId + ':' + nonce), the nonce spent here:
   * `held`, the one it has from before, honoured for another thirty days, or a new one where that is none of this
   * account's or was used.
   */
  async ticket(accountId: string, held: string | null, nonce: unknown, signature: Uint8Array, now: number): Promise<TicketResult> {
    if (!this.challenges.spend(nonce, now)) return SPENT;
    if (!(await this.signedBy(accountId, signature, `ticket:${accountId}:${String(nonce)}`))) return STRANGER;
    // (Counted once the account is proved: nobody uses up what another may ask for.)
    const wait = this.ticketRequests.take(accountId.toLowerCase(), now);
    if (wait !== null) {
      this.counts.limited++;
      return { ok: false, status: 429, reason: 'This account asked for too many tickets: try again later', retryAfterS: wait };
    }
    const until = now + TICKET_LIFE_S * 1000;
    let ticket = held ?? '';
    await this.write(async (c) => {
      const kept = TICKET.test(ticket) && (await c.query(`update device_ticket set expires = to_timestamp($3::float8 / 1000) where hash = $1 and account_id = $2::uuid and expires > '-infinity' returning hash`, [ticketHash(ticket), accountId, until])).rows.length > 0;
      if (kept) return;
      ticket = randomBytes(32).toString('base64url');
      await c.query('insert into device_ticket (hash, account_id, expires) values ($1, $2::uuid, to_timestamp($3::float8 / 1000))', [ticketHash(ticket), accountId, until]);
      await c.query('delete from device_ticket where hash in (select hash from device_ticket where account_id = $1::uuid order by expires desc offset $2)', [accountId, TICKETS_PER_ACCOUNT]);
    });
    return { ok: true, ticket, expiresInS: TICKET_LIFE_S };
  }

  /**
   * The key of an installed page is bound to the account of the ticket it brings, and the ticket is spent in the same
   * transaction: of two pages that bring it in the same instant one is let in. A spent ticket stays as a row without a
   * time, so that the page whose answer was lost is answered again, by the ticket and its own key together.
   */
  async join(ticket: string, publicKey: Uint8Array, address: string, now: number): Promise<JoinResult> {
    if (!isKey(publicKey)) return NO_KEY;
    const wait = this.ticketTries.take(address, now);
    if (wait !== null) {
      this.counts.limited++;
      return { ok: false, status: 429, reason: 'Too many pages asked for their pilot from this address in the last hour', retryAfterS: wait };
    }
    if (!TICKET.test(ticket)) {
      this.counts.joinFailed++;
      return NO_TICKET;
    }
    const key = Buffer.from(publicKey);
    const hash = ticketHash(ticket);
    const read = () =>
      this.db.use(
        'reader',
        async (c) =>
          (
            await c.query<{ id: string; callsign: string; state: 'live' | 'lapsed' | 'spent'; bound: boolean }>(
              `select a.id, a.callsign, case when t.expires = '-infinity' then 'spent' when t.expires > to_timestamp($3::float8 / 1000) then 'live' else 'lapsed' end as state,
                      exists (select 1 from credential k where k.account_id = a.id and k.public_key = $2 and k.revoked_at is null) as bound
                 from device_ticket t join account a on a.id = t.account_id where t.hash = $1`,
              [hash, key, now],
            )
          ).rows[0],
      );
    let got = await read();
    if (got?.state === 'live') {
      const { id } = got;
      await this.write(async (c) => {
        const first = (await c.query(`update device_ticket set expires = '-infinity' where hash = $1 and expires > to_timestamp($2::float8 / 1000) returning hash`, [hash, now])).rows.length > 0;
        if (!first) return;
        await c.query(
          `insert into credential (account_id, kind, public_key, label) select $1::uuid, 'deviceKey', $2, 'installed page'
            where not exists (select 1 from credential where account_id = $1::uuid and public_key = $2)`,
          [id, key],
        );
        this.counts.joined++;
      });
      got = await read();
    }
    if (got?.state === 'spent' && got.bound) return { ok: true, accountId: got.id, callsign: got.callsign };
    this.counts.joinFailed++;
    return got?.state === 'lapsed' ? LAPSED : NO_TICKET;
  }

  /**
   * A new recovery code for the account whose device key signed utf8('renew:' + accountId + ':' + nonce), `nonce`
   * one of this server's challenges, spent here; the old code stops working. (The sentence names no key: a
   * renewal binds none. What binds a device is the code itself at `recover`, for as long as it is the account's.)
   */
  async renew(accountId: string, nonce: unknown, signature: Uint8Array, now: number): Promise<RenewResult> {
    if (!this.challenges.spend(nonce, now)) return SPENT;
    if (!(await this.signedBy(accountId, signature, `renew:${accountId}:${String(nonce)}`))) return STRANGER;
    const recoveryCode = newRecoveryCode();
    const hash = await this.slow.run(() => hashRecoveryCode(recoveryCode));
    if (hash === null) return BUSY;
    await this.write(async (c) => {
      await c.query(
        `insert into recovery (account_id, code_hash) values ($1::uuid, $2)
           on conflict (account_id) do update set code_hash = excluded.code_hash, rotated_at = now()`,
        [accountId, hash],
      );
    });
    this.counts.renewed++;
    return { ok: true, recoveryCode };
  }

  /** Another callsign for the account whose device key signed utf8('rename:' + accountId + ':' + the new callsign in upper case + ':' + nonce); the nonce is spent here. */
  async rename(accountId: string, callsignGiven: string, nonce: unknown, signature: Uint8Array, now: number): Promise<RenameResult> {
    const sign = checkCallsign(callsignGiven);
    if (!sign.ok) return { ok: false, status: 400, reason: sign.reason };
    if (!this.challenges.spend(nonce, now)) return SPENT;
    if (!(await this.signedBy(accountId, signature, `rename:${accountId}:${sign.callsign}:${String(nonce)}`))) return STRANGER;
    let tooSoon = false;
    try {
      await this.write(async (c) => {
        const row = (await c.query<{ renamed_ms: string | null }>('select extract(epoch from renamed_at) * 1000 as renamed_ms from account where id = $1::uuid for update', [accountId])).rows[0];
        const last = row && row.renamed_ms !== null ? Number(row.renamed_ms) : null;
        tooSoon = last !== null && now - last < this.limits.renameDays * 86_400_000;
        if (tooSoon) return;
        await c.query('update account set callsign = $2, renamed_at = to_timestamp($3::float8 / 1000) where id = $1::uuid', [accountId, sign.callsign, now]);
      });
    } catch (e) {
      if ((e as { code?: string }).code === '23505') return { ok: false, status: 409, reason: 'That callsign is taken' };
      throw e;
    }
    // (Not 429: a page takes that for a busy address and asks the next one, with a nonce that is spent.)
    if (tooSoon) return { ok: false, status: 409, reason: `A callsign can be changed once in ${this.limits.renameDays} days` };
    this.counts.renamed++;
    return { ok: true, callsign: sign.callsign };
  }

  /**
   * The account whose device key signed utf8('delete:' + accountId + ':' + nonce) is gone (the nonce is spent
   * here): its record, its device keys and its recovery code; the callsign is free. Its ships are the universe's
   * and lapse by the expiry rules (15.5).
   */
  async delete(accountId: string, nonce: unknown, signature: Uint8Array, now: number): Promise<DeleteResult> {
    if (!this.challenges.spend(nonce, now)) return SPENT;
    if (!(await this.signedBy(accountId, signature, `delete:${accountId}:${String(nonce)}`))) return STRANGER;
    await this.write(async (c) => {
      await c.query('delete from account where id = $1::uuid', [accountId]);
    });
    this.counts.deleted++;
    return { ok: true };
  }
}

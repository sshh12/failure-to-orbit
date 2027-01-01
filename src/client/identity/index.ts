/**
 * THE DEVICE IDENTITY: an account is a callsign and a device key. The key is an ECDSA P-256 pair made in this browser,
 * its private half NON-EXTRACTABLE and kept in IndexedDB; nothing else identifies a player: no e-mail, no password.
 *
 *   create(callsign)     the account of this browser's key at the API
 *   recover(code)        this browser's key bound to the account the code belongs to, and a new code in its place
 *   renewRecoveryCode()  a new code for this account; the old one stops working
 *   ticket(held)         what this browser leaves for a page that is installed from it (./handover.ts)
 *   join(ticket)         this browser's key bound to the account of a ticket
 *   sign(nonce, ...)     the challenge of a gateway: ECDSA/SHA-256 over nonce || utf8(serverId) || utf8(build),
 *                        the 64 bytes r || s (what `server/gate/identity.ts` checks)
 *
 * THE KEY IS KEPT BEFORE THE SERVER HEARS OF IT, and a browser has one: an answer that is lost on its way costs nothing,
 * since asking again with the same key is answered as the first time.
 *
 * THE STORAGE IS ASKED TO PERSIST (`navigator.storage.persist`) when the account is made or recovered. A browser that
 * will not keep the key (a private window, storage that is cleared when the browser closes, a refusal) makes the profile
 * EPHEMERAL: `ephemeral` says why, and `mustWarnBeforeFirstShip()` is true until `acknowledgeEphemeral`.
 *
 * A SECOND TAB of the same browser profile holds the same key and would take the flight over: the tabs find each other
 * on a channel (`TabChannel`: a BroadcastChannel in the browser) and each is told (`onDuplicate`), before either opens a
 * socket.
 *
 * Everything the platform gives is passed in (the storage, the API, WebCrypto, the channel): the module runs in Node for
 * the bots and the tests with `memoryStorage()`, and in Chrome with `indexedDbStorage()`.
 */
import type { Endpoints } from '../endpoints';

export { Handover, pageCookie, type Arrival, type TicketCookie } from './handover';

/** What is kept of the identity: the key pair (`CryptoKey` objects: IndexedDB stores them as they are, the private half never leaves the browser's key store) and the account it is known to open. */
export interface StoredIdentity {
  keys: CryptoKeyPair;
  account: { accountId: string; callsign: string } | null;
}

export interface IdentityStorage {
  load(): Promise<StoredIdentity | null>;
  save(record: StoredIdentity): Promise<void>;
  /** Ask the browser to keep this origin's storage. True: it will; false: it may be evicted; null: the storage does not outlive the page at all (memory). */
  persist(): Promise<boolean | null>;
}

type Refused = { ok: false; reason: string };
export type AccountAnswer = { ok: true; accountId: string; callsign: string } | Refused;

/**
 * The account service (the API role), behind an interface. A public key is the 65 bytes of the uncompressed P-256 point.
 * A `proof` is the device key's signature over a sentence that ends with the `nonce` of a `challenge`: each is good once.
 */
export interface IdentityApi {
  createAccount(callsign: string, publicKey: Uint8Array): Promise<AccountAnswer>;
  /** Bind a device key to the account a recovery code belongs to. The code goes on working until it is renewed. */
  recover(code: string, publicKey: Uint8Array): Promise<AccountAnswer>;
  challenge(): Promise<{ ok: true; nonce: string } | Refused>;
  /** The ticket of this account's browser: `held` for longer, or a new one. The sentence: `ticket:<accountId>:<nonce>`. */
  ticket(accountId: string, held: string | null, nonce: string, proof: Uint8Array): Promise<{ ok: true; ticket: string; expiresInS: number } | Refused>;
  /** Bind a device key to the account of a ticket, which is spent by it. */
  join(ticket: string, publicKey: Uint8Array): Promise<{ ok: true; accountId: string; callsign: string } | AccountRefusal>;
  /** The sentence: `renew:<accountId>:<nonce>`. */
  renewRecoveryCode(accountId: string, nonce: string, proof: Uint8Array): Promise<{ ok: true; recoveryCode: string } | Refused>;
  /** The sentence: `rename:<accountId>:<the new callsign in upper case>:<nonce>`. */
  rename(accountId: string, callsign: string, nonce: string, proof: Uint8Array): Promise<{ ok: true; callsign: string } | Refused>;
  /** The account, its device keys and its recovery code end. The sentence: `delete:<accountId>:<nonce>`. */
  deleteAccount(accountId: string, nonce: string, proof: Uint8Array): Promise<{ ok: true } | Refused>;
}

/** Tabs of one browser profile talking to each other (`BroadcastChannel`, or a test's bus). */
export interface TabChannel {
  post(message: unknown): void;
  listen(handler: (message: unknown) => void): void;
  close(): void;
}

export type Ephemeral =
  /** The browser keeps the key. */
  | null
  /** The storage does not outlive the page (no IndexedDB: a private window, a bot). */
  | 'memory'
  /** The browser would not promise to keep the storage: it may be evicted. */
  | 'notPersistent';

const KEY_PARAMS = { name: 'ECDSA', namedCurve: 'P-256' } as const;
const SIGN_PARAMS = { name: 'ECDSA', hash: 'SHA-256' } as const;

const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);
const NO_ACCOUNT: Refused = { ok: false, reason: 'This browser has no account yet' };

function concat(...parts: Uint8Array[]): Uint8Array {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** Standard base64 of bytes (the form a public key travels in to the API). */
export function base64(bytes: Uint8Array): string {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!;
    const b = i + 1 < bytes.length ? bytes[i + 1]! : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2]! : 0;
    out += A[a >> 2]! + A[((a & 3) << 4) | (b >> 4)]! + (i + 1 < bytes.length ? A[((b & 15) << 2) | (c >> 6)]! : '=') + (i + 2 < bytes.length ? A[c & 63]! : '=');
  }
  return out;
}

export interface DeviceIdentityOptions {
  storage: IdentityStorage;
  api: IdentityApi;
  /** WebCrypto (`crypto.subtle` of the browser and of Node). */
  subtle: SubtleCrypto;
  /** The channel of this browser profile's tabs; absent: no duplicate is looked for (a bot). */
  tabs?: TabChannel;
  /** A number that tells this tab from another (default: from Math.random). */
  tabId?: string;
}

export class DeviceIdentity {
  private record: StoredIdentity | null = null;
  private eph: Ephemeral = null;
  private warned = false;
  private duplicate = false;
  private readonly duplicateListeners = new Set<() => void>();
  private readonly tabId: string;

  private constructor(private readonly o: DeviceIdentityOptions) {
    this.tabId = o.tabId ?? Math.random().toString(36).slice(2);
  }

  /** The identity of this browser as its storage holds it (none yet: `accountId` null until `create` or `recover`). */
  static async open(o: DeviceIdentityOptions): Promise<DeviceIdentity> {
    const id = new DeviceIdentity(o);
    id.record = await o.storage.load();
    if (id.record?.account) await id.askToPersist();
    if (o.tabs) {
      o.tabs.listen((m) => id.heard(m));
      o.tabs.post({ identity: 'hello', tab: id.tabId });
    }
    return id;
  }

  get accountId(): string | null {
    return this.record?.account?.accountId ?? null;
  }

  callsign(): string | null {
    return this.record?.account?.callsign ?? null;
  }

  // -------------------------------------------------------------------------------------- the account

  /** The public half of this browser's key: the one it holds, or a new one, in the storage before it is used. */
  private async deviceKey(): Promise<Uint8Array> {
    if (!this.record) {
      // (extractable: false makes the PRIVATE half non-extractable; the public half of a pair can always be exported.)
      const record = { keys: await this.o.subtle.generateKey(KEY_PARAMS, false, ['sign', 'verify']), account: null };
      await this.o.storage.save(record).catch(() => {
        throw new Error('This browser has no room for your key, or is not allowed to keep it. Let this site store data and try again.');
      });
      this.record = record;
    }
    return new Uint8Array(await this.o.subtle.exportKey('raw', this.record.keys.publicKey));
  }

  /** The account of an answer is this browser's; what the server has done stands, so a storage that fails now is no reason to turn it down (the key is kept, and leads to the account again). */
  private async keep(account: { accountId: string; callsign: string }): Promise<void> {
    this.record = { keys: this.record!.keys, account: { accountId: account.accountId, callsign: account.callsign } };
    this.warned = false;
    await this.o.storage.save(this.record).catch(() => undefined);
    await this.askToPersist();
  }

  /** What an account does outside a session, proved with a challenge of the server's (`sentence` is what it ends). */
  private async proved<T extends { ok: true }>(sentence: (accountId: string) => string, act: (accountId: string, nonce: string, proof: Uint8Array) => Promise<T | Refused>): Promise<T | Refused> {
    const id = this.accountId;
    if (id === null) return NO_ACCOUNT;
    const c = await this.o.api.challenge();
    return c.ok ? act(id, c.nonce, await this.signBytes(utf8(`${sentence(id)}:${c.nonce}`))) : c;
  }

  private async askToPersist(): Promise<void> {
    const kept = await this.o.storage.persist().catch(() => false);
    this.eph = kept === true ? null : kept === null ? 'memory' : 'notPersistent';
  }

  /** The first Play: the account. */
  async create(callsign: string): Promise<{ ok: true } | Refused> {
    if (this.accountId !== null) return { ok: false, reason: 'This browser already has an account' };
    const a = await this.o.api.createAccount(callsign, await this.deviceKey());
    if (!a.ok) return a;
    await this.keep(a);
    return { ok: true };
  }

  /** Bind THIS browser to the account of a recovery code. `recoveryCode` is the account's from now on; null: it did not arrive, and the typed one may have ended all the same. */
  async recover(code: string): Promise<{ ok: true; callsign: string; recoveryCode: string | null } | Refused> {
    const a = await this.o.api.recover(code.trim(), await this.deviceKey());
    if (!a.ok) return a;
    await this.keep(a);
    const next = await this.renewRecoveryCode();
    return { ok: true, callsign: a.callsign, recoveryCode: next.ok ? next.recoveryCode : null };
  }

  /** The ticket a page installed from this browser joins the account with: `held` is good for longer, or there is a new one. */
  ticket(held: string | null): Promise<{ ok: true; ticket: string; expiresInS: number } | Refused> {
    return this.proved(
      (id) => `ticket:${id}`,
      (id, nonce, proof) => this.o.api.ticket(id, held, nonce, proof),
    );
  }

  /** Bind THIS browser to the account of a ticket. */
  async join(ticket: string): Promise<{ ok: true } | AccountRefusal> {
    const a = await this.o.api.join(ticket, await this.deviceKey());
    if (!a.ok) return a;
    await this.keep(a);
    return { ok: true };
  }

  renewRecoveryCode(): Promise<{ ok: true; recoveryCode: string } | Refused> {
    return this.proved(
      (id) => `renew:${id}`,
      (id, nonce, proof) => this.o.api.renewRecoveryCode(id, nonce, proof),
    );
  }

  /** Another callsign for this browser's account (the server's rule decides what is allowed, taken, or too soon after the last change). */
  async rename(callsign: string): Promise<{ ok: true; callsign: string } | Refused> {
    const a = await this.proved(
      (id) => `rename:${id}:${callsign.toUpperCase()}`,
      (id, nonce, proof) => this.o.api.rename(id, callsign, nonce, proof),
    );
    if (a.ok) await this.keep({ accountId: this.accountId!, callsign: a.callsign });
    return a;
  }

  /** The account ends on the server (its ships are the universe's and lapse by the expiry rules), and this browser forgets it. */
  async deleteAccount(): Promise<{ ok: true } | Refused> {
    const a = await this.proved(
      (id) => `delete:${id}`,
      (id, nonce, proof) => this.o.api.deleteAccount(id, nonce, proof),
    );
    if (a.ok) await this.forget();
    return a;
  }

  /** The server has this account no more. The key is kept: the next account is asked for with it as often as it takes. */
  async forget(): Promise<void> {
    if (!this.record) return;
    this.record = { keys: this.record.keys, account: null };
    await this.o.storage.save(this.record).catch(() => undefined);
  }

  // ----------------------------------------------------------------------------------------- signing

  private async signBytes(data: Uint8Array): Promise<Uint8Array> {
    if (!this.record) throw new Error('DeviceIdentity: no account in this browser (create or recover first)');
    return new Uint8Array(await this.o.subtle.sign(SIGN_PARAMS, this.record.keys.privateKey, data as BufferSource));
  }

  /** The gateway's challenge: nonce || utf8(serverId) || utf8(build), signed with the device key (64 bytes, r || s). */
  sign(nonce: Uint8Array, serverId: string, build: string): Promise<Uint8Array> {
    return this.signBytes(concat(nonce, utf8(serverId), utf8(build)));
  }

  /** What a `NetSession` authenticates with (`NetSessionOptions.identity`). Throws without an account. */
  sessionIdentity(): { accountId: string; sign(nonce: Uint8Array, serverId: string, build: string): Promise<Uint8Array> } {
    const accountId = this.accountId;
    if (accountId === null) throw new Error('DeviceIdentity: no account in this browser (create or recover first)');
    return { accountId, sign: (nonce, serverId, build) => this.sign(nonce, serverId, build) };
  }

  // ----------------------------------------------------------------------------------- the profile

  /** Why the browser will not keep the key; null when it will. */
  get ephemeral(): Ephemeral {
    return this.eph;
  }

  /** True while the profile is ephemeral and the player has not been told: the menu warns before the first ship is launched. */
  mustWarnBeforeFirstShip(): boolean {
    return this.accountId !== null && this.eph !== null && !this.warned;
  }

  acknowledgeEphemeral(): void {
    this.warned = true;
  }

  // -------------------------------------------------------------------------------------- the tabs

  /** Another tab of this browser profile is open on the game. */
  get duplicateTab(): boolean {
    return this.duplicate;
  }

  onDuplicate(listener: () => void): () => void {
    this.duplicateListeners.add(listener);
    return () => void this.duplicateListeners.delete(listener);
  }

  private heard(message: unknown): void {
    if (typeof message !== 'object' || message === null) return;
    const m = message as { identity?: unknown; tab?: unknown };
    if (m.tab === this.tabId || (m.identity !== 'hello' && m.identity !== 'here')) return;
    // (A tab that opens says hello; every tab that hears it answers, so both sides know.)
    if (m.identity === 'hello') this.o.tabs?.post({ identity: 'here', tab: this.tabId });
    if (!this.duplicate) {
      this.duplicate = true;
      for (const l of [...this.duplicateListeners]) l();
    }
  }

  /** The page goes: the channel is closed (the other tabs are not told: a tab that opens later asks again). */
  close(): void {
    this.o.tabs?.close();
  }
}

/** A storage that does not outlive the page: the bots, the tests, a browser without IndexedDB (the profile is then ephemeral: 'memory'). */
export function memoryStorage(): IdentityStorage {
  let held: StoredIdentity | null = null;
  return {
    load: () => Promise.resolve(held),
    save: (record) => {
      held = record;
      return Promise.resolve();
    },
    persist: () => Promise.resolve(null),
  };
}

/**
 * The browser's storage: one record in an IndexedDB object store (the key pair is stored as `CryptoKey`
 * objects by structured clone: the private half stays non-extractable), and `navigator.storage.persist()`
 * for the promise to keep it. `storageManager` absent: the browser cannot be asked (taken as not persistent).
 */
export function indexedDbStorage(factory: IDBFactory, storageManager: { persist(): Promise<boolean>; persisted?(): Promise<boolean> } | null, name = 'fto-identity'): IdentityStorage {
  const STORE = 'identity';
  const KEY = 'device';
  const open = (): Promise<IDBDatabase> =>
    new Promise((resolve, reject) => {
      const req = factory.open(name, 2);
      req.onupgradeneeded = () => {
        // (A record of another shape is let go.)
        if (req.result.objectStoreNames.contains(STORE)) req.result.deleteObjectStore(STORE);
        req.result.createObjectStore(STORE);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error ?? new Error('IndexedDB could not be opened'));
    });
  const run = async <T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
    const db = await open();
    try {
      return await new Promise<T>((resolve, reject) => {
        const tx = db.transaction(STORE, mode);
        const req = work(tx.objectStore(STORE));
        tx.oncomplete = () => resolve(req.result);
        tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
        tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
      });
    } finally {
      db.close();
    }
  };
  return {
    load: async () => ((await run<StoredIdentity | undefined>('readonly', (s) => s.get(KEY) as IDBRequest<StoredIdentity | undefined>)) ?? null),
    save: async (record) => void (await run('readwrite', (s) => s.put(record, KEY))),
    persist: async () => {
      if (!storageManager) return false;
      if (storageManager.persisted && (await storageManager.persisted())) return true;
      return storageManager.persist();
    },
  };
}

/** The sentence for an answer of the account service that has no body to read (every candidate busy, broken or out of reach). */
function unavailable(status: number | null, retryAfterS: number | null): string {
  if (status === null) return 'The game server cannot be reached. Try again in a moment.';
  const wait = retryAfterS !== null && retryAfterS > 0 ? `Try again in ${Math.ceil(retryAfterS)} s.` : 'Try again in a moment.';
  return `${status === 429 ? 'The game server had too many requests from here.' : 'The game server is not ready.'} ${wait}`;
}

/** What a refused request of the account service says: `{ ok: false, reason }`, and how long to wait where the service said so. */
export type AccountRefusal = { ok: false; reason: string; status: number | null; retryAfterS: number | null };

/**
 * THE ACCOUNT SERVICE OVER HTTP (`IdentityApi`): the routes of server/api/api.ts, reached through the endpoint document's
 * `api` list (`Endpoints.request`: the candidate that last answered first; a 429, a 5xx or a network failure reads the
 * document again and tries the next). Keys and proofs travel as base64. A REFUSAL is the service's `{ error }`, to be
 * shown as it is; when no candidate answered with a body the reason is this module's (`unavailable`). An answer that is
 * not what the route states is a refusal too, never a half-read account. The recovery code is sent AS TYPED: the service
 * reads it without regard to case, hyphens and spaces.
 */
export function httpIdentityApi(endpoints: Pick<Endpoints, 'request'>): IdentityApi {
  const read = async (response: { json(): Promise<unknown> }): Promise<Record<string, unknown>> => {
    try {
      const json = await response.json();
      return typeof json === 'object' && json !== null ? (json as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  };
  const said = (fields: Record<string, unknown>): string | null => (typeof fields['error'] === 'string' && fields['error'] !== '' ? fields['error'] : null);
  /** Ask `path` (with a body: a POST); the fields of its answer, whatever they are. */
  const call = async (path: string, body: Record<string, string> | null): Promise<{ ok: true; status: number; fields: Record<string, unknown> } | AccountRefusal> => {
    const out = await endpoints.request('api', path, body === null ? { method: 'GET' } : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    // (Every candidate said 429 or 5xx, or none answered. A 429 says in its body what there was too much of.)
    if (!out.ok) return { ok: false, reason: (out.last && out.status === 429 ? said(await read(out.last)) : null) ?? unavailable(out.status, out.retryAfterS), status: out.status, retryAfterS: out.retryAfterS };
    const status = out.response.status;
    const fields = await read(out.response);
    const refused = (reason: string): AccountRefusal => ({ ok: false, reason, status, retryAfterS: typeof fields['retryAfterS'] === 'number' ? fields['retryAfterS'] : null });
    return status === 200 || status === 201 ? { ok: true, status, fields } : refused(said(fields) ?? `The game server refused this (${status}).`);
  };
  const unreadable = (status: number): AccountRefusal => ({ ok: false, reason: 'The game server gave an answer this page cannot read. Reload the page.', status, retryAfterS: null });
  /** The same for the named texts of the answer. */
  const ask = async <K extends string>(path: string, body: Record<string, string> | null, ...names: K[]): Promise<({ ok: true } & Record<K, string>) | AccountRefusal> => {
    const out = await call(path, body);
    if (!out.ok) return out;
    const { fields } = out;
    if (names.some((n) => typeof fields[n] !== 'string' || fields[n] === '')) return unreadable(out.status);
    return { ok: true as const, ...(Object.fromEntries(names.map((n) => [n, fields[n]])) as Record<K, string>) };
  };
  return {
    createAccount: (callsign, publicKey) => ask('/api/account', { callsign, publicKey: base64(publicKey) }, 'accountId', 'callsign'),
    recover: (code, publicKey) => ask('/api/recover', { code, publicKey: base64(publicKey) }, 'accountId', 'callsign'),
    challenge: () => ask('/api/challenge', null, 'nonce'),
    async ticket(accountId, held, nonce, proof) {
      const out = await call('/api/ticket', { accountId, nonce, proof: base64(proof), ...(held !== null ? { ticket: held } : {}) });
      if (!out.ok) return out;
      const { ticket, expiresInS } = out.fields;
      return typeof ticket === 'string' && ticket !== '' && typeof expiresInS === 'number' && expiresInS > 0 ? { ok: true, ticket, expiresInS } : unreadable(out.status);
    },
    join: (ticket, publicKey) => ask('/api/device', { ticket, publicKey: base64(publicKey) }, 'accountId', 'callsign'),
    renewRecoveryCode: (accountId, nonce, proof) => ask('/api/recovery/renew', { accountId, nonce, proof: base64(proof) }, 'recoveryCode'),
    rename: (accountId, callsign, nonce, proof) => ask('/api/account/rename', { accountId, callsign, nonce, proof: base64(proof) }, 'callsign'),
    deleteAccount: (accountId, nonce, proof) => ask('/api/account/delete', { accountId, nonce, proof: base64(proof) }),
  };
}

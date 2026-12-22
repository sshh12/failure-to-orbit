/** The identity of a browser against the server's own account routes, with real WebCrypto and a storage that holds `CryptoKey` objects as IndexedDB does. */
import { describe, expect, it } from 'vitest';
import { DeviceIdentity, httpIdentityApi, memoryStorage, type IdentityStorage, type StoredIdentity, type TabChannel } from '@/client/identity';
import { Endpoints } from '@/client/endpoints';
import { AccountService } from './accountService';

const subtle = globalThis.crypto.subtle;

/** A storage that keeps what it is given across "page loads", with the browser's answer to the persistence request. */
function browserStorage(persistent: boolean): IdentityStorage & { held: StoredIdentity | null; asked: number; full: boolean } {
  const s = {
    held: null as StoredIdentity | null,
    asked: 0,
    full: false,
    load: async () => s.held,
    save: async (record: StoredIdentity) => {
      if (s.full) throw new DOMException('full', 'QuotaExceededError');
      s.held = record;
    },
    clear: async () => void (s.held = null),
    persist: async () => {
      s.asked++;
      return persistent;
    },
  };
  return s;
}

const page = (service: AccountService, storage: IdentityStorage = browserStorage(true)): Promise<DeviceIdentity> => DeviceIdentity.open({ storage, api: httpIdentityApi(service.endpoints), subtle });

/** A page with an account of this callsign. */
async function player(service: AccountService, callsign: string, storage: IdentityStorage = browserStorage(true)): Promise<DeviceIdentity> {
  const p = await page(service, storage);
  expect(await p.create(callsign)).toEqual({ ok: true });
  return p;
}

async function codeOf(p: DeviceIdentity): Promise<string> {
  const r = await p.renewRecoveryCode();
  if (!r.ok) throw new Error(r.reason);
  return r.recoveryCode;
}

/** Whether a gateway lets this page in as its account. */
async function letIn(service: AccountService, p: DeviceIdentity): Promise<boolean> {
  const nonce = crypto.getRandomValues(new Uint8Array(16));
  const me = p.sessionIdentity();
  return (await service.accounts.verify({ accountId: me.accountId, nonce, serverId: 'lobby', build: 'b1', cpuScore: 1, signature: await me.sign(nonce, 'lobby', 'b1') })) !== null;
}

describe('the device identity', () => {
  it('the first Play makes an account with a key that cannot be taken out of the browser, and a later visit is let in with it', async () => {
    const service = new AccountService();
    const storage = browserStorage(true);
    const first = await player(service, 'KESTREL', storage);
    await expect(subtle.exportKey('pkcs8', storage.held!.keys.privateKey)).rejects.toThrow();
    expect(await letIn(service, first)).toBe(true);
    const again = await page(service, storage);
    expect(again.accountId).toBe(first.accountId);
    expect(again.callsign()).toBe('KESTREL');
    expect(await letIn(service, again)).toBe(true);
    expect(await again.create('OTHER')).toEqual({ ok: false, reason: 'This browser already has an account' });
  });

  it('a player gets a recovery code, and with it the same account in another browser, typed carelessly', async () => {
    const service = new AccountService();
    const laptop = await player(service, 'KESTREL');
    const code = await codeOf(laptop);
    const phone = await page(service);
    const bound = await phone.recover(`  ${code.toLowerCase().replace(/-/g, ' ').replace(/0/g, 'o')} `);
    expect(bound).toMatchObject({ ok: true, callsign: 'KESTREL' });
    expect(phone.accountId).toBe(laptop.accountId);
    expect(await letIn(service, phone)).toBe(true);
    expect(await letIn(service, laptop)).toBe(true);
    // The code that was typed is used up; the one that came back is the account's.
    const third = await page(service);
    expect(await third.recover(code)).toMatchObject({ ok: false, reason: 'That recovery code is not known' });
    expect(third.accountId).toBeNull();
    expect(await third.recover((bound as { recoveryCode: string }).recoveryCode)).toMatchObject({ ok: true, callsign: 'KESTREL' });
  });

  it('a new recovery code ends the one before', async () => {
    const service = new AccountService();
    const p = await page(service);
    expect(await p.renewRecoveryCode()).toEqual({ ok: false, reason: 'This browser has no account yet' });
    await p.create('KESTREL');
    const old = await codeOf(p);
    const next = await codeOf(p);
    expect((await (await page(service)).recover(old)).ok).toBe(false);
    expect((await (await page(service)).recover(next)).ok).toBe(true);
  });

  it('another callsign, a second change too soon with the rule that says so, and the end of the account, whose name is free again', async () => {
    const service = new AccountService();
    const storage = browserStorage(true);
    const p = await player(service, 'KESTREL', storage);
    expect(await p.rename('osprey')).toEqual({ ok: true, callsign: 'OSPREY' });
    expect((await page(service, storage)).callsign()).toBe('OSPREY');
    expect(await p.rename('MERLIN')).toMatchObject({ ok: false, reason: 'A callsign can be changed once in 30 days', status: 409 });
    expect(await p.deleteAccount()).toEqual({ ok: true });
    expect((await page(service, storage)).accountId).toBeNull();
    await player(service, 'OSPREY');
  });

  it('nobody renews, renames or ends an account with the key of another', async () => {
    const service = new AccountService();
    const p = await player(service, 'KESTREL');
    const code = await codeOf(p);
    const thief = await player(service, 'HERON');
    const api = httpIdentityApi(service.endpoints);
    const proof = async (sentence: string): Promise<[string, Uint8Array]> => {
      const c = await api.challenge();
      if (!c.ok) throw new Error(c.reason);
      return [c.nonce, await thief.sign(new TextEncoder().encode(`${sentence}:${c.nonce}`), '', '')];
    };
    const id = p.accountId!;
    expect(await api.renewRecoveryCode(id, ...(await proof(`renew:${id}`)))).toMatchObject({ ok: false, status: 401 });
    expect(await api.rename(id, 'STOLEN', ...(await proof(`rename:${id}:STOLEN`)))).toMatchObject({ ok: false, status: 401 });
    expect(await api.deleteAccount(id, ...(await proof(`delete:${id}`)))).toMatchObject({ ok: false, status: 401 });
    expect((await (await page(service)).recover(code)).ok).toBe(true);
  });
});

describe('an answer that is lost on its way', () => {
  it('a new account: asking again for the same callsign gives it, also after a reload; to anybody else it is taken', async () => {
    const service = new AccountService();
    const storage = browserStorage(true);
    service.loseAnswerOf = '/api/account';
    const p = await page(service, storage);
    expect(await p.create('MIRA')).toMatchObject({ ok: false, reason: expect.stringMatching(/cannot be reached/) as string });
    const reloaded = await page(service, storage);
    expect(reloaded.accountId).toBeNull();
    expect(await (await page(service)).create('MIRA')).toMatchObject({ ok: false, reason: 'That callsign is taken' });
    expect(await reloaded.create('MIRA')).toEqual({ ok: true });
    expect(await letIn(service, reloaded)).toBe(true);
    expect(service.tables.account.length).toBe(1);
  });

  it('a recovery: the same code works again', async () => {
    const service = new AccountService();
    const code = await codeOf(await player(service, 'KESTREL'));
    service.loseAnswerOf = '/api/recover';
    const phone = await page(service);
    expect((await phone.recover(code)).ok).toBe(false);
    const bound = await phone.recover(code);
    expect(bound).toMatchObject({ ok: true, callsign: 'KESTREL' });
    expect((await (await page(service)).recover((bound as { recoveryCode: string }).recoveryCode)).ok).toBe(true);
  });

  it('the new code of a recovery: the player has the account, is told that no code came, and can have one', async () => {
    const service = new AccountService();
    const code = await codeOf(await player(service, 'KESTREL'));
    service.loseAnswerOf = '/api/recovery/renew';
    const phone = await page(service);
    expect(await phone.recover(code)).toEqual({ ok: true, callsign: 'KESTREL', recoveryCode: null });
    expect(await letIn(service, phone)).toBe(true);
    expect((await (await page(service)).recover(await codeOf(phone))).ok).toBe(true);
  });

  it('a browser that cannot keep the key says so before the server makes anything', async () => {
    const service = new AccountService();
    const storage = browserStorage(true);
    storage.full = true;
    const p = await page(service, storage);
    await expect(p.create('KESTREL')).rejects.toThrow(/not allowed to keep it/);
    expect(service.tables.account.length).toBe(0);
    storage.full = false;
    expect(await p.create('KESTREL')).toEqual({ ok: true });
  });
});

describe('a server that cannot answer', () => {
  it("a busy address: the next one is asked; all busy: the server's own words; a restart: when to try again", async () => {
    const service = new AccountService();
    service.busy.add('api://a');
    await player(service, 'KESTREL');
    service.busy.add('api://b');
    const p = await page(service);
    expect(await p.create('HERON')).toMatchObject({ ok: false, reason: 'Too many requests from this address', status: 429, retryAfterS: 30 });
    service.busy.clear();
    service.open = false;
    expect(await p.create('HERON')).toMatchObject({ ok: false, reason: expect.stringMatching(/The game server is not ready/) as string, status: 503 });
    service.open = true;
    expect((await p.create('HERON')).ok).toBe(true);
  });

  it("a refusal is the server's sentence: a callsign that is not allowed, one that is taken", async () => {
    const service = new AccountService();
    const p = await page(service);
    expect(await p.create('ab')).toMatchObject({ ok: false, reason: expect.stringMatching(/3 to 14 characters/) as string, status: 400 });
    await player(service, 'KESTREL');
    expect(await p.create('kestrel')).toMatchObject({ ok: false, reason: 'That callsign is taken', status: 409 });
    expect(p.accountId).toBeNull();
  });

  it('an answer that cannot be read is a refusal, never half an account', async () => {
    const service = new AccountService();
    const endpoints = new Endpoints('shell://endpoints.json', async (url, init) => {
      const r = await service.fetch(url, init);
      return url.endsWith('/api/account') ? { ...r, json: async () => ({ accountId: 'acc-9' }) } : r;
    });
    const p = await DeviceIdentity.open({ storage: memoryStorage(), api: httpIdentityApi(endpoints), subtle });
    expect(await p.create('KESTREL')).toMatchObject({ ok: false, reason: expect.stringMatching(/Reload the page/) as string });
    expect(p.accountId).toBeNull();
  });
});

describe('the browser profile', () => {
  it('THE EPHEMERAL-PROFILE WARNING FIRES BEFORE THE FIRST SHIP: a browser that will not keep the key says so until the player was told', async () => {
    const api = httpIdentityApi(new AccountService().endpoints);
    // A browser that keeps its storage: nothing to warn of, and it was asked.
    const kept = browserStorage(true);
    const safe = await DeviceIdentity.open({ storage: kept, api, subtle });
    expect(safe.mustWarnBeforeFirstShip()).toBe(false);
    await safe.create('SAFE');
    expect(kept.asked).toBe(1);
    expect(safe.ephemeral).toBeNull();
    expect(safe.mustWarnBeforeFirstShip()).toBe(false);
    // A browser that refuses the persistence request.
    const evictable = await DeviceIdentity.open({ storage: browserStorage(false), api, subtle });
    await evictable.create('EVICT');
    expect(evictable.ephemeral).toBe('notPersistent');
    expect(evictable.mustWarnBeforeFirstShip()).toBe(true);
    evictable.acknowledgeEphemeral();
    expect(evictable.mustWarnBeforeFirstShip()).toBe(false);
    // A private window (no storage that outlives the page): the same, with its own reason.
    const memory = await DeviceIdentity.open({ storage: memoryStorage(), api, subtle });
    expect(memory.mustWarnBeforeFirstShip()).toBe(false);
    await memory.create('PRIVATE');
    expect(memory.ephemeral).toBe('memory');
    expect(memory.mustWarnBeforeFirstShip()).toBe(true);
  });

  it('two tabs of one browser profile find each other before either opens a socket', async () => {
    const api = httpIdentityApi(new AccountService().endpoints);
    const storage = browserStorage(true);
    const handlers: ((m: unknown) => void)[] = [];
    const channel = (): TabChannel => {
      let mine: ((m: unknown) => void) | null = null;
      return {
        post: (m) => {
          for (const h of handlers) if (h !== mine) h(m);
        },
        listen: (h) => {
          mine = h;
          handlers.push(h);
        },
        close: () => {
          if (mine) handlers.splice(handlers.indexOf(mine), 1);
        },
      };
    };
    const first = await DeviceIdentity.open({ storage, api, subtle, tabs: channel(), tabId: 'tab-1' });
    let told = 0;
    first.onDuplicate(() => told++);
    expect(first.duplicateTab).toBe(false);
    const second = await DeviceIdentity.open({ storage, api, subtle, tabs: channel(), tabId: 'tab-2' });
    expect(first.duplicateTab).toBe(true);
    expect(second.duplicateTab).toBe(true);
    expect(told).toBe(1);
    // A tab alone again after the other closed is not told twice; a third tab is told of the one that is left.
    second.close();
    const third = await DeviceIdentity.open({ storage, api, subtle, tabs: channel(), tabId: 'tab-3' });
    expect(third.duplicateTab).toBe(true);
    expect(told).toBe(1);
  });
});

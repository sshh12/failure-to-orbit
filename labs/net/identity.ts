/**
 * THE DEVICE IDENTITY IN A REAL BROWSER (`?mode=identity`; the lead's decision on request lead-15: the storage
 * of the device key is proven in Chrome only). `DeviceIdentity` of src/client/identity over
 * `indexedDbStorage(indexedDB, navigator.storage)`, real WebCrypto, a `BroadcastChannel` between tabs, and an
 * ACCOUNT SERVICE OF THIS PAGE in place of the API's routes (it keeps public keys and recovery codes in
 * `localStorage`, so that a reloaded page meets the service it created its account with, and verifies
 * signatures with WebCrypto as a gateway does).
 *
 * What a load does and reports: opens the identity (an account is created on the first load of a profile);
 * signs a challenge and has the service verify it; reads the stored record straight out of IndexedDB and
 * tries to export its private key; states what the browser said to the persistence request, whether the
 * warning before the first ship is due, and whether another tab of the profile holds the identity.
 */
import { base64, DeviceIdentity, indexedDbStorage, type IdentityApi, type TabChannel } from '@/client/identity';

export interface IdentityReport {
  /** True when this load created the account; false when it found it in IndexedDB. */
  created: boolean;
  accountId: string | null;
  callsign: string | null;
  /** The service verified a signature of the stored key over nonce || serverId || build. */
  signatureVerified: boolean;
  /** The private key as IndexedDB handed it back: its type, its `extractable` flag, and what `exportKey` said. */
  stored: { isCryptoKey: boolean; type: string; extractable: boolean; exportRefused: string | null } | null;
  /** `navigator.storage.persisted()` after the request, the identity's own word, and whether the warning is due. */
  persisted: boolean;
  ephemeral: string | null;
  mustWarn: boolean;
  /** Another tab of this profile holds the identity (told over the BroadcastChannel). */
  duplicate(): boolean;
  duplicateEvents(): number;
}

interface Account {
  id: string;
  callsign: string;
  key: string;
  code: string;
}

const ACCOUNTS = 'fto-net-lab-accounts';

function accounts(): Account[] {
  return JSON.parse(localStorage.getItem(ACCOUNTS) ?? '[]') as Account[];
}

function keep(list: Account[]): void {
  localStorage.setItem(ACCOUNTS, JSON.stringify(list));
}

const newCode = (): string => base64(crypto.getRandomValues(new Uint8Array(9)));

const bytesOf = (b64: string): Uint8Array<ArrayBuffer> => {
  const raw = atob(b64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
};

/** The account service of this page (what the API's routes do, in the page). */
const service: IdentityApi & { verify(accountId: string, data: Uint8Array<ArrayBuffer>, signature: Uint8Array<ArrayBuffer>): Promise<boolean> } = {
  async createAccount(callsign, publicKey) {
    const list = accounts();
    if (list.some((a) => a.callsign === callsign)) return { ok: false, reason: 'That callsign is taken' };
    const a: Account = { id: crypto.randomUUID(), callsign, key: base64(publicKey), code: newCode() };
    keep([...list, a]);
    return { ok: true, accountId: a.id, callsign, recoveryCode: a.code };
  },
  async recover(code, publicKey) {
    const list = accounts();
    const a = list.find((x) => x.code === code);
    if (!a) return { ok: false, reason: 'That recovery code is not known' };
    a.key = base64(publicKey);
    a.code = newCode();
    keep(list);
    return { ok: true, accountId: a.id, callsign: a.callsign, recoveryCode: a.code };
  },
  async renewRecoveryCode(accountId) {
    const list = accounts();
    const a = list.find((x) => x.id === accountId);
    if (!a) return { ok: false, reason: 'No such account' };
    a.code = newCode();
    keep(list);
    return { ok: true, recoveryCode: a.code };
  },
  async verify(accountId, data, signature) {
    const a = accounts().find((x) => x.id === accountId);
    if (!a) return false;
    const key = await crypto.subtle.importKey('raw', bytesOf(a.key), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    return crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, signature, data);
  },
};

export async function runIdentity(show: (text: string) => void): Promise<IdentityReport> {
  const storage = indexedDbStorage(indexedDB, navigator.storage);
  const bus = new BroadcastChannel('fto-net-lab-identity');
  const tabs: TabChannel = {
    post: (message) => bus.postMessage(message),
    listen: (handler) => (bus.onmessage = (event) => handler(event.data)),
    close: () => bus.close(),
  };
  const identity = await DeviceIdentity.open({ storage, api: service, subtle: crypto.subtle, tabs });
  let created = false;
  if (identity.accountId === null) {
    const made = await identity.create(`LAB${Math.floor(Math.random() * 1e6).toString().padStart(6, '0')}`);
    if (!made.ok) throw new Error(`the account was not created: ${made.reason}`);
    created = true;
  }
  let duplicateEvents = 0;
  identity.onDuplicate(() => duplicateEvents++);

  // A challenge as a gateway states it: nonce || utf8(serverId) || utf8(build).
  const nonce = crypto.getRandomValues(new Uint8Array(16));
  const text = new TextEncoder();
  const serverId = text.encode('lobby');
  const build = text.encode('build-lab');
  const data = new Uint8Array(nonce.length + serverId.length + build.length);
  data.set(nonce, 0);
  data.set(serverId, nonce.length);
  data.set(build, nonce.length + serverId.length);
  const signature = await identity.sign(nonce, 'lobby', 'build-lab');
  const signatureVerified = await service.verify(identity.accountId!, data, new Uint8Array(signature));

  // The record as IndexedDB hands it back.
  const record = await storage.load();
  let stored: IdentityReport['stored'] = null;
  if (record) {
    const key = record.keys.privateKey;
    let exportRefused: string | null = null;
    try {
      await crypto.subtle.exportKey('pkcs8', key);
    } catch (e) {
      exportRefused = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
    }
    stored = { isCryptoKey: key instanceof CryptoKey, type: key.type, extractable: key.extractable, exportRefused };
  }
  const persisted = await navigator.storage.persisted();
  const report: IdentityReport = {
    created,
    accountId: identity.accountId,
    callsign: identity.callsign(),
    signatureVerified,
    stored,
    persisted,
    ephemeral: identity.ephemeral,
    mustWarn: identity.mustWarnBeforeFirstShip(),
    duplicate: () => identity.duplicateTab,
    duplicateEvents: () => duplicateEvents,
  };
  show(
    `net lab: identity\n${created ? 'created' : 'found in IndexedDB'}: ${report.callsign} (${report.accountId})\n` +
      `signature verified: ${signatureVerified}\nprivate key: ${stored ? `${stored.type}, extractable ${stored.extractable}, export: ${stored.exportRefused ?? 'ALLOWED'}` : 'no record'}\n` +
      `storage persisted: ${persisted}   ephemeral: ${report.ephemeral ?? 'no'}   warn before the first ship: ${report.mustWarn}`,
  );
  return report;
}

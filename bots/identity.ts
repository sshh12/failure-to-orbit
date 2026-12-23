/**
 * Who a headless player is, from one run to the next: the key of its account in a file of its own. A page's key never
 * leaves the browser; this one has to survive the process, so it is written out, readable by its owner alone, under a
 * directory git ignores. It is never logged.
 */
import { webcrypto } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { IdentityStorage, StoredIdentity } from '@/client/identity';

const ECDSA = { name: 'ECDSA', namedCurve: 'P-256' };
const subtle = webcrypto.subtle as SubtleCrypto;

interface KeyFile {
  privateKey: JsonWebKey;
  publicKey: JsonWebKey;
  account: StoredIdentity['account'];
}

const pair = async (f: Pick<KeyFile, 'privateKey' | 'publicKey'>): Promise<CryptoKeyPair> => ({
  privateKey: await subtle.importKey('jwk', f.privateKey, ECDSA, true, ['sign']),
  publicKey: await subtle.importKey('jwk', f.publicKey, ECDSA, true, ['verify']),
});

export function fileIdentity(file: string): IdentityStorage {
  const write = async (record: StoredIdentity): Promise<void> => {
    const [privateKey, publicKey] = await Promise.all([record.keys.privateKey, record.keys.publicKey].map((k) => subtle.exportKey('jwk', k)));
    await fs.mkdir(path.dirname(file), { recursive: true });
    // (Written beside it and moved: a process that is killed leaves the old key or the new one, never half of one.)
    const next = `${file}.${process.pid}`;
    await fs.writeFile(next, JSON.stringify({ privateKey, publicKey, account: record.account } satisfies Partial<KeyFile>), { mode: 0o600 });
    await fs.rename(next, file);
  };
  return {
    async load() {
      const text = await fs.readFile(file, 'utf8').catch((e: NodeJS.ErrnoException) => {
        if (e.code === 'ENOENT') return null;
        throw e;
      });
      if (text !== null) {
        const f = JSON.parse(text) as KeyFile;
        return { keys: await pair(f), account: f.account };
      }
      // (The key a page makes for itself cannot be written to a file: the first one is made here.)
      const record: StoredIdentity = { keys: await subtle.generateKey(ECDSA, true, ['sign', 'verify']), account: null };
      await write(record);
      return record;
    },
    save: write,
    persist: () => Promise.resolve(true),
  };
}

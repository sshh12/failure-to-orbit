/**
 * WHOSE ADDRESS A LIMIT IS COUNTED ON, AND THE SLOW HASH AS A BOUNDED RESOURCE (review 1 of this package, finding
 * 4; server/address.ts, server/gate/identity.ts `SlowHashes`). The reviewer's twelve accounts, each with a
 * forwarding header of its own, are ONE address unless the socket's peer is a proxy the deployment names; and
 * forty-eight slow hashes asked at once run two at a time, eight wait, and the rest are refused.
 */
import { describe, expect, it } from 'vitest';
import { addressKey, clientAddress, requestAddress, trustedProxiesFor, trustedProxiesOf } from '../../../server/address';
import { settingsFromEnv } from '../../../server/config';
import { SlowHashes } from '../../../server/gate/identity';

describe('six players behind one edge (review 2 of this package, finding 3)', () => {
  it('A PRODUCTION PROCESS REFUSES TO START WITHOUT `TRUSTED_PROXIES`; `edge` makes every peer the edge: SIX PLAYERS BEHIND ONE EDGE ADDRESS ARE SIX ADDRESSES, each the `X-Real-IP` the edge states; `X-Forwarded-For`, whose last hop is the edge, is not read there', () => {
    // (A production process needs its operator's token too since review 2's finding 5: tests/unit/server/review2.test.ts.)
    const base = { DATABASE_URL: 'postgres://x', LOBBY_EPOCH_TICK: '112588900000', OPS_TOKEN: '0123456789abcdef' };
    expect(() => settingsFromEnv({ ...base, ENVIRONMENT: 'production' })).toThrow(/TRUSTED_PROXIES is needed in an environment that names itself "production"/);
    expect(() => settingsFromEnv({ ...base, RAILWAY_ENVIRONMENT_NAME: 'production' })).toThrow(/TRUSTED_PROXIES is needed/);
    expect(settingsFromEnv({ ...base, ENVIRONMENT: 'production', TRUSTED_PROXIES: 'edge' }).trustedProxies).toHaveLength(1);
    // (Outside production the default stays none: the socket's own peer.)
    expect(trustedProxiesFor(undefined, 'staging')).toEqual([]);
    const EDGE = '100.64.0.3';
    const req = (ip: string | undefined, xff = `203.0.113.1, ${EDGE}`) => ({ socket: { remoteAddress: EDGE }, headers: { 'x-forwarded-for': xff, ...(ip === undefined ? {} : { 'x-real-ip': ip }) } });
    const edge = trustedProxiesOf('edge');
    const players = Array.from({ length: 6 }, (_, k) => requestAddress(req(`203.0.113.${10 + k}`), edge));
    expect(players).toEqual(['203.0.113.10', '203.0.113.11', '203.0.113.12', '203.0.113.13', '203.0.113.14', '203.0.113.15']);
    // A proxy that is named by its address appends the hop it saw to `X-Forwarded-For`; `X-Real-IP` is the client's own text there.
    expect(requestAddress(req('9.9.9.9', '1.2.3.4, 203.0.113.99'), trustedProxiesOf(EDGE))).toBe('203.0.113.99');
    // No `X-Real-IP` (the edge's own probe): the peer.
    expect(requestAddress(req(undefined), edge)).toBe(EDGE);
    // WITHOUT THE SETTING (the default outside production): all six are the edge - every per-address limit binds the world.
    expect(new Set(Array.from({ length: 6 }, (_, k) => requestAddress(req(`203.0.113.${10 + k}`), [])))).toEqual(new Set([EDGE]));
    // `edge` is the whole setting or nothing: in a list it is no address.
    expect(() => trustedProxiesOf('10.0.0.1, edge')).toThrow(/"edge" is not an address or a CIDR block/);
  });
});

describe('the accounts an address may create', () => {
  it('thirty an hour by default, twenty of them at once; both are settings', () => {
    const base = { DATABASE_URL: 'postgres://x', LOBBY_EPOCH_TICK: '112588900000' };
    expect(settingsFromEnv(base)).toMatchObject({ accountsPerAddressHour: 30, accountsBurst: 20 });
    expect(settingsFromEnv({ ...base, ACCOUNTS_PER_ADDRESS_HOUR: '60', ACCOUNTS_PER_ADDRESS_BURST: '5' })).toMatchObject({ accountsPerAddressHour: 60, accountsBurst: 5 });
  });
});

describe('the address a limit is counted on', () => {
  it('BY DEFAULT NO HEADER IS BELIEVED: twelve requests of one socket with twelve headers are one address', () => {
    const none = trustedProxiesOf(undefined);
    expect(none).toEqual([]);
    const seen = new Set<string>();
    for (let i = 0; i < 12; i++) seen.add(clientAddress('203.0.113.9', `10.1.2.${i}`, none));
    expect([...seen]).toEqual(['203.0.113.9']);
    expect(clientAddress(undefined, '10.1.2.3', none)).toBe('unknown');
  });

  it('a header is believed only from a peer the setting names: an address, a block, IPv4 as the socket states it (mapped or not), IPv6', () => {
    const trusted = trustedProxiesOf('127.0.0.1, 10.20.0.0/16, fd12:3456::/32');
    expect(trusted.map((t) => t.text)).toEqual(['127.0.0.1', '10.20.0.0/16', 'fd12:3456::/32']);
    // The proxy's word is taken, from each of the three.
    expect(clientAddress('127.0.0.1', '198.51.100.7', trusted)).toBe('198.51.100.7');
    expect(clientAddress('::ffff:127.0.0.1', '198.51.100.7', trusted)).toBe('198.51.100.7');
    expect(clientAddress('10.20.31.4', '198.51.100.8', trusted)).toBe('198.51.100.8');
    expect(clientAddress('fd12:3456:9::1', '198.51.100.9', trusted)).toBe('198.51.100.9');
    // Anybody else's header is its own text: the socket's address counts.
    expect(clientAddress('10.21.0.1', '198.51.100.7', trusted)).toBe('10.21.0.1');
    expect(clientAddress('203.0.113.9', '198.51.100.7', trusted)).toBe('203.0.113.9');
    expect(clientAddress('fd12:3457::1', '198.51.100.7', trusted)).toBe('fd12:3457:0:0::/64');
    // A trusted proxy that names nobody, or names something that is no address: its own address counts.
    expect(clientAddress('127.0.0.1', undefined, trusted)).toBe('127.0.0.1');
    expect(clientAddress('127.0.0.1', 'not-an-address', trusted)).toBe('127.0.0.1');
    // Of a list, the last entry is what the proxy itself saw; what stands before it is the sender's text.
    expect(clientAddress('127.0.0.1', '1.2.3.4, 198.51.100.7', trusted)).toBe('198.51.100.7');
    expect(clientAddress('127.0.0.1', ['1.2.3.4', '198.51.100.6'], trusted)).toBe('198.51.100.6');
  });

  it('an IPv6 subscriber is its /64; an IPv4 address is itself, mapped or not; a setting that is no address is refused by name', () => {
    expect(addressKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd')).toBe('2001:db8:1:2::/64');
    expect(addressKey('2001:db8:1:2::1')).toBe(addressKey('2001:db8:1:2:ffff:ffff:ffff:ffff'));
    expect(addressKey('2001:db8:1:3::1')).not.toBe(addressKey('2001:db8:1:2::1'));
    expect(addressKey('::ffff:192.0.2.4')).toBe('192.0.2.4');
    expect(addressKey('192.0.2.4')).toBe('192.0.2.4');
    expect(addressKey('::1')).toBe('0:0:0:0::/64');
    expect(() => trustedProxiesOf('127.0.0.1, edge')).toThrow(/"edge" is not an address or a CIDR block/);
    expect(() => trustedProxiesOf('10.0.0.0/33')).toThrow(/not an address or a CIDR block/);
  });
});

describe('the slow hash as a bounded resource', () => {
  it('two run at once, eight wait their turn, and the rest are refused at once; everything that was taken is carried out, in order', async () => {
    const slow = new SlowHashes(2, 8);
    let running = 0;
    let most = 0;
    const done: number[] = [];
    const work = (i: number) => async (): Promise<number> => {
      running++;
      most = Math.max(most, running);
      await new Promise((r) => setTimeout(r, 5));
      running--;
      done.push(i);
      return i;
    };
    // Forty-eight at once (the reviewer's burst).
    const results = await Promise.all(Array.from({ length: 48 }, (_, i) => slow.run(work(i))));
    expect(most).toBe(2);
    expect(results.filter((r) => r !== null)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(results.filter((r) => r === null)).toHaveLength(38);
    expect(done).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(slow.counts).toEqual({ run: 10, waited: 8, refused: 38 });
    // Afterwards it is free again; a hash that throws gives its turn back.
    await expect(slow.run(async () => Promise.reject(new Error('no')))).rejects.toThrow('no');
    expect(await slow.run(work(99))).toBe(99);
    expect(running).toBe(0);
  });
});

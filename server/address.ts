/**
 * WHOSE ADDRESS A LIMIT IS COUNTED ON. Every per-address limit of the door (accounts an hour, recovery codes an hour,
 * the publisher's and the API's byte windows) is as good as the address it is counted on. A forwarding header is the
 * sender's own text unless the peer that hands the request over is a proxy this deployment names, so it is believed only
 * when the socket's peer is a configured trusted proxy (`TRUSTED_PROXIES`: addresses and CIDR blocks, comma-separated;
 * default none, the socket's own address), or on a platform whose edge is the only peer (`edge`). An IPv6 subscriber is
 * a /64, not one address of it.
 */
import net from 'node:net';

export interface TrustedProxy {
  /** The block's address as 16 bytes (IPv4 mapped) and how many of its leading bits count. */
  bytes: Uint8Array;
  bits: number;
  text: string;
}

function bytesOf(address: string): Uint8Array | null {
  let a = address.trim();
  if (a.startsWith('[') && a.endsWith(']')) a = a.slice(1, -1);
  const zone = a.indexOf('%');
  if (zone >= 0) a = a.slice(0, zone);
  const out = new Uint8Array(16);
  if (net.isIPv4(a)) {
    out[10] = 0xff;
    out[11] = 0xff;
    a.split('.').forEach((p, i) => (out[12 + i] = Number(p)));
    return out;
  }
  if (!net.isIPv6(a)) return null;
  // An embedded dotted quad (::ffff:1.2.3.4) is its last two groups.
  const dot = a.lastIndexOf(':');
  if (a.includes('.')) {
    const quad = a.slice(dot + 1).split('.').map(Number);
    a = `${a.slice(0, dot + 1)}${((quad[0]! << 8) | quad[1]!).toString(16)}:${((quad[2]! << 8) | quad[3]!).toString(16)}`;
  }
  const [head, tail] = a.split('::') as [string, string | undefined];
  const left = head === '' ? [] : head.split(':');
  const right = tail === undefined || tail === '' ? [] : tail.split(':');
  const groups = tail === undefined ? left : [...left, ...new Array<string>(8 - left.length - right.length).fill('0'), ...right];
  if (groups.length !== 8) return null;
  groups.forEach((g, i) => {
    const n = parseInt(g, 16);
    out[2 * i] = n >> 8;
    out[2 * i + 1] = n & 0xff;
  });
  return out;
}

const isMapped = (b: Uint8Array): boolean => b.subarray(0, 10).every((x) => x === 0) && b[10] === 0xff && b[11] === 0xff;

/**
 * THE PLATFORM'S EDGE IS THE ONLY PEER (`TRUSTED_PROXIES=edge`, Railway): nothing but the edge can open a socket to the
 * process, and the edge writes `X-Real-IP` itself, over whatever a client sent under that name. `X-Forwarded-For` is not
 * read there: behind the CDN its last hop is the platform's own.
 */
export const EDGE_ONLY = 'edge';

/** The setting's text as blocks. An entry that is no address or block is an error of the configuration: it is refused by name, never passed over. */
export function trustedProxiesOf(text: string | undefined): TrustedProxy[] {
  if ((text ?? '').trim() === EDGE_ONLY) return [{ bytes: new Uint8Array(16), bits: 0, text: EDGE_ONLY }];
  const out: TrustedProxy[] = [];
  for (const entry of (text ?? '').split(',').map((s) => s.trim()).filter((s) => s !== '')) {
    const slash = entry.indexOf('/');
    const bytes = bytesOf(slash < 0 ? entry : entry.slice(0, slash));
    const width = bytes && isMapped(bytes) ? 32 : 128;
    const bits = slash < 0 ? width : Number(entry.slice(slash + 1));
    if (!bytes || !Number.isInteger(bits) || bits < 0 || bits > width) throw new Error(`TRUSTED_PROXIES: "${entry}" is not an address or a CIDR block`);
    out.push({ bytes, bits: isMapped(bytes) ? 96 + bits : bits, text: entry });
  }
  return out;
}

function within(address: Uint8Array, block: TrustedProxy): boolean {
  for (let bit = 0; bit < block.bits; bit += 8) {
    const mask = block.bits - bit >= 8 ? 0xff : (0xff << (8 - (block.bits - bit))) & 0xff;
    if ((address[bit >> 3]! & mask) !== (block.bytes[bit >> 3]! & mask)) return false;
  }
  return true;
}

/** What a limit is counted on for an address: an IPv4 address as it is (a mapped one unmapped), an IPv6 address by its /64. */
export function addressKey(address: string): string {
  const b = bytesOf(address);
  if (!b) return address.trim().toLowerCase() || 'unknown';
  if (isMapped(b)) return `${b[12]}.${b[13]}.${b[14]}.${b[15]}`;
  const groups: string[] = [];
  for (let i = 0; i < 8; i += 2) groups.push(((b[i]! << 8) | b[i + 1]!).toString(16));
  return `${groups.join(':')}::/64`;
}

/**
 * The client's address for a request: the socket's peer, unless the peer is a trusted proxy AND it named one
 * (`forwarded`: the header's value; the last of a list, which is the hop the proxy itself saw).
 */
export function clientAddress(peer: string | undefined, forwarded: string | string[] | undefined, trusted: readonly TrustedProxy[]): string {
  const own = peer ?? 'unknown';
  if (trusted.length === 0 || forwarded === undefined) return addressKey(own);
  const peerBytes = bytesOf(own);
  if (!peerBytes || !trusted.some((t) => within(peerBytes, t))) return addressKey(own);
  const said = (Array.isArray(forwarded) ? forwarded[forwarded.length - 1] ?? '' : forwarded).split(',').map((s) => s.trim()).filter((s) => s !== '');
  const named = said[said.length - 1];
  return named !== undefined && bytesOf(named) !== null ? addressKey(named) : addressKey(own);
}

/** The one derivation of a client's address from a request (the game role's and the shell's). */
export function requestAddress(req: { socket: { remoteAddress?: string | undefined }; headers: Record<string, string | string[] | undefined> }, trusted: readonly TrustedProxy[]): string {
  return clientAddress(req.socket.remoteAddress, req.headers[trusted[0]?.text === EDGE_ONLY ? 'x-real-ip' : 'x-forwarded-for'], trusted);
}

/**
 * THE SETTING A PRODUCTION PROCESS REFUSES TO START WITHOUT (review 2's finding 3, the lead's decision of 2026-12-15): with no
 * trusted proxy every per-address limit counts the platform's edge - the sixth account of the hour and the seventeenth socket
 * in a handshake refused for EVERYONE. `named`: the environment's own name (`ENVIRONMENT`, else `RAILWAY_ENVIRONMENT_NAME`).
 */
export function trustedProxiesFor(text: string | undefined, named: string): TrustedProxy[] {
  const env = named.trim().toLowerCase();
  if ((env === 'production' || env === 'prod') && (text ?? '').trim() === '') throw new Error(`TRUSTED_PROXIES is needed in an environment that names itself "${env}": without it every per-address limit counts the platform's edge, and one client's requests spend everybody's. Set the proxies' addresses or blocks, or "${EDGE_ONLY}" where the platform's edge is the only peer (the runbook's hosting)`);
  return trustedProxiesOf(text);
}

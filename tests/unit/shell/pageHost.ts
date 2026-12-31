/** The shell role in process over a client build, with the bucket stand-in behind it: what a browser meets at the page's address. */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import type { StandIn } from '../../../deploy/local/bucketStandIn';
import { EgressMeter, type EgressOptions } from '../../../deploy/roles/egress';
import { ISOLATION } from '../../../deploy/roles/http';
import { createLogger } from '../../../deploy/roles/log';
import shellRole from '../../../deploy/roles/shell';
import type { RoleContext, RouteHandler } from '../../../deploy/roles/types';

export const hashOf = (b: Uint8Array | string): string => createHash('sha256').update(b).digest('hex').slice(0, 32);

export interface PageHost {
  url: string;
  egress: EgressMeter;
  /** The hashes `/build.json` tells the next build to go on serving packs for. */
  packsToKeep(): Promise<string[]>;
  close(): Promise<void>;
}

export interface HostOptions {
  /** A directory of the test's own. */
  dir: string;
  client: string;
  bucket: StandIn;
  boot: { hash: string; bytes: number };
  /** Name -> pack, as deploy/place-packs.json lists them. */
  packs?: Record<string, unknown>;
  env?: Record<string, string>;
  egress?: EgressOptions;
  /** The page the edge still holds under `/`, whatever this build's is. */
  atEdge?: string;
  /** Listen here (a deploy: the same address, another build). */
  port?: number;
}

export async function hostPage(o: HostOptions): Promise<PageHost> {
  const file = (name: string, value: unknown): string => {
    const at = path.join(o.dir, name);
    fs.writeFileSync(at, JSON.stringify(value));
    return at;
  };
  const handlers: RouteHandler[] = [];
  const egress = new EgressMeter(o.egress ?? { budgets: {} });
  const ctx: RoleContext = {
    name: 'shell',
    env: {
      STATIC_DIR: o.client,
      PACK_DIR: fs.mkdtempSync(path.join(o.dir, 'held-')),
      BOOT_MANIFEST: file('boot-manifest.json', o.boot),
      PLACE_PACKS: file('place-packs.json', { v: 1, packs: o.packs ?? {} }),
      PACKS_BUCKET: 'packs',
      PACKS_ENDPOINT: o.bucket.url,
      PACKS_REGION: 'us-east-1',
      PACKS_ACCESS_KEY_ID: 'k',
      PACKS_SECRET_ACCESS_KEY: 's',
      PACKS_PATH_STYLE: '1',
      MIRROR_MODE: 'ranges',
      // (Nobody answers there.)
      ENDPOINT_GATE: 'ws://127.0.0.1:49151/gate',
      ENDPOINT_API: 'http://127.0.0.1:49151',
      ENDPOINT_PUB: 'http://127.0.0.1:49151',
      ...o.env,
    },
    log: createLogger({}, () => undefined),
    egress,
    build: { buildId: 'test', nodeImageDigest: null, bundleHash: null, commit: null },
    http: { add: (h) => handlers.push(h), port: 0 },
    services: { packList: null },
  };
  const role = await shellRole.start(ctx);
  const server = http.createServer(async (req, res) => {
    try {
      if (o.atEdge !== undefined && (req.url === '/' || req.url?.startsWith('/?'))) {
        res.writeHead(200, { ...ISOLATION, 'Content-Type': 'text/html; charset=utf-8' }).end(o.atEdge);
        return;
      }
      for (const fn of handlers) if (await fn(req, res)) return;
      res.writeHead(404).end();
    } catch {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
  await new Promise<void>((r) => server.listen(o.port ?? 0, '127.0.0.1', r));
  for (let i = 0; i < 200 && !role.health().ok; i++) await new Promise((r) => setTimeout(r, 25));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    egress,
    packsToKeep: async () => (JSON.parse((await ask(`${url}/build.json`)).body.toString('utf8')) as { packs: { hash: string }[] }).packs.map((p) => p.hash),
    async close() {
      await role.drain('the test is over', 0);
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    },
  };
}

/** The bucket as it is far away: what is asked of it while it is held gets its answer when `hold` is let go. */
export async function farBucket(bucket: StandIn): Promise<{ url: string; hold(): () => void; close(): Promise<void> }> {
  let held = Promise.resolve();
  const server = http.createServer(async (req, res) => {
    await held;
    http.get({ host: '127.0.0.1', port: bucket.port, path: req.url, headers: req.headers }, (from) => from.pipe(res.writeHead(from.statusCode ?? 502, from.headers)));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    hold() {
      let letGo = (): void => undefined;
      held = new Promise((r) => (letGo = r));
      return letGo;
    },
    async close() {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    },
  };
}

/** One request with exactly these headers, and the body as it came over the wire. */
export function ask(url: string, o: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: o.method ?? 'GET', headers: o.headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(o.body);
  });
}

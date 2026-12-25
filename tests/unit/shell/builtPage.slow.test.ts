/**
 * The page as it is built and served, in a browser without WebGPU (Playwright's own headless Chromium): what of it still
 * works when a deploy or a dead line comes between it and its server.
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { startBucketStandIn, type StandIn } from '../../../deploy/local/bucketStandIn';
import { buildClientInMemory, type BuiltClient } from '../../browser/gate/builtPage';
import { ask, hashOf, hostPage, type HostOptions, type PageHost } from './pageHost';

const ROOT = path.resolve(import.meta.dirname, '..', '..', '..');
const { keepPrevious } = (await import(pathToFileURL(path.join(ROOT, 'deploy', 'build', 'keep-previous.mjs')).href)) as { keepPrevious(o: { from: string; into: string; log(line: string): void }): Promise<unknown> };

/** A graphics card that passes the gate and draws nothing. Without `?card` it is gone when the gate has passed: such a device has the menu alone. */
const CARD = (): void => {
  const adapter = {
    info: { vendor: 'test', architecture: 'test' },
    features: { has: () => true, forEach: () => undefined, size: 1 },
    limits: new Proxy({}, { get: () => 2 ** 31 }),
    requestDevice: () => Promise.resolve({ destroy: () => undefined }),
  };
  const gpu = { requestAdapter: () => Promise.resolve(adapter), getPreferredCanvasFormat: () => 'bgra8unorm' };
  Object.defineProperty(Navigator.prototype, 'gpu', { configurable: true, get: () => (document.documentElement?.dataset['gate'] === 'pass' && !location.search.includes('card') ? undefined : gpu) });
};

describe.skipIf(!fs.existsSync(chromium.executablePath()))('the built page', () => {
  let tmp: string;
  let bucket: StandIn;
  let boot: { hash: string; bytes: number };
  let browser: Browser;
  const builds = new Map<string, { dir: string; client: BuiltClient }>();
  let up: PageHost | null = null;
  let port: number | undefined;

  /** A client build on the disk, with the files of public/ that the menu reads. */
  const build = async (name: string, plugins: Parameters<typeof buildClientInMemory>[1] = []): Promise<void> => {
    // (Vitest runs as `test`, and Vite takes a build that is not for production for the dev server's page.)
    vi.stubEnv('NODE_ENV', 'production');
    const client = await buildClientInMemory(ROOT, plugins);
    vi.unstubAllEnvs();
    const dir = path.join(tmp, name);
    for (const [file, { body }] of client.files) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), body);
    }
    for (const own of ['icons', 'manifest.webmanifest', 'assets/ui']) fs.cpSync(path.join(ROOT, 'public', own), path.join(dir, own), { recursive: true });
    fs.writeFileSync(path.join(dir, '.build-complete.json'), JSON.stringify({ hash: name }));
    builds.set(name, { dir, client });
  };
  const serve = async (name: string, o: Partial<HostOptions> = {}): Promise<void> => {
    await up?.close();
    up = await hostPage({ dir: tmp, client: builds.get(name)!.dir, bucket, boot, ...(port !== undefined ? { port } : {}), ...o });
    port = Number(new URL(up.url).port);
  };
  const address = (): string => `http://127.0.0.1:${port}`;
  /** The chunk of a source file in a build. */
  const chunkOf = (name: string, source: string): string => `/${[...builds.get(name)!.client.files].find(([, f]) => f.chunk?.facadeModuleId?.replace(/\\/g, '/').endsWith(source))![0]}`;

  const visit = async (context: BrowserContext, search = ''): Promise<Page> => {
    const page = await context.newPage();
    await page.goto(`${address()}/${search}`);
    return page;
  };
  const menuIsUp = (page: Page): Promise<void> => page.locator('.sh-wordmark').waitFor({ timeout: 20_000 });
  const newContext = async (): Promise<BrowserContext> => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    await context.addInitScript(CARD);
    return context;
  };

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fto-built-'));
    fs.mkdirSync(path.join(tmp, 'packs', 'boot'), { recursive: true });
    const pack = Buffer.from('FPB1');
    boot = { hash: hashOf(pack), bytes: pack.length };
    fs.writeFileSync(path.join(tmp, 'packs', 'boot', `${boot.hash}.pack`), pack);
    bucket = await startBucketStandIn({ packsDir: path.join(tmp, 'packs'), bucket: 'packs', accessKeyId: 'k', secretAccessKey: 's' });
    await build('first');
    // Another version: every chunk has other bytes, and with them another name.
    await build('second', [{ name: 'another-version', enforce: 'post', renderChunk: (code, chunk) => (chunk.facadeModuleId?.endsWith('.html') ? null : `${code}\nglobalThis.version = 2;`) }]);
    browser = await chromium.launch();
  }, 300_000);

  afterAll(async () => {
    await browser?.close();
    await up?.close();
    await bucket?.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('OPENED BEFORE A DEPLOY IT STILL LOADS ITS LATE CHUNK after it', async () => {
    const late = chunkOf('first', '/src/app/litePicture.ts');
    expect(late).not.toBe(chunkOf('second', '/src/app/litePicture.ts'));
    const context = await newContext();
    await serve('first');
    const page = await visit(context);
    await menuIsUp(page);
    const load = (): Promise<string> => page.evaluate(`import(${JSON.stringify(late)}).then(() => 'loaded', (e) => e.message)`);
    // (What a deploy that keeps nothing does to an open page.)
    await serve('second');
    expect(await page.evaluate((url) => fetch(url).then((r) => r.status), late)).toBe(404);
    await serve('first');
    await keepPrevious({ from: up!.url, into: builds.get('second')!.dir, log: () => undefined });
    await serve('second');
    expect(await load()).toBe('loaded');
    expect(await (await fetch(`${address()}/`)).text()).toContain(chunkOf('second', '/src/app/main.ts'));
    await context.close();
  }, 120_000);

  it('A SECOND VISIT WITHOUT A NETWORK OPENS THE MENU, and the game loads when the network is back; after a deploy the same holds for the new version, until that is taken back', async () => {
    const context = await newContext();
    await serve('first');
    const first = await visit(context);
    await menuIsUp(first);
    await first.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
    expect(await first.evaluate(() => crossOriginIsolated)).toBe(true);
    await first.close();

    await up!.close();
    up = null;
    await context.setOffline(true);
    const second = await visit(context, '?app&card');
    const asked: string[] = [];
    second.on('request', (r) => asked.push(new URL(r.url()).pathname));
    await menuIsUp(second);
    await second.getByText('No connection. The game loads as soon as there is one.').waitFor();
    expect(await second.locator('#fatal.visible').count()).toBe(0);
    expect(await second.evaluate(() => crossOriginIsolated)).toBe(true);
    await second.keyboard.press('Enter');
    await second.getByText('No connection. Trying again.').first().waitFor();
    await serve('second');
    await context.setOffline(false);
    await expect.poll(() => asked, { timeout: 15_000 }).toContain(chunkOf('first', '/src/app/boot.ts'));
    await second.close();
    // (A visit that begins in the very moment a loading tab closes: Chromium then counts the old worker as busy when it has
    // nothing left to do, and lets no new one take over until it stops it. A person takes longer than that.)
    await new Promise((r) => setTimeout(r, 1500));

    // The next visit is the new version's, and its worker takes over in the menu.
    const third = await visit(context);
    await menuIsUp(third);
    expect(await third.evaluate(() => (globalThis as { version?: number }).version)).toBe(2);
    await expect.poll(() => third.evaluate(async (main) => (await (await caches.match('/index.html'))?.text())?.includes(main) || (await Promise.all((await caches.keys()).map(async (n) => (await (await (await caches.open(n)).match('/index.html'))?.text())?.includes(main)))).includes(true), chunkOf('second', '/src/app/main.ts')), { timeout: 30_000 }).toBe(true);
    await expect.poll(() => third.evaluate(async () => (await navigator.serviceWorker.getRegistration())?.waiting === null), { timeout: 40_000 }).toBe(true);
    await third.close();
    await up!.close();
    up = null;
    await context.setOffline(true);
    const fourth = await visit(context);
    await menuIsUp(fourth);
    expect(await fourth.evaluate(() => (globalThis as { version?: number }).version)).toBe(2);

    // And when the operator goes back to the version before, so does the page, though the worker of the newer one is in charge.
    await serve('first');
    await context.setOffline(false);
    await fourth.reload();
    await menuIsUp(fourth);
    expect(await fourth.evaluate(() => (globalThis as { version?: number }).version)).toBeUndefined();
    await context.close();
  }, 180_000);

  it('A PAGE TOO OLD FOR THE SERVER GIVES WAY TO THE NEW VERSION BY ITSELF, though the edge still hands out the old one', async () => {
    const facts = [...builds.get('second')!.client.files].find(([f]) => f.includes('menu-facts-'))![1];
    const { defsHash } = JSON.parse(String(facts.body)) as { defsHash: string };
    let asked = 0;
    // (The game wants other definitions than the first page that asks has, and those of the next.)
    const game = http.createServer((req, res) => {
      const status = req.url === '/status.json';
      res.writeHead(status ? 200 : 404, { 'Access-Control-Allow-Origin': '*', 'Cross-Origin-Resource-Policy': 'cross-origin', 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ build: 'newer', defsHash: status && asked++ === 0 ? 'others' : defsHash, tiles: {}, state: 'open' }));
    });
    await new Promise<void>((r) => game.listen(0, '127.0.0.1', r));
    const env = { ENDPOINT_PUB: `http://127.0.0.1:${(game.address() as { port: number }).port}` };
    const context = await newContext();
    try {
      await serve('first');
      const page = await visit(context);
      await menuIsUp(page);
      await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
      await page.close();
      const old = (await ask(`${address()}/`)).body.toString().replace(/"pub":\[[^\]]*\]/, `"pub":["${env.ENDPOINT_PUB}"]`);
      await serve('second', { env, atEdge: old });
      const again = await visit(context);
      const version = (): Promise<unknown> => again.evaluate(() => (globalThis as { version?: number }).version).catch(() => null);
      await expect.poll(version, { timeout: 30_000 }).toBe(2);
      await again.reload();
      await menuIsUp(again);
      expect(await version()).toBe(2);
    } finally {
      await context.close();
      game.close();
    }
  }, 120_000);
});

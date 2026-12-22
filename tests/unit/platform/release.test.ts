/** What tells the operator that a release is out, or is not (deploy/railway/, tools/dev/smoke.ts); nothing here contacts Railway. */
import { spawn } from 'node:child_process';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { repoRoot } from '../../../tools/sim/realWorld';

const load = <T>(file: string): Promise<T> => import(pathToFileURL(path.join(repoRoot, 'deploy', 'railway', file)).href) as Promise<T>;

describe('a deploy', () => {
  type Deployment = { id: string; status: string };
  /** The wait's end when Railway lists `answers` one after the other. */
  const wait = async (answers: (Deployment[] | Error)[], limitMs = 60_000): Promise<string> => {
    const { untilRunning } = await load<{ untilRunning(o: { service: string; latest: () => Deployment[]; before: string[]; everyMs: number; limitMs: number }): Promise<string> }>('provision.mjs');
    let k = 0;
    const latest = (): Deployment[] => {
      const a = answers[Math.min(k++, answers.length - 1)]!;
      if (a instanceof Error) throw a;
      return a;
    };
    return untilRunning({ service: 'game', before: ['old'], latest, everyMs: 1, limitMs });
  };
  const old = { id: 'old', status: 'SUCCESS' };

  it('ends when the new deployment runs, not while the old one does', async () => {
    expect(await wait([[old], [{ id: 'new', status: 'BUILDING' }, old], new Error('502'), [{ id: 'new', status: 'DEPLOYING' }, old], [{ id: 'new', status: 'SUCCESS' }, old]])).toBe('new');
  });

  it('fails when the new one does not build, is never healthy or falls over, and names its log', async () => {
    for (const status of ['FAILED', 'CRASHED']) await expect(wait([[old], [{ id: 'new', status }, old]])).rejects.toThrow(new RegExp(`DOES NOT RUN \\(${status}\\).*railway logs .*new`));
    await expect(wait([[{ id: 'new', status: 'BUILDING' }, old]], 20)).rejects.toThrow(/BUILDING after/);
  });
});

describe('the smoke test', () => {
  /** What it prints of a page and a game that say these versions. */
  const smoke = async (page: { buildId: string; commit: string }, game: { build: string }): Promise<{ code: number | null; said: string }> => {
    const server = http.createServer((req, res) => {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const url = req.url!;
      const json = (body: unknown): void => void res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
      if (url === '/') res.writeHead(200, { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' }).end('<script src="/assets/main-abc.js">');
      else if (url.startsWith('/assets/')) res.writeHead(200, { 'Content-Type': 'text/javascript' }).end();
      else if (url === '/version.json') json({ ...page, bootLoaded: true, bootStale: [] });
      else if (url === '/endpoints.json') json({ v: 1, build: 'client', gate: [base.replace('http', 'ws')], api: [base], pub: [base], bootPack: { url: '/boot', hash: 'h', bytes: 4 } });
      else if (url === '/boot') res.writeHead(206).end('FPB1');
      else if (url === '/status.json') json({ state: 'open', build: game.build, defsHash: 'd', online: 0, softCap: 20, tiles: {} });
      else if (url === '/readyz') json({});
      else res.writeHead(404).end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const child = spawn(process.execPath, ['--import', 'tsx', 'tools/dev/smoke.ts', `http://127.0.0.1:${(server.address() as AddressInfo).port}`, '--read-only', '--commit=this-release', '--wait=1'], { cwd: repoRoot });
    let said = '';
    for (const s of [child.stdout, child.stderr]) s.on('data', (d: Buffer) => (said += d.toString()));
    const code = await new Promise<number | null>((r) => child.once('close', r));
    server.close();
    return { code, said };
  };

  it('fails on a page of another commit than the one released, and on a game of another build than the page', async () => {
    const [stale, mixed, whole] = await Promise.all([
      smoke({ buildId: 'b-old', commit: 'last-week' }, { build: 'b-old' }),
      smoke({ buildId: 'b-new', commit: 'this-release' }, { build: 'b-old' }),
      smoke({ buildId: 'b-new', commit: 'this-release' }, { build: 'b-new' }),
    ]);
    expect(stale).toMatchObject({ code: 1, said: expect.stringContaining('FAIL  the page of commit this-release (last: commit last-week') as string });
    expect(mixed).toMatchObject({ code: 1, said: expect.stringMatching(/FAIL {2}the game at .* with the page's build b-new \(last: open, build b-old\)/) as string });
    expect(whole.said).toContain('the game serves: build b-new');
  }, 30_000);
});

it('the cost report never mixes two billing periods: usage starts at nothing in each', async () => {
  type Reading = { at: string; workspace: { period: { start: string } }; game: { usage: number } };
  const { readingsOf } = await load<{ readingsOf(rows: Reading[], from?: string, to?: string): { a: Reading; b: Reading } }>('usage.mjs');
  const [november, december] = ['2026-11-02T00:00:00+00:00', '2026-12-02T00:00:00+00:00'];
  const reading = (at: string, start: string, usage: number): Reading => ({ at, workspace: { period: { start } }, game: { usage } });
  const rows = [reading('2026-11-12T00:00:00.000Z', november, 1), reading('2026-11-30T00:00:00.000Z', november, 9), reading('2026-12-12T00:00:00.000Z', december, 5)];
  expect(readingsOf(rows)).toMatchObject({ a: { at: '2026-12-02T00:00:00.000Z', game: { usage: 0 } }, b: { game: { usage: 5 } } });
  expect(readingsOf([...rows, reading('2026-12-22T00:00:00.000Z', december, 12)])).toMatchObject({ a: { game: { usage: 5 } }, b: { game: { usage: 12 } } });
  expect(readingsOf(rows, undefined, '2026-11-30T12')).toMatchObject({ a: { game: { usage: 1 } }, b: { game: { usage: 9 } } });
  expect(() => readingsOf(rows, '2026-11-12')).toThrow(/different billing periods/);
});

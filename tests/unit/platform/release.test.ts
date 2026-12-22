/** What tells the operator that a release is out, or is not (deploy/railway/, tools/dev/smoke.ts); nothing here contacts Railway. */
import { spawn } from 'node:child_process';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { healthDocument } from '../../../deploy/fault';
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
  type Release = { buildId: string; commit: string | null };
  /** What it prints of a page and a game of these releases (no page: the game is asked alone), when `asked` is the release. */
  const smoke = async (page: Release | null, game: Release, asked: string[] = ['--commit=this-release']): Promise<{ code: number | null; said: string }> => {
    const server = http.createServer((req, res) => {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const url = req.url!;
      const json = (body: unknown): void => void res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
      if (url === '/') res.writeHead(200, { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' }).end('<script src="/assets/main-abc.js">');
      else if (url.startsWith('/assets/')) res.writeHead(200, { 'Content-Type': 'text/javascript' }).end();
      else if (url === '/version.json') json({ ...page, bootLoaded: true, bootStale: [] });
      else if (url === '/endpoints.json') json({ v: 1, build: 'client', gate: [base.replace('http', 'ws')], api: [base], pub: [base], bootPack: { url: '/boot', hash: 'h', bytes: 4 } });
      else if (url === '/boot') res.writeHead(206).end('FPB1');
      else if (url === '/status.json') json({ state: 'open', build: game.buildId, defsHash: 'd', online: 0, softCap: 20, tiles: {} });
      else if (url === '/readyz') {
        const { status, body } = healthDocument([{ name: 'game', health: () => ({ ok: true }) }], game, 'ready');
        res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
      } else res.writeHead(404).end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const child = spawn(process.execPath, ['--import', 'tsx', 'tools/dev/smoke.ts', page ? base : `--game=${base}`, '--read-only', '--wait=1', ...asked], { cwd: repoRoot });
    let said = '';
    for (const s of [child.stdout, child.stderr]) s.on('data', (d: Buffer) => (said += d.toString()));
    const code = await new Promise<number | null>((r) => child.once('close', r));
    server.close();
    return { code, said };
  };
  const wanted = { buildId: 'b-new', commit: 'this-release' };
  const failed = (of: string, last: string): object => ({ code: 1, said: expect.stringMatching(new RegExp(`FAIL {2}the ${of} of commit this-release.*\\(last: .*${last}`)) as string });

  it('fails unless the page and the game are both of the released commit, also when the release changed no line of the server', async () => {
    const [page, game, program, whole] = await Promise.all([
      smoke({ buildId: 'b-old', commit: 'last-week' }, { buildId: 'b-old', commit: 'last-week' }),
      // (A release of new tiles: the program that serves them is the same.)
      smoke(wanted, { buildId: 'b-new', commit: 'last-week' }),
      smoke(wanted, { buildId: 'b-old', commit: 'this-release' }),
      smoke(wanted, wanted),
    ]);
    expect(page).toMatchObject(failed('page', 'commit last-week'));
    expect(game).toMatchObject(failed('game at .*', 'commit last-week'));
    expect(program).toMatchObject(failed('game at .*', 'build b-old'));
    expect(whole.said).toContain('the game serves: commit this-release, build b-new');
  }, 60_000);

  it('holds a game that is asked alone to the commit too; only the local stack, which knows none, passes when none is named', async () => {
    const local = { buildId: 'host-1', commit: null };
    const [old, right, unnamed, named] = await Promise.all([smoke(null, { buildId: 'b-new', commit: 'last-week' }), smoke(null, wanted), smoke(null, local, []), smoke(null, local)]);
    expect(old).toMatchObject(failed('game at .*', 'commit last-week'));
    expect(right).toMatchObject({ code: 0, said: expect.stringContaining('PASSED') as string });
    expect(unnamed).toMatchObject({ code: 0, said: expect.stringContaining('PASSED') as string });
    expect(named).toMatchObject(failed('game at .*', 'commit unknown'));
  }, 60_000);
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

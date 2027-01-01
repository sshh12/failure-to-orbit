/**
 * The door of the performance test on a running server, and its table in a real Postgres: what strangers may not put in, what a
 * run's key allows, what the operator's command reads back, and how many stay.
 */
import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { PerfReports } from '../../../server/pub/perfReports';
import { repoRoot } from '../../../tools/sim/realWorld';
import { perfReport } from '../../support/perfReport';
import { endpoints, scratchLobby, stackState } from './stack';

const api = (): string => endpoints().api[0]!;
const stamp = Date.now().toString(36);
const mine = (k: number, more: Parameters<typeof perfReport>[1] = {}) => perfReport(k, { id: `n${stamp}${String(k).padStart(4, '0')}`, ...more });
const post = async (body: string, url = '/api/perf', headers: Record<string, string> = {}): Promise<number> => (await fetch(`${api()}${url}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body })).status;
/** The operator's command as the operator starts it. */
const command = async (...args: string[]): Promise<string> =>
  (await promisify(execFile)(process.execPath, [path.join(repoRoot, 'node_modules/tsx/dist/cli.mjs'), 'tools/dev/perf-reports.ts', api(), ...args], { cwd: repoRoot, env: { ...process.env, OPS_TOKEN: stackState().control!.token } })).stdout;

describe('the door of the performance test', () => {
  it('takes the reports of a run with its key, as many as it was made for; the command reads them back in groups', async () => {
    const batch = `net-${stamp}`;
    const link = new URL((await command(`--run=${batch}`, '--reports=2', '--hours=1', '--page=https://page.test')).split('\n')[0]!);
    expect(link.origin).toBe('https://page.test');
    const run = link.searchParams.get('key')!;
    const other = { ...perfReport(1).device, vendor: 'arm', architecture: 'valhall' };
    expect(await post(JSON.stringify(mine(1, { batch, run })))).toBe(201);
    expect(await post(JSON.stringify(mine(1, { batch, run }))), 'the same report again').toBe(409);
    expect(await post(JSON.stringify(mine(2, { batch, run, device: other })))).toBe(201);
    expect(await post(JSON.stringify(mine(3, { batch, run }))), 'one more than the run was made for').toBe(403);
    expect(await post(JSON.stringify(mine(4, { batch: 'another', run }))), 'the key of another batch').toBe(403);
    const text = await command(`--batch=${batch}`);
    expect(text).toContain('2 reports of 2 devices, 1 commits');
    expect(text).toContain('arm valhall, Windows, Chrome 143');
    expect(text).toContain('core.gbuffer');
    expect(text, 'the key is not kept').not.toContain(run);
  });

  it('refuses what is no report, what is too long, and the operator\'s page to strangers', async () => {
    expect(await post('{"v":1')).toBe(400);
    expect(await post(JSON.stringify({ ...mine(5), callsign: 'x' }))).toBe(400);
    expect(await post(JSON.stringify(mine(6, { said: ["'); drop table perf_report; --\u0000"] })))).toBe(400);
    expect(await post(JSON.stringify(mine(7)).padEnd(70_000, ' ')).catch(() => 413), 'longer than 64 kB').toBe(413);
    const ops = await fetch(`${api()}/ops/perf`);
    expect(ops.status).toBeGreaterThanOrEqual(400);
    expect(await post(JSON.stringify({ batch: 'x', reports: 1, hours: 1 }), '/ops/perf')).toBeGreaterThanOrEqual(400);
  });

  it('turns an address away that goes on sending', async () => {
    const answers: number[] = [];
    for (let i = 0; i < 14; i++) answers.push(await post(JSON.stringify(mine(100 + i))));
    expect(answers.at(-1)).toBe(429);
  });
});

describe('what is kept', () => {
  it('is the newest five hundred of strangers and, apart from them, those of a run', async () => {
    const lobby = await scratchLobby('perf');
    try {
      const perf = new PerfReports({ write: (fn) => lobby.db.use('lease', fn), read: (fn) => lobby.db.use('reader', fn), secret: 'a secret', commit: 'abc' });
      const run = perf.makeRun('round', 5, 1, Date.now());
      if (!run.ok) throw new Error(run.reason);
      expect(await perf.take(mine(0, { batch: 'round', run: run.run }), 'a', Date.now())).toMatchObject({ ok: true });
      for (let k = 1; k <= 510; k++) expect(await perf.take(mine(k), `address ${k}`, Date.now())).toMatchObject({ ok: true });
      const ids: string[] = [];
      for (let next: number | null = null, first = true; first || next !== null; first = false) {
        const page = await perf.list(null, next);
        ids.push(...page.reports.map((r) => (r.report as { id: string }).id));
        ({ next } = page);
      }
      expect(ids).toHaveLength(501);
      expect(ids).toContain(mine(0).id);
      expect(ids).toContain(mine(510).id);
      expect(ids).not.toContain(mine(10).id);
    } finally {
      await lobby.dispose();
    }
  }, 120_000);
});

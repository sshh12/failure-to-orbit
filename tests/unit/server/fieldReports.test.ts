/** What a device reports of itself (`POST /api/field`), as far as the route: what is taken, from whom, and how much. */
import { describe, expect, it } from 'vitest';
import { Api, mostBytes, type ApiRequest } from '../../../server/api/api';
import { FieldReports } from '../../../server/api/fieldReports';
import { settingsFromEnv } from '../../../server/config';
import type { Accounts } from '../../../server/gate/identity';

const SETTINGS = settingsFromEnv({ DATABASE_URL: 'postgres://x', LOBBY_EPOCH_TICK: '0' }).api;

function rig(fault: string | null = null) {
  const kept: unknown[][] = [];
  const c = {
    query: async (text: string, values: unknown[]) => {
      if (fault !== null) throw Object.assign(new Error('refused'), { code: fault });
      if (text.startsWith('insert into field_report')) kept.push(values);
      return { rows: [{ id: String(kept.length) }] };
    },
  };
  let now = Date.UTC(2026, 11, 3, 14);
  const api = new Api({ settings: SETTINGS, now: () => now, accounts: {} as Accounts, field: new FieldReports((fn) => fn(c as never)), open: () => true, lobbies: async () => null, liveSession: () => false, sent: () => undefined });
  const send = async (body: unknown, over: Partial<ApiRequest> = {}) => {
    const r = (await api.handle({ method: 'POST', path: '/api/field', body, authorization: null, address: '10.0.0.1', ...over }))!;
    return { status: r.status, ...(JSON.parse(Buffer.from(r.body).toString()) as { id?: string; error?: string }) };
  };
  return { kept, send, later: (ms: number) => void (now += ms) };
}

const REPORT = { kind: 'probe', code: 'round-7', body: { gpu: 'apple', ms: [1, 2.5] } };

describe('a report of a device', () => {
  it('is kept as it was sent and has a number to find it by; nothing of who sent it is kept', async () => {
    const { kept, send } = rig();
    expect(await send(REPORT)).toEqual({ status: 201, id: '1' });
    expect(await send({ kind: 'fault', body: {} })).toEqual({ status: 201, id: '2' });
    expect(kept.map(([kind, code, body]) => [kind, code, JSON.parse(body as string) as unknown])).toEqual([['probe', 'round-7', REPORT.body], ['fault', null, {}]]);
    expect(JSON.stringify(kept)).not.toContain('10.0.0.1');
  });

  it('is refused when it is none, too long or cannot be stored, in words, and nothing is kept', async () => {
    const { kept, send } = rig();
    // (What the reader of the route finds too long arrives as no body at all.)
    expect(mostBytes('/api/field')).toBe(6144);
    for (const body of [undefined, 'text', {}, { kind: 'probe' }, { kind: 'Probe Of Mine', body: {} }, { kind: 'probe', body: [] }, { kind: 'probe', body: null }, { kind: 'probe', code: 7, body: {} }, { kind: 'probe', code: 'x'.repeat(65), body: {} }]) {
      const r = await send(body);
      expect([r.status, typeof r.error], JSON.stringify(body)).toEqual([400, 'string']);
    }
    expect(kept).toEqual([]);
    expect(await rig('22P05').send(REPORT)).toMatchObject({ status: 400 });
    // A database that is away is no fault of the report's.
    await expect(rig('57P01').send(REPORT)).rejects.toThrow('refused');
  });

  it('comes twenty times an hour from one address; others are heard meanwhile', async () => {
    const { send, later } = rig();
    const answers: number[] = [];
    for (let k = 0; k < 25; k++) answers.push((await send(REPORT)).status);
    expect(answers).toEqual([...Array<number>(20).fill(201), ...Array<number>(5).fill(429)]);
    expect((await send(REPORT, { address: '10.0.0.2' })).status).toBe(201);
    later(3_600_000);
    expect((await send(REPORT)).status).toBe(201);
  });
});

/**
 * The lobby's schema at a start (server/db/schema.ts `openSchema`), on a client that answers for a database without
 * running one: an empty database is given the whole schema in one transaction, one of these tables is left as it is, one of
 * older tables is brought here step by step in one transaction, and one there is no way from is refused with the way out and
 * nothing changed. The statements themselves run on a real Postgres in tests/net/server/store.test.ts.
 */
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { FLIGHT_VERSION, openSchema, TABLES_VERSION } from '../../../server/db/schema';

/** A client of a database that holds `tables` and, in the table `meta`, `meta`; `sent` is what it was asked, in order. */
function database(tables: string[], meta: Record<string, string> = {}, failAt: RegExp | null = null): { c: pg.Client; sent: string[] } {
  const sent: string[] = [];
  const query = (text: string): Promise<{ rows: unknown[] }> => {
    sent.push(text);
    if (failAt?.test(text)) return Promise.reject(new Error('disk full'));
    if (text.includes('from pg_tables')) return Promise.resolve({ rows: tables.map((name) => ({ name })) });
    if (text.startsWith('select key, value')) return Promise.resolve({ rows: Object.entries(meta).map(([key, value]) => ({ key, value })) });
    return Promise.resolve({ rows: [] });
  };
  return { c: { query } as unknown as pg.Client, sent };
}
const changes = (sent: string[]): string[] => sent.filter((q) => /^\s*(create|drop|alter|insert|delete|update|truncate)/i.test(q) && !q.startsWith('create extension'));
const TODAY = { tables: String(TABLES_VERSION), flight: FLIGHT_VERSION };

describe('the schema of a lobby at a start', () => {
  it('an empty database is given the schema in one transaction that records the versions', async () => {
    const { c, sent } = database([]);
    expect(await openSchema(c, 'lobby')).toEqual({ schema: 'lobby', tables: TABLES_VERSION, flight: FLIGHT_VERSION, leftBy: FLIGHT_VERSION, created: true });
    const made = changes(sent);
    expect(made[0]).toBe('create schema if not exists lobby');
    expect(made.at(-1)).toMatch(/^insert into meta .*'tables'.*'flight'/);
    expect(sent.indexOf('begin')).toBeLessThan(sent.indexOf(made[0]!));
    expect(sent.lastIndexOf('commit')).toBeGreaterThan(sent.indexOf(made.at(-1)!));
  });

  it('a failure on the way leaves nothing behind', async () => {
    const { c, sent } = database([], {}, /create table vessel /);
    await expect(openSchema(c, 'lobby')).rejects.toThrow(/the lobby lobby could not be made: disk full/);
    expect(sent.at(-1)).toBe('rollback');
    expect(sent).not.toContain('commit');
  });

  it('a lobby of these versions is opened as it is', async () => {
    const { c, sent } = database(['account', 'meta'], TODAY);
    expect(await openSchema(c, 'lobby')).toMatchObject({ created: false, leftBy: FLIGHT_VERSION });
    expect(changes(sent)).toEqual([]);
    expect(sent.at(-1)).toBe('set search_path to lobby, public');
  });

  it('a lobby another build flew in is opened: no table changes, and the start hears what version its flights are', async () => {
    const { c, sent } = database(['account', 'meta'], { ...TODAY, flight: '1.1' });
    expect(await openSchema(c, 'lobby')).toMatchObject({ created: false, flight: FLIGHT_VERSION, leftBy: '1.1' });
    expect(changes(sent).filter((q) => !q.startsWith('insert into meta'))).toEqual([]);
  });

  it('older tables are brought here step by step in one transaction, or not at all', async () => {
    const steps = { [TABLES_VERSION - 2]: ['alter table a'], [TABLES_VERSION - 1]: ['alter table b', 'alter table c'] };
    const older = { ...TODAY, tables: String(TABLES_VERSION - 2) };
    const { c, sent } = database(['meta'], older);
    expect(await openSchema(c, 'lobby', steps)).toMatchObject({ tables: TABLES_VERSION, created: false });
    expect(changes(sent).slice(0, -1)).toEqual(['alter table a', 'alter table b', 'alter table c']);
    expect(sent.filter((q) => q === 'begin' || q === 'commit')).toEqual(['begin', 'commit']);

    const failing = database(['meta'], older, /alter table c/);
    await expect(openSchema(failing.c, 'lobby', steps)).rejects.toThrow(`could not be brought from tables ${TABLES_VERSION - 2} to ${TABLES_VERSION}: disk full`);
    expect(failing.sent.at(-1)).toBe('rollback');
  });

  it('tables there is no way from, or of no version, are refused with the way to wipe them, and nothing is changed', async () => {
    const later = { [TABLES_VERSION - 1]: ['alter table b'] };
    for (const [tables, meta, said] of [
      [['account', 'meta'], { tables: String(TABLES_VERSION - 2) }, `tables of version ${TABLES_VERSION - 2}`],
      [['account', 'meta'], { tables: String(TABLES_VERSION + 1) }, `tables of version ${TABLES_VERSION + 1}`],
      [['account', 'schema_version'], {}, 'tables without a version'],
    ] as const) {
      const { c, sent } = database([...tables], meta);
      await expect(openSchema(c, 'lobby', later)).rejects.toThrow(`the lobby lobby has ${said} and this build reads version ${TABLES_VERSION}: wipe it (the operator's job \`wipe\` with WIPE=lobby`);
      expect(changes(sent)).toEqual([]);
    }
  });
});

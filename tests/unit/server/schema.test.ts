/**
 * The lobby's schema at a start (server/db/schema.ts `openSchema`), on a client that answers for a database without
 * running one: an empty database is given the whole schema in one transaction, one of this version is left as it is, and
 * one of another version is refused with the way out and nothing changed. The statements themselves run on a real
 * Postgres in tests/net/server/store.test.ts.
 */
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { openSchema, SCHEMA_VERSION } from '../../../server/db/schema';

/** A client of a database that holds `tables` (and the version `version`); `sent` is what it was asked, in order. */
function database(tables: string[], version: number | null, failAt: RegExp | null = null): { c: pg.Client; sent: string[] } {
  const sent: string[] = [];
  const query = (text: string): Promise<{ rows: unknown[] }> => {
    sent.push(text);
    if (failAt?.test(text)) return Promise.reject(new Error('disk full'));
    if (text.includes('from pg_tables')) return Promise.resolve({ rows: tables.map((name) => ({ name })) });
    if (text.startsWith('select version')) return Promise.resolve({ rows: version === null ? [] : [{ version }] });
    return Promise.resolve({ rows: [] });
  };
  return { c: { query } as unknown as pg.Client, sent };
}
const changes = (sent: string[]): string[] => sent.filter((q) => /^\s*(create|drop|alter|insert|delete|update|truncate)/i.test(q) && !q.startsWith('create extension'));

describe('the schema of a lobby at a start', () => {
  it('an empty database is given the schema in one transaction that records the version', async () => {
    const { c, sent } = database([], null);
    expect(await openSchema(c, 'lobby')).toEqual({ schema: 'lobby', version: SCHEMA_VERSION, created: true });
    const made = changes(sent);
    expect(made[0]).toBe('create schema if not exists lobby');
    expect(made.at(-1)).toBe('insert into schema_version (version) values ($1)');
    expect(sent.indexOf('begin')).toBeLessThan(sent.indexOf(made[0]!));
    expect(sent.at(-1)).toBe('commit');
  });

  it('a failure on the way leaves nothing behind', async () => {
    const { c, sent } = database([], null, /create table vessel /);
    await expect(openSchema(c, 'lobby')).rejects.toThrow(/the lobby lobby could not be made: disk full/);
    expect(sent.at(-1)).toBe('rollback');
    expect(sent).not.toContain('commit');
  });

  it('a lobby of this version is opened as it is', async () => {
    const { c, sent } = database(['account', 'schema_version'], SCHEMA_VERSION);
    expect(await openSchema(c, 'lobby')).toEqual({ schema: 'lobby', version: SCHEMA_VERSION, created: false });
    expect(changes(sent)).toEqual([]);
    expect(sent.at(-1)).toBe('set search_path to lobby, public');
  });

  it('a lobby of another version, or of none, is refused with the way to wipe it, and nothing is changed', async () => {
    for (const [tables, version, said] of [
      [['account', 'schema_version'], SCHEMA_VERSION - 1, `schema version ${SCHEMA_VERSION - 1}`],
      [['account', 'schema_version'], SCHEMA_VERSION + 1, `schema version ${SCHEMA_VERSION + 1}`],
      [['account', 'schema_migration'], null, 'a schema without a version'],
    ] as const) {
      const { c, sent } = database([...tables], version);
      await expect(openSchema(c, 'lobby')).rejects.toThrow(`the lobby lobby is of ${said} and this build reads version ${SCHEMA_VERSION} only: wipe it (the operator's job \`wipe\` with WIPE=lobby`);
      expect(changes(sent)).toEqual([]);
    }
  });
});

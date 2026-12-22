/**
 * What a Postgres cluster is (major, encoding, locale), and whether it is one like production's. Encoding and locale are
 * fixed when a cluster is made, so one made otherwise is refused, not mended.
 */
import type pg from 'pg';

export interface ClusterFacts {
  serverVersionNum: number;
  serverEncoding: string;
  localeProvider: string;
  locale: string | null;
}

/** Major, encoding and locale provider of the database a client is connected to. */
export async function clusterFacts(c: pg.Client | pg.PoolClient): Promise<ClusterFacts> {
  const r = await c.query<{ v: string; enc: string; prov: string; loc: string | null }>(
    `select current_setting('server_version_num') as v, current_setting('server_encoding') as enc,
            d.datlocprovider as prov, coalesce(d.datlocale, d.datcollate) as loc
       from pg_database d where d.datname = current_database()`,
  );
  const row = r.rows[0]!;
  const prov = row.prov === 'b' ? 'builtin' : row.prov === 'i' ? 'icu' : row.prov === 'c' ? 'libc' : row.prov;
  return { serverVersionNum: Number(row.v), serverEncoding: row.enc, localeProvider: prov, locale: row.loc };
}

/** Production's cluster: UTF8, the built-in locale provider and the C.UTF-8 locale (all three checked). */
export function productionLocale(f: ClusterFacts): boolean {
  return f.serverEncoding === 'UTF8' && f.localeProvider === 'builtin' && f.locale === 'C.UTF-8';
}

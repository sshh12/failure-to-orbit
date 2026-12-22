/**
 * Two operator jobs on the lobby's schema, run once inside the private network (`provision.mjs ops <role>`):
 *
 *   wipe      drops the lobby: every account, ship and clock. The next start of the game makes an empty one. Asks for the
 *             schema's name in WIPE, so that a variable left behind wipes nothing else.
 *   restore   puts a copy of the dumps bucket back (RESTORE_KEY, else the newest), whole or not at all, into a database
 *             that holds no lobby: wipe first. Flights that were in progress when the copy was made go on from there.
 *
 * Both take the directory's own lock first and refuse while a game process holds it.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import { lobbySchemaOf } from '../../server/config';
import { dumpPlan } from '../../server/db/dump';
import { Lease } from '../../server/db/lease';
import { Db } from '../../server/db/pool';
import { bucketFromEnv, s3For, type BucketConfig } from '../packs/bucket';
import { listDumps } from './dump';
import type { RoleContext, RoleModule } from './types';

type Env = RoleContext['env'];
type Log = RoleContext['log'];

/** The schema's jobs hold the directory's lock while they run; 3: a game process has it. */
async function withLobby(env: Env, log: Log, job: (db: Db, schema: string) => Promise<number>): Promise<number> {
  if (!env.DATABASE_URL) throw new Error('DATABASE_URL is needed');
  const db = new Db({ url: env.DATABASE_URL, schema: lobbySchemaOf(env), appName: 'lobby-job' });
  try {
    const lease = new Lease({ db, name: 'directory', holder: 'lobby-job', onLost: () => undefined });
    if (await lease.tryLock()) return await job(db, db.schema);
    log.error('lobby-in-use', { schema: db.schema, what: 'a game process holds this lobby: stop it first (railway down --service game)' });
    return 3;
  } finally {
    await db.close();
  }
}

export function wipeLobby(env: Env, log: Log): Promise<number> {
  return withLobby(env, log, async (db, schema) => {
    if (env.WIPE !== schema) {
      log.error('wipe-refused', { schema, what: `WIPE must be "${schema}"` });
      return 2;
    }
    // (The name is a checked identifier: server/db/schema.ts.)
    await db.use('writer', (c) => c.query(`drop schema if exists ${schema} cascade`));
    log.info('lobby-wiped', { schema });
    return 0;
  });
}

export function restoreLobby(env: Env, log: Log, bucket: BucketConfig): Promise<number> {
  return withLobby(env, log, async (db, schema) => {
    const there = await db.use('reader', (c) => c.query('select 1 from pg_namespace where nspname = $1', [schema]));
    if (there.rowCount) {
      log.error('restore-refused', { schema, what: 'the database holds a lobby: wipe it first' });
      return 2;
    }
    const client = s3For(bucket);
    const key = env.RESTORE_KEY || (await listDumps(client, bucket)).sort((a, b) => b.at - a.at)[0]?.key;
    if (!key) {
      log.error('restore-refused', { what: 'the bucket holds no copy' });
      return 2;
    }
    const file = path.join(os.tmpdir(), `fto-restore-${process.pid}.dump`);
    try {
      const got = await client.send(new GetObjectCommand({ Bucket: bucket.bucket, Key: key }));
      await pipeline(got.Body as Readable, fs.createWriteStream(file));
      // (A copy of one schema holds no extension: in a new database the type of the callsigns must be there before it.)
      await db.use('writer', (c) => c.query('create extension if not exists citext'));
      const bin = path.join(path.dirname(env.PG_DUMP ?? ''), 'pg_restore');
      const r = spawnSync(bin, dumpPlan(schema).pgRestoreArgs(file, env.DATABASE_URL!), { encoding: 'utf8' });
      if (r.status !== 0) {
        log.error('pg-restore-failed', { key, code: r.status, stderr: (r.error?.message ?? r.stderr).slice(0, 2000) });
        return 4;
      }
      log.info('lobby-restored', { schema, key, bytes: fs.statSync(file).size });
      return 0;
    } finally {
      fs.rmSync(file, { force: true });
    }
  });
}

const job = (run: (ctx: RoleContext) => Promise<number>): RoleModule => ({
  kind: 'job',
  start: (ctx) => Promise.resolve({ done: run(ctx), health: () => ({ ok: true }), drain: async () => undefined }),
});

export const wipe = job((ctx) => wipeLobby(ctx.env, ctx.log));
export const restore = job((ctx) => {
  const bucket = bucketFromEnv('DUMPS', ctx.env);
  if (!bucket) throw new Error('restore: the DUMPS_* bucket variables are needed');
  return restoreLobby(ctx.env, ctx.log, bucket);
});

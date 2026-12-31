/**
 * WHAT DEVICES SAY OF THEMSELVES (`POST /api/field`): a fault, a measured picture, how a start went. Anybody may send one,
 * with or without an account, and no address or name is kept with it. The newest are kept and the rest let go, so what
 * strangers send never grows; each address sends a few an hour, so one of them does not push out everybody else's.
 */
import type pg from 'pg';
import { AddressCount } from '../pub/budget';

const KEPT = 500;
const PER_ADDRESS_HOUR = 20;
/** What a report is about, and the short code by which reports of one kind are told apart (a fault's, a round of tests'). */
const KIND = /^[a-z][a-z0-9-]{0,31}$/;
const CODE = /^[\w.:-]{1,64}$/;

export type FieldAnswer = { ok: true; id: string } | { ok: false; status: number; reason: string; retryAfterS?: number };

export class FieldReports {
  private readonly senders = new AddressCount(PER_ADDRESS_HOUR, 3_600_000);

  constructor(
    /** A write transaction of the directory. */
    private readonly write: (fn: (c: pg.Client) => Promise<void>) => Promise<void>,
  ) {}

  /** `report`: `{ kind, code?, body }`, its length bounded by the route's reader. */
  async take(report: Record<string, unknown>, address: string, now: number): Promise<FieldAnswer> {
    const { kind, code = null, body } = report;
    if (typeof kind !== 'string' || !KIND.test(kind) || !(code === null || (typeof code === 'string' && CODE.test(code))) || typeof body !== 'object' || body === null || Array.isArray(body))
      return { ok: false, status: 400, reason: 'A report is { kind, code, body }: a short word, a short code or none, and an object' };
    const wait = this.senders.take(address, now);
    if (wait !== null) return { ok: false, status: 429, reason: 'Too many reports came from this address in the last hour', retryAfterS: wait };
    let id = '';
    try {
      await this.write(async (c) => {
        id = (await c.query<{ id: string }>('insert into field_report (kind, code, body) values ($1, $2, $3::jsonb) returning id', [kind, code, JSON.stringify(body)])).rows[0]!.id;
        await c.query('delete from field_report where id <= (select id from field_report order by id desc offset $1 limit 1)', [KEPT]);
      });
    } catch (e) {
      // (JSON says more than jsonb holds: a zero byte, half a character.)
      if (/^22/.test((e as { code?: string }).code ?? '')) return { ok: false, status: 400, reason: 'The report holds text that cannot be stored' };
      throw e;
    }
    return { ok: true, id };
  }
}

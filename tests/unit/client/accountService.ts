/** The server's own account routes (`Api` over `Accounts`) in process, on tables in memory that answer the statements they send; reached through the page's endpoint reader with two API candidates. */
import { Endpoints, type HttpFetch, type HttpResponse } from '@/client/endpoints';
import { Api, type ApiResponse } from '../../../server/api/api';
import { FieldReports } from '../../../server/api/fieldReports';
import { Accounts } from '../../../server/gate/identity';

type Row = Record<string, unknown>;
const same = (a: unknown, b: unknown): boolean => Buffer.compare(a as Buffer, b as Buffer) === 0;

class Tables {
  account: { id: string; callsign: string; renamed_ms: number | null }[] = [];
  credential: { account_id: string; public_key: Buffer }[] = [];
  recovery: { account_id: string; code_hash: string }[] = [];
  /** `expires` in ms; -Infinity: spent. */
  device_ticket: { hash: Buffer; account_id: string; expires: number }[] = [];

  query = async (text: string, v: unknown[] = []): Promise<{ rows: Row[]; rowCount: number }> => {
    const out = (rows: Row[] = []): { rows: Row[]; rowCount: number } => ({ rows, rowCount: rows.length });
    const free = (callsign: unknown, id: unknown): void => {
      if (this.account.some((a) => a.id !== id && a.callsign.toLowerCase() === String(callsign).toLowerCase())) throw Object.assign(new Error('duplicate key value'), { code: '23505' });
    };
    if (text.startsWith('insert into account')) {
      free(v[1], v[0]);
      this.account.push({ id: v[0] as string, callsign: v[1] as string, renamed_ms: null });
    } else if (text.startsWith('insert into credential')) {
      const held = this.credential.some((c) => c.account_id === v[0] && same(c.public_key, v[1]));
      if (!text.includes('where not exists') || !held) this.credential.push({ account_id: v[0] as string, public_key: v[1] as Buffer });
    } else if (text.startsWith('insert into device_ticket')) {
      this.device_ticket.push({ hash: v[0] as Buffer, account_id: v[1] as string, expires: v[2] as number });
    } else if (text.startsWith('update device_ticket set expires = to_timestamp')) {
      const kept = this.device_ticket.filter((t) => same(t.hash, v[0]) && t.account_id === v[1] && t.expires > -Infinity);
      for (const t of kept) t.expires = v[2] as number;
      return out(kept);
    } else if (text.startsWith("update device_ticket set expires = '-infinity'")) {
      const live = this.device_ticket.filter((t) => same(t.hash, v[0]) && t.expires > (v[1] as number));
      for (const t of live) t.expires = -Infinity;
      return out(live);
    } else if (text.startsWith('delete from device_ticket')) {
      const kept = this.device_ticket.filter((t) => t.account_id === v[0]).sort((a, b) => b.expires - a.expires).slice(0, v[1] as number);
      this.device_ticket = this.device_ticket.filter((t) => t.account_id !== v[0] || kept.includes(t));
    } else if (text.startsWith('select a.id, a.callsign, case when t.expires')) {
      return out(
        this.device_ticket
          .filter((t) => same(t.hash, v[0]))
          .map((t) => ({ ...this.account.find((a) => a.id === t.account_id)!, state: t.expires === -Infinity ? 'spent' : t.expires > (v[2] as number) ? 'live' : 'lapsed', bound: this.credential.some((c) => c.account_id === t.account_id && same(c.public_key, v[1])) })),
      );
    } else if (text.startsWith('insert into recovery')) {
      this.recovery = [...this.recovery.filter((r) => r.account_id !== v[0]), { account_id: v[0] as string, code_hash: v[1] as string }];
    } else if (text.startsWith('select a.callsign, k.public_key')) {
      return out(this.credential.filter((c) => c.account_id === v[0]).map((c) => ({ callsign: this.account.find((a) => a.id === v[0])!.callsign, public_key: c.public_key })));
    } else if (text.startsWith('select a.id from account')) {
      return out(this.account.filter((a) => a.callsign === v[0] && this.credential.some((c) => c.account_id === a.id && same(c.public_key, v[1]))));
    } else if (text.startsWith('select a.id, a.callsign from recovery')) {
      return out(this.recovery.filter((r) => r.code_hash === v[0]).map((r) => this.account.find((a) => a.id === r.account_id)!));
    } else if (text.startsWith('select extract(epoch from renamed_at)')) {
      return out(this.account.filter((a) => a.id === v[0]));
    } else if (text.startsWith('update account set callsign')) {
      free(v[1], v[0]);
      Object.assign(this.account.find((a) => a.id === v[0])!, { callsign: v[1], renamed_ms: v[2] });
    } else if (text.startsWith('delete from account')) {
      this.account = this.account.filter((a) => a.id !== v[0]);
      this.credential = this.credential.filter((c) => c.account_id !== v[0]);
      this.recovery = this.recovery.filter((r) => r.account_id !== v[0]);
      this.device_ticket = this.device_ticket.filter((t) => t.account_id !== v[0]);
    } else throw new Error(`no such statement here: ${text}`);
    return out();
  };
}

function answerOf(r: Pick<ApiResponse, 'status' | 'headers' | 'body'>): HttpResponse {
  return { status: r.status, headers: { get: (name) => Object.entries(r.headers).find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1] ?? null }, json: async () => JSON.parse(Buffer.from(r.body).toString()) as unknown, arrayBuffer: async () => new Uint8Array(r.body).buffer };
}
const plain = (status: number, body: unknown, headers: Record<string, string> = {}): HttpResponse => answerOf({ status, headers, body: Buffer.from(JSON.stringify(body)) });

export class AccountService {
  readonly tables = new Tables();
  readonly accounts: Accounts;
  readonly api: Api;
  /** The addresses of the requests as the network saw them. */
  readonly asked: string[] = [];
  /** Where the requests come from. */
  address = '198.51.100.7';
  now = 1_900_000_000_000;
  /** False: this server is not the one that writes (a restart). */
  open = true;
  /** API candidates whose address had too many requests. */
  readonly busy = new Set<string>();
  /** The server acts on the next request of this path and its answer never arrives; the other candidate is out of reach then. */
  loseAnswerOf: string | null = null;
  private outOfReach: string | null = null;
  readonly fetch: HttpFetch;
  readonly endpoints: Endpoints;

  constructor() {
    const client = this.tables as never;
    this.accounts = new Accounts({ use: async (_connection: string, fn: (c: never) => unknown) => fn(client) } as never, (fn) => fn(client), {
      createBurst: 20,
      createPerAddressHour: 30,
      recoverPerAddressHour: 10,
      renameDays: 30,
      slowHashesAtOnce: 2,
      slowHashesWaiting: 8,
    });
    this.api = new Api({
      settings: { bytesPerDay: 1e9, perAddressBytesPerDay: 2e6, sessionBytesPerDay: 1e9, perAccountBytesPerDay: 2e6, tokenRequestsPerS: 2, tokenBurst: 10 },
      now: () => this.now,
      accounts: this.accounts,
      field: new FieldReports((fn) => fn(client)),
      open: () => this.open,
      lobbies: async () => null,
      liveSession: () => false,
      sent: () => undefined,
    });
    this.fetch = async (url, init) => {
      this.asked.push(url);
      if (url === 'shell://endpoints.json') return plain(200, { v: 1, build: 'b1', gate: ['gate://a'], api: ['api://a', 'api://b'], pub: ['pub://a'], bootPack: { url: 'pack://boot', hash: 'h', bytes: 1 } });
      const [, base, path] = /^(api:\/\/[a-z])(\/.*)$/.exec(url)!;
      if (this.busy.has(base!)) return plain(429, { error: 'Too many requests from this address', retryAfterS: 30 }, { 'Retry-After': '30' });
      if (this.outOfReach === path) {
        this.outOfReach = null;
        throw new TypeError('Failed to fetch');
      }
      const answer = await this.api.handle({ method: init?.method ?? 'GET', path: path!, body: typeof init?.body === 'string' ? JSON.parse(init.body) : null, authorization: null, address: this.address });
      if (this.loseAnswerOf === path) {
        [this.outOfReach, this.loseAnswerOf] = [path!, null];
        throw new TypeError('Failed to fetch');
      }
      return answerOf(answer!);
    };
    this.endpoints = new Endpoints('shell://endpoints.json', this.fetch);
  }
}

/**
 * WHAT AN OPERATOR READS: no alert is routed anywhere (the user's decision), so
 * every number an alert would watch is shown WITH ITS THRESHOLD: the stage triggers the game itself can
 * measure, each egress budget with today's use, the game's own cost lines at list prices, and a plain
 * statement of the lines it cannot see. Pure functions over what the role collected: `/ops.json` carries the
 * values, `/ops` the same as text a human reads, `/metrics` the Prometheus text.
 */
import type { CostLines } from './usage';

export interface Trigger {
  name: string;
  /** Null: not measured yet (nothing asked, nothing sampled). */
  value: number | null;
  threshold: number;
  unit: string;
  /** The value is at or past its threshold: what an alert would have said. */
  met: boolean;
  /** What the threshold stands for, and what a human does when it is met (16.2). */
  what: string;
}

export interface BudgetLine {
  route: string;
  usedBytes: number;
  budgetBytes: number;
  refused: number;
  /** Days of the last seven on which it was spent. */
  spentDaysInWeek: number;
  whenSpent: string;
}

export interface TriggerInput {
  mainThreadUtilisation: number | null;
  shardBusy: number | null;
  online: number;
  admissionCap: number | null;
  refusedFull: number;
  publisherStretchedS: number;
  publisherReaders: number;
  passive: number | null;
  objectCap: number | null;
  pressureStart: number | null;
  databaseBytes: number | null;
  cost: CostLines;
  budgets: BudgetLine[];
}

const trigger = (name: string, value: number | null, threshold: number, unit: string, what: string): Trigger => ({ name, value, threshold, unit, met: value !== null && value >= threshold, what });

/** The stage triggers of 16.2 and the thresholds of 27 that this process can measure itself. */
export function triggersOf(i: TriggerInput): Trigger[] {
  const out: Trigger[] = [
    trigger('main_thread_utilisation', i.mainThreadUtilisation, 0.5, 'share of a core, last minute', 'Stage 2 (16.2): the gateway and the directory share this thread; at or above half of it at peak the roles are split.'),
    trigger('shard_busy', i.shardBusy, 0.5, 'share of its time, last second', 'The isolate\'s passes take half of its time (29.2): admission holds new flights; the worker count or the replica limits are raised (16.2, limits).'),
    trigger('players_against_cap', i.admissionCap === null ? null : i.online / i.admissionCap, 1, 'share of the admission cap', `The admission cap is reached (${i.online} of ${i.admissionCap ?? 'no cap'}; ${i.refusedFull} refused since the start): on several days, the limits of game and the cap are raised, which the lead tells the user first (16.2).`),
    trigger('publisher_stretched_s', i.publisherStretchedS, 600, 's', `The publisher has been above its request budget for this long (about ${Math.round(i.publisherReaders)} readers): past ten minutes, pub becomes its own service behind the CDN (16.2).`),
    trigger('passive_fill', i.passive !== null && i.objectCap ? i.passive / i.objectCap : null, i.pressureStart ?? 1, 'share of the lobby\'s object cap', 'From here what was left behind goes: debris, wrecks, crafts nobody owns, and vehicles whose owners were not seen until their date. At or above it after an hour, what is left belongs to people seen lately and nothing removes it: raise expiry.lobbyObjectCap or lower the quotas.'),
    trigger('database_bytes', i.databaseBytes, 4e9, 'bytes', 'Stage 1 (16.2): the volume above 4 GB. This is the database\'s own size, a LOWER BOUND of the volume\'s use (the WAL and the volume itself are not visible from here).'),
    trigger('projected_usd_plus_fee', i.cost.coveredHours > 0 ? i.cost.projected.total + 5 : null, 50, 'dollars a month', 'U + $5 for THE LINES OF THIS SERVICE ONLY, projected to 730 hours at the mean of the hours measured this month (29.2). The ceilings are about $30 with nobody connected and about $50 at 5 players, judged on the whole of U: Postgres, the shell and the volume are not in this number.'),
  ];
  for (const b of i.budgets) {
    out.push(trigger(`egress_${b.route}_today`, b.usedBytes / b.budgetBytes, 1, 'share of the day\'s budget', `${b.whenSpent} Spent on ${b.spentDaysInWeek} day(s) of the last seven${b.route === 'documents' ? ' (two: pub behind the CDN, 16.2)' : ''}.`));
  }
  return out;
}

/** One sample of the Prometheus text exposition: gauges and counters by name, labels where a family has them. */
export function metricsText(families: { name: string; help: string; type: 'gauge' | 'counter'; samples: { labels?: Record<string, string>; value: number | null }[] }[]): string {
  const lines: string[] = [];
  const esc = (s: string): string => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
  for (const f of families) {
    const samples = f.samples.filter((s) => s.value !== null && Number.isFinite(s.value));
    if (samples.length === 0) continue;
    lines.push(`# HELP ${f.name} ${f.help.replace(/\n/g, ' ')}`, `# TYPE ${f.name} ${f.type}`);
    for (const s of samples) {
      const labels = s.labels && Object.keys(s.labels).length > 0 ? `{${Object.entries(s.labels).map(([k, v]) => `${k}="${esc(v)}"`).join(',')}}` : '';
      lines.push(`${f.name}${labels} ${s.value}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

const usd = (n: number): string => `$${n.toFixed(2)}`;
const num = (n: number | null): string => (n === null ? 'not measured' : Math.abs(n) >= 1000 ? Math.round(n).toLocaleString('en-US') : n.toPrecision(3));

/** The operator's page as text: the cost lines, the budgets, the triggers and what cannot be seen from here. */
export function opsText(o: { role: string; build: string; state: string; at: string; idle: readonly string[]; memorySource: string; cost: CostLines; triggers: Trigger[]; budgets: BudgetLine[]; cannotSee: readonly string[]; workspace: { at: string; reading: unknown } | null; held: { why: string; attempts: number; error: string | null; forS: number } | null; setAside: { now: readonly { table: string; key: string; error: string; vessels: readonly string[]; back: readonly string[] }[]; kept: number | null } }): string {
  const c = o.cost;
  const lines = [
    `${o.role} ${o.build}: ${o.state} at ${o.at}`,
    '',
    ...o.idle,
    '',
    ...(o.held ? [`EVERY FLIGHT IS HELD FOR THE DATABASE for ${Math.round(o.held.forS)} s: ${o.held.why} (attempt ${o.held.attempts})`, `  the database says: ${o.held.error ?? 'nothing yet'}`, ''] : []),
    ...(o.held || (o.setAside.kept === 0 && o.setAside.now.length === 0) ? [] : [`ROWS SET ASIDE: ${o.setAside.kept ?? 'the database does not say how many'} kept, ${o.setAside.now.length} at this start`, ...o.setAside.now.slice(0, 20).map((r) => `  ${r.table} ${r.key}, ships gone ${r.vessels.join(' ') || 'none'}, put back ${r.back.join(' ') || 'none'}: ${r.error}`), '']),
    `THE GAME'S OWN COST LINES (list prices; this service only; memory is ${o.memorySource === 'cgroup' ? 'the cgroup\'s memory.current, as billed' : 'the resident set of a host process, NOT a billed number'})`,
    `  month to date    memory ${usd(c.memory)}  CPU ${usd(c.cpu)}  egress ${usd(c.egress)}  total ${usd(c.total)}  over ${c.coveredHours.toFixed(1)} h measured`,
    `  projected, 730 h memory ${usd(c.projected.memory)}  CPU ${usd(c.projected.cpu)}  egress ${usd(c.projected.egress)}  total ${usd(c.projected.total)}  (mean ${c.meanGb.toFixed(3)} GB, ${c.meanVcpu.toFixed(4)} vCPU, ${c.egressGbPerDay.toFixed(3)} GB of egress a day)`,
    '',
    'THE EGRESS BUDGETS (per UTC day)',
    ...o.budgets.map((b) => `  ${b.route.padEnd(10)} ${num(b.usedBytes)} of ${num(b.budgetBytes)} bytes  refused today ${b.refused}  spent on ${b.spentDaysInWeek} of the last 7 days`),
    '  sockets    past SOCKET_BYTES_PER_DAY, or an account past its share, pilots are slowed and not refused (`sockets-slowed` in the log)',
    '',
    'THE TRIGGERS THE GAME CAN MEASURE (value / threshold)',
    ...o.triggers.map((t) => `  ${t.met ? 'MET ' : '    '}${t.name.padEnd(28)} ${num(t.value)} / ${num(t.threshold)} ${t.unit}\n        ${t.what}`),
    '',
    'WHAT THIS PAGE CANNOT SEE (it comes from Railway: node deploy/railway/usage.mjs)',
    ...o.cannotSee.map((s) => `  - ${s}`),
    '',
    o.workspace ? `THE WORKSPACE READING POSTED ${o.workspace.at}\n${JSON.stringify(o.workspace.reading, null, 1)}` : 'NO WORKSPACE READING HAS BEEN POSTED (POST /ops/workspace) since this process started',
  ];
  return `${lines.join('\n')}\n`;
}

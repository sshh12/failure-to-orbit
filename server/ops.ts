/**
 * WHAT AN OPERATOR READS: no alert is routed anywhere (the user's decision), so
 * every number an alert would watch is shown WITH ITS THRESHOLD: the stage triggers the game itself can
 * measure, each egress budget with today's use, the game's own cost lines at list prices, and a plain
 * statement of the lines it cannot see. Pure functions over what the role collected: `/ops.json` carries the
 * values, `/ops` the same as text a human reads, `/metrics` the Prometheus text.
 */
import type { LoadLimits } from './gate/admission';
import type { Line } from './ledger';
import type { ShardMetrics, UnderWay } from './link/messages';
import type { UniverseFigures } from './shard/figures';
import { costOf, type CostLines, type MonthUsage, type Prices, type Split } from './usage';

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
  passP95Ms: number | null;
  load: LoadLimits;
  memory: { held: number; limit: number } | null;
  isolateHeap: { used: number; limit: number } | null;
  asleepBytes: number | null;
  aloneS: number | null;
  forcedRests: number;
  groundWaits: ShardMetrics['ground']['waits'] | null;
  goals: ShardMetrics['goals'] | null;
  setAside: number | null;
  usdPerHourWithout: number | null;
}

/** Documents of one kind in the store. */
export interface DocumentLine {
  kind: string;
  count: number;
  bytes: number;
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
    trigger('usd_per_hour_without_people', i.usdPerHourWithout, 0.007, 'dollars an hour, this month', 'What an hour costs with nobody connected, asleep and awake together. The days below say in which of the two it ran.'),
    trigger('pass_p95_ms', i.passP95Ms, i.load.passMs, 'ms, last ten seconds', 'One pass in twenty takes this long: nobody new is let in until it is less.'),
    trigger('memory_held', i.memory === null ? null : i.memory.held / i.memory.limit, i.load.memoryShare, 'share of the container\'s limit', 'Nobody new is let in until it is less; past the limit the platform ends the process.'),
    trigger('isolate_heap', i.isolateHeap === null ? null : i.isolateHeap.used / i.isolateHeap.limit, 0.7, 'share of its limit', 'The rows and islands of the shard: past its limit the isolate ends. Raise ISOLATE_HEAP_MB, or look which kind of object below has grown.'),
    trigger('asleep_memory_bytes', i.asleepBytes, 200e6, 'bytes', 'A server that sleeps holds more than its own code and the door: look at what its last sleep left behind.'),
    trigger('awake_without_people_s', i.aloneS, 1200, 's', 'Awake for nobody: the line "without people" above says what holds it.'),
    trigger('forced_rests', i.forcedRests, 1, 'since the start', 'Something would not come to rest with nobody there: the line above names it, with the part that moved.'),
    trigger('ground_held_ms', i.groundWaits?.longestMs ?? null, 100, 'ms, the longest', `Flights stood for ground that was not in ${i.groundWaits?.waits ?? 0} times, ${Math.round(i.groundWaits?.ms ?? 0)} ms together: pilots saw a stop. The log names them (\`terrain-wait\`).`),
    trigger('goal_faults', i.goals?.faults ?? null, 1, 'since the shard began', 'A goal broke: the log has where (`goal-fault`), and /ops/goal/<id> what became of it.'),
    trigger('goals_mute', i.goals?.mute ?? null, 1, 'goals', 'They have not flown for an hour and do not say why: a fault.'),
    trigger('goal_turn_wait_s', i.goals === null ? null : i.goals.longestTurnMs / 1000, 3600, 's, the longest', 'A goal waits this long for its turn: the passes have no room for more of them, or its owner has five under way.'),
    trigger('rows_set_aside', i.setAside, 1, 'rows', 'Something stored could not be read and was taken out of the universe: it is kept whole in the table set_aside.'),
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

/** What `opsText` is told of the door and of a deploy that waits. */
export interface DoorView {
  online: number;
  watching: number;
  cap: number | null;
  /** Why nobody new is let in, whatever the cap. */
  shut: string | null;
  waiting: number;
  refused: number;
  perAddress: number;
}
export type LeavingView = { wanted: string; forS: number; atMostS: number; underWay: readonly UnderWay[] | null } | null;

/** The operator's page as text: the cost lines, the budgets, the triggers and what cannot be seen from here. */
export function opsText(o: { role: string; build: string; state: string; at: string; idle: readonly string[]; memorySource: string; cost: CostLines; triggers: Trigger[]; budgets: BudgetLine[]; cannotSee: readonly string[]; workspace: { at: string; reading: unknown } | null; held: { why: string; attempts: number; error: string | null; forS: number } | null; setAside: { now: readonly { table: string; key: string; error: string; vessels: readonly string[]; back: readonly string[] }[]; kept: number | null }; leaving: LeavingView; door: DoorView; dayLines: readonly string[]; universeLines: readonly string[] }): string {
  const c = o.cost;
  const lines = [
    `${o.role} ${o.build}: ${o.state} at ${o.at}`,
    '',
    ...o.idle,
    '',
    ...(o.leaving === null ? [] : [`IT LEAVES when nothing is under way, in ${Math.max(0, o.leaving.atMostS - o.leaving.forS)} s at the latest: the new server flies version ${o.leaving.wanted} and cannot take these up`, ...(o.leaving.underWay ?? []).map((v) => `  ${v.name} (${v.vesselId}): ${v.why}`), '']),
    `WHO IS IN: ${o.door.online} of at most ${o.door.cap ?? 'any number'}, ${o.door.watching} look on, ${o.door.waiting} wait, ${o.door.refused} were refused since the start; ${o.door.perAddress} from one address`,
    ...(o.door.shut === null ? [] : [`  NOBODY NEW IS LET IN (ALARM): ${o.door.shut}`]),
    '',
    ...(o.held ? [`EVERY FLIGHT IS HELD FOR THE DATABASE for ${Math.round(o.held.forS)} s: ${o.held.why} (attempt ${o.held.attempts})`, `  the database says: ${o.held.error ?? 'nothing yet'}`, ''] : []),
    ...(o.held || (o.setAside.kept === 0 && o.setAside.now.length === 0) ? [] : [`ROWS SET ASIDE: ${o.setAside.kept ?? 'the database does not say how many'} kept, ${o.setAside.now.length} at this start`, ...o.setAside.now.slice(0, 20).map((r) => `  ${r.table} ${r.key}, ships gone ${r.vessels.join(' ') || 'none'}, put back ${r.back.join(' ') || 'none'}: ${r.error}`), '']),
    `THE GAME'S OWN COST LINES (list prices; this service only; memory is ${o.memorySource === 'cgroup' ? 'the cgroup\'s memory.current, as billed' : 'the resident set of a host process, NOT a billed number'})`,
    `  month to date    memory ${usd(c.memory)}  CPU ${usd(c.cpu)}  egress ${usd(c.egress)}  total ${usd(c.total)}  over ${c.coveredHours.toFixed(1)} h measured`,
    `  projected, 730 h memory ${usd(c.projected.memory)}  CPU ${usd(c.projected.cpu)}  egress ${usd(c.projected.egress)}  total ${usd(c.projected.total)}  (mean ${c.meanGb.toFixed(3)} GB, ${c.meanVcpu.toFixed(4)} vCPU, ${c.egressGbPerDay.toFixed(3)} GB of egress a day)`,
    '',
    ...o.dayLines,
    '',
    ...o.universeLines,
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

/** Why a day cost what it did: whom it ran for, hours and dollars. */
export function dayLines(days: readonly { day: string; usage: Split }[], month: Split, hour: { people: number | null; without: number | null }, prices: Prices): string[] {
  const cell = (m: MonthUsage): string => `${(m.seconds / 3600).toFixed(1).padStart(6)} h $${costOf(m, prices).total.toFixed(4)}`;
  const line = (name: string, u: Split): string => {
    const c = costOf(u.all, prices);
    return `  ${name.padEnd(12)}${cell(u.people)}  ${cell(u.alone)}  ${cell(u.asleep)}   ${c.meanGb.toFixed(2)} GB ${c.meanVcpu.toFixed(3)} vCPU ${(Object.values(u.all.egressBytes).reduce((a, b) => a + b, 0) / 1e9).toFixed(2).padStart(6)} GB sent  $${c.total.toFixed(3)}${u.untold.seconds >= 60 ? `  (${(u.untold.seconds / 3600).toFixed(1)} h not told apart)` : ''}`;
  };
  const each = (usd: number | null): string => (usd === null ? 'not measured' : `$${usd.toFixed(4)}`);
  return [
    'WHAT EACH DAY RAN FOR (UTC, this service)',
    '              with people     awake for nobody  asleep           means, bytes and total',
    ...days.map((d) => line(d.day, d.usage)),
    line('this month', month),
    `  an hour with people costs ${each(hour.people)}, one without ${each(hour.without)}`,
  ];
}

const listed = (counts: Readonly<Record<string, number>>): string => Object.entries(counts).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, n]) => `${k} ${n}`).join(', ') || 'nothing';

/** What the universe holds and what was done in it. */
export function universeLines(o: { figures: UniverseFigures | null; asleep: boolean; metrics: ShardMetrics | null; documents: readonly DocumentLine[] | null; failed: readonly Line[]; today: Readonly<Record<string, number>>; yesterday: Readonly<Record<string, number>> }): string[] {
  const { figures: f, metrics: m } = o;
  const out = [`DONE TODAY (since midnight UTC, or the start)  ${listed(o.today)}`, `  yesterday        ${listed(o.yesterday)}`, ''];
  if (m) {
    const { goals, ground, terrain } = m;
    out.push(`GOALS: ${goals.flying} fly (${goals.most} may at once), ${goals.waiting} wait, ${goals.held} are held; /ops/goal/<id> tells of one`);
    if (terrain) out.push(`GROUND: ${num(terrain.bytes)} of ${num(terrain.budget)} bytes held, up to ${num(terrain.ceiling)} for landings (${num(terrain.booked)} promised); refused ${ground.sitesRefused}, waiting ${ground.waiting}`);
  }
  if (o.failed.length > 0) out.push('  the last that failed:', ...o.failed.map((l) => `    ${l.at} ${String(l.fields.goal)} (${String(l.fields.craft)}): ${String(l.fields.reason)}`));
  if (f) {
    out.push(
      `THE UNIVERSE${o.asleep ? ' (as it lay down)' : ''}: ${f.rows} rows, ${f.tombstones} of them what became of others`,
      ...f.objects.map((x) => `  ${x.cls.padEnd(12)} ${String(x.count).padStart(6)}${x.claimable > 0 ? `, ${x.claimable} of them anybody's` : ''}`),
      `PADS: ${f.pads.free} free, ${f.pads.used.length} in use${f.pads.withdrawn.length > 0 ? `, withdrawn ${f.pads.withdrawn.join(' ')}` : ''}; ${f.queue.length} launches wait`,
      ...f.pads.used.map((p) => `  ${p.pad.padEnd(28)} ${p.phase.padEnd(9)} ${p.holder ?? 'the site'}${p.vessel === null ? '' : `, ${p.vessel}`}, ends in ${p.endsInS} s`),
      ...f.queue.slice(0, 20).map((q) => `  waits: ${q.who} at ${q.site} with ${q.vehicle}, number ${q.position}, about ${q.etaS} s`),
      ...(f.ahead.length > 0 ? ['NOT HOME YET', ...f.ahead.slice(0, 20).map((c) => `  ${c.clock}: ${c.vessels} vessels, ${c.aheadS} s ahead`)] : []),
    );
  }
  if (o.documents) out.push('DOCUMENTS IN THE STORE', ...o.documents.map((d) => `  ${d.kind.padEnd(18)} ${String(d.count).padStart(6)}  ${num(d.bytes)} bytes`));
  return out;
}

/** One goal, for whoever asks why it did not arrive. */
export function goalText(o: { id: string; record: unknown; lines: readonly Line[]; ship: { id: string; row: unknown } | null }): string {
  return `${[
    `GOAL ${o.id}`,
    '',
    `ITS LAST LINES (${o.lines.length}, since this process started; the log has them all)`,
    ...o.lines.map(({ at, event, fields: { goal: _goal, owner: _owner, ...said } }) => `  ${at} ${event.padEnd(12)} ${Object.entries(said).filter(([, v]) => v !== null).map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`).join('; ')}`),
    '',
    o.record === null ? 'IT IS NOT STORED ANY MORE' : `ITS RECORD\n${JSON.stringify(o.record, null, 1)}`,
    '',
    o.ship === null ? 'NO VESSEL HAS ITS CRAFT' : `ITS SHIP, ${o.ship.id}\n${JSON.stringify(o.ship.row, null, 1)}`,
  ].join('\n')}\n`;
}

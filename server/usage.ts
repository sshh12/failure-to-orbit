/**
 * THE COST NUMBERS: what this process can measure of its own bill.
 *
 *   memory   as billed: the container's cgroup `memory.current` (page cache included) where a cgroup exists,
 *            else the process's resident set (a host process: said beside the number), in GB-seconds
 *   CPU      user and system time of every thread of the process, in vCPU-seconds
 *   egress   bytes per route (`sockets`, `documents`, `api`)
 *
 * accumulated PER HOUR AND SERVICE and written to `usage_hour` in the normal batch (`./db/store.ts`), as the
 * hour's totals (a batch written twice changes nothing), and read back at a start: the month to date survives a
 * rollout or a crash. From the hours of the month, at list prices, the month to date and its projection to 730
 * hours: `U` of the one formula of 29.2, for THIS service alone. OF EACH HOUR IT IS KEPT TOO WHAT RAN WHILE SOMEBODY WAS
 * CONNECTED, WHAT WHILE THE UNIVERSE WAS AWAKE FOR NOBODY AND WHAT WHILE IT SLEPT (`Ran`), in rows of their own
 * (`<service>/people`, `<service>/alone`, `<service>/asleep`). So a day that cost more says why. What the process cannot
 * see (Postgres, the shell, the dump job, the volume, the buckets, the workspace's other project) is not in it and is
 * named by `CANNOT_SEE`.
 */
import fs from 'node:fs';

export interface UsageRow {
  /** The hour's start, ms since the Unix epoch (UTC). */
  hourMs: number;
  service: string;
  /** Seconds of the hour the samples cover (an hour the process was down for half of covers 1,800). */
  seconds: number;
  gbSeconds: number;
  vcpuSeconds: number;
  egress: Record<string, number>;
}

export interface Prices {
  vcpuMonth: number;
  gbMonth: number;
  egressGb: number;
  monthHours: number;
}

/** Whom the process ran for: somebody was connected; nobody was and the universe was awake; it slept, or was only waiting. */
const RAN = ['people', 'alone', 'asleep'] as const;
export type Ran = (typeof RAN)[number];

export interface UsageDeps {
  service: string;
  /** What it runs for from now on. Whoever changes it takes a sample first. Absent: it is not told apart. */
  ran?: () => Ran;
  /** Wall clock, ms. */
  now: () => number;
  memory: () => { bytes: number; source: 'cgroup' | 'rss' };
  /** CPU seconds of the process since it started (user + system, every thread). */
  cpuSeconds: () => number;
  /** Bytes sent per route since the process started. */
  egress: () => Record<string, number>;
}

/** What Railway bills as memory: the cgroup's `memory.current` where the process is in one (cgroup v2), else its resident set. */
export function billedMemory(): { bytes: number; source: 'cgroup' | 'rss' } {
  try {
    const n = Number(fs.readFileSync('/sys/fs/cgroup/memory.current', 'utf8').trim());
    if (Number.isFinite(n) && n > 0) return { bytes: n, source: 'cgroup' };
  } catch {
    // (No cgroup v2 here: a host process. The resident set is what it has, and /ops says which number it shows.)
  }
  return { bytes: process.memoryUsage().rss, source: 'rss' };
}

/** The memory of the container it could not give back at once (without the file pages nobody has used lately), and its limit, bytes; null where there is none. */
export function heldMemory(): { held: number; limit: number } | null {
  try {
    const read = (file: string): string => fs.readFileSync(`/sys/fs/cgroup/${file}`, 'utf8');
    const limit = Number(read('memory.max').trim());
    const held = Number(read('memory.current').trim()) - Number(/^inactive_file (\d+)$/m.exec(read('memory.stat'))?.[1] ?? 0);
    return Number.isFinite(limit) && Number.isFinite(held) ? { held, limit } : null;
  } catch {
    return null;
  }
}

/** The lines of the bill no role of the game can measure (27): /ops states them as they are written here. */
export const CANNOT_SEE = [
  'Postgres: its memory and CPU (the second-largest idle line; its replica limit bounds it)',
  'shell: the static service, its memory, CPU and the egress of the client build, the boot pack and the mirror',
  'the dump job: its runs and its uploads',
  'the volume: its size beyond the database\'s own tables (WAL included) and its price',
  'the buckets: storage and requests',
  'the workspace\'s other project, and therefore the workspace\'s bill and the trigger for stage 1',
];

const HOUR = 3_600_000;
const hourOf = (ms: number): number => Math.floor(ms / HOUR) * HOUR;
const monthStart = (ms: number): number => {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
};
const DAY = 86_400_000;
const dayStart = (ms: number): number => Math.floor(ms / DAY) * DAY;
/** The days shown one by one. */
const DAYS_SHOWN = 7;
/** From when the hours are of use, ms: the month to date, and the days shown. */
export const usageSince = (nowMs: number): number => Math.min(monthStart(nowMs), dayStart(nowMs) - DAYS_SHOWN * DAY);

/** What ran in some hours. */
export interface MonthUsage {
  hours: number;
  seconds: number;
  gbSeconds: number;
  vcpuSeconds: number;
  egressBytes: Record<string, number>;
}

export interface CostLines {
  /** Dollars, month to date, at list prices. */
  memory: number;
  cpu: number;
  egress: number;
  total: number;
  /** The same lines at the mean rate of the hours measured, over a month of 730 hours: U of this service (29.2). */
  projected: { memory: number; cpu: number; egress: number; total: number };
  /** Hours of the month the samples cover, and the means behind the projection. */
  coveredHours: number;
  meanGb: number;
  meanVcpu: number;
  egressGbPerDay: number;
}

/** The one formula (29.2) for one service's lines. */
export function costOf(m: MonthUsage, p: Prices): CostLines {
  const monthS = p.monthHours * 3600;
  const egressBytes = Object.values(m.egressBytes).reduce((a, b) => a + b, 0);
  const memory = (m.gbSeconds / monthS) * p.gbMonth;
  const cpu = (m.vcpuSeconds / monthS) * p.vcpuMonth;
  const egress = (egressBytes / 1e9) * p.egressGb;
  const scale = m.seconds > 0 ? monthS / m.seconds : 0;
  return {
    memory,
    cpu,
    egress,
    total: memory + cpu + egress,
    projected: { memory: memory * scale, cpu: cpu * scale, egress: egress * scale, total: (memory + cpu + egress) * scale },
    coveredHours: m.seconds / 3600,
    meanGb: m.seconds > 0 ? m.gbSeconds / m.seconds : 0,
    meanVcpu: m.seconds > 0 ? m.vcpuSeconds / m.seconds : 0,
    egressGbPerDay: m.seconds > 0 ? (egressBytes / 1e9) * (86_400 / m.seconds) : 0,
  };
}

/** What an hour costs that is like these, dollars; null: there was hardly any. */
export const usdPerHour = (m: MonthUsage, p: Prices): number | null => (m.seconds >= 60 ? costOf(m, p).total / (m.seconds / 3600) : null);

const NOTHING = (): MonthUsage => ({ hours: 0, seconds: 0, gbSeconds: 0, vcpuSeconds: 0, egressBytes: {} });

function add(to: MonthUsage, r: Omit<UsageRow, 'hourMs' | 'service'>, sign = 1): void {
  to.hours += sign;
  to.seconds += sign * r.seconds;
  to.gbSeconds += sign * r.gbSeconds;
  to.vcpuSeconds += sign * r.vcpuSeconds;
  for (const [route, bytes] of Object.entries(r.egress)) to.egressBytes[route] = (to.egressBytes[route] ?? 0) + sign * bytes;
}

export function together(...parts: readonly MonthUsage[]): MonthUsage {
  const out = NOTHING();
  for (const { hours, egressBytes, ...m } of parts) {
    add(out, { ...m, egress: egressBytes });
    out.hours += hours - 1;
  }
  return out;
}

/** What a span of time cost by whom it ran for. */
export interface Split extends Record<Ran, MonthUsage> {
  all: MonthUsage;
  /** Of `all`, what no row says it of: a server ran then that did not tell them apart. */
  untold: MonthUsage;
}

export class UsageMeter {
  /** By hour and service (`keyOf`). */
  private readonly hours = new Map<string, UsageRow>();
  /** Rows whose totals changed since they were last written. */
  private readonly dirty = new Set<string>();
  private last: { at: number; cpu: number; egress: Record<string, number>; ran: Ran | null } | null = null;
  private lastWrittenAt = -Infinity;
  memorySource: 'cgroup' | 'rss' = 'rss';
  lastMemoryBytes = 0;
  /** Rows written to the store, and rows read back at the start. */
  readonly counts = { written: 0, restored: 0, samples: 0 };

  constructor(private readonly deps: UsageDeps) {}

  private keyOf(hourMs: number, service: string): string {
    return `${hourMs} ${service}`;
  }

  private row(hourMs: number, service: string): UsageRow {
    const key = this.keyOf(hourMs, service);
    let r = this.hours.get(key);
    if (!r) this.hours.set(key, (r = { hourMs, service, seconds: 0, gbSeconds: 0, vcpuSeconds: 0, egress: {} }));
    this.dirty.add(key);
    return r;
  }

  private serviceOf(ran: Ran): string {
    return `${this.deps.service}/${ran}`;
  }

  /** What the store held of this service (since `usageSince`): the month goes on from it. */
  restore(rows: readonly UsageRow[]): void {
    for (const r of rows) {
      if (r.service !== this.deps.service && !r.service.startsWith(`${this.deps.service}/`)) continue;
      const key = this.keyOf(r.hourMs, r.service);
      const have = this.hours.get(key);
      // (An hour this process has already added to: what the store held of it is of the process before.)
      if (have) {
        have.seconds += r.seconds;
        have.gbSeconds += r.gbSeconds;
        have.vcpuSeconds += r.vcpuSeconds;
        for (const [route, bytes] of Object.entries(r.egress)) have.egress[route] = (have.egress[route] ?? 0) + bytes;
        this.dirty.add(key);
      } else this.hours.set(key, { ...r, egress: { ...r.egress } });
      this.counts.restored++;
    }
  }

  /** A sample: the time since the last one is added to the hour it ended in (a sample every 30 s at most apart: 6.2). */
  sample(): void {
    const d = this.deps;
    const at = d.now();
    const cpu = d.cpuSeconds();
    const egress = d.egress();
    const mem = d.memory();
    this.memorySource = mem.source;
    this.lastMemoryBytes = mem.bytes;
    this.counts.samples++;
    const last = this.last;
    this.last = { at, cpu, egress: { ...egress }, ran: d.ran?.() ?? null };
    if (!last || at <= last.at) return;
    // (A gap longer than five minutes is not a measurement: the process stood, or its clock moved.)
    const dt = Math.min((at - last.at) / 1000, 300);
    const services = [d.service, ...(last.ran === null ? [] : [this.serviceOf(last.ran)])];
    for (const service of services) {
      const r = this.row(hourOf(at), service);
      r.seconds += dt;
      r.gbSeconds += (mem.bytes / 1e9) * dt;
      r.vcpuSeconds += Math.max(0, cpu - last.cpu);
      for (const [route, bytes] of Object.entries(egress)) {
        const delta = bytes - (last.egress[route] ?? 0);
        if (delta > 0) r.egress[route] = (r.egress[route] ?? 0) + delta;
      }
    }
    const from = usageSince(at);
    for (const [key, r] of this.hours) if (r.hourMs < from && !this.dirty.has(key)) this.hours.delete(key);
  }

  /**
   * The rows the next batch writes: every hour whose totals changed, at most once in `everyMs` (a finished hour
   * at once). The store calls it inside its transaction and `written` after the commit.
   */
  due(everyMs = 30_000): UsageRow[] {
    const at = this.deps.now();
    if (!this.last || at - this.last.at >= 5000) this.sample();
    const current = hourOf(at);
    const rows = [...this.dirty].map((key) => this.hours.get(key)!).sort((a, b) => a.hourMs - b.hourMs || (a.service < b.service ? -1 : 1));
    if (!rows.some((r) => r.hourMs < current) && at - this.lastWrittenAt < everyMs) return [];
    return rows.map((r) => ({ ...r, egress: { ...r.egress } }));
  }

  written(rows: readonly UsageRow[]): void {
    if (rows.length === 0) return;
    this.lastWrittenAt = this.deps.now();
    this.counts.written += rows.length;
    for (const r of rows) {
      const key = this.keyOf(r.hourMs, r.service);
      const have = this.hours.get(key);
      // (An hour that moved on while the transaction ran stays to be written.)
      if (have && have.seconds === r.seconds && have.vcpuSeconds === r.vcpuSeconds) this.dirty.delete(key);
    }
  }

  /** What the hours from `from` to `to`, ms, came to, by whom they ran for. */
  private split(from: number, to: number): Split {
    const out: Split = { all: NOTHING(), people: NOTHING(), alone: NOTHING(), asleep: NOTHING(), untold: NOTHING() };
    for (const r of this.hours.values()) {
      if (r.hourMs < from || r.hourMs >= to) continue;
      const ran = RAN.find((x) => r.service === this.serviceOf(x));
      add(out[ran ?? 'all'], r);
      add(out.untold, r, ran === undefined ? 1 : -1);
    }
    return out;
  }

  /** The month to date (UTC), from the hours held. */
  month(): MonthUsage {
    return this.monthSplit().all;
  }

  monthSplit(): Split {
    return this.split(monthStart(this.deps.now()), Infinity);
  }

  /** The last days (UTC), today first; those of which nothing is known are left out. */
  days(): { day: string; usage: Split }[] {
    const today = dayStart(this.deps.now());
    return Array.from({ length: DAYS_SHOWN + 1 }, (_, i) => today - i * DAY).flatMap((from) => {
      const usage = this.split(from, from + DAY);
      return usage.all.seconds > 0 ? [{ day: new Date(from).toISOString().slice(0, 10), usage }] : [];
    });
  }

  /** Bytes sent on a route in the hours of the current UTC day (what a day's budget goes on from after a restart: every byte of the route, a session's included). */
  today(route: string): number {
    const from = dayStart(this.deps.now());
    let n = 0;
    for (const r of this.hours.values()) if (r.service === this.deps.service && r.hourMs >= from) n += r.egress[route] ?? 0;
    return n;
  }
}

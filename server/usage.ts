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
 * hours: `U` of the one formula of 29.2, for THIS service alone. What the process cannot see (Postgres, the
 * shell, the dump job, the volume, the buckets, the workspace's other project) is not in it and is named by
 * `CANNOT_SEE`.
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

export interface UsageDeps {
  service: string;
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
const dayStart = (ms: number): number => Math.floor(ms / 86_400_000) * 86_400_000;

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

export class UsageMeter {
  private readonly hours = new Map<number, UsageRow>();
  /** Hours whose totals changed since they were last written. */
  private readonly dirty = new Set<number>();
  private last: { at: number; cpu: number; egress: Record<string, number> } | null = null;
  private lastWrittenAt = -Infinity;
  memorySource: 'cgroup' | 'rss' = 'rss';
  lastMemoryBytes = 0;
  /** Rows written to the store, and rows read back at the start. */
  readonly counts = { written: 0, restored: 0, samples: 0 };

  constructor(private readonly deps: UsageDeps) {}

  private row(hourMs: number): UsageRow {
    let r = this.hours.get(hourMs);
    if (!r) this.hours.set(hourMs, (r = { hourMs, service: this.deps.service, seconds: 0, gbSeconds: 0, vcpuSeconds: 0, egress: {} }));
    return r;
  }

  /** What the store held of this service (the hours of this month): the month goes on from them. */
  restore(rows: readonly UsageRow[]): void {
    for (const r of rows) {
      if (r.service !== this.deps.service) continue;
      const have = this.hours.get(r.hourMs);
      // (An hour this process has already added to: what the store held of it is of the process before.)
      if (have) {
        have.seconds += r.seconds;
        have.gbSeconds += r.gbSeconds;
        have.vcpuSeconds += r.vcpuSeconds;
        for (const [route, bytes] of Object.entries(r.egress)) have.egress[route] = (have.egress[route] ?? 0) + bytes;
        this.dirty.add(r.hourMs);
      } else this.hours.set(r.hourMs, { ...r, egress: { ...r.egress } });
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
    this.last = { at, cpu, egress: { ...egress } };
    if (!last || at <= last.at) return;
    // (A gap longer than five minutes is not a measurement: the process stood, or its clock moved.)
    const dt = Math.min((at - last.at) / 1000, 300);
    const r = this.row(hourOf(at));
    r.seconds += dt;
    r.gbSeconds += (mem.bytes / 1e9) * dt;
    r.vcpuSeconds += Math.max(0, cpu - last.cpu);
    for (const [route, bytes] of Object.entries(egress)) {
      const delta = bytes - (last.egress[route] ?? 0);
      if (delta > 0) r.egress[route] = (r.egress[route] ?? 0) + delta;
    }
    this.dirty.add(r.hourMs);
    // (Hours before this month are of no use to the month to date.)
    const from = monthStart(at);
    for (const h of this.hours.keys()) if (h < from && !this.dirty.has(h)) this.hours.delete(h);
  }

  /**
   * The rows the next batch writes: every hour whose totals changed, at most once in `everyMs` (a finished hour
   * at once). The store calls it inside its transaction and `written` after the commit.
   */
  due(everyMs = 30_000): UsageRow[] {
    const at = this.deps.now();
    if (!this.last || at - this.last.at >= 5000) this.sample();
    const current = hourOf(at);
    const finished = [...this.dirty].some((h) => h < current);
    if (!finished && at - this.lastWrittenAt < everyMs) return [];
    return [...this.dirty].sort((a, b) => a - b).map((h) => ({ ...this.hours.get(h)!, egress: { ...this.hours.get(h)!.egress } }));
  }

  written(rows: readonly UsageRow[]): void {
    if (rows.length === 0) return;
    this.lastWrittenAt = this.deps.now();
    this.counts.written += rows.length;
    for (const r of rows) {
      const have = this.hours.get(r.hourMs);
      // (An hour that moved on while the transaction ran stays to be written.)
      if (have && have.seconds === r.seconds && have.vcpuSeconds === r.vcpuSeconds) this.dirty.delete(r.hourMs);
    }
  }

  /** The month to date (UTC), from the hours held. */
  month(): MonthUsage {
    const from = monthStart(this.deps.now());
    const out: MonthUsage = { hours: 0, seconds: 0, gbSeconds: 0, vcpuSeconds: 0, egressBytes: {} };
    for (const r of this.hours.values()) {
      if (r.hourMs < from) continue;
      out.hours++;
      out.seconds += r.seconds;
      out.gbSeconds += r.gbSeconds;
      out.vcpuSeconds += r.vcpuSeconds;
      for (const [route, bytes] of Object.entries(r.egress)) out.egressBytes[route] = (out.egressBytes[route] ?? 0) + bytes;
    }
    return out;
  }

  /** Bytes sent on a route in the hours of the current UTC day (what a day's budget goes on from after a restart: every byte of the route, a session's included). */
  today(route: string): number {
    const from = dayStart(this.deps.now());
    let n = 0;
    for (const r of this.hours.values()) if (r.hourMs >= from) n += r.egress[route] ?? 0;
    return n;
  }
}

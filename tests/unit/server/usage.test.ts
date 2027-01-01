/**
 * THE COST NUMBERS, THE TRIGGERS AND THE RECOVERY CODE (brief `server-persistence`: observability, the API): the
 * accumulators per hour and what a start reads back, the one formula at list prices, the thresholds an
 * operator reads, the Prometheus text, and the code's form and slow hash. The routes themselves, the store's
 * `usage_hour` rows and their read-back are flown on the stack (tests/net/server/api.test.ts).
 */
import { describe, expect, it } from 'vitest';
import { settingsFromEnv } from '../../../server/config';
import { hashRecoveryCode, newRecoveryCode, normaliseRecoveryCode, verifySignature } from '../../../server/gate/identity';
import { metricsText, opsText, triggersOf } from '../../../server/ops';
import { CANNOT_SEE, costOf, UsageMeter, type UsageRow } from '../../../server/usage';

const PRICES = { vcpuMonth: 20, gbMonth: 10, egressGb: 0.05, monthHours: 730 };
const T0 = Date.UTC(2026, 11, 3, 10, 0, 0);

function meter(startAt = T0) {
  const s = { now: startAt, cpu: 0, mem: 0.5e9, egress: {} as Record<string, number> };
  const m = new UsageMeter({ service: 'game', now: () => s.now, memory: () => ({ bytes: s.mem, source: 'rss' }), cpuSeconds: () => s.cpu, egress: () => s.egress });
  /** `seconds` of running at `vcpu` with `bytesPerS` of socket egress, sampled every ten seconds. */
  const run = (seconds: number, vcpu: number, bytesPerS = 0): void => {
    for (let t = 0; t < seconds; t += 10) {
      s.now += 10_000;
      s.cpu += vcpu * 10;
      s.egress.sockets = (s.egress.sockets ?? 0) + bytesPerS * 10;
      m.sample();
    }
  };
  m.sample();
  return { m, s, run };
}

describe('the cost numbers', () => {
  it('memory, CPU and egress accumulate per hour; what is due is the hours that changed, a finished hour at once; the month survives a restart', () => {
    const a = meter();
    a.run(1800, 0.08, 8500);
    const first = a.m.due();
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ hourMs: T0, service: 'game', seconds: 1800 });
    expect(first[0]!.gbSeconds).toBeCloseTo(900, 6);
    expect(first[0]!.vcpuSeconds).toBeCloseTo(144, 6);
    expect(first[0]!.egress.sockets).toBe(15_300_000);
    a.m.written(first);
    // Nothing changed, or written less than thirty seconds ago: nothing is due.
    expect(a.m.due()).toEqual([]);
    a.run(20, 0.08);
    expect(a.m.due()).toEqual([]);
    a.run(20, 0.08);
    expect(a.m.due()).toHaveLength(1);
    // Across the hour: the finished hour and the new one, the finished first.
    a.run(1800, 0.08, 8500);
    const two = a.m.due();
    expect(two.map((r) => r.hourMs)).toEqual([T0, T0 + 3_600_000]);
    // (A sample's time belongs to the hour the sample ends in: the ten seconds that end on the hour are the next hour's.)
    expect(two[0]!.seconds).toBe(3590);
    expect(two[1]!.seconds).toBe(50);
    a.m.written(two);
    const month = a.m.month();
    expect(month.seconds).toBe(3640);

    // A new process in the same hour reads the store's rows back and goes on from them.
    const stored: UsageRow[] = two.map((r) => ({ ...r, egress: { ...r.egress } }));
    const b = meter(a.s.now + 5000);
    b.run(60, 0.5);
    b.m.restore(stored);
    expect(b.m.counts.restored).toBe(2);
    const after = b.m.month();
    expect(after.seconds).toBe(3640 + 60);
    expect(after.vcpuSeconds).toBeCloseTo(month.vcpuSeconds + 30, 6);
    expect(after.egressBytes.sockets).toBe(month.egressBytes.sockets);
    // The day's bytes of a route, for the budget that goes on after a restart.
    expect(b.m.today('sockets')).toBe(month.egressBytes.sockets);
    expect(b.m.today('documents')).toBe(0);
    // A gap in the samples (the process stood) is not counted as time.
    b.s.now += 3_600_000;
    b.m.sample();
    expect(b.m.month().seconds).toBe(3640 + 60 + 300);
  });

  it('THE ONE FORMULA (29.2) at list prices: 0.62 GB and 0.081 vCPU with 8.5 kB/s of sockets for a whole month are $6.2, $1.62 and $1.12', () => {
    const month = { hours: 730, seconds: 730 * 3600, gbSeconds: 0.62 * 730 * 3600, vcpuSeconds: 0.081 * 730 * 3600, egressBytes: { sockets: 8500 * 730 * 3600 } };
    const c = costOf(month, PRICES);
    expect(c.memory).toBeCloseTo(6.2, 6);
    expect(c.cpu).toBeCloseTo(1.62, 6);
    expect(c.egress).toBeCloseTo(1.1169, 3);
    expect(c.projected.total).toBeCloseTo(c.total, 9);
    // Two hours measured are projected to the month at their mean.
    const two = costOf({ hours: 2, seconds: 7200, gbSeconds: 0.43 * 7200, vcpuSeconds: 0.0005 * 7200, egressBytes: {} }, PRICES);
    expect(two.projected.memory).toBeCloseTo(4.3, 6);
    expect(two.projected.cpu).toBeCloseTo(0.01, 6);
    expect(two.total).toBeCloseTo((4.3 + 0.01) * (2 / 730), 6);
    expect(two.meanGb).toBeCloseTo(0.43, 9);
    expect(costOf({ hours: 0, seconds: 0, gbSeconds: 0, vcpuSeconds: 0, egressBytes: {} }, PRICES).projected.total).toBe(0);
  });

  it('every trigger carries its value and its threshold, and the page says what it cannot see', () => {
    const cost = costOf({ hours: 2, seconds: 7200, gbSeconds: 0.62 * 7200, vcpuSeconds: 0.081 * 7200, egressBytes: { sockets: 8500 * 7200 } }, PRICES);
    const budgets = [
      { route: 'documents', usedBytes: 1.2e9, budgetBytes: 2e9, refused: 0, spentDaysInWeek: 0, whenSpent: 'x' },
      { route: 'api', usedBytes: 1e9, budgetBytes: 1e9, refused: 12, spentDaysInWeek: 1, whenSpent: 'y' },
    ];
    const unknown = { passP95Ms: null, load: { passMs: 16, memoryShare: 0.8 }, memory: null, isolateHeap: null, asleepBytes: null, aloneS: null, forcedRests: 0, groundWaits: null, goals: null, setAside: null, usdPerHourWithout: null };
    const t = triggersOf({ ...unknown, mainThreadUtilisation: 0.02, shardBusy: 0.61, online: 20, admissionCap: 20, refusedFull: 3, publisherStretchedS: 0, publisherReaders: 12, passive: 100, objectCap: 50_000, pressureStart: 0.7, databaseBytes: null, cost, budgets });
    const by = Object.fromEntries(t.map((x) => [x.name, x]));
    expect(by.main_thread_utilisation).toMatchObject({ value: 0.02, threshold: 0.5, met: false });
    expect(by.shard_busy!.met).toBe(true);
    expect(by.players_against_cap).toMatchObject({ value: 1, threshold: 1, met: true });
    expect(by.publisher_stretched_s).toMatchObject({ threshold: 600, met: false });
    expect(by.passive_fill).toMatchObject({ value: 0.002, threshold: 0.7 });
    expect(by.database_bytes).toMatchObject({ value: null, met: false });
    expect(by.projected_usd_plus_fee!.value).toBeCloseTo(6.2 + 1.62 + 1.1169 + 5, 2);
    expect(by.egress_documents_today).toMatchObject({ value: 0.6, met: false });
    expect(by.egress_api_today!.met).toBe(true);
    // A lifted cap has no share to show.
    expect(triggersOf({ ...unknown, mainThreadUtilisation: null, shardBusy: null, online: 3, admissionCap: null, refusedFull: 0, publisherStretchedS: 700, publisherReaders: 900, passive: null, objectCap: null, pressureStart: null, databaseBytes: 5e9, cost, budgets: [] }).filter((x) => x.met).map((x) => x.name)).toEqual(['publisher_stretched_s', 'database_bytes']);
    // A server that sleeps with a gigabyte, or lies awake for nobody, is a fault each.
    expect(triggersOf({ ...unknown, asleepBytes: 1e9, aloneS: 4000, usdPerHourWithout: 0.02, mainThreadUtilisation: null, shardBusy: null, online: 0, admissionCap: 60, refusedFull: 0, publisherStretchedS: 0, publisherReaders: 0, passive: null, objectCap: null, pressureStart: null, databaseBytes: null, cost, budgets: [] }).filter((x) => x.met).map((x) => x.name)).toEqual(['usd_per_hour_without_people', 'asleep_memory_bytes', 'awake_without_people_s']);
    const quiet = { leaving: null, door: { online: 3, watching: 1, cap: 60, shut: null, waiting: 0, refused: 0, perAddress: 12 }, dayLines: [], universeLines: [] };

    const text = opsText({ ...quiet, role: 'game', build: 'b1', state: 'active', at: '2026-12-03T10:00:00.000Z', idle: [], memorySource: 'rss', cost, triggers: t, budgets, cannotSee: CANNOT_SEE, workspace: null, held: null, setAside: { now: [], kept: 0 } });
    expect(text).not.toMatch(/HELD|SET ASIDE/);
    for (const line of CANNOT_SEE) expect(text).toContain(line);
    expect(text).toContain('NOT a billed number');
    expect(text).toContain('MET shard_busy');
    expect(text).toContain('NO WORKSPACE READING HAS BEEN POSTED');
    expect(CANNOT_SEE.join(' ')).toMatch(/Postgres.*shell.*dump.*volume.*buckets.*other project/);

    // What the operator must act on stands above the numbers: flights held for the database and why, ships the last start could not read.
    const page = (o: Pick<Parameters<typeof opsText>[0], 'held' | 'setAside'>): string => opsText({ ...quiet, role: 'game', build: 'b1', state: 'active', at: '2026-12-03T10:00:00.000Z', idle: [], memorySource: 'rss', cost, triggers: t, budgets, cannotSee: CANNOT_SEE, workspace: null, ...o });
    expect(page({ held: { why: 'a batch could not be written', attempts: 40, error: 'could not extend file: No space left on device', forS: 21.4 }, setAside: { now: [], kept: null } })).toContain('HELD FOR THE DATABASE for 21 s: a batch could not be written (attempt 40)\n  the database says: could not extend file: No space left on device');
    expect(page({ held: null, setAside: { now: [{ table: 'parked', key: 'v-7', error: 'cut short', vessels: ['v-7'], back: [] }], kept: 3 } })).toContain('ROWS SET ASIDE: 3 kept, 1 at this start\n  parked v-7, ships gone v-7, put back none: cut short');
    // A server that waits for ships before it goes names them.
    expect(opsText({ ...quiet, leaving: { wanted: '16.11', forS: 30, atMostS: 600, underWay: [{ vesselId: 'v-1', name: 'Ann', why: 'thrust' }] }, role: 'game', build: 'b1', state: 'active', at: '2026-12-03T10:00:00.000Z', idle: [], memorySource: 'rss', cost, triggers: t, budgets, cannotSee: CANNOT_SEE, workspace: null, held: null, setAside: { now: [], kept: 0 } })).toMatch(/IT LEAVES .* in 570 s at the latest.*\n {2}Ann \(v-1\): thrust/);

    const prom = metricsText([
      { name: 'fto_online', help: 'Sessions.', type: 'gauge', samples: [{ value: 3 }] },
      { name: 'fto_egress_bytes_total', help: 'Bytes.', type: 'counter', samples: [{ labels: { route: 'sock"ets' }, value: 10 }, { labels: { route: 'api' }, value: null }] },
      { name: 'fto_absent', help: 'Nothing.', type: 'gauge', samples: [{ value: null }] },
    ]);
    expect(prom).toBe('# HELP fto_online Sessions.\n# TYPE fto_online gauge\nfto_online 3\n# HELP fto_egress_bytes_total Bytes.\n# TYPE fto_egress_bytes_total counter\nfto_egress_bytes_total{route="sock\\"ets"} 10\n');
  });
});

describe('the settings', () => {
  it('a lifted admission cap is refused at the start unless the operator switch is on; the stage-0 numbers are the defaults', () => {
    const env = { DATABASE_URL: 'postgres://x', LOBBY_EPOCH_TICK: '0' };
    const s = settingsFromEnv(env);
    expect(s.admissionCap).toBe(60);
    expect(s.pub).toMatchObject({ pollS: 4, pollMaxS: 30, requestBudget: 50, refuseFactor: 4, bytesPerDay: 2e9 });
    expect(s.api.bytesPerDay).toBe(0.5e9);
    expect(s.prices).toEqual({ vcpuMonth: 20, gbMonth: 10, egressGb: 0.05, monthHours: 730 });
    expect(s.operatorSwitch).toBe(false);
    expect(() => settingsFromEnv({ ...env, ADMISSION_CAP: 'off' })).toThrow(/OPERATOR_SWITCH=on/);
    expect(settingsFromEnv({ ...env, ADMISSION_CAP: 'off', OPERATOR_SWITCH: 'on' }).admissionCap).toBeNull();
    // (A raised cap is a limit of the stage, set by a variable and a rollout: it needs no switch.)
    expect(settingsFromEnv({ ...env, ADMISSION_CAP: '50' }).admissionCap).toBe(50);
    expect(() => settingsFromEnv({ ...env, ADMISSION_CAP: '0' })).toThrow();
  });
});

describe('the recovery code', () => {
  it('is 100 bits in four groups of Crockford base32, read as people type it, and found by a slow hash that is the same for every spelling', async () => {
    const code = newRecoveryCode();
    expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{5}(-[0-9A-HJKMNP-TV-Z]{5}){3}$/);
    expect(newRecoveryCode()).not.toBe(code);
    // 13 random bytes are read, 100 bits of them are used: all ones is twenty Z.
    expect(newRecoveryCode(() => new Uint8Array(13).fill(255))).toBe('ZZZZZ-ZZZZZ-ZZZZZ-ZZZZZ');
    expect(normaliseRecoveryCode('abcde-fghjk mnpqr-stvwx')).toBe('ABCDEFGHJKMNPQRSTVWX');
    expect(normaliseRecoveryCode('OIL00-00000-00000-00000')).toBe('01100000000000000000');
    expect(normaliseRecoveryCode('ABCDE-FGHJK-MNPQR-STVW')).toBeNull();
    expect(normaliseRecoveryCode('ABCDE-FGHJK-MNPQR-STVWU')).toBeNull();
    const hash = await hashRecoveryCode(code);
    expect(hash).toMatch(/^scrypt15\$[A-Za-z0-9+/]{43}=$/);
    expect(await hashRecoveryCode(code.toLowerCase().replace(/-/g, ' '))).toBe(hash);
    expect(await hashRecoveryCode(newRecoveryCode())).not.toBe(hash);
    await expect(hashRecoveryCode('short')).rejects.toThrow();
  });

  it('a device key\'s signature over the sentence that names the act verifies, and no other sentence does', async () => {
    const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    const raw = new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey));
    const sign = async (text: string): Promise<Uint8Array> => new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, new TextEncoder().encode(text)));
    const sig = await sign('rename:acc-1:NEWNAME');
    expect(await verifySignature(raw, sig, new TextEncoder().encode('rename:acc-1:NEWNAME'))).toBe(true);
    expect(await verifySignature(raw, sig, new TextEncoder().encode('delete:acc-1'))).toBe(false);
    expect(await verifySignature(raw.slice(1), sig, new TextEncoder().encode('rename:acc-1:NEWNAME'))).toBe(false);
  });
});

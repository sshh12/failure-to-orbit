/** What the operator reads on `/ops`: why a day cost more than another, why a goal did not arrive, and when nobody new is let in. */
import { describe, expect, it } from 'vitest';
import { AdmissionQueue, LoadGate } from '../../../server/gate/admission';
import { Ledger } from '../../../server/ledger';
import { dayLines, goalText, universeLines } from '../../../server/ops';
import { usdPerHour, UsageMeter, type Ran, type UsageRow } from '../../../server/usage';

const PRICES = { vcpuMonth: 20, gbMonth: 10, egressGb: 0.05, monthHours: 730 };
const HOUR = 3600;

/** A server of half a gigabyte whose hours the test spends. */
function service(at: number, stored: UsageRow[] = []) {
  const s = { now: at, cpu: 0, sent: 0, ran: 'asleep' as Ran };
  const m = new UsageMeter({ service: 'game', now: () => s.now, memory: () => ({ bytes: s.ran === 'asleep' ? 0.15e9 : 1.5e9, source: 'cgroup' }), cpuSeconds: () => s.cpu, egress: () => ({ sockets: s.sent }), ran: () => s.ran });
  m.restore(stored);
  m.sample();
  const spend = (ran: Ran, seconds: number): void => {
    s.ran = ran;
    m.sample();
    for (let t = 0; t < seconds; t += 30) {
      s.now += 30_000;
      s.cpu += ran === 'asleep' ? 0 : 6;
      s.sent += ran === 'people' ? 600_000 : 0;
      m.sample();
    }
  };
  return { m, spend };
}

describe('why a day cost what it did', () => {
  it('a server that lay awake all night for nobody is told from one that was played on and from one that slept, over a restart too', () => {
    const a = service(Date.UTC(2026, 11, 2));
    a.spend('people', 4 * HOUR);
    a.spend('asleep', 20 * HOUR);
    a.spend('people', 4 * HOUR);
    a.spend('alone', 20 * HOUR);
    const b = service(Date.UTC(2026, 11, 4), a.m.due(0));
    b.spend('asleep', HOUR);
    const [today, bad, good] = b.m.days();
    expect([today!.day, bad!.day, good!.day]).toEqual(['2026-12-04', '2026-12-03', '2026-12-02']);
    const hours = (d: typeof bad): number[] => (['people', 'alone', 'asleep'] as const).map((r) => Math.round((d!.usage[r].seconds / HOUR) * 10) / 10);
    expect(hours(good)).toEqual([4, 0, 20]);
    expect(hours(bad)).toEqual([4, 20, 0]);
    expect(hours(today)).toEqual([0, 0, 1]);
    const { alone, asleep } = b.m.monthSplit();
    expect(usdPerHour(alone, PRICES)!).toBeGreaterThan(5 * usdPerHour(asleep, PRICES)!);

    const text = dayLines(b.m.days(), b.m.monthSplit(), { people: 0.03, without: null }, PRICES);
    expect(text.find((l) => l.includes('2026-12-03'))).toMatch(/ 4\.0 h \$0\.\d+ +20\.0 h \$0\.\d+ +0\.0 h \$0\.0000 .* 0\.29 GB sent +\$0\.\d+/);
    expect(text.at(-1)).toContain('an hour with people costs $0.0300, one without not measured');
  });
});

describe('hours of a server that did not say whom it ran for', () => {
  it('are shown as such and not as sleep, and what an hour costs without people is not made of them', () => {
    const day = Date.UTC(2026, 11, 5);
    const before = Array.from({ length: 24 }, (_, i) => ({ hourMs: day + i * 3_600_000, service: 'game', seconds: HOUR, gbSeconds: HOUR, vcpuSeconds: 900, egress: {} }));
    const { m, spend } = service(day + 86_400_000, before);
    spend('asleep', HOUR);
    const [today, yesterday] = m.days();
    expect([yesterday!.usage.asleep.seconds, yesterday!.usage.untold.seconds]).toEqual([0, 24 * HOUR]);
    expect(usdPerHour(m.monthSplit().asleep, PRICES)!).toBeLessThan(0.003);
    const lines = dayLines([today!, yesterday!], m.monthSplit(), { people: null, without: null }, PRICES);
    expect(lines.find((l) => l.includes('2026-12-06'))).not.toContain('not told apart');
    expect(lines.find((l) => l.includes('2026-12-05'))).toContain('(24.0 h not told apart)');
  });
});

describe('why a goal did not arrive', () => {
  it('its page has what it did and what it said last, however many others there were, and the page of all counts it', () => {
    const clock = { now: Date.UTC(2026, 11, 3, 23, 59) };
    const l = new Ledger(() => clock.now);
    l.add('goal', { goal: 'g-1', owner: 'ann', craft: 'c-1', task: 'land', leg: 'descent', state: 'flying', reason: null });
    for (let i = 0; i < 400; i++) l.add('goal', { goal: `other-${i}`, owner: 'bob', craft: `c-${i}`, task: 'land', leg: null, state: 'waiting', reason: null });
    l.add('goal-over', { goal: 'g-1', owner: 'ann', craft: 'c-1', state: 'failed', reason: 'There is not enough fuel left to land.' });
    l.add('home', { vessels: ['v'], people: 1, aheadS: 10 });
    l.add('home-refused', { by: 'ann', why: 'people', reason: 'Somebody else is aboard.' });
    const page = goalText({ id: 'g-1', record: null, lines: l.goal('g-1'), ship: { id: 'v-1', row: { status: 'passive' } } });
    expect(page).toContain('state: flying');
    expect(page).toContain('state: failed; reason: There is not enough fuel left to land.');
    expect(page).toContain('ITS SHIP, v-1');
    expect(page).not.toContain('bob');

    clock.now += 120_000;
    l.add('home', { vessels: ['v'], people: 1, aheadS: 10 });
    const lines = universeLines({ figures: null, asleep: true, metrics: null, documents: null, failed: l.failed, today: l.day(), yesterday: l.day(1) }).join('\n');
    expect(lines).toMatch(/DONE TODAY .* home 1\n +yesterday +goal-over: failed 1, home 1, home-refused: people 1/);
    expect(lines).toContain('g-1 (c-1): There is not enough fuel left to land.');
  });
});

describe('who is let in when the server is busy', () => {
  it('nobody new while its passes are long or its memory is nearly full, until it is clearly better; an empty lobby always takes one', () => {
    const g = new LoadGate({ passMs: 16, memoryShare: 0.8 });
    const of = (passP95Ms: number | null, held = 1): string | null => (g.look({ passP95Ms, memory: { held: held * 1e9, limit: 8e9 } }), g.why);
    expect(of(8)).toBeNull();
    expect(g.cap(60, 25)).toBe(60);
    expect(of(17)).toContain('17.0 ms');
    expect(g.cap(60, 25)).toBe(25);
    expect(g.cap(60, 0)).toBe(1);
    // (Just below the limit is not better yet.)
    expect(of(15)).not.toBeNull();
    expect(of(12)).toBeNull();
    expect(of(null, 6.5)).toContain('6500 of 8000 MB');
    expect(of(null, 6)).not.toBeNull();
    expect(of(null, 5)).toBeNull();
    // (Where the machine states no limit there is none.)
    expect(g.look({ passP95Ms: null, memory: null })).toBe(false);
  });

  it('one address may have more pilots in for an hour when the operator says so, and no other address with it', () => {
    const q = new AdmissionQueue({ retryMs: 5000, fallbackPlaceS: 300, maxWaiting: 4, perAddress: 12 });
    q.allow('203.0.113.5', 60, 1000);
    expect([q.perAddress('203.0.113.5', 2000), q.perAddress('203.0.113.6', 2000)]).toEqual([60, 12]);
    expect(q.perAddress('203.0.113.5', 1000 + HOUR * 1000)).toBe(12);
  });
});

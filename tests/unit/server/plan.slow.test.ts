/**
 * THE PLANNING ENDPOINT'S CACHE (server/api/plan.ts), with stand-ins for the five pure functions (their home is
 * src/sim/nav once request netcode-client-4 is in): an answer is kept per scope, vessel revision, target
 * revision and the call's arguments; one that no longer answers is computed again; what is not a request is
 * refused with its sentence and computes nothing; the least recently used goes first.
 */
import fs from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { PlanningHandler } from '@/client/planning';
import type { DefLibrary } from '@/core/contracts/defs';
import { DEFAULT_UNIVERSE_RULES } from '@/core/contracts/net';
import { padLocationOf } from '@/core/defs/sites';
import { createBodySystem } from '@/sim/bodies/bodySystem';
import { encodePlan, revivePlan, type PlanRequest } from '@/sim/nav/planRequest';
import { createPlanCache, PlanCache, type PlanFunctions } from '../../../server/api/plan';
import { PlanThread } from '../../../server/api/planThread';
import { loadLibrary } from '../../../tools/sim/realWorld';

interface Req {
  kind: 'approaches';
  vessel: { id: string; revision: number };
  targetRevision: number;
  ut: number;
  count: number;
}
interface Res {
  first: number;
  n: number;
}

function rig(capacity = 4096): { cache: PlanCache<{ bodies: string[] }, Req, Res>; computed: Req[]; clock: { t: number } } {
  const computed: Req[] = [];
  const clock = { t: 0 };
  const fn: PlanFunctions<{ bodies: string[] }, Req, Res> = {
    revive: (parsed) => parsed as Req,
    problem: (_system, q) => (typeof (q as Req).ut === 'number' ? null : 'ut must be a number'),
    key: (q) => `${q.kind}|${q.vessel.id}@${q.vessel.revision}|t@${q.targetRevision}|${q.count}`,
    compute: (_system, q) => {
      computed.push(q);
      clock.t += 7;
      // (The next approach after the request's time, on a grid of 100 s.)
      return { first: Math.ceil(q.ut / 100) * 100, n: computed.length };
    },
    stillAnswers: (r, q) => r.first >= q.ut,
    encode: (v) => JSON.stringify(v),
  };
  return { cache: new PlanCache(fn, { bodies: ['earth'] }, () => clock.t, capacity), computed, clock };
}

const ask = (over: Partial<Req> = {}): string => JSON.stringify({ kind: 'approaches', vessel: { id: 'v1', revision: 3 }, targetRevision: 5, ut: 10, count: 2, ...over });

describe('the planning endpoint: the pure functions behind a cache per vessel and target revision', () => {
  it('the same request of the same scope is computed once; another revision, another scope and another argument are computed', () => {
    const { cache, computed } = rig();
    const first = cache.handle(ask(), 'acc-1');
    expect(first.status).toBe(200);
    expect(JSON.parse(first.body)).toEqual({ ok: true, result: { first: 100, n: 1 }, computeMs: 7, cached: false });
    expect(JSON.parse(cache.handle(ask({ ut: 40 }), 'acc-1').body)).toEqual({ ok: true, result: { first: 100, n: 1 }, computeMs: 0, cached: true });
    expect(computed).toHaveLength(1);
    // The vessel moved (a burn): its revision is another key.
    expect(JSON.parse(cache.handle(ask({ vessel: { id: 'v1', revision: 4 } }), 'acc-1').body)).toMatchObject({ cached: false });
    // The target moved.
    expect(JSON.parse(cache.handle(ask({ targetRevision: 6 }), 'acc-1').body)).toMatchObject({ cached: false });
    // The call's own argument.
    expect(JSON.parse(cache.handle(ask({ count: 3 }), 'acc-1').body)).toMatchObject({ cached: false });
    // ANOTHER ACCOUNT's request of the same revisions is never handed the first one's answer (the states are the request's).
    expect(JSON.parse(cache.handle(ask(), 'acc-2').body)).toMatchObject({ cached: false, result: { n: 5 } });
    expect(computed).toHaveLength(5);
    expect(cache.stats()).toMatchObject({ requests: 6, hits: 1, refused: 0, entries: 5, computeMs: 35, computeMaxMs: 7 });
  });

  it('an answer whose first approach has passed is computed again, and takes the place of the old one', () => {
    const { cache, computed } = rig();
    cache.handle(ask({ ut: 10 }), 'a');
    expect(JSON.parse(cache.handle(ask({ ut: 150 }), 'a').body)).toEqual({ ok: true, result: { first: 200, n: 2 }, computeMs: 7, cached: false });
    expect(JSON.parse(cache.handle(ask({ ut: 160 }), 'a').body)).toMatchObject({ cached: true, result: { first: 200 } });
    expect(computed).toHaveLength(2);
    expect(cache.stats().entries).toBe(1);
  });

  it('what is not a request is refused with its sentence, and what is not JSON with the parser\'s; neither computes', () => {
    const { cache, computed } = rig();
    const bad = cache.handle(JSON.stringify({ kind: 'approaches' }), 'a');
    expect(bad.status).toBe(400);
    expect(JSON.parse(bad.body)).toEqual({ ok: false, error: { name: 'PlanningRequestError', message: 'planning: ut must be a number' } });
    const worse = cache.handle('{', 'a');
    expect(worse.status).toBe(400);
    expect(JSON.parse(worse.body)).toMatchObject({ ok: false, error: { name: 'SyntaxError' } });
    expect(computed).toHaveLength(0);
    expect(cache.stats()).toMatchObject({ requests: 2, refused: 2, entries: 0 });
  });

  it('the least recently used answer goes first when the cache is full', () => {
    const { cache, computed } = rig(2);
    cache.handle(ask({ count: 1 }), 'a');
    cache.handle(ask({ count: 2 }), 'a');
    // (Used again: the first is now the newer of the two.)
    cache.handle(ask({ count: 1 }), 'a');
    cache.handle(ask({ count: 3 }), 'a');
    expect(cache.stats().entries).toBe(2);
    expect(JSON.parse(cache.handle(ask({ count: 1 }), 'a').body)).toMatchObject({ cached: true });
    expect(JSON.parse(cache.handle(ask({ count: 2 }), 'a').body)).toMatchObject({ cached: false });
    expect(computed).toHaveLength(4);
  });
});

/**
 * THE ENDPOINT WITH THE SIMULATION'S OWN FUNCTIONS (src/sim/nav/planRequest.ts, planCompute.ts: the lead's decision
 * on request lead-17, moved by request netcode-client-4) on the live definition library: what `POST /api/plan`
 * answers is what the client's in-process handler answers for the same text; how long the heaviest requests the
 * route admits take, which is why the cache runs on a thread of its own; and that thread (`PlanThread`), started
 * with its first request, killed under a request and started again.
 */
describe('the planning endpoint on the live library: the same answers as the client\'s handler, measured, on a thread of its own', () => {
  const UT = 2_000_000;
  let defs: DefLibrary;
  let home = '';
  let moon = '';
  const circling = (bodyId: string, altitude: number, incl: number, phase: number): { r: { x: number; y: number; z: number }; v: { x: number; y: number; z: number } } => {
    const b = defs.bodies[bodyId]!;
    const radius = b.radius + altitude;
    const speed = Math.sqrt(b.mu / radius);
    const c = Math.cos(phase);
    const s = Math.sin(phase);
    return { r: { x: radius * c, y: radius * s * Math.cos(incl), z: radius * s * Math.sin(incl) }, v: { x: -speed * s, y: speed * c * Math.cos(incl), z: speed * c * Math.sin(incl) } };
  };
  /** The requests a map makes of two craft in low orbit, and the heaviest the route's check admits of each kind. */
  const requests = (): Record<string, PlanRequest> => {
    const site = Object.values(defs.sites).find((s) => s.bodyId === home)!;
    const where = padLocationOf(site, site.pads[0]!.id);
    const pad = { siteId: site.id, padId: site.pads[0]!.id, bodyId: home, latitude: (where.latDeg * Math.PI) / 180, longitude: (where.lonDeg * Math.PI) / 180, elevation: typeof where.padElevation === 'number' ? where.padElevation : 0 };
    const vessel = { id: 'alpha', revision: 7, bodyId: home, ...circling(home, 400_000, 0.95, 0), nodes: [{ id: 'n1', ut: UT + 900, dv: { prograde: 25, normal: 3, radial: 0 } }] };
    // (A burn of 3.1 km/s along the orbit: the patches leave the home body for its moon's distance.)
    const leaving = { ...vessel, id: 'leaving', nodes: [{ id: 'tli', ut: UT + 600, dv: { prograde: 3100, normal: 0, radial: 0 } }] };
    const target: PlanRequest['target'] = { kind: 'state', id: 'bravo', bodyId: home, ...circling(home, 430_000, 1.0, 0.08) };
    const base = { ut: UT, lostDistance: DEFAULT_UNIVERSE_RULES.expiry.lostDistance, target, targetRevision: 11 };
    const day = 86_400;
    return {
      'patches (low orbit, one node)': { kind: 'patches', ...base, vessel, maxPatches: null, includeNodes: true },
      'approaches (3)': { kind: 'approaches', ...base, vessel, count: 3, horizon: null },
      'proximity (181 samples over 5,400 s)': { kind: 'proximity', ...base, vessel, fromUt: UT, duration: 5400, samples: 181 },
      'THE MOST: patches (64, a burn that leaves the home body)': { kind: 'patches', ...base, target: { kind: 'body', id: moon }, targetRevision: 0, vessel: leaving, maxPatches: 64, includeNodes: true },
      'THE MOST: approaches (16 over thirty days)': { kind: 'approaches', ...base, vessel, count: 16, horizon: 30 * day },
      'THE MOST: proximity (4,096 samples over a day)': { kind: 'proximity', ...base, vessel, fromUt: UT, duration: day, samples: 4096 },
      'launch windows (a pad to the moon over thirty days)': { kind: 'windows', ut: UT, lostDistance: base.lostDistance, target: { kind: 'body', id: moon }, targetRevision: 0, pad, fromUt: UT, toUt: UT + 30 * day },
      'launch windows (a pad to a craft in orbit over thirty days)': { kind: 'windows', ut: UT, lostDistance: base.lostDistance, target, targetRevision: 11, pad, fromUt: UT, toUt: UT + 30 * day },
    };
  };

  beforeAll(async () => {
    defs = await loadLibrary();
    home = Object.values(defs.sites)[0]!.bodyId;
    moon = Object.values(defs.bodies).find((b) => b.parent === home)!.id;
  });

  it('WHAT THE ENDPOINT ANSWERS IS WHAT THE CLIENT\'S IN-PROCESS HANDLER ANSWERS for the same text: the result to the byte, the same status and sentence for what is not a request; and each kind\'s time on one thread, measured', () => {
    const cache = createPlanCache(defs, () => performance.now());
    const client = new PlanningHandler(createBodySystem(defs), () => performance.now());
    const lines: string[] = [];
    let longest = 0;
    for (const [name, request] of Object.entries(requests())) {
      const body = encodePlan(request);
      const mine = cache.handle(body, 'acc-1');
      const theirs = client.handle(body, 'acc-1');
      expect(mine.status, name).toBe(200);
      expect(theirs.status, name).toBe(200);
      const a = revivePlan<{ ok: boolean; result: unknown; computeMs: number; cached: boolean }>(JSON.parse(mine.body));
      const b = revivePlan<{ ok: boolean; result: unknown }>(JSON.parse(theirs.body));
      expect(a.ok && a.cached === false, name).toBe(true);
      expect(encodePlan(a.result), name).toBe(encodePlan(b.result));
      // (The second ask of the same account is the cache's.)
      expect(JSON.parse(cache.handle(body, 'acc-1').body), name).toMatchObject({ cached: true });
      longest = Math.max(longest, a.computeMs);
      lines.push(`${name}: ${a.computeMs.toFixed(2)} ms, the request ${body.length} B, the answer ${mine.body.length} B`);
    }
    // What is not a request: the same status and the same sentence from both.
    for (const bad of [JSON.stringify({ kind: 'approaches' }), '{', JSON.stringify({ kind: 'proximity', ut: UT, lostDistance: 1e9, target: null, targetRevision: 0, vessel: { id: 'v', revision: 1, bodyId: home, r: { x: 7e6, y: 0, z: 0 }, v: { x: 0, y: 7500, z: 0 }, nodes: [] }, fromUt: UT, duration: 100, samples: 5000 })]) {
      const mine = cache.handle(bad, 'acc-1');
      const theirs = client.handle(bad, 'acc-1');
      expect(mine.status).toBe(400);
      expect(theirs.status).toBe(400);
      expect(JSON.parse(mine.body)).toEqual(JSON.parse(theirs.body));
    }
    const stats = cache.stats();
    lines.push(`in all: ${stats.requests} requests, ${stats.hits} from the cache, ${stats.refused} refused, ${stats.computeMs.toFixed(1)} ms computed, THE LONGEST COMPUTATION ${stats.computeMaxMs.toFixed(1)} ms (a control tick is 33.3 ms; the game process's main thread is the gateway's and the writer's)`);
    console.log(`the planning endpoint, each kind on one thread (the unit rig's machine, other suites beside it):\n  ${lines.join('\n  ')}`);
    const dir = process.env.SP_SCRATCH_DIR ?? path.join(process.cwd(), 'out', 'scratch', 'server-persistence');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'plan-endpoint.txt'), `${lines.join('\n')}\n`);
    expect(stats).toMatchObject({ requests: 19, hits: 8, refused: 3 });
    expect(longest).toBe(stats.computeMaxMs);
  });

  it('THE THREAD: started by its first request, it answers what the cache answers in this thread; the main thread hands the text over and takes the answer; killed under a request it answers 503 and the next request starts another', async () => {
    const thread = new PlanThread({ defsDir: path.join(process.cwd(), 'data', 'defs') });
    try {
      expect(thread.running).toBe(false);
      const here = createPlanCache(defs, () => performance.now());
      const all = Object.entries(requests());
      const t0 = performance.now();
      const answers = await Promise.all(all.map(([, request]) => thread.handle(encodePlan(request), 'acc-1')));
      const firstMs = performance.now() - t0;
      all.forEach(([name, request], i) => {
        const mine = revivePlan<{ ok: boolean; result: unknown }>(JSON.parse(answers[i]!.body));
        const local = revivePlan<{ result: unknown }>(JSON.parse(here.handle(encodePlan(request), 'acc-1').body));
        expect(answers[i]!.status, name).toBe(200);
        expect(encodePlan(mine.result), name).toBe(encodePlan(local.result));
      });
      expect(thread.stats).toMatchObject({ started: 1, requests: all.length, answered: all.length, unavailable: 0 });
      expect(thread.stats.cache).toMatchObject({ requests: all.length, hits: 0, refused: 0 });
      // ANOTHER ACCOUNT's same requests are computed again; the first account's are the cache's.
      await Promise.all(all.map(([, request]) => thread.handle(encodePlan(request), 'acc-2')));
      const again = await Promise.all(all.map(([, request]) => thread.handle(encodePlan(request), 'acc-1')));
      expect(again.every((a) => JSON.parse(a.body).cached === true)).toBe(true);
      expect(thread.stats.cache).toMatchObject({ requests: 3 * all.length, hits: all.length });
      const s = thread.stats;
      console.log(
        `the planning thread: ${s.requests} requests of ${all.length} kinds; its start (the library read, the body system made) ${s.loadMs.toFixed(0)} ms, the first ${all.length} answers ${firstMs.toFixed(0)} ms after the first ask; ` +
          `THE THREAD'S OWN TIME a request: ${(s.threadTotalMs / s.answered).toFixed(2)} ms on average, THE LONGEST ${s.threadMaxMs.toFixed(1)} ms; THE MAIN THREAD'S TIME a request (the text handed over, the answer taken): ${(s.mainTotalMs / s.requests).toFixed(3)} ms on average, the longest ${s.mainMaxMs.toFixed(2)} ms`,
      );
      // KILLED UNDER A REQUEST (the heaviest kind, asked of a third account so that it is computed): it is answered 503, by name.
      const heavy = encodePlan(requests()['THE MOST: proximity (4,096 samples over a day)']!);
      const waiting = thread.handle(heavy, 'acc-3');
      await thread.stop();
      const gone = await waiting;
      expect(gone.status).toBe(503);
      expect(JSON.parse(gone.body)).toMatchObject({ ok: false, error: { name: 'PlanningUnavailable' } });
      expect(thread.running).toBe(false);
      // THE NEXT REQUEST STARTS ANOTHER THREAD, with an empty cache.
      const back = await thread.handle(heavy, 'acc-3');
      expect(back.status).toBe(200);
      expect(JSON.parse(back.body)).toMatchObject({ ok: true, cached: false });
      expect(thread.stats).toMatchObject({ started: 2, unavailable: 1 });
    } finally {
      await thread.stop();
    }
  }, 120_000);

  it('A COMPUTATION THAT DOES NOT END STOPS PLANNING FOR NOBODY (review 2 of server-persistence, finding 13): a request the thread has not answered within its bound ends the thread - it and the one waiting behind it are answered 503 - and the next request starts a new thread and is answered', async () => {
    // (A bound of 50 ms: the thread's own start, the library read, is longer than that, so the first request stands for one that does not end.)
    const opts = { defsDir: path.join(process.cwd(), 'data', 'defs'), requestTimeoutMs: 50 };
    const thread = new PlanThread(opts);
    try {
      const heavy = encodePlan(requests()['THE MOST: proximity (4,096 samples over a day)']!);
      const [first, behind] = await Promise.all([thread.handle(heavy, 'acc-1'), thread.handle(heavy, 'acc-2')]);
      expect([first.status, behind.status]).toEqual([503, 503]);
      expect(JSON.parse(first.body)).toMatchObject({ ok: false, error: { name: 'PlanningUnavailable' } });
      expect(thread.stats).toMatchObject({ started: 1, timedOut: 1, unavailable: 2 });
      expect(thread.running).toBe(false);
      opts.requestTimeoutMs = 60_000;
      const back = await thread.handle(heavy, 'acc-1');
      expect(back.status).toBe(200);
      expect(thread.stats).toMatchObject({ started: 2, timedOut: 1 });
    } finally {
      await thread.stop();
    }
  }, 120_000);
});

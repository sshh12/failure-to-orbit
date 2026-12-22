/**
 * THE PLANNING ENDPOINT ON THE STACK (docs/ARCHITECTURE.md 6.3; the brief's API line): `POST <api>/api/plan` of
 * the game process, with a live session's token, answers a plan request from the simulation's own functions
 * (src/sim/nav) on the process's planning thread (server/api/planThread.ts), and the answer is the one this
 * process computes from the same request, to the byte. Combined shape, host stack, one isolate:
 *
 *   STACK_NAME=fto-server-persistence NET=1 npm run stack -- --fresh --rules=default -- npx vitest run tests/net/server/plan.test.ts   # half a minute
 *
 * What it holds: without a live session 401 and nothing computed; the thread is started by the first plan (the
 * process had none); the second ask of the same request is the cache's; a second account's same request is
 * computed again; what is not a request is 400 with its sentence; the pilot's link stays up through it.
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_UNIVERSE_RULES } from '@/core/contracts/net';
import { hashLibrary } from '@/core/defs/hash';
import { padLocationOf } from '@/core/defs/sites';
import { createBodySystem } from '@/sim/bodies/bodySystem';
import { computePlan } from '@/sim/nav/planCompute';
import { encodePlan, revivePlan, type PlanRequest } from '@/sim/nav/planRequest';
import { loadLibrary } from '../../../tools/sim/realWorld';
import { WireClient } from './client';
import { endpoints, servedCommit, stackState, until } from './stack';

interface PlanningOps {
  state: string;
  defsHash: string;
  planning: { running: boolean; started: number; requests: number; answered: number; unavailable: number; loadMs: number; threadMaxMs: number; threadTotalMs: number; mainMaxMs: number; mainTotalMs: number; cache: { requests: number; hits: number; refused: number; entries: number } | null };
}

async function ops(): Promise<PlanningOps> {
  const res = await fetch(`${endpoints().api[0]}/ops.json`, { headers: { 'x-ops-token': stackState().control!.token } });
  if (res.status !== 200) throw new Error(`/ops.json answered ${res.status}`);
  return (await res.json()) as PlanningOps;
}

describe('the planning endpoint: combined shape, host stack', () => {
  it('POST /api/plan with a live session\'s token answers from the simulation\'s functions on the planning thread, to the byte what this process computes; 401 without a session, 400 for what is no request', async () => {
    servedCommit();
    const defs = await loadLibrary();
    await until('the game process active', async () => (await ops()).state === 'active', 60_000, 200);
    const first = await ops();
    expect(first.defsHash).toBe(hashLibrary(defs));
    // NOTHING RUNS UNTIL A PLAN IS ASKED.
    expect(first.planning).toMatchObject({ running: false, started: 0, requests: 0 });
    const health = (await (await fetch(`${endpoints().api[0]}/healthz`)).json()) as { buildId: string };

    // The requests: thirty days of launch windows from the first site's first pad to the home body's moon, and a
    // proximity plot of two craft in low orbit (the states are the request's: no craft need fly for it).
    const site = Object.values(defs.sites)[0]!;
    const home = site.bodyId;
    const moon = Object.values(defs.bodies).find((b) => b.parent === home)!.id;
    const where = padLocationOf(site, site.pads[0]!.id);
    const UT = 2_000_000;
    const circling = (altitude: number, incl: number, phase: number): { r: { x: number; y: number; z: number }; v: { x: number; y: number; z: number } } => {
      const b = defs.bodies[home]!;
      const radius = b.radius + altitude;
      const speed = Math.sqrt(b.mu / radius);
      const c = Math.cos(phase);
      const s = Math.sin(phase);
      return { r: { x: radius * c, y: radius * s * Math.cos(incl), z: radius * s * Math.sin(incl) }, v: { x: -speed * s, y: speed * c * Math.cos(incl), z: speed * c * Math.sin(incl) } };
    };
    const lostDistance = DEFAULT_UNIVERSE_RULES.expiry.lostDistance;
    const windows: PlanRequest = { kind: 'windows', ut: UT, lostDistance, target: { kind: 'body', id: moon }, targetRevision: 0, pad: { siteId: site.id, padId: site.pads[0]!.id, bodyId: home, latitude: (where.latDeg * Math.PI) / 180, longitude: (where.lonDeg * Math.PI) / 180, elevation: typeof where.padElevation === 'number' ? where.padElevation : 0 }, fromUt: UT, toUt: UT + 30 * 86_400 };
    const proximity: PlanRequest = { kind: 'proximity', ut: UT, lostDistance, target: { kind: 'state', id: 'bravo', bodyId: home, ...circling(430_000, 1.0, 0.08) }, targetRevision: 11, vessel: { id: 'alpha', revision: 7, bodyId: home, ...circling(400_000, 0.95, 0), nodes: [] }, fromUt: UT, duration: 5400, samples: 181 };
    const post = async (request: unknown, token: string | null): Promise<{ status: number; json: { ok?: boolean; cached?: boolean; computeMs?: number; result?: unknown; error?: { name: string; message: string } } }> => {
      const res = await fetch(`${endpoints().api[0]}/api/plan`, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: typeof request === 'string' ? request : encodePlan(request) });
      const text = await res.text();
      return { status: res.status, json: text.length > 0 ? revivePlan(JSON.parse(text)) : {} };
    };

    // WITHOUT A SESSION THAT IS ONLINE: 401, and the thread is not started for it.
    expect((await post(windows, null)).status).toBe(401);
    expect((await post(windows, 'no-such-token')).status).toBe(401);
    expect((await ops()).planning.started).toBe(0);

    const ann = await WireClient.create(`PLAN${Date.now() % 100000}`, health.buildId, first.defsHash);
    ann.connect();
    await ann.untilOnline(15_000);
    const bob = await WireClient.create(`PLBN${Date.now() % 100000}`, health.buildId, first.defsHash);
    bob.connect();
    await bob.untilOnline(15_000);

    // THE FIRST PLAN STARTS THE THREAD; the answer is what this process computes from the same request, to the byte.
    const system = createBodySystem(defs);
    const t0 = performance.now();
    const a1 = await post(windows, ann.token);
    const firstMs = performance.now() - t0;
    expect(a1.status).toBe(200);
    expect(a1.json).toMatchObject({ ok: true, cached: false });
    expect(encodePlan(a1.json.result)).toBe(encodePlan(computePlan(system, windows)));
    const p1 = await post(proximity, ann.token);
    expect(p1.json).toMatchObject({ ok: true, cached: false });
    expect(encodePlan(p1.json.result)).toBe(encodePlan(computePlan(system, proximity)));
    // THE SAME REQUEST AGAIN is the cache's; ANOTHER ACCOUNT's same request is computed again.
    const t1 = performance.now();
    const a2 = await post(windows, ann.token);
    const cachedMs = performance.now() - t1;
    expect(a2.json).toMatchObject({ ok: true, cached: true });
    expect(encodePlan(a2.json.result)).toBe(encodePlan(a1.json.result));
    expect((await post(windows, bob.token)).json).toMatchObject({ ok: true, cached: false });
    // WHAT IS NO REQUEST: 400 with its sentence, nothing computed.
    const bad = await post({ kind: 'proximity', ut: UT, lostDistance, target: null, targetRevision: 0, vessel: { id: 'v', revision: 1, bodyId: home, ...circling(400_000, 0, 0), nodes: [] }, fromUt: UT, duration: 100, samples: 5000 }, ann.token);
    expect(bad.status).toBe(400);
    expect(bad.json).toMatchObject({ ok: false, error: { name: 'PlanningRequestError' } });

    const after = await ops();
    console.log(`the planning endpoint on the stack (${servedCommit().slice(0, 8)}): ${JSON.stringify({ firstAnswerMs: Math.round(firstMs), cachedAnswerMs: Math.round(cachedMs * 10) / 10, computeMsOfTheWindows: a1.json.computeMs, computeMsOfTheProximity: p1.json.computeMs, planning: after.planning })}`);
    expect(after.planning).toMatchObject({ running: true, started: 1, requests: 5, answered: 5, unavailable: 0 });
    expect(after.planning.cache).toMatchObject({ requests: 5, hits: 1, refused: 1, entries: 3 });
    // The pilots' links stood through it.
    expect(ann.online).toBe(true);
    expect(bob.online).toBe(true);
    ann.stop();
    bob.stop();
  }, 180_000);
});

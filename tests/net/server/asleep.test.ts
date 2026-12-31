/**
 * THE SLEEPING SERVER, a real game process on the host stack, combined shape: a pilot flies and leaves; the process
 * ends its isolate and gives the memory back; the next socket finds the universe where its clock says it is; a parked ship
 * that meets the air gets the server up in time with nobody there; neither a drain while it sleeps nor a database that is away
 * then, or during a wake, loses anything.
 *
 *   STACK_NAME=asleep NET=1 STACK_GAME_IDLE_RELEASE_S=20 npm run stack -- --fresh -- npx vitest run tests/net/server/asleep.test.ts
 */
import { describe, expect, it } from 'vitest';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import { loadLibrary } from '../../../tools/sim/realWorld';
import { WireClient } from './client';
import { lastLogged, ops, SCENARIO, seed, type Ops } from './script';
import { control, endpoints, pgRestart, sleep, until } from './stack';

const RELEASE_S = Number(process.env.STACK_GAME_IDLE_RELEASE_S ?? 600);

type Seen = Ops & { idle: { level: string; memoryBytes: { awake: number | null; asleep: number | null }; wakesFor: { upMs: number; kind: string } | null; lastWake: { why: string; ms: number } | null } };
const seen = async (): Promise<Seen> => (await ops()) as Seen;
const mb = (bytes: number): number => Math.round(bytes / 1e6);

/** The live tick the lobby states, and the wall clock when it was read, s. */
async function clock(): Promise<{ tick: number; atS: number }> {
  const t0 = Date.now();
  const doc = (await (await fetch(`${endpoints().pub[0]}/status.json`)).json()) as { liveTick: number };
  // (A page starts its menu's scene at this tick, and no scene starts between two.)
  expect(Number.isInteger(doc.liveTick)).toBe(true);
  return { tick: doc.liveTick, atS: (t0 + Date.now()) / 2000 };
}

/** An orbit whose ship is in the air 240 s after the seeding. */
const DOOMED = { bodyId: 'earth', periapsisAltitude: 20_000, apoapsisAltitude: 400_000, inclinationDeg: 20, lanDeg: 0, argPeDeg: 0, trueAnomalyDeg: 273.6 };

describe('the server with nobody on it: combined shape, host stack', () => {
  it('is deployed while it sleeps, and the universe goes on from the moment the old process let go', async () => {
    await until('the game process active', async () => (await seen()).state === 'active', 60_000, 200);
    await until('the server asleep', async () => (await seen()).idle.level === 'asleep', (RELEASE_S + 60) * 1000, 1000);
    await sleep(5000);
    const before = await clock();
    const stop = Date.now();
    await control('stop', 'game');
    const stopped = Date.now();
    await control('start', 'game');
    await until('the new process active', async () => {
      try {
        return (await seen()).state === 'active';
      } catch {
        return false;
      }
    }, 120_000, 500);
    const s = await seen();
    const after = await clock();
    // Up-time stood while no process ran, and at no other time.
    const lostS = after.atS - before.atS - (after.tick - before.tick) / TICKS_PER_SECOND;
    console.log(JSON.stringify({ stopMs: stopped - stop, outageMs: s.ready!.outageMs, lostS }));
    expect(lostS).toBeGreaterThan(-1);
    expect(lostS).toBeLessThan((s.ready!.outageMs + 1000) / 1000);
    expect(s.ready).toMatchObject({ restored: true });
  }, (RELEASE_S + 300) * 1000);

  it('is up for a page that opens, and goes on when the database was away asleep or in the middle of a wake', async () => {
    const at = async (level: string, withinS: number): Promise<Seen> => {
      let s = await seen();
      await until(`the server ${level}`, async () => ((s = await seen()), s.state === 'active' && s.idle.level === level), withinS * 1000, 200);
      return s;
    };
    const page = async (): Promise<number> => (await fetch(`${endpoints().api[0]}/wake`)).status;
    await until('the game process active', async () => (await seen()).state === 'active', 60_000, 200);
    const first = await at('asleep', RELEASE_S + 200);
    const before = await clock();

    expect(await page()).toBe(204);
    expect((await at('awake', 20)).idle.lastWake).toMatchObject({ why: 'page' });

    await at('asleep', RELEASE_S + 60);
    const asleep = await pgRestart('fast', 6000);
    await at('asleep', 30);
    expect(await page()).toBe(204);
    await at('awake', 20);

    await at('asleep', RELEASE_S + 60);
    const waking = pgRestart('immediate', 8000);
    await sleep(800);
    void page();
    await sleep(3000);
    expect((await seen()).idle.level).toBe('waking');
    await waking;
    const last = await at('awake', 60);
    // (Read asleep, as the first reading was: awake, the document is as old as its interval.)
    await at('asleep', RELEASE_S + 60);
    const after = await clock();
    const lostS = after.atS - before.atS - (after.tick - before.tick) / TICKS_PER_SECOND;
    console.log(JSON.stringify({ awayAsleepMs: asleep.ms, wake: last.idle.lastWake, lostS }));
    // The same process throughout, and its clock never stood.
    expect(last.instance).toBe(first.instance);
    expect(Math.abs(lostS)).toBeLessThan(1);
  }, (5 * RELEASE_S + 600) * 1000);

  it('sleeps with the memory given back, is up for a socket and for a timer, and loses no second', async () => {
    const report: Record<string, unknown> = { releaseS: RELEASE_S };
    const defs = await loadLibrary();
    const scenario = defs.scenarios[SCENARIO]!;
    await until('the game process active', async () => (await seen()).state === 'active', 60_000, 200);
    const first = await seen();
    const { buildId } = (await (await fetch(`${endpoints().api[0]}/healthz`)).json()) as { buildId: string };
    const online = async (tag: string): Promise<{ client: WireClient; ms: number }> => {
      const client = await WireClient.create(`${tag}${Date.now() % 100000}`, buildId, first.defsHash);
      client.connect();
      return { client, ms: Math.round(await client.untilOnline(30_000)) };
    };
    const asleep = async (withinS: number): Promise<Seen> => {
      let s = await seen();
      await until('the server asleep', async () => ((s = await seen()), s.idle.level === 'asleep'), withinS * 1000, 1000);
      return s;
    };

    // A pilot on a pad: the ground of the site and an island are in memory.
    const one = await online('SLPA');
    expect(await one.client.spawn({ vehicleId: scenario.vehicle, site: scenario.site, pad: scenario.pad!, slot: { kind: 'live' }, name: 'A' })).toMatchObject({ ok: true });
    await sleep(15_000);
    const busy = await seen();
    const before = await clock();
    one.client.stop();
    const left = performance.now();
    await asleep(RELEASE_S + 200);
    report.asleepAfterS = Math.round((performance.now() - left) / 1000);
    await sleep(20_000);
    const night = await seen();
    report.memoryMB = { busy: mb(busy.memory.rssBytes), justBefore: mb(night.idle.memoryBytes.awake!), asleep: mb(night.memory.rssBytes), asleepHeap: mb(night.memory.heapUsedBytes), asleepBuffers: mb(night.memory.arrayBuffersBytes) };
    expect(mb(night.memory.rssBytes)).toBeLessThan(200);
    // Its documents go on: the lobby's clock is the universe's.
    const during = await clock();
    expect((during.tick - before.tick) / TICKS_PER_SECOND).toBeCloseTo(during.atS - before.atS, 0);
    expect((await fetch(`${endpoints().api[0]}/readyz`)).status).toBe(200);

    // SOMEBODY COMES.
    const two = await online('SLPB');
    report.onlineFromAsleepMs = two.ms;
    const up = await seen();
    report.wake = up.idle.lastWake;
    expect(up.idle).toMatchObject({ level: 'awake', lastWake: { why: 'socket' } });
    expect(up.ready).toMatchObject({ restored: true, outageMs: 0 });
    const after = await clock();
    expect((after.tick - before.tick) / TICKS_PER_SECOND).toBeCloseTo(after.atS - before.atS, 0);

    // A SHIP THAT WILL FALL, AND NOBODY THERE. (The pilot's seat is held for them for a while first.)
    two.client.stop();
    await asleep(RELEASE_S + 200);
    const [ship] = await seed([{ form: 'vehicles', orbit: DOOMED, crafts: [{ vehicleId: 'solstice-kestrel', stagesAlreadyFired: 4, ownerId: null, name: 'Falling' }] }]);
    expect((await seen()).idle.lastWake).toMatchObject({ why: 'operator' });
    const again = await asleep(RELEASE_S + 60);
    expect(again.idle.wakesFor?.kind).toBe('fateDue');
    // (With a ship to come up for the ground is still loaded when the isolate ends: that memory is given back too.)
    await sleep(20_000);
    report.againMB = mb((await seen()).memory.rssBytes);
    expect(report.againMB).toBeLessThan(200);
    await until('the server up for the falling ship', async () => (await seen()).idle.level === 'awake', 300_000, 1000);
    const woken = await seen();
    report.timerWake = { ...woken.idle.lastWake, aheadOfTheTimerS: Math.round((again.idle.wakesFor!.upMs - woken.universe!.upMs) / 1000) };
    expect(woken.idle.lastWake).toMatchObject({ why: 'timer' });
    expect(woken.universe!.upMs).toBeLessThan(again.idle.wakesFor!.upMs - 30_000);
    await until('the falling ship flown by an island', async () => ((await seen()).islands ?? []).some((i) => i.members.includes(ship!.vesselId)), 120_000, 1000);
    report.log = { sleep: lastLogged('sleep'), wake: lastLogged('wake') };
    console.log(JSON.stringify(report, null, 1));
  }, (2 * RELEASE_S + 1500) * 1000);
});

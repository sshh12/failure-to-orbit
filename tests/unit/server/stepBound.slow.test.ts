/**
 * THE RULES' BOUND OF AN ISLAND'S STEP IS IN EFFECT ON THE SERVER (request server-persistence-17; contact-docking's
 * review 2, finding 4, line D: "the host's bound is not passed by the server"). The shard makes every host it runs
 * a host of a shared universe (`HostOptions.shared`, server/shard/core.ts and server/shard/seam.ts), and such a
 * host reads the rules' `contact.islandWorkPerTick` (a bucket: an island steps only while its allowance covers
 * its next step, a step never cut; the universe's b217ab55) where the caller states none - the shard states none.
 * (Builder 16 kept this case out of the tree while request universe-directory-42 was open; builder 17 brings it in
 * with the change, on the universe's 95d260b8.)
 *
 * THE SCENE is the review's 200 pieces each LAUNCHED AS A CRAFT (tools/sim/pileCost.ts `PILE_SCENES=review`;
 * nothing may be welded: about 2,540 units of cost a step against the rules' 833 a tick - request universe-directory-49 C;
 * it was about 3,500 of F17's count against 69), entered BY VALUE into the
 * shard's host 60 m ahead of Ann's ship along its track, as the universe's tests/universe/step-bound.test.ts
 * enters it beside its pilot (its lattice, drift and spin). Ann's ship is a parked capsule of the operator's
 * seeding step on a circular orbit of 400 km; she attaches to it. Bob launches from a pad of Ka Lae and flies
 * under thrust: a second island with a pilot. Everything else is the shard as a session finds it: the default
 * rules, the passes of the rig at the control rate, the batches durable at once. THE CORE IN THIS ISOLATE (the
 * pile is entered at its host, which a core in a worker keeps behind the thread: the case is flown in one shape).
 *
 *   on time         BOB'S ISLAND STANDS AT ITS DUE TICK AFTER EVERY PASS and is never behind (counts: the plan's
 *                   due tick against the island's tick, no clock)
 *   THE LAW         in ANY window of N passes the work of the pile's island is at most the N passes' allowances
 *                   and one step (the larger of a pass's allowance and the dearest step of the flight); the pile
 *                   steps once in many passes; its island is BEHIND (U18) and ANN IS TOLD: the directory's notice
 *                   "Behind: this island cannot hold real time" is in her session's stream
 *   THE TWIN        the same flight with the universe's `host.work.rules` switched off (a host that reads no bound:
 *                   the shard as it was before this request): the pile's island is stepped to its due tick at every
 *                   pass, never behind, and the law is red
 *
 * The milliseconds of a pass are printed, never asserted.
 */
import { describe, expect, it } from 'vitest';
import type { ClientMessage, ServerMessage } from '@/core/contracts/net';
import type { IslandPlan } from '@/core/contracts/universe';
import { Prng } from '@/core/math/hash';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { workOf, type UniverseHost } from '@/universe/host';
import { switchRulesOff } from '@/universe/ruleSwitch';
import { debrisOf, shedPieces } from '../docking/wreckScenes';
import { setup } from '../sim-island/helpers';
import { loadLibrary } from '../session/fixtures';
import { makeRig } from './rig';

const SITE = 'ka-lae';
const LEAD = 18;
const TPS = 120;
const PILE = 200;
const MEASURED = 90;
const BEHIND_TEXT = 'Behind: this island cannot hold real time';

/** One call of the host's executor by the shard's pass (`LaneExecutor.pass` -> `UniverseHost.runAwaited`). */
interface Call {
  upTick: number;
  /** The pile's island (Ann's): its id, its tick before and after, its due tick, the work and the steps of the call, its members, whether it is behind after. */
  pile: { id: string; before: number; tick: number; due: number; work: number; steps: number; members: number; behind: boolean } | null;
  /** Bob's island after the call: its tick, its due tick, whether it is behind. */
  bob: { tick: number; due: number; behind: boolean } | null;
  ms: number;
}

interface Flown {
  perTick: number;
  calls: Call[];
  /** The calls from the one in which the pile's island first held the pile and Bob flew, MEASURED of them. */
  measured: Call[];
  told: string[];
  liveLag: number;
}

const settled = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

async function flight(boundOff: boolean): Promise<Flown> {
  const restore = boundOff ? switchRulesOff(['host.work.rules']) : (): void => undefined;
  try {
    const defs = await loadLibrary();
    const bodyId = defs.sites[SITE]!.bodyId;
    const a = await makeRig(null, { rules: 'default', shape: 'one' });
    expect(a.shape).toBe('one');
    const host = (a.core as unknown as { host: UniverseHost }).host;
    const perTick = a.last('ready')!.rules.contact.islandWorkPerTick;
    const step = async (): Promise<void> => {
      await a.run(1 / 30 - 0.001);
      await settled();
    };
    let annVessel = '';
    let bobVessel = '';
    // THE SHARD'S PASS, SEEN WHERE IT CALLS THE HOST: the islands' ticks, work and steps around each call, and the plans it worked from.
    const calls: Call[] = [];
    const runAwaited = host.runAwaited.bind(host);
    host.runAwaited = async (budget, options) => {
      const islandOf = (vesselId: string): string | null => (vesselId === '' ? null : (host.vesselOf(vesselId)?.islandId ?? null));
      const pileId = islandOf(annVessel);
      const ph = pileId === null ? null : host.islands.get(pileId)!;
      const contact = a.last('ready')!.rules.contact;
      const work0 = ph ? workOf(ph.island, contact) : 0;
      const steps0 = ph ? ph.island.counters.steps : 0;
      const before = ph ? ph.island.tick : 0;
      const t0 = performance.now();
      const plans: IslandPlan[] = await runAwaited(budget, options);
      const ms = performance.now() - t0;
      const due = (id: string | null): number => plans.find((p) => p.islandId === id)?.dueTick ?? Number.NaN;
      const ph2 = pileId === null ? undefined : host.islands.get(pileId);
      const bobId = islandOf(bobVessel);
      const bh = bobId === null ? undefined : host.islands.get(bobId);
      calls.push({
        upTick: Math.floor((budget.upMs * TPS) / 1000),
        pile: ph && ph2 === ph ? { id: pileId!, before, tick: ph.island.tick, due: due(pileId), work: workOf(ph.island, contact) - work0, steps: ph.island.counters.steps - steps0, members: ph.island.members.length, behind: ph.behind } : null,
        bob: bh ? { tick: bh.island.tick, due: due(bobId), behind: bh.behind } : null,
        ms,
      });
      return plans;
    };

    // Two sessions; Bob is seated on a pad of the site.
    a.tell({ t: 'open', session: 1, accountId: 'acc-1', callsign: 'ANN', token: 'tok-1', resume: false }, { t: 'open', session: 2, accountId: 'acc-2', callsign: 'BOB', token: 'tok-2', resume: false });
    for (let k = 0; k < 6; k++) await step();
    a.client(2, { type: 'subscribe', change: { padSites: [SITE] } }, { type: 'spawn', reqId: 1, request: { vehicleId: 'meridian-lunar', site: SITE, pad: 'lc-1', slot: { kind: 'live' }, name: 'Bob' } });
    for (let k = 0; k < 15; k++) await step();
    // (A launch is booked before its seat and seated by the directory's effect - request universe-directory-45 way (a).)
    const seat = a.seat(2, 1);
    bobVessel = (seat?.result as { vesselId?: string } | undefined)?.vesselId ?? '';
    expect(bobVessel, 'Bob is seated on his pad').not.toBe('');

    // BOB LIFTS OFF and flies under thrust from here on: a lever sample every pass.
    const t0 = await a.liveTick();
    let seq = 0;
    const lever = (k: number): ClientMessage => ({ type: 'input', samples: [{ seq: ++seq, applyTick: t0 + LEAD + 4 * k, sasHold: null, throttle: 255, pitch: 0, yaw: 0, roll: 0, tx: 0, ty: 0, tz: 0 }] });
    a.client(2, lever(0), { type: 'command', cmdId: 1, tick: t0 + LEAD, command: { kind: 'stage' } });
    let k = 0;
    const fly = async (): Promise<void> => {
      await step();
      a.client(2, lever(++k));
    };

    // ANN'S SHIP: a parked capsule of the seeding step on a circular orbit of 400 km.
    const seeded = await a.seed({ form: 'vehicles', orbit: { bodyId, periapsisAltitude: 400_000, apoapsisAltitude: 400_000, inclinationDeg: 20, lanDeg: 0, argPeDeg: 0, trueAnomalyDeg: 60 }, crafts: [{ vehicleId: 'solstice-kestrel', stagesAlreadyFired: 4, ownerId: 'acc-1', name: 'Ann' }] });
    const made = seeded.made[0]!;
    if (!made.ok) throw new Error(`the seed of Ann's ship was refused: ${made.error}`);
    annVessel = made.vesselId;
    // THE PILE, BY VALUE, 60 m AHEAD OF HER SHIP ALONG ITS TRACK (step-bound.test.ts's lattice in the ship's own
    // frame: radial, along the track, normal), at the tick her ship's far object was born at.
    const far = host.farObject(annVessel);
    if (!far) throw new Error('Ann\'s seeded ship is not in a far set of the host');
    const ship = far.object.vessel;
    const radial = v3.normalize(ship.r);
    const track = v3.normalize(v3.sub(ship.v, v3.scale(radial, v3.dot(ship.v, radial))));
    const normal = v3.cross(radial, track);
    const local = (p: Vec3): Vec3 => v3.add(v3.add(v3.scale(radial, p.x), v3.scale(track, p.y)), v3.scale(normal, p.z));
    // (The whole scene turned with the frame - places, attitudes and spins - so the pieces touch as they do in step-bound.test.ts.)
    const turn = quat.fromBasis(radial, track, normal);
    const light = shedPieces(setup(defs)).filter((p) => p.mp.mass <= 5000);
    const rng = new Prng(2026);
    for (let n = 0; n < PILE; n++) {
      const at = { x: 8 * (n % 10), y: 60 + 8 * (Math.floor(n / 10) % 10), z: 8 * Math.floor(n / 100) };
      const dv = { x: 0.6 * (rng.next() - 0.5), y: 0.6 * (rng.next() - 0.5), z: 0.6 * (rng.next() - 0.5) };
      const spin = { x: 0.2 * (rng.next() - 0.5), y: 0, z: 0.2 * (rng.next() - 0.5) };
      const v = debrisOf(light[n % light.length]!, `ship-${String(n).padStart(3, '0')}`, v3.zero(), dv, spin);
      v.r = v3.add(ship.r, local(at));
      v.v = v3.add(ship.v, local(dv));
      v.q = quat.normalize(quat.mul(turn, v.q));
      v.w = local(v.w);
      v.crafts[0]!.parent = null;
      v.crafts[0]!.craftId = `ship${n}`;
      v.id = `ship${n}`;
      host.enter(v, far.object.bodyId, far.object.bornTick);
    }
    // ANN ATTACHES to her ship: her island is made, and the pile is admitted into it.
    a.client(1, { type: 'attach', reqId: 2, vesselId: annVessel, clockId: null });
    let from = -1;
    for (let n = 0; n < 60 && from < 0; n++) {
      await fly();
      const last = calls.at(-1);
      if (last?.pile && last.pile.members > PILE && last.bob) from = calls.length;
    }
    if (from < 0) throw new Error(`Ann's island never held the pile within two seconds of her attach (${JSON.stringify(calls.at(-1))})`);
    // (From the call after the one that admitted it: the island's bucket was opened there.)
    while (calls.length < from + MEASURED) await fly();
    const measured = calls.slice(from, from + MEASURED);
    const told = ((a.messages.get(1) ?? []) as ServerMessage[]).filter((m): m is Extract<ServerMessage, { type: 'notice' }> => m.type === 'notice').map((m) => m.text);
    const lastPile = host.islands.get(measured.at(-1)!.pile!.id)!;
    const liveLag = (await a.liveTick()) - lastPile.island.tick;
    return { perTick, calls, measured, told, liveLag };
  } finally {
    restore();
  }
}

/** The allowance of each measured call: the rules' number for every tick of the shard's up-time since the call before. */
function allowances(f: Flown): number[] {
  const at = f.calls.indexOf(f.measured[0]!);
  return f.measured.map((c, i) => f.perTick * Math.max(0, c.upTick - f.calls[at + i - 1]!.upTick));
}

/** THE LAW over every window of the measured calls; returns the first window that breaks it (null: none) and the dearest step. */
function law(f: Flown): { broken: string | null; step: number } {
  const given = allowances(f);
  const step = Math.max(...f.measured.map((c) => (c.pile!.steps > 0 ? c.pile!.work / c.pile!.steps : 0)), ...given);
  const work = [0];
  const sum = [0];
  for (const [i, c] of f.measured.entries()) {
    work.push(work[i]! + c.pile!.work);
    sum.push(sum[i]! + given[i]!);
  }
  for (let i = 0; i < f.measured.length; i++) {
    // (+1e-6: the work is in the rules' units of cost, sums of weighed counts in floating point.)
    for (let j = i + 1; j <= f.measured.length; j++) if (work[j]! - work[i]! > sum[j]! - sum[i]! + step + 1e-6) return { broken: `passes ${i} to ${j - 1}: work ${work[j]! - work[i]!} against ${sum[j]! - sum[i]!} given and a step of ${step}`, step };
  }
  return { broken: null, step };
}

const says = (f: Flown): string => {
  const m = f.measured;
  const steps = m.reduce((n, c) => n + c.pile!.steps, 0);
  const ms = m.map((c) => c.ms).sort((x, y) => x - y);
  return `the pile's island ${m[0]!.pile!.id}, ${m[0]!.pile!.members} members: ${steps} steps in ${m.length} passes (at ${m.flatMap((c, i) => (c.pile!.steps > 0 ? [`${i}x${c.pile!.steps}`] : [])).join(' ')}), work of a stepping pass ${[...new Set(m.filter((c) => c.pile!.steps > 0).map((c) => c.pile!.work))].join(' ')}, behind after ${m.filter((c) => c.pile!.behind).length} of ${m.length}, ${f.liveLag} ticks short of the live clock at the end; Bob at his due tick after ${m.filter((c) => c.bob && c.bob.tick === c.bob.due && !c.bob.behind).length} of ${m.length}; told ${JSON.stringify(f.told)}; the host's call ms median ${ms[Math.floor(ms.length / 2)]!.toFixed(1)}, largest ${ms.at(-1)!.toFixed(1)} (not asserted)`;
};

describe('the rules\' bound of an island\'s step on the server (request server-persistence-17)', () => {
  it('THE REVIEW\'S 200 CRAFT IN ONE PILE BESIDE ANN, BOB FLYING FROM A PAD, THE BOUND IN COST (833 units a tick, a unit a microsecond of a step on the development core; the pile\'s step weighs more than two ticks\' allowance): Bob\'s island at its due tick after every pass; the pile\'s island steps at most once a pass of four ticks (in any window of N passes its work is at most N allowances and one step), is behind, and Ann is told in her session\'s stream; THE TWIN, `host.work.rules` off: the pile stepped to its due tick every pass and the law red', async () => {
    const on = await flight(false);
    console.log(`the shard's host bounded: ${says(on)}`);
    // (Restated by the universe's builder F22 with the lead's leave, the server's lane having no builder: request
    // universe-directory-49 C restated the default from 69 of F17's count to 833 in units of cost.)
    expect(on.perTick, 'the rules\' number in force: 833 units of cost a tick').toBe(833);
    // BOB ON TIME: never behind, and after every pass at his due tick - or, while his island is on rails (on his pad
    // before the stage), short of it by less than a stride of the canonical cut (4 ticks at rate 1), which a shared
    // host also lands its islands on (the universe's fde74d64: "on time, not behind").
    for (const [i, c] of on.measured.entries()) {
      expect(c.bob!.behind, `pass ${i}: Bob's island not behind`).toBe(false);
      expect(c.bob!.due - c.bob!.tick, `pass ${i}: Bob's island at its due tick or short of it by less than a stride`).toBeGreaterThanOrEqual(0);
      expect(c.bob!.due - c.bob!.tick, `pass ${i}: Bob's island at its due tick or short of it by less than a stride`).toBeLessThan(4);
    }
    expect(on.measured.filter((c) => c.bob!.tick === c.bob!.due).length, 'Bob at his due tick exactly once he flies').toBeGreaterThan(MEASURED - 10);
    // ONE ISLAND HOLDS THE PILE THROUGHOUT, and THE LAW holds in every window.
    expect(new Set(on.measured.map((c) => c.pile?.id)).size).toBe(1);
    const { broken, step } = law(on);
    expect(broken).toBeNull();
    // THE PILE IS HELD BY ITS COST (request universe-directory-49 C): a step of the pile weighs more than two ticks' allowance
    // (about 2,540 units by the rules' weights), so it makes at most one step in a pass of four ticks: fewer steps than half
    // the ticks its passes asked. (Under F17's count and 69 a tick it weighed more than ten passes' allowance and stepped
    // once in many passes.)
    void step;
    const pileStep = Math.max(...on.measured.map((c) => (c.pile!.steps > 0 ? c.pile!.work / c.pile!.steps : 0)));
    expect(pileStep, 'the pile\'s step in units of cost').toBeGreaterThan(2 * on.perTick);
    const asked = on.measured.reduce((n, c) => n + Math.max(0, c.pile!.due - c.pile!.before), 0);
    expect(on.measured.reduce((n, c) => n + c.pile!.steps, 0), `the pile's steps against the ${asked} ticks its passes asked`).toBeLessThan(asked / 2);
    // BEHIND BY THE RULE, AND ANN IS TOLD.
    expect(on.measured.some((c) => c.pile!.behind)).toBe(true);
    expect(on.liveLag).toBeGreaterThan(MEASURED);
    expect(on.told).toContain(BEHIND_TEXT);

    // THE TWIN: no bound read - the pile's island never behind and on time every pass (at its due tick, or within a
    // stride of the canonical cut's grid of it, 4 ticks at rate 1: a shared host lands its islands on that grid, the
    // universe's fde74d64), Ann never told; the law red.
    const off = await flight(true);
    const offsets = off.measured.map((c) => c.pile!.tick - c.pile!.due);
    console.log(`THE TWIN, host.work.rules off: ${says(off)}; the pile's tick less its due tick after each pass: ${[...new Set(offsets)].sort((x, y) => x - y).map((d) => `${d} x${offsets.filter((o) => o === d).length}`).join(', ')}`);
    for (const [i, c] of off.measured.entries()) {
      expect(c.pile!.behind, `twin pass ${i}: the pile's island not behind`).toBe(false);
      expect(Math.abs(c.pile!.tick - c.pile!.due), `twin pass ${i}: the pile's island within a stride of its due tick`).toBeLessThanOrEqual(4);
    }
    expect(off.told).not.toContain(BEHIND_TEXT);
    expect(law(off).broken).not.toBeNull();
  }, 600_000);
});

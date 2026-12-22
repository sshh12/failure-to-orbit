/**
 * The measured lines of the acceptance: screening time for one orbit change against 10,000 passive objects
 * in one shell, chain extension cost, directory memory per passive vessel, a reservation decision (under
 * 5 ms). The numbers are printed; only the bound the brief states is asserted, with what guards a
 * regression by an order of magnitude.
 */
import v8 from 'node:v8';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { v3 } from '@/core/math/vec3';
import { createChain, extendChain, type ScreenCounters } from '@/sim/orbit/conjunction';
import { VesselRec } from '@/universe/records';
import { screenVessel } from '@/universe/screening';
import { orbiter } from '../unit/sim-island/helpers';
import { MemoryStorage } from '@/universe/memory';
import { DAY, TPS, YEAR, beside, circular, craft, crossing, debris, fly, rig, ship, type Rig } from './fixtures';
import { CAPSULE, hostRig } from './hostRig';

v8.setFlagsFromString('--expose-gc');
const gc = vm.runInNewContext('gc') as () => void;

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** 10,000 pieces of debris in one shell: 7,000 km +- 10 km, every plane, each a little eccentric so that its radial band holds the shell. */
function shell(rg: Rig, count: number, seed = 5): void {
  const next = rng(seed);
  for (let i = 0; i < count; i++) {
    const s = circular(rg.mu, 7_000_000 + (next() - 0.5) * 20_000, next() * Math.PI, next() * 2 * Math.PI, next() * 2 * Math.PI);
    const v = v3.scale(s.v, 1 + (next() - 0.5) * 0.006);
    rg.u.addPassive({ id: `d${i}`, kind: 'debris', crafts: [craft(`d${i}`, null, { command: false })], tick: rg.u.liveTick(), bodyId: rg.earth, landed: false, r: s.r, v, radius: 2, massKg: 400 }, null);
  }
}

describe('measured: the neighbour list (ARCHITECTURE 7.3; hand-off 1.L)', () => {
  it('the scan of every passive row about the body, with 10,000 passive rows and 1, 100 and 1,000 islands: per scan and as a share of one core at the refresh', async () => {
    const lines: string[] = [];
    for (const [where, altitude] of [['inside the shell of the 10,000', 629_000], ['400 km below it', 229_000]] as const) {
      for (const count of [1, 100, 1000]) {
        const rg = await hostRig(undefined, { padDuties: false });
        shell(rg, 10_000);
        const radius = rg.system.body(rg.earth).radius + altitude;
        const next = rng(3);
        // Real islands, each one coasting pilot's capsule, spread round the orbit.
        const ids: string[] = [];
        for (let i = 0; i < count; i++) {
          const angle = next() * 2 * Math.PI;
          const vessel = orbiter(rg.defs, `p${i}`, CAPSULE, rg.mu, radius);
          const speed = Math.sqrt(rg.mu / radius);
          vessel.r = { x: radius * Math.cos(angle), y: radius * Math.sin(angle), z: 0 };
          vessel.v = { x: -speed * Math.sin(angle), y: speed * Math.cos(angle), z: 0 };
          for (const c of vessel.crafts) c.ownerId = `a${i}`;
          rg.u.account(`a${i}`);
          rg.host.enter(vessel, rg.earth, rg.u.liveTick());
          ids.push(rg.seat(`a${i}`, `p${i}`).islandId);
        }
        // Each island's list is made once (compiled code), then timed.
        for (const id of ids.slice(0, 20)) rg.host.neighboursOf(id);
        const t0 = performance.now();
        let listed = 0;
        for (const id of ids) listed += rg.host.neighboursOf(id).length;
        const perScan = (performance.now() - t0) / ids.length;
        const share = (perScan * count) / (rg.u.rules.claim.neighbourRefresh * 1000);
        lines.push(`  ${count} islands ${where}: ${perScan.toFixed(2)} ms a scan, ${(listed / count).toFixed(1)} rows listed an island, ${(share * 100).toFixed(1)} % of one core at a refresh every ${rg.u.rules.claim.neighbourRefresh} s`);
        if (count === 1) expect(perScan).toBeLessThan(200);
      }
    }
    console.log(`the neighbour list, 10,000 passive rows in one shell (7,000 km +- 10 km):\n${lines.join('\n')}`);
  }, 600_000);
});

describe('measured: the merge pass and the approach horizon (ARCHITECTURE 7.3; hand-off 1.L)', () => {
  it('100 and 1,000 islands of one clock in low orbit about one body: the pairs that will merge are found through the grid of the clock\'s islands, and a control tick of merge passes is a small share of one core', async () => {
    const lines: string[] = [];
    for (const count of [100, 1000]) {
      const rg = await hostRig(undefined, { padDuties: false });
      const next = rng(11);
      const ids: string[] = [];
      const place = (i: number, r: { x: number; y: number; z: number }, v: { x: number; y: number; z: number }): void => {
        const vessel = orbiter(rg.defs, `p${i}`, CAPSULE, rg.mu, rg.leo);
        vessel.r = r;
        vessel.v = v;
        for (const c of vessel.crafts) c.ownerId = `a${i}`;
        rg.u.account(`a${i}`);
        rg.host.enter(vessel, rg.earth, rg.u.liveTick());
        ids.push(rg.seat(`a${i}`, `p${i}`).islandId);
      };
      // Two shells 20 km apart, every inclination and phase; and five pairs 3 km apart closing at 800 m/s (outside
      // the join distance of that closing speed, 2.6 km, and inside it within the two seconds the merge rule looks ahead).
      const planted = new Set<string>();
      for (let i = 0; i < count; i++) {
        const s = circular(rg.mu, rg.leo + (i % 2) * 20_000, next() * Math.PI, next() * 2 * Math.PI, next() * 2 * Math.PI);
        if (i < 10 && i % 2 === 1) {
          const mate = rg.host.vesselOf(`p${i - 1}`)!.vessel;
          const along = v3.normalize(mate.v);
          place(i, v3.addScaled(mate.r, along, 3000), v3.addScaled(mate.v, along, -800));
          planted.add(ids[i]!).add(ids[i - 1]!);
        } else place(i, s.r, s.v);
      }
      expect(rg.host.islands.size).toBe(count);
      // One control tick of the host: every island asks for its pairs once.
      const hosted = ids.map((id) => rg.host.islands.get(id)!);
      const t0 = performance.now();
      for (const h of hosted) rg.host.mergePass(h);
      const first = performance.now() - t0;
      // Exactly the planted pairs were told a merge tick: nobody else is near anybody.
      const pending = [...rg.u.islands.values()].filter((r) => r.mergeWith !== null).map((r) => r.id);
      expect(new Set(pending)).toEqual(planted);
      const rounds = 30;
      const t1 = performance.now();
      for (let k = 0; k < rounds; k++) for (const h of hosted) rg.host.mergePass(h);
      const perTick = (performance.now() - t1) / rounds;
      // The executor's whole pass over a tenth of a second (every island coasts): the approach horizon of each rails advance is in it.
      // The executor's whole pass over a tenth of a second (every island coasts): the approach horizon of each
      // rails advance is in it. The first pass makes every island's neighbour list; the second is the steady one.
      rg.time.advance(100);
      const t2 = performance.now();
      rg.host.run({ upMs: rg.time.upMs() });
      const pass = performance.now() - t2;
      rg.time.advance(100);
      const t3 = performance.now();
      rg.host.run({ upMs: rg.time.upMs() });
      const steady = performance.now() - t3;
      const share = (perTick * 30) / 1000;
      lines.push(`  ${count} islands: ${perTick.toFixed(2)} ms for the merge passes of one control tick (${(perTick / count * 1000).toFixed(1)} us an island): ${(share * 100).toFixed(1)} % of one core at 30 control ticks a second (the first tick, cold and with the grid made, ${first.toFixed(1)} ms); all pairs would be ${(count * (count - 1) / 2).toLocaleString('en-US')} looks a pass and ${count} passes a control tick; the executor's WHOLE pass over 0.1 s, every island coasting (the grid made again, formation, the reports, each rails advance with its approach horizon): ${pass.toFixed(0)} ms the first (every neighbour list is made), ${steady.toFixed(0)} ms after`);
      // A few percent of a core at 100 islands; under a fifth of one at 1,000.
      expect(share).toBeLessThan(count <= 100 ? 0.03 : 0.2);
      rg.host.dispose();
    }
    console.log(`the merge pass, islands of one clock in two low shells about one body:\n${lines.join('\n')}`);
  }, 600_000);
});

describe('measured (the acceptance lines)', () => {
  it('screening one orbit change against 10,000 passive objects in one shell', async () => {
    const rg = await rig();
    shell(rg, 10_000);
    const live = rg.u.liveTick();
    const s = circular(rg.mu, 7_000_000, 0.7, 1.3, 0.4);
    // Two of them are put on a crossing with the new orbit, so that the answer is not empty.
    debris(rg, 'crosser-1', crossing(rg, s, live, live + 5 * 3600 * TPS, 4), live, null, null);
    debris(rg, 'crosser-2', crossing(rg, s, live, live + 20 * DAY, 6), live, null, null);
    const mover = ship(rg, 'mover', 'ann', s);
    rg.effects();
    rg.u.flush();
    const lines: string[] = [];
    for (const [label, span] of [['1 day', DAY], ['30 days', 30 * DAY], ['1 year', YEAR]] as const) {
      rg.u.chains.clear();
      const counters: ScreenCounters = { objects: 0, shellPassed: 0, pathPassed: 0, coincidences: 0, refinements: 0 };
      const t0 = performance.now();
      const first = screenVessel(rg.u, mover, null, 'ann', live, live + span, rg.u.rules.time.encounterMargin, counters);
      const cold = performance.now() - t0;
      const t1 = performance.now();
      const again = screenVessel(rg.u, mover, null, 'ann', live, live + span, rg.u.rules.time.encounterMargin);
      const warm = performance.now() - t1;
      expect(again.hits.length).toBe(first.hits.length);
      expect(first.hits.some((h) => h.id === 'crosser-1')).toBe(true);
      if (span >= 30 * DAY) expect(first.hits.some((h) => h.id === 'crosser-2')).toBe(true);
      lines.push(`${label}: ${cold.toFixed(0)} ms with every chain made (${warm.toFixed(0)} ms with the chains resident); ${counters.objects} objects, ${counters.shellPassed} past the shell filter, ${counters.pathPassed} past the path filter, ${counters.coincidences} coincidences, ${counters.refinements} refinements, ${first.hits.length} encounters`);
      expect(cold).toBeLessThan(30_000);
    }
    console.log(`screening one orbit against 10,002 passive objects in one shell\n  ${lines.join('\n  ')}`);
  }, 300_000);

  it('chain extension cost', async () => {
    const rg = await rig();
    const options = { maxPatches: rg.u.rules.time.forecastMaxPatches };
    const head = rg.u.liveTick();
    const time = (state: { r: { x: number; y: number; z: number }; v: { x: number; y: number; z: number } }, toTick: number, n: number): { us: number; patches: number; work: number } => {
      let patches = 0;
      let work = 0;
      const t0 = performance.now();
      for (let i = 0; i < n; i++) {
        const chain = extendChain(rg.system, createChain({ bodyId: rg.earth, ...state }, head), toTick, options);
        patches = chain.patches.length;
        work = chain.work;
      }
      return { us: ((performance.now() - t0) * 1000) / n, patches, work };
    };
    const clear = time(circular(rg.mu, 7_000_000), head + 10 * DAY, 20_000);
    const low = circular(rg.mu, 7_500_000);
    const decaying = time({ r: low.r, v: v3.scale(low.v, 0.93) }, head + DAY, 2000);
    // An ellipse to the Moon's distance, timed for the Moon to be there: across its sphere and back.
    const moonAt = rg.system.stateRelParent(rg.moon, (head + 5 * DAY) / TPS);
    const dir = v3.normalize(moonAt.r);
    const rp = 6_771_000;
    const a = (rp + v3.len(moonAt.r)) / 2;
    const n = v3.normalize(v3.cross(moonAt.r, moonAt.v));
    const lunar = { r: v3.scale(dir, -rp), v: v3.scale(v3.cross(n, v3.scale(dir, -1)), Math.sqrt(rg.mu * (2 / rp - 1 / a))) };
    const lunarHead = Math.round(head + 5 * DAY - Math.PI * Math.sqrt((a * a * a) / rg.mu) * TPS);
    const t0 = performance.now();
    let chain = extendChain(rg.system, createChain({ bodyId: rg.earth, ...lunar }, lunarHead), lunarHead + 3600 * TPS, options);
    const firstPatch = performance.now() - t0;
    const t1 = performance.now();
    chain = extendChain(rg.system, chain, lunarHead + 12 * DAY, options);
    const extended = performance.now() - t1;
    console.log(
      `chain extension\n  a closed orbit clear for ever: ${clear.us.toFixed(2)} us (1 patch, no search)\n  a decaying ellipse to its horizon: ${decaying.us.toFixed(0)} us (${decaying.patches} patch)\n  an ellipse to the Moon: ${firstPatch.toFixed(2)} ms for the first hour; ${extended.toFixed(2)} ms to extend to +12 days (${chain.patches.length} patches, ${chain.work} patch computations in all)`,
    );
    expect(clear.us).toBeLessThan(200);
    expect(extended).toBeLessThan(2000);
  }, 120_000);

  it('directory memory per passive vessel', async () => {
    // (A store that keeps the newest batches and no state: what is measured is the directory, not what a store in the same process holds of it.)
    const rg = await rig(undefined, undefined, new MemoryStorage(4));
    const count = 50_000;
    shell(rg, 1000, 9);
    rg.effects();
    rg.u.flush();
    rg.storage.batches.length = 0;
    gc();
    const before = process.memoryUsage().heapUsed;
    const next = rng(77);
    for (let i = 0; i < count; i++) {
      const s = circular(rg.mu, 7_000_000 + (next() - 0.5) * 400_000, next() * Math.PI, next() * 6.28, next() * 6.28);
      rg.u.addPassive({ id: `m${i}`, kind: 'debris', crafts: [craft(`m${i}`, i % 3 === 0 ? `owner${i % 997}` : null, { command: i % 3 === 0 })], tick: rg.u.liveTick(), bodyId: rg.earth, landed: false, r: s.r, v: s.v, radius: 2, massKg: 400 }, null);
      if (i % 1000 === 999) {
        // What the host does every control tick: the effects are taken and the batch is handed to the store.
        rg.effects();
        rg.u.flush();
        rg.storage.batches.length = 0;
      }
    }
    rg.effects();
    rg.u.flush();
    rg.storage.batches.length = 0;
    gc();
    const perVessel = (process.memoryUsage().heapUsed - before) / count;
    // What a row is stored as: the write-ahead row (`VesselRow`) as JSON, the form a store keeps or sends.
    let stored = 0;
    for (let i = 0; i < 1000; i++) stored += JSON.stringify(rg.u.rowOf(rg.u.vessels.get(`m${i * 50}`)!)).length;
    // Where the bytes are: the same count of each part alone, measured the same way.
    const part = (make: (i: number) => unknown): number => {
      gc();
      const from = process.memoryUsage().heapUsed;
      const keep: unknown[] = new Array(count);
      for (let i = 0; i < count; i++) keep[i] = make(i);
      gc();
      const bytes = (process.memoryUsage().heapUsed - from) / count;
      return keep.length > 0 ? bytes : 0;
    };
    const proto = rg.u.vessels.get('m7')!;
    const none: never[] = [];
    const record = part((i) => {
      const rec = new VesselRec(`r${i}`, 'debris', none, proto.headTick + i, rg.earth, 2, 400.5);
      rec.x = i + 0.5;
      rec.y = i * 1.5 + 0.25;
      rec.z = -i - 0.5;
      rec.vx = i * 0.001 + 0.5;
      rec.vy = 7000.5 + i;
      rec.vz = -0.25 * i - 0.5;
      rec.expiryBaseWallMs = proto.expiryBaseWallMs + i;
      rec.committedUpMs = 1_000_000 + i;
      return rec;
    });
    const crafts = part((i) => [craft(`c${i}`, i % 3 === 0 ? `owner${i % 997}` : null, { command: i % 3 === 0 })]);
    const mapEntry = part((() => {
      const m = new Map<string, number>();
      return (i: number): unknown => m.set(`k${i}`, i);
    })());
    const setEntry = part((() => {
      const s = new Set<string>();
      return (i: number): unknown => s.add(`k${i}`);
    })());
    console.log(`directory memory: ${perVessel.toFixed(0)} bytes per passive vessel (${count} rows of one craft, the row, its craft, its ids and its index entries; no chain is resident). Stored: ${(stored / 1000).toFixed(0)} bytes a row as JSON. Where the memory is, each part alone: the record ${record.toFixed(0)} B (30 fields; a number that is no small integer is a heap number of its own), its craft list ${crafts.toFixed(0)} B (the array, the craft's 10 fields, its id), an entry of the rows' map with its key string ${mapEntry.toFixed(0)} B, an entry of an index set ${setEntry.toFixed(0)} B`);
    expect(rg.u.passiveCount).toBe(count + 1000);
    expect(rg.u.chains.size).toBe(0);
    expect(perVessel).toBeLessThan(1500);
  }, 120_000);

  it('a reservation decision takes under 5 ms, with 10,000 passive objects in the directory', async () => {
    const rg = await rig();
    shell(rg, 10_000);
    const s = circular(rg.mu, 30_000_000);
    ship(rg, 'ferry', 'ann', s);
    const next = rng(21);
    const ids: string[] = [];
    for (let i = 0; i < 300; i++) {
      const id = `near${i}`;
      ids.push(id);
      rg.u.addPassive({ id, kind: 'ship', crafts: [craft(id, `owner${i}`)], tick: rg.u.liveTick(), bodyId: rg.earth, landed: false, ...beside(s, { x: (next() - 0.5) * 900, y: (next() - 0.5) * 900, z: (next() - 0.5) * 900 }), radius: 3, massKg: 9000 }, null);
    }
    fly(rg, 'ann', 'ferry');
    const island = rg.u.islandOf('ferry')!;
    for (const id of ids) expect(rg.u.admit(island.id, id).ok).toBe(true);
    rg.effects();
    let worst = 0;
    let total = 0;
    let granted = 0;
    let first = 0;
    const samples: number[] = [];
    let worstAt = -1;
    const WARM = 20;
    ids.forEach((id, i) => {
      const t0 = performance.now();
      const answer = rg.u.reserve(island.id, island.epoch, id);
      const took = performance.now() - t0;
      if (answer.ok) granted++;
      if (i === 0) first = took;
      // The first decisions of a process run uncompiled code: a server is past them after its first second.
      if (i < WARM) return;
      total += took;
      samples.push(took);
      if (took > worst) {
        worst = took;
        worstAt = i;
      }
    });
    samples.sort((a, b) => a - b);
    const p99 = samples[Math.floor(samples.length * 0.99)]!;
    console.log(`a reservation decision: mean ${((total / (ids.length - WARM)) * 1000).toFixed(1)} us, 99th percentile ${(p99 * 1000).toFixed(0)} us, worst ${(worst * 1000).toFixed(0)} us (decision number ${worstAt}; which one it is and how long it takes moves from run to run) over ${ids.length - WARM} decisions after ${WARM} of warm-up (the very first of the process: ${(first * 1000).toFixed(0)} us); ${granted} granted; 10,300 passive objects in the directory and 300 copies in the island`);
    expect(granted).toBe(ids.length);
    // The slowest sample is a different decision in every run (34 us to 4.7 ms seen): the 99th percentile is the decision.
    expect(p99).toBeLessThan(5);
    expect(total / samples.length).toBeLessThan(1);
  }, 120_000);
});

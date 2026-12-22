/**
 * THE PRODUCT'S OWN PLACES ARE AT REST UNDER THE CRASH LAW (builder 23, the lead's item 2 of 2026-12-08, after 9fbf205a: a part
 * is judged by the WHOLE speed at which it meets the ground, the ground's own turn taken off). A placement on the ground is
 * at rest on the ground: if a start gave a craft a speed against the surface it stands on, the law would judge it now.
 *
 * Through the product's own path (the local session: the scenario's start placed and, for a landed start, set down by
 * `settleLanded`; the real terrain), for ten seconds with the levers neutral:
 *  - a craft on the first pad of EACH PAD CLASS AT BOTH LAUNCH SITES, a vehicle of that class from the fleet's own scenarios
 *    (heavy: the lunar stack of `lunar-direct` IN ITS CLAMPS; medium: `fleet-solstice-kestrel`'s; light:
 *    `fleet-azimuth-pathfinder`'s);
 *  - the lander of `qa-lunar-surface` standing at the Tranquillity target (the Moon's equator turns at 4.6 m/s under it);
 * and THE CAPSULE OF `qa-drogues` flown down under its canopies to the sea and ten seconds on the water.
 * Held: no part destroyed, no joint broken, no leg collapsed, the crew alive, no member removed, every part still there.
 * (The lunar touchdown of the product's own flight is the golden flight's, tests/mission: its state hash is unmoved by the law.)
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary, ScenarioDef } from '@/core/contracts/defs';
import type { SimEvent, SimSnapshot } from '@/core/contracts/sim';
import { createRealTerrain, loadLibrary, makeSim, settleTerrain } from '../session/fixtures';
import { hasTiles } from '../sim-island/lazyGround';

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadLibrary();
}, 240_000);

/** What the law could have judged, in words: one line a thing; empty when the craft is whole and at rest as placed. */
interface Watch {
  judged: string[];
  touchdowns: string[];
  parts: number;
  situation: string;
}

const JUDGED: readonly SimEvent['type'][] = ['partDestroyed', 'jointBroken', 'crewLost', 'missionFailed', 'vesselRemoved', 'explosion'];

function watchOf(s: SimSnapshot, w: Watch): void {
  for (const e of s.events) {
    const x = e as unknown as Record<string, unknown>;
    if (JUDGED.includes(e.type)) w.judged.push(`${e.type} ${e.vesselId} ${String(x['partId'] ?? x['cause'] ?? x['reason'] ?? '')}`);
    if (e.type === 'touchdown') w.touchdowns.push(`${e.partId} at ${e.speed.toFixed(2)} m/s on ${e.surface}`);
    if (e.type === 'splash') w.touchdowns.push(`splash at ${e.speed.toFixed(2)} m/s`);
  }
}

/** The legs that have collapsed and the crews lost, of every vessel of the snapshot. */
function brokenOf(s: SimSnapshot): string[] {
  const out: string[] = [];
  for (const v of s.vessels) {
    for (const p of v.parts) {
      for (const m of p.modules) {
        if (m.type === 'legs') m.broken.forEach((b, l) => b && out.push(`${v.id}: leg ${l} of ${p.instanceId} collapsed`));
        if (m.type === 'command' && m.crew > 0 && !m.crewAlive) out.push(`${v.id}: the crew of ${p.instanceId} lost`);
      }
    }
  }
  return out;
}

/** Ten seconds (1,200 steps) from the start of `sc`, the levers neutral; the events drained every second. */
async function atRest(sc: ScenarioDef, steps = 1200): Promise<Watch & { broken: string[]; partsAtStart: number }> {
  const terrain = await createRealTerrain(defs, { bodies: ['earth', 'moon'] });
  const sim = await makeSim(defs, sc, terrain);
  await settleTerrain(sim);
  const first = sim.snapshot();
  const w: Watch = { judged: [], touchdowns: [], parts: 0, situation: '' };
  watchOf(first, w);
  const partsAtStart = first.vessels.reduce((n, v) => n + v.parts.length, 0);
  for (let k = 0; k < steps; k++) {
    sim.step();
    if (k % 120 === 119) watchOf(sim.snapshot(), w);
  }
  const last = sim.snapshot();
  watchOf(last, w);
  w.parts = last.vessels.reduce((n, v) => n + v.parts.length, 0);
  const a = last.vessels.find((v) => v.id === last.activeVesselId);
  w.situation = a?.situation ?? 'none';
  return { ...w, broken: brokenOf(last), partsAtStart };
}

/** The first pad of `cls` at `site`. */
function padOfClass(site: string, cls: string): string {
  const pad = defs.sites[site]!.pads.find((p) => p.class === cls);
  if (!pad) throw new Error(`no ${cls} pad at ${site}`);
  return pad.id;
}

const CLASSES: readonly (readonly [string, string])[] = [
  ['heavy', 'lunar-direct'],
  ['medium', 'fleet-solstice-kestrel'],
  ['light', 'fleet-azimuth-pathfinder'],
];

describe.skipIf(!hasTiles('earth', 'moon'))("the product's own places stand at rest under the crash law", () => {
  for (const site of ['ka-lae', 'madrakah']) {
    for (const [cls, from] of CLASSES) {
      it(`a ${cls} pad at ${site}: the vehicle of ${from} on it, ten seconds`, async () => {
        const base = defs.scenarios[from]!;
        expect(base.start.kind).toBe('pad');
        const pad = padOfClass(site, cls);
        const sc: ScenarioDef = { ...base, id: `b23-${site}-${cls}`, site, pad };
        const w = await atRest(sc);
        console.log(`${site} ${pad} (${cls}), ${base.vehicle}: ${w.situation}; ${w.parts} of ${w.partsAtStart} parts; judged [${w.judged.join('; ')}]; touchdowns [${w.touchdowns.join('; ')}]; broken [${w.broken.join('; ')}]`);
        expect(w.judged).toEqual([]);
        expect(w.broken).toEqual([]);
        expect(w.parts).toBe(w.partsAtStart);
        expect(w.situation).toBe('prelaunch');
      }, 300_000);
    }
  }

  it('the lander of qa-lunar-surface at the Tranquillity target, set down by the session: ten seconds', async () => {
    const sc = defs.scenarios['qa-lunar-surface']!;
    expect(sc.start.kind).toBe('landed');
    const w = await atRest(sc);
    console.log(`qa-lunar-surface: ${w.situation}; ${w.parts} of ${w.partsAtStart} parts; judged [${w.judged.join('; ')}]; touchdowns [${w.touchdowns.join('; ')}]; broken [${w.broken.join('; ')}]`);
    expect(w.judged).toEqual([]);
    expect(w.broken).toEqual([]);
    expect(w.parts).toBe(w.partsAtStart);
    expect(w.situation).toBe('landed');
  }, 300_000);

  it('the capsule of qa-drogues under its canopies to the sea, and ten seconds on the water', async () => {
    const sc = defs.scenarios['qa-drogues']!;
    const terrain = await createRealTerrain(defs, { bodies: ['earth', 'moon'] });
    const sim = await makeSim(defs, sc, terrain);
    await settleTerrain(sim);
    const w: Watch = { judged: [], touchdowns: [], parts: 0, situation: '' };
    const partsAtStart = sim.peek().vessels.reduce((n, v) => n + v.parts.length, 0);
    // Down: at most an hour of flight (the start is some 7 km up, under the drogues), the events drained every second. THE
    // MAINS AS THE MISSION'S PILOT DEPLOYS THEM (src/pilot/missionPilot.ts `chutes`: the next stage, under 3,200 m, slower
    // than 90 m/s over the surface, the canopies' envelope safe), looked at every tenth of a second.
    let down = -1;
    let mains = false;
    for (let k = 0; k < 3600 * 120; k++) {
      sim.step();
      if (!mains && k % 12 === 11) {
        const s = sim.peek();
        const rd = s.readouts;
        if (rd.altitudeAsl < 3200 && rd.speedSurface < 90 && rd.chuteEnvelope === 'safe' && !s.staging.lockout) {
          sim.commands.stage();
          mains = true;
        }
      }
      if (k % 120 !== 119) continue;
      const s = sim.snapshot();
      watchOf(s, w);
      if (s.vessels.find((v) => v.id === s.activeVesselId)?.situation === 'splashed') {
        down = k;
        break;
      }
    }
    const now = sim.peek();
    const a = now.vessels.find((v) => v.id === now.activeVesselId);
    expect(down, `the capsule reached the water (now ${a?.situation ?? 'no active vessel'}, ${now.vessels.length} vessels; judged [${w.judged.join('; ')}]; touchdowns [${w.touchdowns.join('; ')}])`).toBeGreaterThan(0);
    for (let k = 0; k < 1200; k++) {
      sim.step();
      if (k % 120 === 119) watchOf(sim.snapshot(), w);
    }
    const last = sim.snapshot();
    watchOf(last, w);
    const parts = last.vessels.reduce((n, v) => n + v.parts.length, 0);
    const broken = brokenOf(last);
    console.log(`qa-drogues: splashed after ${((down + 1) / 120).toFixed(0)} s; ${parts} of ${partsAtStart} parts; judged [${w.judged.join('; ')}]; touchdowns [${w.touchdowns.join('; ')}]; broken [${broken.join('; ')}]`);
    expect(w.judged).toEqual([]);
    expect(broken).toEqual([]);
    expect(parts).toBe(partsAtStart);
    expect(last.vessels.find((v) => v.id === last.activeVesselId)?.situation).toBe('splashed');
  }, 600_000);
});

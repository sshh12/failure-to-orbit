/**
 * THE SERVER'S RESIDENT TERRAIN (server/shard/ground.ts; docs/ARCHITECTURE.md 10.5) on the baked tiles: the
 * authority a shard makes (`shardTerrainOptions`: nothing preloaded) with the holds a shard keeps (`ShardGround`)
 * answers THE SAME HEIGHTS TO THE BIT as the authority a session makes by default (the launch systems preloaded),
 * at a launch site and in the open, before and after a rest; what stays resident at each state is the
 * authority's own account; and, with SERVER_GOLDEN=1 (minutes of CPU: the whole Earth-Moon-Earth mission),
 * THE MISSION'S FLIGHT THROUGH A SESSION ON THE SERVER'S AUTHORITY IS THE GOLDEN FLIGHT (tests/mission/golden.json:
 * its state hash and its step count; `npm run test:mission` itself is not touched).
 *
 *   node tools/dev/heavy.mjs --class=cpu -- npx vitest run tests/unit/server/serverTerrain.test.ts
 *   SERVER_GOLDEN=1 node tools/dev/heavy.mjs --class=cpu -- npx vitest run tests/unit/server/serverTerrain.test.ts
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { padLocationOf, padOf, padsOf } from '@/core/defs/sites';
import type { Vec3 } from '@/core/math/vec3';
import { createMissionPilot, runHeadless } from '@/pilot';
import { createBodySystem } from '@/sim/bodies/bodySystem';
import { dirFromLatLon } from '@/sim/frames/bodyFrames';
import { BodyFrames } from '@/sim/island/frames';
import { createTerrainProvider, type TerrainAuthority } from '@/terrain';
import { createFsTileSource } from '@/terrain/fsTileSource';
import { homeGround, ShardGround, shardTerrainOptions, type PadGround } from '../../../server/shard/ground';
import { loadLibrary, openSession, repoRoot, tilesRoot } from '../../../tools/sim/realWorld';

const MIB = 2 ** 20;
const CAP = 256 * MIB;
const RAD = Math.PI / 180;
const mib = (bytes: number): number => Math.round((bytes / MIB) * 10) / 10;

function padsOfSite(defs: DefLibrary, siteId: string): PadGround[] {
  const site = defs.sites[siteId]!;
  return padsOf(site).map((pad) => {
    const at = padLocationOf(site, pad.id);
    return { key: `${site.id}/${pad.id}`, bodyId: site.bodyId, dir: dirFromLatLon(at.latDeg * RAD, at.lonDeg * RAD), radius: padOf(site, pad.id).blendRadius + 600 };
  });
}

async function serverGround(defs: DefLibrary): Promise<{ terrain: TerrainAuthority; ground: ShardGround }> {
  const terrain = await createTerrainProvider(defs, createFsTileSource(tilesRoot), shardTerrainOptions(CAP));
  const frames = new BodyFrames(createBodySystem(defs), terrain);
  const ground = new ShardGround({ terrain, ...homeGround(frames), pads: (siteId) => padsOfSite(defs, siteId), now: () => performance.now(), log: () => undefined });
  return { terrain, ground };
}

/** The collision surface, the stable surface and the normal on a grid of `n` x `n` points `step` metres apart about `centre`. */
function sample(terrain: TerrainAuthority, bodyId: string, radius: number, centre: Vec3, n: number, step: number): Float64Array {
  const up = centre;
  const east = (() => {
    const e = { x: -up.y, y: up.x, z: 0 };
    const l = Math.hypot(e.x, e.y) || 1;
    return { x: e.x / l, y: e.y / l, z: 0 };
  })();
  const north = { x: up.y * east.z - up.z * east.y, y: up.z * east.x - up.x * east.z, z: up.x * east.y - up.y * east.x };
  const out = new Float64Array(n * n * 5);
  let k = 0;
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      const a = ((i - (n - 1) / 2) * step) / radius;
      const b = ((j - (n - 1) / 2) * step) / radius;
      const d = { x: up.x + east.x * a + north.x * b, y: up.y + east.y * a + north.y * b, z: up.z + east.z * a + north.z * b };
      const l = Math.hypot(d.x, d.y, d.z);
      const dir = { x: d.x / l, y: d.y / l, z: d.z / l };
      out[k++] = terrain.heightAt(bodyId, dir);
      out[k++] = terrain.stableHeightAt(bodyId, dir, 64);
      const normal = terrain.normalAt(bodyId, dir, 2);
      out[k++] = normal.x;
      out[k++] = normal.y;
      out[k++] = normal.z;
    }
  }
  return out;
}

/** The numbers of a run, kept beside the slice's (out/scratch/server-persistence/server-terrain.json, not tracked). */
function note(name: string, values: Record<string, unknown>): void {
  const file = path.join(repoRoot, 'out', 'scratch', 'server-persistence', 'server-terrain.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const all = fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>) : {};
  all[name] = { at: new Date().toISOString(), ...values };
  fs.writeFileSync(file, `${JSON.stringify(all, null, 1)}\n`);
}

const bits = (a: Float64Array): string => Buffer.from(a.buffer, a.byteOffset, a.byteLength).toString('base64');

describe.skipIf(!fs.existsSync(path.join(tilesRoot, 'earth', 'manifest.json')))('the server\'s resident terrain, on the baked tiles', () => {
  it('a touchdown at a site and one in the open: the same heights to the bit as the default authority, before and after a rest; what is resident at each state', async () => {
    const defs = await loadLibrary();
    const scenario = defs.scenarios['lunar-direct']!;
    const site = defs.sites[scenario.site]!;
    const pad = padsOfSite(defs, site.id)[0]!;
    const landing = scenario.suggestedLanding!;
    const open = dirFromLatLon(landing.latDeg * RAD, landing.lonDeg * RAD);
    const places = [
      { name: 'the pad', bodyId: pad.bodyId, dir: pad.dir, step: 12 },
      // (Five kilometres from the pad along the meridian: the launch body's ground outside every flatten disc.)
      { name: 'the open, launch body', bodyId: pad.bodyId, dir: dirFromLatLon((padLocationOf(site).latDeg + 0.045) * RAD, padLocationOf(site).lonDeg * RAD), step: 9 },
      { name: 'the open, the landing', bodyId: landing.bodyId, dir: open, step: 9 },
    ];
    const take = async (terrain: TerrainAuthority, tag: string): Promise<string[]> => {
      const out: string[] = [];
      for (const p of places) {
        const r = await terrain.loadDisc(p.bodyId, p.dir, 1500, `test:${tag}:${p.name}`);
        expect(r.ok, `${tag}: the disc of ${p.name}`).toBe(true);
        out.push(bits(sample(terrain, p.bodyId, defs.bodies[p.bodyId]!.radius, p.dir, 9, p.step)));
      }
      for (const p of places) terrain.release(`test:${tag}:${p.name}`);
      return out;
    };

    const reference = await createTerrainProvider(defs, createFsTileSource(tilesRoot), { preload: 'launchSystems' });
    const pyramidBytes = reference.diagnostics().cache.bytes;
    const wanted = await take(reference, 'default');
    const { terrain, ground } = await serverGround(defs);
    expect(terrain.diagnostics().cache.bytes, 'nothing is resident before the shard holds anything').toBe(0);
    await ground.wake();
    const awake = terrain.diagnostics();
    expect(Object.keys(awake.residency).filter((id) => awake.residency[id]!.state === 'loaded').sort()).toEqual(reference.preloadedIds.slice().sort());
    // (The pyramids at the levels of the default authority: the same bytes, tile for tile.)
    expect(awake.cache.bytes).toBe(pyramidBytes);
    expect((await ground.site(site.id)).ok).toBe(true);
    const held = terrain.diagnostics();
    expect(await take(terrain, 'server'), 'the heights of the server\'s authority').toEqual(wanted);

    // THE REST: the launch bodies' pyramids and nothing else; then awake again, and the same heights.
    await ground.rest();
    const resting = terrain.diagnostics();
    const launch = homeGround(new BodyFrames(createBodySystem(defs), terrain)).launch;
    expect(Object.keys(resting.residency).filter((id) => resting.residency[id]!.state !== 'unloaded').sort()).toEqual(launch);
    expect(resting.cache.charged).toBe(0);
    expect(resting.cache.bytes).toBe(launch.reduce((n, id) => n + awake.residency[id]!.bytes, 0));
    await ground.wake();
    expect((await ground.site(site.id)).ok).toBe(true);
    expect(await take(terrain, 'server-again'), 'the heights after a rest').toEqual(wanted);
    note('heights', { awakeMiB: mib(awake.cache.bytes), withTheSiteMiB: mib(held.cache.bytes), chargedMemoMiB: mib(held.cache.charged), restingMiB: mib(resting.cache.bytes), wakeMs: Math.round(ground.counts.lastWakeMs), restMs: Math.round(ground.counts.lastRestMs), siteMs: Math.round(ground.counts.lastSiteMs) });
  }, 300_000);

  it.skipIf(process.env.SERVER_GOLDEN !== '1')('THE MISSION\'S FLIGHT THROUGH A SESSION ON THE SERVER\'S AUTHORITY IS THE GOLDEN FLIGHT (SERVER_GOLDEN=1)', async () => {
    const golden = JSON.parse(fs.readFileSync(path.join(repoRoot, 'tests', 'mission', 'golden.json'), 'utf8')) as { hash: string; steps: number };
    const defs = await loadLibrary();
    const { terrain, ground } = await serverGround(defs);
    await ground.wake();
    const sim = openSession(defs, 'lunar-direct', { terrain });
    expect((await ground.site(sim.scenario.site)).ok).toBe(true);
    const pilot = createMissionPilot(defs, sim.scenario, {});
    const t0 = performance.now();
    const run = await runHeadless(sim, pilot, { maxSimTime: 14 * 86400 });
    const d = terrain.diagnostics();
    note('golden', { reason: run.reason, hash: sim.stateHash(), golden: golden.hash, steps: run.stats.steps, goldenSteps: golden.steps, wallSeconds: Math.round((performance.now() - t0) / 100) / 10, storeMiB: mib(d.cache.bytes), chargedMiB: mib(d.cache.charged), budgetMiB: mib(d.cache.budget), options: shardTerrainOptions(CAP) });
    expect(run.reason).toBe('done');
    expect(run.stats.steps).toBe(golden.steps);
    expect(sim.stateHash()).toBe(golden.hash);
  }, 1_800_000);
});

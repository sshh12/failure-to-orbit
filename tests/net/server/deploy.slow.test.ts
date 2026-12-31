/**
 * DEPLOYS UNDER SHIPS THAT FLY, STAND AND COAST, on the local stack: the next game process is started beside the one that plays, which
 * is told to go, as the hosting does it. One that flies another version cannot take a flight up, so the one before waits for what is
 * under way, and what is still under way at the end stands where it last stood; nothing else moves. One of the same version goes on
 * with every flight, and nobody waits.
 *
 *   npm run test:net -- part=deploy
 */
import pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { VesselRow } from '@/core/contracts/universe';
import { v3 } from '@/core/math/vec3';
import { makeOrbit } from '@/sim/orbit/kepler';
import { CODEC_VERSION } from '@/sim/vessel';
import { docFromText } from '../../../server/doc';
import { loadLibrary } from '../../../tools/sim/realWorld';
import { WireClient } from './client';
import { LEAD_TICKS, lastLogged, ops, recordScript, SCENARIO, ScriptPlayer, seed, type Ops } from './script';
import { endpoints, rollout, servedCommit, stackState, stillThere, until } from './stack';

/** The platform's time for a server that is told to go; of it the game takes what the stack gives it (`DRAIN_MAX_S`, tests/net/whole.mjs). */
const PLATFORM_S = 620;
const STAYS_S = Number(process.env.STACK_GAME_DRAIN_MAX_S);
const SCRIPT_S = 90;
const EARTH_M = 6.4e6;

let defs: DefLibrary;
const pilots: WireClient[] = [];
/** What a pilot does at the levers, tick after tick. */
const hands = new Map<WireClient, () => void>();
const pump = setInterval(() => hands.forEach((act) => act()), 20);

const active = (): Promise<number> => until('the game to play', async () => (await ops().catch(() => null))?.state === 'active', 90_000, 100);

async function arrives(who: string | WireClient): Promise<WireClient> {
  const { buildId } = (await (await fetch(`${endpoints().api[0]}/healthz`)).json()) as { buildId: string };
  const { defsHash } = await ops();
  const c = typeof who === 'string' ? await WireClient.create(who, buildId, defsHash) : who.onBuild(buildId, defsHash);
  pilots.push(c);
  c.connect();
  await c.untilOnline(20_000);
  return c;
}

const PAD = { site: '', pads: [] as string[] };
async function onPad(c: WireClient, name: string): Promise<{ vesselId: string; pad: string }> {
  for (let pad = PAD.pads.shift(); pad !== undefined; pad = PAD.pads.shift()) {
    const seat = await c.spawn({ vehicleId: defs.scenarios[SCENARIO]!.vehicle, site: PAD.site, pad, slot: { kind: 'live' }, name });
    if (seat.ok) return { vesselId: seat.vesselId, pad: `${PAD.site}/${pad}` };
  }
  throw new Error('no pad took the ship');
}

/** A ship on an orbit 400 km up, its pilot at the helm. */
async function inOrbit(c: WireClient, name: string, trueAnomalyDeg: number): Promise<string> {
  const [ship] = await seed([{ form: 'vehicles', orbit: { bodyId: 'earth', periapsisAltitude: 400_000, apoapsisAltitude: 400_000, inclinationDeg: 20, lanDeg: 0, argPeDeg: 0, trueAnomalyDeg }, crafts: [{ vehicleId: 'solstice-kestrel', stagesAlreadyFired: 4, ownerId: c.accountId, name }] }]);
  await boards(c, ship!.craftIds[0]!);
  return ship!.vesselId;
}

/** A pilot takes the helm of a ship that is there. */
async function boards(c: WireClient, craft: string): Promise<void> {
  const asked = c.sendAttach(craft);
  await until(`${c.callsign} at the helm of ${craft}`, () => c.answerTo(asked) !== null, 20_000, 20);
  expect(c.answerTo(asked)).toMatchObject({ ok: true });
}

interface Where {
  pad: string | null;
  /** At rest: latitude and longitude, rad, and altitude, m. */
  place: { x: number; y: number; z: number } | null;
  semiMajorAxis: number | null;
  eccentricity: number | null;
}
/** A ship as the database has it: where it stands, or its orbit. */
async function where(vesselId: string): Promise<Where> {
  const c = new pg.Client({ connectionString: stackState().postgres.url });
  await c.connect();
  try {
    // (Where it has gone since its row was written stands beside it, as a list: src/universe/persist.ts `docOf`.)
    const { doc, moved } = (await c.query<{ doc: string; moved: string | null }>(`select doc, (select body from lobby.directory_doc where tbl = 'mirror' and key = id) as moved from lobby.vessel where id = $1`, [vesselId])).rows[0]!;
    const row = docFromText(doc) as unknown as VesselRow;
    const [, body, down, x, y, z, vx, vy, vz] = moved === null ? [] : (docFromText(moved) as [number, string, boolean, number, number, number, number, number, number]);
    const s = row.state!;
    const bodyId = body ?? s.bodyId;
    const [r, v] = moved !== null ? [{ x: x!, y: y!, z: z! }, { x: vx!, y: vy!, z: vz! }] : s.kind === 'conic' ? [s.r, s.v] : [{ x: s.latitude, y: s.longitude, z: s.altitude }, v3.zero()];
    const landed = down ?? s.kind === 'landed';
    const conic = landed ? null : makeOrbit(bodyId, defs.bodies[bodyId]!.mu, r, v, 0).conic;
    return { pad: row.pad ?? null, place: landed ? r : null, semiMajorAxis: conic?.a ?? null, eccentricity: conic?.e ?? null };
  } finally {
    await c.end();
  }
}
const islandOf = (o: Ops, vesselId: string): NonNullable<Ops['islands']>[number] | undefined => o.islands?.find((i) => i.members.includes(vesselId));
/** How far a ship at rest has moved since it stood at `from`, m. */
const movedBy = (from: Where, to: Where): number => Math.hypot((to.place!.x - from.place!.x) * EARTH_M, (to.place!.y - from.place!.y) * EARTH_M, to.place!.z - from.place!.z);
/** What a pilot was told of the deploy. */
const told = (c: WireClient): string => c.of('notice').filter((n) => n.kind === 'draining').map((n) => n.text).join(' ');

/** Full throttle from now until the answer is called. */
function burns(c: WireClient): () => void {
  let throttle = 255;
  hands.set(c, () => {
    const now = c.online ? c.tickNow() : null;
    if (now !== null) c.input({ throttle, pitch: 0, yaw: 0 }, Math.ceil(now) + LEAD_TICKS);
  });
  return () => void (throttle = 0);
}

beforeAll(async () => {
  servedCommit();
  if (!(STAYS_S > 0)) throw new Error('the game process was given no DRAIN_MAX_S: npm run test:net -- part=deploy');
  defs = await loadLibrary();
  const { site, pad } = defs.scenarios[SCENARIO]!;
  PAD.site = site;
  PAD.pads = [pad!, ...defs.sites[site]!.pads.map((p) => p.id).filter((id) => id !== pad)];
  await active();
}, 120_000);

afterAll(() => {
  clearInterval(pump);
  for (const c of pilots) c.stop();
});

it('another flight version: a ship that climbs is waited for and at last stands where it stood before; a ship on a pad and one in orbit have not moved', async () => {
  const [ann, bob, cid, dan] = [await arrives('CLIMBS'), await arrives('STANDS'), await arrives('COASTS'), await arrives('COMES-LATE')];
  const coasting = await inOrbit(cid, 'Coasting', 0);
  const standing = await onPad(bob, 'Standing');
  // (Whoever never touched the levers has not come to the ship yet: it would go back to the hangar when they are away.)
  bob.input({ throttle: 0, pitch: 0, yaw: 0 }, Math.ceil(bob.tickNow()!) + LEAD_TICKS);
  const climbing = await onPad(ann, 'Climbing');
  const [stood, stands] = [await where(climbing.vesselId), await where(standing.vesselId)];
  const { script } = await recordScript(0, SCRIPT_S);
  const player = new ScriptPlayer(ann, script, Math.ceil((ann.tickNow()! + 2 * TICKS_PER_SECOND) / 4) * 4);
  hands.set(ann, () => void player.play(SCRIPT_S * TICKS_PER_SECOND));
  await until('eight seconds of flight', () => player.at(8 * TICKS_PER_SECOND), 60_000);
  expect((await where(climbing.vesselId)).place).toBeNull();
  const orbit = await where(coasting);
  const flew = (await ops()) as Ops & { versions: { flight: string } };

  await rollout(PLATFORM_S, CODEC_VERSION + 1);
  const t0 = performance.now();
  await until('everybody to be told', () => [ann, bob, cid, dan].every((c) => told(c) !== ''), 10_000);
  expect(told(ann)).toContain('at the latest');
  // Nobody is given a pad any more, and hears why; whoever flies goes on.
  const late = await dan.spawn({ vehicleId: defs.scenarios[SCENARIO]!.vehicle, site: PAD.site, pad: PAD.pads.shift()!, slot: { kind: 'live' }, name: 'Late' });
  expect(late.ok ? '' : late.reason).toContain('about to be updated');
  await until('the server before to go', async () => !(await stillThere()), (STAYS_S + 30) * 1000, 200);
  const stayedS = (performance.now() - t0) / 1000;
  expect(stayedS).toBeGreaterThan(STAYS_S - 5);
  hands.delete(ann);
  expect(lastLogged('deploy-wait-over')).toMatchObject({ why: 'the time is up', stillUnderWay: [{ vesselId: climbing.vesselId }] });

  await active();
  const now = (await ops()) as typeof flew;
  expect(now.versions.flight).not.toBe(flew.versions.flight);
  expect(now.ready!.restoredInexact).toEqual([]);
  // (Its pad is not kept for it: it had lifted off.)
  await until('the ship that climbed to rest', async () => (await where(climbing.vesselId)).place !== null, 10_000, 100);
  expect(movedBy(stood, await where(climbing.vesselId))).toBeLessThan(1);
  const still = await where(standing.vesselId);
  expect(still.pad).toBe(standing.pad);
  expect(movedBy(stands, still)).toBeLessThan(0.01);
  const after = await where(coasting);
  expect(after.semiMajorAxis! - orbit.semiMajorAxis!).toBeCloseTo(0, 1);
  expect(after.eccentricity! - orbit.eccentricity!).toBeCloseTo(0, 7);
  // Everybody hears that there is a new version, and joins it; whoever stood on a pad takes the helm again, and there are launches.
  await until('everybody to hear of the new version', () => [ann, bob, cid, dan].every((c) => c.refusal?.reason === 'build'), 30_000);
  await boards(await arrives(bob), standing.vesselId);
  expect((await onPad(await arrives(dan), 'Later')).pad).not.toBe('');
}, 400_000);

it('another flight version: the server goes as soon as the last engine is off, and the orbit that was flown is kept', async () => {
  const eve = await arrives('BURNS');
  const ship = await inOrbit(eve, 'Burning', 120);
  const from = (await where(ship)).semiMajorAxis!;
  const cut = burns(eve);
  await until('the burn to show', async () => (await where(ship)).semiMajorAxis! - from > 1000, 30_000, 200);
  // (The stack's own version again: another one than that which runs now.)
  await rollout(PLATFORM_S);
  await until('she is told', () => told(eve) !== '', 10_000);
  expect(await stillThere()).toBe(true);
  cut();
  const goneMs = await until('the server before to go', async () => !(await stillThere()), 60_000, 100);
  expect(goneMs / 1000).toBeLessThan(STAYS_S / 2);
  expect(lastLogged('deploy-wait-over')).toMatchObject({ why: 'nothing is under way', stillUnderWay: [] });
  const left = (await where(ship)).semiMajorAxis!;
  expect(left - from).toBeGreaterThan(1000);
  hands.delete(eve);
  await active();
  expect((await where(ship)).semiMajorAxis! - left).toBeCloseTo(0, 0);
}, 200_000);

it('the same flight version: nobody waits, and a ship under thrust flies on in the next server', async () => {
  const fay = await arrives('FLIES-ON');
  const ship = await inOrbit(fay, 'Flying on', 240);
  burns(fay);
  await until('her island to fly', async () => (islandOf(await ops(), ship)?.tick ?? 0) > 0, 20_000, 200);
  const from = (await where(ship)).semiMajorAxis!;
  await rollout(PLATFORM_S);
  const goneMs = await until('the server before to go', async () => !(await stillThere()), 30_000, 100);
  expect(goneMs / 1000).toBeLessThan(10);
  await active();
  const o = await ops();
  expect(o.ready!.restoredInexact).toEqual([]);
  expect(o.ready!.islands.map((i) => i.islandId)).toContain(islandOf(o, ship)!.islandId);
  await until('her engine to go on', async () => (await where(ship)).semiMajorAxis! - from > 1000, 90_000, 500);
}, 200_000);

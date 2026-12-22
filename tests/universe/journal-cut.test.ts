/**
 * WHAT AN ISLAND JOURNALS AND WRITES A SECOND UNDER THE CANONICAL CUT (the lead's order for F19's item 2; the server's
 * builder 17: the cut alone takes an ordinary flight's log from 360 to 491 batches in eight seconds, and one pilot under
 * thrust beside four sitting on their pads from 31 to 145 batches a second - some 28 a second a clamped craft that does
 * nothing). COUNTED, per second of real time on a shared host in passes of one control tick: the island's journal rows
 * by kind, its landings, and the store's batches and writes by kind - for a craft sitting on its pad with its clamp, a
 * craft coasting alone in orbit at rate 1 and at rate 1,000, and two ferries coasting in one island.
 */
import { describe, expect, it } from 'vitest';
import { WARP_LEVELS, type ScenarioDef } from '@/core/contracts/defs';
import { CONTROL_TICK_STEPS } from '@/core/contracts/sim';
import { padOf } from '@/core/defs/sites';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { utOfTick } from '@/sim/clock';
import { dirFromLatLon } from '@/sim/frames/bodyFrames';
import { placeStart, settleRequests, warmStartSurface } from '@/sim/island/start';
import type { Vessel } from '@/sim/vessel';
import { analyzeVehicle } from '@/sim/vessel/analyze';
import { fillByRule, replayJournal } from '@/universe/host';
import { padsOf } from '@/universe/pads';
import type { VehicleFacts, VesselRec } from '@/universe/records';
import { rulesWith, TPS } from './fixtures';
import { FERRY, hostRig, type HostRig } from './hostRig';

const SITE = 'ka-lae';
const PAD = 'lc-1';
const VEHICLE = 'meridian-lunar';
const PASS_MS = (CONTROL_TICK_STEPS * 1000) / TPS;

/** The craft of a row the directory seated on a pad (./pad-bound.test.ts's `materialise`). */
function materialise(rg: HostRig, asked: Pick<VesselRec, 'id'>): Vessel | null {
  const rec = rg.u.row(asked.id);
  if (!rec || rec.pad === null || !rec.landed || rec.crafts.length !== 1) return null;
  const craft = rec.crafts[0]!;
  const [siteId, padId] = rec.pad.split('/') as [string, string];
  const tick = rec.headTick;
  const frames = rg.host.frames;
  const sc: ScenarioDef = { id: `spawn:${craft.craftId}`, name: craft.name, vehicle: craft.vehicleId, site: siteId, pad: padId, startUt: utOfTick(tick), start: { kind: 'pad' }, stagesAlreadyFired: 0, target: null, suggestedLanding: null, milestones: [] };
  const vessel = placeStart(rg.defs, frames, sc, padId, { craftId: craft.craftId, ids: rg.u.craftIds }, tick, true).vessel;
  for (const c of vessel.crafts) c.ownerId = craft.ownerId;
  const fixed = quat.rotateInv(frames.orientAt(rec.bodyId, utOfTick(tick)), vessel.r);
  const radius = v3.len(vessel.r);
  rg.u.setState(rec, tick, rec.bodyId, true, { x: Math.asin(fixed.z / radius), y: Math.atan2(fixed.y, fixed.x), z: radius - frames.info(rec.bodyId).radius }, { x: 0, y: 0, z: 0 });
  warmStartSurface(frames, rec.bodyId, vessel, utOfTick(tick));
  return vessel;
}

interface Counted {
  what: string;
  members: number;
  rests: boolean;
  /** A second of real time: the island's journal rows by kind, its rails landings ('advance' rows that moved it), the store's batches and its writes by kind. */
  rows: Record<string, number>;
  landings: number;
  batches: number;
  writes: Record<string, number>;
  /** THE REPLAY: the island's checkpoint at the window's start with the journal written since, replayed (under the cut, by the rule between rows) and brought by the rule to the live island's tick - its bytes the live island's? Null: the island changed. */
  replayed: boolean | null;
}

/** Fly `seconds` in passes of one control tick and count, per second, what the island of `vesselId` journals and the store takes. `each`: after every pass. */
async function count(rg: HostRig, what: string, vesselId: string, seconds: number, each: (pass: number) => void = () => {}): Promise<Counted> {
  const h0 = rg.host.islandOfMember(vesselId)!;
  const cp = rg.host.checkpoint(h0.id)!;
  const journalAt = rg.journal(h0.id).length;
  const batchesAt = rg.storage.batches.length;
  const writesAt = new Map(rg.storage.counts);
  let landings = 0;
  let last = h0.island.tick;
  const tap = { advanced: (islandId: string, _r: unknown, landedOnRails: boolean): void => {
    if (islandId !== h0.id) return;
    const h = rg.host.islands.get(islandId)!;
    if (landedOnRails && h.island.tick !== last) landings++;
    last = h.island.tick;
  } };
  rg.host.taps.push(tap);
  for (let pass = 0; pass < seconds * 30; pass++) {
    rg.time.advance(PASS_MS);
    await rg.host.runAwaited({ upMs: rg.time.upMs() });
    each(pass);
  }
  rg.host.taps.splice(rg.host.taps.indexOf(tap), 1);
  const h = rg.host.islandOfMember(vesselId)!;
  const rows: Record<string, number> = {};
  for (const r of rg.journal(h.id).slice(h.id === h0.id ? journalAt : 0)) rows[r.kind] = (rows[r.kind] ?? 0) + 1 / seconds;
  const writes: Record<string, number> = {};
  for (const [k, n] of rg.storage.counts) if (n - (writesAt.get(k) ?? 0) > 0) writes[k] = (n - (writesAt.get(k) ?? 0)) / seconds;
  let replayed: boolean | null = null;
  if (h === h0) {
    const island = replayJournal(rg.host.islandDeps, cp.bytes, rg.host.journalOf(h.id, cp.journalIndex), { canonicalCut: h.island.canonicalCut });
    expect(fillByRule(island, h.island.tick)).toBe(true);
    replayed = island.tick === h.island.tick && island.hash() === h.island.hash();
  }
  return { what, members: h.island.members.length, rests: false, rows, landings: landings / seconds, batches: (rg.storage.batches.length - batchesAt) / seconds, writes, replayed };
}

const said = (c: Counted): string => `${c.what}: ${c.members} member(s); a second: ${c.landings.toFixed(1)} rails landings, journal ${JSON.stringify(Object.fromEntries(Object.entries(c.rows).map(([k, v]) => [k, +v.toFixed(1)])))}, ${c.batches.toFixed(1)} batches, writes ${JSON.stringify(Object.fromEntries(Object.entries(c.writes).map(([k, v]) => [k, +v.toFixed(1)])))}; replayed to the live island: ${c.replayed}`;

/** `reference`: the pilot's seat sends her navball's reference every 150 ms, as a client's seat at the helm does (one every fifth pass, about 167 ms). */
async function onPad(shared: boolean, reference = false): Promise<Counted> {
  let rg!: HostRig;
  rg = await hostRig(undefined, { padDuties: true, shared, materialise: (rec) => materialise(rg, rec) });
  const site = rg.defs.sites[SITE]!;
  const pad = padsOf(rg.u).get(`${SITE}/${PAD}`)!;
  const body = rg.host.frames.base(site.bodyId);
  await rg.host.policy.request(`pad:${SITE}/${PAD}`, site.bodyId, body.info.radius, dirFromLatLon(pad.latitude, pad.longitude), padOf(site, PAD).blendRadius + 600);
  await settleRequests(rg.host.policy, 'the launch pad');
  const caps = analyzeVehicle(rg.defs, rg.defs.vehicles[VEHICLE]!, { rules: rg.u.rules, launchBodyId: site.bodyId });
  const facts: VehicleFacts = { vehicleId: VEHICLE, massKg: caps.massWet, diameter: caps.diameter, radius: Math.max(caps.height, caps.diameter) / 2, command: true };
  rg.u.connect('ann', 'ANN');
  const a = rg.u.spawn('ann', 1, { vehicleId: VEHICLE, site: SITE, pad: PAD, slot: { kind: 'live' }, name: 'A' }, facts);
  if (a.state !== 'seated') throw new Error(`not seated (${a.state})`);
  rg.host.settle();
  for (let pass = 0; pass < 60; pass++) {
    rg.time.advance(PASS_MS);
    await rg.host.runAwaited({ upMs: rg.time.upMs() });
  }
  const send = (pass: number): void => {
    if (reference && pass % 5 === 0) rg.host.input('ann', { kind: 'reference', vesselId: a.vesselId, reference: 'surface' });
  };
  const c = await count(rg, `a Meridian sitting on its pad${reference ? ', its seat sending the reference every 5th pass' : ''}, ${shared ? 'shared' : 'not shared'}`, a.vesselId, 5, send);
  rg.host.dispose();
  return c;
}

async function coasting(rate: 1 | 1000, shared: boolean): Promise<Counted> {
  const rg = await hostRig(rate === 1000 ? rulesWith({ time: { physicsWarpMax: 1000 } }) : undefined, { padDuties: false, shared });
  const HIGH = 6_371_000 + 40_000_000;
  rg.ship('ann-1', 'ann', { x: HIGH - rg.leo, y: 0, z: 0 }, { x: 0, y: Math.sqrt(rg.mu / HIGH) - Math.sqrt(rg.mu / rg.leo), z: 0 }, FERRY);
  rg.seat('ann', 'ann-1');
  await rg.fly(1);
  if (rate === 1000) {
    expect(rg.u.timeRequest('ann', rg.u.liveTick(), { kind: 'setRate', warpIndex: WARP_LEVELS.indexOf(1000 as (typeof WARP_LEVELS)[number]) }).ok).toBe(true);
    rg.host.settle();
    await rg.fly(1);
  }
  const c = await count(rg, `a ferry coasting alone 40,000 km up at rate ${rate}, ${shared ? 'shared' : 'not shared'}`, 'ann-1', 5);
  rg.host.dispose();
  return c;
}

async function pair(shared: boolean): Promise<Counted> {
  const rg = await hostRig(undefined, { padDuties: false, shared });
  rg.parked('alpha', 'ann', 0, undefined, FERRY);
  rg.parked('beta', 'bob', 600, undefined, FERRY);
  rg.seat('ann', 'alpha');
  rg.seat('bob', 'beta');
  await rg.fly(2);
  const c = await count(rg, `two ferries coasting 600 m apart in one island, ${shared ? 'shared' : 'not shared'}`, 'alpha', 5);
  rg.host.dispose();
  return c;
}

describe('what an island journals and writes a second under the canonical cut (F19 item 2)', () => {
  it('A LANDING THE RULE IMPLIES IS NOT WRITTEN: two ferries coasting in one island of a shared host land on their grid thirty times a second and journal nothing, make no batch, and their journal replayed from the window\'s checkpoint and brought by the rule to the live island\'s tick is the live island to the byte', async () => {
    const c = await pair(true);
    expect(c.landings).toBeGreaterThan(25);
    expect(c.rows, said(c)).toEqual({});
    expect(c.batches, said(c)).toBe(0);
    expect(c.replayed).toBe(true);
  }, 120_000);

  it('COUNTED: a craft on its pad (alone, and with its seat sending the reference), a craft coasting alone at rate 1 and 1,000, two ferries coasting in one island - shared (the cut) and not; every journal replayed from the window\'s checkpoint is the live island to the byte', async () => {
    const lines: string[] = [];
    const counted: Counted[] = [];
    for (const shared of [true, false]) {
      for (const c of [await onPad(shared), await onPad(shared, true), await coasting(1, shared), await coasting(1000, shared), await pair(shared)]) {
        lines.push(said(c));
        expect(c.replayed, said(c)).toBe(true);
        counted.push(c);
      }
    }
    console.info(`journal under the cut:\n  ${lines.join('\n  ')}`);
    // On the cut: no `advance` row of a landing the rule implies - a craft roused on its pad by its seat's inputs
    // journals its inputs alone, a craft coasting alone at 1,000x and two ferries coasting journal nothing.
    const shared = counted.filter((c) => c.what.endsWith(', shared'));
    for (const c of shared) expect(c.rows.advance ?? 0, said(c)).toBe(0);
  }, 600_000);
});

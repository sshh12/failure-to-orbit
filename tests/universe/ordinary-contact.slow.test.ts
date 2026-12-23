/**
 * REQUEST -44 ITEM 2's LINES AS THE LEAD RESTATED THEM (his first answer, 5; the weights of 2026-12-15,
 * f82c6ce7), FLOWN ON A HOST OF A SHARED UNIVERSE in passes of a control tick of up-time (the shard's: it sleeps to the next
 * control-tick boundary between passes), the rules in force, and the allowance at a quarter of it (208, the room of four):
 *
 *   (a) ORDINARY CONTACT IS NEVER BEHIND, AND NOT AT A QUARTER OF THE ALLOWANCE EITHER - the collision of two ferries and its
 *       wreck, the dockings of one to four ferries at one station, the bump, the lander to rest and standing, a craft on its
 *       pad in its clamps, and the review's own scenes (contact-docking review 4's probe p-host: one, seven and fifteen
 *       collisions): behind in 0 passes at 833 and at 208, its pilots told nothing. WHAT IS NOT MET IS NAMED, with how far
 *       behind and for how long (the lead's decision, not a wider number): at 833 the FIFTEEN COLLISIONS (135 members: for a
 *       second their steps cost some 1,000 units each, over a tick's 833 - by the rules' cost that island cannot hold real
 *       time); at 208 the one, seven and fifteen collisions and the bump. Their figures are held below as measured, each with
 *       a ceiling a little above it (the flights are counts: the same on every machine).
 *   (b) A WRECK IS HELD BY ITS MEAN, AND WHAT ITS DEAREST STEP COSTS IS SAID: the wreck of tens (contact-docking's
 *       `wreckOfTens`, Ann's capsule and 34 pieces meeting a few at a time; its mean step some 316 units, its dearest 1,582 in
 *       this flight) at 833 - THE MOST TICKS IT IS EVER SHORT OF ITS CLOCK, THE PASSES UNTIL IT STANDS AT ITS CLOCK AGAIN, AND
 *       WHETHER ITS PILOT IS TOLD.
 *
 * THE NOTICE'S OWN THRESHOLD (since F25, `UniverseHost.run`): an island its bucket leaves short of its due tick at the end of
 * ONE pass is LATE - on its clock, nobody told, brought to its due tick by the next pass; one that ends TWO passes in a row
 * short is behind (U18: a clock of its own, its pilots told "Behind: this island cannot hold real time"). At the shard's
 * passes that is two control ticks (67 ms); a late island stands at most one pass's ticks short. And THE BUCKET LENDS ONE
 * STEP: an island steps while its bucket holds anything (until F25, while it covered the island's LAST step's cost - after
 * one dear step it stood with work in hand: on f82c6ce7 the wreck of tens was behind in 6 of its 450 passes, each time two
 * ticks for one pass, and told; the seven collisions once).
 *
 * (F23's probe out/scratch/universe-directory/f23/p-ordinary.test.ts, made the case; its figures on f82c6ce7 and on the cure
 * are in the hand-off, section F25.)
 */
import { describe, expect, it } from 'vitest';
import type { ScenarioDef } from '@/core/contracts/defs';
import { DEFAULT_UNIVERSE_RULES } from '@/core/contracts/net';
import { CONTROL_TICK_STEPS } from '@/core/contracts/sim';
import { padOf } from '@/core/defs/sites';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { utOfTick } from '@/sim/clock';
import { dirFromLatLon } from '@/sim/frames/bodyFrames';
import { attitudeAlong } from '@/sim/island/scenarioStart';
import { placeStart, settleRequests, warmStartSurface } from '@/sim/island/start';
import { vesselBaseY, type Vessel } from '@/sim/vessel';
import { analyzeVehicle } from '@/sim/vessel/analyze';
import { padsOf } from '@/universe/pads';
import type { VehicleFacts, VesselRec } from '@/universe/records';
import { arm, meet, middle } from '../unit/docking/dockScenes';
import { craftOf } from '../unit/docking/hardFall';
import { craft, FERRY as FERRY_VEHICLE, lowOrbit, STATION } from '../unit/docking/scenes';
import { shedPieces, wreckOfTens } from '../unit/docking/wreckScenes';
import { loadLibrary, setup, type Setup } from '../unit/sim-island/helpers';
import { rulesWith, TPS } from './fixtures';
import { FERRY, hostRig, type HostRig } from './hostRig';

/** The shard's pass: a control tick of up-time. */
const PASS_MS = (CONTROL_TICK_STEPS * 1000) / TPS;
const ALLOWANCE = DEFAULT_UNIVERSE_RULES.contact.islandWorkPerTick;
/** A quarter of it: the room of four (the lead's (a)). */
const QUARTER = Math.round(ALLOWANCE / 4);

interface Scene {
  name: string;
  seconds: number;
  pad?: boolean;
  /** Enters the scene's vessels and seats its pilots: the vessel whose island is watched, and the accounts aboard. */
  build(rg: HostRig, s: Setup): Promise<{ watch: string; accounts: string[]; done?: () => boolean }>;
}

/** p-host's layout (review 4's probe): Ann's ferry and `pairs` more each hit at 150 m/s by another, Bob 30 km away. */
const collisions = (pairs: number, seconds: number): Scene => ({
  name: `${pairs + 1} collision${pairs > 0 ? 's' : ''} of two ferries at 150 m/s`,
  seconds,
  build: async (rg) => {
    rg.parked('alpha', 'ann', 0, undefined, FERRY);
    rg.parked('beta', null, 60, undefined, FERRY, -150);
    for (let k = 1; k <= pairs; k++) {
      rg.parked(`t${String(k).padStart(2, '0')}`, null, 120 * k, undefined, FERRY);
      rg.parked(`b${String(k).padStart(2, '0')}`, null, 120 * k + 60, undefined, FERRY, -150);
    }
    rg.parked('gamma', 'bob', 30_000, undefined, FERRY);
    rg.seat('ann', 'alpha');
    rg.seat('bob', 'gamma');
    return { watch: 'alpha', accounts: ['ann'] };
  },
});

/** A station and `n` ferries each meeting one of its ports, by value on the rig's low orbit; every ferry seated by its pilot. */
const docking = (n: number): Scene => ({
  name: `${n} ferr${n === 1 ? 'y' : 'ies'} docking at one station`,
  seconds: 20,
  build: async (rg) => {
    const orbit = lowOrbit(rg.defs, rg.earth, rg.leo - rg.system.body(rg.earth).radius);
    const st = craft(rg.defs, STATION, 'station', orbit, v3.zero());
    for (const c of st.crafts) c.ownerId = null;
    const ferries: Vessel[] = [];
    for (let k = 0; k < n; k++) {
      const f = craft(rg.defs, FERRY_VEHICLE, `ferry-${k}`, orbit, { x: 0, y: 0, z: k % 2 === 0 ? 60 : -60 });
      const sp = arm(st, `sc-c-port-${k + 1}`);
      const fp = arm(f, 'sc-port');
      meet(st, sp, f, fp, middle(sp, fp));
      for (const c of f.crafts) c.ownerId = `pilot-${k}`;
      rg.u.account(`pilot-${k}`);
      ferries.push(f);
    }
    const tick = rg.u.liveTick();
    rg.host.enter(st, rg.earth, tick);
    for (const f of ferries) rg.host.enter(f, rg.earth, tick);
    for (let k = 0; k < n; k++) rg.seat(`pilot-${k}`, `ferry-${k}`);
    const docked = (): boolean => {
      const h = rg.host.islandOfMember('station');
      return !!h && ferries.every((f) => !h.island.members.some((m) => m.vessel.id === f.id));
    };
    return { watch: 'station', accounts: ferries.map((_, k) => `pilot-${k}`), done: docked };
  },
});

const ONE = collisions(0, 30);
const SEVEN = collisions(6, 12);
const FIFTEEN = collisions(14, 12);
const BUMP: Scene = {
  name: 'a bump of two piloted ferries at 3 m/s',
  seconds: 12,
  build: async (rg) => {
    rg.parked('alpha', 'ann', 0, undefined, FERRY);
    rg.parked('beta', 'bob', 20, undefined, FERRY, -3);
    rg.seat('ann', 'alpha');
    rg.seat('bob', 'beta');
    return { watch: 'alpha', accounts: ['ann', 'bob'] };
  },
};
const LANDER: Scene = {
  name: 'a lander on the Moon from 30 m to rest on its legs, and standing',
  seconds: 25,
  build: async (rg) => {
    const v = craftOf(rg.defs, 'touchdown lander');
    v.id = 'lander';
    for (const c of v.crafts) c.ownerId = 'ann';
    const up = { x: 0, y: 0, z: 1 };
    v.q = attitudeAlong(up, v3.anyOrthogonal(up));
    v.r = v3.scale(up, rg.system.body(rg.moon).radius + 30 - vesselBaseY(v));
    v.v = v3.cross(rg.system.spin(rg.moon), v.r);
    rg.u.account('ann');
    rg.host.enter(v, rg.moon, rg.u.liveTick(), undefined, { seated: true });
    rg.seat('ann', v.id);
    return { watch: v.id, accounts: ['ann'] };
  },
};
const PAD: Scene = {
  name: 'a craft at rest on its pad in its clamps (Ka Lae LC-1, a Meridian, nothing pressed)',
  seconds: 10,
  pad: true,
  build: async (rg) => {
    const site = rg.defs.sites['ka-lae']!;
    const pad = padsOf(rg.u).get('ka-lae/lc-1')!;
    const body = rg.host.frames.base(site.bodyId);
    await rg.host.policy.request('pad:ka-lae/lc-1', site.bodyId, body.info.radius, dirFromLatLon(pad.latitude, pad.longitude), padOf(site, 'lc-1').blendRadius + 600);
    await settleRequests(rg.host.policy, 'the launch pad');
    const caps = analyzeVehicle(rg.defs, rg.defs.vehicles['meridian-lunar']!, { rules: rg.u.rules, launchBodyId: site.bodyId });
    const facts: VehicleFacts = { vehicleId: 'meridian-lunar', massKg: caps.massWet, diameter: caps.diameter, radius: Math.max(caps.height, caps.diameter) / 2, command: true };
    rg.u.connect('ann', 'ANN');
    const a = rg.u.spawn('ann', 1, { vehicleId: 'meridian-lunar', site: 'ka-lae', pad: 'lc-1', slot: { kind: 'live' }, name: 'A' }, facts);
    if (a.state !== 'seated') throw new Error(`not seated (${a.state})`);
    rg.host.settle();
    return { watch: a.vesselId, accounts: ['ann'] };
  },
};
const TENS: Scene = {
  name: 'the wreck of tens',
  seconds: 15,
  build: async (rg, s) => {
    const sc = wreckOfTens(s, shedPieces(s));
    rg.u.account('ann');
    const tick = rg.u.liveTick();
    for (const m of sc.members) {
      for (const c of m.vessel.crafts) c.ownerId = m.pilot ? 'ann' : c.ownerId;
      rg.host.enter(m.vessel, rg.earth, tick);
    }
    rg.seat('ann', 'alpha');
    return { watch: 'alpha', accounts: ['ann'] };
  },
};

/** The craft of a row the directory seated on a pad (./pad-bound.test.ts's `materialise`: a shard's). */
function materialise(rg: HostRig, asked: Pick<VesselRec, 'id'>): Vessel | null {
  const rec = rg.u.row(asked.id);
  if (!rec || rec.pad === null || !rec.landed || rec.crafts.length !== 1) return null;
  const c = rec.crafts[0]!;
  const [siteId, padId] = rec.pad.split('/') as [string, string];
  const tick = rec.headTick;
  const frames = rg.host.frames;
  const sc: ScenarioDef = { id: `spawn:${c.craftId}`, name: c.name, vehicle: c.vehicleId, site: siteId, pad: padId, startUt: utOfTick(tick), start: { kind: 'pad' }, stagesAlreadyFired: 0, target: null, suggestedLanding: null, milestones: [] };
  const vessel = placeStart(rg.defs, frames, sc, padId, { craftId: c.craftId, ids: rg.u.craftIds }, tick, true).vessel;
  for (const x of vessel.crafts) x.ownerId = c.ownerId;
  const fixed = quat.rotateInv(frames.orientAt(rec.bodyId, utOfTick(tick)), vessel.r);
  const radius = v3.len(vessel.r);
  rg.u.setState(rec, tick, rec.bodyId, true, { x: Math.asin(fixed.z / radius), y: Math.atan2(fixed.y, fixed.x), z: radius - frames.info(rec.bodyId).radius }, { x: 0, y: 0, z: 0 });
  warmStartSurface(frames, rec.bodyId, vessel, utOfTick(tick));
  return vessel;
}

/** What one flight did to the watched island. */
interface Flown {
  passes: number;
  members: number;
  /** Passes after which it was behind (U18), and how many times it fell behind. */
  behind: number;
  falls: number;
  /** Passes that ended it short of its due tick (late or behind), the most ticks short, and the most passes in a row short. */
  short: number;
  mostShort: number;
  longest: number;
  /** Ticks it stood behind the live clock at the end (what falling behind left it: a clock of its own). */
  lost: number;
  /** 'behind' notices to its pilots. */
  told: number;
}

async function fly(s: Setup, scene: Scene, allowance: number): Promise<Flown> {
  let rg!: HostRig;
  rg = await hostRig(rulesWith({ contact: { islandWorkPerTick: allowance } }), { recordOps: true, padDuties: scene.pad === true, shared: true, ...(scene.pad ? { materialise: (rec: Pick<VesselRec, 'id'>) => materialise(rg, rec) } : {}) });
  const { watch, accounts, done } = await scene.build(rg, s);
  const out: Flown = { passes: 0, members: 0, behind: 0, falls: 0, short: 0, mostShort: 0, longest: 0, lost: 0, told: 0 };
  const passes = Math.round((scene.seconds * 1000) / PASS_MS);
  let quiet = 0;
  let was = false;
  let run = 0;
  for (let k = 0; k < passes; k++) {
    rg.time.advance(PASS_MS);
    const plans = await rg.host.runAwaited({ upMs: rg.time.upMs() });
    const h = rg.host.islandOfMember(watch);
    out.passes++;
    if (!h) break;
    out.members = Math.max(out.members, h.island.members.length);
    const plan = plans.find((p) => p.islandId === h.id);
    // (Short of the tick the pass asked of it - not an island that rests, which stands where nothing can change it, nor one held.)
    const rests = h.island.members.length === 1 && h.island.mergeTick === null && !h.behind && (h.island.nextEvent()?.tick ?? Infinity) > (plan?.dueTick ?? 0);
    const short = plan && plan.heldFor.length === 0 && !rests ? Math.max(0, (h.island.mergeTick !== null ? Math.min(plan.dueTick, h.island.mergeTick) : plan.dueTick) - h.island.tick) : 0;
    if (short > 0) {
      out.short++;
      run++;
      out.longest = Math.max(out.longest, run);
    } else run = 0;
    out.mostShort = Math.max(out.mostShort, short);
    if (h.behind) {
      out.behind++;
      if (!was) out.falls++;
    }
    was = h.behind;
    out.lost = rg.u.liveTick() - h.island.tick;
    if (done?.() && ++quiet > 30) break;
  }
  out.told = rg.seen.filter((e) => e.kind === 'notice' && e.notice === 'behind' && e.accountIds.some((a) => accounts.includes(a))).length;
  rg.host.dispose();
  return out;
}

const said = (name: string, allowance: number, f: Flown): string =>
  `${name}, allowance ${allowance}: ${f.passes} passes, members up to ${f.members}; behind in ${f.behind} (fell ${f.falls} times), short of its due tick in ${f.short} (the most ${f.mostShort} ticks, ${f.longest} passes in a row), ${f.lost} ticks behind the live clock at the end, told ${f.told}`;

let s: Setup | null = null;
const lib = async (): Promise<Setup> => (s ??= setup(await loadLibrary()));

/** A scene the lead decides on: held as measured, each figure with a ceiling a little above it. */
interface Named {
  scene: Scene;
  allowance: number;
  /** Ceilings: passes behind, ticks short at the most, ticks behind the live clock at the end. */
  behind: number;
  mostShort: number;
  lost: number;
}

describe('ordinary contact on a shared host at the allowance and at a quarter of it; the wreck of tens (request lead-26, the lead\'s first answer 5(a), (b))', () => {
  it(`(a) ORDINARY CONTACT, passes of a control tick: the collision of two ferries and its wreck, the dockings of one to four ferries, the bump, the lander to rest and standing, a craft on its pad, review 4's seven collisions - behind in 0 passes at ${ALLOWANCE}, their pilots told nothing; the dockings, the lander and the pad behind in 0 at ${QUARTER} too; WHAT IS NOT MET, NAMED AND HELD AS MEASURED: the fifteen collisions at ${ALLOWANCE}, the one, seven and fifteen collisions and the bump at ${QUARTER}`, async () => {
    const setupOf = await lib();
    const lines: string[] = [];
    const held = [ONE, SEVEN, docking(1), docking(2), docking(3), docking(4), BUMP, LANDER, PAD];
    for (const scene of held) {
      const f = await fly(setupOf, scene, ALLOWANCE);
      lines.push(said(scene.name, ALLOWANCE, f));
      expect(f.passes, `${scene.name}: flown`).toBeGreaterThan(100);
      expect(f.behind, `${scene.name} at ${ALLOWANCE}: passes behind`).toBe(0);
      expect(f.told, `${scene.name} at ${ALLOWANCE}: told behind`).toBe(0);
      // (Late, if ever, for one pass: on its clock again at the next.)
      expect(f.longest, `${scene.name} at ${ALLOWANCE}: passes in a row short of its due tick`).toBeLessThanOrEqual(1);
    }
    for (const scene of [docking(1), docking(2), docking(3), docking(4), LANDER, PAD]) {
      const f = await fly(setupOf, scene, QUARTER);
      lines.push(said(scene.name, QUARTER, f));
      expect(f.behind, `${scene.name} at ${QUARTER}: passes behind`).toBe(0);
      expect(f.told, `${scene.name} at ${QUARTER}: told behind`).toBe(0);
    }
    // NAMED FOR THE LEAD's DECISION (his answer: "a scene that fails at 208 is named with how far behind and for how long"):
    // measured on F25's commit (behind in / ticks short at the most / ticks behind the live clock at the end) - the fifteen
    // collisions at 833: 7 / 2 / 24 of 360 passes; at 208 the one collision 17 / 2 / 38 of 900, the seven 101 / 6 / 850 of
    // 360, the fifteen 118 / 8 / 1,096 of 360, the bump 52 / 3 / 192 of 360. Each is told 'behind' once, at its first fall.
    // With points held together the wreck of the one collision stays in contact where its pieces used to drift apart: 36 / 2 /
    // 84 of 900 at 208; every other scene is as it was or better.
    const named: Named[] = [
      { scene: FIFTEEN, allowance: ALLOWANCE, behind: 9, mostShort: 3, lost: 30 },
      { scene: ONE, allowance: QUARTER, behind: 44, mostShort: 3, lost: 100 },
      { scene: SEVEN, allowance: QUARTER, behind: 125, mostShort: 8, lost: 1_000 },
      { scene: FIFTEEN, allowance: QUARTER, behind: 145, mostShort: 10, lost: 1_300 },
      { scene: BUMP, allowance: QUARTER, behind: 65, mostShort: 4, lost: 240 },
    ];
    for (const n of named) {
      const f = await fly(setupOf, n.scene, n.allowance);
      lines.push(`NAMED: ${said(n.scene.name, n.allowance, f)}`);
      expect(f.behind, `${n.scene.name} at ${n.allowance}: behind, as measured`).toBeGreaterThan(0);
      expect(f.behind, `${n.scene.name} at ${n.allowance}: passes behind, under its ceiling`).toBeLessThanOrEqual(n.behind);
      expect(f.mostShort, `${n.scene.name} at ${n.allowance}: ticks short at the most, under its ceiling`).toBeLessThanOrEqual(n.mostShort);
      expect(f.lost, `${n.scene.name} at ${n.allowance}: ticks behind the live clock at the end, under its ceiling`).toBeLessThanOrEqual(n.lost);
      expect(f.told, `${n.scene.name} at ${n.allowance}: told once, at its first fall`).toBe(1);
    }
    console.info(`ordinary-contact (a):\n  ${lines.join('\n  ')}`);
  }, 600_000);

  it(`(b) THE WRECK OF TENS AT ${ALLOWANCE}, passes of a control tick: never behind and never told; the most ticks it is ever short of its clock at most a control tick, and it stands at its clock again at the next pass - held by its mean (some 316 units a step), its dearest step (some 1,582) carried by the bucket`, async () => {
    const f = await fly(await lib(), TENS, ALLOWANCE);
    console.info(`ordinary-contact (b): ${said(TENS.name, ALLOWANCE, f)}`);
    expect(f.members, 'the wreck of tens').toBeGreaterThanOrEqual(30);
    expect(f.passes).toBeGreaterThan(400);
    // MEASURED ON F25's COMMIT: short of its due tick in 0 of 450 passes (on f82c6ce7, before the bucket lent a step: behind
    // in 6, each 1 or 2 ticks short for one pass, 16 ticks behind the live clock at the end, its pilot told).
    expect(f.mostShort, 'the most ticks short of its clock: within a control tick').toBeLessThanOrEqual(CONTROL_TICK_STEPS);
    expect(f.longest, 'passes in a row short of its clock').toBeLessThanOrEqual(1);
    expect(f.behind, 'passes behind').toBe(0);
    expect(f.lost, 'ticks behind the live clock at the end').toBe(0);
    expect(f.told, 'its pilot told behind').toBe(0);
  }, 300_000);
});

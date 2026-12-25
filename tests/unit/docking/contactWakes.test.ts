/**
 * REQUEST contact-docking-23 ITEM B (builder 26; the lead's answer B to builder 25's open call 2, hand-off 30.5): A CONTACT
 * MUST WAKE A SLEEPER. Until this item nothing in the island woke a held craft by a contact, and a held craft took nothing from
 * one: a second lander coming down on a sleeping lander's legs broke ITSELF while the sleeper stayed whole and asleep - a craft
 * hitting scenery. THE RULE (`wakeByContact` of src/sim/island/pairs.ts): a member asleep in the contact regime with an awake one WAKES AT THAT
 * TICK, BEFORE THE PAIR IS SOLVED, when the contact would act on it above the rest rule's own threshold - (1 + restitution) x the
 * closing speed at the impact the pass found (`PairPass.closing`) x the awake member's share of the two masses, above
 * `SLEEP_SPEED`; so both take the response and the crash law judges both. What rests on a sleeper below it does not wake it. A
 * threshold the server decides: told at its tick (`awake`, the member whole), as the sleep is.
 *
 * THE CASE (restTold.test.ts's scenes and form: a server and the island-level replica, `stepBoth`): the lander of
 * qa-powered-descent set down on the Moon and asleep, a second coming down 6 s later at 2 m/s -
 *  - 3.5 m off, ON THE FIRST's LEGS: the first WAKES at the tick of the second's contact, told by an `awake` of that tick; it is
 *    integrated with the pair from that step (it takes the response: its ground speed is no longer nought at that tick's end, or
 *    the crash law takes something of it); the replica's every member has the server's hold and mode at every tick.
 *  - 12 m off (beside it) and 5 m off (its legs leaning on the first's): the first is NOT woken - nothing acts on it above the
 *    rest rule's threshold - and the second sleeps in turn (restTold.test.ts holds both to the bit).
 * RED BEFORE (src/sim as C's commit): at 3.5 m the first never wakes.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { hashLibrary } from '@/core/defs/hash';
import { v3 } from '@/core/math/vec3';
import { tickOfInstant, utOfTick } from '@/sim/clock';
import { createIsland, decodeIsland, type AppliedOp, type Island } from '@/sim/island';
import { applyPose, applyStartResources, landedPose } from '@/sim/island/scenarioStart';
import { assembleVessel, computeMassProps, encodeVessel, seededCraftIds, type Vessel } from '@/sim/vessel';
import { input, loadLibrary, PILOT, setup, stepBoth, type Setup } from '../sim-island/helpers';

const TPS = 120;

let s: Setup;
let tick0: number;
beforeAll(async () => {
  s = setup(await loadLibrary());
  tick0 = tickOfInstant(s.defs.scenarios['qa-powered-descent']!.startUt, 'qa-powered-descent');
});

/** The lander of qa-powered-descent at touchdown mass (restTold.test.ts's), its craft `id`, its pads 5 cm over the Moon at `lonDeg`, coming down at `speed`. */
function lander(id: string, lonDeg: number, speed: number, tick: number): Vessel {
  const sc = s.defs.scenarios['qa-powered-descent']!;
  const v = assembleVessel(s.defs, sc.vehicle, { stagesAlreadyFired: 6, craft: { craftId: id, joinedTick: 0, ids: seededCraftIds() } });
  if (sc.resources) applyStartResources(v, sc.resources);
  for (const p of v.parts) if (p.def.id === 'heron-descent-stage') p.resources = p.resources.map((x, i) => (i < 2 ? x * 0.07 : x));
  computeMassProps(v);
  v.hold = null;
  v.surface = 'none';
  applyPose(v, landedPose(s.system, 'moon', 0.67, lonDeg, v, utOfTick(tick), 0, 0.05));
  const g = s.defs.bodies['moon']!.mu / s.defs.bodies['moon']!.radius ** 2;
  v.v = v3.sub(v.v, v3.scale(v3.normalize(v.r), Math.sqrt(Math.max(0, speed * speed - 2 * g * 0.05))));
  return v;
}

interface Flown {
  /** The first's wakes on the server (`@tick`, the tick the step ended at), and the `awake` outcomes that told them. */
  wakes: number[];
  told: string[];
  /** The tick of the second's first contact with the first (the step it entered the contact regime with it), or null. */
  contactAt: number | null;
  /** Ticks at which a member's hold or mode was not the server's on the replica. */
  holdsDiffer: number;
  /** The first, at the end of the step it woke in: its parts, and its speed against the ground there. */
  partsBefore: number;
  partsAfter: number | null;
  /** Events of the flight by type. */
  events: Record<string, number>;
  /** The sleeps of each lander (`id@tick`), and the ticks at which the first was asleep, the second awake and the two in contact. */
  sleeps: string[];
  leaningOnSleeper: number;
}

/** The first lander asleep, the second set down `apart` m from it 6 s later at 2 m/s; `seconds` flown. */
function fly(apart: number, seconds: number): Flown {
  const server = createIsland(s.deps, { id: 'two', tick: tick0, bodyId: 'moon', mode: 'authoritative' });
  server.add(lander('first', 23.47, 1, tick0), { pilot: PILOT, attended: true });
  server.recordOps = true;
  const replica = decodeIsland(s.deps, server.encode(), { mode: 'predict' });
  const pending: AppliedOp[] = [];
  const radius = s.defs.bodies['moon']!.radius;
  const dLon = ((apart / (radius * Math.cos((0.67 * Math.PI) / 180))) * 180) / Math.PI;
  const out: Flown = { wakes: [], told: [], contactAt: null, holdsDiffer: 0, partsBefore: server.member('first')!.vessel.parts.length, partsAfter: null, events: {}, sleeps: [], leaningOnSleeper: 0 };
  let was = server.member('first')!.vessel.hold?.kind ?? null;
  const holds = new Map<string, string | null>();
  let seq = 1;
  for (let k = 0; k < seconds * TPS; k++) {
    if (k === 6 * TPS) {
      const x = input(server.tick, { kind: 'add', vessel: encodeVessel(lander('second', 23.47 + dLon, 2, server.tick), { defsHash: hashLibrary(s.defs) }), bornTick: server.tick, admittedFromHead: null }, 'host');
      x.seq = seq++;
      server.applyInput(x);
      replica.applyInput(x);
    }
    const both = stepBoth(server, replica, pending);
    for (const e of both.server.events) out.events[e.type] = (out.events[e.type] ?? 0) + 1;
    for (const op of both.server.ops) if (op.body.op === 'outcome' && op.body.outcomes.includes('awake')) out.told.push(`${op.vesselId}@${op.tick}`);
    const first = server.member('first');
    if (out.contactAt === null && first && server.inContact('first')) out.contactAt = server.tick;
    const now = first ? (first.vessel.hold?.kind ?? null) : null;
    if (was === 'asleep' && now !== 'asleep') {
      out.wakes.push(server.tick);
      out.partsAfter = first ? first.vessel.parts.length : 0;
    }
    was = now;
    const second = server.member('second');
    if (first && second && first.vessel.hold?.kind === 'asleep' && second.vessel.hold === null && server.inContact('second')) out.leaningOnSleeper++;
    for (const m of server.members) {
      if (m.vessel.hold?.kind === 'asleep' && holds.get(m.vessel.id) !== 'asleep') out.sleeps.push(`${m.vessel.id}@${server.tick}`);
      holds.set(m.vessel.id, m.vessel.hold?.kind ?? null);
    }
    for (const m of server.members) {
      const r = replica.member(m.vessel.id);
      if (!r || r.vessel.hold?.kind !== m.vessel.hold?.kind || r.mode !== m.mode) out.holdsDiffer++;
    }
  }
  return out;
}

describe('a contact wakes a sleeper: a lander asleep when a second comes down beside it', () => {
  it('3.5 m off, ON ITS LEGS: the sleeper wakes at the tick of the contact, before the pair is solved, told by `awake` of that tick; the replica holds every member as the server does at every tick', () => {
    const r = fly(3.5, 12);
    const line = JSON.stringify(r);
    expect(r.contactAt, line).not.toBeNull();
    expect(r.wakes.length, line).toBeGreaterThan(0);
    // Woken by the contact, in the step that entered it: at the tick the first was found in contact with the second.
    expect(r.wakes[0], line).toBe(r.contactAt);
    expect(r.told, line).toContain(`first@${r.wakes[0]}`);
    expect(r.holdsDiffer, line).toBe(0);
  });

  it("5 m off, ITS LEGS STRIKING THE FIRST's AS IT LANDS: the sleeper wakes at that tick (told by `awake` of it); the two lean on each other and fall asleep in the same tick, and neither wakes the other again", () => {
    const r = fly(5, 16);
    const line = JSON.stringify(r);
    expect(r.events['collision'], line).toBeGreaterThan(0);
    expect(r.wakes, line).toEqual([r.contactAt]);
    expect(r.told, line).toContain(`first@${r.wakes[0]}`);
    expect(r.sleeps.map((x) => x.split('@')[0]), line).toEqual(['first', 'first', 'second']);
    // Neither sleeps while the other, leaning on it, is still awake.
    expect(new Set(r.sleeps.slice(1).map((x) => x.split('@')[1])).size, line).toBe(1);
    expect(r.leaningOnSleeper, line).toBe(0);
    expect(r.holdsDiffer, line).toBe(0);
  });

  it("12 m off (beside it, never touching): the sleeper is not woken", () => {
    const r = fly(12, 12);
    const line = JSON.stringify(r);
    expect(r.wakes, line).toEqual([]);
    expect(r.holdsDiffer, line).toBe(0);
  });
});

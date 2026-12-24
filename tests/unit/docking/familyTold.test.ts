/**
 * REQUEST contact-docking-23 ITEM C (builder 26; the lead's answer C to builder 25's open call 3, hand-off 30.3): THE FAMILY STILL
 * TOLD ONE CONTROL TICK LATE IS TOLD AT ITS TICK, as the sleep and the wake are since request contact-docking-21 - by the same
 * means (the member's `outcome` operation written at the end of the step that decided it, stamped with that tick, the member whole,
 * with every kind it had since the last control tick). THE FAMILY: a splashdown confirmed (`splashed`: the splash timer is counted
 * by both, the surface decided by the server), a crew lost (`crewLost`: the g dose held at its limit by a predicting island), a
 * canopy failed (`chuteFailed`: a canopy outside its envelope held as it is), a leg collapsed (`jointBroken` of a leg: the member's
 * `legs.broken`). Each a threshold the server decides; until this item its word came at the next control tick, and for up to three
 * ticks a replica stepped a member the server had changed. The authoritative island's behaviour is unchanged (what it writes, and
 * when): the golden flight cannot move by it.
 *
 * THE CASE, AT THE ISLAND'S LEVEL (restTold.test.ts's form): a server (authoritative, recording) and the island-level replica
 * (`decodeIsland(..., { mode: 'predict' })` of the server's start), given the same inputs and the server's operations at their stamps
 * (`stepBoth`). AT EVERY TICK: the replica's island the server's TO THE BYTE (its replicated bytes and hash; no member of these
 * flights is followed through a contact), and every decision of the family on the server - read off the member's own state after
 * the step - told by an `outcome` of that member stamped with the tick the step ended at, naming the kind.
 *  - A SPLASHDOWN at 2 m/s (roundTrip.ts's scene): the surface 'splashed' a second after the capsule floats slowly.
 *  - A CANOPY OPENED OUTSIDE ITS ENVELOPE: the capsule falling at 250 m/s through the Earth's air 3 km up, its pilot's stage command.
 *  - A LEG's COLLAPSE: the scenario lander meeting the Moon at 3 and 3.5 m/s on its legs (some collapse, nothing breaks off).
 *  - A CREW LOST TO THE G DOSE: the capsule set down on the Moon from 3 m, its crew's dose put over its limit by value at the start
 *    on both sides (as a scene puts a port's state: the scenes give no g over the dose's threshold that does not destroy the part) -
 *    the server decides the loss at the first step, a replica holds the dose at its limit.
 * RED BEFORE (src/sim as 0b2e11a2's): each kind told at the next control tick, the replica's island not the server's between.
 */
import { said } from '../../support/said';
import { beforeAll, describe, expect, it } from 'vitest';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { tickOfInstant } from '@/sim/clock';
import { createIsland, decodeIsland, type AppliedOp, type Island, type IslandInput } from '@/sim/island';
import { encodeIsland } from '@/sim/island/codec';
import type { IslandImpl } from '@/sim/island/island';
import { G_DOSE_LIMIT, type Vessel } from '@/sim/vessel';
import { flatTerrain } from '../session/fixtures';
import { loadLibrary, PILOT, setup, stepBoth, type Setup } from '../sim-island/helpers';
import { craftOf } from './hardFall';
import { fallScene, splashScene } from './roundTrip';

const TPS = 120;

let s: Setup;
beforeAll(async () => {
  s = setup(await loadLibrary());
});

const replicated = (i: Island): Uint8Array => encodeIsland(i as IslandImpl, false, 'replicated');
const same = (x: Uint8Array, y: Uint8Array): boolean => x.length === y.length && x.every((b, k) => b === y[k]);

/** The family's state of a vessel: its surface, each crewed command part's crew, each canopy's state, each leg broken or not. */
function familyOf(v: Vessel): { surface: string; crew: boolean[]; chutes: string[]; legs: boolean[] } {
  const crew: boolean[] = [];
  const chutes: string[] = [];
  const legs: boolean[] = [];
  for (const p of v.parts) {
    for (const m of p.modules) {
      if (m.type === 'command' && m.crew > 0) crew.push(m.crewAlive);
      else if (m.type === 'parachute') chutes.push(m.state);
      else if (m.type === 'legs') legs.push(...m.broken);
    }
  }
  return { surface: v.surface, crew, chutes, legs };
}

/** The family's decisions between two of a member's states, as the kinds its `outcome` names. */
function decided(was: ReturnType<typeof familyOf>, now: ReturnType<typeof familyOf>): string[] {
  const out: string[] = [];
  if (now.surface === 'splashed' && was.surface !== 'splashed') out.push('splashed');
  if (now.crew.length === was.crew.length && now.crew.some((x, i) => !x && was.crew[i])) out.push('crewLost');
  if (now.chutes.length === was.chutes.length && now.chutes.some((x, i) => x === 'failed' && was.chutes[i] !== 'failed')) out.push('chuteFailed');
  if (now.legs.length === was.legs.length && now.legs.some((x, i) => x && !was.legs[i])) out.push('jointBroken');
  return out;
}

interface Flown {
  ticks: number;
  /** The server's decisions (`kind:vessel@tick`, the tick its step ended at) and the outcomes that named each kind (`kind:vessel@stamp`). */
  decisions: string[];
  told: string[];
  /** Ticks at which the replica's island was not the server's, and the first few. */
  differs: number;
  first: string[];
}

/** A server and its island-level replica from `server`'s start, `ticks` long; `drive(k, give)` gives inputs to both where the server stands. */
function fly(server: Island, ticks: number, drive?: (k: number, give: (i: IslandInput) => void) => void): Flown {
  server.recordOps = true;
  const replica = decodeIsland((server as IslandImpl).deps, server.encode(), { mode: 'predict' });
  const pending: AppliedOp[] = [];
  const out: Flown = { ticks: 0, decisions: [], told: [], differs: 0, first: [] };
  const state = new Map(server.members.map((m) => [m.vessel.id, familyOf(m.vessel)]));
  for (let k = 0; k < ticks; k++) {
    drive?.(k, (i) => {
      server.applyInput(i);
      replica.applyInput(i);
    });
    const both = stepBoth(server, replica, pending);
    out.ticks++;
    for (const op of both.server.ops) if (op.body.op === 'outcome') for (const o of op.body.outcomes) out.told.push(`${o}:${op.vesselId}@${op.tick}`);
    for (const m of server.members) {
      const now = familyOf(m.vessel);
      const was = state.get(m.vessel.id);
      if (was) for (const kind of decided(was, now)) out.decisions.push(`${kind}:${m.vessel.id}@${server.tick}`);
      state.set(m.vessel.id, now);
    }
    // THE REPLICA IS THE SERVER'S ISLAND TO THE BYTE AT EVERY TICK.
    if (!same(replicated(server), replicated(replica)) || server.hash() !== replica.hash()) {
      out.differs++;
      if (out.first.length < 4) {
        const what = server.members.map((m) => `${m.vessel.id}: ${JSON.stringify(familyOf(m.vessel))} | ${JSON.stringify(replica.member(m.vessel.id) ? familyOf(replica.member(m.vessel.id)!.vessel) : null)}`);
        out.first.push(`tick ${server.tick}: ${what.join('; ')}`);
      }
    }
    if (server.members.length === 0) break;
  }
  return out;
}

/** The law of a flight: the replica's island the server's at every tick, every decision of the family told at its tick; and the flight went through `kind`. */
function holds(r: Flown, kind: string): void {
  const line = JSON.stringify(r);
  expect(r.decisions.some((d) => d.startsWith(`${kind}:`)), line).toBe(true);
  for (const d of r.decisions) expect(r.told, line).toContain(d);
  expect(r.differs, line).toBe(0);
}

describe('the family told at its tick: the replica the server\'s island to the byte at every tick, every decision told by an outcome of its tick', () => {
  it('A SPLASHDOWN at 2 m/s: the surface confirmed \'splashed\'', () => {
    const sc = splashScene(s, 2);
    const r = fly(sc.flight().island, 10 * TPS);
    holds(r, 'splashed');
  });

  it("A CANOPY OPENED OUTSIDE ITS ENVELOPE: the capsule at 250 m/s 3 km over the Earth's sea, its pilot's stage command", () => {
    const deps = { ...s.deps, terrain: flatTerrain(s.defs, { earth: -50 }) };
    const sc = s.defs.scenarios['qa-powered-descent']!;
    const island = createIsland(deps, { id: 'chute', tick: tickOfInstant(sc.startUt, 'qa-powered-descent'), bodyId: 'earth', mode: 'authoritative' });
    const v = craftOf(s.defs, 'capsule');
    const up = { x: 0, y: 0, z: 1 };
    const spin = s.system.spin('earth');
    v.q = quat.fromTo({ x: 0, y: 1, z: 0 }, up);
    v.r = v3.scale(up, s.defs.bodies['earth']!.radius + 3000);
    v.v = v3.add(v3.cross(spin, v.r), v3.scale(up, -250));
    v.w = quat.rotateInv(v.q, spin);
    island.add(v, { pilot: PILOT, attended: true });
    const r = fly(island, 3 * TPS, (k, give) => {
      if (k === 5 || k === 137) give(said({ kind: 'command', vesselId: island.seatOf(PILOT)!.vesselId, command: { kind: 'stage' }, tick: island.tick, accountId: PILOT, seq: k }));
    });
    holds(r, 'chuteFailed');
  });

  for (const sink of [3, 3.5]) {
    it(`A LEG's COLLAPSE: the scenario lander meeting the Moon at ${sink} m/s on its legs`, () => {
      const sc = fallScene(s, { body: 'moon', craft: 'scenario lander', height: 0, sink });
      const r = fly(sc.flight().island, 4 * TPS);
      holds(r, 'jointBroken');
    });
  }

  it("A CREW LOST TO THE G DOSE: the capsule set down on the Moon from 3 m, its crew's dose over its limit (by value, on both sides)", () => {
    const sc = fallScene(s, { body: 'moon', craft: 'capsule', height: 3 });
    const island = sc.flight().island;
    const v = island.members[0]!.vessel;
    // (A tick first, so that the decision's tick is not a control tick: the step that decides it ends off the grid.)
    island.step();
    if ((island.tick + 1) % 4 === 0) island.step();
    // (Over its limit by more than a step's recovery, 0.5 a second under 6 g: judged after it.)
    for (const p of v.parts) if (p.command) p.command.gDose = G_DOSE_LIMIT + 0.01;
    v.gDose = G_DOSE_LIMIT + 0.01;
    const r = fly(island, 2 * TPS);
    holds(r, 'crewLost');
  });
});

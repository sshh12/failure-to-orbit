/**
 * THE FIRST BURST OF A BREAK-UP IN THE STATE FORM (builder 3; the lead's order of 2026-12-03; `followOps` of src/sim/island/twins.ts).
 * A replica applies the same `split` and `destroy` as the server and makes the same pieces from its own copy of
 * the member; with `Island.compactOutcomes` the island follows that copy through the operations (a twin of every
 * member under the threshold watch or in contact, cut and destroyed as the replica's is, pushed by the replica's
 * own blast), so a piece born of a break is told by the leaves in which it differs like any other member.
 *
 * THE SCENE is the client's staging run at the island's level (tests/net/client/harness/reversalRuns.ts,
 * 'staging'): the scenario's stack from its pad, lift-off by staging, the first separation a few seconds later
 * (shutdown at twenty metres), so that the stack comes down on what it left on its pad: within a second some
 * twenty `split` and `destroy` operations and forty outcomes. THE PROOF is the codec's, as for every state form:
 * after every outcome, of either form, the replica's member is the server's leaf for leaf.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { tickOfInstant, utOfTick } from '@/sim/clock';
import { createIsland, decodeIsland, isStateOutcome, type AppliedOp, type BodyFrames, type Island } from '@/sim/island';
import { placeStart, scenarioOf, warmStartSurface } from '@/sim/island/start';
import { seededCraftIds } from '@/sim/vessel';
import { vesselLeaves } from '@/sim/vessel/leaves';
import { controls, input, loadLibrary, PILOT, replicaAgrees, setup, stepBoth, type Setup } from '../sim-island/helpers';
import { approach } from './scenes';

let defs: DefLibrary;
let s: Setup;
beforeAll(async () => {
  defs = await loadLibrary();
  s = setup(defs);
});

/** A member of two islands is ONE vessel to the bit: the same shape, every leaf the same bits. */
function sameMember(a: Island, b: Island, id: string): string | null {
  const x: number[] = [];
  const y: number[] = [];
  const va = a.member(id)?.vessel;
  const vb = b.member(id)?.vessel;
  if (!va || !vb) return `"${id}" is not a member of both`;
  if (vesselLeaves(va, x) !== vesselLeaves(vb, y) || x.length !== y.length) return `"${id}" has another shape on the replica`;
  for (let i = 0; i < x.length; i++) if (!Object.is(x[i], y[i])) return `"${id}": leaf ${i} is ${x[i]} on the server, ${y[i]} on the replica`;
  return null;
}

/** The scenario's stack on its pad in an island of its own, its pilot seated; the server records its operations. */
function onThePad(compact: boolean): { server: Island; replica: Island; id: string } {
  const { scenario, startPad } = scenarioOf(defs, 'lunar-direct');
  const tick = tickOfInstant(scenario.startUt, 'startUt');
  const server = createIsland(s.deps, { id: 'i-1', tick, bodyId: defs.sites[scenario.site]!.bodyId, mode: 'authoritative' });
  const frames = (server as unknown as { frames: BodyFrames }).frames;
  const placed = placeStart(defs, frames, scenario, startPad, { craftId: 'stack', ids: seededCraftIds() }, tick, true);
  server.add(placed.vessel, { pilot: PILOT, attended: true });
  warmStartSurface(frames, placed.bodyId, placed.vessel, utOfTick(tick));
  server.recordOps = true;
  server.compactOutcomes = compact;
  return { server, replica: decodeIsland(s.deps, server.encode(), { mode: 'predict' }), id: placed.vessel.id };
}

interface Burst {
  /** Outcomes stamped within a second of the first `destroy`, by form. */
  whole: { id: string; bytes: number; kinds: string }[];
  state: number;
  stateBytes: number;
  /** All outcomes of the run. */
  outcomes: number;
  bytes: number;
  structural: number;
  members: number;
  wrong: string[];
  serverHash: string;
  replicaHash: string;
}

/** Lift-off by staging at tick 40, the stage command again at each of `stageAt`, the throttle open; 19 s. */
function fly(compact: boolean, stageAt: readonly number[], ticks = 19 * 120): Burst {
  const { server, replica, id } = onThePad(compact);
  const pending: AppliedOp[] = [];
  const out: Burst = { whole: [], state: 0, stateBytes: 0, outcomes: 0, bytes: 0, structural: 0, members: 0, wrong: [], serverHash: '', replicaHash: '' };
  let t0: number | null = null;
  for (let k = 0; k < ticks && server.members.length > 0; k++) {
    for (const i of [server, replica]) {
      if (k === 0) i.applyInput(input(i.tick, { kind: 'controls', vesselId: id, controls: controls({ throttle: 1 }), sasHold: null }));
      const seat = i.seatOf(PILOT);
      if ((k === 40 || stageAt.includes(k)) && seat) i.applyInput({ ...input(i.tick, { kind: 'command', vesselId: seat.vesselId, command: { kind: 'stage' } }), seq: k });
    }
    const both = stepBoth(server, replica, pending);
    out.members = Math.max(out.members, server.members.length);
    for (const o of both.server.ops) {
      const b = o.body;
      if (b.op === 'destroy') t0 ??= o.tick;
      const first = t0 !== null && o.tick - t0 < 120;
      if ((b.op === 'destroy' || b.op === 'split') && first) out.structural++;
      if (b.op !== 'outcome') continue;
      out.outcomes++;
      out.bytes += b.member.length;
      if (first) {
        if (isStateOutcome(b.member)) {
          out.state++;
          out.stateBytes += b.member.length;
        } else out.whole.push({ id: o.vesselId, bytes: b.member.length, kinds: `${b.outcomes.join(',')}${server.member(o.vesselId)?.vessel.surface === 'landed' ? ' surface:landed' : ''}` });
      }
      // THE PROOF: after the outcome, in whichever form, the replica's member IS the server's.
      if (server.member(o.vesselId)) {
        const w = sameMember(server, replica, o.vesselId);
        if (w !== null) out.wrong.push(`tick +${k}, ${isStateOutcome(b.member) ? 'state' : 'whole'} outcome [${b.outcomes.join(',')}]: ${w}`);
      }
    }
    if (server.tick % 4 === 0) {
      const w = replicaAgrees(server, replica);
      if (w !== null) out.wrong.push(`control tick +${k}: ${w}`);
    }
  }
  out.serverHash = server.hash();
  out.replicaHash = replica.hash();
  return out;
}

const text = (b: Burst): string =>
  `${b.members} members at most; the first second from the first destroy: ${b.structural} split and destroy operations, ${b.whole.length} whole members (${b.whole.reduce((n, w) => n + w.bytes, 0)} B${b.whole.length > 0 ? `: ${b.whole.map((w) => `${w.id} [${w.kinds}] ${w.bytes} B`).join(', ')}` : ''}), ${b.state} state forms (${b.stateBytes} B); the run ${b.outcomes} outcomes, ${b.bytes} B`;

describe('the first burst of a break-up', () => {
  it('the stack that comes down on what it left on its pad: the pieces born of the break are told in the state form, the replica holds every member told to the bit, and the only whole members are those the replica held on the pad', () => {
    const whole = fly(false, [400]);
    const compact = fly(true, [400]);
    console.log(`the staging scene, whole members: ${text(whole)}\nthe staging scene, with the state form: ${text(compact)}`);
    expect(whole.wrong).toEqual([]);
    expect(compact.wrong).toEqual([]);
    // The scene is the break-up the client's line flies: twenty-odd pieces, some forty outcomes in the first second.
    expect(whole.members).toBeGreaterThan(15);
    expect(whole.whole.length).toBeGreaterThan(30);
    expect(whole.state).toBe(0);
    // The form is no input of the flight: one server, and both replicas end as it.
    expect(compact.serverHash).toBe(whole.serverHash);
    expect(compact.replicaHash).toBe(whole.replicaHash);
    // WITH THE FORM: no piece born of the break is whole. What is whole is a vessel the replica held ON THE PAD (a launch
    // clamp the wreck knocked loose): its hold and its anchor are no numbers of the vessel, and the form carries numbers.
    // A PIECE THAT LIES LANDED IN THE WRECK IS A STATE FORM TOO (form 2, builder 5): an engine the falling stack no longer
    // destroys under its crash tolerance lies on a piece that is held on the pad; the server has it `surface: 'landed'`
    // (the pair pass tells its step it stands on the ground through its support), a replica's copy, stepped alone,
    // has 'none', and the form states the surface state with the leaves. (Form 1 stated none, and every such piece
    // was whole, 835 B, at each control tick at which it was due: four of them in this scene.)
    // (THE WRECK'S FLIGHT CHANGED WITH THE REVIEW'S FINDING 2 - a vessel in two pairs in one tick, which a stack on its
    // own wreckage is at every tick, has each pair's damage on the part that pair struck: 24 members at most and 20
    // split and destroy operations where the stale index made 25 and 21; 40 outcomes in the first second, 38 of
    // them state forms, where there were 46 and 44. The same outcomes in both forms, as before.)
    expect(compact.state).toBeGreaterThan(30);
    expect(compact.state + compact.whole.length).toBe(whole.whole.length);
    for (const w of compact.whole) expect(w.id.includes('~clamp-'), `${w.id} [${w.kinds}]: ${text(compact)}`).toBe(true);
    expect(compact.whole.length).toBeLessThanOrEqual(4);
    // The burst: under a third of the whole members' bytes.
    const burst = compact.stateBytes + compact.whole.reduce((n, w) => n + w.bytes, 0);
    expect(burst).toBeLessThan(0.33 * whole.whole.reduce((n, w) => n + w.bytes, 0));
  }, 240_000);

  it('eight seeded stagings (the separation between two and five seconds after lift-off, a third stage command in the wreck on every second one): every outcome leaves the replica\'s member the server\'s to the bit, and at most a tenth of the first second\'s outcomes are whole', () => {
    let state = 0;
    let wholeMembers = 0;
    const failures: string[] = [];
    for (let seed = 0; seed < 8; seed++) {
      const first = 40 + 240 + 45 * seed;
      const b = fly(true, seed % 2 === 0 ? [first] : [first, first + 150 + 20 * seed], 16 * 120);
      state += b.state;
      wholeMembers += b.whole.length;
      for (const w of b.wrong) failures.push(`seed ${seed}: ${w}`);
      console.log(`seed ${seed} (separation at +${first}): ${text(b)}`);
    }
    expect(failures).toEqual([]);
    expect(state).toBeGreaterThan(100);
    expect(wholeMembers).toBeLessThanOrEqual(0.1 * (state + wholeMembers));
  }, 600_000);

  it('a crash at 10 m/s in orbit: every outcome of the break is a state form; a parent whose state form a sender did not deliver (`replicaLost`) is told whole with the pieces cut from it', () => {
    const run = (lose: boolean): { whole: string[]; state: string[]; wrong: string[] } => {
      const server = approach(s, 10, 2).island;
      server.recordOps = true;
      server.compactOutcomes = true;
      const replica = decodeIsland(s.deps, server.encode(), { mode: 'predict' });
      const pending: AppliedOp[] = [];
      const out = { whole: [] as string[], state: [] as string[], wrong: [] as string[] };
      let lost = false;
      for (let k = 0; k < 480; k++) {
        const both = stepBoth(server, replica, pending);
        for (const o of both.server.ops) {
          // (The sender's way out, between the break and the control tick that tells it: the ferry's twin is no longer trusted.)
          if (lose && !lost && o.body.op === 'split' && server.tick % 4 !== 0) {
            server.replicaLost(o.vesselId);
            lost = true;
          }
          if (o.body.op !== 'outcome') continue;
          (isStateOutcome(o.body.member) ? out.state : out.whole).push(o.vesselId);
          if (server.member(o.vesselId)) {
            const w = sameMember(server, replica, o.vesselId);
            if (w !== null) out.wrong.push(`tick +${k}: ${w}`);
          }
        }
        if (server.tick % 4 === 0) {
          const w = replicaAgrees(server, replica);
          if (w !== null) out.wrong.push(`control tick +${k}: ${w}`);
        }
      }
      expect(lose ? lost : true).toBe(true);
      return out;
    };
    const kept = run(false);
    expect(kept.wrong).toEqual([]);
    expect(kept.whole).toEqual([]);
    expect(kept.state.length).toBeGreaterThanOrEqual(8);
    const lost = run(true);
    expect(lost.wrong).toEqual([]);
    // The vessel that broke and every piece cut from its twin are whole once; the other party is still told by its leaves.
    expect(lost.whole.length).toBeGreaterThanOrEqual(2);
    expect(lost.whole.length + lost.state.length).toBe(kept.state.length);
    console.log(`a crash at 10 m/s: ${kept.state.length} state forms and no whole member; with the broken vessel's replica lost before the control tick: ${lost.whole.length} whole (${lost.whole.join(', ')}), ${lost.state.length} state forms`);
  }, 120_000);
});

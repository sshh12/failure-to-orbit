/**
 * A REAL break-up as a shard would send it: the vehicle of the island's own replica tests
 * (tests/unit/sim-island/replica.test.ts) thrown at the air too steep and too fast, on an authoritative
 * island that journals its operations. Every operation the island reports becomes an `islandOp` message as it
 * is (its stamp, its vessel id, its body, its checksum); the island's members become a key every second and
 * after every step that changed the member set (a delta names a vessel by its slot in the last key), else a
 * delta. The budget's break-up rows (bandwidth.slow.test.ts) and the `entry-breakup` fixture are made from it.
 */
import type { DeltaPose, IslandEnterMessage } from '@/core/contracts/net';
import type { IslandDeltaMessage, IslandKeyMessage, IslandOpMessage } from '@/core/contracts/wire';
import { Prng } from '@/core/math/hash';
import { quantizePose } from '@/net/codec/quant';
import { helm, SCENE_CRAFT } from '@/net/testing/scenes';
import type { Island, IslandInput } from '@/sim/island';
import type { Vessel } from '@/sim/vessel';
import { controls, input, islandAt, orbiter, PILOT, type Setup } from '../../sim-island/helpers';
import { opOnWire } from './onWire';

const EARTH_MU = 3.986004418e14;

/** A second craft of a scene, whose pieces stand before the pilot's craft in the order of the slots. */
const BESIDE = 'b3n8w5r1c6ys';

export interface BreakupOptions {
  /** The craft is piloted: a pitch input and two stage commands at seeded ticks, so that a replica's own step makes separations on a timer. */
  pilot?: boolean;
  /** The stack of 42 parts, its entry by this seed, burns 5 km beside it. */
  beside?: number;
  /** Ticks after the start of the first stage command, in place of the seeded one. */
  stageAt?: number;
}

/** One 60 Hz step (two ticks) of a flown break-up. */
export interface FlownStep {
  /** The island's tick after the step. */
  tick: number;
  ops: IslandOpMessage[];
  key: IslandKeyMessage | null;
  delta: IslandDeltaMessage | null;
  /** Vessel ids in slot order after the step. */
  members: string[];
}

/** A flown break-up: the island as its pilot enters it, then every step. */
export interface Flight {
  enter: IslandEnterMessage;
  steps: FlownStep[];
  /** The pilot's inputs, each applied by the server when it stood at `atTick` (before its step from that tick): a predicting replica applies the same. */
  inputs: { atTick: number; input: IslandInput }[];
}

/**
 * THE ISLAND OF A BREAK-UP BEFORE ITS FIRST STEP, as `flyBreakup` flies it (the same craft, the same entry by
 * `seed`, the same pilot's inputs): the authoritative island itself, the `islandEnter` a session is sent of it,
 * and the inputs with the ticks they are applied at. For a case that holds a replica against THE SERVER'S ISLAND,
 * not only against its hashes (a member in contact is held to a tolerance: `Island.contactTolerance`): it steps
 * the island itself, as `flyBreakup` does (the inputs of a tick, then `step`).
 */
export function startBreakup(s: Setup, stages: number, seed: number, islandNumber: number, options: BreakupOptions = {}): { island: Island; enter: IslandEnterMessage; inputs: Flight['inputs'] } {
  const island: Island = islandAt(s, 'earth', 'authoritative');
  island.recordOps = true;
  const thrown = (id: string, gone: number, by: number, z: number): Vessel => {
    const rng = new Prng(by);
    return orbiter(s.defs, id, gone, EARTH_MU, 6_371_000 + 35_000 + 25_000 * rng.next(), { x: 0, y: 0, z }, { x: -2500 - 3500 * rng.next(), y: -4000 * rng.next(), z: 0 });
  };
  island.add(thrown(SCENE_CRAFT, stages, seed, 0), { pilot: PILOT, attended: true });
  if (options.beside !== undefined) island.add(thrown(BESIDE, 4, options.beside, 5000));
  const state = island.encode();
  const enter: IslandEnterMessage = { type: 'islandEnter', island: islandNumber, islandId: island.id, clockId: 'live', epoch: 1, tick: island.tick, members: island.members.map((m) => m.vessel.id), state: { encoding: 'raw', rawLength: state.length, bytes: state } };
  const inputs: Flight['inputs'] = [];
  if (options.pilot) {
    const p = new Prng(seed * 7919);
    const seeded = 5 + Math.floor(60 * p.next());
    const first = options.stageAt ?? seeded;
    const second = first + 5 + Math.floor(60 * p.next());
    const pitch = controls({ pitch: 2 * p.next() - 1 });
    const t0 = island.tick;
    inputs.push({ atTick: t0, input: { ...input(t0, { kind: 'controls', vesselId: SCENE_CRAFT, controls: pitch, sasHold: null }), seq: 0 } });
    for (const k of [first, second]) inputs.push({ atTick: t0 + k, input: { ...input(t0 + k, { kind: 'command', vesselId: SCENE_CRAFT, command: { kind: 'stage' } }), seq: k } });
  }
  return { island, enter, inputs };
}

/**
 * Fly it for `seconds`: `stages` stages gone (7: the capsule; 4: the stack of 42 parts), the entry seeded as
 * the replica tests seed it, the craft with an id as the directory issues them. `island` is the number the
 * messages carry.
 */
export function flyBreakup(s: Setup, stages: number, seed: number, seconds: number, islandNumber: number, options: BreakupOptions = {}): Flight {
  const { island, enter, inputs } = startBreakup(s, stages, seed, islandNumber, options);
  const out: FlownStep[] = [];
  let seq = 0;
  let key: IslandKeyMessage | null = null;
  let keyIds = '';
  for (let k = 0; k < seconds * 60; k++) {
    const ops: IslandOpMessage[] = [];
    for (let i = 0; i < 2 && island.members.length > 0; i++) {
      for (const given of inputs) {
        if (given.atTick !== island.tick) continue;
        // A pilot's command makes its separations in the command itself and reports no operation (island-core 1.8).
        if ((island.applyInput(given.input).report?.ops.length ?? 0) > 0) throw new Error('an input reported operations: they would have to travel before the step of their tick');
      }
      for (const op of island.step().ops) ops.push(opOnWire({ type: 'islandOp', island: islandNumber, epoch: 1, tick: op.tick, seq: ++seq, vesselId: op.vesselId, body: op.body, checksum: op.checksum }));
    }
    const members = island.members;
    const ids = members.map((m) => m.vessel.id);
    const step: FlownStep = { tick: island.tick, ops, key: null, delta: null, members: ids };
    if (members.length > 0) {
      if (key === null || k % 60 === 0 || ids.join('\n') !== keyIds) {
        key = {
          type: 'islandKey',
          island: islandNumber,
          tick: island.tick,
          vessels: members.map((m, slot) => {
            const v = m.vessel;
            return { slot, frame: null, pos: { ...v.r }, vel: { ...v.v }, att: { x: Math.fround(v.q.x), y: Math.fround(v.q.y), z: Math.fround(v.q.z), w: Math.fround(v.q.w) }, rate: { x: Math.fround(v.w.x), y: Math.fround(v.w.y), z: Math.fround(v.w.z) }, acc: null, stations: [helm(0, [])] };
          }),
        };
        keyIds = ids.join('\n');
        step.key = key;
      } else {
        const against = key;
        step.delta = {
          type: 'islandDelta',
          island: islandNumber,
          tick: island.tick,
          keyTick: against.tick,
          vessels: members.map((m, slot) => {
            const v = m.vessel;
            const pose = {} as DeltaPose;
            quantizePose(against.vessels[slot]!, island.tick - against.tick, { pos: v.r, vel: v.v, att: v.q, rate: v.w }, pose);
            return { slot, pose, supported: null, stations: null, fast: null };
          }),
        };
      }
    }
    out.push(step);
  }
  return { enter, steps: out, inputs };
}

/**
 * When the pilot has to stage for the timed separation to fall in the very step in which a piece of the craft beside it is gone. That
 * craft burns the same whatever the pilot does.
 */
export function stagingOnALoss(s: Setup, stages: number, seed: number, beside: number): number {
  const flight = flyBreakup(s, stages, seed, 4, 1, { pilot: true, beside });
  const ops = flight.steps.flatMap((st) => st.ops.map((op) => ({ op, members: st.members })));
  const staged = flight.inputs[1]!.atTick;
  const own = ops.find((x) => x.op.body.op === 'split' && x.op.vesselId === flight.enter.members.at(-1));
  if (!own) throw new Error(`stages ${stages}, seed ${seed}, beside ${beside}: the ship beside does not stage`);
  const delay = own.op.tick - staged;
  const loss = ops.find((x) => x.op.body.op === 'destroy' && !x.members.includes(x.op.vesselId) && x.op.tick - delay > flight.enter.tick);
  if (!loss) throw new Error(`stages ${stages}, seed ${seed}, beside ${beside}: no piece is lost after the ship beside has staged`);
  return loss.op.tick - delay - flight.enter.tick;
}

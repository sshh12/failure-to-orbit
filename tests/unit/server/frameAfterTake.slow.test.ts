/**
 * A FRAME AFTER EVERY TAKE THAT HANDED A SESSION A CARRIED INPUT (the lead's ruling of 2026-12-08, until the wire states a
 * take's tick itself): the client's replica places another pilot's input (an `islandOp` 'input', carried since protocol
 * 10) by where the server stood when it took it, and reads that from the frame that follows the take in the same part of
 * the pass - THE `tick` OF AN `islandKey`, OR OF AN `islandDelta` THAT IS NO CONTROL FRAME (a delta's `tick` is the
 * island's tick when it was made; a delta states only the groups that changed against its key, and states its tick with
 * none - no pose is needed), or an `islandEnter` (the island whole at its tick). A control frame (`isControlFrame`: one
 * member, its controls alone) is not such a frame: its `tick` is the change's, ahead of the island for an input queued.
 *
 * WHAT WAS FRAMELESS BEFORE (builder 18's kept case, traced by builder 19): a pass frames a session when its pilot's
 * island has moved since the session's last frame (server/shard/core.ts `partOf`). The two takes of Bob's SAS and of his
 * lights that reached Ann with no frame were carried out in a pass in which her island had NOT moved: the pass before
 * them was the rig's own ask (`liveTick` is a `core.pass()`), which stepped her island to 324 (504) and framed her there,
 * and which that case did not watch - its "last frame at 319" was the last it had seen. Right by the rule as built; the
 * ruling adds the frame (framed again at the island's tick; a key where the delta would have a control frame's shape).
 *
 * THIS CASE WATCHES EVERY PASS OF THE CORE, THE RIG'S ASKS INCLUDED. The flight: Ann and Bob in one island in orbit (Bob's
 * seat off and on, his SAS, his socket lost and back, his lights; each command stamped from a `liveTick` ask, so taken in
 * a pass in which the island stood), then two pilots lifting off from Ka Lae with a lever sample every pass.
 */
import { expect, it } from 'vitest';
import type { ServerMessage } from '@/core/contracts/net';
import { encodeFrame, isControlFrame } from '@/net';
import { loadLibrary } from '../session/fixtures';
import { makeRig } from './rig';

const SITE = 'ka-lae';
const LEAD = 18;

/** A message from which a session reads where the server stood: a key, an enter, a delta that is no control frame. */
const frameOf = (m: ServerMessage): boolean => m.type === 'islandKey' || m.type === 'islandEnter' || (m.type === 'islandDelta' && !isControlFrame(m));

it('A FRAME AFTER EVERY TAKE THAT CARRIED AN INPUT: every part of a pass that hands a session another pilot\'s input also holds a key, an enter or a delta that is no control frame, whose tick is the island\'s', async () => {
  const defs = await loadLibrary();
  const bodyId = defs.sites[SITE]!.bodyId;
  const a = await makeRig(null, { rules: 'default' });
  /** Per session: the parts that handed a carried input, those framed, those framed again at the last frame's tick (the island stood) and their bytes, and what was found wanting. */
  const tally = new Map<number, { carried: number; framed: number; again: number; againBytes: number; keys: number; bare: string[] }>();
  const lastFrame = new Map<number, number>();
  let passes = 0;
  // (Every pass of the core is cut out of the messages: the rig's asks are passes too.)
  const seen = new Map<number, number>();
  const corePass = a.core.pass.bind(a.core);
  a.core.pass = async () => {
    const wait = await corePass();
    passes++;
    for (const [n, list] of a.messages) {
      const fresh = list.slice(seen.get(n) ?? 0) as ServerMessage[];
      seen.set(n, list.length);
      const before = lastFrame.get(n);
      const frames = fresh.filter(frameOf);
      if (frames.length > 0) lastFrame.set(n, (frames[frames.length - 1] as { tick: number }).tick);
      const inputs = fresh.filter((m) => m.type === 'islandOp' && m.body.op === 'input');
      if (inputs.length === 0) continue;
      const t = tally.get(n) ?? { carried: 0, framed: 0, again: 0, againBytes: 0, keys: 0, bare: [] };
      t.carried++;
      // THE FRAME FOLLOWS THE TAKE: after the last input handed, not older than the session's last frame.
      const last = fresh.lastIndexOf(inputs[inputs.length - 1]!);
      const after = fresh.slice(last + 1).filter(frameOf) as (ServerMessage & { tick: number })[];
      const f = after[after.length - 1];
      if (f && (before === undefined || f.tick >= before)) {
        t.framed++;
        if (f.type === 'islandKey') t.keys++;
        if (f.tick === before) {
          t.again++;
          t.againBytes += encodeFrame([f]).byteLength;
        }
      } else t.bare.push(`pass ${passes}: ${fresh.map((m) => (m.type === 'islandOp' ? `${m.body.op}@${m.tick}` : m.type === 'islandDelta' ? `delta@${m.tick}${isControlFrame(m) ? ' (control frame)' : ''}` : m.type)).join(' ')} (the last frame at ${before ?? 'none'})`);
      tally.set(n, t);
    }
    return wait;
  };
  const run = async (s: number): Promise<void> => {
    for (let k = Math.round(s * 30); k > 0; k--) await a.run(1 / 30 - 0.001);
  };
  const orbit = (nu: number) => ({ bodyId, periapsisAltitude: 400_000, apoapsisAltitude: 400_000, inclinationDeg: 20, lanDeg: 0, argPeDeg: 0, trueAnomalyDeg: nu });
  a.tell({ t: 'open', session: 1, accountId: 'acc-1', callsign: 'ANN', token: 'tok-1', resume: false }, { t: 'open', session: 2, accountId: 'acc-2', callsign: 'BOB', token: 'tok-2', resume: false });
  await run(0.2);
  const seeded = await a.seed({ form: 'vehicles', orbit: orbit(60), crafts: [{ vehicleId: 'solstice-kestrel', stagesAlreadyFired: 4, ownerId: 'acc-1', name: 'Ann' }] }, { form: 'vehicles', orbit: orbit(60.0001), crafts: [{ vehicleId: 'solstice-kestrel', stagesAlreadyFired: 4, ownerId: 'acc-2', name: 'Bob' }] });
  const ids = seeded.made.map((m, i) => {
    if (!m.ok) throw new Error(`seed ${i} was refused: ${m.error}`);
    return m.vesselId;
  });
  a.client(1, { type: 'attach', reqId: 1, vesselId: ids[0]!, clockId: null });
  a.client(2, { type: 'attach', reqId: 1, vesselId: ids[1]!, clockId: null });
  await run(1.5);
  a.client(2, { type: 'detach', reqId: 2 });
  await run(0.5);
  a.client(2, { type: 'attach', reqId: 3, vesselId: ids[1]!, clockId: null });
  await run(0.5);
  a.client(2, { type: 'command', cmdId: 4, tick: (await a.liveTick()) + LEAD, command: { kind: 'sas', on: true } });
  await run(0.5);
  a.tell({ t: 'lost', session: 2, over: false });
  await run(0.5);
  a.tell({ t: 'open', session: 3, accountId: 'acc-2', callsign: 'BOB', token: 'tok-2', resume: true });
  await run(0.5);
  a.client(3, { type: 'command', cmdId: 5, tick: (await a.liveTick()) + LEAD, command: { kind: 'lights' } });
  await run(1);
  // Two pilots on pads of the site, lifting off with a lever sample every pass (each alone in its island: nothing of one is carried to the other).
  for (const [n, pad] of [[4, 'lc-1'], [5, 'lc-2']] as const) {
    a.tell({ t: 'open', session: n, accountId: `acc-${n}`, callsign: `P${n}`, token: `tok-${n}`, resume: false });
    await run(0.2);
    a.client(n, { type: 'subscribe', change: { padSites: [SITE] } }, { type: 'spawn', reqId: 1, request: { vehicleId: 'meridian-lunar', site: SITE, pad, slot: { kind: 'live' }, name: `P${n}` } });
    await run(1.5);
  }
  const t0 = await a.liveTick();
  for (let k = 0; k < 120; k++) {
    for (const n of [4, 5]) a.client(n, { type: 'input', samples: [{ seq: k + 1, applyTick: t0 + LEAD + 4 * k, sasHold: null, throttle: 255, pitch: 0, yaw: 0, roll: 0, tx: 0, ty: 0, tz: 0 }] });
    if (k === 0) for (const n of [4, 5]) a.client(n, { type: 'command', cmdId: 9, tick: t0 + LEAD, command: { kind: 'stage' } });
    await a.run(1 / 30 - 0.001);
  }
  console.log([`${passes} passes of the core watched`, ...[...tally].map(([n, t]) => `session ${n}: ${t.carried} parts handed a carried input, ${t.framed} framed after it (${t.keys} by a key), ${t.again} framed again at the last frame's tick (${t.againBytes} B)${t.bare.length ? `; WITHOUT A FRAME: ${t.bare.join('; ')}` : ''}`)].join('\n'));
  // Ann is handed Bob's inputs (his seat, the SAS and the lights at least); Bob, back on another socket, Ann's none (she sends none).
  const ann = tally.get(1);
  expect(ann?.carried ?? 0, 'session 1 is handed Bob\'s inputs').toBeGreaterThanOrEqual(3);
  for (const [n, t] of tally) expect(t.bare, `session ${n}: parts that handed a carried input with no frame after it`).toEqual([]);
  // THE TWO TAKES THE RULE AS BUILT LEFT FRAMELESS (Bob's SAS and lights, each taken in a pass in which Ann's island stood): framed again at its tick.
  expect(ann!.again, 'session 1: takes framed again at the tick of the last frame (the island stood)').toBeGreaterThanOrEqual(2);
}, 600_000);

/**
 * Records the message fixtures of tests/unit/net/fixtures: what a server sends about flights of the QA scenarios, made by the
 * functions a server makes it with (src/universe/messages.ts) over the host of a real session: the key of the pilot's island
 * every second and deltas between them at 10 Hz, with stations and what changed of the modules, every operation, every event,
 * the clock and the census entry of the vessel. The last scene is an island alone: the stack of 42 parts thrown at the air
 * (../helpers/breakup.ts), its enter, its operations, a key every second and after every change of its members, deltas at 10 Hz.
 *
 *   npx tsx tests/unit/net/fixtures/record.ts
 */
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONTROL_TICK_STEPS } from '@/core/contracts/sim';
import type { ServerMessage } from '@/core/contracts/wire';
import { assembleFrame, encodeMessage } from '@/net/codec/framing';
import { HandleTableOut } from '@/net/codec/handles';
import { quantizePose } from '@/net/codec/quant';
import { encodeRecording, type RecordedFrame } from '@/net/record/recorder';
import { controlProfiles } from '@/sim/control/stations';
import { censusEntryOf, clockMessageOf, eventMessageOf, islandDeltaOf, islandEnterOf, islandKeyOf, islandOpOf, type KeyFrame, type Stated } from '@/universe/messages';
import type { UniverseHost } from '@/universe/host';
import { stationsOf } from '@/universe/stations';
import type { Universe } from '@/universe/universe';
import { setup } from '../../sim-island/helpers';
import { active, controls as neutral, flatTerrain, loadLibrary, makeSim } from '../../session/fixtures';
import { flyBreakup } from '../helpers/breakup';

const dir = path.dirname(fileURLToPath(import.meta.url));

interface Scene {
  name: string;
  scenario: string;
  seconds: number;
  /** What the pilot of the scene does at a time (s). */
  pilot(t: number): { throttle: number; pitch: number; roll: number; translate: { x: number; y: number; z: number }; stage: boolean };
}

const SCENES: Scene[] = [
  {
    name: 'leo-coast-rcs',
    scenario: 'qa-leo',
    seconds: 20,
    pilot: (t) => ({ throttle: 0, pitch: t > 4 && t < 6 ? 0.4 : 0, roll: t > 8 && t < 9 ? -0.6 : 0, translate: { x: t > 10 && t < 14 ? 1 : 0, y: 0, z: t > 15 && t < 16 ? -1 : 0 }, stage: false }),
  },
  {
    name: 'ascent-staging',
    scenario: 'lunar-direct',
    seconds: 16,
    pilot: (t) => ({ throttle: 1, pitch: t > 12 && t < 20 ? 0.15 : 0, roll: 0, translate: { x: 0, y: 0, z: 0 }, stage: t > 0.5 && t < 0.6 }),
  },
  {
    name: 'entry-chutes',
    scenario: 'qa-drogues',
    seconds: 30,
    pilot: () => ({ throttle: 0, pitch: 0, roll: 0, translate: { x: 0, y: 0, z: 0 }, stage: false }),
  },
];

/** The frames of one session, and how many messages of each kind went into them. */
function tape(): { frames: RecordedFrame[]; counts: Record<string, number>; out: (atMs: number, msgs: readonly ServerMessage[]) => void } {
  const frames: RecordedFrame[] = [];
  const counts: Record<string, number> = {};
  // The session's names: new ones go out as a `handles` message at the head of the frame.
  const table = new HandleTableOut();
  const out = (atMs: number, msgs: readonly ServerMessage[]): void => {
    if (msgs.length === 0) return;
    for (const m of msgs) counts[m.type] = (counts[m.type] ?? 0) + 1;
    const records = msgs.map((m) => encodeMessage(m, table));
    const handles = table.takePending();
    frames.push({ atMs, dir: 's2c', conn: 0, bytes: assembleFrame(handles ? [encodeMessage(handles), ...records] : records) });
  };
  return { frames, counts, out };
}

async function recordScene(scene: Scene, defs: Awaited<ReturnType<typeof loadLibrary>>): Promise<{ frames: RecordedFrame[]; counts: Record<string, number> }> {
  const sim = await makeSim(defs, scene.scenario, flatTerrain(defs, { earth: -100, moon: 0 }));
  const { universeHost: host, directory: u } = sim as unknown as { universeHost: UniverseHost; directory: Universe };
  const { frames, counts, out } = tape();
  const ownRow = () => u.vessels.get(active(sim.peek()).id)!;
  const own = () => host.islandOfMember(ownRow().id)!;
  const stated: Stated = { stations: (m) => stationsOf(m.vessel, controlProfiles(defs)), numberOf: () => 0, own: null };
  // What an island says while it is stepped waits here for the frame of its step.
  const said: ServerMessage[] = [];
  let seq = 0;
  const listened = host.listener;
  host.listener = {
    ...listened,
    ops: (id, ops) => {
      if (id === own().id) for (const op of ops) said.push(islandOpOf(host, id, op, ++seq));
    },
    events: (source, events) => {
      listened.events?.(source, events);
      for (const e of events) said.push(eventMessageOf(e, source.tick, 1, false));
    },
  };
  let key: KeyFrame | null = null;
  const steps = scene.seconds * 120;
  own().island.recordOps = true;
  out(0, [clockMessageOf(u, ownRow().crafts[0]!.ownerId!, 'live')!, islandEnterOf(host, own().id)!]);
  for (let i = 0; i <= steps; i++) {
    const t = i / 120;
    const atMs = (1000 * i) / 120;
    const c = scene.pilot(t);
    if (i % CONTROL_TICK_STEPS === 0) {
      sim.setControls({ ...neutral(), throttle: c.throttle, pitch: c.pitch, roll: c.roll, translate: c.translate });
      if (c.stage) sim.commands.stage();
    }
    out(atMs, said.splice(0, said.length));
    const { id, island } = own();
    const delta = i % 120 === 0 || key === null ? null : i % 12 === 0 ? islandDeltaOf(host, id, key, quantizePose, stated) : null;
    if (delta) out(atMs, [delta]);
    else if (i % 12 === 0) {
      key = islandKeyOf(host, id, stated)!;
      const n = counts['relevantDelta'] ?? 0;
      out(atMs, [key.message, { type: 'relevantDelta', seq: n + 1, baseSeq: n, tick: island.tick, changed: [censusEntryOf(u, ownRow())], removed: [], elements: [] }, { type: 'durable', tick: island.tick - 30 }]);
    }
    if (sim.needsIntegration || i < steps) sim.step();
    const pending = sim.terrainPending();
    if (pending) await pending;
  }
  return { frames, counts };
}

/** The break-up scene: seconds flown, and the entry (stages gone, seed) of ../helpers/breakup.ts. */
const BREAKUP = { name: 'entry-breakup', seconds: 16, stages: 4, seed: 3 };

function recordBreakup(defs: Awaited<ReturnType<typeof loadLibrary>>): { frames: RecordedFrame[]; counts: Record<string, number> } {
  const flight = flyBreakup(setup(defs), BREAKUP.stages, BREAKUP.seed, BREAKUP.seconds, 1);
  const { frames, counts, out } = tape();
  out(0, [flight.enter]);
  flight.steps.forEach((step, k) => {
    // The operations of the step in the island's order, then the key they led to; a delta every sixth step.
    const msgs: ServerMessage[] = [...step.ops];
    if (step.key) msgs.push(step.key);
    else if (step.delta && k % 6 === 0) msgs.push(step.delta);
    out((1000 * (k + 1)) / 60, msgs);
  });
  return { frames, counts };
}

const defs = await loadLibrary();
const manifest: Record<string, { file: string; frames: number; bytes: number; messages: Record<string, number>; scenario: string; seconds: number }> = {};
for (const scene of SCENES) {
  const { frames, counts } = await recordScene(scene, defs);
  const bytes = encodeRecording(frames);
  const file = `${scene.name}.fspw`;
  writeFileSync(path.join(dir, file), bytes);
  manifest[scene.name] = { file, frames: frames.length, bytes: bytes.length, messages: counts, scenario: scene.scenario, seconds: scene.seconds };
  console.log(`${file}: ${frames.length} frames, ${bytes.length} B, ${JSON.stringify(counts)}`);
}
{
  const { frames, counts } = recordBreakup(defs);
  const bytes = encodeRecording(frames);
  const file = `${BREAKUP.name}.fspw`;
  writeFileSync(path.join(dir, file), bytes);
  manifest[BREAKUP.name] = { file, frames: frames.length, bytes: bytes.length, messages: counts, scenario: `island: the stack of 42 parts (stages gone ${BREAKUP.stages}) thrown at the air, seed ${BREAKUP.seed}`, seconds: BREAKUP.seconds };
  console.log(`${file}: ${frames.length} frames, ${bytes.length} B, ${JSON.stringify(counts)}`);
}
writeFileSync(path.join(dir, 'fixtures.json'), `${JSON.stringify(manifest, null, 2)}\n`);

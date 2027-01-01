/**
 * THE CONFORMANCE OF `NetSession` (brief `netcode-client`, the lead's order (i): "the fake session's
 * conformance (tests/unit/fakes) run against `NetSession` over the in-process host"; ARCHITECTURE 17.1: every
 * scene of the fake is held to "the output of a real LocalSession in the same situation").
 *
 * The same line, drawn for the session the lobby flies on: a `NetSession` behind a 150 ms link, seated in the
 * craft of a scenario on the in-process server, against `createSession` of the same scenario on the same
 * ground AT THE SAME TICK. The two snapshots (`peek()`: the true state at the tick, never interpolated) are
 * walked together: every vessel, every part, every element of every array, every field. Two values agree when
 * they are equal TO THE BIT. Where a network session legitimately states something else, ONE table,
 * `DIFFERENCES`, names the field, the situations and the reason; a field that differs without a row fails the
 * test, and so does a row that no situation needs.
 *
 * The situations are those of the fake's conformance (tests/unit/fakes/fakeSession.test.ts, `SCENARIO_OF`):
 * the pad, the low orbit, the translunar coast, the lunar orbit, the lunar surface, the entry, the canopies;
 * and the ship of the lunar surface set down in air, on the home body and on a flattened one (`LANDED_IN_AIR`).
 * Its eighth, the ascent, is a flight and not a start state: two sessions fly the same ascent only with the
 * same levers at the same ticks, which is the bit-equality of the replica (./solo.test.ts), so here the
 * ascent is held to the SHAPE of the snapshot (the same fields, of the same kinds) and no value.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary, ScenarioStart } from '@/core/contracts/defs';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { SimSnapshot } from '@/core/contracts/sim';
import { quat } from '@/core/math/quat';
import { utOfTick } from '@/sim/clock';
import { statePose } from '@/sim/island/scenarioStart';
import { buildSurfaceTargets } from '@/sim/nav';
import { library, profileOf, World, type Bot } from '../../net/client/harness/world';
import { flatTerrain, makeSim, settleTerrain } from '../session/fixtures';

const SITUATIONS = {
  pad: 'lunar-direct',
  lowOrbit: 'qa-leo',
  translunar: 'qa-translunar',
  lunarOrbit: 'qa-lunar-orbit',
  lunarSurface: 'qa-lunar-surface',
  homeGround: 'landed-earth',
  thinAir: 'landed-mars',
  reentry: 'qa-entry',
  chutes: 'qa-drogues',
} as const;
type Situation = keyof typeof SITUATIONS | 'ascent';

/** Made of the lunar surface's: no scenario of the game starts on the ground of a body with air. */
const LANDED_IN_AIR = { 'landed-earth': { bodyId: 'earth', latDeg: 10, lonDeg: 20 }, 'landed-mars': { bodyId: 'mars', latDeg: 40, lonDeg: 20 } };

/** Starts moved by less than a tenth of a second onto the ticks both sessions predict a craft under drag at. */
const ON_THE_GRID = [SITUATIONS.chutes];
const PREDICT_TICKS = 12;

/**
 * A start in flight, its velocity changed by less than a part in a billion until the attitude along it keeps every bit when it is
 * normalized again. The one step the seat's craft makes does that, and one attitude in ten has other last digits after it.
 */
function steady(start: ScenarioStart): ScenarioStart {
  if (start.kind !== 'state') return start;
  for (let k = 0; k < 1000; k++) {
    const moved: typeof start = { ...start, v: [start.v[0] * (1 + k * 1e-12), start.v[1], start.v[2]] };
    const { q } = statePose(moved);
    const again = quat.normalize(q);
    if (q.x === again.x && q.y === again.y && q.z === again.z && q.w === again.w) return moved;
  }
  throw new Error('no attitude near this start keeps its bits');
}

interface Difference {
  /** The path of the field with every array index replaced by `[]`. */
  path: RegExp;
  /** The situations the row is for; absent = every one. */
  only?: readonly Situation[];
  /** What must still hold of two numbers: |net - local| <= within x max(1, |net|, |local|). Absent: the field is not compared. */
  within?: number;
  reason: string;
}

/**
 * WHERE A NetSession STATES SOMETHING ELSE THAN A LocalSession IN THE SAME SITUATION, AND WHY. Everything not
 * named here is equal to the bit. The first row that names a field is the field's row.
 */
const DIFFERENCES: readonly Difference[] = [
  { path: /^revision$/, reason: 'counts the state changes of THIS session (17.2): a replica counts its own advances' },
  { path: /^scenario(\.|$)/, reason: 'a network session flies no scenario: the lobby has none and no objectives are on the wire (request lead-14); with it `milestones` stays empty, as it is in a LocalSession before the first is reached (every situation here)' },
  { path: /^missionScenarioId$/, reason: "whose rules the active craft's objectives keep (B02 of docs/qa/v2/trailer-platform-feedback.md): a LocalSession states its craft's mission; a network session has no objectives on the wire and does not state the field (it is optional in the contract)" },
  { path: /^time\.(liveTick|offset|relation|clockId|clockKind|members|offers|maxRate|limitedBy)(\.|\[|$)/, reason: "the time strip is the lobby's: the live clock with its members, where a session of one has a clock of its own and nobody else (net.ts, `TimeView`)" },
  { path: /^warp\.(maxIndex|limitedBy)$/, reason: "the highest rate is what the pilot's clock grants (`ClockMessage.maxRate`), where a LocalSession reads its own warp ladder" },
  { path: /^(viewer|people)$/, reason: 'who looks and who is about: the lobby has people in it, on foot and in their seats; practice has none yet' },
  { path: /^vessels\[\]\.crafts\[\]\.ownerId$/, reason: 'a craft of the lobby has an owner (the account it was entered for); the craft of a session of one has none' },
  { path: /^vessels\[\]\.helm\.(accountId|callsign)$/, reason: 'the account that flies: of the lobby there, the one pilot of a session of one here' },
  { path: /^terrain\.pending$/, only: ['pad'], reason: 'a request for ground in flight at the instant of the snapshot: the two sessions asked their terrain at different instants' },
  { path: /^(vessels\[\]\.crafts\[\]\.)?staging\.stages\[\]\.(twr|deltaVNow)$/, within: 1e-12, reason: 'the stage figures are worked out when the stage list is first read, at the tick of that read (the seat, half a second after the start, against the start): the propellant of that tick, the last digits' },
  {
    path: /^vessels\[\]\.parts\[\]\.(tempSkin|modules\[\]\.surfaceTemp)$|^readouts\.maxTempFraction$/,
    only: ['lowOrbit', 'translunar', 'lunarOrbit', 'reentry'],
    within: 1e-5,
    reason: "ONE INTEGRATED STEP: the island of a craft the directory held makes one step for the seat's input (island-core invariant 9), and a part cools by microkelvins in it; a session's own craft is seated before its first tick",
  },
  {
    path: /^vessels\[\]\.parts\[\]\.(tempSkin|modules\[\]\.surfaceTemp)$|^readouts\.maxTempFraction$/,
    only: ['lunarSurface', 'homeGround', 'thinAir'],
    within: 4e-3,
    reason: 'what rests is the ship its document makes, and a document says nothing of a part that is within a kelvin of a new one',
  },
  {
    path: /^vessels\[\]\.aero\.(aoa|airVelocity\.[xyz])$|^readouts\.angleOfAttack$/,
    only: ['lowOrbit', 'translunar', 'lunarOrbit', 'reentry'],
    reason: 'the same step evaluated the flow about the craft (in vacuum: its velocity against the rotating frame, of no meaning there); a craft that has never been stepped states zeros',
  },
  {
    path: /^vessels\[\]\.q\.[xyzw]$|^navball\.((qVesselToHorizon|markers)\.|(pitch|heading|roll)Deg$)|^readouts\.tiltFromVertical$/,
    only: ['lowOrbit', 'translunar', 'lunarOrbit', 'reentry'],
    within: 1e-13,
    reason: 'the same step brings the attitude to length one again, which may move its last digit',
  },
  {
    path: /^vessels\[\]\.(aero\.(airDensity|pressure)|parts\[\]\.modules\[\]\.ambientPressure)$/,
    only: ['homeGround', 'thinAir'],
    within: 1e-10,
    reason: 'the height of a ship at rest on a body that turns flickers in its last digit from tick to tick, in either session',
  },
  // (UNDER DRAG the conic is predicted again every 12 steps: counted from the first step of a LocalSession, on the
  // tick grid in a NetSession, so that two clients that watch one craft draw one line. The canopies' start is put on
  // that grid here (`ON_THE_GRID`), the two counts fall on the same ticks, and the patches agree as the others do.)
  { path: /^readouts\.landingTarget\.predicted\./, only: ['translunar', 'reentry'], within: 1e-9, reason: 'the predicted impact point is the end of the predicted patch (below): its last digits' },
  { path: /^readouts\.target\.closestApproaches\[\]\.relSpeed$/, within: 1.5e-3, reason: 'an approach is searched to the second, over a window that begins where each session predicted: the speed turns by up to 9 m/s in one' },
  { path: /^readouts\.target\.closestApproaches\[\]\./, within: 1e-7, reason: 'the closest approaches are found on the predicted patches (below), to the resolution of the search in time' },
  { path: /^patches\.(current|planned)\[\]\.markers\[\]\./, within: 1.5e-3, reason: 'a marker of a closest approach is where the craft is at the instant the search found, to the second (as above): 8 km of a low orbit' },
  { path: /^patches\.(current|planned)\[\]\.(nuStart|nuEnd)$/, within: 1e-3, reason: 'a patch begins at the tick it was predicted at, and the session predicts when it is seated (half a second after the start): the true anomaly of that tick' },
  { path: /^patches\.(current|planned)\[\]\.conic\.p$/, only: ['translunar'], within: 1e-8, reason: 'the same last digits behind the Moon: a close passage makes more of what the two conics that lead to it differ by' },
  { path: /^patches\.(current|planned)\[\]\./, within: 1e-9, reason: 'the conic of one orbit from the state at another tick (as above): the last digits of its elements, its markers and its end' },
];

let defs: DefLibrary;

beforeAll(async () => {
  defs = await library();
  const base = defs.scenarios[SITUATIONS.lunarSurface]!;
  for (const id of ON_THE_GRID) defs.scenarios[id] = { ...defs.scenarios[id]!, startUt: utOfTick(Math.round((defs.scenarios[id]!.startUt * TICKS_PER_SECOND) / PREDICT_TICKS) * PREDICT_TICKS) };
  for (const id of Object.values(SITUATIONS)) if (defs.scenarios[id]) defs.scenarios[id] = { ...defs.scenarios[id]!, start: steady(defs.scenarios[id]!.start) };
  for (const [id, at] of Object.entries(LANDED_IN_AIR)) defs.scenarios[id] = { ...base, id, start: { kind: 'landed', ...at }, target: null, suggestedLanding: null };
});

/** Every leaf at which two values differ, by path. Numbers and everything else: equal to the bit (`Object.is`, with -0 the same as 0). */
function walk(a: unknown, b: unknown, path: string, out: { path: string; net: unknown; local: unknown }[]): void {
  if (a === b || (typeof a === 'number' && typeof b === 'number' && Number.isNaN(a) && Number.isNaN(b))) return;
  if (ArrayBuffer.isView(a) && ArrayBuffer.isView(b)) {
    const x = a as unknown as ArrayLike<number>;
    const y = b as unknown as ArrayLike<number>;
    if (x.length !== y.length) out.push({ path: `${path}.length`, net: x.length, local: y.length });
    for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) out.push({ path: `${path}[${i}]`, net: x[i], local: y[i] });
    return;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) out.push({ path: `${path}.length`, net: a.length, local: b.length });
    for (let i = 0; i < Math.min(a.length, b.length); i++) walk(a[i], b[i], `${path}[${i}]`, out);
    return;
  }
  if (a !== null && b !== null && typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
    const x = a as Record<string, unknown>;
    const y = b as Record<string, unknown>;
    for (const key of new Set([...Object.keys(x), ...Object.keys(y)])) walk(x[key], y[key], path === '' ? key : `${path}.${key}`, out);
    return;
  }
  out.push({ path, net: a, local: b });
}

/** The kind of a value, for the comparison of shapes. */
function kindOf(x: unknown): string {
  return x === null ? 'null' : Array.isArray(x) ? 'array' : ArrayBuffer.isView(x) ? 'typed array' : typeof x;
}

/** Every path at which the two snapshots do not have a field of the same kind (arrays by their first element). */
function shape(a: unknown, b: unknown, path: string, out: string[]): void {
  if (kindOf(a) !== kindOf(b)) {
    // (A field that may be null in either, and is in one, is of the same kind.)
    if (a !== null && b !== null && a !== undefined && b !== undefined) out.push(`${path}: ${kindOf(a)} / ${kindOf(b)}`);
    else if ((a === undefined) !== (b === undefined)) out.push(`${path}: ${kindOf(a)} / ${kindOf(b)}`);
    return;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length > 0 && b.length > 0) shape(a[0], b[0], `${path}[]`, out);
    return;
  }
  if (a !== null && typeof a === 'object' && !ArrayBuffer.isView(a)) {
    const x = a as Record<string, unknown>;
    const y = b as Record<string, unknown>;
    for (const key of new Set([...Object.keys(x), ...Object.keys(y)])) shape(x[key], y[key], path === '' ? key : `${path}.${key}`, out);
  }
}

const normal = (path: string): string => path.replace(/\[\d+\]/g, '[]');

interface Pair {
  net: SimSnapshot;
  local: SimSnapshot;
  bot: Bot;
}

/** A NetSession seated in the scenario's craft on the in-process server, and a LocalSession of the scenario at the same tick. */
async function pairOf(scenarioId: string, fly: number): Promise<Pair> {
  const world = await World.create({ scenario: scenarioId });
  // (Entered as a craft the directory holds and paces from its tick on: one entered `seated` is put into the island
  // of its seat as it was given, at whatever tick the seat is taken, and the handshake takes half a second.)
  const craft = await world.server.addScenarioCraft(scenarioId, 'ann', { seated: false });
  const bot = world.addBot('ann', profileOf('rtt150', 5));
  await world.seat(bot, craft.vesselId);
  if (fly > 0) {
    let k = 0;
    bot.pilot = (_s, commands) => {
      if (k++ === 0) commands.stage();
      return { pitch: 0, yaw: 0, roll: 0, translate: { x: 0, y: 0, z: 0 }, throttle: 1 };
    };
  }
  // What a scenario gives a session of one, given to this one as the app and the player would: the named places,
  // where the mission time counts from (a start in flight), and the target selected.
  const scenario = defs.scenarios[scenarioId]!;
  bot.session.setFlight({ surfaceTargets: buildSurfaceTargets(defs, scenario), liftoffUt: scenario.start.kind === 'pad' ? null : scenario.startUt });
  if (scenario.target !== null) expect(bot.session.commands.setTarget({ kind: 'body', id: scenario.target }).ok).toBe(true);
  await world.run(fly > 0 ? fly : 1.5);
  const net = bot.session.peek();
  const tick = net.time!.myTick;
  const sim = await makeSim(defs, scenarioId, flatTerrain(defs));
  if (fly > 0) {
    sim.setControls({ pitch: 0, yaw: 0, roll: 0, translate: { x: 0, y: 0, z: 0 }, throttle: 1 });
    sim.commands.stage();
  }
  for (let guard = 0; sim.peek().time!.myTick < tick; guard++) {
    if (guard > 400 * TICKS_PER_SECOND) throw new Error(`the LocalSession of ${scenarioId} does not reach tick ${tick}`);
    if (guard % TICKS_PER_SECOND === 0) await settleTerrain(sim);
    if (sim.needsIntegration) sim.step();
    else sim.advanceRails(utOfTick(tick));
  }
  await settleTerrain(sim);
  return { net: sameContract(net, sim.peek()), local: sim.peek(), bot };
}

/**
 * `SimSnapshot.followedVesselId` IS STATED BY A `NetSession` AHEAD OF THE CONTRACT (the lead's word of
 * 2026-12-03: the member comes with the session switch's second fix round). While a `LocalSession` does not
 * state it, it is held here to what the lead said of it (the craft the pilot sits in: equal to
 * `activeVesselId` while she sits in one) and left out of the walk; FROM THE COMMIT THAT MAKES A LocalSession
 * STATE IT the two are walked like every other field, with no change here.
 */
function sameContract(net: SimSnapshot, local: SimSnapshot): SimSnapshot {
  if ('followedVesselId' in local) return net;
  const stated = net as SimSnapshot & { followedVesselId?: string | null };
  expect(stated.followedVesselId).toBe(net.activeVesselId);
  expect(net.activeVesselId).not.toBeNull();
  const { followedVesselId: _ahead, ...rest } = stated;
  void _ahead;
  return rest as SimSnapshot;
}

describe('conformance: a NetSession over the in-process host against createSession in the same situation at the same tick', () => {
  const used = new Set<Difference>();
  const unexplained: string[] = [];

  for (const [situation, scenarioId] of Object.entries(SITUATIONS) as [Situation, string][]) {
    it(`${situation} (${scenarioId}): every field of the snapshot equal to the bit, or in the table with its reason`, async () => {
      const { net, local, bot } = await pairOf(scenarioId, 0);
      expect(net.time!.myTick).toBe(local.time!.myTick);
      expect(bot.stats.resyncsAsked).toBe(0);
      const out: { path: string; net: unknown; local: unknown }[] = [];
      walk(net, local, '', out);
      const open = new Map<string, string>();
      for (const d of out) {
        const path = normal(d.path);
        const row = DIFFERENCES.find((r) => r.path.test(path) && (!r.only || r.only.includes(situation)));
        const holds = row !== undefined && (row.within === undefined || (typeof d.net === 'number' && typeof d.local === 'number' && Math.abs(d.net - d.local) <= row.within * Math.max(1, Math.abs(d.net), Math.abs(d.local))));
        if (row && holds) used.add(row);
        else if (!open.has(path)) open.set(path, `${d.path}: net ${JSON.stringify(d.net)?.slice(0, 80)} / local ${JSON.stringify(d.local)?.slice(0, 80)}${row ? ` (beyond ${row.within} of its row)` : ''}`);
      }
      for (const line of open.values()) unexplained.push(`${situation}: ${line}`);
      expect([...open.values()]).toEqual([]);
    });
  }

  it('ascent (lunar-direct, launched and flown for twenty seconds at full thrust): the snapshot has the same fields of the same kinds', async () => {
    const { net, local } = await pairOf('lunar-direct', 20);
    const out: string[] = [];
    shape(net, local, '', out);
    const open = out.filter((line) => !DIFFERENCES.some((r) => r.path.test(line.slice(0, line.indexOf(':')))));
    expect(open).toEqual([]);
    // Both did climb, under thrust.
    for (const s of [net, local]) {
      expect(s.readouts.altitudeAsl).toBeGreaterThan(100);
      expect(s.vessels.find((v) => v.id === s.activeVesselId)!.thrust).toBeGreaterThan(1e6);
    }
  });

  it('the table holds no row that nothing needs', () => {
    expect(unexplained).toEqual([]);
    expect(DIFFERENCES.filter((r) => !used.has(r)).map((r) => String(r.path))).toEqual([]);
  });
});

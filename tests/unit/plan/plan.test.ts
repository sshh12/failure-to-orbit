import { describe, expect, it } from 'vitest';
import type { VehicleDef, VehicleKind } from '@/core/contracts/defs';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { Capabilities, Goal, LegModel, PlaceRef, PlanAnswer, PlanState, PlanWorld, SeenPort, Task } from '@/core/contracts/plan';
import type { VesselEnvironment } from '@/core/contracts/simInternal';
import { fakePlanWorld } from '@/core/fakes/planWorld';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { apsidesOf, bodyOf, lowOf } from '@/plan/body';
import { LADDERS, type LadderTable } from '@/plan/ladder';
import { leg } from '@/plan/ladder/rung';
import { offersFor, type OwnCraft, type Target } from '@/plan/offers';
import { plan, planner } from '@/plan/plan';
import { settleEntered, settleTask, type Crafts } from '@/plan/refs';
import { chance, kilograms, oddsText } from '@/plan/say';
import { afterBurn, capabilitiesOf, capsFrom, combinations, dvLeft, letGo, planStateOf } from '@/plan/state';
import { createBodySystem } from '@/sim/bodies';
import { assembleVessel, computeMassProps, dockMerge, snapPose, vesselReadouts, type Vessel } from '@/sim/vessel';
import { applyStageInstant } from '@/sim/vessel/staging';
import { groundTrials, withHandling, type GroundRig } from '../../../tools/plan/trials';
import { earthAir, loadLibrary, makeEnv } from '../sim-vessel/helpers';
import { putAboard } from '../vehicle/aboard';

const defs = await loadLibrary();
const system = createBodySystem(defs);

const HOST = 'another-ship';

function envOf(body: 'earth' | 'moon'): VesselEnvironment {
  const { mu, radius } = system.body(body);
  return { ...makeEnv({ mu, radius, ...(body === 'earth' && { atmosphere: earthAir }) }), bodyId: body };
}

/** Where a craft may be when somebody asks for a plan: its stages fired so far, and the place. */
type Where = 'pad' | 'orbit' | 'falling' | 'ground of the Moon';
function put(v: Vessel, where: Where): VesselEnvironment {
  const env = envOf(where === 'ground of the Moon' ? 'moon' : 'earth');
  const up = env.radius + (where === 'orbit' ? 400e3 : where === 'falling' ? 60e3 : 10);
  v.r = { x: up, y: 0, z: 0 };
  v.v = { x: 0, y: where === 'orbit' ? Math.sqrt(env.mu / up) : where === 'falling' ? 3000 : 0, z: 0 };
  if (where !== 'pad') v.hold = null;
  v.surface = where === 'pad' ? 'prelaunch' : where === 'ground of the Moon' ? 'landed' : 'none';
  return env;
}

function vesselAt(id: string, where: Where, stagesFired: number): { v: Vessel; env: VesselEnvironment } {
  const v = assembleVessel(defs, id, { stagesAlreadyFired: 0 });
  // (What drives has no stages to fire.)
  for (let k = 0; k < Math.min(stagesFired, defs.vehicles[id]!.stages.length); k++) applyStageInstant(v, k);
  return { v, env: put(v, where) };
}

/** The vehicles that fly by their engines, stage after stage. */
const rockets = (): VehicleDef[] => Object.values(defs.vehicles).filter((x) => x.stages.length > 0);

const face = (part: string): SeenPort => ({
  key: { craft: HOST, part }, cls: 'c', mates: [], free: true, armed: true, covered: false, soft: false, peer: null, at: [0, 5, 0], out: [0, 1, 0], side: [1, 0, 0], up: null,
  capture: { range: 0.1, maxLateral: 0.2, maxAngleDeg: 6, maxRollDeg: 6, rollStepDeg: 120, minClosing: 0.03, maxClosing: 0.3, maxLateralSpeed: 0.08, maxRateDegPerS: 0.6 },
});

const world = (about: Partial<PlanWorld> = {}): PlanWorld =>
  fakePlanWorld({
    system,
    resolve: (at) => {
      if (at.kind === 'slot') return at.slot === 'later' ? { wait: 'spar' } : at.slot === 'gone' ? null : ground(at.slot === 'in-orbit' ? 'orbit' : 'body');
      return at.kind === 'craft' || at.kind === 'port' ? { ...ground('body'), frame: { kind: 'part', craft: HOST, part: 'deck' } } : ground('body');
    },
    craft: (id) =>
      id === HOST
        ? { r: { x: 6771e3, y: 200, z: 0 }, v: v3.zero(), q: quat.identity(), w: v3.zero(), body: 'earth', radius: 10, ports: [face('port')] }
        : null,
    ...about,
  });

/** Every two vehicles with ports that fit, docked in orbit and out of their last stage, each seen from both sides. */
function joinedPairs() {
  const portsOf = (v: Vessel): { part: number; cls: string }[] => v.parts.flatMap((p, part) => p.def.modules.flatMap((m) => (m.type === 'dockingPort' ? [{ part, cls: m.portType }] : [])));
  const last = (id: string) => vesselAt(id, 'orbit', defs.vehicles[id]!.stages.length);
  const ids = Object.keys(defs.vehicles).filter((id) => portsOf(last(id).v).length > 0);
  return ids.flatMap((hostId, i) =>
    ids.slice(i).flatMap((guestId) => {
      const [host, guest] = [last(hostId), last(guestId)];
      guest.v.crafts[0]!.craftId = HOST;
      computeMassProps(host.v);
      computeMassProps(guest.v);
      const fit = portsOf(host.v).flatMap((a) => portsOf(guest.v).filter((b) => b.cls === a.cls).map((b) => [a.part, b.part] as const))[0];
      if (!fit) return [];
      const before = [host, guest].map((x) => ({ alone: planStateOf(x.v, x.env, 0), freePorts: capabilitiesOf(defs, x.v).ports.length }));
      dockMerge(host.v, guest.v, fit[0], fit[1], 0, snapPose(host.v, guest.v, fit[0], fit[1]));
      computeMassProps(host.v);
      return before.map((b, craft) => ({ name: `${hostId} and ${guestId}, craft ${craft}`, ...b, joined: host, craft }));
    }),
  );
}

const ground = (kind: 'body' | 'orbit') => ({ frame: { kind, body: 'earth' }, p: v3.zero(), v: v3.zero(), up: { x: 1, y: 0, z: 0 }, heading: null, strip: null, moving: false }) as const;

const port: PlaceRef = { kind: 'port', key: { craft: HOST, part: 'port' } };
const slot = (name: string): PlaceRef => ({ kind: 'slot', settlement: 'town', slot: name });
const own = { craft: 'mine', part: 'any' } as const;

/** Every goal, and the ways a player or a script gets one wrong. */
const GOALS: Goal[] = [
  { kind: 'orbit', body: 'earth', pe: 400e3, ap: 400e3, plane: 'any' },
  { kind: 'orbit', body: 'moon', pe: 100e3, ap: 100e3, plane: { incl: 1 } },
  { kind: 'orbit', body: 'earth', pe: 400e3, ap: 500e3, plane: { of: HOST } },
  { kind: 'orbit', body: 'earth', pe: 50e3, ap: 40e3, plane: { of: { load: ['nose'] } } },
  { kind: 'orbit', body: 'moon', pe: 100e3, ap: 1e12, plane: 'any' },
  { kind: 'orbit', body: 'nowhere', pe: 1e5, ap: 1e5, plane: 'any' },
  ...(['stop', 'pass', 'hold'] as const).map((arrive): Goal => ({ kind: 'reach', at: { kind: 'point', body: 'earth', lat: 0.1, lon: 0.2 }, arrive })),
  { kind: 'reach', at: { kind: 'point', body: 'moon', lat: 0, lon: 0 }, arrive: 'stop' },
  { kind: 'reach', at: { kind: 'point', body: 'jupiter', lat: 0, lon: 0 }, arrive: 'stop' },
  { kind: 'reach', at: { kind: 'point', body: 'sun', lat: 0, lon: 0 }, arrive: 'stop' },
  { kind: 'reach', at: { kind: 'place', id: 'field' }, arrive: 'stop' },
  { kind: 'reach', at: { kind: 'strip', site: 'site', id: 'runway', from: 'end' }, arrive: 'stop' },
  { kind: 'reach', at: { kind: 'craft', craft: HOST, drive: 'landing' }, arrive: 'stop' },
  { kind: 'reach', at: { kind: 'craft', craft: '@other' }, arrive: 'stop' },
  { kind: 'reach', at: slot('gone'), arrive: 'stop' },
  { kind: 'meet', with: HOST, distance: 100 },
  { kind: 'meet', with: 'mine', distance: 100 },
  { kind: 'meet', with: 'nobody', distance: 100 },
  { kind: 'dock', with: port },
  { kind: 'dock', with: port, own },
  { kind: 'dock', with: { kind: 'craft', craft: { any: 'carry', of: 'town' } } },
  { kind: 'dock', with: slot('in-orbit') },
  { kind: 'undock', own },
  { kind: 'load', craft: HOST },
  ...['in-orbit', 'on-ground', 'later', 'gone'].map((name): Goal => ({ kind: 'place', craft: HOST, slot: slot(name), join: true })),
  { kind: 'pump', from: 'mine', to: HOST, resource: 'LOX', kg: 'full' },
  { kind: 'pump', from: HOST, to: HOST, resource: 'LOX', kg: -1 },
  { kind: 'hold', seconds: 600 },
  { kind: 'hold', seconds: null },
  { kind: 'home' },
  { kind: 'dispose' },
];

/** A capital, words, one full stop at the end; no number that is not one. */
const SENTENCE = /^[A-Z](?!.*(NaN|Infinity|undefined|null|\[object)).*[A-Za-z0-9]\.$/;

function expectAnswer(answer: PlanAnswer, about: string): void {
  if (answer.ok) {
    expect(answer.plan.odds.p, about).toBeLessThanOrEqual(0.99);
    for (const w of answer.plan.warnings) expect(w, about).toMatch(SENTENCE);
    return;
  }
  expect(answer.missing[0], about).toBe(answer.reason);
  for (const why of answer.missing) expect(why, about).toMatch(SENTENCE);
}

describe('a plan for every vehicle there is', () => {
  it.each(Object.keys(defs.vehicles))('%s: answers every goal from everywhere with a plan or with whole sentences', (id) => {
    const w = world();
    const stages = defs.vehicles[id]!.stages.length;
    for (const [where, fired] of [['pad', 0], ['falling', 1], ['orbit', 2], ['orbit', stages], ['ground of the Moon', stages - 1]] as const) {
      const { v, env } = vesselAt(id, where, fired);
      const s = planStateOf(v, env, 1000);
      const caps = capabilitiesOf(defs, v);
      for (const goal of GOALS) expectAnswer(plan(s, caps, w, goal, 1000), `${id} ${where}: ${JSON.stringify(goal)}`);
    }
  });

  it('answers for a craft that nobody has measured, that has nothing, and in a world nobody knows', () => {
    const { v, env } = vesselAt(rockets()[0]!.id, 'orbit', 2);
    const s = planStateOf(v, env, 0);
    const caps = capabilitiesOf(defs, v);
    const bare = (kind: VehicleKind): Capabilities => ({ ...caps, kind, space: null, ports: [], next: undefined });
    for (const goal of GOALS) {
      for (const kind of ['aircraft', 'ground', 'sea', 'structure'] as const) expectAnswer(plan(s, bare(kind), world(), goal, 0), kind);
      expectAnswer(plan(s, caps, fakePlanWorld(), goal, 0), 'no world');
    }
    const drive = plan(s, bare('ground'), world(), GOALS[6]!, 0);
    expect(drive).toMatchObject({ ok: false, reason: 'Nobody has measured how this vehicle drives.' });
  });

  it('says what is missing by name', () => {
    const says = (id: string, where: Where, fired: number, goal: Goal): string[] => {
      const { v, env } = vesselAt(id, where, fired);
      const answer = plan(planStateOf(v, env, 0), capabilitiesOf(defs, v), world(), goal, 0);
      return answer.ok ? [] : answer.missing;
    };
    const land = (body: string): Goal => ({ kind: 'reach', at: { kind: 'point', body, lat: 0, lon: 0 }, arrive: 'stop' });
    const without = (type: string): string => rockets().find((x) => !x.parts.some((p) => defs.parts[p.def]!.modules.some((m) => m.type === type)))!.id;
    expect(says(without('legs'), 'pad', 0, land('moon'))).toEqual(['No landing legs.']);
    expect(says(without('heatShield'), 'orbit', 2, land('earth'))).toContain('No heat shield: the air of Earth would burn it.');
    expect(says(without('legs'), 'pad', 0, land('jupiter'))).toEqual(['Jupiter has no ground.']);
    expect(says(without('dockingPort'), 'orbit', 2, { kind: 'dock', with: port })).toEqual(['It has no docking port.']);
    expect(says(without('legs'), 'pad', 0, GOALS[3]!)).toHaveLength(3);
  });
});

describe('what a plan knows of its craft', () => {
  it('has the delta-v the player reads, on the pad, after each stage and with tanks half empty', () => {
    for (const id of Object.keys(defs.vehicles)) {
      for (let fired = 0; fired <= defs.vehicles[id]!.stages.length; fired++) {
        for (const full of [1, 0.4]) {
          const { v, env } = vesselAt(id, fired === 0 ? 'pad' : 'orbit', fired);
          for (const p of v.parts) p.resources = p.resources.map((kg) => kg * full);
          computeMassProps(v);
          const s = planStateOf(v, env, 0);
          const read = vesselReadouts(v, env);
          expect(Math.abs(dvLeft(s) - read.deltaVTotal), `${id}, ${fired} fired`).toBeLessThanOrEqual(0.01 * read.deltaVTotal);
          expect(s.kg).toBeCloseTo(read.mass, 3);
          // Every kilogram of propellant and of dropped metal is on board.
          const gone = s.stages.reduce((kg, x) => kg + x.left + x.dry, 0);
          expect(gone).toBeLessThan(s.kg);
        }
      }
    }
  });

  it('knows whom it is joined to, which port that takes, and what the pair weighs', () => {
    const carrier = Object.values(defs.vehicles).find((x) => x.parts.filter((p) => defs.parts[p.def]!.modules.some((m) => m.type === 'dockingPort')).length > 1)!;
    const alone = (): { v: Vessel; env: VesselEnvironment } => vesselAt(carrier.id, 'orbit', carrier.stages.length);
    const [one, other] = [alone(), alone()];
    other.v.crafts[0]!.craftId = HOST;
    const isPort = (p: Vessel['parts'][number]): boolean => p.def.modules.some((m) => m.type === 'dockingPort');
    const [a, b] = [one.v.parts.findIndex(isPort), other.v.parts.findIndex(isPort)];
    const free = capabilitiesOf(defs, one.v).ports.length;
    const kg = planStateOf(one.v, one.env, 0).kg;
    expect(planStateOf(one.v, one.env, 0).dockedTo).toBeNull();
    dockMerge(one.v, other.v, a, b, 0, snapPose(one.v, other.v, a, b));
    computeMassProps(one.v);
    const s = planStateOf(one.v, one.env, 0);
    expect(s).toMatchObject({ dockedTo: HOST, configuration: { carried: false } });
    expect(s.kg).toBeCloseTo(2 * kg, 3);
    expect(planStateOf(one.v, one.env, 0, 1)).toMatchObject({ craft: HOST, dockedTo: one.v.crafts[0]!.craftId });
    expect(capabilitiesOf(defs, one.v, 0).ports).toHaveLength(free - 1);
    const read = vesselReadouts(one.v, one.env);
    expect(Math.abs(dvLeft(s) - read.deltaVTotal)).toBeLessThanOrEqual(0.01 * read.deltaVTotal);
  });

  it('knows what it has of its own while it is joined: after letting go it is what it was before', () => {
    const pairs = joinedPairs();
    expect(pairs.length).toBeGreaterThan(3);
    for (const { name, alone, joined, craft, freePorts } of pairs) {
      const s = planStateOf(joined.v, joined.env, 0, craft);
      expect(s.kg, name).toBeGreaterThan(alone.kg);
      const after = letGo(s);
      expect(after, name).toMatchObject({ craft: alone.craft, dockedTo: null });
      expect(after.apart, name).toBeUndefined();
      expect(after.kg, name).toBeCloseTo(alone.kg, 3);
      expect(dvLeft(after), name).toBeCloseTo(dvLeft(alone), 3);
      expect(after.stages, name).toHaveLength(alone.stages.length);
      for (const [resource, kg] of Object.entries(alone.resources)) expect(after.resources[resource], `${name} ${resource}`).toBeCloseTo(kg, 3);
      expect(Object.keys(after.resources).sort(), name).toEqual(Object.keys(alone.resources).sort());
      if (craft === 0) {
        // (The craft that is docked to does not move: its own centre of mass is where it was.)
        expect(v3.dist(after.r, alone.r), name).toBeLessThan(1e-3);
        expect(v3.dist(quat.rotate(after.q, { x: 1, y: 2, z: 3 }), quat.rotate(alone.q, { x: 1, y: 2, z: 3 })), name).toBeLessThan(1e-6);
      }
      const caps = capsFrom(capabilitiesOf(defs, joined.v, craft), s, after);
      expect(caps.ports, name).toHaveLength(freePorts);
      expect(caps.apart, name).toBeUndefined();
    }
  });

  it('tells its own load, which comes along until it is told to put it down, from a ship it hangs on, which it leaves', () => {
    const carriers = rockets().filter((v) => v.bays);
    expect(new Set(carriers.map((v) => v.bays![0]!.join))).toEqual(new Set(['latch', 'mated']));
    const [load] = Object.values(defs.vehicles).filter((v) => v.slotClass === 'node');
    const legsTo = (v: Vessel, env: VesselEnvironment, goal: Goal): string[] => kinds(plan(planStateOf(v, env, 0), capabilitiesOf(defs, v), world(), goal, 0));
    const high: Goal = { kind: 'orbit', body: 'earth', pe: 500e3, ap: 500e3, plane: 'any' };
    for (const { id, stages, bays } of carriers) {
      const { v, env } = vesselAt(id, 'orbit', stages.length);
      putAboard(defs, v, load!.id);
      computeMassProps(v);
      const s = planStateOf(v, env, 0);
      expect(s, id).toMatchObject({ dockedTo: 'load', loads: ['load'], configuration: { carried: false } });
      expect(legsTo(v, env, high), id).not.toContain('configure');
      // The load hangs on its carrier, and has none itself.
      expect(planStateOf(v, env, 0, 1), id).toMatchObject({ dockedTo: s.craft, loads: [], configuration: { carried: bays![0]!.join === 'latch' } });
      if (bays![0]!.join === 'latch') continue;
      expect(legsTo(v, env, { kind: 'undock', own: { craft: s.craft, part: bays![0]!.port } }), id).toEqual(['configure']);
      expect(letGo(s), id).toMatchObject({ dockedTo: null, loads: [] });
      // It is a load whosever it is. The very same module that it has docked to is none, though it is light and the pilot's own.
      v.crafts[1]!.ownerId = 'somebody else';
      expect(planStateOf(v, env, 0).loads, id).toEqual(['load']);
      const { v: tug } = vesselAt(id, 'orbit', stages.length);
      const { v: room } = vesselAt(load!.id, 'orbit', 0);
      Object.assign(room.crafts[0]!, { craftId: HOST, ownerId: tug.crafts[0]!.ownerId });
      const [a, b] = [tug.parts.findIndex((p) => p.instanceId === bays![0]!.port), room.parts.findIndex((p) => p.def.modules.some((m) => m.type === 'dockingPort'))];
      dockMerge(tug, room, a, b, 0, snapPose(tug, room, a, b));
      computeMassProps(tug);
      expect(planStateOf(tug, env, 0), id).toMatchObject({ dockedTo: HOST, loads: [] });
      expect(legsTo(tug, env, high)[0], id).toBe('configure');
    }
  });

  it('takes from each craft of a pair what its own engines burn', () => {
    for (const { name, alone, joined, craft } of joinedPairs()) {
      const s = planStateOf(joined.v, joined.env, 0, craft);
      if (dvLeft(s) <= 0) continue;
      const { after } = afterBurn(s, 0.5 * dvLeft(s));
      const own = letGo(after);
      expect(own.kg, name).toBeLessThan(alone.kg);
      expect(alone.kg - own.kg, name).toBeLessThanOrEqual(s.kg - after.kg + 1e-6);
      expect(dvLeft(own), name).toBeLessThan(dvLeft(alone));
      const all = letGo(afterBurn(s, dvLeft(s)).after);
      expect(dvLeft(all), name).toBeLessThan(0.05 * dvLeft(alone) + 1);
    }
  });

  it('burns down as the engines would: what is spent is gone from what is left, over a staging too', () => {
    for (const id of Object.keys(defs.vehicles)) {
      const { v, env } = vesselAt(id, 'pad', 0);
      const s = planStateOf(v, env, 0);
      const all = dvLeft(s);
      for (const share of [0.1, 0.5, 0.95]) {
        const { after, short } = afterBurn(s, share * all);
        expect(short).toBe(0);
        expect(dvLeft(after)).toBeCloseTo((1 - share) * all, 3);
      }
      expect(afterBurn(s, all + 50).short).toBeCloseTo(50, 3);
    }
  });

  it('knows what is left of a craft when its lower stages are gone: a lander stands on its legs, a capsule floats down slowly', () => {
    for (const id of Object.keys(defs.vehicles)) {
      const { v } = vesselAt(id, 'pad', 0);
      const chain = [...combinations(capabilitiesOf(defs, v))];
      const has = (type: string): boolean => defs.vehicles[id]!.parts.some((p) => defs.parts[p.def]!.modules.some((m) => m.type === type));
      chain.reduce((before, after) => {
        expect(after.size.length).toBeLessThanOrEqual(before.size.length + 1e-6);
        return after;
      });
      if (has('legs')) {
        const legs = Math.max(...chain.map((c) => c.space?.legs?.sink ?? 0));
        expect(legs).toBeGreaterThan(2);
      }
      if (has('parachute')) expect(chain.at(-1)!.space!.chutes!.sink).toBeLessThan(9);
      const ports = new Set(chain.flatMap((c) => c.ports.map((p) => p.key.part)));
      expect(ports.size > 0).toBe(has('dockingPort'));
    }
  });
});

// ------------------------------------------------------------------------------------------------ the loop

/** Legs of a world where a push is a push: they prove how plans are put together, whatever the real ones do. */
const push = (kind: string, dv: number, ignitions: number, change: (s: PlanState) => Partial<PlanState>, applies: string | null = null): LegModel => ({
  kind,
  applies: () => applies,
  predict: (s) => ({ after: { ...afterBurn(s, dv).after, tick: s.tick + 600 * TICKS_PER_SECOND, ...change(s) }, need: { dv: { mean: dv, sigma: 0.01 * dv }, time: 600, ignitions, kg: {} } }),
  fly: () => ({ step: () => 'done' }),
});

/** A leg that ends free of the craft it was joined to. */
const release = (kind: string): LegModel => ({ ...push(kind, 0, 0, () => ({})), predict: (s) => ({ after: letGo(s), need: { dv: { mean: 0, sigma: 0 }, time: 1, ignitions: 0, kg: {} } }) });

const circular = (radius: number): { r: Vec3; v: Vec3 } => ({ r: { x: radius, y: 0, z: 0 }, v: { x: 0, y: Math.sqrt(system.body('earth').mu / radius), z: 0 } });
const LOW = 215e3;
const free = { entry: { frame: { kind: 'orbit', body: 'earth' } }, exit: { frame: { kind: 'orbit', body: 'earth' } } } as const;

const legs = (dv = { climb: 9000, raise: 200 }, ignitions = 1): Map<string, LegModel> =>
  new Map(
    [
      push('ascend', dv.climb, ignitions, () => ({ landed: false, ...circular(system.body('earth').radius + LOW) })),
      push('burn', dv.raise, ignitions, () => circular(system.body('earth').radius + 400e3)),
      push('clear-off', 0, 0, (s) => ({ r: { ...s.r, y: s.r.y - 500 } })),
      release('configure'),
      push('wait-for', 0, 0, () => ({})),
      push('home', 0, 0, () => ({ tick: 5000 })),
      release('unload'),
    ].map((x) => [x.kind, x]),
  );

const ladders: LadderTable = {
  ...LADDERS,
  orbit: (s, _caps, w, goal) => {
    if (s.landed) return leg('ascend', 'Climbing', 'Climb', { ...free, book: { place: { kind: 'place', id: 'corridor' }, span: { ticks: [s.tick, s.tick + 1] } } });
    return apsidesOf(s, bodyOf(w, goal.body)!).ap < goal.ap - 5e3 ? leg('burn', 'Raising the orbit', 'Raise the orbit', { ...free, params: { why: 'raise' } }) : 'done';
  },
  meet: () => leg('burn', 'Circling', 'Circle', free),
};

const HIGH: Goal = { kind: 'orbit', body: 'earth', pe: 400e3, ap: 400e3, plane: 'any' };
const kinds = (a: PlanAnswer): string[] => (a.ok ? a.plan.legs.map((l) => l.kind) : [a.reason]);

describe('the planner', () => {
  const start = (where: Where, fired: number): { s: PlanState; caps: Capabilities } => {
    const id = Object.values(defs.vehicles).find((v) => v.parts.some((p) => defs.parts[p.def]!.modules.some((m) => m.type === 'legs')))!.id;
    const { v, env } = vesselAt(id, where, fired);
    return { s: planStateOf(v, env, 1000), caps: capabilitiesOf(defs, v) };
  };

  it('plans from wherever the craft is: from half way the rest of the way, at the goal nothing', () => {
    const go = planner(legs(), ladders);
    const pad = start('pad', 0);
    const whole = go(pad.s, pad.caps, world(), HIGH, 77);
    expect(kinds(whole)).toEqual(['ascend', 'burn']);
    if (!whole.ok) return;
    expect(whole.plan).toMatchObject({ madeAt: 77, books: [{ leg: 0, place: { id: 'corridor' } }], total: { time: 1200 } });
    expect(whole.plan.total.dv).toBeGreaterThan(9200);
    expect(whole.plan.odds.p).toBeGreaterThan(0.9);
    expect(whole.plan.odds.weakest).toMatchObject({ leg: 0, why: 'climb' });

    const low = { ...pad.s, landed: false, ...circular(system.body('earth').radius + LOW) };
    const rest = go(low, pad.caps, world(), HIGH, 78);
    expect(kinds(rest)).toEqual(['burn']);
    if (rest.ok) expect(rest.plan.from).not.toBe(whole.plan.from);
    expect(kinds(go({ ...low, ...circular(system.body('earth').radius + 400e3) }, pad.caps, world(), HIGH, 79))).toEqual([]);
    // The same question has the same answer.
    expect(go(pad.s, pad.caps, world(), HIGH, 77)).toEqual(whole);
  });

  it('says how much propellant is short, and has worse odds the less is in hand', () => {
    const { s, caps } = start('pad', 0);
    const all = dvLeft(s);
    const odds = [0.7, 0.96, 0.985].map((share) => {
      const a = planner(legs({ climb: share * all, raise: 0 }), ladders)(s, caps, world(), HIGH, 0);
      return a.ok ? a.plan.odds.p : 0;
    });
    expect(odds[0]).toBeGreaterThan(odds[1]!);
    expect(odds[1]).toBeGreaterThan(odds[2]!);
  });

  it('names the propellant that is enough: with that much more aboard the same goal is planned', () => {
    let asked = 0;
    for (const { id } of rockets()) {
      const { v, env } = vesselAt(id, 'pad', 0);
      const caps = capabilitiesOf(defs, v);
      // (One of them is launched with tanks that are filled in orbit.)
      for (const p of v.parts) p.resources = (p.def.resources ?? []).map((r) => r.capacity);
      computeMassProps(v);
      const full = planStateOf(v, env, 0);
      for (const p of v.parts) p.resources = p.resources.map((kg) => kg * 0.6);
      computeMassProps(v);
      const s = planStateOf(v, env, 0);
      const go = planner(legs({ climb: dvLeft(s) + 500, raise: 0 }), ladders);
      const odds = (x: PlanState): number => {
        const a = go(x, caps, world(), HIGH, 0);
        return a.ok ? a.plan.odds.p : 0;
      };
      const short = go(s, caps, world(), HIGH, 0);
      if (short.ok) throw new Error(`${id} has not enough`);
      const kg = Number(/^Needs ([\d,]+) kg more propellant\.$/.exec(short.reason)?.[1]?.replaceAll(',', ''));
      const room = s.stages.reduce((sum, x) => sum + x.propellant - x.left, 0);
      expect(kg, `${id}: ${short.reason}`).toBeLessThanOrEqual(room);
      const more = { ...s, kg: s.kg + kg, stages: s.stages.map((x) => ({ ...x, left: x.left + (kg * (x.propellant - x.left)) / room })) };
      expect(odds(more), `${id}: ${short.reason}`).toBeGreaterThan(0.85);
      // Half of it is a gamble at best.
      const half = { ...s, kg: s.kg + kg / 2, stages: s.stages.map((x) => ({ ...x, left: x.left + (kg * (x.propellant - x.left)) / room / 2 })) };
      expect(odds(half), id).toBeLessThan(0.6);
      // Nobody is told to load what no tank can hold.
      const over = planner(legs({ climb: dvLeft(full) + 500, raise: 0 }), ladders)(full, caps, world(), HIGH, 0);
      expect(over).toMatchObject({ ok: false, reason: expect.stringMatching(/^Even with full tanks it is [\d,]+ m\/s short\.$/) });
      asked++;
    }
    expect(asked).toBeGreaterThan(3);
  });

  it('counts only its own tanks once it has let go of another craft', () => {
    const undocks: LadderTable = { ...ladders, orbit: (s) => (s.dockedTo !== null ? leg('configure', 'Undocking', 'Undock', free) : s.tick < 1000 ? leg('burn', 'Raising the orbit', 'Raise the orbit', free) : 'done') };
    let better = 0;
    for (const { name, alone, joined, craft } of joinedPairs()) {
      const own = dvLeft(alone);
      if (own <= 100) continue;
      const s = planStateOf(joined.v, joined.env, 0, craft);
      const caps = capabilitiesOf(defs, joined.v, craft);
      const burn = (dv: number, kg: Record<string, number> = {}): PlanAnswer => {
        const model = push('burn', dv, 0, () => ({}));
        const named: LegModel = { ...model, predict: (x, l, w) => ({ ...model.predict(x, l, w), need: { ...model.predict(x, l, w).need, kg } }) };
        return planner(new Map([...legs(), ['burn', named]]), undocks)(s, caps, world(), HIGH, 0);
      };
      expect(kinds(burn(0.8 * own)), name).toEqual(['configure', 'burn']);
      expect(burn(1.1 * own).ok, name).toBe(false);
      if (dvLeft(s) > 1.2 * own) better++;
      for (const [resource, kg] of Object.entries(alone.resources)) {
        if (kg <= 0 || s.resources[resource]! < 1.5 * kg) continue;
        expect(burn(0, { [resource]: 1.2 * kg }), name).toMatchObject({ ok: false, reason: expect.stringMatching(/^Needs [\d,]+ kg more .+\.$/) });
      }
    }
    // Some gain by the pair and some lose: both must be reckoned without it.
    expect(better).toBeGreaterThan(0);
  });

  it('counts the starts an engine has left', () => {
    const { s, caps } = start('pad', 0);
    const once = { ...s, stages: s.stages.map((x, i) => ({ ...x, ignitions: i === 0 ? 1 : 0 })) };
    expect(planner(legs(), ladders)(once, caps, world(), HIGH, 0)).toMatchObject({ ok: false, reason: 'Its engines have one start left; this needs two starts.' });
  });

  it('goes by its record once it has one', () => {
    const { s, caps } = start('pad', 0);
    const fails = world({ record: (name) => (name === 'burn/raise' ? { flown: 20, succeeded: 8, dvBias: 0, dvSigma: 10 } : { flown: 0, succeeded: 0, dvBias: 0, dvSigma: 0 }) });
    const a = planner(legs(), ladders)(s, caps, fails, HIGH, 0);
    if (!a.ok) throw new Error(a.reason);
    expect(a.plan.odds.p).toBeLessThan(0.65);
    expect(a.plan.odds).toMatchObject({ flown: 20, succeeded: 8, weakest: { leg: 1 } });
  });

  it('offers the next thing down, only when that can be done', () => {
    const { s, caps } = start('orbit', 3);
    const dock: Goal = { kind: 'dock', with: port };
    expect(plan(s, caps, world(), dock, 0)).toMatchObject({ ok: false, instead: null });
    let met = false;
    const meets: LadderTable = { ...ladders, meet: () => (met ? 'done' : ((met = true), leg('burn', 'Going there', 'Go there', free))) };
    expect(planner(legs(), meets)(s, caps, world(), dock, 0)).toMatchObject({ ok: false, reason: 'It has no docking port.', instead: { kind: 'meet', with: HOST } });
    const low = planner(legs(), ladders)(s, caps, world(), { ...HIGH, pe: 50e3 }, 0);
    expect(low).toMatchObject({ ok: false, instead: { kind: 'orbit', pe: lowOf(defs.bodies['earth']!) } });
  });

  it('gives up on a ladder that leads nowhere', () => {
    const { s, caps } = start('orbit', 3);
    expect(planner(legs(), ladders)(s, caps, world(), { kind: 'meet', with: HOST, distance: 100 }, 0)).toMatchObject({ ok: false, reason: 'I find no way from here.' });
  });

  it('puts down a craft that is carried before anything else, and lets it ride when it only waits', () => {
    const { s, caps } = start('pad', 0);
    const carried = { ...s, dockedTo: HOST, configuration: { ...s.configuration, carried: true } };
    expect(kinds(planner(legs(), ladders)(carried, caps, world(), HIGH, 0))).toEqual(['unload', 'ascend', 'burn']);
    expect(kinds(planner(legs(), ladders)(carried, caps, world(), { kind: 'hold', seconds: null }, 0))).toEqual([]);
  });

  it('waits as long as it is told, in an orbit that lasts', () => {
    const go = planner(new Map([...legs(), ['wait-for', { ...legs().get('wait-for')!, predict: (s, l) => ({ after: { ...s, tick: l.clock.until! }, need: { dv: { mean: 0, sigma: 0 }, time: 0, ignitions: 0, kg: {} } }) } satisfies LegModel]]), ladders);
    const { s, caps } = start('orbit', 3);
    const a = go(s, caps, world(), { kind: 'hold', seconds: 600 }, 0);
    expect(kinds(a)).toEqual(['wait-for']);
    if (a.ok) expect(a.plan.legs[0]).toMatchObject({ clock: { until: s.tick + 600 * TICKS_PER_SECOND, warp: true }, say: { now: 'Staying here, 10 min' } });
    const falls = start('falling', 1);
    // Falling is no place to stay: whatever it answers, it is not that there is nothing to do.
    expect(kinds(go(falls.s, falls.caps, world(), { kind: 'hold', seconds: null }, 0))).not.toEqual([]);
  });

  it('keeps a plane in the air on its wings, and what is out of the air in its orbit', () => {
    const { v, env } = vesselAt(rockets()[0]!.id, 'orbit', 2);
    const high = planStateOf(v, env, 1000);
    const up = env.radius + 3000;
    v.r = { x: up, y: 0, z: 0 };
    v.v = v3.add(v3.cross(system.body('earth').spin, v.r), { x: 0, y: 0, z: 150 });
    const low = planStateOf(v, env, 1000);
    const rocket = capabilitiesOf(defs, v);
    const wings: Capabilities['air'] = { stall: 60, rotate: 65, approach: 70, cruise: 200, max: 300, ceiling: 12e3, glide: 10, climb: 50, bank: 1, takeoff: 900, land: 1100, hook: false, launchBar: false, floats: false, burn: 1 };
    const why = (s: PlanState, caps: Capabilities, goal: Goal): string => {
      const a = plan(s, caps, world(), goal, 0);
      return a.ok ? 'planned' : a.reason;
    };
    const stay: Goal = { kind: 'hold', seconds: 60 };
    const circle: Goal = { kind: 'reach', at: { kind: 'point', body: 'earth', lat: 0, lon: 0 }, arrive: 'hold' };
    const [plane, both] = [{ ...rocket, air: wings, space: null, next: undefined }, { ...rocket, air: wings }];
    for (const goal of [stay, circle]) {
      for (const caps of [plane, both]) {
        const a = plan(low, caps, world(), goal, 0);
        expect(a.ok && a.plan.legs[0]!.kind, a.ok ? '' : a.reason).toBe('cruise');
      }
      const a = plan(high, both, world(), goal, 0);
      expect(a.ok && a.plan.legs.some((l) => l.kind === 'cruise')).toBe(false);
    }
    expect(why(low, plane, { kind: 'meet', with: HOST, distance: 100 })).toBe('On its wings it can fly somewhere, circle and land, and nothing else.');
    // (What has no wings and falls broadside cannot climb out of the air: it comes down under its parachutes.)
    const fallen = plan(low, rocket, world(), stay, 0);
    expect(fallen.ok && fallen.plan.legs.map((l) => l.kind), fallen.ok ? '' : fallen.reason).toEqual(['configure', 'chutes']);
  });

  it('does not give up a place that is still to come', () => {
    const { s, caps } = start('pad', 0);
    const reason = (name: string): string | null => {
      const a = plan(s, { ...caps, ports: [] }, world(), { kind: 'reach', at: slot(name), arrive: 'stop' }, 0);
      return a.ok ? null : a.reason;
    };
    expect(reason('gone')).toBe('That place is not there any more.');
    expect(reason('later')).not.toBe('That place is not there any more.');
  });

  it('lets go of a port and backs off until there is room', () => {
    const { s, caps } = start('orbit', 3);
    const near = world({ near: (x) => (v3.dist(x.r, { x: s.r.x, y: 0, z: 0 }) < 1000 && x.dockedTo === null ? HOST : null), craft: () => ({ ...world().craft(HOST, 0)!, r: { ...s.r } }) });
    expect(kinds(planner(legs(), ladders)({ ...s, dockedTo: HOST }, caps, near, { kind: 'undock', own }, 0))).toEqual(['configure', 'clear-off']);
    expect(kinds(planner(legs(), ladders)({ ...s, dockedTo: null }, caps, near, { kind: 'undock', own }, 0))).toEqual(['clear-off']);
    // What another of its ports holds stays there.
    const loose = { ...caps, ports: [{ key: { craft: s.craft, part: own.part }, mates: [], cls: 'c', out: [0, 1, 0], keyed: false, fuel: [] }] } satisfies Capabilities;
    expect(kinds(planner(legs(), ladders)({ ...s, dockedTo: HOST }, loose, world(), { kind: 'undock', own }, 0))).toEqual([]);
  });

  it('comes home only when it is on a time of its own', () => {
    const { s, caps } = start('orbit', 3);
    expect(kinds(planner(legs(), ladders)(s, caps, world({ liveTick: 5000 }), { kind: 'home' }, 0))).toEqual(['home']);
    expect(kinds(planner(legs(), ladders)({ ...s, tick: 5000 }, caps, world({ liveTick: 5000 }), { kind: 'home' }, 0))).toEqual([]);
  });
});

// ------------------------------------------------------------------------------------------------ which craft

describe('the craft a goal names', () => {
  const crafts = (known: Partial<Crafts> = {}): Crafts => ({ mine: 'lander-1', of: (g) => (g === 'first' ? 'lander-0' : null), load: (bays, of) => (of === null ? `load-${bays.join('-')}` : null), carrier: () => 'truck-7', ...known });
  const truck = { any: 'carry', of: 'town' } as const;
  const tasks: Task[] = [
    { craft: 'mine', goal: { kind: 'reach', at: slot('spot-1'), arrive: 'stop' } },
    { craft: truck, goal: { kind: 'load', craft: { load: ['hoist'] } } },
    { craft: truck, goal: { kind: 'place', craft: { load: ['hoist'] }, slot: slot('a'), join: true } },
    { craft: 'mine', goal: { kind: 'dock', with: { kind: 'port', key: { craft: '@second', part: 'p' } } } },
  ];

  it('are settled at the launch and when their task begins, one truck for the whole delivery', () => {
    const launched = settleEntered(tasks, crafts());
    expect(launched.waits).toBeNull();
    expect(launched.tasks[0]!.craft).toBe('lander-1');
    expect(launched.tasks[1]).toEqual({ craft: truck, goal: { kind: 'load', craft: 'load-hoist' } });
    let asked: unknown[] = [];
    const loading = settleTask(launched.tasks, 1, crafts({ carrier: (...a) => ((asked = a), 'truck-7') }));
    expect(asked).toEqual(['town', 'load-hoist']);
    expect(loading.tasks.map((t) => t.craft)).toEqual(['lander-1', 'truck-7', 'truck-7', 'lander-1']);
    // A second look, with another truck nearer now, changes nothing.
    expect(settleTask(loading.tasks, 2, crafts({ carrier: () => 'truck-9' })).tasks).toEqual(loading.tasks);
  });

  it('are waited for, in a sentence, when there is none yet', () => {
    expect(settleTask(tasks, 3, crafts()).waits).toBe('The craft it waits for has not been launched yet.');
    expect(settleTask(tasks, 1, crafts({ carrier: () => null })).waits).toBe('No vehicle there is free to carry it.');
    expect(settleEntered(tasks, crafts({ mine: null })).waits).toBe('It has not been launched yet.');
    expect(settleTask(tasks, 1, crafts({ load: () => null })).tasks[1]!.craft).toEqual(truck);
  });
});

// ------------------------------------------------------------------------------------------------ what is offered

describe('what is offered for the thing one points at', () => {
  const caps = (type: string, has: boolean): Capabilities => {
    const id = rockets().find((v) => v.parts.some((p) => defs.parts[p.def]!.modules.some((m) => m.type === type)) === has)!.id;
    return capabilitiesOf(defs, vesselAt(id, 'pad', 0).v);
  };
  const me: OwnCraft = { craft: 'me', body: 'earth', landed: false, loads: [], heldBy: null, carries: null };
  const ship = (free: boolean): Target => ({ kind: 'craft', craft: HOST, body: 'earth', ports: [{ key: { craft: HOST, part: 'port' }, cls: 'c', free }], strips: [{ id: 'landing', role: 'landing', length: 200 }], moving: 'orbit' });
  const offers = (t: Target, c: Capabilities, own: Partial<OwnCraft> = {}): string[] => offersFor(t, { ...me, ...own }, c, defs.bodies).map((o) => (o.blocked === null ? o.label : `${o.label}: ${o.blocked}`));

  it('is what the craft can do there, best first, and why not for the rest', () => {
    expect(offers(ship(true), caps('dockingPort', true))).toEqual(['Dock', 'Stay beside it']);
    expect(offers(ship(false), caps('dockingPort', true))).toEqual(['Stay beside it', 'Dock: Its ports are taken.']);
    expect(offers(ship(true), caps('dockingPort', false))).toEqual(['Stay beside it', 'Dock: No docking port.']);
    expect(offers({ ...ship(true), moving: 'landed' } as Target, caps('dockingPort', true))).toEqual(['Dock: It stands on the ground.', 'Stay beside it: It stands on the ground.']);
    expect(offers(ship(true), caps('dockingPort', true), { heldBy: { craft: 'me', part: 'nose' } })).toEqual(['Undock']);
    expect(offers(ship(true), caps('dockingPort', true), { loads: [HOST], carries: HOST })).toEqual(['Take it up: It is loaded already.']);
    expect(offers({ kind: 'point', body: 'moon', lat: 0, lon: 0, water: false, slope: 0.02 }, caps('legs', true))).toEqual(['Land here']);
    expect(offers({ kind: 'point', body: 'moon', lat: 0, lon: 0, water: false, slope: 1 }, caps('legs', true))).toEqual(['Land here: Too steep there.']);
    expect(offers({ kind: 'point', body: 'moon', lat: 0, lon: 0, water: false, slope: 0.02 }, caps('legs', false))).toEqual(['Land here: No landing legs.']);
    expect(offers({ kind: 'body', body: 'jupiter' }, caps('legs', true))).toEqual(['Orbit it', 'Land: Jupiter has no ground.']);
  });

  it('fits what rolls and what flies', () => {
    const base = caps('legs', true);
    const car: Capabilities = { ...base, kind: 'ground', space: null, ports: [], next: undefined, ground: { wheelbase: 2, turnRadius: 5, road: 25, rough: 8, grade: 0.4, lateral: 0.6, clearance: 0.3, range: 4e5, fuel: null, axle: -1, ahead: 3, behind: 1, width: 2, over: 1 } };
    const jet: Capabilities = { ...car, kind: 'aircraft', ground: null, air: { stall: 60, rotate: 65, approach: 70, cruise: 200, max: 300, ceiling: 12e3, glide: 10, climb: 50, bank: 1, takeoff: 900, land: 1100, hook: false, launchBar: false, floats: false, burn: 1 } };
    const here = (water: boolean, slope: number): Target => ({ kind: 'point', body: 'earth', lat: 0, lon: 0, water, slope });
    expect(offers(here(false, 0.1), car)).toEqual(['Drive here']);
    expect(offers(here(true, 0), car)).toEqual(['Drive here: There is water.']);
    expect(offers(here(false, 0.6), car)).toEqual(['Drive here: Too steep there.']);
    expect(offers(here(true, 0), jet)).toEqual(['Fly over it']);
    expect(offers(ship(true), jet)[1]).toBe('Land on it: Its deck is 200 m, this craft needs 1.1 km.');
    expect(offers(ship(true), { ...jet, air: { ...jet.air!, hook: true } })).toContain('Land on it');
  });

  it('is put in words a person says', () => {
    expect(chance(0.95)).toBe('about 19 in 20 to get there');
    // (Never surer than the number.)
    expect(chance(0.949)).toBe('about 9 in 10 to get there');
    expect(chance(0.49)).toBe('more likely to fail than not');
    expect(oddsText({ p: 0.91, flown: 2, succeeded: 2, weakest: { leg: 1, why: 'land' } })).toBe('About 9 in 10 to get there, by estimate. Riskiest part: land.');
    expect(oddsText({ p: 0.7, flown: 20, succeeded: 14, weakest: { leg: 0, why: 'climb' } })).toBe('About 2 in 3 to get there. Riskiest part: climb, 14 of 20 went well.');
    expect(kilograms(1287.3)).toBe('1,300 kg');
    expect(kilograms(3.2)).toBe('4 kg');
  });
});

// ------------------------------------------------------------------------------------------------ trials

/** A cart whose numbers are known by its formulas: what the trials find must be these. */
function cart(): GroundRig {
  const dt = 1 / 60;
  const [push, brake, wheelbase, lock] = [4, 5, 3, 0.6];
  let slope = 0;
  let rough = 0;
  let lever = { throttle: 0, brake: 0, steer: 0 };
  let s = { ahead: 0, aside: 0, turned: 0, speed: 0, shake: 0, upright: 1, fuel: 60 };
  return {
    dt,
    known: { wheelbase, clearance: 0.3 },
    stand: (a, b) => {
      [slope, rough] = [a, b];
      s = { ahead: 0, aside: 0, turned: 0, speed: 0, shake: 0, upright: 1, fuel: 60 };
    },
    levers: (throttle, b, steer) => (lever = { throttle, brake: b, steer }),
    step: () => {
      const drag = (push / 900) * s.speed * s.speed;
      const speed = Math.max(0, s.speed + (lever.throttle * push - 9.81 * Math.sin(slope) - drag - lever.brake * brake) * dt);
      const turned = s.turned + ((speed * Math.tan(lever.steer * lock)) / wheelbase) * dt;
      s = { ahead: s.ahead + speed * Math.cos(turned) * dt, aside: s.aside + speed * Math.sin(turned) * dt, turned, speed, shake: rough * speed * 0.3, upright: 1, fuel: s.fuel - 1e-4 * speed * dt };
    },
    read: () => ({ ...s }),
  };
}

describe('trials on wheels', () => {
  it('find the top speed, the brakes, the turning circle and the hill of a cart that is known', () => {
    const h = groundTrials(cart());
    expect(h['topSpeed']).toBeCloseTo(30, 0);
    // (Air helps the brakes: v^2 / 2a without it.)
    expect(h['stoppingDistance']).toBeGreaterThan(60);
    expect(h['stoppingDistance']).toBeLessThan(90);
    expect(h['turnDiameter']).toBeCloseTo((2 * 3) / Math.tan(0.6), 1);
    // (At 24 degrees it only just creeps.)
    expect(h['grade']! * (180 / Math.PI)).toBeCloseTo(23, 5);
    expect(h['roughSpeed']).toBe(8);
    expect(h['range']).toBeCloseTo(6e5, -3);
  });

  it('change nothing else in the vehicle file', () => {
    const file = `${JSON.stringify({ id: 'cart', name: 'Cart', handling: { stall: 3 } }, null, 2)}\n`;
    expect(JSON.parse(withHandling(file, { topSpeed: 29.9871 }))).toEqual({ id: 'cart', name: 'Cart', handling: { stall: 3, topSpeed: 30 } });
  });
});

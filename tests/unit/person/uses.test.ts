/** The Use button: what it offers somebody where they stand, and what comes of pressing it, for them and for everybody else. */
import { beforeAll, describe, expect, it } from 'vitest';
import type { Offer } from '@/core/contracts/control';
import type { PartDef } from '@/core/contracts/defs';
import type { FormDef } from '@/core/contracts/form';
import type { FrameRef } from '@/core/contracts/frames';
import type { PartKey } from '@/core/contracts/ids';
import type { DriveModuleDef } from '@/core/contracts/machines';
import type { Person } from '@/core/contracts/person';
import type { JointDrive, SettlementDoc, SettlementModule } from '@/core/contracts/settlement';
import type { JournalRow } from '@/core/contracts/universe';
import { stepsOf as wire } from '@/core/controls/bind';
import { personRulesOf } from '@/core/defs/controls';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { utOfTick } from '@/sim/clock';
import { controlProfiles } from '@/sim/control/stations';
import { type AdvanceReport, createIsland, decodeIsland, type InputReceipt, type Island, type IslandDeps, type IslandInput } from '@/sim/island';
import { applyPose, landedPose } from '@/sim/island/scenarioStart';
import { encodePerson } from '@/sim/person/codec';
import { facing } from '@/sim/person/heading';
import { offersOf } from '@/sim/person/offers';
import type { UseContext } from '@/sim/person/uses';
import { bodyOf } from '@/sim/settlement/build';
import { makersFor } from '@/sim/settlement/makers';
import { assembleVessel, computeMassProps, seededCraftIds, type Vessel } from '@/sim/vessel';
import { replayJournal } from '@/universe/host/replay';
import { moduleOfClass } from '../settlement/kit';
import { input, loadLibrary, setup, type Setup, TICK0 } from '../sim-island/helpers';
import { inSite, LAT, LON, near, siteOn, TOWN, type Site } from '../sim-island/town';

let s: Setup;
beforeAll(async () => {
  const defs = await loadLibrary();
  s = setup(defs);
  s.deps = { ...s.deps, rules: { ...s.deps.rules, person: personRulesOf(defs) } };
});

const LANDER = 'heavy-lander';
const FRAME = 'sc-frame';
const CAB = 'straddle-lander';
const cab = (): FormDef => s.defs.parts[CAB]!.form!;

const somebody = (account: string, frame: FrameRef, p: Vec3, up: Vec3, more: Partial<Person> = {}): Person => ({
  id: account, account, frame, mode: 'stand', p, v: v3.zero(), base: 0, seenTurn: 0, seenTilt: 0, pitch: 0, k: 0,
  timers: { coyote: 0, hurt: 0, water: 0, still: 0, tip: 0 }, q: null, up, hold: null,
  body: { suit: null, helmet: false, lamp: false, boots: false, tool: null, pack: 0, o2: 0, hurt: 0, carries: null }, values: [], ...more,
});
const enter = (island: Island, person: Person): void => {
  expect(island.applyInput(input(island.tick, { kind: 'enter', person: encodePerson(person) } as never, person.account))).toMatchObject({ accepted: true });
};
const personOf = (island: Island, account: string): Person => island.person(account)!.person as Person;

/** A cargo lander on its legs, or another vehicle, at the site's x and y. */
function landerAt(site: Site, id: string, x: number, y: number, deps: IslandDeps = s.deps, vehicle = LANDER): Vessel {
  const vessel = assembleVessel(deps.defs, vehicle, { stagesAlreadyFired: deps.defs.vehicles[vehicle]!.stages.length, craft: { craftId: id, joinedTick: 0, ids: seededCraftIds() } });
  computeMassProps(vessel);
  const ut = utOfTick(TICK0);
  applyPose(vessel, landedPose(s.system, site.body, LAT, LON, vessel, ut, 0, 0.02));
  vessel.r = v3.add(vessel.r, quat.rotate(quat.mul(s.system.orientation(site.body, ut), site.q), { x, y, z: 0 }));
  vessel.v = v3.cross(s.system.spin(site.body), vessel.r);
  return vessel;
}

function to(island: Island, tick: number, each: (r: AdvanceReport) => void = () => {}): void {
  while (island.tick < tick) {
    const before = island.tick;
    if (!island.mustIntegrate()) each(island.advanceTo(tick));
    if (island.tick === before) each(island.step());
  }
}
const wait = (island: Island, seconds: number, each?: (r: AdvanceReport) => void): void => to(island, island.tick + Math.round(seconds * 120), each);

/** An island with one lander at rest. */
function withLander(body = 'earth', deps: IslandDeps = s.deps): { island: Island; site: Site } {
  const site = siteOn(s, body);
  const island = createIsland(deps, { id: 'i-1', tick: TICK0, bodyId: body, mode: 'authoritative' });
  island.add(landerAt(site, 'ship', 0, 0, deps));
  wait(island, 5);
  return { island, site };
}
const aboard: FrameRef = { kind: 'part', craft: 'ship', part: FRAME };
const KEY: PartKey = { craft: 'ship', part: FRAME };
const SILL = { x: 0.75, y: 6.05, z: 1.6 };
const PLATFORM = { x: 2.3, y: 6.05, z: 1.6 };

interface Hands { moveX?: number; moveY?: number; turn?: number }
function hands(island: Island, account: string, h: Hands, tick = island.tick): void {
  const { def, number } = controlProfiles(s.defs).get('body')!;
  const values = def.channels.map((c) => {
    const asked = (h as Record<string, number | undefined>)[c.id] ?? 0;
    return c.id === 'buttons' ? 0 : c.range === 'angle' ? asked : wire(c, asked);
  });
  expect(island.applyInput(input(tick, { kind: 'controls', station: 0, controls: { profile: number, values } } as never, account))).toMatchObject({ accepted: true });
}

/** By their own feet to a place of the frame they are in. */
function walkTo(island: Island, account: string, there: Vec3): void {
  for (let k = 0; k < 100; k++) {
    const p = personOf(island, account);
    const way = v3.sub(there, p.p);
    if (Math.hypot(way.x, way.z) < 0.15) break;
    const ahead = facing(p);
    const share = 0.6 / Math.hypot(way.x, way.z);
    hands(island, account, { turn: p.seenTurn, moveX: v3.dot(v3.cross(ahead, p.up), way) * share, moveY: v3.dot(ahead, way) * share });
    wait(island, 0.1);
  }
  hands(island, account, { turn: personOf(island, account).seenTurn });
}

/** The press of an offer as a page says it, from wherever they are. */
function pressing(island: Island, account: string, o: Pick<Offer, 'key' | 'verb' | 'item'>, tick = island.tick): IslandInput {
  const seat = island.seatOf(account);
  const profile = seat?.station ? [...controlProfiles(s.defs).values()].find((p) => p.number === seat.station!.controls.profile)! : controlProfiles(s.defs).get('body')!;
  return input(tick, { kind: 'act', station: seat?.number ?? 0, action: profile.def.actions.findIndex((a) => a.id === 'use'), arg: { kind: 'use', key: o.key, verb: o.verb, item: o.item } } as never, account);
}
/** Somebody looks about until their button offers it. */
function looksFor(island: Island, account: string, verb: string, item?: string): Offer {
  for (let k = 0; k < 16; k++) {
    const o = island.offers(account).find((x) => x.verb === verb && (item === undefined || x.item === item));
    if (o !== undefined) return o;
    if (personOf(island, account).mode === 'station') break;
    hands(island, account, { turn: k * 4096 });
    wait(island, 1 / 30);
  }
  throw new Error(`"${verb}" is not offered to ${account}, only ${island.offers(account).map((x) => `${x.verb} ${x.item}`).join(', ')}`);
}
function press(island: Island, account: string, verb: string, item?: string): InputReceipt {
  const r = island.applyInput(pressing(island, account, looksFor(island, account, verb, item)));
  expect(r, `${account}: ${verb}`).toMatchObject({ accepted: true, outcome: { ok: true } });
  return r;
}
const refusal = (r: InputReceipt): string | undefined => r.outcome?.reason ?? r.reason;

describe('seats', () => {
  it('two press for one seat in one tick: one sits, the other reads why and stands where they stood', () => {
    const { island } = withLander();
    enter(island, somebody('ann', aboard, SILL, v3.unitY()));
    enter(island, somebody('eve', aboard, v3.add(SILL, { x: 0, y: 0, z: -0.6 }), v3.unitY()));
    const [a, b] = ['ann', 'eve'].map((who) => looksFor(island, who, 'sit', 'pilot'));
    expect(a).toMatchObject({ say: 'Board', blocked: null });
    const tick = island.tick + 6;
    expect(island.applyInput(pressing(island, 'eve', b!, tick))).toMatchObject({ accepted: true });
    expect(island.applyInput(pressing(island, 'ann', a!, tick))).toMatchObject({ accepted: true });
    const stood = v3.clone(personOf(island, 'eve').p);
    const said: AdvanceReport['commands'] = [];
    wait(island, 4, (r) => said.push(...r.commands));
    expect(said.map((c) => [c.accountId, c.ok, c.reason])).toEqual([['ann', true, undefined], ['eve', false, 'Somebody sits there']]);
    expect(island.member('ship')!.pilot).toBe('ann');
    expect(personOf(island, 'eve').mode).toBe('stand');
    expect(v3.dist(personOf(island, 'eve').p, stood)).toBeLessThan(0.6);
    // The button of the other one says so before they press, and whom to name: it is grey.
    expect(looksFor(island, 'eve', 'sit', 'pilot')).toMatchObject({ blocked: 'Somebody sits there', by: 'ann' });
  });

  it('whoever comes last to a full cabin is offered the one seat that is free', () => {
    const PLANE = 'utility-plane';
    const { stations } = s.defs.parts[PLANE]!.form!;
    expect(stations.length).toBeGreaterThan(5);
    for (const free of stations) {
      // (Level in the air over a world without any: nothing about it moves against anything else.)
      const plane = landerAt(siteOn(s, 'moon'), 'ship', 0, 0, s.deps, PLANE);
      const body = plane.parts.find((p) => p.def.id === PLANE)!;
      const out = v3.normalize(plane.r);
      Object.assign(plane, { q: quat.fromTo(quat.rotate(body.rot, v3.fromTuple(free.up)), out), r: v3.addScaled(plane.r, out, 300), hold: null, surface: 'none' });
      plane.v = v3.cross(s.system.spin('moon'), plane.r);
      const island = createIsland(s.deps, { id: 'i-1', tick: TICK0, bodyId: 'moon', mode: 'authoritative' });
      island.add(plane);
      const key: PartKey = { craft: 'ship', part: body.instanceId };
      const cabin: FrameRef = { kind: 'part', ...key };
      for (const o of stations) if (o !== free) enter(island, somebody(`in ${o.id}`, cabin, v3.fromTuple(o.at), v3.fromTuple(o.up), { mode: 'station', hold: { key, item: o.id, s: 0 } }));
      enter(island, somebody('ann', cabin, v3.fromTuple(free.paths[0]!.points[0]!), v3.fromTuple(free.up)));
      expect(looksFor(island, 'ann', 'sit', free.id).blocked, free.id).toBeNull();
      press(island, 'ann', 'sit', free.id);
      wait(island, 6);
      expect(island.seatOf('ann'), free.id).toMatchObject({ item: free.id });
    }
  });

  it('from the ground to the couch and back to the ground, by presses and by climbing alone', () => {
    const { island } = withLander();
    const ladder = cab().ladders[0]!;
    enter(island, somebody('dan', aboard, v3.fromTuple(ladder.foot!), v3.unitY()));
    wait(island, 0.5);
    press(island, 'dan', 'climb');
    hands(island, 'dan', { moveY: 1 });
    for (let k = 0; k < 40 && personOf(island, 'dan').p.y < 6; k++) wait(island, 0.5);
    wait(island, 2);
    hands(island, 'dan', {});
    expect(personOf(island, 'dan')).toMatchObject({ mode: 'stand' });

    const r = press(island, 'dan', 'sit', 'pilot');
    expect(r.report!.deeds).toMatchObject([{ kind: 'joint', joint: 'door', to: 90 }, { kind: 'person', op: { op: 'station', item: 'pilot' } }]);
    expect(island.seatOf('dan')).toBeNull();
    wait(island, 4);
    expect(island.seatOf('dan')).toMatchObject({ item: 'pilot' });
    expect(island.member('ship')!.pilot).toBe('dan');
    // (Getting up is what the button of somebody in a seat is for, whatever else they could reach.)
    expect(island.offers('dan')[0]).toMatchObject({ verb: 'leave', say: 'Leave', hold: 0, blocked: null });

    press(island, 'dan', 'leave');
    expect(island.seatOf('dan')).toBeNull();
    wait(island, 3);
    expect(personOf(island, 'dan')).toMatchObject({ mode: 'stand' });
    // Out through the door to the head of the ladder, and down.
    walkTo(island, 'dan', PLATFORM);
    press(island, 'dan', 'climb');
    hands(island, 'dan', { moveY: -1 });
    wait(island, 10);
    expect(personOf(island, 'dan')).toMatchObject({ mode: 'stand', frame: { kind: 'body' } });
  });

  it('on a slow line whoever lets go of the key while they reach for the ladder stays at its foot', () => {
    const { island } = withLander();
    enter(island, somebody('dan', aboard, v3.fromTuple(cab().ladders[0]!.foot!), v3.unitY()));
    wait(island, 0.5);
    const climb = pressing(island, 'dan', looksFor(island, 'dan', 'climb'));
    hands(island, 'dan', {});
    to(island, Math.ceil(island.tick / 4) * 4);
    const pressed = island.tick;
    // Everything they do comes a twelfth of a second late: the press, then the key held down, pushed on and let go.
    const LATE = 10;
    to(island, pressed + LATE);
    expect(island.applyInput({ ...climb, tick: pressed })).toMatchObject({ accepted: true, outcome: { ok: true } });
    for (const [after, held] of [[4, { moveY: 1 }], [8, { moveY: 1, moveX: 0.5 }], [12, {}]] as const) {
      to(island, pressed + after + LATE);
      hands(island, 'dan', held, pressed + after);
    }
    wait(island, 4);
    expect(personOf(island, 'dan')).toMatchObject({ mode: 'ladder' });
    expect(personOf(island, 'dan').hold!.s, 'm up the ladder').toBeLessThan(0.1);
  });

  it('whoever is thrown about on a ladder and takes a rail holds that rail, whatever is heard late of what they did before', () => {
    const { island } = withLander();
    const [ladder, rail] = [cab().ladders[0]!, cab().rails.find((r) => r.id === 'platform')!];
    enter(island, somebody('ann', aboard, v3.fromTuple(ladder.head!), v3.unitY(), { mode: 'ladder', k: 0.45, hold: { key: KEY, item: ladder.id, s: v3.dist(v3.fromTuple(ladder.from), v3.fromTuple(ladder.to)) } }));
    to(island, Math.ceil(island.tick / 4) * 4 + 12);
    const r = island.applyInput(pressing(island, 'ann', { key: KEY, verb: 'grab', item: rail.id }));
    expect(refusal(r)).toBeUndefined();
    hands(island, 'ann', { turn: 900 }, island.tick - 6);
    wait(island, 0.5);
    expect(personOf(island, 'ann')).toMatchObject({ mode: 'ladder', hold: { item: rail.id } });
  });

  it('a passenger gets up by the same button as a pilot', () => {
    const { island } = withLander();
    enter(island, somebody('ann', aboard, SILL, v3.unitY()));
    expect(looksFor(island, 'ann', 'sit', 'mate')).toMatchObject({ say: 'Sit' });
    press(island, 'ann', 'sit', 'mate');
    wait(island, 4);
    expect(island.seatOf('ann')).toMatchObject({ item: 'mate' });
    expect(island.member('ship')!.pilot).toBeNull();
    press(island, 'ann', 'leave');
    wait(island, 3);
    expect(personOf(island, 'ann').mode).toBe('stand');
  });

  it('a press meant for the seat they had does nothing where they are now', () => {
    const { island } = withLander();
    enter(island, somebody('ann', aboard, SILL, v3.unitY()));
    const early = pressing(island, 'ann', looksFor(island, 'ann', 'sit', 'pilot'), island.tick + 4 * 120);
    press(island, 'ann', 'sit', 'pilot');
    expect(island.applyInput(early)).toMatchObject({ accepted: false });
    wait(island, 5);
    expect(island.seatOf('ann')).toMatchObject({ item: 'pilot' });
  });

  it('whose craft it is decides who sits at its levers, and a passenger needs less', () => {
    const { island } = withLander('earth', { ...s.deps, rights: (account, _craft, act) => account === 'owner' || act === 'use' });
    enter(island, somebody('owner', aboard, SILL, v3.unitY()));
    enter(island, somebody('guest', aboard, v3.add(SILL, { x: 0, y: 0, z: -0.6 }), v3.unitY()));
    const helm = looksFor(island, 'guest', 'sit', 'pilot');
    expect(helm.blocked).toBe('Its owner lets nobody else do that');
    expect(refusal(island.applyInput(pressing(island, 'guest', helm)))).toBe(helm.blocked);
    press(island, 'guest', 'sit', 'mate');
    press(island, 'owner', 'sit', 'pilot');
    wait(island, 4);
    expect(island.seatOf('guest')).toMatchObject({ item: 'mate' });
    expect(island.seatOf('owner')).toMatchObject({ item: 'pilot' });
  });

  it('nothing is offered through a wall, and a press for it all the same is refused', () => {
    const { island } = withLander();
    enter(island, somebody('ann', aboard, { x: 0.75, y: 3.9, z: 1.6 }, v3.unitY(), { mode: 'air' }));
    const all = new Set<string>();
    for (let k = 0; k < 16; k++) {
      personOf(island, 'ann').base = k * 4096;
      for (const o of island.offers('ann')) all.add(`${o.verb} ${o.item}`);
    }
    expect([...all].filter((x) => x.startsWith('sit') || x === 'work hoist')).toEqual([]);
    for (const [verb, item] of [['sit', 'pilot'], ['sit', 'mate'], ['work', 'hoist']] as const) expect(refusal(island.applyInput(pressing(island, 'ann', { key: KEY, verb, item }))), item).toMatch(/in the way|Too far/);
    for (const [verb, item] of [['sit', 'no-seat'], ['fly', 'pilot'], ['right', '']] as const) expect(island.applyInput(pressing(island, 'ann', { key: KEY, verb, item })), verb).toMatchObject({ outcome: { ok: false } });
    expect(personOf(island, 'ann').hold).toBeNull();
  });
});

describe('doors and levers', () => {
  const door = (island: Island): { to: number; from: number } => {
    const p = island.member('ship')!.vessel.parts.find((q) => q.instanceId === FRAME)!;
    return p.modules[p.def.modules.findIndex((m) => m.type === 'drive' && m.joint === 'door')] as never;
  };

  it('the lever of a door opens it and shuts it again, and everybody is told', () => {
    const { island } = withLander();
    enter(island, somebody('ann', aboard, SILL, v3.unitY()));
    expect(press(island, 'ann', 'work', 'door').report!.deeds).toMatchObject([{ kind: 'joint', key: KEY, joint: 'door', to: 90 }]);
    // (The same press while it is still on its way sends it back.)
    wait(island, 0.2);
    expect(press(island, 'ann', 'work', 'door').report!.deeds).toMatchObject([{ kind: 'joint', to: 0 }]);
    wait(island, 3);
    expect(door(island)).toMatchObject({ to: 0 });
  });

  const withCab = (def: PartDef): IslandDeps => ({ ...s.deps, defs: { ...s.defs, parts: { ...s.defs.parts, [CAB]: def } } });
  const waiting = (joint: string, waits: DriveModuleDef['waits']): PartDef['modules'] => s.defs.parts[CAB]!.modules.map((m) => (m.type === 'drive' && m.joint === joint ? { ...m, waits } : m));

  /** The cab holds air, and its door waits for the same air on both sides of it. */
  function locked(): IslandDeps {
    const def = s.defs.parts[CAB]!;
    return withCab({ ...def, modules: waiting('door', { equal: ['', 'cab'] }), form: { ...def.form!, zones: def.form!.zones.map((z) => ({ ...z, sealed: true })) } });
  }

  it('one lever shuts a door and moves what waits for that door to be shut', () => {
    const def = s.defs.parts[CAB]!;
    const lever = (id: string, ...set: { joint: string; to: number }[]) => ({ id, at: def.form!.uses.find((u) => u.id === 'hoist')!.at, verb: 'work', label: 'Lever', set });
    const uses = [def.form!.uses.find((u) => u.id === 'door')!, lever('both', { joint: 'door', to: 0 }, { joint: 'hoist', to: 1 }), lever('alone', { joint: 'hoist', to: 1 })];
    const { island } = withLander('earth', withCab({ ...def, modules: waiting('hoist', { shut: ['door'] }), form: { ...def.form!, uses } }));
    enter(island, somebody('ann', aboard, SILL, v3.unitY()));
    press(island, 'ann', 'work', 'door');
    wait(island, 3);
    expect(refusal(island.applyInput(pressing(island, 'ann', { key: KEY, verb: 'work', item: 'alone' })))).toBe('Another door is open');
    expect(press(island, 'ann', 'work', 'both').report!.deeds).toMatchObject([{ kind: 'joint', joint: 'door', to: 0 }, { kind: 'joint', joint: 'hoist' }]);
  });

  it('the door of a cabin with air in it stays shut in the open of the Moon, says why, and opens on Earth', () => {
    const WHY = 'It opens when there is the same air on both sides';
    const { island } = withLander('moon', locked());
    enter(island, somebody('ann', aboard, SILL, v3.unitY()));
    const lever = looksFor(island, 'ann', 'work', 'door');
    expect(lever.blocked).toBe(WHY);
    expect(refusal(island.applyInput(pressing(island, 'ann', lever)))).toBe(WHY);
    expect(door(island)).toMatchObject({ to: 0 });
    const home = withLander('earth', locked()).island;
    enter(home, somebody('ann', aboard, SILL, v3.unitY()));
    press(home, 'ann', 'work', 'door');
    expect(door(home)).toMatchObject({ to: 90 });
  });

  it('nobody gets out where there is no air by a slip of the finger', () => {
    const { island } = withLander('moon');
    enter(island, somebody('ann', aboard, SILL, v3.unitY()));
    press(island, 'ann', 'sit', 'pilot');
    wait(island, 4);
    expect(island.offers('ann').find((o) => o.verb === 'leave')!.hold).toBeGreaterThan(0.5);
  });
});

describe('in a town', () => {
  const KINDS = ['module-hab', 'module-node', 'module-commons'];
  const PITCH = 6.6;
  const HIGH = 2.4;
  function street(site: Site): SettlementDoc {
    const modules = KINDS.map((kind, i): SettlementModule => ({ ...moduleOfClass(kind, `m${i}`, 'crew'), p: v3.toTuple(inSite(site, 0, i * PITCH, HIGH)), q: quat.toTuple(site.q) }));
    return { format: 1, id: TOWN, name: 'First Light', body: site.body, revision: 1, plan: null, site: null, owner: 'crew', access: modules[0]!.access, modules, links: [], claims: [] } as unknown as SettlementDoc;
  }
  /** A town whose keeper does what the island orders, as the server's does. */
  function town(body: string): { island: Island; drives: Map<string, JointDrive>; live(seconds: number): void } {
    const site = siteOn(s, body);
    const stands = bodyOf(street(site), makersFor(s.defs));
    const island = createIsland({ ...s.deps, settlements: (id, revision) => (id === TOWN && revision === 1 ? stands : null) }, { id: 'i-1', tick: TICK0, bodyId: body, mode: 'authoritative' });
    near(island, 1);
    const drives = new Map<string, JointDrive>();
    let seq = 0;
    const keep = (r: AdvanceReport): void => {
      for (const { settlement, deed } of r.orders ?? []) {
        expect(settlement).toBe(TOWN);
        if (deed.op !== 'drive') continue;
        const name = `${deed.key.craft} ${deed.key.part}`;
        const to = deed.to as number;
        drives.set(name, { key: deed.key, joint: deed.joint, from: drives.get(name)?.to ?? 0, to, rate: 0.5, at: { tick: island.tick } });
        expect(island.applyInput(input(island.tick, { kind: 'fixtureState', id: TOWN, stateSeq: ++seq, patch: { drives: [...drives.values()] } } as never, 'host'))).toMatchObject({ accepted: true });
      }
    };
    return { island, drives, live: (seconds) => wait(island, seconds, keep) };
  }
  const open = (drives: Map<string, JointDrive>): string[] => [...drives].filter(([, d]) => d.to > 0).map(([name]) => name).sort();

  it('doors open to who walks at them and shut behind them; the one that leads outdoors stays shut', () => {
    for (const body of ['earth', 'moon']) {
      const { island, drives, live } = town(body);
      enter(island, somebody('ann', { kind: 'part', craft: 'm0', part: 'hull' }, { x: 0, y: 0, z: -1.05 }, v3.unitZ()));
      live(2);
      expect(open(drives), 'nobody walks').toEqual([]);
      const been: string[] = [];
      let most = 0;
      for (let i = 0; i < 60; i++) {
        hands(island, 'ann', { moveY: 1 });
        live(0.5);
        const { frame } = personOf(island, 'ann');
        been.push((frame as PartKey).craft);
        most = Math.max(most, open(drives).length);
      }
      expect([...new Set(been)], body).toEqual(['m0', 'm1', 'm2']);
      expect(most).toBeGreaterThan(1);
      // She stands before the last door, which leads out; all the others have shut.
      expect(open(drives), body).toEqual([]);
      // By hand it opens, and where nobody can breathe only for who means it.
      const way = looksFor(island, 'ann', 'open');
      expect(way).toMatchObject({ say: 'Open', blocked: null, key: { craft: 'm2' } });
      expect(way.hold > 0, body).toBe(body === 'moon');
      const r = island.applyInput(pressing(island, 'ann', way));
      expect(r).toMatchObject({ outcome: { ok: true }, report: { orders: [{ settlement: TOWN, deed: { op: 'drive', key: way.key, joint: way.item, by: 'ann' } }] } });
    }
  });
});

describe('what others see of it', () => {
  it("a replica climbs at once and sits when the server says so; both have everybody at one place", () => {
    const { island } = withLander();
    enter(island, somebody('ann', aboard, SILL, v3.unitY()));
    enter(island, somebody('dan', aboard, v3.fromTuple(cab().ladders[0]!.foot!), v3.unitY()));
    wait(island, 1);
    const page = decodeIsland(s.deps, island.encode(), { mode: 'predict' });
    const [sit, climb] = [looksFor(page, 'ann', 'sit', 'pilot'), looksFor(page, 'dan', 'climb')];
    to(island, page.tick);
    const words = [pressing(island, 'ann', sit), pressing(island, 'dan', climb)];
    for (const w of words) expect(page.applyInput(w)).toMatchObject({ accepted: true });
    expect(personOf(page, 'ann').mode).toBe('stand');
    expect(personOf(page, 'dan').mode).toBe('path');
    const deeds = words.flatMap((w) => island.applyInput(w).report!.deeds ?? []);
    for (const d of deeds) expect(page.applyInput(d)).toMatchObject({ accepted: true });
    for (const i of [island, page]) while (i.tick < TICK0 + 12 * 120) i.step();
    expect(page.seatOf('ann')).toMatchObject({ item: 'pilot', number: island.seatOf('ann')!.number });
    expect(personOf(page, 'dan')).toMatchObject({ mode: 'ladder' });
    for (const who of ['ann', 'dan']) expect(v3.dist(personOf(page, who).p, personOf(island, who).p), who).toBeLessThan(1e-6);
  });

  it('after a crash of the server who pressed sits where they sat, and the door they opened is open', () => {
    const { island, site } = withLander();
    enter(island, somebody('ann', { kind: 'part', craft: 'ship', part: FRAME }, PLATFORM, v3.unitY()));
    expect(site.body).toBe('earth');
    wait(island, 0.5);
    const word = looksFor(island, 'ann', 'sit', 'pilot');
    const checkpoint = island.encode();
    const rows: JournalRow[] = [];
    const row = (i: IslandInput): void => void rows.push({ islandId: island.id, epoch: 0, kind: 'input', tick: island.tick, input: i, seq: rows.length });
    const pressed = pressing(island, 'ann', word);
    row(pressed);
    island.applyInput(pressed).report!.deeds!.forEach(row);
    for (let i = 0; i < 5 * 120; i++) {
      island.step().deeds?.forEach(row);
      rows.push({ islandId: island.id, epoch: 0, kind: 'step', tick: island.tick, input: null, seq: rows.length });
    }
    const again = replayJournal(s.deps, checkpoint, rows, { canonicalCut: false, people: [] });
    expect(again.tick).toBe(island.tick);
    expect(again.member('ship')!.pilot).toBe('ann');
    expect(again.seatOf('ann')).toMatchObject({ item: 'pilot', number: island.seatOf('ann')!.number });
    expect(again.member('ship')!.vessel.parts.map((p) => p.modules)).toEqual(island.member('ship')!.vessel.parts.map((p) => p.modules));
  });
});

describe('a vehicle on its side', () => {
  /** A jeep let fall on its side, and at rest there; its keys with nobody. */
  function fallen(): { island: Island; key: PartKey; lean: () => number } {
    const site = siteOn(s, 'earth');
    const island = createIsland(s.deps, { id: 'i-1', tick: TICK0, bodyId: 'earth', mode: 'authoritative' });
    const v = landerAt(site, 'car', 0, 0, s.deps, 'jeep');
    v.r = v3.addScaled(v.r, v3.normalize(v.r), 0.6);
    v.q = quat.normalize(quat.mul(v.q, quat.fromAxisAngle(v3.unitY(), Math.PI / 2)));
    v.hold = null;
    v.surface = 'none';
    island.add(v);
    wait(island, 20);
    const lean = (): number => {
      const { r, q } = island.member('car')!.vessel;
      return Math.acos(v3.dot(quat.rotate(q, v3.unitZ()), v3.normalize(r)));
    };
    return { island, key: { craft: 'car', part: v.parts[0]!.instanceId }, lean };
  }
  /** Ann on the ground beside it, where it does not come down, with her face to it. */
  const beside = (island: Island): void => {
    const body: FrameRef = { kind: 'body', body: 'earth' };
    const { r, q } = island.member('car')!.vessel;
    const turn = s.system.orientation('earth', utOfTick(island.tick));
    const up = v3.normalize(quat.rotateInv(turn, r));
    const roof = v3.normalize(v3.reject(quat.rotateInv(turn, quat.rotate(q, v3.unitZ())), up));
    enter(island, somebody('ann', body, v3.addScaled(v3.scale(up, s.defs.bodies['earth']!.radius), roof, 1.8), up));
    wait(island, 0.5);
  };

  it('is set upright by whoever stands beside it, and a server that restores its journal has it on its wheels too', () => {
    const { island, lean } = fallen();
    expect(lean()).toBeGreaterThan(1);
    expect(island.member('car')!.vessel.hold?.kind).toBe('asleep');
    beside(island);
    const word = looksFor(island, 'ann', 'right');
    expect(word).toMatchObject({ say: 'Upright', blocked: null });

    const checkpoint = island.encode();
    const rows: JournalRow[] = [];
    const row = (i: IslandInput): void => void rows.push({ islandId: island.id, epoch: 0, kind: 'input', tick: island.tick, input: i, seq: rows.length });
    const pressed = pressing(island, 'ann', word);
    row(pressed);
    const { report, outcome } = island.applyInput(pressed);
    expect(outcome).toMatchObject({ ok: true });
    report!.deeds!.forEach(row);
    for (let i = 0; i < 10 * 120; i++) {
      island.step().deeds?.forEach(row);
      rows.push({ islandId: island.id, epoch: 0, kind: 'step', tick: island.tick, input: null, seq: rows.length });
    }
    expect(lean()).toBeLessThan(0.05);
    expect(island.offers('ann').map((o) => o.verb)).not.toContain('right');
    const again = replayJournal(s.deps, checkpoint, rows, { canonicalCut: false, people: [] });
    expect(again.member('car')!.vessel.q).toEqual(island.member('car')!.vessel.q);
    expect(again.member('car')!.vessel.parts[0]!.modules).toEqual(island.member('car')!.vessel.parts[0]!.modules);
  });

  it('whoever stands beside it is offered to set it upright, and the press has to be held', () => {
    const { form } = s.defs.parts[CAB]!;
    let turned = 0;
    const c: UseContext = {
      person: { ...somebody('ann', aboard, { x: 0, y: 0, z: 6 }, v3.unitY()) }, rules: s.deps.rules.person!, eye: { x: 0, y: 1.7, z: 5 }, look: { x: 0, y: 0, z: -1 }, outside: 101_325, speed: 0,
      near: [{ key: KEY, craft: 'ship', name: 'Truck', form: { ...form!, stations: [], ladders: [], doors: [], uses: [], rails: [], envelope: { min: [-2, 0, -4], max: [2, 2, 4] } }, channels: null, pose: { p: v3.zero(), q: quat.identity() } }],
      drive: () => null, clear: () => true, taken: () => null, mayUse: () => true, way: { into: () => null, out: () => null },
      upset: { is: () => turned === 0, why: () => null, right: () => void turned++ },
      do: { sit: () => {}, leave: () => {}, path: () => {}, hold: () => {}, letGo: () => {}, joint: () => null },
    };
    expect(offersOf(c)).toMatchObject([{ verb: 'right', label: 'Truck', blocked: null }]);
    expect(offersOf(c)[0]!.hold).toBeGreaterThan(0.5);
    expect(offersOf({ ...c, upset: null })).toEqual([]);
  });
});

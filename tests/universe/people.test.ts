/** The people of an island over a restart of the server: how they walk is in no journal, and yet everybody and everything is where it was seen. */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { FrameRef } from '@/core/contracts/frames';
import { DEFAULT_UNIVERSE_RULES } from '@/core/contracts/net';
import type { Person } from '@/core/contracts/person';
import { stepsOf as wire } from '@/core/controls/bind';
import { personRulesOf } from '@/core/defs/controls';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { utOfTick } from '@/sim/clock';
import { controlProfiles } from '@/sim/control/stations';
import type { Island, IslandInput } from '@/sim/island';
import { applyPose, landedPose } from '@/sim/island/scenarioStart';
import { encodePerson } from '@/sim/person/codec';
import { assembleVessel, computeMassProps, seededCraftIds, type Vessel } from '@/sim/vessel';
import { absorb } from '@/universe/host/absorb';
import { giveInput } from '@/universe/host/journal';
import type { HostImpl } from '@/universe/host';
import { said } from '../support/said';
import { random } from '../unit/settlement/kit';
import { world } from './fixtures';
import { hostRig, type HostRig } from './hostRig';

const LANDER = 'heavy-lander';
const FRAME = 'sc-frame';
const [LAT, LON] = [0.2, 0.4];

let defs: DefLibrary;
beforeAll(async () => {
  ({ defs } = await world());
});

function lander(h: HostRig, id: string, north: number): Vessel {
  const vessel = assembleVessel(defs, LANDER, { stagesAlreadyFired: defs.vehicles[LANDER]!.stages.length, craft: { craftId: id, joinedTick: 0, ids: seededCraftIds() } });
  for (const c of vessel.crafts) c.ownerId = 'eve';
  computeMassProps(vessel);
  applyPose(vessel, landedPose(h.system, h.moon, LAT + north / h.system.body(h.moon).radius / DEG, LON, vessel, utOfTick(h.u.liveTick()), 0, 0.02));
  return vessel;
}

const somebody = (account: string, frame: FrameRef, p: Vec3, up: Vec3, more: Partial<Person> = {}): Person => ({
  id: account, account, frame, mode: 'stand', p, v: v3.zero(), base: 0, seenTurn: 0, seenTilt: 0, pitch: 0, k: 0,
  timers: { coyote: 0, hurt: 0, water: 0, still: 0, tip: 0 }, q: null, up, hold: null,
  body: { suit: null, helmet: false, lamp: false, boots: false, tool: null, pack: 0, o2: 0, hurt: 0, carries: null }, values: [], ...more,
});

describe('people of a hosted island', () => {
  it('killed fifty seconds after a checkpoint: a ship that has flown off has who flew it and its open door, and who walked is within a second of their place', async () => {
    const h = await hostRig({ ...DEFAULT_UNIVERSE_RULES, person: personRulesOf(defs) }, { shared: true });
    h.u.account('eve');
    for (const [id, north] of [['hopper', 0], ['stays', 40]] as const) h.host.enter(lander(h, id, north), h.moon, h.u.liveTick());
    const { islandId } = h.seat('eve', 'hopper');
    await h.fly(3);
    const hosted = () => h.host.islands.get(islandId)!;
    const island = (): Island => hosted().island;
    let seq = 0;
    const give = (account: string, word: object): void => {
      const input = { ...word, tick: island().tick, accountId: account, seq: ++seq } as IslandInput;
      const r = giveInput(h.host as unknown as HostImpl, hosted(), input);
      expect(r, JSON.stringify(word)).toMatchObject({ accepted: true });
      if (r.report) absorb(h.host as unknown as HostImpl, hosted(), r.report);
    };
    expect(island().members.map((m) => m.vessel.id).sort()).toEqual(['hopper', 'stays']);

    const body: FrameRef = { kind: 'body', body: h.moon };
    const onGround = (east: number, north: number): Vec3 => {
      const v = island().member('hopper')!.vessel;
      const at = quat.rotateInv(h.system.orientation(h.moon, utOfTick(island().tick)), v.r);
      const up = v3.normalize(at);
      const e = v3.normalize(v3.cross(v3.unitZ(), up));
      const p = v3.addScaled(v3.addScaled(at, e, east), v3.cross(up, e), north);
      return v3.scale(v3.normalize(p), h.system.body(h.moon).radius + 0.05);
    };
    const { ladders: [ladder] } = defs.parts['straddle-lander']!.form!;
    const people = [
      ...(['ann', 'bob', 'cat'] as const).map((name, i) => { const p = onGround(-15, 10 * i); return somebody(name, body, p, v3.normalize(p)); }),
      somebody('dan', { kind: 'part', craft: 'stays', part: FRAME }, v3.fromTuple(ladder!.foot!), v3.unitY(), { mode: 'ladder', hold: { key: { craft: 'stays', part: FRAME }, item: ladder!.id, s: 0 } }),
    ];
    for (const p of people) {
      h.u.account(p.account);
      const { values: _hands, ...doc } = p;
      h.u.persons.set(p.id, { doc: { ...structuredClone(doc), format: 1, name: p.account, look: {}, clockId: null, tick: 0, upMs: 0, home: null } as never, island: null, goneUpMs: null });
      give(p.account, { kind: 'enter', person: encodePerson(p) });
    }
    const { def, number } = controlProfiles(defs).get('body')!;
    const hands = (asked: Record<string, number>) => ({ kind: 'controls', station: 0, controls: { profile: number, values: def.channels.map((c) => (c.range === 'angle' || c.range === 'flags' ? (asked[c.id] ?? 0) : wire(c, asked[c.id] ?? 0))) } });
    const dice = random(5);
    const from = h.time.upMs();
    let half = 0;
    await h.fly(56, () => {
      const t = (h.time.upMs() - from) / 1000;
      if (Math.abs(t - half / 2) < 0.01) {
        half++;
        for (const name of ['ann', 'bob', 'cat']) give(name, hands({ moveX: dice() * 2 - 1, moveY: dice() * 2 - 1, turn: Math.floor(dice() * 65536), buttons: dice() < 0.3 ? 2 : 0 }));
      }
      const at = (s: number): boolean => Math.abs(t - s) < 0.01;
      if (at(52)) give('dan', hands({ moveY: 1 }));
      if (at(4)) give('eve', { kind: 'joint', key: { craft: 'hopper', part: FRAME }, joint: 'door', to: 1.2 });
      if (at(12)) give('eve', said({ kind: 'controls', vesselId: 'hopper', controls: { pitch: 0, yaw: 0, roll: 0, translate: v3.zero(), throttle: 0.8 }, sasHold: null, tick: 0, accountId: 'eve', seq: 0 }));
    });
    expect(h.journal(islandId).map((r) => r.input as IslandInput | null).some((i) => i?.kind === 'controls' && i.station === 0), 'how somebody walked is in no journal').toBe(false);
    const door = (i: Island) => { const p = i.member('hopper')!.vessel.parts.find((q) => q.instanceId === FRAME)!; return p.modules[p.def.modules.findIndex((m) => m.type === 'drive' && m.joint === 'door')]; };
    const was = { tick: island().tick, r: v3.clone(island().member('hopper')!.vessel.r), door: structuredClone(door(island())), people: new Map(island().persons.map(({ person }) => [person.account, structuredClone(person) as Person])) };
    expect(v3.len(was.r) - h.system.body(h.moon).radius).toBeGreaterThan(100);

    await h.restore();

    expect(island().tick).toBe(was.tick);
    expect(island().member('hopper')!.vessel.r).toEqual(was.r);
    expect(island().seatOf('eve')).toMatchObject({ vesselId: 'hopper' });
    expect(door(island())).toEqual(was.door);
    expect(was.door).toMatchObject({ to: 1.2 });
    expect(island().persons.map((s) => s.person.account).sort()).toEqual([...was.people.keys()].sort());
    for (const name of ['ann', 'bob', 'cat', 'dan']) {
      const [a, b] = [was.people.get(name)!, island().person(name)!.person];
      expect(b, name).toMatchObject({ frame: a.frame, mode: a.mode });
      expect(v3.dist(a.p, b.p), name).toBeLessThan(4.5);
    }
    expect(was.people.get('dan')!.mode).toBe('ladder');
    // They were not only put back: they go on from there.
    give('ann', hands({ moveY: 1 }));
    const before = v3.clone(island().person('ann')!.person.p);
    await h.fly(4);
    expect(v3.dist(before, island().person('ann')!.person.p)).toBeGreaterThan(3);
  }, 60_000);
});

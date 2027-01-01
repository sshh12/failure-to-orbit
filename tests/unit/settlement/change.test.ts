import { describe, expect, it } from 'vitest';
import type { SettlementChange, SettlementDoc, SettlementModule } from '@/core/contracts/settlement';
import type { TownPlan } from '@/core/contracts/townPlan';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { moduleOf, vesselOf } from '@/sim/settlement/anchor';
import { assemblyOf, bodyOf, standing } from '@/sim/settlement/build';
import { applyChange, diffKeys } from '@/sim/settlement/change';
import { decide, found, mayScrap, placeUnder, struck, townAt, type Bystander, type Candidate, type Decidable, type Facts, type Someone } from '@/sim/settlement/ops';
import { jacksAt, placePose, setDown, stanceOf } from '@/sim/settlement/plan';
import type { SettlementBody } from '@/sim/settlement/types';
import { buildVehicle } from '@/sim/vessel/assemble';
import type { PartRuntime } from '@/sim/vessel/types';
import { CREW, documentOf, factsFor, makersOf, moduleOfClass, MOON, random, rolling, townOf } from './kit';

const defs = await loadDefs(fsDefSource());
const plan = defs.plans!['first-town']!;
const make = makersOf();
const ground = rolling(0.4, 1);
const DAY = 86_400;

/** The module as it stands in its slot, moved `dx`, `dy` and turned from there. */
function inSlotOf(doc: SettlementDoc, slotId: string, craft: string, owner = 'ann', dx = 0, dy = 0, turnDeg = 0): SettlementModule {
  const slot = plan.slots.find((s) => s.id === slotId)!;
  const cls = slot.accepts[0]!;
  const folded = standing(moduleOfClass(cls, craft, owner), make);
  const at = setDown(doc, plan, slot, folded, ground, make);
  if (typeof at === 'string') throw new Error(at);
  const p = v3.add(at.p, quat.rotate(at.q, v3.new(dx, dy, 0)));
  const q = quat.mul(at.q, quat.fromAxisAngle(v3.new(0, 0, 1), turnDeg * DEG));
  return { ...moduleOfClass(cls, craft, owner, jacksAt({ p, q }, stanceOf(folded, make), ground)), p: v3.toTuple(p), q: quat.toTuple(q) };
}
const candidate = (m: SettlementModule, more: Partial<Candidate> = {}): Candidate => ({ vessel: vesselOf(m, 'moon', make), documentOf, ahead: 0, body: 'moon', on: null, held: null, pumping: false, ...more });
const anchorOp = (what: Candidate, slot: string | null): Decidable => ({ op: 'anchor', vesselId: what.vessel.id, settlement: 'town', slot, what });

function done(doc: SettlementDoc, op: Decidable, facts: Facts = factsFor('ann', plan, make)): SettlementDoc {
  const change = decide(doc, op, facts);
  if (typeof change === 'string') throw new Error(change);
  return applyChange(doc, change);
}
const built = (...slots: string[]): SettlementDoc => slots.reduce((doc, s) => done(doc, anchorOp(candidate(inSlotOf(doc, s, s)), s)), townOf(plan));

/** Everything of a body that can be touched. */
const touch = (b: SettlementBody): unknown => ({ ...b, modules: b.modules.map((m) => ({ ...m, sets: m.sets.map((s) => ({ part: s.part, p: s.p, q: s.q, groups: s.set.groups })) })) });

describe('two halves', () => {
  it('stay one town through 500 changes: every wall the page stands on is where the server has it', () => {
    const next = random(7);
    const pick = <T>(list: readonly T[]): T | undefined => list[Math.floor(next() * list.length)];
    let server = townOf(plan);
    let page: SettlementDoc = structuredClone(server);
    const pageMake = makersOf();
    const seen = new Map<string, number>();
    const stored = new Map<string, SettlementModule>();
    let made = 0;
    for (let tries = 0; made < 500 && tries < 20_000; tries++) {
      const facts = factsFor(next() < 0.8 ? 'ann' : 'ben', plan, make, { upMs: tries * 60_000 });
      const m = pick(server.modules);
      const link = pick(server.links);
      const slot = pick(plan.slots)!;
      const act = pick(['anchor', 'anchor', 'anchor', 'lift', 'part', 'join', 'edit', 'claimSlot', 'strike', 'mend'])!;
      let change: SettlementChange | string | null = null;
      if (act === 'anchor' && !server.modules.some((x) => x.slot === slot.id)) {
        const again = [...stored.values()].find((x) => x.vehicle === slot.accepts[0]);
        const fresh = inSlotOf(server, slot.id, again?.craft ?? `c${made}`, 'ann', 0.2 * next() - 0.1, 0.2 * next() - 0.1);
        change = decide(server, anchorOp(candidate({ ...fresh, ...(again?.solo !== undefined ? { solo: again.solo } : {}) }), slot.id), facts);
        if (typeof change !== 'string') stored.delete(fresh.craft);
      } else if (act === 'lift' && m) {
        change = decide(server, { op: 'lift', craft: m.craft }, facts);
        if (typeof change !== 'string') stored.set(m.craft, m);
      } else if (act === 'part' && link) change = decide(server, { op: 'part', a: link.b, b: link.a }, facts);
      else if (act === 'join') {
        const s = plan.slots.find((x) => x.id === m?.slot);
        const j = pick(s?.join ?? []);
        const host = server.modules.find((x) => x.slot === j?.slot);
        if (m && j && host) change = decide(server, { op: 'join', a: { craft: m.craft, part: j.own }, b: { craft: host.craft, part: j.socket } }, facts);
      } else if (act === 'edit') change = decide(server, { op: 'edit', craft: m?.craft ?? null, name: `Name ${made}` }, facts);
      else if (act === 'claimSlot') change = decide(server, { op: 'claimSlot', slot: slot.id }, facts);
      else if (act === 'strike' && m) {
        const part = pick(standing(m, make).parts)!.instanceId;
        change = struck(server, { report: 'strike', key: { craft: m.craft, part }, zone: part === 'hull' ? '' : 'rim', damage: part === 'hull' ? 0.1 : 0.4, by: 'x' }, make);
      } else if (act === 'mend' && m) change = decide(server, { op: 'mend', key: { craft: m.craft, part: pick(Object.keys(m.parts)) ?? 'hull' }, by: 'ann' }, facts);
      if (change === null || typeof change === 'string') continue;
      made++;
      seen.set(act, (seen.get(act) ?? 0) + 1);
      server = applyChange(server, change);
      page = applyChange(page, JSON.parse(JSON.stringify(change)) as SettlementChange);
      // The page builds at every change from what it has kept; the server from the document as it was stored.
      const there = bodyOf(page, pageMake);
      if (made % 20 === 0 || made === 500) {
        expect(page).toEqual(server);
        expect(touch(there)).toEqual(touch(bodyOf(structuredClone(server), makersOf())));
      }
    }
    expect(made).toBe(500);
    for (const act of ['anchor', 'lift', 'part', 'join', 'edit', 'claimSlot', 'strike', 'mend']) expect(seen.get(act) ?? 0, act).toBeGreaterThan(5);
  }, 60_000);

  it('a change that is not the next one is not taken', () => {
    const doc = townOf(plan);
    const change = { settlement: 'town', revision: 3, doc: { name: 'x' } };
    expect(() => applyChange(doc, change)).toThrow('does not follow');
    expect(() => applyChange(doc, { settlement: 'other', revision: 2 })).toThrow('does not follow');
    expect(() => applyChange(doc, { settlement: 'town', revision: 2, remove: ['nobody'] })).toThrow('does not stand there');
  });

  it('wakes only who stands at what has changed', () => {
    const doc = built('node-1', 'node-2', 'commons');
    const named = done(doc, { op: 'edit', craft: 'node-1', name: 'Hub' });
    expect(diffKeys(doc, named)).toEqual([]);
    const with4 = done(named, anchorOp(candidate(inSlotOf(named, 'hab-1', 'hab')), 'hab-1'));
    expect(diffKeys(named, with4)).toEqual(['hab', 'node-2']);
    expect(diffKeys(with4, done(with4, { op: 'lift', craft: 'hab' }))).toEqual(['hab', 'node-2']);
    // And what stands is not made again, a house with a tunnel to the next one either: whoever looks on would wait for it.
    const [a, b] = [bodyOf(named, make), bodyOf(with4, make)];
    const others = a.modules.filter((m) => m.craft !== 'node-2');
    expect(others.some((m) => m.sets.length > standing(named.modules.find((x) => x.craft === m.craft)!, make).sets.length)).toBe(true);
    for (const m of others) expect(b.modules.find((x) => x.craft === m.craft)!.sets, m.craft).toBe(m.sets);
  });
});

describe('from vessel to town and back', () => {
  it('stands where it stood, to the last bit, and is the same craft under a new vessel id each time', () => {
    const m = { ...inSlotOf(townOf(plan), 'node-1', 'n1'), p: [1234567.123456789, -987654.3210987, 456789.01234567] as [number, number, number] };
    const ids = new Set<string>();
    let now = m;
    for (let k = 0; k < 4; k++) {
      const vessel = vesselOf(now, 'moon', make);
      expect(vessel).toMatchObject({ hold: { kind: 'asleep' }, surface: 'landed' });
      ids.add(vessel.id);
      now = moduleOf(vessel, 0, documentOf, make);
      expect([now.craft, now.p, now.q, now.parts]).toEqual([m.craft, m.p, m.q, m.parts]);
    }
    expect(ids.size).toBe(4);
  });

  it('a lander that lost its root on the way stands on where it was', () => {
    const makeAll = makersOf(defs);
    const id = Object.keys(defs.vehicles).find((v) => buildVehicle(defs, v).crafts.length === 1 && buildVehicle(defs, v).parts.length > 6)!;
    const whole = buildVehicle(defs, id, { craftId: 'v1' });
    const at = { rFixed: v3.new(MOON, 5, 7), qFixed: quat.fromAxisAngle(v3.normalize(v3.new(1, 2, 3)), 0.7) };
    const doc = documentOf(whole, 0);
    const m: SettlementModule = { ...doc, parts: { [doc.root]: { gone: true } }, p: v3.toTuple(at.rFixed), q: quat.toTuple(at.qFixed), slot: null };
    const vessel = vesselOf(m, 'moon', makeAll);
    expect(vessel.parts).toHaveLength(whole.parts.length - 1);
    expect(vessel.parts[0]!.pos).toEqual(v3.zero());
    const last = whole.parts.at(-1)!;
    const now = vessel.parts.find((p) => p.instanceId === last.instanceId)!;
    const inBody = (o: { rFixed: Vec3; qFixed: typeof at.qFixed }, p: Vec3): Vec3 => v3.add(o.rFixed, quat.rotate(o.qFixed, p));
    expect(v3.dist(inBody({ rFixed: vessel.hold!.p, qFixed: vessel.hold!.q }, now.pos), inBody(at, last.pos))).toBeLessThan(1e-6);
    const back = moduleOf(vessel, 0, documentOf, makeAll);
    expect(v3.dist(v3.fromTuple(back.p), at.rFixed)).toBeLessThan(1e-6);
  });

  it('the rooms of a town hang together as its doors are joined', () => {
    const doc = built('node-1', 'node-2', 'commons', 'garden-1');
    const graph = assemblyOf(doc, make);
    expect(graph.crafts.map((c) => c.craftId)).toEqual(['commons', 'garden-1', 'node-1', 'node-2']);
    const ends = graph.links.map((l) => [l.a, l.b].map((i) => `${graph.crafts[graph.parts[i]!.craft]!.craftId}/${graph.parts[i]!.instanceId}`).sort().join(' '));
    expect(ends.sort()).toEqual(['commons/a node-2/b', 'commons/b node-1/a', 'garden-1/a node-1/r']);
    // Two joined ports of the graph stand as far apart as their tunnel is long.
    for (const l of graph.links) expect(v3.dist(graph.parts[l.a]!.pos, graph.parts[l.b]!.pos)).toBeCloseTo(l.gap + 1, 1);
  });
});

// ------------------------------------------------------------------------------------------------------------ no

const someone = (more: Partial<Someone>): Someone => ({ account: 'ben', name: 'Ben', key: null, inside: false, suit: true, at: null, ahead: 0, ...more });

describe('what is refused, and in which words', () => {
  const town = built('node-1', 'node-2', 'commons', 'hab-1', 'lock-1');
  const facts = (more: Partial<Facts> = {}, who = 'ann'): Facts => factsFor(who, plan, make, more);
  const m = (slot: string, craft = 'new', owner = 'ann', dx = 0, dy = 0, turn = 0): SettlementModule => inSlotOf(town, slot, craft, owner, dx, dy, turn);
  const bystander = (p: Vec3, more: Partial<Bystander> = {}): Bystander => ({ name: "Ben's lander", p, q: quat.identity(), solid: standing(moduleOfClass('node', 'x', 'ben'), make), ahead: 0, own: false, ...more });
  const poseOf = (slot: string) => {
    const s = plan.slots.find((q) => q.id === slot)!;
    return placePose(town.site!, { at: s.at!, headingDeg: s.headingDeg }, MOON, v3.len(v3.fromTuple(town.modules[0]!.p)));
  };
  /** A place `x`, `y` m from a slot in the slot's own axes. */
  const beside = (slot: string, x: number, y: number): Vec3 => v3.add(poseOf(slot).p, quat.rotate(poseOf(slot).q, v3.new(x, y, 0)));
  /** A room that follows no plan, there, turned from the slot. */
  const roomAt = (craft: string, slot: string, x: number, y: number, turnDeg = 0): SettlementModule => ({
    ...moduleOfClass('room', craft, 'ann'),
    p: v3.toTuple(beside(slot, x, y)),
    q: quat.toTuple(quat.mul(poseOf(slot).q, quat.fromAxisAngle(v3.new(0, 0, 1), turnDeg * DEG))),
  });
  const withThese = (doc: SettlementDoc, ...add: SettlementModule[]): SettlementDoc => applyChange(doc, { settlement: 'town', revision: doc.revision + 1, add });

  it.each<[string, () => Decidable, () => Facts, SettlementDoc?]>([
    // anchor
    ['This town belongs to Moon Crew', () => anchorOp(candidate(m('garden-1')), 'garden-1'), () => facts({}, 'eve')],
    ['Bring it home first', () => anchorOp(candidate(m('garden-1'), { ahead: 60 }), 'garden-1'), () => facts()],
    ['It is still moving', () => anchorOp({ ...candidate(m('garden-1')), vessel: { ...candidate(m('garden-1')).vessel, hold: null } }, 'garden-1'), () => facts()],
    ['Ben is still inside', () => anchorOp(candidate(m('garden-1')), 'garden-1'), () => facts({ people: [someone({ key: { craft: 'new', part: 'hull' }, inside: true })] })],
    ['You are still inside', () => anchorOp(candidate(m('garden-1')), 'garden-1'), () => facts({ people: [someone({ account: 'ann', key: { craft: 'new', part: 'hull' }, inside: true })] })],
    ['Ben is standing on it', () => anchorOp(candidate(m('garden-1')), 'garden-1'), () => facts({ people: [someone({ key: { craft: 'new', part: 'hull' } })] })],
    ['It is still pumping', () => anchorOp(candidate(m('garden-1'), { pumping: true }), 'garden-1'), () => facts()],
    ['Truck 2 still holds it', () => anchorOp(candidate(m('garden-1'), { held: 'Truck 2' }), 'garden-1'), () => facts()],
    ['new belongs to Eve', () => anchorOp(candidate(m('garden-1', 'new', 'eve')), 'garden-1'), () => facts()],
    ['2.1 m from the slot', () => anchorOp(candidate(m('garden-1', 'new', 'ann', 0, -2.1)), 'garden-1'), () => facts()],
    ['Turned 8 degrees from the slot', () => anchorOp(candidate(m('garden-1', 'new', 'ann', 0, 0, 8)), 'garden-1'), () => facts()],
    ['new does not fit this place', () => anchorOp(candidate(m('garden-1')), 'garage-1'), () => facts()],
    ['hab-1 is there already', () => anchorOp(candidate(m('hab-1')), 'hab-1'), () => facts()],
    ['Ben has reserved this place', () => anchorOp(candidate(m('garden-1')), 'garden-1'), () => facts(), { ...town, claims: [{ slot: 'garden-1', by: 'ben', untilUpMs: 1 }] }],
    ['The plan has no such place', () => anchorOp(candidate(m('garden-1')), 'garden-9'), () => facts()],
    ['It stands in hab-1', () => anchorOp(candidate(m('hab-1', 'new', 'ann', 1, 1)), null), () => facts()],
    ['It stands in a tunnel of commons', () => anchorOp(candidate({ ...moduleOfClass('cupola', 'new', 'ann'), p: v3.toTuple(beside('commons', 0, -4.25)), q: town.modules.find((x) => x.craft === 'commons')!.q }), null), () => facts()],
    ["Ben's lander stands there, 3 days ahead", () => anchorOp(candidate(m('garden-1')), 'garden-1'), () => facts({ bystanders: [bystander(beside('garden-1', 0, -9), { ahead: 3 * DAY })] })],
    ['You have as many modules as one player may have', () => anchorOp(candidate(m('garden-1')), 'garden-1'), () => facts({ room: 0 })],
    // (The folded garden ends 3.3 m behind its middle; unfolded it reaches 12.1 m.)
    ['shed stands where it will unfold', () => anchorOp(candidate(m('garden-1')), 'garden-1'), () => facts(), withThese(town, roomAt('shed', 'garden-1', 0, -8.4))],
    ['garden-1 will unfold there', () => anchorOp(candidate(roomAt('shed', 'garden-1', 0, -8.4)), null), () => facts(), done(town, anchorOp(candidate(m('garden-1', 'garden-1')), 'garden-1'))],
    // join, part
    ['This port of node-2 is joined already', () => ({ op: 'join', a: { craft: 'node-2', part: 'b' }, b: { craft: 'hab-1', part: 'b' } }), () => facts()],
    ['Both ports are of node-1', () => ({ op: 'join', a: { craft: 'node-1', part: 'b' }, b: { craft: 'node-1', part: 'r' } }), () => facts()],
    ['There is no port there', () => ({ op: 'join', a: { craft: 'node-1', part: 'z' }, b: { craft: 'node-2', part: 'r' } }), () => facts()],
    ['Rover is docked there, 2 h ahead', () => ({ op: 'join', a: { craft: 'node-1', part: 'r' }, b: { craft: 'node-2', part: 'r' } }), () => facts({ berths: [{ host: { craft: 'node-1', part: 'r' }, name: 'Rover', ahead: 7200 }] })],
    ['The two ports look away from each other', () => ({ op: 'join', a: { craft: 'node-1', part: 'b' }, b: { craft: 'node-2', part: 'a' } }), () => facts()],
    ['These two are not joined', () => ({ op: 'part', a: { craft: 'node-1', part: 'b' }, b: { craft: 'node-2', part: 'a' } }), () => facts()],
    ['Ben is in the tunnel', () => ({ op: 'part', a: { craft: 'commons', part: 'b' }, b: { craft: 'node-1', part: 'a' } }), () => facts({ people: [someone({ key: { craft: 'node-1', part: 'a' }, inside: true })] })],
    ['Shut both doors first', () => ({ op: 'part', a: { craft: 'commons', part: 'b' }, b: { craft: 'node-1', part: 'a' } }), () => facts({ open: (p) => p.craft === 'node-1' })],
    ['Ben is inside without a suit: this is the only way out', () => ({ op: 'part', a: { craft: 'commons', part: 'b' }, b: { craft: 'node-1', part: 'a' } }), () => facts({ people: [someone({ key: { craft: 'hab-1', part: 'hull' }, inside: true, suit: false })] })],
    // lift
    ['Come home to use it', () => ({ op: 'lift', craft: 'hab-1' }), () => facts({ live: false })],
    ['hab-1 belongs to Ann', () => ({ op: 'lift', craft: 'hab-1' }), () => facts({}, 'eve')],
    ['Ben is standing on it, 3 days ahead', () => ({ op: 'lift', craft: 'hab-1' }), () => facts({ people: [someone({ key: { craft: 'hab-1', part: 'hull' }, ahead: 3 * DAY })] })],
    ['Shut the doors of hab-1 first', () => ({ op: 'lift', craft: 'hab-1' }), () => facts({ open: () => true })],
    ['Rover is docked to it', () => ({ op: 'lift', craft: 'node-1' }), () => facts({ berths: [{ host: { craft: 'node-1', part: 'r' }, name: 'Rover', ahead: 0 }] })],
    ['Ben is inside without a suit: this is the only way out', () => ({ op: 'lift', craft: 'lock-1' }), () => facts({ people: [someone({ key: { craft: 'hab-1', part: 'hull' }, inside: true, suit: false })] })],
    ['Ben is in the tunnel', () => ({ op: 'lift', craft: 'hab-1' }), () => facts({ people: [someone({ key: { craft: 'node-2', part: 'l' }, inside: true, suit: false })] })],
    ['Ben is in the tunnel, 2 h ahead', () => ({ op: 'lift', craft: 'node-2' }), () => facts({ people: [someone({ key: { craft: 'hab-1', part: 'a' }, inside: true, ahead: 7200 })] })],
    // names, claims
    ['Take it first', () => ({ op: 'edit', craft: 'hab-1', name: 'x' }), () => facts(), { ...town, modules: town.modules.map((x) => (x.craft === 'hab-1' ? { ...x, owner: null } : x)) }],
    ['This town belongs to the world', () => ({ op: 'edit', craft: null, name: 'x' }), () => facts(), { ...town, owner: '#world', access: { use: 'anyone', take: 'anyone', edit: 'owner' } }],
    ['It can be yours or belong to a crew you are in', () => ({ op: 'edit', craft: 'hab-1', owner: 'eve' }), () => facts()],
    ['Give it a name', () => ({ op: 'edit', craft: null, name: '  ' }), () => facts()],
    ['This name is too long', () => ({ op: 'edit', craft: null, name: 'ü'.repeat(33) }), () => facts()],
    ['hab-1 is there already', () => ({ op: 'claimSlot', slot: 'hab-1' }), () => facts()],
    ['Ben has reserved this place', () => ({ op: 'claimSlot', slot: 'ops' }), () => facts(), { ...town, claims: [{ slot: 'ops', by: 'goal-ben', untilUpMs: 1 }] }],
    // mending
    ['There is nothing to mend', () => ({ op: 'mend', key: { craft: 'hab-1', part: 'hull' }, by: 'ann' }), () => facts()],
    ['It does not stand in First Light', () => ({ op: 'mend', key: { craft: 'gone', part: 'hull' }, by: 'ann' }), () => facts()],
  ])('%s', (sentence, op, who, doc = town) => {
    expect(decide(doc, op(), { ...who(), nameOf: (id) => ({ ann: 'Ann', ben: 'Ben', 'goal-ben': 'Ben', eve: 'Eve', crew: 'Moon Crew', '#world': 'the world' })[id as string] ?? id })).toBe(sentence);
  });

  it('a tunnel that would not reach is said before the module is anchored', () => {
    const askew = built();
    const node = done(askew, anchorOp(candidate(inSlotOf(askew, 'node-1', 'node-1', 'ann', 0.2, 0.2, 4.9)), 'node-1'));
    const answers = [-0.2, 0, 0.2].flatMap((dx) => [-4.9, 0, 4.9].map((turn) => decide(node, anchorOp(candidate(inSlotOf(node, 'garden-1', 'garden', 'ann', dx, 0, turn)), 'garden-1'), facts())));
    expect(answers.some((a) => typeof a === 'string' && /^The tunnel to node-1 does not reach\. 0\.\d+ m aside: a tunnel takes 0\.6 m$/.test(a))).toBe(true);
    expect(answers.some((a) => typeof a !== 'string')).toBe(true);
  });

  it('the truck that brought a module may stand where it will unfold, another ship may not', () => {
    const at = bystander(beside('garden-1', 0, -9));
    const op = anchorOp(candidate(m('garden-1')), 'garden-1');
    expect(decide(town, op, facts({ bystanders: [at] }))).toBe("Ben's lander stands there");
    expect(typeof decide(town, op, facts({ bystanders: [{ ...at, own: true }] }))).toBe('object');
  });

  it('a tunnel is not run where something will unfold, nor does anything unfold through a tunnel', () => {
    // A garden as narrow, unfolded, as the gap between two rooms.
    const narrow: TownPlan = { ...plan, slots: plan.slots.map((s) => (s.id === 'garden-1' ? { ...s, outline: [-0.8, -12.1, 0.8, 3.3] } : s)) };
    const rooms = withThese(town, roomAt('west', 'garden-1', -4.55, -8, 90), roomAt('east', 'garden-1', 4.55, -8, 90));
    const garden = anchorOp(candidate(m('garden-1', 'garden')), 'garden-1');
    const ports = ['a', 'b'].flatMap((a) => ['a', 'b'].map((b): Decidable => ({ op: 'join', a: { craft: 'west', part: a }, b: { craft: 'east', part: b } })));
    const tunnel = ports.find((op) => typeof decide(rooms, op, facts()) !== 'string')!;
    expect(decide(done(rooms, tunnel), garden, facts({ plan: narrow }))).toBe('A tunnel of east runs where it will unfold');
    expect(decide(done(rooms, garden, facts({ plan: narrow })), tunnel, facts({ plan: narrow }))).toBe('garden will unfold where the tunnel would run');
  });

  it('a module that carries another is not lifted', () => {
    const under = town.modules.find((x) => x.craft === 'hab-1')!;
    const up = v3.normalize(v3.fromTuple(under.p));
    // Its feet on the roof: 4.4 m from middle to middle and the jacks.
    const top: SettlementModule = { ...moduleOfClass('mat', 'roof', 'ann'), p: v3.toTuple(v3.addScaled(v3.fromTuple(under.p), up, 4.4)), q: under.q };
    const doc = applyChange(town, { settlement: 'town', revision: town.revision + 1, add: [top] });
    expect(decide(doc, { op: 'lift', craft: 'hab-1' }, facts())).toBe('roof stands on it');
    expect(typeof decide(doc, { op: 'lift', craft: 'roof' }, facts())).toBe('object');
  });

  it('a craft is scrapped only by whom it belongs to, empty, at rest and out of sight', () => {
    const craft = moduleOfClass('tank', 'Lander 1', 'ann');
    const at = beside('tank-1', 0, 0);
    const state = { at, resting: true, held: null, town: null };
    const near = someone({ at: v3.add(at, v3.new(0, 120, 0)) });
    expect(mayScrap(craft, state, facts())).toBeNull();
    expect(mayScrap(craft, state, facts({}, 'eve'))).toBe('Lander 1 belongs to Ann');
    expect(mayScrap(craft, state, facts({ people: [near] }))).toBe('Ben is only 120 m away');
    expect(mayScrap(craft, state, facts({ people: [{ ...near, at: v3.add(at, v3.new(0, 301, 0)) }] }))).toBeNull();
    expect(mayScrap(craft, state, facts({ people: [someone({ key: { craft: 'Lander 1', part: 'hull' }, inside: true, ahead: 7200 })] }))).toBe('Ben is still inside, 2 h ahead');
    expect(mayScrap(craft, { ...state, resting: false }, facts())).toBe('It has to stand still on the ground first');
    expect(mayScrap(craft, { ...state, held: 'Truck 2' }, facts())).toBe('Truck 2 still holds it');
    expect(mayScrap(craft, { ...state, town: 'First Light' }, facts())).toBe('It stands in First Light: lift it first');
  });
});

describe('a new town', () => {
  const ground2 = { solid: (b: string) => b === 'moon', radius: () => MOON };
  const ask = (at: Parameters<typeof found>[0]['at'], owner = 'crew', planId: string | null = 'first-town') => ({ op: 'found' as const, plan: planId, at, name: 'New Light', owner });
  const facts = (who = 'ann', p: TownPlan | null = plan) => ({ account: who, crews: CREW, plan: p, nameOf: (id: string) => ({ crew: 'Moon Crew' })[id] ?? id, room: 1 });

  it('is founded at the first measured place that is free', () => {
    const first = found(ask(null), 't1', [], ground2, facts()) as SettlementDoc;
    expect(first).toMatchObject({ id: 't1', name: 'New Light', revision: 1, owner: 'crew', plan: 'first-town', site: { id: 'tranquility' }, modules: [] });
    const second = found(ask(null), 't2', [first], ground2, facts('eve')) as string;
    expect(second).toBe('It can be yours or belong to a crew you are in');
    const eves = found(ask(null, 'eve'), 't2', [first], ground2, facts('eve')) as SettlementDoc;
    expect(eves.site!.id).toBe('tranquility-south');
    expect(found(ask(null), 't3', [first, eves], ground2, facts())).toBe('Every measured place of this plan is taken: choose another yourself');
    expect(found(ask('tranquility'), 't3', [first], ground2, facts())).toBe('New Light stands there already');
  });

  it('is not founded on the doorstep of a town of somebody else', () => {
    const first = found(ask(null), 't1', [], ground2, facts()) as SettlementDoc;
    const at = (m: number) => ({ body: 'moon', lat: first.site!.lat + m / MOON, lon: first.site!.lon, heading: 0 });
    expect(found(ask(at(450), 'eve', null), 't2', [first], ground2, facts('eve', null))).toBe('New Light is too near: it belongs to Moon Crew');
    expect(found(ask(at(550), 'eve', null), 't2', [first], ground2, facts('eve', null))).toMatchObject({ plan: null, site: { id: null } });
    expect(found(ask(at(450), 'ben', null), 't2', [first], ground2, facts('ben', null))).toMatchObject({ owner: 'ben' });
  });

  it('a module set down belongs to the town within 500 m, and looks where it looks', () => {
    const doc = built('node-1');
    const near = placePose(doc.site!, { at: [400, 0], headingDeg: 30 }, MOON, MOON);
    const far = placePose(doc.site!, { at: [520, 0], headingDeg: 30 }, MOON, MOON);
    expect(townAt(near.p, 'moon', [doc], MOON)).toBe(doc);
    expect(townAt(far.p, 'moon', [doc], MOON)).toBeNull();
    expect(townAt(near.p, 'earth', [doc], MOON)).toBeNull();
    expect(Math.round(placeUnder(near.p, near.q).heading / DEG)).toBe(-120);
  });

  it('a station has no place on the ground, and nothing stands on a sea of gas', () => {
    const station = defs.plans!['first-station']!;
    expect(found(ask(null, 'crew', 'first-station'), 's', [], ground2, facts('ann', station))).toMatchObject({ body: 'earth', site: null, filled: {} });
    expect(found(ask('tranquility', 'crew', 'first-station'), 's', [], ground2, facts('ann', station))).toBe('This plan is for a station in orbit: it needs no place on the ground');
    expect(found(ask({ body: 'jupiter', lat: 0, lon: 0, heading: 0 }), 's', [], ground2, facts())).toBe('Nothing can stand there');
  });
});

describe('blows', () => {
  const town = built('node-1', 'node-2', 'commons');
  const hit = (doc: SettlementDoc, part: string, zone: string, damage: number): SettlementDoc => applyChange(doc, struck(doc, { report: 'strike', key: { craft: 'node-1', part }, zone, damage, by: 'x' }, make)!);

  it('add up until the port is lost with its tunnel, and can be mended before that', () => {
    const once = hit(town, 'a', 'rim', 0.6);
    expect(once.modules.find((m) => m.craft === 'node-1')!.parts.a).toEqual({ zones: { rim: 0.6 } });
    expect(once.links).toHaveLength(2);
    const mended = done(once, { op: 'mend', key: { craft: 'node-1', part: 'a' }, by: 'ann' });
    expect(mended.modules).toEqual(town.modules);
    const lost = hit(once, 'a', 'rim', 0.5);
    expect(lost.modules.find((m) => m.craft === 'node-1')!.parts.a).toEqual({ gone: true });
    expect(lost.links.map((l) => [l.a.craft, l.b.craft].sort())).toEqual([['commons', 'node-2']]);
    expect(decide(lost, { op: 'mend', key: { craft: 'node-1', part: 'a' }, by: 'ann' }, factsFor('ann', plan, make))).toBe('Nothing is left of it to mend');
    // What is lost is not in the way any more.
    expect(bodyOf(lost, make).modules.find((m) => m.craft === 'node-1')!.sets.some((s) => s.part === 'a')).toBe(false);
  });

  it('a wreck that is hit again is no news', () => {
    // Losing this rim costs a machine of the port, not the port.
    const wreckable = (p: PartRuntime): PartRuntime => (p.instanceId === 'a' ? { ...p, def: { ...p.def, zones: p.def.zones!.map((z) => ({ ...z, lose: 'module' as const })) } } : p);
    const kept: typeof make = {
      ...make,
      craft(d) {
        const built = make.craft(d);
        return { ...built, parts: built.parts.map(wreckable) };
      },
    };
    const blow = { report: 'strike' as const, key: { craft: 'node-1', part: 'a' }, zone: 'rim', damage: 0.9, by: 'x' };
    const once = applyChange(town, struck(town, blow, kept)!);
    const twice = applyChange(once, struck(once, blow, kept)!);
    expect(twice.modules.find((m) => m.craft === 'node-1')!.parts.a).toEqual({ zones: { rim: 1 } });
    expect(struck(twice, blow, kept)).toBeNull();
  });

  it('a module whose hull is lost is gone with all that hung on it', () => {
    const lost = hit(town, 'hull', '', 1);
    expect(lost.modules.map((m) => m.craft)).toEqual(['commons', 'node-2']);
    expect(lost.links).toHaveLength(1);
    expect(struck(lost, { report: 'strike', key: { craft: 'node-1', part: 'hull' }, zone: '', damage: 1, by: 'x' }, make)).toBeNull();
  });
});

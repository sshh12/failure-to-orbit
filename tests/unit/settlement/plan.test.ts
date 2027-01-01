import { existsSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { SettlementDoc, SettlementModule } from '@/core/contracts/settlement';
import type { TownPlan } from '@/core/contracts/townPlan';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { checkPlan } from '@/core/defs/plans';
import { jointPose } from '@/core/form/pose';
import { mat3 } from '@/core/math/mat';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3 } from '@/core/math/vec3';
import { vesselOf } from '@/sim/settlement/anchor';
import { addBox, bodyOf, emptyBox, facing, portAt, standing } from '@/sim/settlement/build';
import { applyChange } from '@/sim/settlement/change';
import { makersFor } from '@/sim/settlement/makers';
import { decide, filledByDock, type Flyer } from '@/sim/settlement/ops';
import { fits, jacksAt, keepOut, placeOnMap, placePose, resolveSlot, setDown, stand, stanceOf, type Ground } from '@/sim/settlement/plan';
import { joinsOf, LANDING, measure, overlaps, realGround } from '../../../tools/plan/site';
import { repoRoot } from '../../../tools/sim/realWorld';
import { documentOf, factsFor, makersOf, moduleOfClass, MOON, random, rolling, townOf } from './kit';

const defs = await loadDefs(fsDefSource());
const town = defs.plans!['first-town']!;
const station = defs.plans!['first-station']!;
const make = makersOf();

/** Set a module down in a slot as somebody by hand does, `off` from it, and anchor it there: the town after it, or what they are told. */
function place(doc: SettlementDoc, slotId: string, ground: Ground, off: { x: number; y: number; turnDeg: number }): SettlementDoc | string {
  const slot = town.slots.find((s) => s.id === slotId)!;
  const craft = moduleOfClass(slot.accepts[0]!, `m-${slotId}`, 'ann');
  const folded = standing(craft, make);
  const there = setDown(doc, town, slot, folded, ground, make);
  if (typeof there === 'string') throw new Error(`${slotId}: ${there}`);
  const q = quat.mul(there.q, quat.fromAxisAngle(v3.new(0, 0, 1), off.turnDeg * DEG));
  const p = v3.add(there.p, quat.rotate(there.q, v3.new(off.x, off.y, 0)));
  const jacks = jacksAt({ p, q }, stanceOf(folded, make), ground);
  const vessel = vesselOf({ ...moduleOfClass(slot.accepts[0]!, `m-${slotId}`, 'ann', jacks), p: v3.toTuple(p), q: quat.toTuple(q) }, 'moon', make);
  const change = decide(doc, { op: 'anchor', vesselId: vessel.id, settlement: doc.id, slot: slotId, what: { vessel, documentOf, ahead: 0, body: 'moon', on: null, held: null, pumping: false } }, factsFor('ann', town, make));
  return typeof change === 'string' ? change : applyChange(doc, change);
}

function build(doc: SettlementDoc, slotId: string, ground: Ground, off = { x: 0, y: 0, turnDeg: 0 }): SettlementDoc {
  const after = place(doc, slotId, ground, off);
  if (typeof after === 'string') throw new Error(`${slotId}: ${after}`);
  return after;
}

describe('the plan of the first town', () => {
  it('has a tunnel between every two doors it joins, and no module in another', () => {
    for (const { name, faces } of joinsOf(town)) {
      expect(faces.gap, name).toBeGreaterThan(1.2);
      expect(faces.gap, name).toBeLessThan(3.2);
      expect(faces.aside, name).toBeLessThan(0.01);
      expect(faces.askewDeg, name).toBeLessThan(0.01);
    }
    expect(overlaps(town)).toEqual([]);
  });

  it('is finished in any order its slots allow: every door meets a door and nothing has to be moved', () => {
    const joins = town.slots.flatMap((s) => s.join.map((j) => [`m-${s.id}/${j.own}`, `m-${j.slot}/${j.socket}`].sort().join(' ')));
    for (let run = 0; run < 200; run++) {
      const next = random(run + 1);
      const ground = rolling(0.8, 6 * next());
      let doc = townOf(town);
      let left = [...town.slots];
      while (left.length > 0) {
        const now = left.filter((s) => s.after.every((a) => !left.some((l) => l.id === a)));
        const slot = now[Math.floor(next() * now.length)]!;
        // Anywhere the slot allows; who is told that a tunnel does not reach moves it once more.
        for (let tries = 0, stands = false; !stands; tries++) {
          const after = place(doc, slot.id, ground, { x: 0.42 * next() - 0.21, y: 0.42 * next() - 0.21, turnDeg: 9.8 * next() - 4.9 });
          if (typeof after === 'string') {
            expect(after).toMatch(/^The tunnel to m-\S+ does not reach\. /);
            expect(tries, `${slot.id} in run ${run}: ${after}`).toBeLessThan(12);
          } else {
            doc = after;
            stands = true;
          }
        }
        left = left.filter((s) => s !== slot);
      }
      expect(doc.links.map((l) => [`${l.a.craft}/${l.a.part}`, `${l.b.craft}/${l.b.part}`].sort().join(' ')).sort(), `run ${run}`).toEqual([...joins].sort());
    }
  });

  it('puts the floor of a module at the height of the one it will be joined to', () => {
    const ground = rolling(0.8, 1);
    let doc = build(townOf(town), 'node-1', ground);
    doc = build(doc, 'garden-1', ground);
    const [node, garden] = ['m-node-1', 'm-garden-1'].map((c) => doc.modules.find((m) => m.craft === c)!) as [SettlementModule, SettlementModule];
    const port = (m: SettlementModule, id: string) => portAt(standing(m, make).ports.find((f) => f.key.part === id)!, v3.fromTuple(m.p), quat.fromTuple(m.q));
    const f = facing(port(node, 'r'), port(garden, 'a'));
    expect(f.gap).toBeCloseTo(2.5, 2);
    expect(f.aside).toBeLessThan(0.02);
    // And the tunnel between them is solid.
    const host = doc.modules.find((m) => m.craft === doc.links[0]!.a.craft)!;
    expect(bodyOf(doc, make).modules.find((m) => m.craft === host.craft)!.sets).toHaveLength(standing(host, make).sets.length + 1);
  });

  it('says so where the ground is too steep for the jacks', () => {
    const slope: Ground = { radius: MOON, height: (d) => 0.4 * d.z * MOON };
    const node = town.slots.find((s) => s.id === 'node-1')!;
    expect(setDown(townOf(town), town, node, standing(moduleOfClass('node', 'n', 'ann'), make), slope, make)).toBe('The ground is too steep here');
  });
});

describe('a house of the game with its arms out', () => {
  const houses = Object.values(defs.vehicles).filter((v) => v.parts.some((p) => defs.parts[p.def]!.modules.some((m) => m.type === 'drive' && m.presets?.['out'] !== undefined)));
  /** What a document tells of drives that have come to rest. */
  const rests = (at: Readonly<Record<string, number>>) => Object.fromEntries(Object.entries(at).map(([id, to]) => [id, { from: to, to, rate: 0.1 }]));

  it('has every foot on sloping ground, each where its own arm holds it', () => {
    const slope: Ground = { radius: MOON, height: (d) => 0.07 * MOON * d.y };
    const site = { lat: 0, lon: 0, heading: 0 };
    let feet = 0;
    for (const { id } of houses) {
      const games = makersFor(defs);
      const bare = moduleOfClass(id, 'house', 'ann');
      const hull = standing(bare, games).parts.find((p) => p.def.modules.some((m) => m.type === 'drive'))!;
      const form = hull.def.form!;
      const drives = hull.def.modules.flatMap((m) => (m.type === 'drive' ? [m] : []));
      const arms = Object.fromEntries(drives.flatMap((m) => (m.presets?.['out'] === undefined ? [] : [[m.id!, m.presets['out']]])));
      const house = standing({ ...bare, parts: { [hull.instanceId]: { state: rests(arms) } } }, games);
      const stance = stanceOf(house, games);
      if (stance.feet.length === 0) continue;
      const place = { at: [0, 0] as const, headingDeg: 0 };
      const span = stand(site, place, stance, slope)!;
      const pose = placePose(site, place, MOON, (span.lo + span.hi) / 2);
      const out = jacksAt(pose, stance, slope);

      const jacks = drives.filter((m) => m.id!.startsWith('jack')).map((m) => form.joints.findIndex((j) => j.id === m.joint));
      expect(jacks.length, id).toBe(out.length);
      const { set } = house.sets[house.parts.findIndex((p) => p.instanceId === hull.instanceId)]!;
      /** The foot of a jack that has run out `q`, its middle and its sole in the axes of the house. */
      const footAt = (joint: number, q: number) => {
        const names = [...drives.filter((m) => m.id! in arms).map((m) => form.joints.find((j) => j.id === m.joint)!.channel), form.joints[joint]!.channel];
        const own = jointPose(form, form.joints[joint]!.id, { names, values: Float64Array.from([...Object.values(arms), q]) }, { p: v3.zero(), q: quat.identity() });
        const box = emptyBox();
        for (const g of set.groups) if (g.joint === joint + 1 && g.pieces.length > 0) addBox(g.tree.bounds, mat3.fromQuat(quat.mul(hull.rot, own.q)), v3.add(hull.pos, quat.rotate(hull.rot, own.p)), box);
        return v3.new((box[0]! + box[3]!) / 2, (box[1]! + box[4]!) / 2, box[2]!);
      };
      for (const joint of jacks) {
        const here = footAt(joint, 0);
        const off = stance.feet.map((f) => Math.hypot(f.x - here.x, f.y - here.y));
        const foot = v3.add(pose.p, quat.rotate(pose.q, footAt(joint, out[off.indexOf(Math.min(...off))]!)));
        expect(Math.abs(v3.len(foot) - MOON - slope.height(v3.normalize(foot))), `${id}: ${form.joints[joint]!.id}`).toBeLessThan(0.01);
        feet++;
      }
    }
    expect(feet).toBeGreaterThan(4);
  });
});

describe('what fits where', () => {
  const ground = rolling(0, 0);
  const doc = { ...build(townOf(town), 'node-1', ground), claims: [{ slot: 'lock-1', by: 'ben', untilUpMs: 1000 }, { slot: 'lock-2', by: 'ann', untilUpMs: 1000 }] };
  const who = { mine: (by: string) => by === 'ann', upMs: 0 };
  const at = (slot: string) => {
    const s = town.slots.find((x) => x.id === slot)!;
    return placePose(doc.site!, { at: s.at!, headingDeg: s.headingDeg }, MOON, MOON);
  };

  it('shows a driver the slots for what they carry, the nearest first', () => {
    const locks = fits(doc, town, 'lock', at('lock-2'), who, MOON);
    expect(locks.map((f) => [f.slot, f.state])).toEqual([['lock-2', 'waits-for'], ['lock-1', 'taken']]);
    expect(locks[0]!.distance).toBeCloseTo(0, 6);
    expect(locks[1]!.distance).toBeCloseTo(51, 2);
    expect(fits(doc, town, 'node', at('node-1'), who, MOON).map((f) => f.state)).toEqual(['taken', 'free', 'free', 'free']);
    expect(fits(doc, town, 'lock', null, { ...who, upMs: 2000 }, MOON).find((f) => f.slot === 'lock-1')!.state).toBe('free');
  });

  it('keeps drivers off what stands and what somebody has reserved', () => {
    const kept = keepOut(doc, town, make, 0, MOON, () => null);
    expect(kept.map((k) => k.what)).toEqual([{ craft: 'm-node-1' }, { slot: 'lock-1' }, { slot: 'lock-2' }]);
    // The porch of the lock is 6.6 m out, before anybody has unfolded it.
    const [a, , c] = kept[1]!.corners;
    expect(v3.dist(a, c)).toBeCloseTo(Math.hypot(4.4, 8.8), 3);
    expect(keepOut(doc, town, make, 2000, MOON, () => null)).toHaveLength(1);
  });

  it('knows a landing place by the site the town stands on', () => {
    const lz = resolveSlot(doc, town, 'LZ-1', MOON);
    expect(lz).toMatchObject({ kind: 'ground', radius: 12 });
    expect(resolveSlot({ ...doc, site: { ...doc.site!, id: null } }, town, 'LZ-1', MOON)).toBeNull();
    // 330 m to the right of a plan that looks to 210 degrees: north-west of it.
    const site = placeOnMap(doc.site!, { at: [330, 0], headingDeg: 90 }, MOON);
    expect(site.lat).toBeGreaterThan(doc.site!.lat);
    expect(site.lon).toBeLessThan(doc.site!.lon);
    expect(Math.round(site.heading / DEG)).toBe(-60);
  });
});

describe('the first station', () => {
  const flyer = (cls: string, craft: string, more: Partial<Flyer> = {}): Flyer => ({ craft: moduleOfClass(cls, craft, 'ann'), orbit: { body: 'earth', periapsis: 398e3, apoapsis: 403e3, inclinationDeg: 19.2 }, docked: [], ...more });
  const project = townOf(station);
  const facts = factsFor('ann', station, make);

  it('has no module in another', () => {
    expect(overlaps(station)).toEqual([]);
    for (const { name, faces } of joinsOf(station)) expect(faces.distance, name).toBeLessThan(1e-9);
  });

  it('begins with a piece that is in its orbit, and grows by docking', () => {
    expect(resolveSlot(project, station, 'spar', 6371000)).toMatchObject({ kind: 'orbit', wait: null, orbit: { altitude: 400000 } });
    expect(resolveSlot(project, station, 'node-1', 6371000)).toMatchObject({ kind: 'orbit', wait: 'spar' });
    const first = decide(project, { op: 'fill', slot: 'spar', craft: 's1', what: flyer('spar', 's1') }, facts);
    if (typeof first === 'string') throw new Error(first);
    const begun = applyChange(project, first);
    expect(begun.filled).toEqual({ spar: 's1' });
    expect(resolveSlot(begun, station, 'node-1', 6371000)).toEqual({ kind: 'port', host: { craft: 's1', part: 'b' }, own: 'a' });

    const classes: Record<string, string> = { s1: 'spar', n1: 'node', x: 'tank' };
    const craftOf = (id: string) => moduleOfClass(classes[id]!, id, 'ann');
    // The wrong end of the spar, and a tank where a node belongs, fill nothing.
    expect(filledByDock(begun, station, [{ craft: 's1', part: 'a' }, { craft: 'n1', part: 'a' }], facts, craftOf)).toBeNull();
    expect(filledByDock(begun, station, [{ craft: 's1', part: 'b' }, { craft: 'x', part: 'a' }], facts, craftOf)).toBeNull();
    const grown = applyChange(begun, filledByDock(begun, station, [{ craft: 's1', part: 'b' }, { craft: 'n1', part: 'a' }], facts, craftOf)!);
    expect(grown.filled).toEqual({ spar: 's1', 'node-1': 'n1' });
    const undone = decide(grown, { op: 'vacate', craft: 'n1' }, facts);
    if (typeof undone === 'string') throw new Error(undone);
    expect(applyChange(grown, undone).filled).toEqual({ spar: 's1' });
  });

  it('keeps a reserved place for whoever reserved it, whoever docks there', () => {
    const doc: SettlementDoc = { ...project, filled: { spar: 's1' }, claims: [{ slot: 'node-1', by: 'goal-ann', untilUpMs: 1000 }] };
    const docked = (owner: string, upMs = 0) => filledByDock(doc, station, [{ craft: 's1', part: 'b' }, { craft: 'n1', part: 'a' }], { ...facts, upMs }, (id) => moduleOfClass(id === 'n1' ? 'node' : 'spar', id, owner));
    expect(docked('eve')).toBeNull();
    // Her own, her crew mate's, and anybody's once the time is over.
    for (const change of [docked('ann'), docked('ben'), docked('eve', 1000)]) expect(change).toMatchObject({ filled: { spar: 's1', 'node-1': 'n1' }, claims: [] });
  });

  it.each<[string, string, string, Partial<Flyer>]>([
    ['It is not in the orbit of the plan yet', 'spar', 'spar', { orbit: null }],
    ['At its lowest it is at 388 km: the plan asks for 400 km', 'spar', 'spar', { orbit: { body: 'earth', periapsis: 388e3, apoapsis: 400e3, inclinationDeg: 19.08 } }],
    ["Its orbit is tilted 1.3 degrees from the plan's", 'spar', 'spar', { orbit: { body: 'earth', periapsis: 400e3, apoapsis: 400e3, inclinationDeg: 20.38 } }],
    ['c does not fit this place', 'spar', 'tank', {}],
    ['Dock c to its place first', 'node-1', 'node', {}],
  ])('says "%s"', (sentence, slot, cls, more) => {
    expect(decide(project, { op: 'fill', slot, craft: 'c', what: flyer(cls, 'c', more) }, facts)).toBe(sentence);
  });
});

describe('a plan nobody could build by is refused when it is loaded', () => {
  const bodies = new Set(['moon', 'earth']);
  const refusal = (edit: (p: TownPlan) => void, plan = town): string => {
    const p = structuredClone(plan);
    edit(p);
    try {
      checkPlan(p, bodies, (what) => {
        throw new Error(what);
      });
    } catch (e) {
      return (e as Error).message;
    }
    return '';
  };
  it.each<[string, (p: TownPlan) => void]>([
    ['"stand-1" names two places', (p) => void (p.slots[0]!.id = 'stand-1')],
    ['"LZ-2" names two places', (p) => void (p.sites[0]!.spots[0]!.id = 'LZ-2')],
    ['joins "node-9"', (p) => void (p.slots[2]!.join[0]!.slot = 'node-9')],
    ['a socket takes one', (p) => void (p.slots[4]!.join[0]!.socket = 'b')],
    ['wait for each other', (p) => void p.slots[0]!.after.push('garden-1')],
    ['unknown body "mun"', (p) => void (p.sites[0]!.body = 'mun')],
    ['"at" must be [x, y]', (p) => void (p.slots[0]!.at = null)],
  ])('%s', (words, edit) => {
    expect(refusal(edit)).toContain(words);
  });
  it('takes the ones of the game', () => {
    expect(refusal(() => undefined)).toBe('');
    expect(refusal(() => undefined, station)).toBe('');
    expect(refusal((p) => void (p.slots[1]!.after = []), station)).toContain('must name it in "after"');
  });
});

describe.skipIf(!existsSync(path.join(repoRoot, 'data/tiles/moon/manifest.json')))('on the real Moon', () => {
  it('all of the first town stands level at both of its sites, and 24 landers have a free, flat place with a way for a loaded truck', { timeout: 60_000 }, async () => {
    const { ground, load } = await realGround(defs, 'moon');
    expect(town.sites).toHaveLength(2);
    for (const site of town.sites) {
      const origin = { lat: site.lat * DEG, lon: site.lon * DEG, heading: site.headingDeg * DEG };
      await load(origin, 1200);
      const r = measure(town, origin, site.spots, ground);
      expect([...r.spans.values()].filter((s) => s !== null), site.name).toHaveLength(21);
      expect(r.step, site.name).toBeLessThan(0.6);
      expect(r.spots).toHaveLength(24);
      for (const s of r.spots) {
        expect(s.in, `${site.name} ${s.id}`).toBeNull();
        expect(s.slopeDeg, `${site.name} ${s.id}`).toBeLessThanOrEqual(LANDING.slopeDeg);
        expect(s.relief, `${site.name} ${s.id}`).toBeLessThanOrEqual(LANDING.relief);
        expect(s.way, `${site.name} ${s.id}`).not.toBeNull();
      }
      site.spots.forEach((a, i) => {
        for (const b of site.spots.slice(i + 1)) expect(Math.hypot(a.at[0] - b.at[0], a.at[1] - b.at[1]), `${a.id} and ${b.id}`).toBeGreaterThanOrEqual(LANDING.apart);
      });
    }
  });
});

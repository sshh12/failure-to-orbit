/** People as a page draws them from what the snapshots say: on foot, on decks and stairs, on ladders and rails, into seats and out of them. */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { FormDef, StationDef } from '@/core/contracts/form';
import type { FrameRef } from '@/core/contracts/frames';
import type { Person } from '@/core/contracts/person';
import type { PersonSnapshot } from '@/core/contracts/viewer';
import { personRulesOf } from '@/core/defs/controls';
import type { FakeBox } from '@/core/fakes/support';
import { jointPose } from '@/core/form/pose';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3, type Vec3Tuple } from '@/core/math/vec3';
import { BODY, LADDER_AHEAD } from '@/render/shared/human';
import { girthOf, looksOf, outfitOf, readWardrobe, WARDROBE } from '@/render/shared/outfits';
import { follow, newPerson } from '@/render/shared/people';
import { goAfloat } from '@/sim/person/afloat';
import { handOver } from '@/sim/person/frames';
import { faceAlong } from '@/sim/person/heading';
import { begin, wayIn, wayOnto, wayOut } from '@/sim/person/hold';
import { fallDown } from '@/sim/person/modes/down';
import { onRail } from '@/sim/person/modes/ladder';
import type { PersonWorld } from '@/sim/person/stride';
import peopleFile from '../../../data/defs/render/people.json';
import { loadLibrary } from '../../../tools/sim/realWorld';
import { apart, by, DEG, formOf, GROUND, jerk, onGround, partOf, pointOf, record, seen, show, somebody, track, UPRIGHT, type Hands, type Picture, type Prop, type Record30, type Scene, type Watch } from './stage';

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadLibrary();
});

const KEY = { craft: 'tower', part: 'thing' };
const palm = (p: Picture, side: 'L' | 'R'): Vec3 => seen(p, `hand${side}`, 0, 0, -BODY.palm);
const sole = (p: Picture, side: 'L' | 'R', x = 0): Vec3 => seen(p, `boot${side}`, x, 0, -BODY.ankle);
/** Where the body looks, and the face. */
const facing = (p: Picture): Vec3 => quat.rotate(p.m.place.q, v3.unitX());
const face = (p: Picture): Vec3 => v3.sub(seen(p, 'head', 1), seen(p, 'head'));
/** A point of a part that stands at the origin, on stage. */
const at = (x: number, y: number, z: number): Vec3 => quat.rotate(UPRIGHT, v3.new(x, y, z));
const slab = (frame: FrameRef, x: Vec3Tuple, half: Vec3Tuple): FakeBox => ({ frame, at: v3.fromTuple(x), half: v3.fromTuple(half), surface: 0 });

/** Oneself, somebody near, and somebody so far off that the server leaves out every other word of where they are. */
const WATCHED: readonly Pick<Watch, 'own' | 'far'>[] = [{ own: true }, { own: false }, { own: false, far: 100 }];
const OTHERS = WATCHED.slice(1);

/** The least smooth of the pictures of all of them, mm: at 60 a second, at 144, and between the two. */
function roughness(scene: Scene, people: Record30, w: Partial<Watch> = {}, axes?: Parameters<typeof track>[3]): { at60: number; at144: number; apart: number } {
  const out = { at60: 0, at144: 0, apart: 0 };
  for (const who of WATCHED) {
    const [a, b] = [track(scene, people, { rate: 60, ...who, ...w }, axes), track(scene, people, { rate: 144, ...who, ...w }, axes)];
    out.at60 = Math.max(out.at60, 1000 * jerk(a).m);
    out.at144 = Math.max(out.at144, 1000 * jerk(b).m);
    out.apart = Math.max(out.apart, 1000 * apart(a, b).m);
  }
  return out;
}

// ------------------------------------------------------------------------------------------------------------- on foot

const SHIP: Prop = {
  craft: 'ship', form: formOf({ zones: [{ id: 'deck', pieces: [{ at: [0, 1, 0], size: [40, 4, 40] }], up: [0, 1, 0], volume: 0, sealed: false, sound: '', light: '' }] }),
  at: (t) => ({ p: v3.new(6 * t, 0, 2 + 0.4 * Math.sin(0.8 * t)), q: quat.mul(quat.fromAxisAngle(v3.unitZ(), 0.15 * t), quat.mul(quat.fromAxisAngle(v3.unitX(), 0.06 * Math.sin(0.7 * t)), UPRIGHT)) }),
};
const atSea = (): Scene => ({ defs, props: [SHIP], boxes: [slab(partOf(SHIP), [0, -0.1, 0], [20, 0.1, 20])] });
const aboard = (prop: Prop, p: Vec3, more: Partial<Person> = {}): Person => somebody({ frame: partOf(prop), p, up: v3.unitY(), ...more });

/** How far a sole that stood on the floor of two pictures, `floor` the height of it in these axes, moved between them, m. */
function slid(scene: Scene, people: Record30, w: Watch, axes: (t: number) => { p: Vec3; q: Quat }, up: 'y' | 'z'): number {
  const last = new Map<string, Vec3>();
  let most = 0;
  show(scene, people, w, (p) => {
    for (const side of ['L', 'R'] as const) for (const x of [-BODY.heel, 0.17]) {
      const a = axes(p.t), here = quat.rotateInv(a.q, v3.sub(sole(p, side, x), a.p)), was = last.get(side + x);
      if (was && was[up] < 1e-4 && here[up] < 1e-4) most = Math.max(most, v3.dist(was, here));
      last.set(side + x, here);
    }
  });
  return most;
}

describe('on foot', () => {
  it('walk as smoothly at 60 pictures a second as at 144, oneself and others', () => {
    const walk: Hands = (t) => ({ moveY: t > 1 && t < 5 ? 1 : 0, turn: 0.5 * Math.sin(t) });
    const r = roughness({ defs }, record({ defs }, somebody(), 6, walk), { hands: walk });
    expect(r.at60).toBeLessThan(45);
    expect(r.at144).toBeLessThan(32);
    expect(r.apart).toBeLessThan(85);
  });

  it('stand still on a ship that sails, turns and rolls, and walk about it without a sliding foot', () => {
    const scene = atSea();
    for (const who of WATCHED) {
      const still = track(scene, record(scene, aboard(SHIP, v3.zero()), 5), { rate: 60, ...who }, SHIP.at);
      expect(1000 * jerk(still).m).toBeLessThan(5);
      const about = record(scene, aboard(SHIP, v3.zero()), 5, (t) => ({ moveY: t < 4 ? 1 : 0, turn: 0.6 * t }));
      for (const rate of [60, 144]) expect(slid(scene, about, { rate, ...who, hands: (t) => ({ turn: 0.6 * t }) }, SHIP.at!, 'y')).toBeLessThan(2e-3);
    }
  });

  it('are taken up by a lift without stirring', () => {
    const lift: Prop = {
      craft: 'pad', form: formOf({ joints: [{ id: 'cage', type: 'slide', parent: '', at: [0, 0, 0], axis: [0, 1, 0], channel: 'cage' }], rest: { cage: 0 } }),
      channels: (t) => ({ cage: 5 - 5 * Math.cos(0.6 * Math.min(Math.PI / 0.6, Math.max(0, t - 1))) }),
    };
    const scene: Scene = { defs, props: [lift], boxes: [slab(partOf(lift, 'cage'), [0, 0.1, 0], [2, 0.1, 2])] };
    const floor = (t: number) => ({ p: v3.new(0, 0, lift.channels!(t).cage! + 0.2), q: quat.identity() });
    const people = record(scene, somebody({ frame: partOf(lift, 'cage'), p: v3.new(0, 0.2, 0), up: v3.unitY() }), 7);
    expect(roughness(scene, people, {}, floor).at60).toBeLessThan(5);
    for (const who of WATCHED) show(scene, people, { rate: 60, ...who }, (p) => {
      for (const side of ['L', 'R'] as const) expect(sole(p, side).z - floor(p.t).p.z).toBeCloseTo(0, 3);
    });
  });

  it('keep a foot where it stands when a stair, or the edge of what they step on, takes them up', () => {
    const flight = [0, 1, 2, 3, 4, 5].map((k) => slab(GROUND, [3 + 0.28 * k, 0, 6.371e6 + 0.09 * (k + 1)], [5, 3, 0.09 * (k + 1)]));
    const stairs = roughness({ defs, boxes: flight }, record({ defs, boxes: flight }, somebody({ p: onGround(-3, 0) }), 4, () => ({ moveY: 1 })));
    expect(stairs.at144).toBeLessThan(60);
    const cart: Prop = { craft: 'cart', form: formOf({}) };
    const low: Scene = { defs, props: [cart], boxes: [slab(partOf(cart), [0, 0.1, 0], [2, 0.1, 2])] };
    // (From where they set off says how far into a step, and between which two words of the server, they come to its edge.)
    for (const from of [-3, -3.05, -3.1, -3.15]) {
      const onto = record(low, somebody({ p: onGround(from, 0) }), 2, () => ({ moveY: 1 }));
      expect(onto[onto.length - 1]!.frame).toEqual(partOf(cart));
      expect(roughness(low, onto).at144).toBeLessThan(40);
    }
  });

  it('look where they looked when they step onto something that lies another way round', () => {
    for (const lies of [90, 250]) for (const from of [-2.9, -2.95]) for (const pace of [0, 0.8]) {
      const raft: Prop = { craft: 'raft', form: formOf({}), at: () => ({ p: v3.new(0, 0, 0.1), q: quat.mul(quat.fromAxisAngle(v3.unitZ(), lies * DEG), UPRIGHT) }) };
      const scene: Scene = { defs, props: [raft], boxes: [slab(partOf(raft), [0, -0.1, 0], [2, 0.1, 2])] };
      const hands: Hands = (t) => ({ moveY: 1, turn: pace * t });
      const people = record(scene, somebody({ p: onGround(from, 0) }), 2, hands);
      for (const who of WATCHED) {
        const on = new Set<string>();
        show(scene, people, { rate: 60, ...who, hands, from: 0.3 }, (p) => {
          on.add(p.told.frame.kind);
          expect(v3.angle(facing(p), v3.new(Math.cos(pace * p.at), -Math.sin(pace * p.at), 0))).toBeLessThan(0.05);
        });
        expect(on.size).toBe(2);
      }
    }
  });

  it('walk on over the edge of a carrier that goes by', () => {
    const belt: Prop = { craft: 'belt', form: formOf({}), at: (t) => ({ p: v3.new(0, 1.2 * t, 0), q: UPRIGHT }) };
    const scene: Scene = { defs, props: [belt], boxes: [slab(partOf(belt), [0, 0, 0], [2, 0.01, 40])] };
    const people = record(scene, somebody({ p: onGround(-4, 0) }), 4, () => ({ moveY: 1 }));
    const k = people.findIndex((p) => p.frame.kind === 'part');
    expect(k).toBeGreaterThan(0);
    for (const who of WATCHED) {
      const m = newPerson('ann');
      let first = true;
      show(scene, people, { rate: 144, ...who }, ({ t, told, carrier }) => {
        follow(told, carrier, m, { t, eyes: false });
        // At once it is their own way over the belt, on which they are drawn back.
        if (first && told.frame.kind === 'part') {
          first = false;
          expect(144 * Math.hypot(m.input.moved.x, m.input.moved.y)).toBeCloseTo(Math.hypot(1.5, 1.2), 1);
        }
        m.input.moved = v3.zero();
      });
      // Where they stepped on, no foot is thrown further than it steps.
      const a = track(scene, people, { rate: 144, ...who });
      expect(first).toBe(false);
      const near = { t: a.t.filter((t) => Math.abs(t - k / 30) < 0.1), at: a.at.filter((_, i) => Math.abs(a.t[i]! - k / 30) < 0.1) };
      expect(1000 * jerk(near).m).toBeLessThan(45);
    }
  });

  it('put each foot on the slope of the hill it stands on, and both flat on a slab laid over it', () => {
    // 15 degrees up to the left of somebody who looks along +x.
    const hill = (dir: Vec3): number => 6.371e6 + 0.268 * dir.y * 6.371e6;
    const people = record({ defs }, somebody(), 2);
    const heights = (told: number): number[] => {
      let z: number[] = [];
      show({ defs }, people, { rate: 60, ground: hill, as: (p) => ({ ...p, poseRoot: { ...p.poseRoot, p: v3.new(0, 0, told) } }) }, (p) => {
        z = (['L', 'R'] as const).map((side) => sole(p, side).z - told - 0.268 * (told === 0 ? sole(p, side).y : 0));
      });
      return z;
    };
    for (const off of heights(0)) expect(Math.abs(off)).toBeLessThan(0.02);
    for (const off of heights(0.3)) expect(Math.abs(off)).toBeLessThan(1e-3);
  });

  it('jump, fall and land as abruptly as they are told to and no more', () => {
    for (const [from, hands, seconds] of [[0, (t: number) => ({ moveY: 1, jump: t > 1 && t < 1.1 }), 3], [1, () => ({}), 2], [9, () => ({}), 7]] as [number, Hands, number][]) {
      const people = record({ defs }, somebody({ p: onGround(0, 0, from), mode: from > 0 ? 'air' : 'stand' }), seconds, hands);
      for (const who of WATCHED) {
        const told: Vec3[] = [];
        show({ defs }, people, { rate: 144, ...who }, (p) => void told.push(p.told.poseRoot.p));
        const jump = Math.max(...told.slice(2).map((x, i) => v3.len(v3.add(v3.sub(x, v3.scale(told[i + 1]!, 2)), told[i]!))));
        expect(1000 * jerk(track({ defs }, people, { rate: 144, ...who })).m).toBeLessThan(1000 * jump + 25);
      }
    }
  });

  it('lie where they were knocked over and get up again without a jerk', () => {
    const scene = { defs };
    const people = record(scene, somebody(), 9, undefined, { 30: fallDown });
    const lying = people.findIndex((p) => p.mode === 'down'), up = people.findIndex((p, i) => i > lying && p.mode === 'path');
    expect(lying).toBeGreaterThan(0);
    expect(up).toBeGreaterThan(lying);
    for (const who of WATCHED) show(scene, people, { rate: 60, ...who }, (p) => {
      if (p.at > up / 30 - 0.2 && p.at < up / 30) expect(seen(p, 'head').z).toBeLessThan(0.5);
      if (p.at > 7.5) expect(seen(p, 'head').z).toBeGreaterThan(1.3);
    });
    expect(roughness(scene, people.slice(lying + 20)).at60).toBeLessThan(40);
  });
});

// -------------------------------------------------------------------------------------------------------- where they look

describe('looks', () => {
  it('of others turn evenly, though they are told thirty times a second, and one\'s own at once', () => {
    const turns: Hands = (t) => ({ turn: 1.5 * t, tilt: 0.4 * Math.sin(2 * t) });
    const people = record({ defs }, somebody(), 3, turns);
    const yaws = (who: (typeof WATCHED)[number]): number[] => {
      const all: number[] = [];
      show({ defs }, people, { rate: 144, ...who, hands: turns }, (p) => void (p.at > 1 && all.push(Math.atan2(facing(p).y, facing(p).x))));
      return all.slice(1).map((a, i) => Math.atan2(Math.sin(a - all[i]!), Math.cos(a - all[i]!)));
    };
    for (const who of WATCHED) for (const by of yaws(who)) expect(by * 144).toBeCloseTo(-1.5, who.own ? 1 : 0);
    show({ defs }, people, { rate: 144, hands: turns, from: 1 }, (p) => {
      expect(v3.dot(facing(p), v3.new(Math.cos(1.5 * p.t), -Math.sin(1.5 * p.t), 0))).toBeGreaterThan(0.99999);
    });
  });

  it('turn from a stand as fast as they do and no faster, though nothing was told of them for a while before', () => {
    const turns: Hands = (t) => ({ turn: 6 * Math.max(0, t - 2.5) });
    const people = record({ defs }, somebody(), 3.5, turns);
    for (const who of WATCHED) {
      let last: Vec3 | null = null, most = 0;
      show({ defs }, people, { rate: 144, ...who, hands: turns }, (p) => {
        if (p.at > 3) return;
        if (last !== null) most = Math.max(most, 144 * v3.angle(last, facing(p)));
        last = facing(p);
      });
      expect(most).toBeGreaterThan(5.5);
      expect(most).toBeLessThan(6.5);
    }
  });

  it('up and down bend the chest, but not for whoever sees through these eyes', () => {
    const down: Hands = (t) => ({ tilt: -1.2 * Math.min(1, 2 * t) });
    const people = record({ defs }, somebody(), 1, down);
    const chest = (who: (typeof WATCHED)[number], eyes: boolean): number => {
      let x = 0;
      show({ defs }, people, { rate: 60, ...who, eyes, hands: down }, (p) => (x = seen(p, 'chest', 0, 0, 0.3).x - seen(p, 'chest').x));
      return x;
    };
    expect(chest({ own: true }, false)).toBeGreaterThan(0.05);
    for (const who of OTHERS) expect(chest(who, true)).toBeGreaterThan(0.05);
    expect(Math.abs(chest({ own: true }, true))).toBeLessThan(0.02);
  });
});

// ------------------------------------------------------------------------------------------------------ ladders and rails

const TOWER = formOf({
  ladders: [{ id: 'l', from: [0, 0, 0], to: [0, 6, 0], out: [0, 0, 1], rung: 0.3, foot: [0, 0, 0.6], head: [0, 6, -0.6] }],
  rails: [{ id: 'r', points: [[0, 1, 0], [2, 1, 0], [2, 1, 2], [4, 2, 2]] }, { id: 'pole', points: [[0, 1, -3], [0, 3, -3]] }],
});
const tower: Prop = { craft: 'tower', form: TOWER };
const deck = (): FakeBox => slab(partOf(tower), [0, -0.1, 0], [20, 0.1, 20]);
const climbing = (): Scene => ({ defs, props: [tower], boxes: [slab(partOf(tower), [0, 3, -1.1], [2, 3, 1]), deck()] });
const onto = (p: Person): void => begin(p, wayOnto(TOWER.ladders[0]!, KEY, p.p, personRulesOf(defs)));
/** Up the ladder from before it, looking `look` degrees to the right of it from the third second on. */
function climbs(look: number): { scene: Scene; people: Record30; hands: Hands } {
  const scene = climbing();
  const hands: Hands = (t) => ({ moveY: t > 1.5 && t < 9.9 ? 1 : 0, turn: look * DEG * Math.min(1, Math.max(0, t - 3)) });
  return { scene, hands, people: record(scene, aboard(tower, v3.new(0.3, 0, 1.2), { base: 32768 }), 11, hands, { 15: onto }) };
}

describe('on a ladder', () => {
  it('climb with palms and soles on its rungs, and face it whichever way they look', () => {
    for (const look of [0, 90, 170]) {
      const { scene, people, hands } = climbs(look);
      for (const who of WATCHED) {
        let held = 0, pictures = 0;
        show(scene, people, { rate: 60, ...who, hands, from: 4 }, (p) => {
          if (p.told.mode !== 'ladder' || p.at > 8) return;
          pictures++;
          expect(v3.dot(facing(p), at(0, 0, -1))).toBeGreaterThan(0.999);
          expect(quat.rotateInv(UPRIGHT, p.m.place.p).z).toBeCloseTo(LADDER_AHEAD, 3);
          for (const x of [palm(p, 'L'), palm(p, 'R'), sole(p, 'L', BODY.ball), sole(p, 'R', BODY.ball)]) {
            const { y: up, z: off } = quat.rotateInv(UPRIGHT, x);
            const between = Math.abs(up / 0.3 - Math.round(up / 0.3)) * 0.3;
            if (between < 0.04 && Math.abs(off) < 0.05) held++;
          }
          // The head goes round as far as a neck does.
          const yaw = Math.atan2(face(p).x, face(p).y);
          expect(yaw).toBeGreaterThan((Math.min(look, 60) - 5) * DEG);
          expect(yaw).toBeLessThan(110 * DEG);
        });
        // (Of four, one hand and one foot are on their way for less than half of the time.)
        expect(held / pictures).toBeGreaterThan(2.4);
      }
    }
  });

  it('go on, up, over the top, down and off as smoothly as the steps they are told in are not', () => {
    for (const look of [0, 170]) {
      const { scene, people, hands } = climbs(look);
      const r = roughness(scene, people, { hands });
      expect(r.at60).toBeLessThan(90);
      expect(r.at144).toBeLessThan(75);
    }
    const scene = climbing();
    const hands: Hands = (t) => ({ moveY: t > 1.5 && t < 6 ? -1 : 0 });
    const down = roughness(scene, record(scene, aboard(tower, v3.new(0.3, 6, -1), { base: 32768 }), 6, hands, { 15: onto }));
    expect(down.at144).toBeLessThan(55);
  });

  it('go up by as much in every picture as in the one before, oneself as others', () => {
    const { scene, people, hands } = climbs(0);
    for (const own of [true, false]) {
      const rises: number[] = [];
      let was: number | null = null;
      show(scene, people, { rate: 144, own, hands, from: 4 }, ({ at: then, told }) => {
        if (then > 7) return;
        const { z } = told.poseRoot.p;
        if (was !== null) rises.push(1000 * (z - was));
        was = z;
      });
      expect(rises.length).toBeGreaterThan(400);
      expect(Math.max(...rises) - Math.min(...rises)).toBeLessThan(0.5);
    }
  });

  it('take it from the ground, which is no part of what it stands on: they have hold of it all the way there, and go there as smoothly', () => {
    const scene: Scene = { ...climbing(), boxes: [slab(partOf(tower), [0, 3, -1.1], [2, 3, 1])] };
    const takes = (p: Person, { frames }: PersonWorld): void => {
      handOver(p, partOf(tower), frames.at(p.frame, 0)!, frames.at(partOf(tower), 0)!);
      onto(p);
    };
    for (const aside of [0, 1.5]) {
      const hands: Hands = (t) => ({ moveY: t > 2.5 ? 1 : 0, turn: aside });
      const people = record(scene, somebody({ p: onGround(0.3, -1.2), base: 49152 }), 7, hands, { 15: takes });
      const r = roughness(scene, people, { hands });
      expect(r.at60).toBeLessThan(90);
      expect(r.at144).toBeLessThan(75);
      for (const who of WATCHED) {
        const went = new Set<string>();
        show(scene, people, { rate: 60, ...who, hands }, ({ told: { mode, hold } }) => {
          went.add(mode);
          if (mode !== 'stand') expect(hold).not.toBeNull();
        });
        expect(went).toEqual(new Set(['stand', 'path', 'ladder']));
      }
    }
  });

  it('go from one ladder to the next with their eyes on something else, and do not turn from the wall', () => {
    const two = formOf({ ladders: [
      { id: 'low', from: [0, 0, 0], to: [0, 2.4, 0], out: [0, 0, 1], rung: 0.3, foot: [0, 0, 0.6], head: null },
      { id: 'high', from: [0, 2.7, 0], to: [0, 6, 0], out: [0, 0, 1], rung: 0.3, foot: null, head: [0, 6, -0.6] },
    ] });
    const scene: Scene = { defs, props: [{ craft: 'tower', form: two }] };
    const people = record(scene, aboard(tower, v3.new(0, 0, 0.33), { base: 32768, mode: 'ladder', hold: { key: KEY, item: 'low', s: 0 } }), 4.5, (t) => ({ moveY: 1, turn: 2 * Math.min(1, t) }));
    expect(new Set(people.map((p) => p.hold?.item))).toEqual(new Set(['low', 'high']));
    expect(people.some((p) => p.mode === 'path')).toBe(true);
    for (const who of OTHERS) show(scene, people, { rate: 60, ...who }, (p) => expect(v3.dot(facing(p), at(0, 0, -1))).toBeGreaterThan(0.99));
    expect(roughness(scene, people).at144).toBeLessThan(55);
  });

  it('hang to the side the ship heels to, whichever way they look', () => {
    const { scene, people, hands } = climbs(90);
    // (What is felt is told in the axes of the look.)
    show(scene, people, { rate: 60, own: false, hands, from: 4, as: (p) => ({ ...p, felt: quat.rotateInv(p.poseRoot.q, v3.new(3, 0, 9)) }) }, (p) => {
      expect(v3.dist(quat.rotate(p.m.place.q, p.m.input.down), v3.normalize(v3.new(-3, 0, -9)))).toBeLessThan(1e-6);
    });
  });

  it('take hold with a head that turns no faster than a neck, and does not swing through the wall behind them', () => {
    // Looking straight away from it, a little to the one side and then to the other.
    const wall = climbing();
    const hands: Hands = (t) => ({ turn: t < 2 ? 0 : Math.PI * Math.min(1, t - 2) + 0.3 * Math.sin(3 * (t - 2)) });
    const people = record(wall, aboard(tower, v3.new(0.3, 0, 1.2), { base: 32768 }), 6, hands, { 15: onto });
    for (const who of WATCHED) {
      const yaws: number[] = [];
      show(wall, people, { rate: 60, ...who, hands, from: 1.8 }, (p) => void yaws.push(p.m.input.look.yaw));
      expect(Math.max(...yaws.slice(1).map((y, i) => Math.abs(y - yaws[i]!))) * 60).toBeLessThan(8.01);
      expect(new Set(yaws.slice(80).map(Math.sign)).size).toBe(1);
    }
  });
});

/**
 * Along the rail from its beginning to its end, from soles that stood at `z`. They set off when they have turned to it and stand: whether
 * a foot that is just coming down is down already in the picture they set off in says which of the two goes first.
 */
const pulls: Hands = (t) => ({ moveY: t > 2 && t < 11 ? 1 : 0 });
function hauled(scene: Scene, z: number, base: number): Record30 {
  const person = aboard(tower, v3.new(0.1, 0, z), { base });
  if (scene.weightless) goAfloat(person);
  return record(scene, person, 12, pulls, { 15: (p) => onRail(p, TOWER, KEY, 'r', 0.1, personRulesOf(defs)) });
}
/** Metres from a point to the rail. */
function offRail(x: Vec3, points: readonly Vec3Tuple[]): number {
  const p = quat.rotateInv(UPRIGHT, x);
  return Math.min(...points.slice(1).map((b, i) => {
    const [a, way] = [v3.fromTuple(points[i]!), v3.sub(v3.fromTuple(b), v3.fromTuple(points[i]!))];
    return v3.dist(p, v3.addScaled(a, way, Math.min(1, Math.max(0, v3.dot(v3.sub(p, a), way) / v3.lenSq(way)))));
  }));
}

describe('along a rail', () => {
  const railed = (weightless = false): Scene => ({ defs, weightless, props: [tower], boxes: [deck()] });
  it('stand beside it, on the side they came from, and have both hands on it', () => {
    const [{ points }] = TOWER.rails as [FormDef['rails'][number]];
    for (const who of OTHERS) for (const weightless of [false, true]) for (const [z, base] of [[0.4, 32768], [0.4, 0], [-0.4, 0]] as const) {
      const scene = railed(weightless);
      const people = hauled(scene, z, base);
      let left = 0, pictures = 0;
      show(scene, people, { rate: 60, ...who }, (p) => {
        if (p.at < 2.2) return;
        // (Round its corners a hand goes the short way.)
        const s = p.told.hold!.s, straight = [2, 4].every((corner) => Math.abs(s - corner) > 0.9);
        if (straight) for (const side of ['L', 'R'] as const) expect(offRail(palm(p, side), points)).toBeLessThan(0.075);
        if (straight) {
          left += pointOf(p.pieces, 'handL').y - pointOf(p.pieces, 'handR').y;
          pictures++;
        }
        if (s < 1.1) expect(Math.sign(quat.rotateInv(UPRIGHT, p.m.place.p).z)).toBe(Math.sign(z));
        expect(offRail(seen(p, 'chest', 0, 0, -0.1), points)).toBeGreaterThan(0.2);
      });
      // Hand over hand, but the left one is to the left of the other for the most part.
      expect(left / pictures).toBeGreaterThan(0.1);
    }
  });

  it('go along it, round its corners and up a pole without a jerk, with weight and without', () => {
    for (const weightless of [false, true]) for (const base of [32768, 0]) {
      const scene = railed(weightless);
      const people = hauled(scene, 0.4, base);
      const r = roughness(scene, people);
      expect(r.at60).toBeLessThan(75);
      expect(r.at144).toBeLessThan(40);
      for (const who of WATCHED) {
        const [a, b] = [60, 144].map((rate) => track(scene, people, { rate, ...who }));
        expect(1000 * apart(a!, b!, (piece) => who.own === true || !/thigh|shin|boot/.test(piece)).m).toBeLessThan(60);
        // (In which picture a leg that trails lets go is chance: one's own, at 58 pictures a second, are 84 mm from themselves at 144.)
        expect(1000 * apart(a!, b!).m).toBeLessThan(90);
      }
    }
    const scene = railed();
    const pole = record(scene, aboard(tower, v3.new(0.1, 0, -2.6), { base: 32768 }), 7, (t) => ({ moveY: t > 1.5 ? 1 : 0 }), { 15: (p) => onRail(p, TOWER, KEY, 'pole', 0, personRulesOf(defs)) });
    expect(roughness(scene, pole).at144).toBeLessThan(32);
  });

  it('have it in both hands at whatever attitude they took it afloat, also for whoever comes while they hold it', () => {
    // A room with an up of its own, which is not theirs.
    const room = formOf({ rails: TOWER.rails, zones: [{ id: 'room', pieces: [{ at: [0, 1, 0], size: [40, 10, 40] }], up: [0, 1, 0], volume: 0, sealed: false, sound: '', light: '' }] });
    const scene: Scene = { defs, weightless: true, floor: false, props: [{ craft: 'tower', form: room }] };
    for (const [by, hands] of [[60, (t: number) => ({ tilt: 2.5 * t })], [20, () => ({ roll: 1 })]] as [number, Hands][]) {
      const person = aboard(tower, v3.new(0.6, 0, 0.5), { base: 32768 });
      goAfloat(person);
      const people = record(scene, person, 4, hands, { 15: (p) => onRail(p, room, KEY, 'r', 0.6, personRulesOf(defs)) });
      expect(v3.angle(people[30]!.up, v3.unitY())).toBeGreaterThan(by * DEG);
      // (Who saw them come sees them settle on it first.)
      for (const [seenOf, from] of [[people, 1.5], [people.slice(30), 0]] as const) for (const who of [...WATCHED, { own: false, far: 400 }]) {
        let pictures = 0;
        show(scene, seenOf, { rate: 60, ...who, from }, (p) => {
          pictures++;
          expect(p.told.hold?.item).toBe('r');
          for (const side of ['L', 'R'] as const) expect(offRail(palm(p, side), TOWER.rails[0]!.points)).toBeLessThan(0.075);
          expect(v3.angle(quat.rotateInv(UPRIGHT, quat.rotate(p.m.place.q, v3.unitZ())), people[30]!.up)).toBeLessThan(0.05);
        });
        expect(pictures).toBeGreaterThan(100);
      }
    }
  });
});

// ------------------------------------------------------------------------------------------------------------- into seats

/** Into a seat by one of its ways, some seconds in it, and out again. */
function sits(form: FormDef, s: StationDef, path: string, weightless = false, base = 0): { scene: Scene; people: Record30; in: number; out: number } {
  const key = { craft: 'tower', part: form.id }, rules = personRulesOf(defs);
  const from = v3.fromTuple(s.paths.find((x) => x.id === path)!.points[0]!);
  const scene: Scene = { defs, weightless, floor: false, props: [{ craft: 'tower', form }] };
  const waits = { key: { craft: '', part: '' }, item: '', s: 0, then: { do: 'stand' as const, item: '', number: 0 }, length: 60 };
  const way = wayIn(s, key, 0, path, from, rules)!;
  const inside = 10 + Math.ceil(30 * way.length!), leaves = inside + 45;
  const all = record(scene, somebody({ frame: { kind: 'part', craft: 'tower', part: form.id }, p: from, up: v3.normalize(v3.fromTuple(s.up)), base, mode: 'path', hold: waits }), leaves / 30 + 8, undefined, {
    10: (p) => begin(p, wayIn(s, key, 0, path, p.p, rules)!),
    [leaves]: (p) => begin(p, wayOut(s, key, path, rules)!),
  });
  const stood = all.findIndex((p, i) => i > leaves && p.mode !== 'path');
  return { scene, people: all.slice(5, stood < 0 ? undefined : stood), in: (inside - 5) / 30, out: (leaves - 5) / 30 };
}
const seatsOf = (): { form: FormDef; s: StationDef; path: string }[] =>
  Object.values(defs.parts).flatMap(({ form }) => (form?.stations ?? []).flatMap((s) => s.paths.filter((x) => x.points.length > 0).map((x) => ({ form: form!, s, path: x.id }))));

const CHAIR: StationDef = { id: 'chair', eye: [0, 1.2, 0], look: [0, 0, 1], up: [0, 1, 0], at: [0, 0.5, 0], profile: null, helm: false, straps: 0, hands: null, feet: null, back: 0, paths: [{ id: 'in', points: [[0, 0, 1.5], [0, 0, 0.6]], door: null }] };

describe('in seats', () => {
  it('sit where every seat there is has its hands, feet and look', () => {
    const missed: string[] = [];
    for (const own of [true, false]) for (const { form, s, path } of seatsOf()) {
      const way = sits(form, s, path);
      show(way.scene, way.people, { rate: 60, own, from: way.in + 1.2 }, (p) => {
        if (p.at > way.out - 0.05) return;
        const on = (x: Vec3, to: Vec3Tuple): number => v3.dist(quat.rotateInv(UPRIGHT, x), v3.fromTuple(to));
        const looks = v3.dot(quat.rotateInv(UPRIGHT, facing(p)), v3.normalize(v3.fromTuple(s.look)));
        const hips = on(seen(p, 'hips'), s.at);
        // (A hand is there or as far that way as an arm goes.)
        const hands = s.hands === null ? 0 : Math.max(on(palm(p, 'L'), s.hands[0]), on(palm(p, 'R'), s.hands[1]));
        if (looks < 0.8 || hips > 0.1 || hands > 0.2) missed.push(`${form.id} ${s.id}: hips ${hips.toFixed(2)}, hands ${hands.toFixed(2)}, look ${looks.toFixed(2)}`);
      });
    }
    expect([...new Set(missed)]).toEqual([]);
  });

  it('get into every seat there is and out of it without a jerk, with weight and without', () => {
    const worst = { weight: 0, none: 0, at60: 0, apart: 0 };
    const [forms, ways] = [new Set<FormDef>(), new Set<string>()];
    for (const { form, s, path } of seatsOf()) {
      // (Rows of seats are one seat.)
      const way = JSON.stringify([s.pose, s.back, s.look, s.paths.find((x) => x.id === path)!.points.map((x) => x.map((c, i) => Math.round(50 * (c - s.at[i]!))))]);
      if (ways.has(way)) continue;
      ways.add(way);
      const heavy = sits(form, s, path);
      for (const who of OTHERS) worst.weight = Math.max(worst.weight, 1000 * jerk(track(heavy.scene, heavy.people, { rate: 144, ...who })).m);
      if (forms.has(form)) continue;
      forms.add(form);
      const light = sits(form, s, path, true);
      for (const who of WATCHED) {
        const [a, b] = [60, 144].map((rate) => track(light.scene, light.people, { rate, ...who }));
        worst.none = Math.max(worst.none, 1000 * jerk(b!).m);
        worst.at60 = Math.max(worst.at60, 1000 * jerk(a!).m);
        worst.apart = Math.max(worst.apart, 1000 * apart(a!, b!).m);
      }
    }
    expect(worst.weight).toBeLessThan(60);
    expect(worst.none).toBeLessThan(30);
    expect(worst.at60).toBeLessThan(60);
    // (On their feet the two may set off with another foot.)
    expect(worst.apart).toBeLessThan(25);
  });

  it('turn on the way, and turn back on the way out: nobody is turned round in one picture', () => {
    const { scene, people } = sits(formOf({ stations: [CHAIR] }), CHAIR, 'in', false, 32768);
    for (const who of OTHERS) for (const rate of [60, 144]) {
      let last: Vec3 | null = null, most = 0, all = 0;
      show(scene, people, { rate, ...who }, (p) => {
        const to = facing(p), by = last === null ? 0 : Math.acos(Math.min(1, v3.dot(last, to)));
        most = Math.max(most, by * rate);
        all += by;
        last = to;
      });
      // They came looking at it: half a turn there, and it is not half a turn at once.
      expect(all).toBeGreaterThan(0.9 * Math.PI);
      expect(most).toBeLessThan(4);
    }
  });

  it('are not swung round when they look past what is straight behind them on the way', () => {
    const chair: StationDef = { ...CHAIR, paths: [{ id: 'in', points: [[0, 0, 3], [0, 0, 0.6]], door: null }] };
    const { scene, people } = sits(formOf({ stations: [chair] }), chair, 'in', false, 32768);
    let last: Vec3 | null = null, most = 0;
    const look = (t: number): number => 1.2 * Math.sin(4 * t);
    show(scene, people, { rate: 60, as: (p, t) => (p.mode === 'path' ? { ...p, poseRoot: { ...p.poseRoot, q: quat.mul(quat.fromAxisAngle(v3.unitZ(), look(t)), p.poseRoot.q) } } : p) }, (p) => {
      const to = facing(p);
      if (last !== null) most = Math.max(most, 60 * Math.acos(Math.min(1, v3.dot(last, to))));
      last = to;
    });
    expect(most).toBeLessThan(9);
  });

  it('are there at once in a seat that is not where they were', () => {
    const { scene, people, in: inside } = sits(formOf({ stations: [CHAIR] }), CHAIR, 'in');
    let seated = 0;
    show(scene, people, { rate: 60, as: (p) => (p.mode === 'path' ? { ...p, mode: 'stand', hold: null, poseRoot: { ...p.poseRoot, p: v3.add(p.poseRoot.p, v3.new(5, 0, 0)) } } : p) }, (p) => {
      if (p.told.mode !== 'station' || p.t > inside + 0.5) return;
      seated++;
      expect(v3.dist(p.m.place.p, p.told.poseRoot.p)).toBeLessThan(1e-6);
    });
    expect(seated).toBeGreaterThan(20);
  });

  it('have their hands on a yoke or a lever wherever it goes, and are not wound up by a wheel', () => {
    const s: StationDef = { ...CHAIR, hands: [[0.16, 0.75, 0.42], [-0.16, 0.75, 0.42]], handsOn: 'wheel' };
    const joint = { id: 'wheel', type: 'hinge' as const, parent: '', at: [0, 0.75, 0.42] as Vec3Tuple, axis: [0, 0, 1] as Vec3Tuple, channel: 'wheel' };
    for (const range of [[-60, 60], [-270, 270], [-0.1, 0.1]] as [number, number][]) {
      const form = formOf({ stations: [s], joints: [{ ...joint, range, ...(range[1] < 1 ? { type: 'slide' as const, axis: [0, 1, 0] as Vec3Tuple } : {}) }], rest: { wheel: 0 } });
      const { scene, people, in: inside, out } = sits(form, s, 'in');
      const turned = (t: number): number => range[1] * Math.sin(1.5 * t);
      scene.props = [{ craft: 'tower', form, channels: (t) => ({ wheel: turned(t) }) }];
      const a: Vec3[] = [];
      for (const who of WATCHED) show(scene, people, { rate: 60, ...who, from: inside + 0.8 }, (p) => {
        if (p.at > out) return;
        const [l, r] = [palm(p, 'L'), palm(p, 'R')];
        a.push(l);
        const wheel = jointPose(form, 'wheel', p.carrier(partOf(scene.props![0]!))!.channels!, { p: v3.zero(), q: quat.identity() });
        const grip = by({ p: v3.zero(), q: UPRIGHT }, wheel);
        if (range[1] !== 270) {
          expect(v3.dist(l, v3.add(grip.p, quat.rotate(grip.q, v3.new(0.16, 0, 0))))).toBeLessThan(0.03);
          expect(v3.dist(r, v3.add(grip.p, quat.rotate(grip.q, v3.new(-0.16, 0, 0))))).toBeLessThan(0.03);
        } else {
          // On its rim, each on its own side.
          expect(v3.dist(l, grip.p)).toBeCloseTo(0.16, 1);
          expect(l.x).toBeGreaterThan(0.05);
          expect(r.x).toBeLessThan(-0.05);
        }
      });
      expect(a.length).toBeGreaterThan(20 * WATCHED.length);
      expect(Math.max(...a.map((x) => v3.dist(x, a[0]!)))).toBeGreaterThan(0.06);
    }
  });
});

// --------------------------------------------------------------------------------------------------- afloat and in the water

describe('without a floor', () => {
  it('float with the hips where they are told, turned as they are told, and swim, smoothly', () => {
    const x = (t: number): Vec3 => v3.new(1.2 * t, 0.2 * Math.sin(t), 3), v = (t: number): Vec3 => v3.new(1.2, 0.2 * Math.cos(t), 0);
    const turned = (t: number): Quat => quat.fromAxisAngle(v3.unitY(), 0.5 * t);
    // No hands move them: they drift and turn evenly, in a hull where nothing weighs, and swim over the ground.
    const hull: Prop = { craft: 'hull', form: formOf({}) };
    const goes = (how: (t: number) => Partial<Person>): Record30 =>
      Array.from({ length: 121 }, (_, n) => {
        const p = somebody(how(n / 30));
        if (p.q !== null) faceAlong(p, quat.rotate(p.q, v3.unitY()));
        return p;
      });
    const into = (a: Vec3): Vec3 => quat.rotateInv(UPRIGHT, a);
    const drifts = goes((t) => {
      // (Their own axes are x to the right and y ahead, and a picture has x ahead.)
      const q = quat.mul(quat.conj(UPRIGHT), quat.mul(turned(t), quat.fromAxisAngle(v3.unitZ(), -Math.PI / 2)));
      return { mode: 'float', frame: partOf(hull), p: into(x(t)), v: into(v(t)), q, up: quat.rotate(q, v3.unitZ()) };
    });
    const swims = goes((t) => ({ mode: 'swim', p: v3.add(x(t), onGround(0, 0)), v: v(t) }));
    const empty: Scene = { defs, weightless: true, props: [hull] };
    for (const [scene, people, most] of [[empty, drifts, 16], [{ defs }, swims, 28]] as const) {
      // (Before the recording others lie still, and nobody is as fast as this at once.)
      const r = roughness(scene, people, { from: 1 });
      expect(r.at60).toBeLessThan(most);
      expect(r.apart).toBeLessThan(8);
    }
    for (const who of WATCHED) show(empty, drifts, { rate: 60, ...who }, (p) => {
      expect(v3.dist(seen(p, 'hips'), x(p.at))).toBeLessThan(0.05);
      if (p.at > 0.1) expect(quat.angleBetween(p.m.place.q, turned(p.at))).toBeLessThan(0.02);
      expect(p.m.input.look.pitch).toBe(0);
    });
  });

  it('take hold of a rail on what they float beside at orbital speed, from where they float', () => {
    // Both go round at 7.6 km/s; they are told in the axes of free space until their hand is on it.
    const V = v3.new(0, 7600, 0), rail = formOf({ rails: [{ id: 'r', points: [[0, 0, 0], [3, 0, 0]] }] });
    const ship = (t: number) => ({ p: v3.addScaled(v3.new(6.8e6, 0, 0), V, t), q: UPRIGHT });
    const m = newPerson('ann');
    const from = by(ship(0), { p: v3.new(1, -0.9, 0.8), q: quat.fromAxisAngle(v3.unitX(), -Math.PI / 2) });
    let last: Vec3 | null = null, before: Vec3 | null = null, most = 0;
    for (let n = 0; n <= 288; n++) {
      const t = n / 144, holds = t >= 1, at = ship(t);
      const placed = holds ? by(at, { p: v3.new(1, -1.08, 0), q: quat.fromAxisAngle(v3.unitX(), -Math.PI / 2) }) : { p: v3.addScaled(from.p, V, t), q: from.q };
      const told = {
        id: 'ann', name: '', own: false, mode: holds ? 'ladder' : 'float', frame: holds ? { kind: 'part', craft: 'tower', part: 'thing' } : { kind: 'orbit', body: 'rock' }, poseRoot: placed, velocity: holds ? v3.zero() : V,
        look: {}, suit: null, helmet: false, heading: 0, pitch: 0, q: holds ? null : placed.q, felt: v3.zero(), hold: holds ? { key: KEY, item: 'r', s: 1 } : null, station: null, lamp: false, tool: null, hurt: 0,
      } as PersonSnapshot;
      expect(follow(told, (ref) => (ref.kind === 'part' ? { pose: at, form: rail } : { pose: { p: v3.zero(), q: quat.identity() } }), m, { t, eyes: false })).toBe(true);
      const here = v3.sub(m.place.p, at.p);
      if (last !== null && before !== null) most = Math.max(most, v3.len(v3.add(v3.sub(here, v3.scale(last, 2)), before)));
      if (n > 0) expect(v3.len(m.input.moved) * 144).toBeLessThan(3);
      m.input.moved = v3.zero();
      m.human.fresh = false;
      m.human.hips = true;
      before = last;
      last = here;
    }
    expect(most).toBeLessThan(0.02);
  });
});

// ------------------------------------------------------------------------------------------------------- pictures left out

describe('in the picture', () => {
  it('slide no foot when they are posed only every second time', () => {
    const people = record({ defs }, somebody(), 4, (t) => ({ moveY: t < 3 ? 1 : 0, turn: 0.4 * t }));
    const rest = (): { p: Vec3; q: Quat } => ({ p: v3.zero(), q: quat.identity() });
    // (Between two poses the pieces go along with the body: only those that were posed are compared.)
    for (const who of OTHERS) {
      let n = 0;
      const last = new Map<string, Vec3>();
      let most = 0;
      show({ defs }, people, { rate: 60, ...who, every: 2 }, (p) => {
        if (n++ % 2 === 1) return;
        for (const side of ['L', 'R'] as const) {
          const here = sole(p, side, -BODY.heel), was = last.get(side);
          if (was && was.z < 1e-4 && here.z < 1e-4) most = Math.max(most, v3.dist(was, here));
          last.set(side, here);
        }
      });
      expect(most).toBeLessThan(2e-3);
      expect(slid({ defs }, people, { rate: 60, ...who }, rest, 'z')).toBeLessThan(2e-3);
    }
  });

  it('are met anew where they are after they were out of it, and not drawn where nobody can say where that is', () => {
    const scene = atSea();
    const people = record(scene, aboard(SHIP, v3.zero()), 5, () => ({ moveY: 1 }));
    for (const who of WATCHED) {
      const m = newPerson('ann');
      show(scene, people, { rate: 60, ...who, hidden: (t) => t > 1 && t < 3 }, ({ t, told, carrier }) => {
        follow(told, carrier, m, { t, eyes: false });
        expect(v3.dist(m.place.p, told.poseRoot.p)).toBeLessThan(1e-6);
        expect(v3.len(m.input.moved)).toBeLessThan(0.05);
        m.input.moved = v3.zero();
      });
    }
    let one: Picture | null = null;
    show(scene, people, { rate: 60 }, (p) => (one ??= p));
    const { told, carrier } = one!;
    expect(follow(told, () => null, newPerson('x'), { t: 0, eyes: false })).toBe(false);
    const lost: PersonSnapshot = { ...told, mode: 'station', hold: { key: KEY, item: 'no such seat', s: 0 } };
    expect(follow(lost, carrier, newPerson('x'), { t: 0, eyes: false })).toBe(false);
  });

  it('hold themselves as they did when what carried them is gone from one picture to the next', () => {
    const scene = atSea();
    const people = record(scene, aboard(SHIP, v3.zero()), 3, () => ({ moveY: 1 }));
    let last: Vec3 | null = null, most = 0;
    // From one second on they are told on the ground at the same place, and the ship is no more.
    const m = newPerson('ann');
    show(scene, people, { rate: 60 }, ({ t, told, carrier }) => {
      const gone = t > 1;
      const here: PersonSnapshot = gone ? { ...told, frame: GROUND } : told;
      expect(follow(here, (ref) => (gone && ref.kind === 'part' ? null : carrier(ref)), m, { t, eyes: false })).toBe(true);
      const foot = m.human.last.slice(12, 15), at = v3.new(foot[0], foot[1], foot[2]);
      if (last !== null && Math.abs(t - 1) < 0.05) most = Math.max(most, v3.dist(last, at));
      last = at;
      expect(m.human.fresh).toBe(t === 0);
      m.human.fresh = false;
    });
    expect(most).toBeLessThan(0.1);
  });

  it('stand as they stood when their time goes back', () => {
    const scene: Scene = { defs };
    const [m, later] = [newPerson('ann'), 4];
    show(scene, record(scene, somebody(), 2), { rate: 60, own: false }, ({ t, told, carrier }) => {
      follow(told, carrier, m, { t: t > 1 ? t - later : t, eyes: false });
      expect(quat.angleBetween(m.place.q, told.poseRoot.q), `${t} s`).toBeLessThan(0.01);
    });
  });
});

// ------------------------------------------------------------------------------------------------------------- who is who

describe('what people look like', () => {
  const who = (id: string, look: Record<string, string> = {}, suit: string | null = null) => looksOf({ id, look, suit }, defs.gear);
  it('is their own, the same wherever they are met, and not everybody\'s', () => {
    expect(who('ann')).toEqual(who('ann'));
    const crowd = Array.from({ length: 200 }, (_, i) => who(`person ${i}`));
    for (const [of, all] of [[(x: (typeof crowd)[number]) => x.skin, WARDROBE.skin.length], [(x) => x.girth, WARDROBE.builds.length], [(x) => x.cloth, WARDROBE.clothes.cloth.length]] as [(x: (typeof crowd)[number]) => unknown, number][]) {
      const seen = new Map<string, number>();
      for (const x of crowd) seen.set(JSON.stringify(of(x)), (seen.get(JSON.stringify(of(x))) ?? 0) + 1);
      expect(seen.size).toBe(all);
      expect(Math.max(...seen.values())).toBeLessThan((2.2 * crowd.length) / all);
    }
  });

  it('is what their look names, where it names something there is', () => {
    const [skin, build, cloth] = [WARDROBE.skin[5]!, WARDROBE.builds[3]!, WARDROBE.cloth[7]!];
    for (const id of ['ann', 'bob', 'cat']) {
      expect(who(id, { skin: skin.id, build: build.id, cloth: cloth.id })).toMatchObject({ skin: skin.color, girth: build.girth, cloth: cloth.color });
      expect(who(id, { skin: 'no such tone' })).toEqual(who(id));
    }
  });

  it('is an outfit for every suit there is, for one that nobody has described, and for none', () => {
    const suits = Object.values(defs.gear ?? {}).filter((g) => g.kind === 'suit');
    expect(suits.length).toBeGreaterThan(1);
    expect(new Set(suits.map((g) => outfitOf(g.id, defs.gear))).size).toBe(suits.length);
    expect(outfitOf(null, defs.gear)).toBe(WARDROBE.clothes);
    expect(outfitOf('a suit of tomorrow', defs.gear).wear).not.toBe(WARDROBE.clothes.wear);
    expect(girthOf('chest', 1.2)).toBeCloseTo(1.2);
    expect(girthOf('foreL', 1.2)).toBeCloseTo(1.1);
    expect(girthOf('head', 1.2)).toBe(1);
  });

  it('is refused with its place where the file is wrong', () => {
    const wrong = (change: (f: typeof peopleFile) => void): (() => void) => {
      const file = structuredClone(peopleFile);
      change(file);
      return () => readWardrobe(file);
    };
    expect(wrong(() => {})).not.toThrow();
    expect(wrong((f) => (f.skin[1]!.color = [0.5, 0.5]))).toThrow(/skin\[1\]\.color/);
    expect(wrong((f) => (f.outfits['soft-suit'].cloth = ['purple']))).toThrow(/soft-suit.*purple/);
    expect(wrong((f) => ((f.suits as Record<string, string>)['suit-new'] = 'none'))).toThrow(/suit-new.*none/);
    expect(wrong((f) => Object.assign(f, { hats: [] }))).toThrow(/hats/);
  });
});

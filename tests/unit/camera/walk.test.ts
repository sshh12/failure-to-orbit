/** What somebody on their feet sees: on a deck in a sea, on stairs, from the quay on board, and over their own shoulder. */
import { beforeAll, describe, expect, it } from 'vitest';
import { createChaseRig, createFollowRig, createMapRig, createViewManager, createWalkRig, type ViewManager } from '@/camera';
import type { Pose } from '@/core/contracts/frames';
import type { ButtonAction } from '@/core/contracts/controls';
import type { CameraInput, CameraRig } from '@/core/contracts/render';
import type { SimSnapshot } from '@/core/contracts/sim';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { box as craftBox, yardSetup } from '../docking/stacks';
import { islandAt, loadLibrary, type Setup } from '../sim-island/helpers';
import { box, cant, DEG, GROUND, inASea, jolt, most, part, somebody, type Shot, swing, type Thing, towards, Voyage } from './sea';

let s: Setup;
beforeAll(async () => {
  // A barge of 600 t, 12 by 40 m, low in the water: she goes with every wave.
  const buoyancy = Array.from({ length: 16 }, (_, i) => ({ pos: [i % 2 ? 4 : -4, -17.5 + 5 * (i >> 1), 0] as [number, number, number], radius: 2.6 }));
  const form = { comOffset: [0, 0, 0], collision: [{ kind: 'box', centre: [0, 0, 0.5], size: [12, 40, 4] }] };
  s = yardSetup(await loadLibrary(), { barge: { mass: 6e5, size: [12, 40, 4], buoyancy, part: form as never } });
});

const IDLE: CameraInput = { yaw: 0, pitch: 0, zoom: 1 };
const AHEAD = { x: 0, y: 1, z: 0 };
const by = (rig: CameraRig, input: CameraInput = IDLE) => (sn: SimSnapshot, dt: number) => rig.update(sn, input, dt);
const through = (views: ViewManager, pressed?: (sn: SimSnapshot) => ButtonAction | null) => (sn: SimSnapshot, dt: number) => {
  const key = pressed?.(sn);
  return views.update(sn, IDLE, dt, key ? new Set([key]) : undefined).camera;
};
/** The upright axis of a deck over the vertical, degrees across its length. */
const roll = (q: Pose['q']): number => Math.asin(quat.rotate(q, v3.unitX()).z) / DEG;
const heavy = { roll: 9 * DEG, pitch: 2.5 * DEG, heave: 1.2, height: 6 };
const ship = (at: Thing['at'], more: Partial<Thing> = {}): Thing => ({ id: 'ship', at, boxes: [box([0, 0, -1], [10, 80, 1])], vessel: {}, ...more });

/** How a barge moves in the game's own swell, 120 poses a second. */
function recorded(seconds: number): Thing['at'] {
  const island = islandAt(s, 'earth');
  island.add(craftBox(s, 'earth', 'barge', 'barge', 0));
  for (let i = 0; i < 20 * 120; i++) island.step();
  const from = v3.clone(island.member('barge')!.vessel.r);
  const upright = quat.fromTo(v3.normalize(from), v3.unitZ());
  const { spin } = s.system.body('earth');
  const poses = Array.from({ length: Math.round(seconds * 120) }, (_, i): Pose => {
    const { r, q } = island.member('barge')!.vessel;
    // As the sea sees her, which turns with the Earth.
    const back = quat.fromRotVec(v3.scale(spin, -i / 120));
    const pose = { p: v3.add(quat.rotate(upright, v3.sub(quat.rotate(back, r), from)), { x: 0, y: 0, z: 8 }), q: quat.normalize(quat.mul(upright, quat.mul(back, q))) };
    island.step();
    return pose;
  });
  return (t) => {
    const at = Math.min(poses.length - 1.001, Math.max(0, (t + 0.1) * 120));
    const [a, b] = [poses[Math.floor(at)]!, poses[Math.floor(at) + 1]!];
    return { p: v3.lerp(a.p, b.p, at % 1), q: quat.normalize(quat.slerp(a.q, b.q, at % 1)) };
  };
}

describe('on a deck in a sea', () => {
  it('a recorded barge in the swell: the eye goes with the deck without a tremble, standing, walking and turning round, and the horizon stays nearly level', () => {
    const at = recorded(32);
    const v = new Voyage(s.defs, [ship(at, { boxes: [box([0, 0, 0.5], [6, 20, 2])] })], somebody(part('ship'), { x: 2, y: -10, z: 2.5 }));
    const eyes = by(createWalkRig({ defs: s.defs }));
    v.film(eyes, 1);
    const standing = v.film(eyes, 10);
    const walking = v.film(eyes, 10, (_t, me) => towards(me, AHEAD));
    const turning = v.film(eyes, 8, (t) => ({ turn: Math.round(t * 6000) & 65535 }));
    const rolls = standing.map(({ t }) => Math.abs(roll(at(t).q)));
    expect(most(rolls)).toBeGreaterThan(1);
    for (const film of [standing, walking.slice(30), turning.slice(30)]) {
      expect(jolt(film, at)).toBeLessThan(0.002);
      expect(jolt(film)).toBeLessThan(0.004);
      expect(swing(film)).toBeLessThan(0.05);
    }
    expect(most(cant(standing))).toBeLessThan(0.35 * most(rolls));
  });

  for (const [share, name] of [[0, 'none of it'], [0.3, 'three tenths'], [1, 'all of it']] as const) {
    it(`a ship that rolls nine degrees in a turn at 14 m/s: the picture takes ${name}, as the player has it`, () => {
      const at = inASea({ ...heavy, speed: 14, turning: 0.03 });
      const v = new Voyage(s.defs, [ship(at)], somebody(part('ship'), { x: 3, y: 0, z: 0 }));
      const eyes = by(createWalkRig({ defs: s.defs, deckShare: () => share }));
      v.film(eyes, 1);
      for (const film of [v.film(eyes, 10), v.film(eyes, 12, (_t, me) => towards(me, AHEAD)).slice(30)]) {
        expect(jolt(film, at)).toBeLessThan(0.003);
        expect(swing(film)).toBeLessThan(0.05);
        // They look along the ship: her roll is the roll of the picture.
        const off = film.map(({ t }, i) => cant(film)[i]! - share * roll(at(t).q));
        expect(most(off)).toBeLessThan(share === 0 ? 0.001 : 0.15);
      }
    });
  }

  it('looks the same on a fast screen and on a slow one', () => {
    const at = inASea({ ...heavy, speed: 8 });
    const end = (fps: number): Shot => {
      const v = new Voyage(s.defs, [ship(at)], somebody(part('ship'), { x: 3, y: 0, z: 0 }));
      return v.film(by(createWalkRig({ defs: s.defs })), 5, (_t, me) => towards(me, AHEAD), fps).at(-1)!;
    };
    const [fast, slow] = [end(144), end(30)];
    expect(v3.dist(fast.c.positionRoot, slow.c.positionRoot)).toBeLessThan(0.01);
    expect(quat.angleBetween(fast.c.qViewToRoot, slow.c.qViewToRoot) / DEG).toBeLessThan(0.1);
  });
});

describe('on the ground', () => {
  const stairs: Thing = { id: 'stairs', at: () => ({ p: v3.zero(), q: quat.identity() }), boxes: Array.from({ length: 12 }, (_, i) => box([0, 2 + 0.28 * i + 3, 0.09 * (i + 1)], [2, 3, 0.09 * (i + 1)])) };

  it('stairs are a rise and not a row of knocks, up and down, and the eye comes up as far as the feet', () => {
    const v = new Voyage(s.defs, [stairs], somebody(GROUND, { x: 0, y: 0, z: 0 }));
    const eyes = by(createWalkRig({ defs: s.defs }));
    v.film(eyes, 0.5);
    const bottom = v.film(eyes, 0.1).at(-1)!.c.positionRoot;
    const up = v.film(eyes, 6, (_t, me) => towards(me, me.frame.kind === 'part' ? AHEAD : v3.unitY()));
    expect(v.me.p.z).toBeGreaterThan(2);
    const rest = v.film(eyes, 1).at(-1)!.c.positionRoot;
    expect(rest.z - bottom.z).toBeCloseTo(12 * 0.18, 3);
    // (A stair in one step of the simulation is 90 mm a picture.)
    expect(jolt(up)).toBeLessThan(0.008);
    const down = v.film(eyes, 6, (_t, me) => towards(me, { x: 0, y: -1, z: 0 }));
    expect(jolt(down)).toBeLessThan(0.008);
  });

  it('who jumps comes down on their knees, and then stands as still as a picture', () => {
    const v = new Voyage(s.defs, [], somebody(GROUND, { x: 0, y: 0, z: 0 }));
    const eyes = by(createWalkRig({ defs: s.defs }));
    const before = v.film(eyes, 1).at(-1)!.c;
    const jump = v.film(eyes, 2, (t) => ({ jump: t < 1.1 }));
    const height = jump.map(({ c }) => c.positionRoot.z - before.positionRoot.z);
    expect(Math.max(...height)).toBeGreaterThan(0.3);
    expect(Math.min(...height)).toBeLessThan(-0.01);
    expect(Math.min(...height)).toBeGreaterThan(-0.3);
    v.film(eyes, 1);
    const [a, b] = v.film(eyes, 0.1);
    expect(b!.c).toEqual(a!.c);
    expect(b!.c.positionRoot).toEqual(before.positionRoot);
  });

  it('the head of the drawn body nods with a walk, and the eyes take the share of it the player has chosen', () => {
    const v = new Voyage(s.defs, [], somebody(GROUND, { x: 0, y: 0, z: 0 }));
    const sn = v.picture(0);
    const head = { x: 0.1, y: 0.02, z: -0.05 };
    const eyeOf = (share?: number): Vec3 => createWalkRig({ defs: s.defs, head: () => head, ...(share === undefined ? {} : { headShare: () => share }) }).update(sn, IDLE, 1 / 60).positionRoot;
    const still = eyeOf(0);
    expect(v3.dist(eyeOf(1), still)).toBeCloseTo(v3.len(head), 6);
    expect(eyeOf(1).z - still.z).toBeCloseTo(head.z, 6);
    expect(v3.dist(eyeOf(), still)).toBeCloseTo(0.3 * v3.len(head), 6);
  });
});

describe('from the quay on board', () => {
  const quay: Thing = { id: 'quay', at: () => ({ p: v3.zero(), q: quat.identity() }), boxes: [box([-6, 0, 3], [6, 400, 3])] };

  /** Films somebody who walks from one to the other; `changed`: the picture in which they are on the other for the first time. */
  function crossing(at: Thing['at'], from: 'quay' | 'ship'): { film: Shot[]; changed: number } {
    const start = from === 'quay' ? somebody(part('quay'), { x: -1.5, y: 0, z: 6 }) : somebody(part('ship'), { x: -9, y: 0, z: 0 });
    const v = new Voyage(s.defs, [quay, ship(at)], start);
    const eyes = by(createWalkRig({ defs: s.defs }));
    v.film(eyes, 0.5);
    const way = (x: number): Vec3 => ({ x, y: 0, z: 0 });
    const film = v.film(eyes, 4, (_t, me) => towards(me, way(from === 'quay' ? 1 : -1)));
    const other = from === 'quay' ? 'ship' : 'quay';
    const changed = film.findIndex(({ s: sn }) => sn.viewer!.frame.kind === 'part' && sn.viewer!.frame.craft === other);
    expect(changed).toBeGreaterThan(5);
    return { film, changed };
  }

  /** She lies close to the quay, which ends at x = 0, her deck a hand lower than it. */
  const alongside = (o: Parameters<typeof inASea>[0]): Thing['at'] => {
    const moves = inASea({ height: 5.95, ...o });
    return (t) => {
      const { p, q } = moves(t);
      return { p: { ...p, x: p.x + 10.05 }, q };
    };
  };

  it('no jump when she steps from the pier onto a ship that rolls, nor back', () => {
    const at = alongside({ roll: 1.5 * DEG, pitch: 0.5 * DEG });
    for (const from of ['quay', 'ship'] as const) {
      const { film, changed } = crossing(at, from);
      expect(jolt(film.slice(changed - 3, changed + 9))).toBeLessThan(0.008);
      expect(jolt(film)).toBeLessThan(0.008);
      expect(swing(film)).toBeLessThan(0.05);
    }
  });

  it('a ship that lies over sets her up another way: the eye gets there and the horizon tilts by and by', () => {
    for (const [lean, knock] of [[4, 0.01], [9, 0.015]] as const) {
      const listing = (): Pose => ({ p: { x: 10.05, y: 0, z: 5.95 - 10 * Math.sin(lean * DEG) }, q: quat.fromAxisAngle(v3.unitY(), lean * DEG) });
      const { film, changed } = crossing(listing, 'quay');
      expect(jolt(film)).toBeLessThan(knock);
      const sees = cant(film);
      const before = sees[changed - 1]!;
      expect(Math.abs(before)).toBeLessThan(0.001);
      expect(Math.abs(sees[changed + 60]!)).toBeCloseTo(0.3 * lean, 1);
      expect(most(sees.slice(changed, changed + 45).map((x, i, all) => x - (i === 0 ? before : all[i - 1]!)))).toBeLessThan(0.05 * lean);
    }
  });

  it('onto a ferry that passes at 14 m/s: the view does not turn, and the eye keeps the way it had', () => {
    const { film } = crossing(alongside({ speed: 14 }), 'quay');
    expect(jolt(film)).toBeLessThan(0.008);
    expect(swing(film)).toBeLessThan(0.05);
  });
});

describe('away from the ground', () => {
  it('in an aircraft that banks the cabin is upright and the horizon leans', () => {
    const banks = (): Pose => ({ p: { x: 0, y: 0, z: 3000 }, q: quat.fromAxisAngle(v3.unitY(), 20 * DEG) });
    const v = new Voyage(s.defs, [ship(banks, { vessel: { situation: 'flying' } })], somebody(part('ship'), { x: 0, y: 0, z: 0 }));
    const film = v.film(by(createWalkRig({ defs: s.defs })), 1);
    expect(most(cant(film).map((x) => Math.abs(x) - 20))).toBeLessThan(0.01);
  });

  it('who floats looks as their body lies, and comes upright by and by where there is weight again', () => {
    const v = new Voyage(s.defs, [ship(inASea({ height: 6 }))], somebody(part('ship'), { x: 0, y: 0, z: 0 }));
    const rig = createWalkRig({ defs: s.defs });
    const tilted = quat.fromAxisAngle(v3.unitY(), 50 * DEG);
    const looks = (mode: 'float' | 'stand', dt: number): ReturnType<typeof rig.update> => {
      const sn = v.picture(0);
      const { eye, eyeRoot, person } = sn.viewer!;
      const lies = mode === 'float' ? { eye: { ...eye, q: quat.mul(tilted, eye.q) }, eyeRoot: { ...eyeRoot, q: quat.mul(tilted, eyeRoot.q) } } : {};
      return rig.update({ ...sn, viewer: { ...sn.viewer!, ...lies, person: { ...person!, mode } } }, IDLE, dt);
    };
    const roll = (c: ReturnType<typeof looks>): number => Math.asin(quat.rotate(c.qViewToRoot, v3.unitX()).z) / DEG;
    for (let i = 0; i < 5; i++) expect(Math.abs(roll(looks('float', 1 / 60)))).toBeCloseTo(50, 6);
    const back = Array.from({ length: 60 }, () => Math.abs(roll(looks('stand', 1 / 60))));
    expect(back[0]).toBeGreaterThan(45);
    expect(most(back.slice(1).map((x, i) => x - back[i]!))).toBeLessThan(5);
    expect(back.at(-1)).toBeLessThan(0.01);
  });
});

describe('over the shoulder', () => {
  const start = (thing?: Thing): Voyage => new Voyage(s.defs, thing ? [thing] : [], somebody(thing ? part(thing.id) : GROUND, { x: 0, y: 0, z: 0 }));
  const behind = ({ s: sn, c }: Shot): number => v3.dist(sn.viewer!.eyeRoot.p, c.positionRoot);

  it('stands behind and a little to the right, looks where they look, and the wheel brings it nearer', () => {
    const v = start();
    const rig = createFollowRig({ defs: s.defs });
    const shot = v.film(by(rig), 0.5).at(-1)!;
    const off = quat.rotateInv(shot.c.qViewToRoot, v3.sub(shot.c.positionRoot, shot.s.viewer!.eyeRoot.p));
    expect(off.z).toBeCloseTo(2.6, 3);
    expect(off.x).toBeCloseTo(0.35, 3);
    expect(quat.angleBetween(shot.c.qViewToRoot, shot.s.viewer!.eyeRoot.q)).toBeLessThan(1e-6);
    rig.update(shot.s, { ...IDLE, zoom: 0.01 }, 0);
    expect(behind(v.film(by(rig), 2).at(-1)!)).toBeLessThan(1.2);
  });

  it('comes in at once where a wall is behind them, and goes back out without a jump', () => {
    const v = start();
    let wall = 1;
    const eyes = by(createFollowRig({ defs: s.defs, clear: () => wall }));
    const far = behind(v.film(eyes, 0.5).at(-1)!);
    wall = 0.25;
    expect(behind(v.film(eyes, 1 / 60)[0]!)).toBeCloseTo(0.25 * far, 3);
    wall = 1;
    const out = v.film(eyes, 2).map(behind);
    expect(out.at(-1)).toBeCloseTo(far, 2);
    expect(most(out.map((x, i) => x - (i === 0 ? 0.25 * far : out[i - 1]!)))).toBeLessThan(0.15);
  });

  it('stands nearer in a room, and says that it is inside', () => {
    const cabin = ship(inASea(heavy), { zone: () => 'mess' });
    const film = start(cabin).film(by(createFollowRig({ defs: s.defs })), 1);
    expect(behind(film.at(-1)!)).toBeLessThan(1.7);
    expect(film.at(-1)!.c).toMatchObject({ kind: 'interior', insideVesselId: 'ship' });
  });

  it('is steady on a deck in a sea', () => {
    const at = inASea({ ...heavy, speed: 14, turning: 0.03 });
    const v = start(ship(at));
    const eyes = by(createFollowRig({ defs: s.defs }));
    v.film(eyes, 1);
    const film = v.film(eyes, 12);
    expect(jolt(film, at)).toBeLessThan(0.004);
    expect(swing(film)).toBeLessThan(0.05);
  });
});

describe('from one view to another', () => {
  const all = (): CameraRig[] => [createChaseRig({ defs: s.defs }), createMapRig({ defs: s.defs }), createWalkRig({ defs: s.defs }), createFollowRig({ defs: s.defs })];

  it('C goes from the eyes to the shoulder and back on a ship at 14 m/s, straight and with her', () => {
    const at = inASea({ ...heavy, speed: 14 });
    const v = new Voyage(s.defs, [ship(at)], somebody(part('ship'), { x: 3, y: 0, z: 0 }));
    const views = createViewManager(all(), { defs: s.defs });
    let press = false;
    const eyes = through(views, (sn) => {
      views.offer(['walk', 'follow'], sn);
      const key = press ? 'cycleCamera' : null;
      press = false;
      return key;
    });
    v.film(eyes, 1);
    expect(views.mode).toBe('walk');
    for (const next of ['follow', 'walk']) {
      press = true;
      const film = v.film(eyes, 1);
      expect(views.mode).toBe(next);
      expect(jolt(film, at)).toBeLessThan(0.03);
      expect(most(film.map(({ s: sn, c }) => v3.dist(sn.viewer!.eyeRoot.p, c.positionRoot)))).toBeLessThan(2.8);
    }
  });

  it('on a lift that goes up in a ship the view goes over the shoulder and back with the lift, not with the ship', () => {
    const lift: Thing = { id: 'lift', at: (t) => ({ p: { x: 0, y: 0, z: 6 + 2.5 * t }, q: quat.identity() }), boxes: [box([0, 0, -0.1], [3, 3, 0.1])] };
    const v = new Voyage(s.defs, [ship(() => ({ p: { x: 0, y: 0, z: 6 }, q: quat.identity() })), lift], somebody(part('lift'), v3.zero()));
    const views = createViewManager(all(), { defs: s.defs });
    let press = false;
    const eyes = through(views, (sn) => {
      views.offer(['walk', 'follow'], sn);
      const key = press ? 'cycleCamera' : null;
      press = false;
      return key;
    });
    // The lift is a piece of the ship that moves by itself.
    const aboard: typeof eyes = (sn, dt) => eyes({ ...sn, viewer: { ...sn.viewer!, frame: { kind: 'part', craft: 'ship', part: 'hull', joint: 'lift' } } }, dt);
    v.film(aboard, 0.5);
    for (const next of ['follow', 'walk']) {
      press = true;
      const film = v.film(aboard, 1);
      expect(views.mode).toBe(next);
      // Over the shoulder the camera is 8 cm lower than the eyes.
      expect(most(film.map(({ s: sn, c }) => c.positionRoot.z - sn.viewer!.eyeRoot.p.z))).toBeLessThan(0.1);
    }
  });

  it('M opens the map from somebody on foot and brings them back, in one move each way', () => {
    const v = new Voyage(s.defs, [], somebody(GROUND, { x: 0, y: 0, z: 0 }));
    const views = createViewManager(all(), { defs: s.defs });
    let press = false;
    const eyes = through(views, (sn) => {
      views.offer(['walk', 'follow'], sn);
      const key = press ? 'toggleMap' : null;
      press = false;
      return key;
    });
    v.film(eyes, 0.5);
    /** Of the distance to where they stand, from picture to picture: how many times it grows or shrinks. */
    const leaps = (film: Shot[]): number => most(film.slice(1).map(({ c, s: sn }, i) => Math.log((1 + v3.dist(c.positionRoot, sn.viewer!.eyeRoot.p)) / (1 + v3.dist(film[i]!.c.positionRoot, film[i]!.s.viewer!.eyeRoot.p)))));
    press = true;
    const out = v.film(eyes, 1);
    expect(views.camera!.kind).toBe('map');
    press = true;
    const back = v.film(eyes, 1);
    expect(views.camera!.mode).toBe('walk');
    for (const film of [out, back]) expect(leaps(film)).toBeLessThan(2);
  });
});

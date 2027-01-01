/** People as a phone draws them: where every piece of them goes, by whose light, and what they cost. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Pose } from '@/core/contracts/frames';
import type { ModelHandle } from '@/render/core/mesh/meshSystem';
import type { PersonSnapshot, StandingSnapshot } from '@/core/contracts/viewer';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { LiteBatch, type LiteLook } from '@/render/lite/meshes';
import { BODY } from '@/render/shared/human';
import { aboard, compose, DECK, facing, FLOOR, lookFrom, PEOPLE_SCENES, rounds, seated, somebody, suitsOf, throughOwnEyes } from './litePeople';
import { sceneOf, type Scene } from './liteScenes';
import { D, defs, GROUND, MOST_DRAWS, MOST_TRIANGLES, PLAIN, stage, type Stage } from './liteStage';

const UP = v3.unitZ();

/** What the last frame was given of people, in the axes of its eye. */
interface Item {
  name: string;
  rows: Float64Array;
  look: LiteLook;
}
let items: Item[] = [];
const seen = (piece = ''): Item[] => items.filter((d) => !d.look.casterOnly && d.name.includes(`.${piece}`));
const at = ({ rows: m }: Item, x = 0, y = 0, z = 0): Vec3 => v3.new(m[0]! * x + m[1]! * y + m[2]! * z + m[3]!, m[4]! * x + m[5]! * y + m[6]! * z + m[7]!, m[8]! * x + m[9]! * y + m[10]! * z + m[11]!);
/** Heels and balls of the feet in the axes of a thing. */
const solesIn = ({ p, q }: Pose, eye: Vec3): Vec3[] => seen('boot').flatMap((d) => [-BODY.heel, BODY.ball].map((x) => quat.rotateInv(q, v3.sub(v3.add(at(d, x, 0, -BODY.ankle), eye), p))));

/** The ground that is true where somebody stands, against the datum, m: null, and nobody asks. */
let truth: number | null = null;
/** No look of a craft comes before this. */
let yard = Promise.resolve();
let s: Stage;

describe.skipIf(!D)('people on a phone', () => {
  beforeAll(async () => {
    const { addRows, begin } = LiteBatch.prototype;
    vi.spyOn(LiteBatch.prototype, 'begin').mockImplementation(function (this: LiteBatch, frame) {
      if (this.label === 'people') items = [];
      begin.call(this, frame);
    });
    vi.spyOn(LiteBatch.prototype, 'addRows').mockImplementation(function (this: LiteBatch, model: ModelHandle, rows, before, scale, look) {
      if (this.label === 'people') items.push({ name: model.name, rows: rows.slice(), look: { ...look } });
      addRows.call(this, model, rows, before, scale, look);
    });
    s = await stage(PLAIN, { ask: () => yard.then(() => null) }, () => truth);
  }, 60_000);
  beforeEach(() => void (truth = null));
  afterAll(() => {
    expect(s.errors.map((e) => e.split('\n')[0])).toEqual([]);
    expect(s.said()).toEqual([]);
    vi.restoreAllMocks();
  });

  /** Frames until nothing is on its way and everybody is dressed. */
  const settle = async (scene: Scene, people = scene.snapshot.people!.length): Promise<void> => {
    await s.settle(scene);
    for (let i = 0; i < 400 && s.craft.vessels.stats.people < people; i++) {
      await s.frame(scene);
      await new Promise((done) => setTimeout(done, 1));
    }
    // (Whoever comes slowly is there.)
    for (let i = 0; i < 30; i++) await s.frame(scene);
    expect(s.craft.vessels.stats.people).toBe(people);
  };

  it('the foot somebody stands on stays where it is on a deck that sails, turns and rolls', async () => {
    const scene = sceneOf(defs, 'deck', () => GROUND);
    const [boat] = scene.snapshot.standing!;
    const shot = (t: number): { scene: Scene; pose: Pose } => {
      const roll = quat.fromAxisAngle(v3.unitY(), 0.17 * Math.sin(t)), turn = quat.fromAxisAngle(UP, 0.1 * t);
      const pose = { p: v3.add(boat!.poseRoot.p, quat.rotate(boat!.poseRoot.q, v3.new(1, 8 * t, 0.5 * Math.sin(1.3 * t)))), q: quat.mul(quat.mul(boat!.poseRoot.q, turn), roll) };
      const now = { ...boat!, poseRoot: pose };
      const there = { ...scene, snapshot: { ...scene.snapshot, ut: scene.snapshot.ut + t, standing: [now] } };
      return { scene: lookFrom(there, now, [5, -16, 5], [0, -10.5, 3], [rounds('ann', now, t)]), pose };
    };
    await settle(shot(0).scene);
    /** Where each heel and ball came down that is on the deck now, and how many frames ago. */
    const down: ({ at: Vec3; frames: number } | null)[] = [null, null, null, null];
    let slid = 0, steps = 0;
    for (let i = 0; i < 8 * 60; i++) {
      const { scene: now, pose } = shot(i / 60);
      await s.frame(now, 1 / 60);
      // (The first steps are those of somebody who sets off.)
      if (i < 60) continue;
      const soles = solesIn(pose, now.camera.positionRoot);
      expect(soles).toHaveLength(4);
      const lowest = Math.min(...soles.map((p) => p.z)) - DECK;
      expect(lowest, 'through the deck').toBeGreaterThan(-0.005);
      expect(lowest, 'over the deck').toBeLessThan(0.02);
      soles.forEach((p, k) => {
        const on = p.z - DECK < 0.005;
        if (on && down[k]) slid = Math.max(slid, v3.dist(p, down[k].at));
        if (!on && down[k] && down[k].frames > 5) steps++;
        down[k] = on ? { at: down[k]?.at ?? p, frames: (down[k]?.frames ?? 0) + 1 } : null;
      });
    }
    expect(slid).toBeLessThan(0.02);
    expect(steps).toBeGreaterThan(15);
  }, 60_000);

  it('whoever stands, walks, sits and floats is seen where they are', async () => {
    /** The crown's height over their soles or hips, once nobody's limbs are anywhere else. */
    const heightOf = ({ poseRoot }: PersonSnapshot, { camera }: Scene): number => {
      for (const piece of ['head', 'chest', 'hips', 'boot', 'hand']) expect(seen(piece).length, piece).toBeGreaterThan(0);
      const own = (d: Item, z = 0): Vec3 => quat.rotateInv(poseRoot.q, v3.sub(v3.add(at(d, 0, 0, z), camera.positionRoot), poseRoot.p));
      for (const d of seen()) expect(v3.len(own(d)), d.name).toBeLessThan(1.75);
      return own(seen('head')[0]!, BODY.head).z;
    };
    /** How far apart their feet get in a while, along the way they look. */
    const strideOf = async (person: PersonSnapshot, speed: number, scene: Scene): Promise<number> => {
      let most = 0;
      for (let i = 0; i < 60; i++) {
        const poseRoot = compose(person.poseRoot, { p: v3.new((speed * i) / 30, 0, 0), q: quat.identity() });
        await s.frame({ ...scene, snapshot: { ...scene.snapshot, ut: scene.snapshot.ut + i / 30, people: [{ ...person, poseRoot }] } });
        const [a, b] = seen('boot').map((d) => quat.rotateInv(poseRoot.q, at(d)).x);
        most = Math.max(most, Math.abs(a! - b!));
      }
      return most;
    };

    const deck = sceneOf(defs, 'deck', () => GROUND);
    const [boat] = deck.snapshot.standing!;
    for (const speed of [0, 1.4]) {
      const ann = aboard('ann', boat!, 'hull', [0, -12, DECK], [0, 1, 0], { velocity: v3.new(0, speed, 0) });
      const scene = lookFrom(deck, boat!, [4, -13, 4.5], [0, -10, 3.2], [ann]);
      await settle(scene);
      const height = heightOf(ann, scene), stride = await strideOf(ann, speed, scene);
      expect(height).toBeGreaterThan(1.55);
      expect(height).toBeLessThan(1.85);
      if (speed === 0) expect(stride).toBeLessThan(0.2);
      else expect(stride).toBeGreaterThan(0.4);
    }

    const town = sceneOf(defs, 'window', () => GROUND);
    const mess = town.snapshot.standing!.find((x) => x.craft === '2-2')!;
    const bob = seated(defs, 'bob', mess, 1);
    const inside = lookFrom(town, mess, [1.4, 1, 0.5], [-1.42, -0.5, -0.3], [bob]);
    await settle(inside);
    const sits = heightOf(bob, inside);
    expect(sits).toBeGreaterThan(0.6);
    expect(sits).toBeLessThan(0.95);

    const orbit = sceneOf(defs, 'orbit');
    const { camera, snapshot } = orbit;
    const ahead = quat.rotate(camera.qViewToRoot, v3.new(0.1, -0.1, -1)), over = quat.rotate(camera.qViewToRoot, v3.new(0.8, 0.5, 0.3));
    const pose = { p: v3.addScaled(camera.positionRoot, ahead, 5), q: facing(ahead, over) };
    const cat = somebody('cat', { mode: 'float', frame: { kind: 'orbit', body: snapshot.vessels[0]!.bodyId }, poseRoot: pose, q: pose.q, felt: v3.zero(), suit: suitsOf(defs)[0]!, helmet: true });
    const adrift = { ...orbit, snapshot: { ...snapshot, people: [cat] } };
    await settle(adrift);
    const floats = heightOf(cat, adrift);
    expect(floats).toBeGreaterThan(0.6);
    expect(floats).toBeLessThan(0.95);
  }, 60_000);

  it('whoever is in a house has the light of the room they are in, all the way to the next one; behind a shut door nobody sees them', async () => {
    const town = sceneOf(defs, 'doors', () => GROUND);
    const [first, second] = ['1-0', '1-1'].map((id) => town.snapshot.standing!.find((x) => x.craft === id)!) as [StandingSnapshot, StandingSnapshot];
    const nodeIn = (scene: Scene): Scene => ({ ...scene, snapshot: { ...scene.snapshot, people: [aboard('ann', second, second.parts[0]!.instanceId, [0, 0, FLOOR], [0, -1, 0])] } });
    await settle(nodeIn(town));
    const rows = new Set<number>();
    for (let y = -1; y < 8; y += 0.05) {
      const ann = aboard('ann', first, first.parts[0]!.instanceId, [0, y, FLOOR], [0, 1, 0]);
      await s.frame({ ...town, snapshot: { ...town.snapshot, people: [ann] } });
      const [row, ...others] = new Set(seen().map((d) => d.look.room ?? 0));
      expect(others).toEqual([]);
      expect(row, `${y.toFixed(2)} m along`).toBeGreaterThan(0);
      rows.add(row!);
    }
    // Two rooms and what is between them.
    expect(rows.size).toBeGreaterThan(2);

    const outside = lookFrom(town, first, [12, 0, 1], [8, 0, -1], [aboard('ann', first, first.parts[0]!.instanceId, [6, 0, -2.7], [1, 0, 0], { frame: { kind: 'body', body: first.body! } })]);
    await settle(outside);
    expect(new Set(seen().map((d) => d.look.room))).toEqual(new Set([0]));

    await settle(nodeIn(sceneOf(defs, 'doors', () => GROUND, { shut: true })), 0);
    expect(seen()).toEqual([]);
  }, 60_000);

  it('whoever gets into a bunk or a seat has the light of the room all the way', async () => {
    const town = sceneOf(defs, 'window', () => GROUND);
    for (const thing of town.snapshot.standing!.filter(({ craft }) => craft.startsWith('2-'))) {
      const [hull] = thing.parts;
      const shot = (at: Vec3, look: Vec3): Scene => {
        const ann = aboard('ann', thing, hull!.instanceId, v3.toTuple(at), v3.toTuple(look), { mode: 'path' });
        return lookFrom(town, thing, [0, -0.6, 0.5], [at.x, at.y + 0.01, at.z], [ann]);
      };
      for (const seat of defs.parts[hull!.def]!.form!.stations) {
        const points = seat.paths[0]!.points.map(v3.fromTuple), ahead = v3.fromTuple(seat.look);
        await settle(shot(points[0]!, ahead));
        for (let i = 1; i < points.length; i++) {
          for (let t = 0; t <= 1; t += 0.1) {
            await s.frame(shot(v3.lerp(points[i - 1]!, points[i]!, t), ahead));
            for (const { look } of seen()) expect(look.room, `${seat.id} of ${hull!.def}, ${t.toFixed(1)} on from point ${i}`).toBeGreaterThan(0);
          }
        }
      }
    }
  }, 60_000);

  it('one’s own head is not before one’s own eyes, one’s hands and boots are', async () => {
    const deck = sceneOf(defs, 'deck', () => GROUND);
    const [boat] = deck.snapshot.standing!;
    const ann = aboard('ann', boat!, 'hull', [0, -10, DECK], [0, 1, 0], { own: true, pitch: -1.2 });
    await settle(throughOwnEyes(deck, [ann]));
    expect(seen('head')).toEqual([]);
    expect(seen('boot')).toHaveLength(2);
    expect(seen('hand')).toHaveLength(2);
    await settle(lookFrom(deck, boat!, [3, -13, 4.5], [0, -10, 3.2], [ann], 'chase'));
    expect(seen('head').length).toBeGreaterThan(0);
  }, 60_000);

  it('feet are on the ground as it is drawn, and on what lies over it where that is', async () => {
    const moon = sceneOf(defs, 'moon', () => GROUND);
    const { snapshot, camera } = moon;
    const id = snapshot.vessels[0]!.bodyId, body = snapshot.bodies.find((b) => b.id === id)!;
    const ahead = quat.rotate(camera.qViewToRoot, v3.new(0, 0, -1));
    const up = v3.normalize(v3.sub(v3.addScaled(camera.positionRoot, ahead, 6), body.rRoot)), dir = quat.rotateInv(body.qFixedToRoot, up);
    const { radius } = defs.bodies[id]!;
    const spot = { poseRoot: { p: v3.addScaled(body.rRoot, up, radius + GROUND), q: facing(ahead, up) } };
    await settle(lookFrom(moon, spot, [-4, 0, 2], [0, 0, 1], []));
    let drawn = NaN;
    for (let h = GROUND - 12; h < GROUND + 12; h += 0.05) {
      const lift = s.r.liftAt(id, dir, h);
      if (Math.abs(lift) < 0.06) drawn = h + lift;
    }
    expect(drawn).toBeGreaterThan(GROUND - 12);
    /** Where the soles and the crown of somebody are who is told to stand so high. */
    const ends = async (height: number): Promise<[number, number]> => {
      // (Each time somebody else: nobody is carried up there.)
      const ann = somebody(`on foot at ${height}`, { frame: { kind: 'body', body: id }, poseRoot: { p: v3.addScaled(body.rRoot, up, radius + height), q: facing(ahead, up) } });
      const scene = lookFrom(moon, spot, [-4, 0, 2], [0, 0, 1], [ann]);
      await settle(scene);
      const over = (p: Vec3): number => v3.dist(v3.add(p, scene.camera.positionRoot), body.rRoot) - radius;
      return [Math.min(...seen('boot').flatMap((d) => [-BODY.heel, BODY.ball].map((x) => over(at(d, x, 0, -BODY.ankle))))), over(at(seen('head')[0]!, 0, 0, BODY.head))];
    };
    for (const off of [-0.06, 0.06]) {
      truth = drawn + off;
      const [soles, crown] = await ends(truth), [high, top] = await ends(truth + 0.5);
      expect(Math.abs(soles - drawn), `the ground is ${off} m from the drawn one`).toBeLessThan(0.01);
      expect(Math.abs(high - truth - 0.5), 'on a slab').toBeLessThan(0.01);
      // (Nobody has to bend a knee for it.)
      expect(Math.abs(crown - soles - (top - high))).toBeLessThan(0.02);
    }
  }, 60_000);

  it('whoever walks on open ground throws a shadow as the ship beside them does, also for somebody who looks out level', async () => {
    const scene = PEOPLE_SCENES['on-foot'].with(defs, sceneOf(defs, 'moon', () => GROUND), 0, () => GROUND);
    await settle(scene);
    s.most();
    await s.frame(scene);
    const cost = s.most();
    const shadows = items.filter((d) => d.look.casterOnly && d.name.includes('.chest'));
    for (const { id, poseRoot: { p } } of scene.snapshot.people!) expect(shadows.some((d) => v3.dist(v3.add(at(d), scene.camera.positionRoot), p) < 1.5), id).toBe(true);
    expect(cost.draws).toBeLessThan(MOST_DRAWS);
    expect(cost.triangles).toBeLessThan(MOST_TRIANGLES);
  }, 60_000);

  it('nobody is there before the ship they are on', async () => {
    const deck = sceneOf(defs, 'deck', () => GROUND);
    const [boat] = deck.snapshot.standing!;
    await settle(lookFrom(deck, boat!, [4, -13, 4.5], [0, -10, 3.2], [aboard('ann', boat!, 'hull', [0, -10, DECK], [0, 1, 0])]));
    const bridge = sceneOf(defs, 'bridge', () => GROUND);
    const [ship] = bridge.snapshot.standing!;
    const scene = lookFrom(bridge, ship!, [15, 12, 36], [29, -25, 32], [aboard('ann', ship!, ship!.parts[0]!.instanceId, [17, 7, 34], [0, 1, 0])]);
    const { stats } = s.craft.vessels;
    let launch = (): void => undefined;
    yard = new Promise((done) => (launch = done));
    for (let i = 0; i < 20; i++) {
      await s.frame(scene);
      expect(stats.things).toBe(0);
      expect(stats.people).toBe(0);
    }
    launch();
    await settle(scene);
    expect(stats.things).toBe(1);

    // From so far that a craft is drawn in one piece whoever is on it is there for good, and not until its near mesh is let go.
    const moon = sceneOf(defs, 'moon', () => GROUND);
    const [lander] = moon.snapshot.vessels;
    const on = { craft: lander!.crafts[0]!.id, parts: lander!.parts, poseRoot: { p: lander!.rRoot, q: lander!.q } };
    const bob = aboard('bob', on, lander!.parts[0]!.instanceId, [4, 0, 0], [1, 0, 0]);
    const off = lookFrom(moon, bob, [500, 0, 0], [0, 0, 0], [bob]);
    await settle(off);
    for (let i = 0; i < 300; i++) await s.frame(off);
    expect(stats.whole).toBe(1);
    expect(stats.people).toBe(1);
  }, 60_000);

  it('ten people on a deck are inside a frame’s cost, and where nobody is they cost nothing', async () => {
    const deck = sceneOf(defs, 'deck', () => GROUND);
    const [boat] = deck.snapshot.standing!;
    const costOf = async (people: PersonSnapshot[]): Promise<{ draws: number; triangles: number }> => {
      const scene = lookFrom(deck, boat!, [5, -17, 5.5], [0, -10, 3.2], people);
      await settle(scene);
      s.most();
      await s.frame(scene);
      return s.most();
    };
    const kinds = [null, ...suitsOf(defs)];
    const crowd = (n: number): PersonSnapshot[] => Array.from({ length: 10 }, (_, i) => aboard(`p${i}`, boat!, 'hull', [(i % 5) - 2, -12 + 2 * Math.floor(i / 5), DECK], [0, 1, 0], { suit: kinds[i % n]! }));
    const nobody = await costOf([]);
    const alike = await costOf(crowd(1)), mixed = await costOf(crowd(kinds.length));
    for (const cost of [alike, mixed]) {
      expect(cost.draws).toBeLessThan(MOST_DRAWS);
      expect(cost.triangles).toBeLessThan(MOST_TRIANGLES);
    }
    expect(alike.draws - nobody.draws).toBeLessThan(40);
    expect(seen('head').length).toBeGreaterThan(9);
    const { people: _, ...empty } = deck.snapshot;
    s.most();
    await s.frame({ ...lookFrom(deck, boat!, [5, -17, 5.5], [0, -10, 3.2], []), snapshot: empty });
    expect(s.most().draws).toBe(nobody.draws);
  }, 60_000);
});

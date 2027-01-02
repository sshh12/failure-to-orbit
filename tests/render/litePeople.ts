/** Who stands, walks, sits and floats in the pictures a phone is shown (liteScenes.ts). */
import type { DefLibrary } from '@/core/contracts/defs';
import type { Pose } from '@/core/contracts/frames';
import type { PersonSnapshot, StandingSnapshot, ViewerSnapshot } from '@/core/contracts/viewer';
import { quat } from '@/core/math/quat';
import { v3, type Vec3, type Vec3Tuple } from '@/core/math/vec3';
import type { Scene, SceneId, SceneState } from './liteScenes';

export type Three = readonly [x: number, y: number, z: number];
/** The open deck of the boat and the floor of a module in their axes, m. */
export const DECK = 2.3;
export const FLOOR = -1.05;
const EYES = 1.62;
const WALK = 1.4;

const vec = (p: Three): Vec3 => v3.fromTuple(p as Vec3Tuple);
export const compose = (a: Pose, b: Pose): Pose => ({ p: v3.add(a.p, quat.rotate(a.q, b.p)), q: quat.mul(a.q, b.q) });
/** The axes of somebody who looks along `ahead` with `up` over them. */
export const facing = (ahead: Vec3, up: Vec3 = v3.unitZ()): Pose['q'] => {
  const z = v3.normalize(up), x = v3.normalize(v3.reject(ahead, z));
  return quat.fromBasis(x, v3.cross(z, x), z);
};
export const somebody = (id: string, more: Partial<PersonSnapshot> & Pick<PersonSnapshot, 'frame' | 'poseRoot'>): PersonSnapshot => ({
  id, name: id, own: false, mode: 'stand', velocity: v3.zero(), look: {}, suit: null, helmet: false, heading: 0, pitch: 0, q: null, felt: v3.new(0, 0, 9.81), hold: null, station: null, lamp: false, tool: null, hurt: 0, ...more,
});
export const suitsOf = (defs: DefLibrary): string[] => Object.entries(defs.gear ?? {}).flatMap(([id, { kind }]) => (kind === 'suit' ? [id] : []));

/** Somebody on a part of a thing: soles (hips in a seat) and the way they look in the axes of the part. */
export function aboard(id: string, { craft, parts, poseRoot }: Pick<StandingSnapshot, 'craft' | 'parts' | 'poseRoot'>, part: string, p: Three, ahead: Three, more: Partial<PersonSnapshot> = {}): PersonSnapshot {
  const on = parts.find((x) => x.instanceId === part)!;
  const place = compose(compose(poseRoot, { p: on.localPos, q: on.localRot }), { p: vec(p), q: facing(vec(ahead)) });
  return somebody(id, { frame: { kind: 'part', craft, part }, poseRoot: place, ...more });
}

/** Somebody in a seat of its first part. */
export function seated(defs: DefLibrary, id: string, on: StandingSnapshot, nth: number, more: Partial<PersonSnapshot> = {}): PersonSnapshot {
  const part = on.parts[0]!, key = { craft: on.craft, part: part.instanceId };
  const seat = defs.parts[part.def]!.form!.stations[nth]!;
  return aboard(id, on, part.instanceId, seat.at, seat.look, { mode: 'station', hold: { key, item: seat.id, s: 0 }, station: { key, station: seat.id }, ...more });
}

/** Somebody who goes round and round on the open deck of the boat, `t` seconds after they were at `from` rad of their way. */
export function rounds(id: string, boat: StandingSnapshot, t: number, from = 0, radius = 1.4): PersonSnapshot {
  const a = from + (WALK / radius) * t, [c, d] = [Math.cos(a), Math.sin(a)];
  return aboard(id, boat, 'hull', [radius * c, -10.5 + radius * d, DECK], [-d, c, 0], { velocity: v3.new(-WALK * d, WALK * c, 0) });
}

/** The scene from another place, in the axes of a thing of it. */
export function lookFrom(scene: Scene, { poseRoot }: { poseRoot: Pose }, eye: Three, to: Three, people: readonly PersonSnapshot[], mode = scene.camera.mode): Scene {
  const [a, b] = [eye, to].map((p) => compose(poseRoot, { p: vec(p), q: quat.identity() }).p) as [Vec3, Vec3];
  const back = v3.normalize(v3.sub(a, b)), right = v3.normalize(v3.cross(quat.rotate(poseRoot.q, v3.unitZ()), back));
  return { snapshot: { ...scene.snapshot, people }, camera: { ...scene.camera, mode, positionRoot: a, qViewToRoot: quat.fromBasis(right, v3.cross(back, right), back) } };
}

/** What the first of `people` sees of themselves who looks down at their feet. */
export function throughOwnEyes(scene: Scene, people: readonly [PersonSnapshot, ...PersonSnapshot[]]): Scene {
  const [own] = people;
  const seen = lookFrom(scene, own, [0.1, 0, EYES], [0.7, 0, 0], people, 'eyes');
  const eye = { p: seen.camera.positionRoot, q: seen.camera.qViewToRoot };
  const viewer: ViewerSnapshot = { mode: 'ride', frame: own.frame, eye, eyeRoot: eye, personId: own.id, station: null, offers: [], person: null, next: null };
  return { ...seen, snapshot: { ...seen.snapshot, viewer } };
}

/** Two who float beside the craft in orbit, each another way up. */
function adrift(defs: DefLibrary, scene: Scene): Scene {
  const { snapshot, camera } = scene;
  const inView = (p: Three): Vec3 => quat.rotate(camera.qViewToRoot, vec(p));
  const suits = suitsOf(defs);
  const people = ([[[-0.9, 0.1, -4.5], [0.4, 0, 1], [0.3, 1, 0]], [[1.1, -0.2, -5.5], [-0.6, 0.2, 1], [-0.8, 0.5, 0.2]]] as const).map(([at, ahead, up], i) => {
    const poseRoot = { p: v3.add(camera.positionRoot, inView(at)), q: facing(inView(ahead), inView(up)) };
    return somebody(`adrift-${i}`, { mode: 'float', frame: { kind: 'orbit', body: snapshot.vessels[0]!.bodyId }, poseRoot, q: poseRoot.q, felt: v3.zero(), suit: suits[i % suits.length]!, helmet: true });
  });
  return { snapshot: { ...snapshot, people }, camera };
}

/** One stands and one walks before the lander, on the ground. `groundAt`: how high it is there over the datum, m. */
function onFoot(defs: DefLibrary, scene: Scene, t: number, groundAt: (bodyId: string, dir: Vec3) => number): Scene {
  const { snapshot, camera } = scene;
  const ship = snapshot.vessels[0]!, body = snapshot.bodies.find((b) => b.id === ship.bodyId)!;
  const up = v3.normalize(v3.sub(ship.rRoot, body.rRoot)), out = v3.normalize(v3.reject(v3.sub(camera.positionRoot, ship.rRoot), up)), along = v3.cross(up, out);
  const grounded = (x: number, y: number): Vec3 => {
    const over = v3.normalize(v3.sub(v3.addScaled(v3.addScaled(ship.rRoot, out, x), along, y), body.rRoot));
    return v3.addScaled(body.rRoot, over, defs.bodies[body.id]!.radius + groundAt(body.id, quat.rotateInv(body.qFixedToRoot, over)));
  };
  const suit = suitsOf(defs)[0]!, frame = { kind: 'body', body: body.id } as const;
  const way = (1.2 * t) % 6, ahead = v3.normalize(v3.add(along, v3.scale(out, 0.3)));
  const people = [
    somebody('stands', { frame, poseRoot: { p: grounded(8, 1.2), q: facing(out, up) }, suit, helmet: true, felt: v3.new(0, 0, 1.62) }),
    somebody('walks', { frame, poseRoot: { p: grounded(8.5 + 0.3 * (way - 3), way - 4), q: facing(ahead, up) }, suit, helmet: true, velocity: quat.rotateInv(body.qFixedToRoot, v3.scale(ahead, 1.2)), felt: v3.new(0, 0, 1.62) }),
  ];
  // (Seen by a third one on their feet, who looks out level over the ground.)
  const q = facing(v3.neg(out), up), own = { p: grounded(12.5, 0.6), q }, eye = { p: v3.addScaled(own.p, up, EYES), q };
  const seen = lookFrom(scene, { poseRoot: own }, [0, 0, EYES], [5, 0, EYES - 0.05], people, 'walk');
  const person = { mode: 'stand', heading: 0, pitch: 0, k: 0, body: {}, zone: null, relative: null } as unknown as NonNullable<ViewerSnapshot['person']>;
  const viewer: ViewerSnapshot = { mode: 'ride', frame, eye, eyeRoot: eye, personId: 'own', station: null, offers: [], person, next: null };
  return { snapshot: { ...seen.snapshot, viewer }, camera: { ...seen.camera, focusVesselId: null } };
}

/** The pictures: a scene, and who is in it how long after the first. */
export const PEOPLE_SCENES: Record<'deck' | 'deck-far' | 'deck-eyes' | 'mess' | 'mess-night' | 'adrift' | 'on-foot', { scene: SceneId; state?: SceneState; with(defs: DefLibrary, scene: Scene, t: number, groundAt: (bodyId: string, dir: Vec3) => number): Scene }> = {
  deck: {
    scene: 'deck',
    with: (_, scene, t) => lookFrom(scene, scene.snapshot.standing![0]!, [3.2, -15.5, DECK + 2.4], [-0.2, -10, DECK + 0.8], crew(scene, t)),
  },
  'deck-far': { scene: 'deck', with: (_, scene, t) => ({ ...scene, snapshot: { ...scene.snapshot, people: crew(scene, t) } }) },
  'deck-eyes': {
    scene: 'deck',
    with: (_, scene) => throughOwnEyes(scene, [aboard('own', scene.snapshot.standing![0]!, 'hull', [0.6, -12, DECK], [-0.2, 1, 0], { own: true, pitch: -1.2 })]),
  },
  mess: { scene: 'window', with: mess },
  'mess-night': { scene: 'window', state: { night: true }, with: mess },
  adrift: { scene: 'orbit', with: adrift },
  'on-foot': { scene: 'moon', with: onFoot },
};

function crew({ snapshot }: Scene, t: number): PersonSnapshot[] {
  const boat = snapshot.standing![0]!;
  const stands = ([[-1.9, -8.2, 0.4, -1], [-1.1, -8.4, -1, -0.2], [1.9, -9.2, -1, -0.6], [0.2, -7, 0, -1], [-2.1, -12.6, 1, 0.3], [1.9, -12.2, -0.6, 1]] as const).map(([x, y, ax, ay], i) => aboard(`hand-${i}`, boat, 'hull', [x, y, DECK], [ax, ay, 0]));
  return [...stands, rounds('walks-0', boat, t), rounds('walks-1', boat, t, 2.1), rounds('walks-2', boat, t, 4.2)];
}

/** Four at the tables of the town's mess, one on their feet. */
function mess(defs: DefLibrary, scene: Scene): Scene {
  const room = scene.snapshot.standing!.find((x) => x.craft === '2-2')!;
  const people = [0, 1, 3].map((nth) => seated(defs, `guest-${nth}`, room, nth));
  return lookFrom(scene, room, [1.5, 1.9, 0.5], [-1, -0.6, -0.35], [...people, aboard('host', room, room.parts[0]!.instanceId, [0.2, -1.6, FLOOR], [0.6, 1, 0])]);
}

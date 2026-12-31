/**
 * Somebody on things that move, for the views on foot: the game's own steps of a person, thirty a second, on decks and quays that
 * follow a formula or a recording, and shown as a page shows them, between the last two steps.
 */
import type { FrameRef, Pose } from '@/core/contracts/frames';
import type { DefLibrary } from '@/core/contracts/defs';
import type { Person } from '@/core/contracts/person';
import type { CameraState } from '@/core/contracts/render';
import type { SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import type { ViewerSnapshot } from '@/core/contracts/viewer';
import { personRulesOf } from '@/core/defs/controls';
import { createFakeSim } from '@/core/fakes/fakeSim';
import { fakeFrames, refKey } from '@/core/fakes/frames';
import { fakeSupport, still, type FakeBox } from '@/core/fakes/support';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { clonePerson } from '@/sim/person/codec';
import { facing } from '@/sim/person/heading';
import { stepPerson } from '@/sim/person/step';
import type { BodyInput, PersonWorld } from '@/sim/person/stride';

export const STEP = 1 / 30;
const EYE = 1.68;
export const DEG = Math.PI / 180;
export const GROUND: FrameRef = { kind: 'body', body: 'earth' };
export const part = (craft: string): FrameRef => ({ kind: 'part', craft, part: 'hull' });
const IDLE: BodyInput = { moveX: 0, moveY: 0, moveZ: 0, roll: 0, turn: 0, tilt: 0, jump: false, run: false, duck: false, grip: false, stop: false };

/** Something that carries people. Axes: +Z up; the ground is at height 0. A `vessel` is in the snapshot as one. */
export interface Thing {
  id: string;
  at: (t: number) => Pose;
  boxes: Omit<FakeBox, 'frame' | 'surface'>[];
  vessel?: Partial<VesselSnapshot>;
  /** The room somebody at a place of it is in. */
  zone?: (p: Vec3) => string | null;
}

export const box = (at: [number, number, number], half: [number, number, number]): Thing['boxes'][number] => ({ at: v3.fromTuple(at), half: v3.fromTuple(half) });

/** A ship under way along +Y in a heavy sea. */
export const inASea = (o: { roll?: number; pitch?: number; heave?: number; speed?: number; turning?: number; height?: number }) => (t: number): Pose => {
  const w = (2 * Math.PI) / 9;
  const head = (o.turning ?? 0) * t;
  const q = quat.mul(
    quat.fromAxisAngle(v3.unitZ(), head),
    quat.mul(quat.fromAxisAngle(v3.unitX(), (o.pitch ?? 0) * Math.sin(1.31 * w * t + 0.4)), quat.fromAxisAngle(v3.unitY(), (o.roll ?? 0) * Math.sin(w * t))),
  );
  const speed = o.speed ?? 0;
  const along = o.turning ? { x: (speed / o.turning) * (Math.cos(head) - 1), y: (speed / o.turning) * Math.sin(head) } : { x: 0, y: speed * t };
  return { p: { ...along, z: (o.height ?? 0) + (o.heave ?? 0) * Math.sin(0.83 * w * t + 1) }, q: quat.normalize(q) };
};

export const somebody = (frame: FrameRef, p: Vec3, more: Partial<Person> = {}): Person => ({
  id: 'p', account: 'a', frame, mode: 'stand', p, v: v3.zero(), base: 0, seenTurn: 0, seenTilt: 0, pitch: 0, k: 0,
  timers: { coyote: 0, hurt: 0, water: 0, still: 0, tip: 0 }, q: null, up: v3.unitZ(), hold: null,
  body: { suit: null, helmet: false, lamp: false, boots: false, tool: null, pack: 0, o2: 0, hurt: 0, carries: null }, values: [], ...more,
});

export type Hands = (t: number, me: Person) => Partial<BodyInput>;
/** The stick for a direction of the frame, whatever way they look. */
export function towards(me: Person, way: Vec3): Partial<BodyInput> {
  const ahead = facing(me);
  return { moveY: v3.dot(way, ahead), moveX: v3.dot(way, v3.cross(ahead, me.up)) };
}

export interface Shot {
  t: number;
  s: SimSnapshot;
  c: CameraState;
}

export class Voyage {
  /** Of the last step. */
  t = 0;
  readonly me: Person;
  private before: Person;
  private readonly world: PersonWorld & { frames: ReturnType<typeof fakeFrames> };
  private readonly base: SimSnapshot;
  private readonly radius: number;
  /** Seated in it, they have the eye of the station: where it is on a thing, looking along its +Y. */
  station: { id: string; eye: Vec3 } | null = null;
  /** The thing the session keeps in view, seated or not. */
  followed: string | null = null;

  constructor(
    private readonly defs: DefLibrary,
    readonly things: readonly Thing[],
    me: Person,
    ground = true,
  ) {
    this.me = me;
    this.before = clonePerson(me);
    this.base = createFakeSim(defs, { scene: 'pad' }).snapshot();
    this.radius = defs.bodies.earth!.radius;
    const frames = fakeFrames([still(GROUND), ...things.map((x) => ({ ref: part(x.id), at: x.at }))]);
    const boxes = things.flatMap((x) => x.boxes.map((b) => ({ ...b, frame: part(x.id), surface: 0 })));
    this.world = {
      body: 'earth',
      frames,
      support: fakeSupport(frames, boxes, ground ? { body: 'earth', surface: 0, water: 0 } : null),
      gravity: () => v3.new(0, 0, -9.81),
      surfaces: [{ id: '', name: '', friction: 0.8, rollingResistance: 0, look: 'natural', frictionWet: 0.4, slide: 1, sound: '', dust: null }],
      gear: () => null,
      // Every deck and floor has an up of its own.
      room: (ref: FrameRef) => (ref.kind === 'part' ? { up: v3.unitZ() } : null),
      thing: () => null,
      others: () => [],
      outside: () => 0,
      craftAt: () => null,
      height: () => ({ ground: 1, air: true }),
    } as unknown as Voyage['world'];
  }

  step(hands: Partial<BodyInput> = {}): void {
    this.before = clonePerson(this.me);
    this.t += STEP;
    // A step looks at the frames from twelve sub-steps back to four ahead of its clock.
    this.world.frames.t = this.t - 4 / 480;
    stepPerson(this.me, { ...IDLE, turn: this.me.seenTurn, tilt: this.me.seenTilt, ...hands }, this.world, personRulesOf(this.defs), STEP);
  }

  /** Put into another frame without a movement of their own, as when a way out of a seat ends. */
  put(frame: FrameRef, p: Vec3): void {
    Object.assign(this.me, { frame, p, v: v3.zero() });
    this.before = clonePerson(this.me);
  }

  poseOf(ref: FrameRef, t: number): Pose {
    return ref.kind === 'part' ? this.things.find((x) => refKey(part(x.id)) === refKey(ref))!.at(t) : { p: v3.zero(), q: quat.identity() };
  }

  /** The picture at `t`, which lies between the last step but one and the last. */
  picture(t: number): SimSnapshot {
    const { me, before, base } = this;
    const k = Math.min(1, Math.max(0, 1 - (this.t - t) / STEP));
    const frame = this.station ? part(this.station.id) : me.frame;
    const now = this.poseOf(frame, t);
    const eyeOf = (p: Person, at: number): Pose => {
      const ahead = facing(p);
      const q = quat.mul(quat.fromBasis(v3.cross(ahead, p.up), p.up, v3.neg(ahead)), quat.fromAxisAngle(v3.unitX(), (p.pitch / 65536) * Math.PI));
      const own = { p: v3.addScaled(p.p, p.up, EYE), q };
      if (refKey(p.frame) === refKey(frame)) return own;
      const [a, b] = [this.poseOf(p.frame, at), this.poseOf(frame, at)];
      const inIsland = v3.add(a.p, quat.rotate(a.q, own.p));
      return { p: quat.rotateInv(b.q, v3.sub(inIsland, b.p)), q: quat.mul(quat.conj(b.q), quat.mul(a.q, own.q)) };
    };
    const [a, b] = [eyeOf(before, this.t - STEP), eyeOf(me, this.t)];
    const eye = this.station
      ? { p: this.station.eye, q: quat.fromBasis(v3.unitX(), v3.unitZ(), v3.neg(v3.unitY())) }
      : { p: v3.lerp(a.p, b.p, k), q: quat.normalize(quat.slerp(a.q, b.q, k)) };
    const eyeRoot = { p: v3.add(now.p, quat.rotate(now.q, eye.p)), q: quat.normalize(quat.mul(now.q, eye.q)) };
    // (In the frame of the ground places are told from the middle of the body.)
    const inFrame = frame.kind === 'part' ? eye : { p: v3.add(eye.p, { x: 0, y: 0, z: this.radius }), q: eye.q };
    const like = base.vessels[0]!;
    const earth = base.bodies.find((x) => x.id === 'earth')!;
    const middle = { x: 0, y: 0, z: -this.radius };
    const vessels = this.things.flatMap((x): VesselSnapshot[] => {
      if (!x.vessel) return [];
      const { p, q } = x.at(t);
      const [e, f] = [x.at(t - 0.01), x.at(t + 0.01)];
      const vRoot = v3.scale(v3.sub(f.p, e.p), 50);
      return [{
        ...like, id: x.id, bodyId: 'earth', situation: 'splashed', rRoot: p, r: v3.sub(p, middle), vRoot, v: vRoot, q, comLocal: v3.zero(), boundingRadius: 60, properAccel: quat.rotateInv(q, v3.new(0, 0, 9.81)),
        crafts: [{ ...like.crafts[0]!, id: x.id }],
        parts: [{ ...like.parts[0]!, instanceId: 'hull', craftId: x.id, localPos: v3.zero(), localRot: quat.identity() }],
        ...x.vessel,
      }];
    });
    const viewer: ViewerSnapshot = {
      mode: 'ride', frame, eye: inFrame, eyeRoot, personId: 'p', offers: [], next: null,
      station: this.station ? { key: { craft: this.station.id, part: 'hull' }, station: 'seat', profile: 'body', controls: { profile: 0, values: [] }, applied: [], drivers: [], level: '', setPoints: [] } : null,
      person: { mode: this.station ? 'station' : me.mode, heading: 0, pitch: (me.pitch / 65536) * Math.PI, k: me.k, body: me.body, zone: this.things.find((x) => refKey(part(x.id)) === refKey(frame))?.zone?.(eye.p) ?? null, relative: null },
    } as ViewerSnapshot;
    return {
      ...base, ut: base.ut + t, simUt: base.simUt + t, vessels, viewer, activeVesselId: null, followedVesselId: this.followed,
      bodies: base.bodies.map((x) => (x.id === 'earth' ? { ...x, rRoot: middle, qFixedToRoot: quat.identity() } : { ...x, rRoot: v3.add(middle, v3.sub(x.rRoot, earth.rRoot)) })),
    };
  }

  /** So many seconds of pictures, sixty a second unless said otherwise. */
  film(look: (s: SimSnapshot, dt: number) => CameraState, seconds: number, hands: Hands = () => ({}), fps = 60): Shot[] {
    const shots: Shot[] = [];
    const from = this.shown;
    for (let i = 1; i <= Math.round(seconds * fps); i++) {
      const t = from + i / fps;
      while (this.t < t - 1e-9) this.step(hands(this.t, this.me));
      const s = this.picture(t);
      shots.push({ t, s, c: look(s, 1 / fps) });
      this.shown = t;
    }
    return shots;
  }
  private shown = 0;
}

// --------------------------------------------------------------------------------------------------------- what is seen

/** How far the eye is thrown from one picture to the next beyond going on as it went, m: the greatest, seen from `where`. */
export function jolt(shots: readonly Shot[], where: (t: number) => Pose = () => ({ p: v3.zero(), q: quat.identity() })): number {
  const eyes = shots.map(({ t, c }) => {
    const { p, q } = where(t);
    return quat.rotateInv(q, v3.sub(c.positionRoot, p));
  });
  return Math.max(0, ...eyes.slice(2).map((x, i) => v3.len(v3.add(v3.sub(x, v3.scale(eyes[i + 1]!, 2)), eyes[i]!))));
}

/** The same of the way the picture is turned, degrees. */
export function swing(shots: readonly Shot[]): number {
  const turns = shots.slice(1).map(({ c }, i) => quat.toRotVec(quat.mul(c.qViewToRoot, quat.conj(shots[i]!.c.qViewToRoot))));
  return Math.max(0, ...turns.slice(1).map((x, i) => v3.dist(x, turns[i]!))) / DEG;
}

/** How far the horizon is from level in the picture, degrees, in every picture. */
export const cant = (shots: readonly Shot[]): number[] => shots.map(({ c }) => Math.asin(quat.rotate(c.qViewToRoot, v3.unitX()).z) / DEG);
export const most = (xs: readonly number[]): number => Math.max(0, ...xs.map(Math.abs));

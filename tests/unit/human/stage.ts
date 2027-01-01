/**
 * PEOPLE AS A PAGE HAS THEM: moved by the real step of a person thirty times a second and drawn by `follow` and `pose`, at whatever rate the
 * pictures come. One's own body is where the page's own `Oneself` has it. Others come as they do in the game: the server tells of them when
 * it is their turn, over the codec and a line, and `PeopleSeen` draws them a little in the past. What is measured is what comes out: where
 * every piece is.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import type { FormDef, PartChannels } from '@/core/contracts/form';
import type { FrameRef, Pose } from '@/core/contracts/frames';
import { type ClockState, DEFAULT_UNIVERSE_RULES } from '@/core/contracts/net';
import type { Person, PersonOp } from '@/core/contracts/person';
import type { SimSnapshot } from '@/core/contracts/sim';
import type { PersonSnapshot } from '@/core/contracts/viewer';
import type { ServerMessage } from '@/core/contracts/wire';
import { personRulesOf } from '@/core/defs/controls';
import { fakeFrames, type FakeFrame } from '@/core/fakes/frames';
import { fakeSupport, still, type FakeBox } from '@/core/fakes/support';
import { jointPose } from '@/core/form/pose';
import { inZone } from '@/core/form/zones';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { tickAt } from '@/client/link/clock';
import { DrawnFrames } from '@/client/net/frames';
import { Oneself } from '@/client/net/oneself';
import { roundTripProfile } from '@/net/injector/model';
import { HUMAN_SIZE, PIECES, PIECE_SIZE, type Piece } from '@/render/shared/human';
import { follow, newPerson as newMemory, pose, type Carrier, type PersonMemory } from '@/render/shared/people';
import { controlProfiles } from '@/sim/control/stations';
import { stepPerson } from '@/sim/person/step';
import { sameFrame } from '@/sim/person/frames';
import { headingOf } from '@/sim/person/heading';
import type { BodyInput, PersonWorld } from '@/sim/person/stride';
import { FrameTable } from '@/universe/frameTable';
import { type Crowd, PeopleView } from '@/universe/peopleOut';
import { PersonsOut } from '../../../server/shard/out/persons';
import { Told } from '../../net/client/harness/told';

export const DEG = Math.PI / 180;
const DT = 1 / 30;
const TICKS = 120;
const RADIUS = 6.371e6;
const G = 9.81;
/** The ground under a flat floor at height 0 of the axes everything here is given in, z up. */
export const GROUND: FrameRef = { kind: 'body', body: 'rock' };
const GROUND_AT: Pose = { p: v3.new(0, 0, -RADIUS), q: quat.identity() };
/** A place over that floor in the axes of the ground. */
export const onGround = (x: number, y: number, z = 0): Vec3 => v3.new(x, y, RADIUS + z);
const REST: Pose = { p: v3.zero(), q: quat.identity() };
export const by = (a: Pose, b: Pose): Pose => ({ p: v3.add(a.p, quat.rotate(a.q, b.p)), q: quat.mul(a.q, b.q) });
const IDLE: BodyInput = { moveX: 0, moveY: 0, moveZ: 0, roll: 0, turn: 0, tilt: 0, jump: false, run: false, duck: false, grip: false, stop: false };

/** A part that goes where a formula of time has it, with joints that do. */
export interface Prop {
  craft: string;
  form: FormDef;
  at?(t: number): Pose;
  channels?(t: number): Record<string, number>;
}
export const partOf = ({ craft, form }: Prop, joint?: string): FrameRef => ({ kind: 'part', craft, part: form.id, ...(joint === undefined ? {} : { joint }) });

/** Stands on its feet with y up, as parts do. */
export const UPRIGHT = quat.fromAxisAngle(v3.unitX(), Math.PI / 2);

export const formOf = (o: Partial<FormDef>): FormDef =>
  ({ id: 'thing', envelope: { min: [-9, -9, -9], max: [9, 9, 9] }, solids: [], joints: [], drive: [], ladders: [], doors: [], stations: [], sockets: [], marks: [], rails: [], uses: [], panes: [], zones: [], rest: {}, ...o }) as FormDef;

const channelsAt = (prop: Prop, t: number): PartChannels | null => {
  const now = prop.channels?.(t);
  return now === undefined ? null : ({ names: Object.keys(now), values: Float64Array.from(Object.values(now)) } as PartChannels);
};
const poseOf = (prop: Prop, t: number): Pose => prop.at?.(t) ?? { p: v3.zero(), q: UPRIGHT };

export interface Scene {
  defs: DefLibrary;
  props?: readonly Prop[];
  boxes?: readonly FakeBox[];
  /** Nothing weighs aboard. */
  weightless?: boolean;
  floor?: boolean;
}

/** Everything of one person at each of their steps. */
export type Record30 = readonly Person[];

export const somebody = (more: Partial<Person> = {}): Person => ({
  id: 'ann', account: 'ann', frame: GROUND, mode: 'stand', p: onGround(0, 0), v: v3.zero(), base: 0, seenTurn: 0, seenTilt: 0, pitch: 0, k: 0,
  timers: { coyote: 0, hurt: 0, water: 0, still: 0, tip: 0 }, q: null, up: v3.unitZ(), hold: null,
  body: { suit: null, helmet: false, lamp: false, boots: false, tool: null, pack: 0, o2: 0, hurt: 0, carries: null }, values: [], ...more,
});

/** What they were when a step began that ended so: a deed comes before it, and the server tells of the step alone. */
const began = new WeakMap<Person, Person>();

/** What hands do at a time; a turn (to the right) and a tilt in radians. */
export type Hands = (t: number) => Partial<Omit<BodyInput, 'turn' | 'tilt'>> & { turn?: number; tilt?: number };
const steps = (a: number): number => (((Math.round((a / (2 * Math.PI)) * 65536) % 65536) + 65536) % 65536);

const framesOf = (props: readonly Prop[]): ReturnType<typeof fakeFrames> =>
  fakeFrames([
    still(GROUND, GROUND_AT.p),
    ...props.flatMap((prop): FakeFrame[] => [
      { ref: partOf(prop), at: (t) => poseOf(prop, t) },
      ...prop.form.joints.map((j): FakeFrame => ({ ref: partOf(prop, j.id), at: (t) => by(poseOf(prop, t), jointPose(prop.form, j.id, channelsAt(prop, t), { p: v3.zero(), q: quat.identity() })) })),
    ]),
  ]);

/** `seconds` of somebody; `act`: a deed that is judged before the step with this number. */
export function record(scene: Scene, person: Person, seconds: number, hands: Hands = () => ({}), act: Readonly<Record<number, (p: Person, world: PersonWorld) => void>> = {}): Record30 {
  const { defs, props = [], boxes = [] } = scene;
  const rules = personRulesOf(defs);
  const frames = framesOf(props);
  const room: PersonWorld['room'] = (ref, p) => {
    const form = ref.kind === 'part' && ref.joint === undefined ? props.find((x) => x.craft === ref.craft)?.form : undefined;
    const zone = form?.zones.find((z) => inZone(z, v3.addScaled(p, v3.unitY(), 0.5)));
    return zone ? { up: zone.up && v3.normalize(v3.fromTuple(zone.up)) } : null;
  };
  const world: PersonWorld = {
    body: 'rock', frames, support: fakeSupport(frames, boxes, scene.floor === false ? null : { body: 'rock', surface: 0, water: 0 }),
    gravity: () => v3.new(0, 0, scene.weightless ? 0 : -G),
    surfaces: [{ id: '', name: '', friction: 0.8, rollingResistance: 0, look: 'natural', frictionWet: 0.4, slide: 1, sound: '', dust: null }],
    gear: (id) => defs.gear?.[id] ?? null, room, others: () => [], outside: () => 0, craftAt: () => null, height: () => ({ ground: 1, air: true }),
    thing: (key) => {
      const prop = props.find((x) => x.craft === key.craft);
      return prop === undefined ? null : { form: prop.form, channels: channelsAt(prop, frames.t) };
    },
  };
  const p = structuredClone(person);
  const all = [structuredClone(p)];
  for (let n = 1; n <= Math.round(seconds / DT); n++) {
    // (A step looks back 12 sub-steps from the start of its last tick and ends 4 ahead of it.)
    frames.t = n * DT - 4 / 480;
    act[n]?.(p, world);
    const was = act[n] ? structuredClone(p) : all[n - 1]!;
    const { turn = 0, tilt = 0, ...rest } = hands(n * DT);
    stepPerson(p, { ...IDLE, ...rest, turn: steps(turn), tilt: steps(tilt) }, world, rules, DT);
    all.push(structuredClone(p));
    began.set(all[n]!, was);
  }
  return all;
}

/** One picture of them. */
export interface Picture {
  /** When it is drawn, and the moment of the recording that it shows of them: others are seen a little in the past. */
  t: number;
  at: number;
  /** As the snapshot has them, and what became of it. */
  told: PersonSnapshot;
  m: PersonMemory;
  /** The pieces in the axes of the person. */
  pieces: Float32Array;
  carrier(ref: FrameRef): Carrier | null;
}
export interface Watch {
  /** Pictures a second. */
  rate: number;
  /** Whose person it is: one's own, or somebody else's. */
  own?: boolean;
  /** How far off somebody else is, m: the further, the less often the server says where they are. */
  far?: number;
  eyes?: boolean;
  hands?: Hands;
  /** Seconds to leave out at the beginning; pictures that nobody draws. */
  from?: number;
  hidden?: (t: number) => boolean;
  /** The limbs are posed in every so many pictures. */
  every?: number;
  ground?: Carrier['ground'];
  /** What the snapshot says of them otherwise. */
  as?: (told: PersonSnapshot, t: number) => PersonSnapshot;
}

/** What a page knows of somebody at a time, in the picture of then. */
interface Page {
  /** Time goes by for it, drawn or not. */
  lives?(t: number): void;
  told(t: number, s: SimSnapshot): { told: PersonSnapshot; at: number } | null;
}

/** The pictures of what was recorded. */
export function show(scene: Scene, people: Record30, w: Watch, see: (p: Picture) => void): void {
  const { props = [] } = scene;
  const mine = w.own ?? true;
  const defs = { ...scene.defs, parts: { ...scene.defs.parts, ...Object.fromEntries(props.map((p) => [p.form.id, { id: p.form.id, form: p.form }])) } } as unknown as DefLibrary;
  const page = mine ? foreseen({ ...scene, defs }, people, w) : toldOf({ ...scene, defs }, people, w.far ?? NEAR);
  const from = w.from ?? 0, end = (people.length - 1) * DT + 1e-9;
  const m = newMemory('ann');
  const pieces = new Float32Array(HUMAN_SIZE);
  let picture = 0;
  for (let k = Math.ceil((mine ? from : -KNOWN) * w.rate); ; k++) {
    const t = k / w.rate;
    if (mine && t > end) return;
    page.lives?.(t);
    if (w.hidden?.(t)) continue;
    const snapshot = {
      ut: t, bodies: [{ id: 'rock', rRoot: GROUND_AT.p, qFixedToRoot: GROUND_AT.q }],
      vessels: props.map((p) => {
        const at = poseOf(p, t);
        const free = scene.weightless === true;
        return {
          crafts: [{ id: p.craft }], rRoot: at.p, q: at.q, bodyId: 'rock', translationMode: free ? 'rails' : 'free', properAccel: free ? v3.zero() : quat.rotateInv(at.q, v3.new(0, 0, G)),
          parts: [{ craftId: p.craft, instanceId: p.form.id, def: p.form.id, localPos: v3.zero(), localRot: quat.identity(), channels: channelsAt(p, t) }],
        };
      }),
    } as unknown as SimSnapshot;
    const known = page.told(t, snapshot);
    if (known === null) continue;
    const { at } = known;
    if (at > end) return;
    const told = w.as?.(known.told, t) ?? known.told;
    const carrier = (ref: FrameRef): Carrier | null => {
      if (ref.kind !== 'part') return { pose: GROUND_AT, ...(ref.kind === 'body' && w.ground ? { ground: w.ground } : {}) };
      const prop = props.find((x) => x.craft === ref.craft);
      return prop === undefined ? null : { pose: poseOf(prop, t), form: prop.form, channels: channelsAt(prop, t) };
    };
    if (!follow(told, carrier, m, { t, eyes: w.eyes ?? false })) continue;
    if (picture++ % (w.every ?? 1) === 0) pose(m, pieces);
    if (at >= from) see({ t, at, told, m, pieces, carrier });
  }
}

/** One's own body on the page that foresees it. */
function foreseen({ defs, props = [] }: Scene, people: Record30, w: Watch): Page {
  const rules = personRulesOf(defs);
  let now = people[0]!, tick = 0;
  const island = {
    rate: 1, bodyId: 'rock', get tick() { return tick; }, get persons() { return [{ person: now }]; },
    members: props.map((p) => ({ vessel: { crafts: [{ craftId: p.craft }], parts: [{ instanceId: p.form.id, craft: 0, def: { form: p.form } }] } })),
    seatOf: () => null, person: () => ({ person: now }), offers: () => [],
  };
  const oneself = new Oneself({
    accountId: 'ann', defs, frames: { info: () => ({ mu: G * RADIUS * RADIUS }) }, homes: { at: () => null, built: () => null },
    rules: () => rules, island: () => island, aside: () => null, before: (at: number) => people[Math.max(0, Math.floor(at / 4) - 1)] ?? null, entry: () => null, callsignOf: () => null,
  } as unknown as ConstructorParameters<typeof Oneself>[0]);
  const profile = controlProfiles(defs).get(rules.profile)!;
  return {
    told(t, s) {
      tick = Math.ceil(t * TICKS - 1e-6);
      now = people[Math.min(people.length - 1, Math.floor(tick / 4))]!;
      if (w.hands) {
        const { turn = 0, tilt = 0 } = w.hands(t);
        oneself.setHands({ profile: profile.number, values: profile.def.channels.map((c) => (c.id === 'turn' ? steps(turn) : c.id === 'tilt' ? steps(tilt) : 0)) });
        const place = oneself.place();
        if (place !== null) oneself.handOf(place);
      }
      const told = oneself.body(s, tick / TICKS - t);
      return told && { told, at: t };
    },
  };
}

/** So long the page has known of somebody before the recording begins, s. */
const KNOWN = 1;
/** Somebody this near is told of as often as anybody is, m. */
const NEAR = 3;
/** 150 ms there and back, each message up to so many ms sooner or later. */
const LINE = roundTripProfile(150, { jitterMs: 20 }).down;
/** The server looks what there is to say every so many ms. */
const PASS_MS = 17;

/** Somebody else on a page that is told of them. */
function toldOf({ defs, props = [] }: Scene, people: Record30, far: number): Page {
  const rules = personRulesOf(defs);
  let ms = 0;
  // (The server counts from when they came, and they stood there until the recording begins.)
  const before = KNOWN / DT;
  const at = (n: number): Person => people[Math.max(0, Math.min(people.length - 1, n - before))]!;
  const clock: ClockState = { id: 'c', kind: 'live', tick0: 0, anchorUpMs: 0, rate: 1, untilTick: null, limitedBy: null, members: [], proposals: [], pending: null };
  const frames = framesOf(props);
  const places = new DrawnFrames({ orientAt: () => quat.identity(), info: () => ({ spin: v3.zero() }) } as unknown as ConstructorParameters<typeof DrawnFrames>[0], [
    (ref) => {
      const state = frames.at(ref, 0);
      return state && { bodyId: 'rock', state: { ...state, o: v3.sub(state.o, GROUND_AT.p) } };
    },
  ]);
  const page = new Told({ accountId: 'bob', places, now: () => ms, clock: () => clock, form: (id) => defs.parts[id]?.form ?? null, rules: () => rules, gravity: (_, r) => (G * RADIUS * RADIUS) / (r * r) }, LINE, 7);

  let n = 0, stamp = 1;
  const here = () => {
    const person = at(n);
    const was = began.get(person) ?? at(n - 1);
    const v = sameFrame(was.frame, person.frame) ? v3.scale(v3.sub(person.p, was.p), 1 / DT) : person.v;
    return { id: 'ann', account: 'ann', name: 'ANN', look: {}, card: 'ann', person, island: null, now: 4 * n, stands: 4 * n, tick: 4 * n, presence: n, v, stamp, at: v3.zero(), aboard: null };
  };
  const view = new PeopleView(
    { u: { get up() { return ms; }, pilots: new Map() }, frames: { orientAt: () => quat.identity() } } as unknown as ConstructorParameters<typeof PeopleView>[0],
    { begin: () => undefined, about: () => [here()], shutIn: () => false } as unknown as Crowd,
    { place: () => ({ clockId: 'c', bodyId: 'rock', tick: 4 * n, r: v3.new(far, 0, 0), v: v3.zero(), followed: new Set() }) } as unknown as ConstructorParameters<typeof PeopleView>[2],
    new FrameTable(() => ms), 'bob',
  );
  const out = new PersonsOut(
    { people: (_: string, o: Parameters<PeopleView['take']>[0]) => view.take(o), peopleWait: () => view.waits, meetsAnew: () => view.clear() } as unknown as ConstructorParameters<typeof PersonsOut>[0],
    () => DEFAULT_UNIVERSE_RULES.limits, () => 0,
  );
  const session = { n: 1, accountId: 'bob', token: 'bob' };
  const pass = (): void => {
    while (4 * (n + 1) <= tickAt(clock, ms)) {
      const [was, is] = [at(n), at(n + 1)];
      const start = began.get(is) ?? was;
      if (shape(was) !== shape(is)) stamp++;
      const op = befell(was, is, 4 * n, props);
      const crosses = (from: Person, to: Person): void => {
        if (op === null && !sameFrame(from.frame, to.frame)) view.act('ann', 4 * n, { op: 'frame', frame: to.frame, p: to.p, v: to.v });
      };
      if (op !== null) view.act('ann', 4 * n, op);
      // (Whoever takes hold of something is told to be at it before the step, whoever walks over an edge after it.)
      crosses(was, start);
      n++;
      crosses(start, is);
    }
    if (!out.due(session, ms)) return;
    const messages: ServerMessage[] = [];
    out.push(session, messages);
    page.say(messages);
  };
  return {
    lives(t) {
      for (const until = (t + KNOWN) * 1000; ms < until; ms = Math.min(until, Math.floor(ms) + 1)) {
        if (ms % PASS_MS === 0) pass();
        page.hear();
      }
      page.hear();
    },
    told(t, s) {
      frames.t = t;
      places.tick = tickAt(clock, ms);
      const told = page.seen.snapshot(s, null)[0];
      return told === undefined ? null : { told, at: (page.drawnAt('ann')! - before) * DT };
    },
  };
}
const shape = (p: Person): string => JSON.stringify([p.frame, p.mode, p.p, headingOf(p), p.pitch, p.q]);

/** What the island tells of when a step begins, at `tick`: that they are on their way to a seat, or out of one. */
function befell(was: Person, is: Person, tick: number, props: readonly Prop[]): PersonOp | null {
  const { hold } = is;
  const to = is.mode === 'path' ? hold!.then! : null;
  if (to?.do === 'station' && hold!.key.craft !== '' && (was.mode !== 'path' || was.hold!.item !== hold!.item)) {
    return { op: 'station', key: hold!.key, item: to.item, path: hold!.item, station: to.number, from: tick + 4 * Math.ceil(hold!.length! / DT - 1e-6) };
  }
  if (was.mode === 'station' && is.mode !== 'station') {
    const station = props.find((x) => x.craft === was.hold!.key.craft)!.form.stations.find((x) => x.id === was.hold!.item)!;
    const path = station.paths.find((x) => is.mode === 'path' && x.id === hold!.item);
    return { op: 'leave', frame: is.frame, p: path === undefined ? is.p : v3.fromTuple(path.points[0]!) };
  }
  return null;
}

/** A point of a piece, in the axes of the person. */
export function pointOf(pieces: Float32Array, piece: Piece, x = 0, y = 0, z = 0): Vec3 {
  const k = PIECES.indexOf(piece) * PIECE_SIZE;
  return v3.add(v3.new(pieces[k], pieces[k + 1], pieces[k + 2]), quat.rotate({ x: pieces[k + 3]!, y: pieces[k + 4]!, z: pieces[k + 5]!, w: pieces[k + 6]! }, v3.new(x, y, z)));
}
/** The same on stage. */
export const seen = ({ m, pieces }: Picture, piece: Piece, x = 0, y = 0, z = 0): Vec3 => v3.add(m.place.p, quat.rotate(m.place.q, pointOf(pieces, piece, x, y, z)));

/** Three points of every piece: its joint and what a hand's breadth ahead and under it does, so a turn counts as well. */
const MARKS: readonly (readonly [number, number, number])[] = [[0, 0, 0], [0.12, 0, 0], [0, 0, -0.12]];

export interface Track {
  /** The moment of the recording each picture shows. */
  t: number[];
  /** By picture, the marks of all pieces. */
  at: Vec3[][];
}
/** Where every piece goes, in the axes of what the watcher rides. */
export function track(scene: Scene, people: Record30, w: Watch, axes: (t: number) => Pose = () => REST): Track {
  const out: Track = { t: [], at: [] };
  show(scene, people, w, (p) => {
    const a = axes(p.t);
    out.t.push(p.at);
    out.at.push(PIECES.flatMap((piece) => MARKS.map((x) => quat.rotateInv(a.q, v3.sub(seen(p, piece, ...x), a.p)))));
  });
  return out;
}
const nameOf = (i: number): Piece => PIECES[Math.floor(i / MARKS.length)]!;

export interface Worst {
  m: number;
  where: string;
}
/** The largest change of the step of any piece from one picture to the next, m. */
export function jerk({ t, at }: Track): Worst {
  const worst: Worst = { m: 0, where: '' };
  for (let k = 2; k < at.length; k++) {
    at[k]!.forEach((x, i) => {
      const [y, z] = [at[k - 1]![i]!, at[k - 2]![i]!];
      const d = Math.hypot(x.x - 2 * y.x + z.x, x.y - 2 * y.y + z.y, x.z - 2 * y.z + z.z);
      if (d > worst.m) Object.assign(worst, { m: d, where: `${nameOf(i)} at ${t[k]!.toFixed(3)} s` });
    });
  }
  return worst;
}
/** The farthest any piece (or any of those `of` names) is from itself at the same moment of two rates; `b`, which has more pictures, between two of them. */
export function apart(a: Track, b: Track, of: (piece: Piece) => boolean = () => true): Worst {
  const worst: Worst = { m: 0, where: '' };
  let j = 1;
  a.t.forEach((t, k) => {
    while (j < b.t.length && b.t[j]! < t - 1e-9) j++;
    if (j >= b.t.length || t < b.t[0]! - 1e-9) return;
    const u = (t - b.t[j - 1]!) / (b.t[j]! - b.t[j - 1]!);
    a.at[k]!.forEach((x, i) => {
      const d = v3.dist(x, v3.lerp(b.at[j - 1]![i]!, b.at[j]![i]!, u));
      if (d > worst.m && of(nameOf(i))) Object.assign(worst, { m: d, where: `${nameOf(i)} at ${t.toFixed(3)} s` });
    });
  });
  return worst;
}

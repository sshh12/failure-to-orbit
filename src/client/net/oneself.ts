/**
 * THE PLACE THE PLAYER HAS, on foot or at a station, as the page's own island has it: what the hands do there, and what the picture says
 * of who looks and of everybody in that island. All of it is read from the replica, so whoever walks is seen where they are put.
 */
import type { ActionArg, Controls, Offer } from '@/core/contracts/control';
import type { DefLibrary } from '@/core/contracts/defs';
import type { FrameRef, Pose } from '@/core/contracts/frames';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { Person, PersonRules } from '@/core/contracts/person';
import type { SimSnapshot } from '@/core/contracts/sim';
import type { PersonSnapshot, ViewerSnapshot } from '@/core/contracts/viewer';
import { MAX_CONTROLS_BYTES, packControls } from '@/core/controls/pack';
import { jointPose } from '@/core/form/pose';
import { zoneAt } from '@/core/form/zones';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { CONTROL_TICKS } from '@/sim/clock';
import { controlProfiles, type Profile } from '@/sim/control/stations';
import { type BodyFrames, cutStride, frameIn, type Island } from '@/sim/island';
import { channelsOf } from '@/sim/modules';
import { hipsOver } from '@/sim/person/afloat';
import { sameFrame } from '@/sim/person/frames';
import { facing } from '@/sim/person/heading';
import { stationOf } from '@/sim/person/hold';
import { STEP_ANGLE, TURN, turned } from '@/sim/person/turns';
import type { Homes } from '@/sim/world/homes';
import type { PersonEntry } from '../link/people';
import type { BodyOffset } from './personRing';

/** A person takes so many steps a second, whatever the rate of the clock. */
const STEPS_PER_SECOND = 30;
/** What a hand can do from a seat is looked at so often, in ticks; on foot with every step. */
const SEATED_EVERY = TICKS_PER_SECOND / 4;
/** Under this, m/s^2, nothing is felt that says where down is. */
const FELT = 0.4;
/** The chest over the soles, m. */
const CHEST = 1;
const NOBODY: readonly PersonSnapshot[] = [];

export interface OneselfHost {
  readonly accountId: string;
  readonly defs: DefLibrary;
  readonly frames: BodyFrames;
  readonly homes: Homes;
  /** The rules people move by; absent where nobody walks. */
  rules(): PersonRules | undefined;
  island(): Island | null;
  /** What is still drawn beside the player's own place, and where they were a step before. */
  aside(tick: number): BodyOffset | null;
  before(tick: number): Person | null;
  /** What the server told of somebody's looks; null: nothing yet. */
  entry(id: string): PersonEntry | null;
  callsignOf(accountId: string): string | null;
}

/** Where the hands are: on foot station 0 of no vessel. */
export interface Place {
  station: number;
  vesselId: string;
  profile: Profile;
}

export const by = (a: Pose, b: Pose): Pose => ({ p: v3.add(a.p, quat.rotate(a.q, b.p)), q: quat.mul(a.q, b.q) });
const atRest = (): Pose => ({ p: v3.zero(), q: quat.identity() });

export class Oneself {
  private hands: Controls | null = null;
  /** By channel, what the hand's running total lacks to the one their person has seen; null: they have shown none yet. */
  private zero: number[] | null = null;
  private offered: { tick: number; island: Island; offers: Offer[] } | null = null;

  constructor(private readonly h: OneselfHost) {}

  /** The player's person while they are on their feet; null: in a seat, or in no island here. */
  onFoot(): Person | null {
    const island = this.h.island();
    if (island === null || island.seatOf(this.h.accountId) !== null) return null;
    const person = island.person(this.h.accountId)?.person as Person | undefined;
    return person === undefined || person.mode === 'station' ? null : person;
  }

  place(): Place | null {
    const island = this.h.island();
    const seat = island?.seatOf(this.h.accountId) ?? null;
    if (seat === null && this.onFoot() === null) return null;
    // (Whoever only rides along has the buttons of their own body.)
    const id = seat?.profile?.id ?? this.h.rules()?.profile;
    const { number: station, vesselId } = seat ?? { number: 0, vesselId: '' };
    const profile = controlProfiles(this.h.defs).get(id ?? '');
    return profile === undefined ? null : { station, vesselId, profile };
  }

  setHands(hands: Controls | null): void {
    this.hands = hands && { profile: hands.profile, values: [...hands.values] };
    if (hands === null) this.zero = null;
  }

  /** What the hands do at the place there is, and how it goes out; null: nothing was said for it. */
  handOf(place: Place): { station: number; controls: Controls; bytes: Uint8Array } | null {
    const { hands } = this;
    const { def, number } = place.profile;
    // (Nobody walks from a seat, though its buttons may be those of who does.)
    if (place.station !== 0 && this.h.island()?.seatOf(this.h.accountId)?.profile === null) return null;
    if (hands === null || hands.profile !== number || hands.values.length !== def.channels.length) return null;
    const values = place.station === 0 ? this.looked(place.profile, hands.values) : hands.values;
    const out = new Uint8Array(MAX_CONTROLS_BYTES);
    return { station: place.station, controls: { profile: number, values }, bytes: out.slice(0, packControls(def, values, out)) };
  }

  /** The action of the place by its id, and whether its press is shown at once; a string: why there is no such press. */
  actionOf(place: Place, id: string, arg: ActionArg): { index: number; now: boolean } | string {
    const index = place.profile.def.actions.findIndex((a) => a.id === id);
    const action = place.profile.def.actions[index];
    if (action === undefined) return 'There is no such button here';
    if (arg.kind !== action.arg && !(arg.kind === 'none' && action.optional === true)) return 'That button takes something else';
    return { index, now: action.predict === 'now' };
  }

  /** On foot a look is a running total from wherever the page began to count, and nobody's head turns because a page counts anew. */
  private looked({ def }: Profile, values: readonly number[]): number[] {
    const person = this.onFoot();
    if (person === null) return [...values];
    const seen = (id: string): number => (id === 'turn' ? person.seenTurn : id === 'tilt' ? person.seenTilt : 0);
    this.zero ??= def.channels.map((c, i) => (c.range === 'angle' ? seen(c.id) - values[i]! : 0));
    return values.map((x, i) => (def.channels[i]!.range === 'angle' ? (((x + this.zero![i]!) % TURN) + TURN) % TURN : x));
  }

  /** The player got up, or sat down: the next hands begin anew. */
  moved(): void {
    this.zero = null;
    this.offered = null;
  }

  // ------------------------------------------------------------------------------------------------------------ the picture

  /** Everybody in the island, where the replica has them; `lag`: how far before its tick the picture stands, s. */
  people(s: SimSnapshot, lag: number): readonly PersonSnapshot[] {
    const island = this.h.island();
    if (island === null || island.persons.length === 0) return NOBODY;
    return island.persons.flatMap(({ person }) => this.somebody(person as Person, island, s, lag) ?? []);
  }

  private somebody(person: Person, island: Island, s: SimSnapshot, lag: number): PersonSnapshot | null {
    const own = person.account === this.h.accountId;
    const root = this.rootOf(person.frame, s);
    if (root === null) return null;
    const { p, ahead, up, heading, pitch } = this.stance(person, island, lag, own);
    const pose: Pose = { p, q: quat.fromBasis(ahead, v3.cross(up, ahead), up) };
    const poseRoot = by(root, pose);
    const entry = this.h.entry(person.id);
    const { helmet, lamp, tool, hurt, suit } = person.body;
    const seat = person.mode === 'station' ? person.hold : null;
    return {
      id: person.id, name: entry?.name ?? this.h.callsignOf(person.account) ?? '', own, mode: person.mode, frame: person.frame, poseRoot, velocity: { ...person.v }, look: entry?.look ?? {}, suit, helmet, heading, pitch,
      q: person.q && { ...pose.q }, felt: quat.rotateInv(poseRoot.q, this.feltAt(person.frame, poseRoot.p, s)), hold: person.hold && { ...person.hold }, station: seat && { key: seat.key, station: seat.item }, lamp, tool, hurt,
    };
  }

  /** Where somebody is drawn in their frame: on from their last step, as far as the picture is past it. */
  private stance(person: Person, island: Island, lag: number, own: boolean): { p: Vec3; ahead: Vec3; up: Vec3; heading: number; pitch: number } {
    const { up } = person;
    if (person.mode === 'station' && person.hold !== null) {
      const def = this.stationDef(person.frame, person.hold.item, island);
      if (def !== null) {
        const seatUp = v3.normalize(v3.fromTuple(def.up));
        return { p: v3.fromTuple(def.at), ahead: level(v3.fromTuple(def.look), seatUp), up: seatUp, heading: 0, pitch: 0 };
      }
    }
    const stride = cutStride(island.rate);
    const steps = (island.tick % stride) / stride - (lag * TICKS_PER_SECOND) / stride;
    const before = own && (person.mode === 'path' || person.mode === 'ladder') ? this.h.before(island.tick) : null;
    // (By a timed way nothing says how fast they go: they are drawn between their last two steps.)
    let p = before !== null && sameFrame(before.frame, person.frame) ? v3.lerp(before.p, person.p, Math.max(0, steps)) : v3.addScaled(person.p, person.v, steps / STEPS_PER_SECOND);
    const aside = own ? this.h.aside(island.tick) : null;
    if (aside !== null) p = v3.add(p, aside.move);
    // One's own look is the hand's of this very moment.
    const hands = own && this.zero !== null ? this.handsLook() : null;
    const look = hands === null ? person : { ...person, seenTurn: hands.turn };
    const pitch = hands === null ? person.pitch : Math.max(-32767, Math.min(32767, person.pitch + 2 * turned(person.seenTilt, hands.tilt)));
    let ahead = facing(look);
    if (aside !== null && aside.turn !== 0) ahead = quat.rotate(quat.fromAxisAngle(up, -aside.turn), ahead);
    const heading = ((((look.base + look.seenTurn) * STEP_ANGLE + (aside?.turn ?? 0)) % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
    return { p, ahead, up, heading, pitch: (pitch / 32767) * (Math.PI / 2) };
  }

  private handsLook(): { turn: number; tilt: number } | null {
    const place = this.place();
    if (place === null || place.station !== 0 || this.hands === null || this.hands.profile !== place.profile.number) return null;
    const values = this.looked(place.profile, this.hands.values);
    const at = (id: string): number => values[place.profile.def.channels.findIndex((c) => c.id === id)] ?? 0;
    return { turn: at('turn'), tilt: at('tilt') };
  }

  /** Who looks, in the picture `s` with its people; null: the player has no place in the island. */
  viewer(s: SimSnapshot, people: readonly PersonSnapshot[]): ViewerSnapshot | null {
    const island = this.h.island();
    if (island === null) return null;
    const seat = island.seatOf(this.h.accountId);
    const me = people.find((x) => x.own) ?? null;
    const person = me === null ? null : (island.person(this.h.accountId)!.person as Person);
    if (person === null && seat?.part == null) return null;
    const frame: FrameRef = person?.frame ?? { kind: 'part', craft: seat!.part!.craft, part: seat!.part!.part };
    const root = this.rootOf(frame, s);
    if (root === null) return null;
    const { bodyId } = island;
    const eye = person === null || me === null ? atRest() : this.eyeOf(person, me, root, island);
    const station = seat?.station ?? null;
    return {
      mode: 'ride',
      frame,
      eye,
      eyeRoot: by(root, eye),
      personId: person?.id ?? null,
      station: seat === null || seat.part === null || station === null || seat.profile === null ? null : {
        key: seat.part, station: station.station, profile: seat.profile.id, controls: { profile: station.controls.profile, values: [...station.controls.values] },
        applied: [...station.applied], drivers: [...station.drivers], level: station.level, setPoints: [...station.setPoints],
      },
      offers: person === null ? [] : this.offersNow(island, person),
      person: person === null || me === null ? null : { mode: person.mode, heading: this.compass(me.poseRoot, bodyId, s), pitch: me.pitch, k: person.k, body: { ...person.body }, zone: this.zoneOf(person, s), relative: person.mode === 'float' ? person.frame : null },
      next: null,
    };
  }

  private eyeOf(person: Person, me: PersonSnapshot, root: Pose, island: Island): Pose {
    if (person.mode === 'station' && person.hold !== null) {
      const def = this.stationDef(person.frame, person.hold.item, island);
      if (def !== null) return { p: v3.fromTuple(def.eye), q: looking(v3.normalize(v3.fromTuple(def.look)), v3.normalize(v3.fromTuple(def.up))) };
    }
    const body: Pose = { p: quat.rotateInv(root.q, v3.sub(me.poseRoot.p, root.p)), q: quat.mul(quat.conj(root.q), me.poseRoot.q) };
    const [ahead, up] = [quat.rotate(body.q, v3.unitX()), quat.rotate(body.q, v3.unitZ())];
    const over = this.h.rules()!.size.eye - hipsOver(person);
    // (Afloat the body comes after the head: what is left of the pitch is on its way.)
    // (Told by the shoulders and not by the look, which is along the body itself for who looks straight up or down.)
    return { p: v3.addScaled(body.p, up, over), q: quat.mul(looking(ahead, up), quat.fromAxisAngle(v3.unitX(), me.pitch)) };
  }

  /** Which way they face over the ground, rad clockwise from north. */
  private compass({ p, q }: Pose, bodyId: string, s: SimSnapshot): number {
    const body = s.bodies.find((b) => b.id === bodyId);
    if (body === undefined) return 0;
    const up = v3.normalize(v3.sub(p, body.rRoot));
    const north = v3.reject(quat.rotate(body.qFixedToRoot, v3.unitZ()), up);
    const ahead = quat.rotate(q, v3.unitX());
    const heading = Math.atan2(v3.dot(ahead, v3.cross(north, up)), v3.dot(ahead, north));
    return heading < 0 ? heading + 2 * Math.PI : heading;
  }

  /** What Use would do now: looked at when a step was taken, and seldom from a seat. */
  private offersNow(island: Island, person: Person): Offer[] {
    const every = person.mode === 'station' ? SEATED_EVERY : CONTROL_TICKS;
    const had = this.offered;
    if (had !== null && had.island === island && island.tick >= had.tick && island.tick - had.tick < every) return had.offers;
    const offers = island.offers(this.h.accountId, had?.offers[0] ?? null);
    this.offered = { tick: island.tick, island, offers };
    return offers;
  }

  private stationDef(frame: FrameRef, item: string, island: Island): ReturnType<typeof stationOf> {
    if (frame.kind !== 'part') return null;
    const vessel = island.members.find((m) => m.vessel.crafts.some((c) => c.craftId === frame.craft))?.vessel;
    const part = vessel?.parts.find((x) => x.instanceId === frame.part && vessel.crafts[x.craft]!.craftId === frame.craft);
    return stationOf(part?.def.form ?? null, item);
  }

  /** The room they are in, of the thing that carries them. */
  private zoneOf(person: Person, s: SimSnapshot): string | null {
    const { frame } = person;
    if (frame.kind !== 'part') return null;
    const vessel = s.vessels.find((v) => v.crafts.some((c) => c.id === frame.craft));
    const from = vessel === undefined ? null : this.rootOf(frame, s);
    if (vessel === undefined || from === null) return null;
    // (By the chest: the soles are on a sill as often as over it.)
    const chest = by(from, { p: v3.addScaled(person.p, person.up, CHEST - hipsOver(person)), q: quat.identity() }).p;
    for (const part of vessel.parts) {
      const form = part.craftId === frame.craft ? this.h.defs.parts[part.def]?.form : undefined;
      if (!form || form.zones.length === 0) continue;
      const at = by({ p: vessel.rRoot, q: vessel.q }, { p: part.localPos, q: part.localRot });
      const zone = zoneAt(form, quat.rotateInv(at.q, v3.sub(chest, at.p)), part.channels ?? null);
      if (zone !== '') return zone;
    }
    return null;
  }

  /** Where a frame is in the axes of the picture, a thing at home too; null: it is not to be seen from here. */
  rootOf(ref: FrameRef, s: SimSnapshot): Pose | null {
    if (ref.kind !== 'part') {
      const b = s.bodies.find((x) => x.id === ref.body);
      return b === undefined ? null : { p: b.rRoot, q: ref.kind === 'body' ? b.qFixedToRoot : quat.identity() };
    }
    const vessel = s.vessels.find((v) => v.crafts.some((c) => c.id === ref.craft));
    const seen = vessel?.parts.find((p) => p.craftId === ref.craft && p.instanceId === ref.part);
    if (vessel !== undefined && seen !== undefined) {
      const at = by({ p: vessel.rRoot, q: vessel.q }, { p: seen.localPos, q: seen.localRot });
      const form = this.h.defs.parts[seen.def]?.form;
      return ref.joint !== undefined && form?.joints.some((j) => j.id === ref.joint) ? by(at, jointPose(form, ref.joint, seen.channels ?? null, atRest())) : at;
    }
    const home = this.h.homes.at(ref.craft, s.ut * TICKS_PER_SECOND);
    const ground = home && s.bodies.find((x) => x.id === home.body);
    const part = home && this.h.homes.built(ref.craft)?.parts.find((p) => p.instanceId === ref.part);
    if (!home || !ground || !part) return null;
    const at = by({ p: ground.rRoot, q: ground.qFixedToRoot }, by(home, { p: part.pos, q: part.rot }));
    const { form } = part.def;
    return ref.joint !== undefined && form?.joints.some((j) => j.id === ref.joint) ? by(at, jointPose(form, ref.joint, channelsOf(part), atRest())) : at;
  }

  /** What a body feels at a place, m/s^2, both in the axes of the picture: the push of what carries them, else their weight. */
  private feltAt(ref: FrameRef, at: Vec3, s: SimSnapshot): Vec3 {
    if (ref.kind === 'orbit') return v3.zero();
    const vessel = ref.kind === 'part' ? s.vessels.find((v) => v.crafts.some((c) => c.id === ref.craft)) : undefined;
    if (vessel !== undefined) {
      const push = quat.rotate(vessel.q, vessel.properAccel);
      if (v3.len(push) > FELT) return push;
      if (vessel.translationMode === 'rails') return v3.zero();
    }
    const bodyId = vessel?.bodyId ?? (ref.kind === 'body' ? ref.body : this.h.homes.at(ref.craft, s.ut * TICKS_PER_SECOND)?.body);
    const body = s.bodies.find((b) => b.id === bodyId);
    if (body === undefined) return v3.zero();
    const out = v3.sub(at, body.rRoot);
    const r = v3.len(out);
    return v3.scale(out, this.h.frames.info(body.id).mu / (r * r * r));
  }

  /** The direction of the player from the middle of the island's body, in the axes that turn with it, for whoever keeps the ground there. */
  over(): { bodyId: string; dir: Vec3 } | null {
    const island = this.h.island();
    const person = this.onFoot();
    if (island === null || person === null) return null;
    const [at, ground] = [frameIn(island, person.frame), frameIn(island, { kind: 'body', body: island.bodyId })];
    if (at === null || ground === null) return null;
    return { bodyId: island.bodyId, dir: v3.normalize(quat.rotateInv(ground.r, v3.sub(v3.add(at.o, quat.rotate(at.r, person.p)), ground.o))) };
  }
}

/** The part of `a` across a unit `up`, of length 1. */
const level = (a: Vec3, up: Vec3): Vec3 => v3.normalize(v3.addScaled(a, up, -v3.dot(a, up)));

/** The axes of a view (+X right, +Y up, looking down -Z) of somebody who looks along `to`. */
function looking(to: Vec3, up: Vec3): Quat {
  const right = v3.normalize(v3.cross(to, up));
  return quat.fromBasis(right, v3.cross(right, to), v3.scale(to, -1));
}

/**
 * WHO IS SEEN ABOUT. Others are drawn a little in the past, between two places the server said, in the frame of what carries them, and
 * put on that frame as it is drawn now: whoever stands on a sailing deck stands on it, whatever the deck itself does in the picture.
 *
 * THEIR TIME IS THEIR STEPS (src/sim/person/presence.ts), thirty a second at any rate of the clock. A sample says where somebody is at the end
 * of a step and how they went in it, so it says where they were at its beginning as well: of a stream that names every other step nothing
 * between has to be guessed, and who stops, stops where they stopped.
 *
 * One's own body is not in the past: it is where the replica has it (./oneself.ts), and only where nobody foresees it as the others are.
 */
import type { FormDef, PartChannels } from '@/core/contracts/form';
import type { FrameRef, FrameState, Pose } from '@/core/contracts/frames';
import { type ClockState, TICKS_PER_SECOND } from '@/core/contracts/net';
import type { Person, PersonHold, PersonMode, PersonOp, PersonRules } from '@/core/contracts/person';
import type { PartSnapshot, SimSnapshot } from '@/core/contracts/sim';
import type { PersonSnapshot } from '@/core/contracts/viewer';
import type { PeopleMessage, PersonKeyMessage, PersonOpMessage, PersonsMessage } from '@/core/contracts/wire';
import { jointPose } from '@/core/form/pose';
import { zoneAt } from '@/core/form/zones';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { PERSON_MODES } from '@/net';
import { cutStride } from '@/sim/island';
import { sameFrame } from '@/sim/person/frames';
import { facing, faceAlong, headingOf } from '@/sim/person/heading';
import { gettingUp, stationOf } from '@/sim/person/hold';
import { ladderAt } from '@/sim/person/modes/ladder';
import { flagsOf, presenceAt, seenBy, STEPS_PER_SECOND } from '@/sim/person/presence';
import { TURN } from '@/sim/person/turns';
import { tickAt } from '../link/clock';
import type { FrameTable } from '../link/frames';
import type { Handlers } from '../link/handlers';
import type { DrawnFrames } from './frames';
import { Holds } from './holds';
import { by, type Stand } from './oneself';
import { between, Delay, Eased, placed, slide, within } from './tracks';

/** Drawn at least and at most so far behind the server, s. */
const BEHIND = { least: 0.12, most: 0.33 } as const;
/** Beyond the last word of them they go on for so many steps, and then stand. */
const ONWARD = 3;
/** Whoever stood and moves off stood until so many steps before the first word of it: the server says it with its next message. */
const SET_OFF = 2;
/** Kept of each. */
const KEPT = 32;
/** The speed the wire holds at says how fast somebody goes at least, m/s: from it nobody knows where they were a step before. */
const HELD = 12.7;
/** What people do of themselves: in any other mode something has them, and when that begins and ends is told or found otherwise. */
const LOOSE: ReadonlySet<PersonMode> = new Set<PersonMode>(['stand', 'air']);
/** After a lost line whoever was there stays in the picture for so long, ms, or until the server says who is there now. */
const AWAITED_MS = 2000;
/** Two frames drawn at different times part by this at most, m, when somebody goes from one to the other: further off they were put there. */
const LEAP = 12;
/** Up follows what is felt within about so long, s; under this, m/s^2, nothing is felt that says where down is. */
const LEANS = 0.2;
const FELT = 0.4;

type Entry = PersonsMessage['entries'][number];
type PartRef = Extract<FrameRef, { kind: 'part' }>;

interface Seat {
  ref: PartRef;
  item: string;
}

/** Somebody at an instant, in a frame. */
interface Stance {
  ref: FrameRef;
  mode: PersonMode;
  flags: number;
  /** In `ref`, from the middle of a body and not from an anchor. */
  p: Vec3;
  v: Vec3;
  heading: number;
  pitch: number;
  /** As a pose of the picture has it: x ahead. */
  q: Quat | null;
  /** Null: they are in none, or it was not said yet in which. */
  seat: Seat | null;
}

/** Where somebody was at the end of a step. */
interface Mark extends Stance {
  presence: number;
}

interface One {
  entry: Entry;
  marks: Mark[];
  /** The one they were last said to go to. */
  seat: Seat | null;
  holds: Holds;
  delay: Delay;
  /** The step they are drawn at; null: not yet. */
  at: number | null;
  /** So far behind the server's time that is, s. */
  behind: number;
  eased: Eased;
  /** As they were seen last, in their frame, and how they went there. */
  drawn: { ref: FrameRef; seated: boolean; pose: Pose; v: Vec3 } | null;
  up: { ref: FrameRef; v: Vec3 } | null;
  /** Up-time of this page at which they go when nobody names them again. */
  untilMs: number | null;
}

export interface PeopleHost {
  readonly accountId: string;
  readonly table: FrameTable;
  readonly places: DrawnFrames;
  form(partDef: string): FormDef | null;
  /** The rules people move by; absent where nobody walks. */
  rules(): PersonRules | undefined;
  /** The clock of what is seen, as it is in force; null: not told yet. */
  clock(): ClockState | null;
  upNow(): number;
  now(): number;
  /** m/s^2 at so far from the middle of a body. */
  gravity(bodyId: string, r: number): number;
  /** What somebody stands on that is no vessel of the picture: a part of a town, or of a thing at home. */
  stands(ref: PartRef, s: SimSnapshot): Stand | null;
}

const PLACE = { p: v3.zero(), q: quat.identity() };
/** `b` in the axes of `a`. */
/** An attitude of somebody afloat (x right, y ahead) as the picture has it (x ahead, y left). */
const aheadIsX = (q: Quat | null): Quat | null => q && quat.mul(q, quat.fromAxisAngle(v3.unitZ(), Math.PI / 2));
const inside = (a: Pose, b: Pose): Pose => ({ p: quat.rotateInv(a.q, v3.sub(b.p, a.p)), q: quat.mul(quat.conj(a.q), b.q) });
const still = (p: Vec3, q: Quat): { p: Vec3; q: Quat; v: Vec3; w: Vec3 } => ({ p, q, v: v3.zero(), w: v3.zero() });
const stateOf = ({ p, q }: Pose): FrameState => ({ o: p, r: q, v: v3.zero(), w: v3.zero() });

export class PeopleSeen {
  readonly handlers: Pick<Handlers, 'persons' | 'people' | 'personOp'> = { persons: (m) => this.persons(m), people: (m) => this.people(m), personOp: (m) => this.op(m) };
  private readonly slots = new Map<number, string>();
  private readonly all = new Map<string, One>();
  private drawnMs: number | null = null;
  /** Of the last picture. */
  last: readonly PersonSnapshot[] = [];

  constructor(private readonly h: PeopleHost) {}

  // ------------------------------------------------------------------------------------------------ what the server says

  /** The socket is another one: its numbers mean nothing yet, and whoever was there is there until it is said who is. */
  anew(): void {
    this.slots.clear();
    for (const one of this.all.values()) one.untilMs ??= this.h.now() + AWAITED_MS;
  }

  clear(): void {
    this.slots.clear();
    this.all.clear();
  }

  private persons(m: PersonsMessage): void {
    for (const entry of m.entries) {
      const before = this.slots.get(entry.slot);
      if (before !== undefined && before !== entry.id) {
        this.slots.delete(entry.slot);
        this.all.delete(before);
      }
      if (entry.id === '') continue;
      for (const [slot, id] of this.slots) if (id === entry.id && slot !== entry.slot) this.slots.delete(slot);
      this.slots.set(entry.slot, entry.id);
      const known = this.all.get(entry.id);
      if (known) {
        known.entry = entry;
        known.untilMs = null;
      } else this.all.set(entry.id, { entry, marks: [], seat: null, holds: new Holds(), delay: new Delay(BEHIND.least, BEHIND.most), at: null, behind: BEHIND.least, eased: new Eased(), drawn: null, up: null, untilMs: null });
    }
  }

  private inSlot(slot: number): One | null {
    return this.all.get(this.slots.get(slot) ?? '') ?? null;
  }

  private people(m: PeopleMessage): void {
    const now = this.presence();
    for (const s of m.samples) {
      const one = this.inSlot(s.slot);
      const ref = this.h.table.ref(s.frame);
      if (one === null || ref === null) continue;
      const newest = one.marks.at(-1);
      // (How late the next word comes is asked only while there is one with every message.)
      if (now !== null && newest !== undefined && moves(newest)) one.delay.note((now - newest.presence) / STEPS_PER_SECOND, this.h.now());
      const mode = PERSON_MODES[s.mode]!;
      const p = s.p === null ? v3.zero() : v3.add(this.h.table.anchor(s.frame) ?? v3.zero(), s.p);
      mark(one, { presence: m.presence, ref, mode, flags: s.flags, p, v: s.v ?? v3.zero(), heading: s.heading, pitch: s.pitch, q: aheadIsX(s.q), seat: mode === 'station' ? one.seat : null });
    }
  }

  /** The server's word on one's own body: all there is of it while nobody foresees it. */
  body({ person, presence }: PersonKeyMessage): void {
    const one = this.all.get(person.id);
    if (one === undefined || person.mode === 'station') return;
    const { frame: ref, mode, body, p, pitch, q } = person;
    mark(one, { presence, ref, mode, flags: flagsOf(body), p, v: v3.zero(), heading: headingOf(person), pitch, q: aheadIsX(q), seat: null });
  }

  private op({ slot, tick, body }: PersonOpMessage): void {
    const one = this.inSlot(slot);
    const clock = this.h.clock();
    if (one === null || clock === null) return;
    const presence = Math.floor(presenceAt(clock, tick) + 1e-6);
    const last = one.marks.at(-1);
    const put = (o: Extract<PersonOp, { p: Vec3 }>, mode: PersonMode, v = v3.zero()): void =>
      mark(one, { presence, ref: o.frame, mode, flags: last?.flags ?? 0, p: o.p, v, heading: last?.heading ?? 0, pitch: last?.pitch ?? 0, q: null, seat: null });
    switch (body.op) {
      case 'frame':
        // (Who is in a seat goes where it goes. And how somebody afloat is turned the next sample says, and this does not.)
        if (last?.mode !== 'station' && (last?.q ?? null) === null) put(body, last?.mode ?? 'stand', body.v);
        return;
      case 'station': {
        const ref: PartRef = { kind: 'part', craft: body.key.craft, part: body.key.part };
        one.seat = { ref, item: body.item };
        const there = Math.floor(presenceAt(clock, body.from) + 1e-6);
        // (They are on their way for a while yet, and the samples say where.)
        if (there > presence) one.holds.begins({ from: presence, hold: { key: body.key, item: body.path, s: 0, then: { do: 'station', item: body.item, number: body.station }, length: (there - presence) / STEPS_PER_SECOND } });
        else mark(one, { presence, ref, mode: 'station', flags: last?.flags ?? 0, p: v3.zero(), v: v3.zero(), heading: 0, pitch: 0, q: null, seat: one.seat });
        return;
      }
      case 'leave':
        // (Where they are from now on the next sample says: on a way out that ends at the place named here, or there at once.)
        if (one.seat !== null) one.holds.begins({ from: presence, key: { craft: one.seat.ref.craft, part: one.seat.ref.part }, item: one.seat.item, to: body.p });
        one.seat = null;
        return;
      case 'woke':
        one.seat = null;
        one.marks = [];
        one.at = one.drawn = null;
        one.holds.begins({ from: presence, hold: gettingUp(this.h.rules()?.wake) });
        put(body, 'path');
        return;
      default:
        // (How badly they are hurt, and that they lie there, is in the samples.)
    }
  }

  // ------------------------------------------------------------------------------------------------ the picture

  /** The step the server's people are at now; null: nobody knows the time. */
  private presence(): number | null {
    const c = this.h.clock();
    return c && presenceAt(c, tickAt(c, this.h.upNow()));
  }

  /** Everybody, on the ships and the ground of the picture `s` as it is. `own`: one's own body in it; null: nobody foresees it. */
  snapshot(s: SimSnapshot, own: PersonSnapshot | null): PersonSnapshot[] {
    const nowMs = this.h.now();
    const clock = this.h.clock();
    const now = this.presence();
    const dt = this.drawnMs === null ? 0 : Math.max(0, nowMs - this.drawnMs) / 1000;
    this.drawnMs = nowMs;
    const out: PersonSnapshot[] = own === null ? [] : [own];
    for (const [id, one] of this.all) {
      if (one.untilMs !== null && nowMs > one.untilMs) {
        this.all.delete(id);
        continue;
      }
      const mine = one.entry.account === this.h.accountId;
      if (mine && own !== null) {
        this.foreseen(one, own, s);
        continue;
      }
      const seen = now === null || clock === null ? null : this.told(one, s, now, clock, dt, nowMs);
      if (seen !== null) out.push({ ...seen, own: mine });
    }
    this.last = out;
    return out;
  }

  /** The people of the last picture, with one's own body as it is now. */
  peek(own: PersonSnapshot | null): PersonSnapshot[] {
    return own === null ? [...this.last] : [own, ...this.last.filter((x) => !x.own)];
  }

  private told(one: One, s: SimSnapshot, now: number, clock: ClockState, dt: number, nowMs: number): PersonSnapshot | null {
    if (one.marks.length === 0) return null;
    // Where they are drawn goes on evenly, whatever becomes of the count at a change of rate, and slides to where it should be.
    const due = one.delay.seconds(nowMs);
    const pace = (TICKS_PER_SECOND * clock.rate) / cutStride(clock.rate);
    const behind = one.at === null ? due : (now - (one.at + pace * dt)) / STEPS_PER_SECOND;
    one.behind = Math.abs(behind - due) > 1 ? due : slide(behind, due, dt);
    one.at = now - one.behind * STEPS_PER_SECOND;
    const stance = this.stanceAt(one, one.at, clock);
    return stance && this.shown(one, stance, s, dt, nowMs);
  }

  /** One's own body is where the replica has it: from there it goes on when nobody foresees it any more. */
  private foreseen(one: One, { frame: ref, mode, poseRoot, velocity }: PersonSnapshot, s: SimSnapshot): void {
    const root = frameRoot(ref, s, this.h);
    one.at = one.up = null;
    one.eased = new Eased();
    one.drawn = root && { ref, seated: mode === 'station', pose: inside(root.pose, poseRoot), v: { ...velocity } };
  }

  /** Where they were at the step `at`, which may be between two. */
  private stanceAt(one: One, at: number, clock: ClockState): Stance | null {
    const { marks } = one;
    let i = marks.length - 1;
    while (i > 0 && marks[i]!.presence > at) i--;
    const a = marks[i]!;
    const b = marks[i + 1];
    if (at <= a.presence) return a;
    if (b === undefined) return { ...a, p: v3.addScaled(a.p, a.v, Math.min(ONWARD, at - a.presence) / STEPS_PER_SECOND), v: at - a.presence > ONWARD ? v3.zero() : a.v };
    if (a.mode === 'station') return a;
    if (b.mode === 'station') return { ...a, v: v3.zero() };
    // (A place on the feet is told by the soles and one afloat by the hips: there is no way from the one to the other. Nor is there one
    // to what hands take hold of: that is done at one stroke.)
    if ((a.q === null) !== (b.q === null) || (b.mode === 'ladder' && a.mode !== 'ladder' && a.mode !== 'path')) return { ...a, p: v3.addScaled(a.p, a.v, (at - a.presence) / STEPS_PER_SECOND) };
    const from = this.into(a, b, clock);
    // (Nobody knows where the two frames were: they are in the first until they are in the second.)
    if (from === null) return a;
    return along(from, b, at);
  }

  /** A mark as the frame of the next one has it, both frames being where they were then. */
  private into(m: Mark, { ref, heading, q }: Mark, clock: ClockState): Mark | null {
    if (sameFrame(m.ref, ref)) return m;
    const { places } = this.h;
    const tick = places.tick + (m.presence - presenceAt(clock, places.tick)) * cutStride(clock.rate);
    const [f, g] = [places.near(m.ref, tick), places.near(ref, tick)];
    if (f === null || g === null) return null;
    const there = within(g, placed(f, { p: m.p, v: m.v, q: quat.identity(), w: v3.zero() }));
    return { ...m, ref, p: there.p, v: there.v, heading, q };
  }

  private shown(one: One, stance: Stance, s: SimSnapshot, dt: number, nowMs: number): PersonSnapshot | null {
    const seat = stance.mode === 'station' ? (stance.seat ?? one.seat) : null;
    const seated = seat !== null;
    // (Which seat they are in is on its way.)
    if (stance.mode === 'station' && !seated) return null;
    const ref = seat?.ref ?? stance.ref;
    const root = frameRoot(ref, s, this.h);
    if (root === null) return null;
    let { p } = stance;
    let { heading } = stance;
    const def = seat === null ? null : stationOf(root.form, seat.item);
    if (def !== null) {
      p = v3.fromTuple(def.at);
      one.up = { ref, v: v3.normalize(v3.fromTuple(def.up)) };
      heading = headingAlong(ref, one.up.v, v3.fromTuple(def.look));
    } else this.stands(one, ref, stance, root, s, dt);
    const placedAt = { ...stance, ref, p, heading };
    const pose: Pose = { p, q: stance.q ?? standing(placedAt, one.up!.v) };
    this.ease(one, ref, seated, pose, root, s, dt, nowMs);
    const eased = one.eased.onto(still(pose.p, pose.q), nowMs);
    one.drawn = { ref, seated, pose: { p: eased.p, q: eased.q }, v: seated ? v3.zero() : stance.v };
    const snapshot = this.worded(one, placedAt, by(root.pose, eased), root);
    const rules = this.h.rules();
    if (seat === null) return rules === undefined ? snapshot : { ...snapshot, ...one.holds.of(placedAt, one.at!, one.marks, { form: root.form, up: one.up!.v, rules }) };
    const key = { craft: seat.ref.craft, part: seat.ref.part };
    return { ...snapshot, hold: { key, item: seat.item, s: 0 }, station: { key, station: seat.item } };
  }

  /** Two frames are drawn at different times, and a seat is not where somebody stood: who goes from one to the other does not leap, and nor do they stop for a picture. */
  private ease(one: One, ref: FrameRef, seated: boolean, pose: Pose, root: Root, s: SimSnapshot, dt: number, nowMs: number): void {
    const was = one.drawn;
    if (was === null || (was.seated === seated && sameFrame(was.ref, ref))) return;
    const old = sameFrame(was.ref, ref) ? root : frameRoot(was.ref, s, this.h);
    if (old === null) return;
    const here = inside(root.pose, by(old.pose, { ...was.pose, p: v3.addScaled(was.pose.p, was.v, dt) }));
    one.eased = new Eased();
    // (They turn to a seat all the way to it, so they look ahead as soon as they are in it: the look they had before it is over.)
    if (v3.dist(here.p, pose.p) <= LEAP) one.eased.from(was.seated === seated ? here : { p: here.p, q: pose.q }, pose, nowMs);
  }

  /**
   * Which way is up for them, as the people of an island have it: that of the ladder, of the room or the deck, else against what is felt.
   * Afloat they say it themselves; and whoever goes along a line keeps the one they took hold with.
   */
  private stands(one: One, ref: FrameRef, { p, mode, q }: Stance, root: Root, s: SimSnapshot, dt: number): void {
    if (q !== null) {
      one.up = { ref, v: quat.rotate(q, v3.unitZ()) };
      return;
    }
    const was = this.upBefore(one, ref, root, s);
    const rules = this.h.rules();
    const on = mode !== 'ladder' || root.form === null || ref.kind !== 'part' || rules === undefined ? null : ladderAt(root.form, ref.joint, p, rules)?.l;
    const to = on ? v3.normalize(v3.sub(v3.fromTuple(on.to), v3.fromTuple(on.from))) : ((mode === 'path' || mode === 'ladder' ? was : null) ?? upIn(ref, p, root) ?? was ?? v3.unitZ());
    if (was === null) one.up = { ref, v: to };
    else {
      const mean = v3.addScaled(was, v3.sub(to, was), Math.min(1, dt / LEANS));
      one.up = { ref, v: v3.lenSq(mean) > 1e-6 ? v3.normalize(mean) : to };
    }
  }

  /** The up they were last drawn with, in the frame they are in now. */
  private upBefore(one: One, ref: FrameRef, root: Root, s: SimSnapshot): Vec3 | null {
    if (one.up === null || sameFrame(one.up.ref, ref)) return one.up && one.up.v;
    const old = frameRoot(one.up.ref, s, this.h);
    return old && quat.rotateInv(root.pose.q, quat.rotate(old.pose.q, one.up.v));
  }

  private worded(one: One, { ref, mode, flags, v, heading, pitch, q }: Stance, poseRoot: Pose, root: Root): PersonSnapshot {
    const { id, name, look, suit } = one.entry;
    const { helmet, lamp, hurt } = seenBy(flags);
    return {
      id, name, look, suit, own: false, mode, frame: ref, poseRoot, velocity: { ...v }, helmet, lamp, hurt, tool: null, q: q && { ...q }, hold: null, station: null,
      heading: (((heading % TURN) + TURN) % TURN) * ((2 * Math.PI) / TURN), pitch: (pitch / 32767) * (Math.PI / 2), felt: quat.rotateInv(poseRoot.q, root.felt(poseRoot.p)),
    };
  }
}

// ---------------------------------------------------------------------------------------------------------------- marks

const moves = (m: Mark): boolean => m.v.x !== 0 || m.v.y !== 0 || m.v.z !== 0;

/** In its place among the others: what befell somebody and where they went come by different ways. */
function mark(one: One, m: Mark): void {
  const { marks } = one;
  let i = marks.length;
  while (i > 0 && marks[i - 1]!.presence > m.presence) i--;
  if (i > 0 && marks[i - 1]!.presence === m.presence) marks[i - 1] = m;
  else marks.splice(i, 0, m);
  if (marks.length > KEPT) marks.splice(0, marks.length - KEPT);
}

/** Between two marks of one frame. */
function along(a: Mark, b: Mark, at: number): Stance {
  const u = (at - a.presence) / (b.presence - a.presence);
  const turned = (((b.heading - a.heading + TURN / 2) % TURN) + TURN) % TURN - TURN / 2;
  const looks = { heading: a.heading + u * turned, pitch: a.pitch + u * (b.pitch - a.pitch), q: a.q && b.q && quat.slerp(a.q, b.q, u), seat: null };
  const { ref } = b;
  const { mode, flags } = a;
  const fast = Math.max(Math.abs(b.v.x), Math.abs(b.v.y), Math.abs(b.v.z)) >= HELD;
  // The last step before `b` began here: that much is known.
  const knee = { presence: Math.max(a.presence, b.presence - 1), p: fast ? b.p : v3.addScaled(b.p, b.v, -1 / STEPS_PER_SECOND) };
  if (fast || knee.presence === a.presence) return { ref, mode, flags, ...straight(a, b, at), ...looks };
  // (Who stands at the end of a step that was level has landed before it, and who is in the air has left the ground.)
  if (at >= knee.presence) return { ref, mode: LOOSE.has(a.mode) && LOOSE.has(b.mode) ? b.mode : mode, flags, ...straight(knee, b, at), ...looks };
  const start = moves(a) ? a : { ...a, presence: Math.max(a.presence, knee.presence - (SET_OFF - 1)) };
  if (at <= start.presence) return { ref, mode, flags, p: a.p, v: v3.zero(), ...looks };
  const steps = knee.presence - start.presence;
  if (steps <= 1 || !moves(a)) return { ref, mode, flags, ...straight(start, knee, at), ...looks };
  const m = between({ ...still(a.p, PLACE.q), v: a.v }, { ...still(knee.p, PLACE.q), v: b.v }, steps / STEPS_PER_SECOND, (at - start.presence) / steps);
  return { ref, mode, flags, p: m.p, v: m.v, ...looks };
}

function straight(a: { presence: number; p: Vec3 }, b: { presence: number; p: Vec3 }, at: number): { p: Vec3; v: Vec3 } {
  const steps = b.presence - a.presence;
  return { p: v3.lerp(a.p, b.p, (at - a.presence) / steps), v: v3.scale(v3.sub(b.p, a.p), STEPS_PER_SECOND / steps) };
}

// ---------------------------------------------------------------------------------------------------------------- frames

interface Root {
  /** The frame in the axes of the picture. */
  pose: Pose;
  form: FormDef | null;
  /** What it is a part of, itself first, as far as people can be inside of it: none of what is no part. */
  rooms(): { pose: Pose; form: FormDef; channels: PartChannels | null }[];
  /** What a body in it feels at a place, m/s^2, both in the axes of the picture. */
  felt(at: Vec3): Vec3;
}

/** Where a frame is in the picture; null: what it is part of is not in it. */
function frameRoot(ref: FrameRef, s: SimSnapshot, h: PeopleHost): Root | null {
  const weight = (bodyId: string, at: Vec3): Vec3 => {
    const b = s.bodies.find((x) => x.id === bodyId);
    const out = b === undefined ? v3.unitZ() : v3.sub(at, b.rRoot);
    return v3.scale(v3.normalize(out), h.gravity(bodyId, v3.len(out)));
  };
  if (ref.kind !== 'part') {
    const b = s.bodies.find((x) => x.id === ref.body);
    if (b === undefined) return null;
    return { pose: { p: b.rRoot, q: ref.kind === 'body' ? b.qFixedToRoot : quat.identity() }, form: null, rooms: () => [], felt: (at) => (ref.kind === 'body' ? weight(ref.body, at) : v3.zero()) };
  }
  const vessel = s.vessels.find((v) => v.crafts.some((c) => c.id === ref.craft));
  const part = vessel?.parts.find((p) => p.craftId === ref.craft && p.instanceId === ref.part);
  const moved = ({ pose, form, channels }: Omit<Stand, 'body'>): Pose =>
    ref.joint !== undefined && form?.joints.some((j) => j.id === ref.joint) ? by(pose, jointPose(form, ref.joint, channels, { p: v3.zero(), q: quat.identity() })) : pose;
  if (vessel === undefined || part === undefined) {
    const on = h.stands(ref, s);
    if (on === null) return null;
    const { form } = on;
    return { pose: moved(on), form, rooms: () => (form === null ? [] : [{ ...on, form }]), felt: (at) => weight(on.body, at) };
  }
  const own = { p: vessel.rRoot, q: vessel.q };
  const placeOf = (x: PartSnapshot): Omit<Stand, 'body'> => ({ pose: by(own, { p: x.localPos, q: x.localRot }), form: h.form(x.def), channels: x.channels ?? null });
  const on = placeOf(part);
  const pushed = quat.rotate(vessel.q, vessel.properAccel);
  // (Of a craft of somebody else nobody says what is felt in it: on the ground it is its weight, and off it nothing.)
  const falls = vessel.translationMode === 'rails';
  const rooms = (): ReturnType<Root['rooms']> => [on, ...vessel.parts.filter((x) => x.craftId === part.craftId && x !== part).map(placeOf)].flatMap(({ form, ...x }) => (form === null ? [] : [{ ...x, form }]));
  return { pose: moved(on), form: on.form, rooms, felt: (at) => (v3.len(pushed) > FELT ? pushed : falls ? v3.zero() : weight(vessel.bodyId, at)) };
}

/** Null: nothing says which way is up there. */
function upIn(ref: FrameRef, p: Vec3, root: Root): Vec3 | null {
  if (ref.kind !== 'part') return v3.lenSq(p) > 0 ? v3.normalize(p) : null;
  const at = by(root.pose, { p, q: PLACE.q });
  const felt = root.felt(at.p);
  const pull = v3.len(felt);
  const against = quat.rotateInv(root.pose.q, felt);
  for (const { pose, form, channels } of root.rooms()) {
    if (form.zones.length === 0) continue;
    const id = zoneAt(form, quat.rotateInv(pose.q, v3.sub(at.p, pose.p)), channels);
    if (id === '') continue;
    const { up } = form.zones.find((z) => z.id === id)!;
    const floor = up === null ? null : v3.normalize(quat.rotateInv(root.pose.q, quat.rotate(pose.q, v3.fromTuple(up))));
    // (Where the weight goes another way than the floor, people stand by their weight.)
    if (floor !== null && (pull <= FELT || v3.dot(floor, against) > 0.7 * pull)) return floor;
    break;
  }
  return pull > FELT ? v3.scale(against, 1 / pull) : null;
}

// ---------------------------------------------------------------------------------------------------------------- the body

const looking = (ref: FrameRef, up: Vec3, heading: number): Person => ({ frame: ref, up, base: Math.round(heading), seenTurn: 0 }) as Person;

/** Upright on their feet: x ahead, y left, z up. */
function standing({ ref, heading }: Stance, up: Vec3): Quat {
  const ahead = facing(looking(ref, up, heading));
  return quat.fromBasis(ahead, v3.cross(up, ahead), up);
}

function headingAlong(ref: FrameRef, up: Vec3, ahead: Vec3): number {
  const p = looking(ref, up, 0);
  faceAlong(p, ahead);
  return headingOf(p);
}

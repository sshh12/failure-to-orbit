/**
 * WHO IS ABOUT, ON FOOT OR IN A SEAT, as one session is told it:
 *
 *   persons     once: who came into sight and how they look, and whose number is free again (an entry with no id);
 *   personOp    what changed somebody's place at one stroke: another floor, a seat taken or left, a fall, waking up;
 *   people      again and again: where those are who move, in the frame of what carries them, the near ones most often;
 *   personKey   once a second: the session's own body on its feet, whole, against which its page measures what it foresaw.
 *
 * WHO STANDS STILL COSTS NEXT TO NOTHING: their place is said a few times, for the message is one that a later one may replace, and
 * then once a second. Who sets off again is said with the next message, however far away they are.
 *
 * A ROOM NOTHING LEADS OUT OF NOW IS NOBODY'S BUSINESS OUTSIDE: of who is in one, only those aboard the same ship or in the same town
 * hear anything.
 */
import type { FrameRef } from '@/core/contracts/frames';
import type { BodyId } from '@/core/contracts/defs';
import type { PartKey, PersonId } from '@/core/contracts/ids';
import type { Person, PersonMode, PersonOp } from '@/core/contracts/person';
import type { FramesMessage, PeopleMessage, PersonKeyMessage, PersonOpMessage, PersonsMessage } from '@/core/contracts/wire';
import { channelValue, jointPose } from '@/core/form/pose';
import { zoneAt } from '@/core/form/zones';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { airWays, shutBy } from '@/sim/assembly/reach';
import type { Assembly, Gate, ReachInput } from '@/sim/assembly/types';
import { cutStride, frameIn, lastStep } from '@/sim/island';
import { channelsAt, doorOf } from '@/sim/island/joints';
import { chestOf } from '@/sim/person/afloat';
import { clonePerson } from '@/sim/person/codec';
import { handOver } from '@/sim/person/frames';
import { headingOf } from '@/sim/person/heading';
import { attitudeOf, flagsOf, presenceAt, STEPS_PER_SECOND } from '@/sim/person/presence';
import { makeOrbit, propagate } from '@/sim/orbit';
import type { Vessel } from '@/sim/vessel';
import type { FrameTable } from './frameTable';
import type { HostedIsland, UniverseHost } from './host';
import type { Interests } from './interest';
import type { NearView } from './near';
import { clockWith } from './persons';
import { TPS } from './records';

/** Nobody further off than this is told of, m; whoever is told of already, until they are so much further. */
const REACH = 1500;
const LOST = 1600;
/** So far off, m, somebody who moves is said at least so long after the last time, ms; nearer than the first with every message. */
const TIERS = [
  { from: 60, everyMs: 95 },
  { from: 300, everyMs: 240 },
] as const;
/** Whoever stands still is said so often at the pace of who moves, and then once in so long, ms. */
const SAID_STILL = 3;
const STILL_MS = 1000;
const KEY_MS = 1000;
/** Numbers a session has for people. */
const SLOTS = 64;
/** A place on a body is told within this of its anchor, m; the short numbers end a little further out. */
const ANCHOR_REACH = 400;
const GRID_REACH = 520;
/** Whether a room is shut is looked at so often, ms. */
const ROOMS_MS = 200;
/** Who stands in an island that is a little behind the others of its clock is said where they will be by then, for no longer than this, s. */
const AHEAD = 0.25;

type Body = Omit<Person, 'values'>;
type Sample = PeopleMessage['samples'][number];

/** Somebody who is about, as everybody of one pass is told of them. */
interface Here {
  id: PersonId;
  account: string;
  name: string;
  look: Record<string, string>;
  person: Body;
  /** Null: nobody steps them. */
  island: HostedIsland | null;
  /** The time of their clock: where they are in the world, and how the doors about them stand, is of then. */
  now: number;
  /** The tick `person` is of: that of their island, or the clock's while nothing in it moves. */
  stands: number;
  /** When their last step ended, and how they went in it, m/s in their frame. */
  tick: number;
  presence: number;
  v: Vec3;
  /** Changes whenever they are somewhere else, or look another way. */
  stamp: number;
  /** Who they are and how they look, as text. */
  card: string;
  /** In the axes of the body. */
  at: Vec3;
  /** The ship or the town they are in or on; null: neither. */
  aboard: string | null;
  /** They are in a room nothing leads out of; not there: nobody asked in this pass. */
  shut?: boolean;
}

/** Of a frame, in those of the body. */
interface Axes {
  p: Vec3;
  q: Quat;
}

interface Was {
  stamp: number;
  frame: string;
  mode: PersonMode;
  p: Vec3;
  heading: number;
  pitch: number;
  q: Quat | null;
  flags: number;
  seenMs: number;
}

const NOBODY: Omit<PersonsMessage['entries'][number], 'slot'> = { id: '', account: '', name: '', look: {}, suit: null };
const seatName = (key: PartKey, item: string): string => `${key.craft}/${key.part}/${item}`;
const nameOf = (f: FrameRef): string => (f.kind === 'part' ? `${f.craft}/${f.part}/${f.joint ?? ''}` : `${f.kind}:${f.body}`);

/** EVERYBODY THERE IS, gathered once for all sessions of a pass. */
export class Crowd {
  private pass: number | null = null;
  private readonly lists = new Map<string, readonly Here[]>();
  private readonly was = new Map<PersonId, Was>();
  private readonly shut = new Map<string, { atMs: number; assembly: Assembly; rooms: ReadonlySet<string> }>();
  private stamps = 0;

  /** `interests`: whoever looks has their place at its tick, and so has everybody here. */
  constructor(
    private readonly host: UniverseHost,
    private readonly interests: Interests,
  ) {}

  /** Everything asked until the next call is of one pass (`Interests.begin`). */
  begin(pass: number | null): void {
    if (pass !== null && pass === this.pass) return;
    this.pass = pass;
    this.lists.clear();
    const { up, persons } = this.host.u;
    for (const [id, w] of this.was) if (up - w.seenMs > STILL_MS && !persons.has(id)) this.was.delete(id);
    for (const [id, s] of this.shut) if (up - s.atMs > STILL_MS) this.shut.delete(id);
  }

  /** Who is about a body on a clock. */
  about(bodyId: BodyId, clockId: string): readonly Here[] {
    const key = `${clockId}|${bodyId}`;
    let list = this.lists.get(key);
    if (list === undefined) this.lists.set(key, (list = this.gather(bodyId, clockId)));
    return list;
  }

  private gather(bodyId: BodyId, clockId: string): Here[] {
    const { host } = this;
    const { u } = host;
    const clock = u.clocks.get(clockId);
    if (clock === undefined) return [];
    const out: Here[] = [];
    const had = new Set<PersonId>();
    const now = this.interests.tickOf(clockId);
    for (const h of host.islands.values()) {
      if (h.clockId !== clockId || h.island.persons.length === 0) continue;
      const { island } = h;
      const frames = new Map<string, Axes | null>();
      const stride = cutStride(island.rate);
      // (An island in which nothing moves is left where it is for a while. Everybody in it is then as they were.)
      const rests = island.tick < now && island.everybodyRests() && island.queued().length === 0;
      const last = Math.floor((rests ? now : island.tick) / stride) * stride;
      for (const { person } of island.persons) {
        had.add(person.id);
        const name = nameOf(person.frame);
        let f = frames.get(name);
        // (Each who falls free goes their own way.)
        if (f === undefined || person.frame.kind === 'orbit') frames.set(name, (f = island.bodyId === bodyId ? this.axesOf(h, person, now) : null));
        if (f === null) continue;
        const step = rests ? null : lastStep(island, person.account);
        const tick = step?.tick ?? last;
        const v = rests ? v3.zero() : (step?.v ?? person.v);
        out.push(this.here(person, h, { now, stands: rests ? now : island.tick, tick }, presenceAt(clock, tick), v, v3.add(f.p, quat.rotate(f.q, person.p))));
      }
    }
    for (const [id, rec] of u.persons) {
      // (Who has gone, and is in no island, is a document and stands nowhere.)
      if (had.has(id) || rec.goneUpMs !== null || clockWith(u, rec)?.id !== clockId) continue;
      const place = u.present?.whereIs(id);
      if (place?.bodyId !== bodyId) continue;
      out.push(this.here(rec.doc, null, { now, stands: now, tick: now }, presenceAt(clock, now), v3.zero(), place.p));
    }
    return out;
  }

  /** Where the frame somebody is in is at `now`, in the axes of the body: an island may stand a little behind its clock, and a ship goes far in that while. Null: it is not there. */
  private axesOf(h: HostedIsland, { frame, p, v }: Body, now: number): Axes | null {
    const { host } = this;
    const { island } = h;
    const ground = host.frames.orientAt(island.bodyId, now / TPS);
    const turned = ({ r, q }: { r: Vec3; q: Quat }): Axes => ({ p: quat.rotateInv(ground, r), q: quat.mul(quat.conj(ground), q) });
    if (frame.kind === 'orbit') {
      const at = propagate(makeOrbit(frame.body, host.u.system.body(frame.body).mu, p, v, island.ut), now / TPS);
      return turned({ r: v3.sub(at.r, p), q: quat.identity() });
    }
    const f = frameIn(island, frame);
    const ship = f !== null && frame.kind === 'part' ? island.members.find((m) => m.vessel.crafts.some((c) => c.craftId === frame.craft)) : undefined;
    if (f !== null && ship !== undefined) {
      const was = island.stateOf(ship.vessel.id)!;
      const is = host.memberShownAt(h, ship, now);
      const turn = quat.mul(is.q, quat.conj(ship.vessel.q));
      return turned({ r: v3.add(is.r, quat.rotate(turn, v3.sub(f.o, was.r))), q: quat.mul(turn, f.r) });
    }
    const body = f === null ? null : frameIn(island, { kind: 'body', body: island.bodyId });
    return f === null || body === null ? null : { p: quat.rotateInv(body.r, v3.sub(f.o, body.o)), q: quat.mul(quat.conj(body.r), f.r) };
  }

  private here(person: Body, island: HostedIsland | null, when: Pick<Here, 'now' | 'stands' | 'tick'>, presence: number, v: Vec3, at: Vec3): Here {
    const { up, persons, carriers } = this.host.u;
    const doc = persons.get(person.id)?.doc;
    const { frame, mode, p, pitch, q } = person;
    const on = frame.kind === 'part' ? carriers.of(frame.craft) : null;
    const now = { frame: nameOf(frame), mode, p, heading: headingOf(person as Person), pitch, q, flags: flagsOf(person.body), seenMs: up };
    const was = this.was.get(person.id);
    const same =
      was !== undefined && was.frame === now.frame && was.mode === mode && was.flags === now.flags && was.heading === now.heading && was.pitch === pitch &&
      v3.dist(was.p, p) < 1e-4 && (q === null ? was.q === null : was.q !== null && quat.angleBetween(was.q, q) < 1e-3);
    const stamp = same ? was.stamp : ++this.stamps;
    if (same) was.seenMs = up;
    else this.was.set(person.id, { ...now, stamp, p: v3.clone(p), q: q && { ...q } });
    const name = doc?.name ?? person.account;
    const look = doc?.look ?? {};
    return {
      id: person.id, account: person.account, name, look, card: JSON.stringify([person.account, name, look, person.body.suit]), person, island, ...when, presence, v, stamp, at,
      aboard: on === null ? null : on.kind === 'vessel' ? on.vesselId : on.kind === 'settlement' ? on.settlement : null,
    };
  }

  // -------------------------------------------------------------------------------------------- rooms

  /** Whether they are in a room that nothing leads out of as its doors stand now. */
  shutIn(x: Here): boolean {
    return (x.shut ??= this.looksShut(x));
  }

  private looksShut(x: Here): boolean {
    const { frame } = x.person;
    if (x.aboard === null || frame.kind !== 'part') return false;
    const { up } = this.host.u;
    let known = this.shut.get(x.aboard);
    if (known === undefined || up - known.atMs >= ROOMS_MS) {
      const ways = this.waysOf(frame.craft, x.aboard, x.now);
      if (ways === null) return false;
      this.shut.set(x.aboard, (known = { atMs: up, assembly: ways.assemblies[0]!, rooms: closedRooms(ways) }));
    }
    if (known.rooms.size === 0) return false;
    const room = roomOf(known.assembly, frame, chestOf(x.person), x.now);
    return room !== null && known.rooms.has(room);
  }

  /** The parts of a ship, or of a town, and which of its doors are shut. */
  private waysOf(craft: string, aboard: string, tick: number): ReachInput | null {
    const { host } = this;
    if (host.u.carriers.of(craft)?.kind !== 'vessel') return host.settled?.rooms(craft) ?? null;
    const held = host.heldAs(aboard);
    const vessel: Vessel | null = held === null ? null : 'parts' in held ? held : host.documents.read(held.text, host.u.vessels.get(aboard)!.bodyId).vessel;
    return vessel && { assemblies: [vessel], berths: [], shut: shutBy('air', (gate) => openness(vessel, gate, tick)) };
  }
}

/** How far a door of a ship stands open, 0 shut .. 1 open. */
function openness({ parts, crafts }: Assembly, gate: Gate, tick: number): number {
  const part = parts.find((p) => p.instanceId === gate.part && crafts[p.craft]?.craftId === gate.craft);
  const form = part?.def.form ?? null;
  const door = part === undefined || form === null ? null : doorOf(part, gate.item);
  if (door === null) return 1;
  const { channel } = form!.joints.find((j) => j.id === door.joint)!;
  const shut = form!.rest[channel] ?? 0;
  return door.open === shut ? 1 : Math.abs((channelValue(form!, channelsAt(part!, tick), channel) - shut) / (door.open - shut));
}

const roomName = (key: PartKey, zone: string): string => `${key.craft}/${key.part}/${zone}`;

/** The rooms from which no open door, however many rooms on, leads out. */
export function closedRooms(input: ReachInput): ReadonlySet<string> {
  const { zones, rooms, between, out } = airWays(input);
  const open = new Set(out.map((o) => o.zone));
  const next = [...open];
  while (next.length > 0) {
    const from = next.pop()!;
    for (const { a, b } of between) {
      const to = a === from ? b : b === from ? a : from;
      if (open.has(to)) continue;
      open.add(to);
      next.push(to);
    }
  }
  // (A part without rooms is one that nobody is inside of.)
  return new Set(zones.flatMap((z, i) => (open.has(i) || rooms[i]!.volume === 0 ? [] : [roomName(z, z.zone)])));
}

/** The room a place of a part is in, which may be one of the parts beside it; null: none, they are outdoors. */
function roomOf({ parts, crafts }: Assembly, frame: Extract<FrameRef, { kind: 'part' }>, p: Vec3, tick: number): string | null {
  const beside = parts.filter((x) => crafts[x.craft]?.craftId === frame.craft);
  const on = beside.find((x) => x.instanceId === frame.part);
  if (on === undefined) return null;
  let x = p;
  if (frame.joint !== undefined && on.def.form?.joints.some((j) => j.id === frame.joint)) {
    const moved = jointPose(on.def.form, frame.joint, channelsAt(on, tick), { p: v3.zero(), q: quat.identity() });
    x = v3.add(moved.p, quat.rotate(moved.q, p));
  }
  x = v3.add(on.pos, quat.rotate(on.rot, x));
  for (const part of [on, ...beside]) {
    const { form } = part.def;
    const zone = !form || form.zones.length === 0 ? '' : zoneAt(form, quat.rotateInv(part.rot, v3.sub(x, part.pos)), channelsAt(part, tick));
    if (zone !== '') return roomName({ craft: frame.craft, part: part.instanceId }, zone);
  }
  return null;
}

// ------------------------------------------------------------------------------------------------ one session

export interface PeopleOptions {
  /** The place of each mode on the wire (`PERSON_MODES` of src/net). */
  modes: readonly PersonMode[];
  /** Up-time of the pass, ms: who is there is gathered once for everybody who asks with the same. Absent: for this call. */
  pass?: number;
  /** The number of the newest sample of the session's own hands that the island has. */
  heard: number;
  /** Only what cannot wait: the turn for places has not come. */
  actsOnly?: boolean;
}

/** To be sent in this order; null is nothing to say. */
export interface PeopleTier {
  persons: PersonsMessage | null;
  frames: FramesMessage | null;
  ops: PersonOpMessage[];
  people: PeopleMessage | null;
  key: PersonKeyMessage | null;
}

/** What a session was told of somebody. */
interface Told {
  slot: number;
  card: string;
  /** The seat it knows them in; null: none. */
  seat: string | null;
  stamp: number;
  sentMs: number;
  /** So often they were said where they are now. */
  times: number;
}

/** What is kept for a session of the people it sees. */
export class PeopleView {
  private readonly told = new Map<PersonId, Told>();
  /** The numbers nobody has, the one that was free the longest first: what still waits to be sent may name the last one freed. */
  private free = Array.from({ length: SLOTS }, (_, i) => i);
  private acts: { id: PersonId; tick: number; op: PersonOp }[] = [];
  private keyMs = -Infinity;
  private keyStamp = 0;

  constructor(
    private readonly host: UniverseHost,
    private readonly crowd: Crowd,
    private readonly near: NearView,
    private readonly frames: FrameTable,
    private readonly accountId: string,
  ) {}

  /** Something befell somebody at this tick. */
  act(id: PersonId, tick: number, op: PersonOp): void {
    if (this.told.has(id)) this.acts.push({ id, tick, op: structuredClone(op) });
  }

  get waits(): boolean {
    return this.acts.length > 0;
  }

  /** Its client begins anew and knows nobody. */
  clear(): void {
    this.told.clear();
    this.free = Array.from({ length: SLOTS }, (_, i) => i);
    this.acts = [];
    this.keyMs = -Infinity;
    this.keyStamp = 0;
  }

  take(o: PeopleOptions): PeopleTier {
    const out: PeopleTier = { persons: null, frames: null, ops: [], people: null, key: null };
    const { host, crowd } = this;
    const now = o.pass ?? host.u.up;
    crowd.begin(o.pass ?? null);
    const eye = this.near.place(o.pass ?? null);
    const about = eye === null ? [] : crowd.about(eye.bodyId, eye.clockId);
    const from = eye === null ? v3.zero() : quat.rotateInv(host.frames.orientAt(eye.bodyId, eye.tick / TPS), eye.r);
    const own = about.find((x) => x.account === this.accountId);
    const aboard = own?.aboard ?? host.u.pilots.get(this.accountId)?.vesselId ?? null;

    const entries: PersonsMessage['entries'] = [];
    const seen = new Map<PersonId, { x: Here; far: number }>();
    for (const x of about) {
      const far = x === own ? 0 : v3.dist(x.at, from);
      if (far > (this.told.has(x.id) ? LOST : REACH) || (x !== own && (aboard === null || x.aboard !== aboard) && crowd.shutIn(x))) continue;
      seen.set(x.id, { x, far });
    }
    for (const [id, t] of this.told) {
      if (seen.has(id)) continue;
      this.told.delete(id);
      this.free.push(t.slot);
      entries.push({ slot: t.slot, ...NOBODY });
    }
    // (What befell somebody is said before who has just come into sight sits down: what a number means does not change in between.)
    const acts = this.acts;
    this.acts = [];
    for (const { id, tick, op } of acts) {
      const t = this.told.get(id);
      if (!t) continue;
      if (op.op === 'station') t.seat = seatName(op.key, op.item);
      out.ops.push({ type: 'personOp', tick, slot: t.slot, body: op });
    }
    for (const { x } of [...seen.values()].sort((a, b) => a.far - b.far)) {
      const { mode, hold, frame } = x.person;
      let t = this.told.get(x.id);
      if (t?.card !== x.card) {
        const slot = t?.slot ?? this.free.shift();
        if (slot === undefined) break;
        entries.push({ slot, id: x.id, account: x.account, name: x.name, look: { ...x.look }, suit: x.person.body.suit });
        if (t) t.card = x.card;
        else this.told.set(x.id, (t = { slot, card: x.card, seat: null, stamp: 0, sentMs: -Infinity, times: 0 }));
      }
      // (A sample says that somebody sits and not where: whoever did not hear them sit down hears it now.)
      // (A part that states no places for its crew has them where it is.)
      const sits = mode !== 'station' ? null : (hold ?? (frame.kind === 'part' ? { key: { craft: frame.craft, part: frame.part }, item: '' } : null));
      const seat = sits && seatName(sits.key, sits.item);
      if (sits !== null && seat !== t.seat) out.ops.push({ type: 'personOp', tick: x.tick, slot: t.slot, body: { op: 'station', key: { ...sits.key }, item: sits.item, path: '', station: 0, from: x.tick } });
      if (seat !== null || mode !== 'path') t.seat = seat;
    }
    if (entries.length > 0) out.persons = { type: 'persons', entries };

    if (eye !== null && o.actsOnly !== true) {
      out.people = this.places(own, seen, o, now);
      // (Who sits is where their seat is, and nobody foresees who is in no island: that they are somewhere is said once.)
      if (own !== undefined && own.person.mode !== 'station' && now - this.keyMs >= KEY_MS && (own.island !== null || own.stamp !== this.keyStamp)) {
        this.keyMs = now;
        this.keyStamp = own.stamp;
        const { stands, person } = own;
        out.key = { type: 'personKey', tick: stands, presence: Math.floor(own.presence), heard: o.heard, person: { ...person, values: [...((person as Partial<Person>).values ?? [])] } };
      }
    }
    out.frames = this.frames.take();
    return out;
  }

  /** Where those are whose turn it is. */
  private places(own: Here | undefined, seen: ReadonlyMap<PersonId, { x: Here; far: number }>, o: PeopleOptions, now: number): PeopleMessage | null {
    const due: { x: Here; t: Told }[] = [];
    for (const { x, far } of seen.values()) {
      const t = this.told.get(x.id);
      // (One's own body is told whole, and seldom, while it is on its feet.)
      if (t === undefined || (x === own && x.person.mode !== 'station')) continue;
      const since = now - t.sentMs;
      if (x.stamp !== t.stamp) {
        const every = TIERS.reduce<number>((ms, tier) => (far > tier.from ? tier.everyMs : ms), 0);
        // (Whoever sets off is not left standing until their turn comes.)
        if (t.times >= SAID_STILL || since >= every) due.push({ x, t });
      } else if (t.times < SAID_STILL || since >= STILL_MS) due.push({ x, t });
    }
    if (due.length === 0) return null;
    // One time for all: when the last step of those furthest on ended.
    const first = due.reduce((a, b) => (b.x.island !== null && (a.x.island === null || b.x.presence > a.x.presence) ? b : a)).x;
    const tick = first.tick;
    const presence = Math.floor(first.presence);
    const samples: Sample[] = [];
    for (const { x, t } of due) {
      const s = this.sampleOf(x, t.slot, o.modes, x.island === null ? 0 : Math.max(0, Math.min(AHEAD, (presence - x.presence) / STEPS_PER_SECOND)));
      // (No number is free for the place they stand at: they wait.)
      if (s === null) continue;
      t.times = x.stamp === t.stamp ? t.times + 1 : 1;
      t.stamp = x.stamp;
      t.sentMs = now;
      samples.push(s);
    }
    return samples.length === 0 ? null : { type: 'people', tick, presence, samples };
  }

  /** `ahead`: s that they are behind the time the message is of. */
  private sampleOf(x: Here, slot: number, modes: readonly PersonMode[], ahead: number): Sample | null {
    let { person, v } = x;
    const mode = modes.indexOf(person.mode);
    const flags = flagsOf(person.body);
    if (person.mode === 'station') return { slot, frame: this.frames.numberOf(person.frame), mode, flags, p: null, v: null, heading: 0, pitch: 0, q: null };
    if (person.frame.kind === 'orbit') {
      const beside = x.island === null ? null : besideCraft(x.island, person as Person, x.tick);
      if (beside === null) return null;
      ({ person, v } = beside);
    }
    const p = v3.addScaled(person.p, v, ahead);
    const at = person.frame.kind === 'body' ? this.frames.placeOf(person.frame.body, p, ANCHOR_REACH) : { frame: this.frames.numberOf(person.frame), p };
    if (at === null || Math.max(Math.abs(at.p.x), Math.abs(at.p.y), Math.abs(at.p.z)) > GRID_REACH) return null;
    const q = attitudeOf(person as Person);
    return { slot, frame: at.frame, mode, flags, p: v3.clone(at.p), v: v3.lenSq(v) > 0 ? v3.clone(v) : null, heading: q !== null ? 0 : headingOf(person as Person), pitch: person.pitch, q: q && { ...q } };
  }
}

/**
 * Whoever drifts free of everything is told in the frame of the craft nearest to them: a place about a body is too far from its middle for
 * the short numbers, and it is against that craft that they are seen to move. Null: there is none within reach.
 */
function besideCraft({ island }: HostedIsland, p: Person, tick: number): { person: Person; v: Vec3 } | null {
  const orbit = frameIn(island, p.frame);
  if (orbit === null) return null;
  let best: { ref: FrameRef; far: number } | null = null;
  for (const { vessel } of island.members) {
    const root = vessel.parts.find((x) => x.parent < 0) ?? vessel.parts[0];
    if (root === undefined) continue;
    const ref: FrameRef = { kind: 'part', craft: vessel.crafts[root.craft]!.craftId, part: root.instanceId };
    const f = frameIn(island, ref);
    const far = f === null ? Infinity : v3.dist(f.o, v3.add(orbit.o, quat.rotate(orbit.r, p.p)));
    if (far < GRID_REACH && (best === null || far < best.far)) best = { ref, far };
  }
  const into = best && frameIn(island, best.ref);
  if (best === null || into === null) return null;
  const person = clonePerson(p);
  handOver(person, best.ref, orbit, into);
  // (They fall on with the clock, and are where the island stands and not where their last step ended.)
  person.p = v3.addScaled(person.p, person.v, (tick - island.tick) / TPS);
  return { person, v: person.v };
}

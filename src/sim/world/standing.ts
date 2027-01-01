/**
 * WHAT STANDS IN THE WORLD AND IS NO VESSEL: ships on their routes, jets on a deck, vehicles on their stands. No message tells of a thing
 * at home: it is where a formula has it (@/sim/world/roster), the same on the server and here, and what is not at home the server has
 * told. So this evaluates the formula, for what can be seen from where the snapshot is looked at from.
 *
 * A thing on wheels stands on the ground as it is at full detail. Where the page has not got that, the ground under the one thing is
 * asked for, one after the other and the nearest first; the formula keeps what it answers, and the ground is let go of again.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { Pose } from '@/core/contracts/frames';
import type { BodySnapshot, PartSnapshot, SimSnapshot } from '@/core/contracts/sim';
import type { TerrainProvider } from '@/core/contracts/terrain';
import type { RosterEntry, RosterSlot } from '@/core/contracts/things';
import type { StandingSnapshot } from '@/core/contracts/viewer';
import { thingsOf } from '@/core/defs/world';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { assembleVessel, vesselPartSnapshots } from '@/sim/vessel/public';
import { structureOf } from '@/sim/vessel/structure';
import { craftIdOf, WorldRoster } from '@/sim/world/roster';

export interface StandingDeps {
  defs: DefLibrary;
  terrain: TerrainProvider;
  /** What the server told of the `k`th thing of an entry; null: it is at home. */
  slot(entry: string, k: number): RosterSlot | null;
}

/** So many times its own radius away a thing is less than a pixel, in a long lens too. */
const SEEN_FROM = 5000;
/** The ground asked for under a thing holds all its wheels, m. */
const GROUND = 30;
/** Ground that could not be had is asked for again after this, and what is too far away to be seen is looked at again, s of the world's clock. */
const AGAIN = 20;
/** What a page is ahead of the server by is given up, or taken up again, by this share of the time that passes: no ship jumps. */
const EASE = 0.1;
/** The way a ship has come is told so far back and in such steps, s: as long as her wake can be seen. */
const CAME = 900;
const CAME_STEP = 10;
/** What somebody has taken stands where it stood until it is here as the vessel it is now, whose parts may have to be told first, for this long at most, s. */
const TAKEN = 2;

/** What all things of a vehicle have in common. */
interface Kind {
  parts: readonly PartSnapshot[];
  radius: number;
}

/** A thing that could not be seen when it was looked at: nor can it be while the eye is within `room` of where it was then. */
interface OutOfSight {
  body: string;
  eye: Vec3;
  room: number;
  tick: number;
}

/** Where a craft is in ROOT, and by which body. */
interface Placed extends Pose {
  body: string;
}

/** A body with the eye in the axes that turn with it. */
interface Seen {
  b: BodySnapshot;
  eye: Vec3;
}

/** One look at the world. Most looks ask for one body and no craft, so each is made ready when it is first asked for. */
class Look {
  private readonly seen = new Map<string, Seen | null>();
  private under: string | null = null;
  private known: Map<string, (Placed & { parts: readonly PartSnapshot[] }) | null> | null = null;

  constructor(
    private readonly s: SimSnapshot,
    readonly eye: Vec3,
    readonly tick: number,
  ) {}

  body(id: string): Seen | null {
    let seen = this.seen.get(id);
    if (seen === undefined) {
      const b = this.s.bodies.find((x) => x.id === id);
      this.seen.set(id, (seen = b ? { b, eye: this.eyeBy(b) } : null));
    }
    return seen;
  }

  /** The body whose ground is nearest to the eye. */
  nearest(defs: DefLibrary): string {
    if (this.under === null) {
      this.under = '';
      let least = Infinity;
      for (const b of this.s.bodies) {
        const height = v3.len(this.eyeBy(b)) - (defs.bodies[b.id]?.radius ?? -Infinity);
        if (height < least) [this.under, least] = [b.id, height];
      }
    }
    return this.under;
  }

  /** Every craft known so far that something may stand on. */
  get crafts(): Map<string, (Placed & { parts: readonly PartSnapshot[] }) | null> {
    return (this.known ??= new Map(this.s.vessels.flatMap((v) => v.crafts.map((c) => [c.id, { body: v.bodyId, p: v.rRoot, q: v.q, parts: v.parts }]))));
  }

  private eyeBy(b: BodySnapshot): Vec3 {
    return quat.rotateInv(b.qFixedToRoot, v3.sub(this.eye, b.rRoot));
  }
}

/** A thing of the roster, and what the server said of it at the last look. */
interface Thing {
  readonly entry: RosterEntry;
  readonly k: number;
  readonly key: string;
  n: number;
  state: RosterSlot['state'];
}

/**
 * What a look at everything found: these are looked at again and again, none of the others can be seen. That holds from the tick it was
 * made at until `until`, while the eye stays within `rooms` of where it was by each body, while the server says of every thing what it
 * said, and while the same of them are vessels.
 */
interface Overview {
  near: readonly Thing[];
  from: number;
  until: number;
  rooms: ReadonlyMap<string, { eye: Vec3; room: number }>;
  vessels: readonly string[];
}

type Way = NonNullable<StandingSnapshot['sails']>['came'];

const NOTHING: readonly StandingSnapshot[] = [];

/** The world's own things among the crafts of a snapshot: no other craft has such a name. */
const vesselsOf = (s: SimSnapshot): string[] => s.vessels.flatMap((v) => v.crafts.flatMap(({ id }) => (id.includes('#') ? [id] : [])));

function sameVessels(s: SimSnapshot, known: readonly string[]): boolean {
  let n = 0;
  for (const v of s.vessels) for (const { id } of v.crafts) if (id.includes('#') && id !== known[n++]) return false;
  return n === known.length;
}

function within(look: Look, rooms: Overview['rooms']): boolean {
  for (const [id, { eye, room }] of rooms) {
    const body = look.body(id);
    if (!body || v3.dist(body.eye, eye) >= room) return false;
  }
  return true;
}

const lately = (then: number | undefined, now: number, seconds: number): boolean => then !== undefined && Math.abs(now - then) < seconds * TICKS_PER_SECOND;

export class Standing {
  private readonly roster: WorldRoster;
  /** The ways ships have come, and up to when. */
  private readonly ways = new Map<string, { tick: number; came: Way }>();
  private readonly kinds = new Map<string, Kind>();
  private readonly outOfSight = new Map<string, OutOfSight>();
  private readonly things: readonly Thing[];
  private overview: Overview | null = null;
  private looking: Look | null = null;
  /** The ground under one thing is on its way, held under this name. */
  private asking: string | null = null;
  /** When the ground under a thing could not be had. */
  private readonly noGround = new Map<string, number>();
  /** Since when a thing is at home, and since when one that was is said to be out. */
  private readonly home = new Map<string, number>();
  private readonly taken = new Map<string, number>();
  /** The world's clock when it was last read, and how far ahead of it its things were drawn, ticks. */
  private liveTick = 0;
  private ahead = 0;
  private apart: boolean | null = null;
  private easing = false;
  private last: { ut: number; epoch: number; tick: number; things: readonly StandingSnapshot[] } | null = null;

  constructor(private readonly deps: StandingDeps) {
    const { terrain } = deps;
    this.roster = new WorldRoster(deps.defs, {
      slot: deps.slot,
      // (What stands on the ground of another body than the nearest cannot be seen, and its ground may not be there to be asked.)
      ground: (body, dir) => (body === this.looking?.nearest(deps.defs) && terrain.residency(body, dir).complete ? terrain.heightAt(body, dir) : null),
      settlement: () => null,
    });
    this.things = this.roster.entries.flatMap((entry) => Array.from({ length: thingsOf(entry) }, (_, k) => ({ entry, k, key: `${entry.id}/${k}`, n: k, state: 'home' as const })));
  }

  /** What stands about at the time of a snapshot. */
  at(s: SimSnapshot): readonly StandingSnapshot[] {
    const tick = this.tickOf(s);
    const { last } = this;
    if (last && last.ut === s.ut && last.epoch === s.frame.epoch && last.tick === tick) return last.things;
    const things = this.look(s, tick);
    this.last = { ut: s.ut, epoch: s.frame.epoch, tick, things };
    return things;
  }

  /**
   * The world goes by its own clock. Whoever is on it sees everything a little ahead of the server, at the time of the picture; whoever
   * is on a clock of their own sees the world where it is now.
   */
  private tickOf({ ut, time: { clockId, clockKind, offset, liveTick } }: SimSnapshot): number {
    // (After a line that was lost for good the page knows no clock for a moment.)
    if (clockId === null && this.apart) return this.liveTick + this.ahead;
    const apart = clockKind !== 'live' && offset !== 0;
    const ahead = apart ? 0 : ut * TICKS_PER_SECOND - liveTick;
    const off = ahead - this.ahead;
    const step = EASE * Math.abs(liveTick - this.liveTick);
    if (apart !== this.apart) this.easing = this.apart !== null && Math.abs(off) < TICKS_PER_SECOND;
    this.easing &&= Math.abs(off) > step;
    this.ahead = this.easing ? this.ahead + Math.sign(off) * step : ahead;
    this.apart = apart;
    this.liveTick = liveTick;
    return liveTick + this.ahead;
  }

  private look(s: SimSnapshot, tick: number): readonly StandingSnapshot[] {
    const eye = s.viewer?.eyeRoot.p ?? s.vessels.find((v) => v.id === s.followedVesselId)?.rRoot;
    if (!eye || this.things.length === 0) return NOTHING;
    const look = (this.looking = new Look(s, eye, tick));
    const known = this.overview;
    const same = this.toldTheSame();
    const holds = same && known !== null && tick >= known.from && tick < known.until && sameVessels(s, known.vessels) && within(look, known.rooms);
    if (holds && known.near.length === 0) return NOTHING;
    const vessels = holds ? known.vessels : vesselsOf(s);
    const near: Thing[] = [];
    const rooms = new Map<string, { eye: Vec3; room: number }>();
    let until = Infinity;
    const far = (body: Seen, room: number, since: number): void => {
      if (room < (rooms.get(body.b.id)?.room ?? Infinity)) rooms.set(body.b.id, { eye: body.eye, room });
      until = Math.min(until, since + AGAIN * TICKS_PER_SECOND);
    };
    const out: StandingSnapshot[] = [];
    let due: { entry: string; k: number; body: string; dir: Vec3; distance: number } | null = null;
    for (const thing of holds ? known.near : this.things) {
      const { entry: e, k, key } = thing;
      const slot = this.roster.slot(e.id, k);
      const craft = craftIdOf(e.id, slot.n);
      // (Two messages may tell of one thing: what is there as a vessel does not stand there too.)
      if (vessels.includes(craft)) for (const since of [this.home, this.taken]) since.delete(key);
      if (vessels.includes(craft) || !this.inPlace(slot, tick)) continue;
      const before = this.outOfSight.get(key);
      if (before && lately(before.tick, tick, AGAIN)) {
        const by = look.body(before.body);
        const moved = by ? v3.dist(by.eye, before.eye) : 0;
        if (moved < before.room) {
          if (by) far(by, before.room - moved, before.tick);
          else near.push(thing);
          continue;
        }
      }
      const at = this.placeOf(e.id, k, look);
      const ground = at ? null : this.roster.groundDue(e.id, k);
      const body = look.body(at?.body ?? ground?.body ?? '');
      // (What would carry it is lost, or its body is no part of this snapshot.)
      if (!body) {
        near.push(thing);
        continue;
      }
      const kind = this.kindOf(e.vehicle);
      const distance = at ? v3.dist(at.p, eye) : v3.dist(v3.scale(ground!.dir, this.deps.defs.bodies[body.b.id]!.radius), body.eye);
      const room = (distance - SEEN_FROM * kind.radius) * 0.9;
      if (room > 0) {
        this.outOfSight.set(key, { body: body.b.id, eye: body.eye, room, tick });
        far(body, room, tick);
        continue;
      }
      near.push(thing);
      this.outOfSight.delete(key);
      if (at) out.push({ craft, settlement: null, vehicleId: e.vehicle, body: at.body, poseRoot: { p: at.p, q: at.q }, radius: kind.radius, parts: kind.parts, channels: {}, revision: 0, ...('route' in e.home ? { sails: { ut: tick / TICKS_PER_SECOND, came: this.wayOf(e.id, k, tick) } } : {}) });
      else if (!lately(this.noGround.get(key), tick, AGAIN) && (!due || distance < due.distance)) due = { entry: e.id, k, body: ground!.body, dir: ground!.dir, distance };
    }
    if (!holds) this.overview = { near, from: tick, until, rooms, vessels };
    if (due && !this.asking) this.ask(due.entry, due.k, due.body, due.dir, tick);
    return out;
  }

  /** The way a ship on her route has come, by points of fixed times: the same for everybody, whenever they began to look. */
  private wayOf(entry: string, k: number, now: number): Way {
    const key = `${entry}/${k}`;
    const again = AGAIN * TICKS_PER_SECOND;
    const tick = Math.floor(now / again) * again;
    let way = this.ways.get(key);
    if (way?.tick !== tick) {
      const came = Array.from({ length: CAME / CAME_STEP }, (_, i) => tick - i * CAME_STEP * TICKS_PER_SECOND).flatMap((then) => {
        const at = this.roster.homeInBody(entry, k, then);
        return at ? [{ ...at, ut: then / TICKS_PER_SECOND }] : [];
      });
      this.ways.set(key, (way = { tick, came }));
    }
    return way.came;
  }

  /** Whether a thing is where it belongs: at home, or taken a moment ago and not here yet as the vessel it is now. */
  private inPlace({ entry, k, state }: RosterSlot, tick: number): boolean {
    const key = `${entry}/${k}`;
    if (state === 'home') {
      this.taken.delete(key);
      if (!this.home.has(key)) this.home.set(key, tick);
      return true;
    }
    // (One that was at home for a moment only was so because the server had not said yet where it is: a page that has just opened.)
    const since = this.home.get(key);
    if (since !== undefined && !lately(since, tick, TAKEN)) this.taken.set(key, tick);
    this.home.delete(key);
    return state === 'out' && lately(this.taken.get(key), tick, TAKEN);
  }

  /** Whether the server says of every thing what it said at the last look. */
  private toldTheSame(): boolean {
    let same = true;
    for (const thing of this.things) {
      const slot = this.deps.slot(thing.entry.id, thing.k);
      const n = slot === null ? thing.k : slot.n;
      const state = slot === null ? 'home' : slot.state;
      if (n === thing.n && state === thing.state) continue;
      thing.n = n;
      thing.state = state;
      same = false;
    }
    return same;
  }

  /** Where a thing at home is; null: nobody can say. */
  private placeOf(entry: string, k: number, look: Look): Placed | null {
    const home = this.roster.homePose(entry, k, look.tick);
    if (!home) return null;
    if (home.frame.kind === 'body') {
      const b = look.body(home.frame.body)?.b;
      return b ? { body: b.id, p: v3.add(b.rRoot, quat.rotate(b.qFixedToRoot, home.p)), q: quat.mul(b.qFixedToRoot, home.q) } : null;
    }
    if (home.frame.kind !== 'part') return null;
    const { craft, part } = home.frame;
    // What carries it is a vessel while somebody uses it: it stands on that, wherever it is drawn.
    let on = look.crafts.get(craft);
    if (on === undefined) {
      const slot = this.roster.find(craft);
      const at = slot && this.inPlace(slot, look.tick) ? this.placeOf(slot.entry, slot.k, look) : null;
      on = at && { ...at, parts: this.kindOf(this.deps.defs.world!.roster[slot!.entry]!.vehicle).parts };
      look.crafts.set(craft, on);
    }
    const floor = on?.parts.find((p) => p.craftId === craft && p.instanceId === part) ?? on?.parts.find((p) => p.instanceId === part);
    return on && floor ? { body: on.body, p: v3.add(on.p, quat.rotate(on.q, v3.add(floor.localPos, quat.rotate(floor.localRot, home.p)))), q: quat.mul(on.q, quat.mul(floor.localRot, home.q)) } : null;
  }

  /** The ground under one thing, for as long as it takes to say where the thing stands. */
  private ask(entry: string, k: number, body: string, dir: Vec3, tick: number): void {
    const slot = `standing/${entry}/${k}`;
    this.asking = slot;
    const over = (ok: boolean): void => {
      if (this.asking !== slot) return;
      const stands = ok && this.roster.homeInBody(entry, k, tick) !== null;
      this.deps.terrain.release(slot);
      this.asking = null;
      // (While the clock is held the next look is at the same moment.)
      this.last = null;
      if (!stands) this.noGround.set(`${entry}/${k}`, tick);
    };
    this.deps.terrain.loadDisc(body, dir, GROUND, slot).then((r) => over(r.ok), () => over(false));
  }

  /** Nobody looks any more: ground that is on its way is let go of. */
  dispose(): void {
    if (this.asking !== null) this.deps.terrain.release(this.asking);
    this.asking = null;
  }

  private kindOf(vehicle: string): Kind {
    let kind = this.kinds.get(vehicle);
    if (!kind) {
      const vessel = assembleVessel(this.deps.defs, vehicle);
      this.kinds.set(vehicle, (kind = { parts: vesselPartSnapshots(vessel), radius: structureOf(vessel).boundingRadius }));
    }
    return kind;
  }
}

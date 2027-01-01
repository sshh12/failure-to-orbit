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
import type { RosterSlot } from '@/core/contracts/things';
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

/** One look at the world: the bodies with the eye in the axes that turn with each, and every craft known so far that something may stand on. */
interface Look {
  tick: number;
  bodies: ReadonlyMap<string, { b: BodySnapshot; eye: Vec3 }>;
  crafts: Map<string, (Placed & { parts: readonly PartSnapshot[] }) | null>;
}

type Way = NonNullable<StandingSnapshot['sails']>['came'];

const NOTHING: readonly StandingSnapshot[] = [];

const lately = (then: number | undefined, now: number, seconds: number): boolean => then !== undefined && Math.abs(now - then) < seconds * TICKS_PER_SECOND;

export class Standing {
  private readonly roster: WorldRoster;
  /** The ways ships have come, and up to when. */
  private readonly ways = new Map<string, { tick: number; came: Way }>();
  private readonly kinds = new Map<string, Kind>();
  private readonly outOfSight = new Map<string, OutOfSight>();
  /** The body whose ground is nearest to the eye: what stands on the ground of another cannot be seen, and its ground may not be there to be asked. */
  private under = '';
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
      ground: (body, dir) => (body === this.under && terrain.residency(body, dir).complete ? terrain.heightAt(body, dir) : null),
      settlement: () => null,
    });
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
    if (!eye || this.roster.entries.length === 0) return NOTHING;
    const out: StandingSnapshot[] = [];
    const bodies: Look['bodies'] = new Map(s.bodies.map((b) => [b.id, { b, eye: quat.rotateInv(b.qFixedToRoot, v3.sub(eye, b.rRoot)) }]));
    let nearest = Infinity;
    for (const [id, body] of bodies) {
      const height = v3.len(body.eye) - (this.deps.defs.bodies[id]?.radius ?? -Infinity);
      if (height < nearest) [this.under, nearest] = [id, height];
    }
    const crafts: Look['crafts'] = new Map(s.vessels.flatMap((v) => v.crafts.map((c) => [c.id, { body: v.bodyId, p: v.rRoot, q: v.q, parts: v.parts }])));
    const vessels = new Set(crafts.keys());
    const look: Look = { tick, bodies, crafts };
    let due: { entry: string; k: number; body: string; dir: Vec3; distance: number } | null = null;
    for (const e of this.roster.entries) {
      const count = thingsOf(e);
      for (let k = 0; k < count; k++) {
        const slot = this.roster.slot(e.id, k);
        const key = `${e.id}/${k}`;
        const craft = craftIdOf(e.id, slot.n);
        // (Two messages may tell of one thing: what is there as a vessel does not stand there too.)
        if (vessels.has(craft)) for (const since of [this.home, this.taken]) since.delete(key);
        if (vessels.has(craft) || !this.inPlace(slot, tick)) continue;
        const before = this.outOfSight.get(key);
        if (before && lately(before.tick, tick, AGAIN) && v3.dist(bodies.get(before.body)?.eye ?? before.eye, before.eye) < before.room) continue;
        const at = this.placeOf(e.id, k, look);
        const ground = at ? null : this.roster.groundDue(e.id, k);
        const body = bodies.get(at?.body ?? ground?.body ?? '');
        // (What would carry it is lost, or its body is no part of this snapshot.)
        if (!body) continue;
        const kind = this.kindOf(e.vehicle);
        const distance = at ? v3.dist(at.p, eye) : v3.dist(v3.scale(ground!.dir, this.deps.defs.bodies[body.b.id]!.radius), body.eye);
        const room = distance - SEEN_FROM * kind.radius;
        if (room > 0) {
          this.outOfSight.set(key, { body: body.b.id, eye: body.eye, room: room * 0.9, tick });
          continue;
        }
        this.outOfSight.delete(key);
        if (at) out.push({ craft, settlement: null, vehicleId: e.vehicle, body: at.body, poseRoot: { p: at.p, q: at.q }, radius: kind.radius, parts: kind.parts, channels: {}, revision: 0, ...('route' in e.home ? { sails: { ut: tick / TICKS_PER_SECOND, came: this.wayOf(e.id, k, tick) } } : {}) });
        else if (!lately(this.noGround.get(key), tick, AGAIN) && (!due || distance < due.distance)) due = { entry: e.id, k, body: ground!.body, dir: ground!.dir, distance };
      }
    }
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

  /** Where a thing at home is; null: nobody can say. */
  private placeOf(entry: string, k: number, look: Look): Placed | null {
    const home = this.roster.homePose(entry, k, look.tick);
    if (!home) return null;
    if (home.frame.kind === 'body') {
      const b = look.bodies.get(home.frame.body)?.b;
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

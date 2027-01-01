/**
 * STRIPS ARE KEPT CLEAR. What is left on a runway is put beside it: a minute after nobody is with it any more, or at once when
 * somebody has booked the strip to come down on. One of the world's things that finds no room there goes home, whoever looks on;
 * another's stays, and whoever comes is told.
 *
 * (A deck is a strip too. What stands on one that is under way is the deck's to move: nothing stands beside a ship.)
 */
import { WORLD_OWNER } from '@/core/contracts/ids';
import type { DefLibrary } from '@/core/contracts/defs';
import { v3, type Vec3 } from '@/core/math/vec3';
import { fixedPosition } from '@/sim/frames/bodyFrames';
import { stripsOfSite, type GroundStrip } from '@/sim/world/strips';
import { bookedNow } from './bookings';
import type { UniverseCore } from './core';
import { pileOf } from './footprint';
import { hasCraft } from './kinds';
import { padsOf } from './pads';
import { tow, type Tow } from './range';
import { TPS, type VesselRec } from './records';
import { removeVessel } from './removal';
import { goHome, hasPeople, reachOf, stallsOn } from './rosterKeeper';

/** How long something may stand on a strip with nobody in it, ms. */
const LEFT_MS = 60_000;
/** What stands this far above or below a strip does not stand on it, m. */
const LEVEL = 20;
/** Between a strip and what is put beside it, and between one of those and the next, m. */
const MARGIN = 5;
/** Ground this much out of level under one, as a share of its reach, is no place for it. */
const STEEP = 0.12;
/** The slope is looked at this far out at most, m: more ground than that is not asked for at once. */
const FEEL = 30;
/** So many places are tried on each side, one beyond the other. */
const PLACES = 24;

/** Ground that has to be loaded before something can be put on it. */
export interface GroundDue {
  body: string;
  dir: Vec3;
}

interface Landing extends GroundStrip {
  body: string;
  middle: Vec3;
  /** All of its axis is within this of the middle, m. */
  half: number;
}

const known = new WeakMap<DefLibrary, { landing: Landing[]; all: { body: string; strip: GroundStrip }[] }>();

/** Every strip on the ground, and those that are landed on. */
function stripsOf({ defs }: UniverseCore): { landing: Landing[]; all: { body: string; strip: GroundStrip }[] } {
  let out = known.get(defs);
  if (out) return out;
  const all = Object.values(defs.sites).flatMap((site) => stripsOfSite(defs.bodies[site.bodyId]!, site).map((strip) => ({ body: site.bodyId, strip })));
  const landing = all.flatMap(({ body, strip }) => {
    if (strip.role !== 'landing') return [];
    const [a, b] = [strip.axis[0]!, strip.axis.at(-1)!];
    const middle = v3.scale(v3.add(a, b), 0.5);
    return [{ ...strip, body, middle, half: Math.max(...strip.axis.map((p) => v3.dist(p, middle))) }];
  });
  known.set(defs, (out = { landing, all }));
  return out;
}

/** How far a point is from the line of a strip along the ground, and how far above it; `up` there. */
function offLine(axis: readonly Vec3[], p: Vec3, up: Vec3): { side: number; over: number; near: Vec3 } {
  let best = { side: Infinity, over: 0, near: p };
  for (let i = 0; i + 1 < axis.length; i++) {
    const [a, b] = [axis[i]!, axis[i + 1]!];
    const along = v3.sub(b, a);
    const t = Math.max(0, Math.min(1, v3.dot(v3.sub(p, a), along) / v3.dot(along, along)));
    const near = v3.addScaled(a, along, t);
    const off = v3.sub(p, near);
    const over = v3.dot(off, up);
    const side = v3.len(v3.addScaled(off, up, -over));
    if (side < best.side) best = { side, over, near };
  }
  return best;
}

const standsAt = (u: UniverseCore, rec: VesselRec): Vec3 => fixedPosition(rec.x, rec.y, u.system.body(rec.bodyId).radius + rec.z);

/** What stands on a strip, on its own wheels, by id. */
function standingOn(u: UniverseCore, s: Landing): VesselRec[] {
  const ids = new Set(u.resting.nearFixed(s.body, s.middle, s.half + s.width + u.resting.widestOn(s.body)));
  for (const island of u.islands.values()) if (!island.dissolved) for (const id of island.vessels) ids.add(id);
  return [...ids].sort().flatMap((id) => {
    const rec = u.vessels.get(id);
    if (!rec || !rec.landed || rec.bodyId !== s.body || rec.pad !== null || rec.headTick > u.liveTick() || (rec.foot?.on.length ?? 0) > 0) return [];
    const p = standsAt(u, rec);
    const { side, over } = offLine(s.axis, p, v3.normalize(p));
    return side < s.width / 2 + reachOf(rec) && Math.abs(over) < LEVEL ? [rec] : [];
  });
}

/** Room beside a strip for what reaches `radius` around it, the nearest to where it stands first. Null: there is none, or it is not known yet: `due` says what ground that takes. */
function beside(u: UniverseCore, s: Landing, from: Vec3, radius: number, pile: readonly VesselRec[], due: GroundDue[]): { latitude: number; longitude: number; rise: number } | null {
  const up = v3.normalize(from);
  const along = v3.normalize(v3.reject(v3.sub(s.axis.at(-1)!, s.axis[0]!), up));
  const across = v3.cross(along, up);
  const { radius: ground } = u.system.body(s.body);
  const sea = u.defs.bodies[s.body]!.ocean?.seaLevel ?? -Infinity;
  const height = (p: Vec3): number | null => u.ground(s.body, v3.normalize(p));
  const own = v3.len(offLine(s.axis, from, up).near) - ground;
  const feel = Math.min(radius, FEEL);
  const line = v3.dot(v3.sub(from, s.middle), across);
  const clear = s.width / 2 + radius + MARGIN;
  // (The side it stands nearer to first.)
  const near = line < 0 ? -1 : 1;
  for (let n = 0; n < PLACES; n++) {
    for (const side of [near, -near]) {
      for (const way of n === 0 ? [0] : [n, -n]) {
        const p = v3.addScaled(v3.addScaled(from, across, side * clear - line), along, way * (2 * radius + MARGIN));
        const h = height(p);
        const corners = [along, across].flatMap((d) => [height(v3.addScaled(p, d, feel)), height(v3.addScaled(p, d, -feel))]);
        if (h === null || corners.includes(null)) {
          due.push({ body: s.body, dir: v3.normalize(p) });
          return null;
        }
        if (h <= sea || corners.some((c) => Math.abs(c! - h) > STEEP * feel)) continue;
        const at = v3.scale(v3.normalize(p), ground + h);
        if (!roomAt(u, s.body, at, radius, pile)) continue;
        const { x, y, z } = v3.normalize(p);
        return { latitude: Math.asin(z), longitude: Math.atan2(y, x), rise: h - own };
      }
    }
  }
  return null;
}

/** Nothing stands there, no strip or road runs there, and it is no pad's. */
function roomAt(u: UniverseCore, body: string, p: Vec3, radius: number, but: readonly VesselRec[]): boolean {
  const up = v3.normalize(p);
  for (const { body: on, strip } of stripsOf(u).all) if (on === body && offLine(strip.axis, p, up).side < strip.width / 2 + radius) return false;
  for (const pad of padsOf(u).values()) if (pad.bodyId === body && v3.dist(fixedPosition(pad.latitude, pad.longitude, v3.len(p)), p) < pad.mountRadius + radius) return false;
  if (u.roster.near(body, p, radius, u.liveTick()).length > 0 || u.towns?.standsNear(body, up, radius) === true) return false;
  return u.resting.nearFixed(body, p, radius + u.resting.widestOn(body)).every((id) => {
    const rec = u.vessels.get(id);
    return !rec || but.includes(rec) || v3.dist(standsAt(u, rec), p) > radius + reachOf(rec);
  });
}

/** Why nothing may be built that reaches `radius` about a point; null: it may. (What is left on a strip or on a stand is moved. A town cannot be.) */
export function keptClear(u: UniverseCore, body: string, p: Vec3, radius: number): string | null {
  const up = v3.normalize(p);
  for (const { body: on, strip } of stripsOf(u).all) if (on === body && offLine(strip.axis, p, up).side < strip.width / 2 + radius) return `Too near a ${strip.role === 'landing' ? 'runway' : 'road'}: it has to stay clear`;
  const home = stallsOn(u, body).find((h) => v3.dist(h.dir, up) * v3.len(p) < h.reach + radius);
  return home ? `${home.name} has its place here` : null;
}

/** Somebody is on their way to a strip: it is cleared for them though nobody is connected, as for a goal that flies on alone. */
export const awaited = (u: UniverseCore): boolean => [...u.booked.values()].some(({ place }) => 'kind' in place && place.kind === 'strip' && bookedNow(u, place) !== null);

/** What a strip says of itself; null: it is clear. */
type Word = string | null;

export class Strips {
  /** Since when nobody is with what stands on a strip, by vessel, up-time. (Not kept over a restart: it stands there a minute more.) */
  private readonly left = new Map<string, number>();
  private readonly words = new Map<string, Word>();

  /** What whoever comes down on a strip reads; null: it is clear. */
  wordOf(site: string, id: string): Word {
    return this.words.get(`${site}/${id}`) ?? null;
  }

  /** Every strip once. What comes back is asked for again in a moment: the ground there was not loaded. */
  tend(u: UniverseCore): GroundDue[] {
    const due: GroundDue[] = [];
    const there = new Set<string>();
    for (const s of stripsOf(u).landing) {
      const key = `${s.site}/${s.id}`;
      const by = bookedNow(u, { kind: 'strip', site: s.site, id: s.id, from: 'start' });
      const words = standingOn(u, s).map((rec) => {
        there.add(rec.id);
        return this.clear(u, s, rec, by !== null, due);
      });
      // (Of several the one that takes longest.)
      const word = words.reduce<{ text: string; wait: number } | null>((a, b) => (b !== null && (a === null || b.wait > a.wait) ? b : a), null)?.text ?? null;
      const before = this.words.get(key) ?? null;
      this.words.set(key, word);
      const account = by === null ? null : (u.pilots.get(by)?.accountId ?? null);
      if (account !== null && word !== before && (word === null || before === null || !word.startsWith(CLEARING))) u.effect({ kind: 'notice', accountIds: [account], notice: 'range', text: word ?? 'The strip is clear', vesselIds: [], untilUpMs: null });
    }
    for (const id of this.left.keys()) if (!there.has(id)) this.left.delete(id);
    return due;
  }

  /** Get one thing off a strip, now or when its time is up. Null: it is off. */
  private clear(u: UniverseCore, s: Landing, rec: VesselRec, booked: boolean, due: GroundDue[]): { text: string; wait: number } | null {
    const pile = pileOf(u, rec);
    const name = rec.crafts[0]?.name ?? 'Something';
    if (pile.some((m) => hasPeople(u, m))) {
      this.left.delete(rec.id);
      return { text: `${name} is on the strip`, wait: Infinity };
    }
    const resting = rec.status === 'passive' ? u.up - ((u.liveTick() - rec.headTick) / TPS) * 1000 : u.up;
    const since = Math.min(this.left.get(rec.id) ?? resting, resting);
    this.left.set(rec.id, since);
    const wait = booked ? 0 : Math.ceil((since + LEFT_MS - u.up) / 1000);
    if (wait > 0) return { text: `${CLEARING}, ${wait} s`, wait };
    if (!hasCraft(u, rec)) return rec.reservation === null && removeVessel(u, rec, 'recovered', rec.islandId !== null) === 'removed' ? null : { text: CLEARING, wait: 1 };
    const off: Tow = {
      bodyId: s.body,
      stand: (of, radius) => beside(u, s, standsAt(u, rec), radius, of, due),
      off: `${s.site}/${s.id}`,
      said: (craft, metres) => `RANGE: ${craft} stood on the strip with nobody in it and was towed ${metres} m to its side`,
    };
    const known = due.length;
    if (tow(u, rec, off, u.liveTick()).length > 0) return null;
    if (due.length > known) return { text: CLEARING, wait: 1 };
    if (rec.crafts.length === 1 && rec.crafts[0]!.ownerId === WORLD_OWNER && goHome(u, rec, null, true)) return null;
    return { text: `${name} stands on the strip and cannot be moved now`, wait: Infinity };
  }
}

const CLEARING = 'The strip is being cleared';

/**
 * BOOKINGS: who is about to use a place, so that two do not come down on one spot. A port, a slot, a stand, a runway or a piece of
 * open ground is held in up-time from when its holder sets out for it, whatever clock they are on: they will stand there now, not at
 * the tick they left from. A pad belongs to its timetable, on the line of ticks that all clocks share: a launch books it there
 * (./pads.ts), and what is kept here of one only keeps others who ask here away from it.
 *
 * Nobody is asked to let go. A booking reaches half an hour ahead at most and is extended by whoever still comes; one whose holder is
 * dead, stuck or logged out ends by itself. There are as many as there are ships on their way, so they are a list.
 */
import type { AccountId, PrincipalId } from '@/core/contracts/ids';
import type { PlaceRef } from '@/core/contracts/plan';
import type { Booking } from '@/core/contracts/things';
import type { DocumentFormat } from '@/core/contracts/versions';
import { v3, type Vec3 } from '@/core/math/vec3';
import { dirFromLatLon } from '@/sim/frames/bodyFrames';
import type { UniverseCore } from './core';
import { padsOf } from './pads';
import { sessionId } from './principal';
import { TPS, type PadRec } from './records';
import { homesOn, standsNear } from './rosterKeeper';

export type Place = Booking['place'];
export type Span = Booking['span'];
/** `until`: up-time, or a tick where ticks were asked for. Of a place that is held now: whoever still comes then extends it before. */
export type Booked = { ok: true; until: number } | { ok: false; by: PrincipalId; until: number };

export interface Bookings {
  /** Nobody else has it for any of the time. */
  free(at: Place, span: Span, by: PrincipalId): boolean;
  /** Held from here; what one held of the same place before is replaced. Up-time that begins later than a place can be held is held from now. */
  book(b: Omit<Booking, 'format'>): Booked;
  /** Until when it is held now: no longer than before where somebody else comes next. Null: it is not theirs any more, and has to be booked again. */
  extend(at: Place, by: PrincipalId, to: number): number | null;
  release(by: PrincipalId): void;
}

/** How far ahead of now a place is held at most, ms of up-time. */
const AHEAD_MS = 30 * 60_000;
/** Whoever comes down in the open needs this much ground about the point, m. */
const GROUND_NEEDED = 50;
/** Open ground is told apart to this, m. */
const CELL = 100;

export const BOOKING_DOCUMENT: DocumentFormat<Booking> = {
  kind: 'booking',
  format: 1,
  upgrade: {},
  check(doc): doc is Booking {
    const { place, by, span } = (doc ?? {}) as Partial<Booking>;
    const range = span && ('ticks' in span ? span.ticks : span.upMs);
    return typeof place === 'object' && place !== null && typeof by === 'string' && Array.isArray(range) && range.length === 2 && range.every((x) => typeof x === 'number');
  },
};

interface Ground {
  body: string;
  /** Unit, in the axes that turn with the body. */
  dir: Vec3;
}

function groundOf(at: Place): Ground | null {
  const p = 'ground' in at ? at.ground : at.kind === 'point' ? at : null;
  return p && { body: p.body, dir: dirFromLatLon(p.lat, p.lon) };
}

const inOrder = (x: unknown): unknown => (typeof x !== 'object' || x === null || Array.isArray(x) ? x : Object.fromEntries(Object.entries(x).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, inOrder(v)])));

/** One name for one place, however it was put. A strip has two ends and takes one at a time; a deck is the ship's, wherever on it one aims. */
export function nameOf(u: UniverseCore, at: Place): string {
  const ground = groundOf(at);
  if (ground) {
    const cell = (x: number): number => Math.round((x * u.system.body(ground.body).radius) / CELL) + 0;
    return JSON.stringify([ground.body, cell(ground.dir.x), cell(ground.dir.y), cell(ground.dir.z)]);
  }
  const place = at as PlaceRef;
  if (place.kind === 'strip') return JSON.stringify(['strip', place.site, place.id]);
  if (place.kind === 'craft' && place.drive !== undefined) return JSON.stringify(['craft', place.craft, place.drive]);
  return JSON.stringify(inOrder(place));
}

const padOf = (u: UniverseCore, at: Place): PadRec | null => ('kind' in at && at.kind === 'slot' ? (padsOf(u).get(`${at.settlement}/${at.slot}`) ?? null) : null);

const range = (s: Span): readonly [number, number] => ('ticks' in s ? s.ticks : s.upMs);
const nowOf = (u: UniverseCore, s: Span): number => ('ticks' in s ? u.liveTick() : u.up);

/** The ticks of the live clock a time will be at, as it runs now. */
const ticksOfSpan = (u: UniverseCore, s: Span): readonly [number, number] => ('ticks' in s ? s.ticks : [u.liveTick() + Math.floor(((s.upMs[0] - u.up) / 1000) * TPS), u.liveTick() + Math.ceil(((s.upMs[1] - u.up) / 1000) * TPS)]);

const upAt = (u: UniverseCore, tick: number): number => u.up + ((tick - u.liveTick()) / TPS) * 1000;

/** (Up-time and ticks are compared as the live clock runs now.) */
function crosses(u: UniverseCore, a: Span, b: Span): boolean {
  const [x, y] = 'ticks' in a === 'ticks' in b ? [range(a), range(b)] : [ticksOfSpan(u, a), ticksOfSpan(u, b)];
  return x[0] < y[1] && y[0] < x[1];
}

/** The end of a span, as whoever asked with `asked` counts. */
const endFor = (u: UniverseCore, asked: Span, s: Span): number => ('ticks' in asked ? ticksOfSpan(u, s)[1] : 'ticks' in s ? upAt(u, s.ticks[1]) : s.upMs[1]);

/** Two askings for one place, or for ground so close that they would stand in each other. */
function meets(u: UniverseCore, a: Place, b: Place): boolean {
  const [x, y] = [groundOf(a), groundOf(b)];
  if (x && y) return x.body === y.body && v3.dist(x.dir, y.dir) * u.system.body(x.body).radius < 2 * GROUND_NEEDED;
  return !x && !y && nameOf(u, a) === nameOf(u, b);
}

/** Whoever an interval of a pad is for: who asked, else the account it was made for, else nobody by name. */
const holdsPad = (i: { principal?: PrincipalId | null; accountId: AccountId | null }): PrincipalId => i.principal ?? (i.accountId === null ? '' : sessionId(i.accountId));

/** Who has a pad then, by its timetable: `by` themselves do not count. */
function padTaken(u: UniverseCore, pad: PadRec, span: Span, by: PrincipalId): { by: PrincipalId; until: number } | null {
  const [from, to] = ticksOfSpan(u, span);
  const held = pad.timetable.intervals.find((i) => i.fromTick < to && from < i.toTick && holdsPad(i) !== by);
  if (!held) return null;
  return { by: holdsPad(held), until: 'ticks' in span ? held.toTick : upAt(u, held.toTick) };
}

/** Whoever has a place, or a part of its ground, for some of the time; null: nobody. */
function holderOf(u: UniverseCore, at: Place, span: Span, by: PrincipalId): { by: PrincipalId; until: number } | null {
  for (const b of u.booked.values()) if (b.by !== by && range(b.span)[1] > nowOf(u, b.span) && crosses(u, b.span, span) && meets(u, b.place, at)) return { by: b.by, until: endFor(u, span, b.span) };
  const pad = padOf(u, at);
  if (pad) return padTaken(u, pad, span, by);
  const ground = groundOf(at);
  if (!ground) return null;
  for (const p of padsOf(u).values()) {
    if (p.bodyId !== ground.body || v3.dist(dirFromLatLon(p.latitude, p.longitude), ground.dir) * u.system.body(ground.body).radius > p.mountRadius + GROUND_NEEDED) continue;
    const taken = padTaken(u, p, span, by);
    if (taken) return taken;
  }
  return null;
}

/** Up-time is held for half an hour at most, a tick of a pad however far ahead it is. */
function bounded(u: UniverseCore, s: Span): Span {
  if ('ticks' in s) return { ticks: [...s.ticks] };
  const most = u.up + AHEAD_MS;
  return { upMs: [s.upMs[0] < most ? s.upMs[0] : u.up, Math.min(s.upMs[1], most)] };
}

function dropLapsed(u: UniverseCore): void {
  for (const [key, b] of [...u.booked]) if (range(b.span)[1] <= nowOf(u, b.span)) u.booked.delete(key);
}

export const bookingsOf = (u: UniverseCore): Bookings => ({
  free: (at, span, by) => holderOf(u, at, bounded(u, span), by) === null,
  book({ place, by, span: asked }) {
    dropLapsed(u);
    const span = bounded(u, asked);
    const held = holderOf(u, place, span, by);
    if (held) return { ok: false, ...held };
    u.booked.set(`${by}@${nameOf(u, place)}`, { format: 1, place: structuredClone(place), by, span });
    return { ok: true, until: range(span)[1] };
  },
  extend(at, by, to) {
    const key = `${by}@${nameOf(u, at)}`;
    const b = u.booked.get(key);
    // (One that lapsed is somebody else's to ask for: it is booked again or not at all.)
    if (!b || range(b.span)[1] <= nowOf(u, b.span)) return null;
    const [from, until] = range(b.span);
    const span = bounded(u, 'ticks' in b.span ? { ticks: [from, to] } : { upMs: [from, to] });
    const end = range(span)[1];
    if (end <= until || holderOf(u, at, 'ticks' in span ? { ticks: [until, end] } : { upMs: [until, end] }, by)) return until;
    u.booked.set(key, { ...b, span });
    return end;
  },
  release(by) {
    for (const [key, b] of [...u.booked]) if (b.by === by) u.booked.delete(key);
  },
});

/** Who has a place booked at this moment. */
export const bookedNow = (u: UniverseCore, at: Place): PrincipalId | null => holderOf(u, at, { upMs: [u.up, u.up + 1] }, '')?.by ?? null;

/** The first of some places that is free, held for whoever asks; null: every one is taken. */
export function bookFirst(u: UniverseCore, places: Iterable<Place>, by: PrincipalId, span: Span): Place | null {
  const { book } = bookingsOf(u);
  for (const place of places) if (book({ place, by, span }).ok) return place;
  return null;
}

/** Points of the ground about one, the nearest first, each clear of the next for whoever lands there, and of what stands there now. */
export function* groundAbout(u: UniverseCore, { body, lat, lon }: { body: string; lat: number; lon: number }, within: number): Generator<Place> {
  const { radius } = u.system.body(body);
  // (A little more than two need, so that rounding makes no neighbours of them.)
  const step = 2.02 * GROUND_NEEDED;
  const east: Vec3 = { x: -Math.sin(lon), y: Math.cos(lon), z: 0 };
  const middle = dirFromLatLon(lat, lon);
  const north = v3.cross(middle, east);
  const homes = homesOn(u, body);
  for (let ring = 0; ring * step <= within; ring++) {
    const sides = Math.max(1, 6 * ring);
    for (let k = 0; k < sides; k++) {
      // (A ring is a hexagon: its corners, and as many between them as fit.)
      const corner = Math.floor(k / Math.max(1, ring));
      const part = ring === 0 ? 0 : (k % ring) / ring;
      const at = (c: number): [number, number] => [Math.cos((c * Math.PI) / 3) * ring * step, Math.sin((c * Math.PI) / 3) * ring * step];
      const [a, b] = [at(corner), at(corner + 1)];
      const dir = v3.normalize(v3.addScaled(v3.addScaled(v3.scale(middle, radius), east, a[0] + (b[0] - a[0]) * part), north, a[1] + (b[1] - a[1]) * part));
      if (standsNear(u, body, dir, GROUND_NEEDED).length > 0 || u.towns?.standsNear(body, dir, GROUND_NEEDED) === true || homes.some((h) => v3.dist(h.dir, dir) * radius < GROUND_NEEDED + h.reach)) continue;
      yield { kind: 'point', body, lat: Math.asin(dir.z), lon: Math.atan2(dir.y, dir.x) };
    }
  }
}

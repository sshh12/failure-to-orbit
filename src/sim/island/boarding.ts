/**
 * WHETHER SOMEBODY MAY SIT DOWN OR GET UP, judged once by the authoritative island where they stand: the place is free and in reach,
 * nothing solid is between them and the way there, and its door is open or opens to them. What comes of it is a `Way`.
 */
import type { StationDef } from '@/core/contracts/form';
import type { PartKey } from '@/core/contracts/ids';
import type { Person, PersonOp, PersonRules, SuitDef } from '@/core/contracts/person';
import { zoneAt } from '@/core/form/zones';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { passing, placeIn } from '../person/frames';
import { handsOf, newHands } from '../person/hands';
import { partFrame, pathsFrom, stationOf, wayIn } from '../person/hold';
import { IN_THE_WAY, TOO_FAR } from '../person/uses/registry';
import { nameOfPart, samePart } from '../vessel/ids';
import type { IslandImpl } from './island';
import type { Rec } from './members';
import { around, bodyProfile, type Somebody, tickOfStep, timed } from './persons';
import { freePlace, sitsThere } from './seats';
import type { Found, Surroundings } from './surroundings';

type Path = StationDef['paths'][number];

/** An outcome, and the door that is set off for it. */
export interface Way {
  op: PersonOp;
  door: { key: PartKey; joint: string; to: number } | null;
}

/** Over the soles, m: in the room they stand in, whatever its floor's height to the millimetre. */
const KNEES = 0.5;

const SHUT = 'The door is shut';

const hands = newHands();

export function sizeOf(p: Pick<Person, 'body'>, at: Surroundings, rules: PersonRules): { r: number; h: number; step: number } {
  return p.body.suit === null ? rules.size : ((at.gear(p.body.suit) as SuitDef | null) ?? rules.size);
}

/** Whoever stands there (axes of the part) is in the room of the seat already: its door is behind them. */
function indoors(f: Found, station: StationDef, soles: Vec3, at: Surroundings, key: PartKey): boolean {
  const form = f.part.def.form!;
  const { channels } = at.thing(key)!;
  const room = zoneAt(form, v3.fromTuple(station.at), channels);
  return room !== '' && zoneAt(form, v3.addScaled(soles, v3.fromTuple(station.up), KNEES), channels) === room;
}

const beginning = (path: Path): Vec3 => v3.fromTuple(path.points[0]!);

/** The door of a path as somebody needs it who goes that way: null = no other than it is, else what sets it off, or why they cannot. */
function opened(door: ReturnType<Surroundings['door']>, key: PartKey, needed: boolean): Way['door'] | string {
  if (door === null || door.wide || !needed) return null;
  return door.opens ? { key, joint: door.joint, to: door.open } : SHUT;
}

/** The door to set off on the way from a place (axes of the part) to a path and along it, or one sentence. */
function through(f: Found, key: PartKey, station: StationDef, path: Path, from: Vec3, up: Vec3, size: ReturnType<typeof sizeOf>, at: Surroundings): Way['door'] | string {
  const door = at.door(f, path.door);
  const met = at.walk(partFrame(key), from, beginning(path), up, size, (x) => door !== null && x.kind === 'part' && samePart(x, key) && x.joint === door.joint);
  if (met === 'blocked') return IN_THE_WAY;
  return opened(door, key, met === 'leaf' || !indoors(f, station, beginning(path), at, key));
}

/** The station somebody on foot asks for: the one named, else the first free one the craft is flown from. Or one sentence. */
export function wayToStation(island: IslandImpl, s: Somebody, rec: Rec | null, asked: { craftId: string | null; key: PartKey | null; item: string | null; number: number }): Way | string {
  const rules = island.deps.rules.person!;
  const { person: p } = s;
  const at = around(island);
  if (p.body.hurt >= 1 || p.mode === 'down' || p.mode === 'path') return 'Not now';
  let { key, item } = asked;
  let f: Found | null;
  if (rec !== null) {
    const craft = asked.craftId === null ? rec.vessel.helm.craft : rec.vessel.crafts.findIndex((c) => c.craftId === asked.craftId);
    const place = freePlace(island, rec, p.account, craft, key, item);
    if (place === null || typeof place === 'string') return place ?? 'No such seat';
    key = { ...nameOfPart(rec.vessel, place.part) };
    item = place.item;
    f = at.find(key);
  } else {
    f = key === null ? null : at.find(key);
    if (key !== null && item !== null && sitsThere(island, key, item, p.account)) return 'Somebody sits there';
  }
  const def = stationOf(f?.part.def.form ?? null, item ?? '');
  if (f === null || key === null || item === null || (rec === null && def === null)) return 'No such seat';
  const [me, part] = [at.now(p.frame), at.now(partFrame(key))];
  if (me === null || part === null) return 'No such seat';
  const from = quat.rotateInv(part.r, v3.sub(placeIn(me, p.p), part.o));
  const within = rules.reach.hand + rules.reach.slack;
  const paths = def === null ? [] : pathsFrom(def, from);
  // (Every path begins out of doors and they are inside: straight into it.)
  const inside = def !== null && indoors(f, def, from, at, key) && !paths.some(({ path }) => indoors(f, def, beginning(path), at, key!));
  const straight = inside ? v3.dist(from, v3.fromTuple(def.at)) : 0;
  if ((inside ? straight : paths[0]?.reach ?? Math.max(0, v3.len(from) - f.part.def.bounds.radius)) > within) return TOO_FAR;
  if (v3.len(passing(part, me, p.p).w) > rules.path.turning * DEG) return 'It turns too fast';
  const op = (path: string, seconds: number): PersonOp => ({ op: 'station', key: key!, item: item!, path, station: asked.number, from: tickOfStep(island, timed(seconds)) });
  // (A part that states no way in has nothing that could be in it either.)
  if (def === null || paths.length === 0 || inside) return { op: op('', rules.path.start + straight / rules.path.speed), door: null };
  at.people = [p];
  at.begin();
  const up = quat.rotateInv(part.r, quat.rotate(me.r, p.up));
  const { run } = handsOf(bodyProfile(island)!.def, p.values, hands);
  let why = '';
  for (const { path, reach } of paths) {
    if (reach > within) break;
    const door = through(f, key, def, path, from, up, sizeOf(p, at, rules), at);
    if (typeof door !== 'string') return { op: op(path.id, wayIn(def, key, asked.number, path.id, from, rules, run)!.length!), door };
    why ||= door;
  }
  return why;
}

/** Out of the station somebody holds, by the first of its paths that ends where they have room to stand and whose door opens. Or one sentence. */
export function wayFromStation(island: IslandImpl, s: Somebody): Way | string {
  const { person: p } = s;
  const rules = island.deps.rules.person!;
  if (p.mode !== 'station' || p.hold === null) return 'They hold no station';
  const at = around(island);
  const { key } = p.hold;
  const f = at.find(key);
  const def = stationOf(f?.part.def.form ?? null, p.hold.item);
  const frame = partFrame(key);
  const paths = def?.paths.filter((x) => x.points.length > 0) ?? [];
  if (f === null || def === null || paths.length === 0) return { op: { op: 'leave', frame, p: v3.clone(p.p) }, door: null };
  at.people = [p];
  at.begin();
  let why = '';
  for (const path of paths) {
    const end = beginning(path);
    const door = at.fits(frame, end, p.up, sizeOf(p, at, rules)) ? opened(at.door(f, path.door), key, !indoors(f, def, end, at, key)) : 'There is no room to get out';
    if (typeof door !== 'string') return { op: { op: 'leave', frame, p: end }, door };
    why ||= door;
  }
  return why;
}

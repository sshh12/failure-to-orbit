/**
 * TO ANOTHER SHIP IN ORBIT, and onto its port: into an orbit about the same body, onto the other's own orbit some way behind it, from
 * there with the thrusters to where it is safe to wait, and in along the line before the port. What the craft carries on a port of its
 * own comes along as a part of it.
 */
import type { CraftId, PartKey } from '@/core/contracts/ids';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { Capabilities, PlanState, PlanWorld, SeenCraft, SeenPort } from '@/core/contracts/plan';
import { facesFit } from '@/core/defs/sockets';
import { quat } from '@/core/math/quat';
import { clamp, DEG } from '@/core/math/scalar';
import { v3 } from '@/core/math/vec3';
import type { BodyInfo } from '@/sim/bodies';
import { makeOrbit, propagate } from '@/sim/orbit';
import { apsidesOf, bodyOf, floorOf, inOrbit, lowOf } from '../body';
import { before, berthOf, type Berth, gateOf, halfWidth, keepOut, keepsUp, kgToDock, outside, type Pair, thrustersOf, wayRound, weakest } from '../laws/approach';
import { inTime } from '../laws/burn';
import { apsesOf, toShip, trailing } from '../laws/meet';
import { alongWith, beginsTurn, goesNow, hasSetOut, isUnderWay, nextTurn, othersAt, PLACE, placeByName, placeOf, QUEUE, roomAt, type Station } from '../laws/queue';
import type { Beside } from '../legs/close-in';
import { toBurn } from '../legs/burn';
import { craftOf } from '../requirements';
import { metres } from '../say';
import { hostOf } from '../state';
import { cannotPush, ORBIT } from './orbit';
import { climb, leg, type GoalOf, type Ladder, type LegDraft, type No, type Rung } from './rung';

type Meet = GoalOf<'meet'> | GoalOf<'dock'>;

/** m behind the other where the engines have done their part, and how far beside that they may end. */
const BEHIND = 5000;
const SLACK = 1500;
/** Within this, m, and slower than this, m/s, the thrusters have the rest. */
const NEAR = 10e3;
const SLOW = 10;
/** An hour of waiting is worth this much, m/s. */
const PATIENCE = 0.5;
/** A port is to be free for this long, s; and so far ahead, s, a promise is reckoned with. */
const LOOKS = 90;
const PROMISED = 3600;
/** From this gap between the faces, m, the last leg goes in; how near to it it may begin. */
const STAND = 8;
const ROOM = 2;
const STRAIGHT = 5 * DEG;
/** What waits for a piece of which nothing is to be seen looks again after this long, s, and rests until then. */
export const SELDOM = 900;
/** It waits for nobody any more once its thrusters have only this many times what docking takes: that can still be done then, or something else. */
const KEEPS = 1.4;
/** It has come to rest beside the other, m/s; m the way there ends beside its point. */
const RESTS = 0.2;
const BESIDE = 10;
/** Two that go so nearly alike on one orbit, m/s, are about as far apart hours before and after: by so much, m, it may have slipped, else it makes a few steps, m, and tries again. */
const ALIKE = 0.02;
const SLIPS = 2500;
const STEPS = 100;
/** Whoever waits may drift this far from its place, m, before it goes back there, and with others about only this share of the way to the nearest: the next place is four times as far as the first of these, and the station itself further than the second. */
const DRIFTS = 50;
const DRIFTS_ALONE = 400;
const DRIFTS_SHARE = 0.25;
/** The line before a port may be begun this far beside it as long as that is outside the sphere, m. */
const WIDE = 15;
/** One second apart are two clocks. */
const APART = 1;
/** What a plan may begin with, before it goes anywhere (a stage that is left behind, room to that), takes no longer, s. */
const SETS_OUT = 180;
/** Room to what else floats there before it sets out, m. */
const CLEAR = 50;
/** An orbit to come up to another from ends this far under it, m. */
const UNDER = 20e3;

const orbital = (body: string) => ({ frame: { kind: 'orbit', body }, engines: 'off' }) as const;
const dockedPeer = (craft: SeenCraft | null, own: string): PartKey | null => craft?.ports.find((p) => p.key.part === own)?.peer ?? null;

/** The craft with what it carries as one: a ladder that lets go of whatever is docked is not to let go of this. */
export const asOne = (s: PlanState): PlanState => ({ ...s, dockedTo: null });

interface Sides {
  host: CraftId;
  /** Null: beside it will do. */
  dock: { own: { craft: CraftId; part: string } | null; port: string | null } | null;
}

/** A slot of a plan whose turn has not come. */
const AWAITED: No = { no: 'Another piece of the plan has to stand first.' };

/** Who comes to whom, and by which ports where the goal says. */
function sidesOf(goal: Meet, s: PlanState, w: PlanWorld): Sides | No {
  if (goal.kind === 'meet') {
    const host = craftOf(goal.with, s);
    return 'no' in host ? host : { host: host.id, dock: null };
  }
  const { with: at } = goal;
  const mine = goal.own ? craftOf(goal.own.craft, s) : null;
  if (mine && 'no' in mine) return mine;
  const own = goal.own && mine ? { craft: mine.id, part: goal.own.part } : null;
  if (at.kind === 'port' || at.kind === 'craft') {
    const host = craftOf(at.kind === 'port' ? at.key.craft : at.craft, s);
    return 'no' in host ? host : { host: host.id, dock: { own, port: at.kind === 'port' ? at.key.part : null } };
  }
  const place = w.resolve(at, s.tick);
  if (place !== null && 'wait' in place) return AWAITED;
  const dock = place?.slot?.dock;
  return dock ? { host: dock.host.craft, dock: { own: own ?? { craft: s.craft, part: dock.own }, port: dock.host.part } } : { no: 'There is no port to dock with at that place.' };
}

/** The ports of this side: those it names, else its own that are free. */
function ownPorts(s: PlanState, caps: Capabilities, w: PlanWorld, own: NonNullable<Sides['dock']>['own']): SeenPort[] {
  const all = w.craft(own?.craft ?? s.craft, s.tick)?.ports ?? [];
  if (own !== null) return all.filter((p) => p.key.part === own.part);
  return all.filter((p) => caps.ports.some((mine) => mine.key.part === p.key.part));
}

interface Way extends Pair {
  berth: Berth;
  gap: number;
  aside: number;
  tilt: number;
  /** In the way in before the port. */
  inside: boolean;
  /** m still to go to its beginning. */
  left: number;
}

/** A turn by one radian is worth so many metres of way when a port is chosen. */
const TURN = 30;

function wayBy(s: PlanState, size: Capabilities['size'], target: SeenCraft, port: SeenPort, own: SeenPort): Way {
  const berth = berthOf(target, port, own, s.q);
  const at = v3.sub(s.r, target.r);
  const off = v3.sub(at, berth.base);
  const gap = v3.dot(off, berth.n);
  const aside = v3.len(v3.addScaled(off, berth.n, -gap));
  const from = gateOf(berth, outside(target, size));
  const gate = before(berth, from);
  const isOutside = v3.len(at) >= keepOut(target, size);
  // (Whoever waits far behind may stand on that line as well.)
  const inside = gap > 0 && gap < from + 2 * WIDE && (aside < 3 * halfWidth(gap) || (isOutside && aside < WIDE && v3.dist(at, gate) < 2 * WIDE));
  return { own: own.key, port: port.key, berth, gap, aside, tilt: v3.len(quat.toRotVec(quat.mul(quat.conj(s.q), berth.q))), inside, left: wayRound(at, gate, keepOut(target, size)).left };
}

const usable = (p: SeenPort): boolean => p.free && p.armed && !p.covered;

/** Why no port of the other can be come to, in the order in which something can be done about it. */
function shut(ports: readonly SeenPort[]): string {
  const that = ports.length === 1 ? 'That port' : 'Every port that fits';
  if (ports.every((p) => !p.free)) return `${that} is taken.`;
  if (ports.every((p) => !p.free || p.covered)) return `${that} is covered.`;
  return `${that} is closed: whoever has that ship must arm it first.`;
}

/** The two ports that come together: the way in it is in already, else the shortest way there. */
function choose(s: PlanState, caps: Capabilities, w: PlanWorld, target: SeenCraft, dock: NonNullable<Sides['dock']>): Way | No {
  const mine = ownPorts(s, caps, w, dock.own);
  const theirs = target.ports.filter((p) => dock.port === null || p.key.part === dock.port);
  const fits = theirs.filter((t) => mine.some((p) => facesFit(p, t)));
  if (fits.length === 0) return { no: 'It has no free port that fits.' };
  const open = fits.filter(usable);
  if (open.length === 0) return { no: shut(fits) };
  const ways = open.flatMap((t) => mine.filter((p) => facesFit(p, t)).map((p) => wayBy(s, caps.size, target, t, p)));
  const cost = (x: Way): number => (x.inside ? x.aside - 1e9 : x.left) + TURN * x.tilt;
  const way = ways.reduce((a, b) => (cost(b) < cost(a) ? b : a));
  const [a, b] = [mine, open].map((ports, i) => ports.find((p) => p.key.part === (i === 0 ? way.own : way.port).part)!) as [SeenPort, SeenPort];
  const fastest = Math.min(a.capture.maxRateDegPerS, b.capture.maxRateDegPerS) * DEG;
  const turning = v3.len(target.w);
  // (What stands on a stage that may go first is lighter: it is looked at again then.)
  const canFollow = caps.next !== undefined || keepsUp(turning, v3.len(before(way.berth, gateOf(way.berth, outside(target, caps.size)))), weakest(s, caps));
  return turning > fastest || !canFollow ? { no: 'It turns too fast to dock with.' } : way;
}

interface Scene {
  s: PlanState;
  caps: Capabilities;
  w: PlanWorld;
  body: BodyInfo;
  host: CraftId;
  target: SeenCraft;
}

const byThrusters = ({ s, caps, w, body, host }: Scene, at: Beside): Record<string, unknown> => ({ to: host, at, mu: body.mu, by: thrustersOf(s, caps, w) });

function closing(scene: Scene, at: Beside): LegDraft {
  const { s, host } = scene;
  const frame = orbital(s.body);
  return leg('close-in', at.kind === 'behind' ? 'Closing in, to wait behind' : 'Closing in', at.kind === 'behind' ? `Close in and wait ${metres(at.distance)} behind` : 'Close in', {
    needs: ['slide', 'attitude'],
    at: { kind: 'craft', craft: host },
    params: byThrusters(scene, at),
    entry: frame,
    exit: { ...frame, speed: [0, Infinity] },
  });
}

/** Whether it goes along with the other already, `distance` behind it. */
function waits({ s, body, target }: Scene, distance: number, alike = RESTS, beside = 2 * BESIDE): boolean {
  const { r0, v0 } = trailing(makeOrbit(s.body, body.mu, target.r, target.v, 0), distance, 0);
  return v3.dist(s.r, r0) < beside && v3.dist(s.v, v0) < alike;
}

/**
 * The stage under a craft that cannot come near another ship as it is: it goes before that when what stands on it can. (It has too
 * little for the thrusters, they are too far from the middle, or something lies over the port.)
 */
function lightened(s: PlanState, caps: Capabilities, w: PlanWorld, away: number, own: string | null, docks: boolean): LegDraft | No | null {
  const can = (c: Capabilities, kg: number): boolean => weakest({ kg }, c) > 0 && (c.space?.rcsKg ?? 0) >= kgToDock({ kg }, thrustersOf({ ...s, kg }, c, w), away);
  const covered = docks && caps.ports.length > 0 && caps.ports.every(({ key }) => (own !== null && key.part !== own) || w.craft(key.craft, s.tick)?.ports.some((p) => p.key.part === key.part && p.covered) === true);
  const [first] = s.stages;
  const next = caps.next;
  if (can(caps, s.kg) && !covered) return null;
  if (first === undefined || next === undefined || s.stages.length < 2 || !can(next, s.kg - first.left - first.dry)) return covered || !(weakest(s, caps) > 0) ? null : { no: 'Its thrusters have too little left to come near another ship.' };
  return leg('configure', 'Leaving the stage behind', 'Leave the stage behind', { primitive: 'powered', params: { stage: true }, entry: orbital(s.body), exit: { frame: s.frame, engines: 'off' } });
}

/** From the orbit it is in to a point behind the other. */
function engines({ s, caps, w, body, target }: Scene, nth: Nth): LegDraft | No {
  const now = s.tick / TICKS_PER_SECOND;
  const own = makeOrbit(s.body, body.mu, s.r, s.v, now);
  const to = trailing(makeOrbit(s.body, body.mu, target.r, target.v, now), reached(nth), now);
  const floor = body.radius + floorOf(body.def);
  const far = Math.max(apsesOf(own).ra, apsesOf(to).ra);
  const way = toShip(own, to, { from: now, floor, ceiling: Math.min(2 * far, (body.soiRadius ?? Infinity) / 2), slack: [SLACK, SLACK], patience: PATIENCE, can: inTime(s, caps, w) });
  if (way === null) return cannotPush(caps, 'I find no way to it from here.');
  return toBurn(s, caps, w, { why: way.first === way.match ? 'match' : v3.len(way.first.dv) < 5 ? 'correct' : 'meet', ...way.first });
}

/** Of a piece of a plan: how many come before it there. What comes for itself has none. */
type Nth = number | null;

/** The other craft and the way to it, for one that is joined to nothing but what it carries. */
function sceneOf(state: PlanState, caps: Capabilities, w: PlanWorld, host: CraftId, target: SeenCraft): Scene | No {
  const s = asOne(state);
  const body = bodyOf(w, target.body);
  if (body === null) return { no: 'Nobody knows the body it is at.' };
  const theirs = apsidesOf(target, body);
  if (theirs.pe < floorOf(body.def) || !Number.isFinite(theirs.ap)) return { no: 'That ship is in no orbit it stays in.' };
  if (!(weakest(s, caps) > 0) && caps.next === undefined) return { no: 'It has no thrusters for every direction: it cannot come near another ship.' };
  return { s, caps, w, body, host, target };
}

const isOrbiting = ({ s, body, target }: Scene): boolean => !s.landed && s.body === target.body && inOrbit(s, body);

/** Into an orbit from which the other is met. */
function up({ s, caps, w, body, host, target }: Scene, began: number): LegDraft | No | 'done' {
  const orbit = Math.max(floorOf(body.def), Math.min(lowOf(body.def), apsidesOf(target, body).pe - UNDER));
  return climb(ORBIT, s, caps, w, { kind: 'orbit', body: target.body, pe: orbit, ap: orbit, plane: { of: host } }, began);
}

/** So near and so slow that the thrusters have the rest. */
function isNear({ s, target }: Scene): boolean {
  return v3.dist(s.r, target.r) < NEAR && v3.dist(s.v, alongWith(target, s.r)) < SLOW;
}

/** m behind the other where the engines leave it: the pieces of a plan do not all come to one point. */
const reached = (nth: Nth): number => BEHIND + PLACE * (nth ?? 0);

/** Whether it would be behind the other as far as it has come, on everybody's clock now: what is left of its speed has carried it on for hours by then. */
function isBehindNow({ s, w, body, host }: Scene, distance: number): boolean {
  const target = w.craft(host, w.liveTick);
  if (target === null || target.body !== s.body) return false;
  const back = propagate(makeOrbit(s.body, body.mu, s.r, s.v, 0), (w.liveTick - s.tick) / TICKS_PER_SECOND);
  const { r0 } = trailing(makeOrbit(s.body, body.mu, target.r, target.v, 0), distance, 0);
  return v3.dist(back.r, r0) < SLIPS && v3.dist(back.v, alongWith(target, back.r)) < 2 * RESTS;
}

/** On a clock of its own. */
const isAhead = ({ s, w }: Scene, began: number): boolean => began - w.liveTick > APART * TICKS_PER_SECOND && s.tick >= began;
const home = ({ s, w }: Scene): LegDraft => leg('home', "Going back to everybody's time", "Go back to everybody's time", { entry: orbital(s.body), exit: { frame: s.frame }, clock: { warp: false, until: w.liveTick } });

/** On a clock of its own it can come beside where the other will be, and no nearer: back on everybody's it is as far behind it. Null: it is on that. */
function toEverybody(scene: Scene, began: number, nth: Nth): LegDraft | null {
  if (!isAhead(scene, began)) return null;
  const distance = reached(nth);
  if (isBehindNow(scene, distance)) return home(scene);
  // (This plan has brought it to rest there: what has pushed the other since then is not undone by doing it again.)
  if (scene.s.tick - began > SETS_OUT * TICKS_PER_SECOND) return null;
  // (Too much is left of its speed where it stands already: with a few steps more it comes to rest anew.)
  return closing(scene, { kind: 'behind', distance: waits(scene, distance, ALIKE) ? distance + STEPS : distance });
}

/** From afar: with the engines; but what pushes the other while this one is ahead of it moves it by kilometres until then, and by nothing now. */
const reaches = (scene: Scene, began: number, nth: Nth): LegDraft | No => (isAhead(scene, began) && isBehindNow(scene, reached(nth)) ? home(scene) : engines(scene, nth));

/** What comes first where it is near: a stage that has to go, room to what floats beside it, and everybody's time. `docks`: the port of its own that has to be bare for that. */
function settled(scene: Scene, began: number, nth: Nth, docks: { own: string | null } | null): LegDraft | No | null {
  const { s, caps, w, host, target } = scene;
  const away = v3.dist(s.r, target.r);
  if (away <= outside(target, caps.size)) return toEverybody(scene, began, nth);
  const lighter = lightened(s, caps, w, away, docks?.own ?? null, docks !== null && s.tick === began);
  if (lighter !== null) return lighter;
  const id = w.near(s);
  const other = id === null || id === host ? null : w.craft(id, s.tick);
  // (What it has just thrown off is in the way behind it.)
  if (id === null || other === null || v3.dist(other.r, s.r) >= other.radius + caps.size.radius + CLEAR) return toEverybody(scene, began, nth);
  const distance = other.radius + caps.size.radius + CLEAR;
  return leg('clear-off', 'Backing away', 'Back away', { needs: ['slide', 'attitude'], at: { kind: 'craft', craft: id }, params: { from: id, distance: distance + 1 }, entry: orbital(s.body), exit: orbital(s.body) });
}

/** Out of the sphere round the other. */
function out({ s, caps, host, target }: Scene): LegDraft {
  const clear = outside(target, caps.size);
  return leg('clear-off', 'Backing away', `Back away to ${metres(Math.round(clear))}`, {
    needs: ['slide', 'attitude'],
    at: { kind: 'craft', craft: host },
    params: { from: host, distance: clear },
    entry: orbital(s.body),
    exit: { ...orbital(s.body), distance: [clear - 1, Infinity], speed: [0, RESTS] },
  });
}

const stationOf = ({ s, w, body, host, target }: Scene): Station => ({ s, w, mu: body.mu, host, target });

/** To its place behind the other; null: it is there. */
function toQueue(scene: Scene, nth: number, began: number): LegDraft | null {
  const { s, caps, target } = scene;
  if (v3.dist(s.r, target.r) < keepOut(target, caps.size)) return out(scene);
  const station = stationOf(scene);
  const distance = placeOf(station, nth);
  const isThere = waits(scene, distance) || (s.tick === began && waits(scene, distance, RESTS, clamp(DRIFTS_SHARE * roomAt(station), DRIFTS, DRIFTS_ALONE)));
  return isThere ? null : closing(scene, { kind: 'behind', distance });
}

const waiting = (s: PlanState, now: string, next: string, until: number, rests = false): LegDraft => leg('wait-for', now, next, { params: { rests }, entry: orbital(s.body), exit: { frame: s.frame }, clock: { warp: false, until } });

/** What the thrusters have, by what they need to dock from here and to come away again. */
function lasts({ s, caps, w, target }: Scene): number {
  const by = thrustersOf(s, caps, w);
  const has = by.resource === null ? 0 : Math.min(s.resources[by.resource] ?? 0, caps.space?.rcsKg ?? 0);
  return has / kgToDock(s, by, v3.dist(s.r, target.r));
}

/** To a station that has no port for it yet: behind that, until `awaited` is there, as long as what is left leads on from there as well. */
export function waitBehind(state: PlanState, caps: Capabilities, w: PlanWorld, { host, nth, awaited }: { host: CraftId; nth: number; awaited: string }, began: number): LegDraft | No | 'done' {
  const target = w.craft(host, state.tick);
  if (target === null) return { no: 'That craft is not there any more.' };
  const scene = sceneOf(state, caps, w, host, target);
  if ('no' in scene) return scene;
  if (!isOrbiting(scene)) return up(scene, began);
  if (!isNear(scene)) return reaches(scene, began, nth);
  const { s } = scene;
  const first = settled(scene, began, nth, null) ?? toQueue(scene, nth, began);
  // (What comes after the wait is another plan: it begins with that piece in its place.)
  if (first !== null || s.tick !== began) return first ?? 'done';
  if (lasts(scene) < KEEPS) return { no: `${awaited} has not come. It keeps what its thrusters have left, to dock or to come home.` };
  // (With nobody on the way in or out it will not be there so soon.)
  const station = stationOf(scene);
  const isSoon = othersAt(station).some((x) => isUnderWay(station, x));
  return waiting(s, `Waiting for ${awaited}`, `Wait for ${awaited}`, isSoon ? nextTurn(s.tick, nth) : s.tick + SELDOM * TICKS_PER_SECOND, !isSoon);
}

/** Beside another craft, or onto a port of it. */
export function meet(nth: Nth, ...[state, caps, w, goal, began]: Parameters<Rung<Meet>>): LegDraft | No | 'done' {
  const sides = sidesOf(goal, state, w);
  if ('no' in sides) return sides;
  const { host, dock } = sides;
  const { own } = dock ?? { own: null };
  const target = w.craft(host, state.tick);
  if (target === null) return { no: 'That craft is not there any more.' };
  // It is there: by the ports as they are, or as the last leg leaves them.
  if (dock === null ? state.dockedTo === host : own !== null ? dockedPeer(w.craft(own.craft, state.tick), own.part)?.craft === host : state.dockedTo === host && dock.port === null) return 'done';
  if (dock !== null && dock.port !== null && target.ports.some((p) => p.key.part === dock.port && p.peer !== null && p.peer.craft === (own?.craft ?? state.craft))) return 'done';
  if (state.tick !== began && state.dockedTo === host) return 'done';
  const carries = own !== null && own.craft !== state.craft;
  if (carries && state.tick === began && state.dockedTo === null) return { no: 'What it is to bring is not on this craft.' };
  if (carries && dockedPeer(w.craft(own.craft, state.tick), own.part)?.craft === state.craft) return { no: 'It holds what it brings by the port that is to dock.' };
  const hangs = hostOf(state);
  if (hangs !== null && !(carries && hangs === own.craft)) {
    const { frame } = state;
    return leg('configure', 'Undocking', 'Undock', { params: { undock: null, from: hangs }, entry: { frame, engines: 'off' }, exit: { frame } });
  }
  const scene = sceneOf(state, caps, w, host, target);
  if ('no' in scene) return scene;
  if (!isOrbiting(scene)) return up(scene, began);

  const { s } = scene;
  const at = v3.sub(s.r, target.r);
  const away = v3.len(at);
  const near = isNear(scene);
  const first = near ? settled(scene, began, nth, dock === null || carries ? null : { own: dock.own?.part ?? null }) : null;
  if (first !== null) return first;
  if (dock === null) {
    const wanted = goal.kind === 'meet' ? goal.distance + target.radius + caps.size.radius : 0;
    if (away <= Math.max(wanted, outside(target, caps.size)) + BESIDE && v3.dist(s.v, target.v) < RESTS) return 'done';
    if (near && away < keepOut(target, caps.size)) return out(scene);
    return near ? closing(scene, { kind: 'beside', distance: wanted }) : reaches(scene, began, nth);
  }
  const way = choose(s, caps, w, target, dock);
  if ('no' in way) return way;
  if (!near) return reaches(scene, began, nth);
  // (Before that a fairing may still lie over it, which goes on the way.)
  if (s.tick === began && ownPorts(s, caps, w, dock.own).some((p) => p.covered && p.key.part === way.own.part)) return { no: 'Its own port is covered.' };
  const { gap, inside } = way;
  const pair: Pair = { own: way.own, port: way.port };
  const place = { kind: 'port', key: way.port } as const;
  const later = (tick: number, seconds: number): number => tick + Math.round(seconds * TICKS_PER_SECOND);
  const booked = (seconds: number): LegDraft['book'] => ({ place, span: { ticks: [s.tick, later(s.tick, seconds)] } });
  const isFree = (tick: number): boolean => w.free(place, { ticks: [tick, later(tick, LOOKS)] });
  const most = later(began, PROMISED);
  if (!inside && s.tick < most) {
    const isTaken = !isFree(s.tick);
    const mine = nth ?? placeByName(s.craft);
    // (Two pieces that come from afar see nothing of each other: both stop first where they do. What has set out from there goes on.)
    const comes = nth !== null && away > QUEUE - PLACE / 2 && !hasSetOut(stationOf(scene), nth);
    const back = isTaken || comes ? toQueue(scene, mine, began) : null;
    if (back !== null) return back;
    // (Of the others it is known where they are now, and no more.)
    const isTurn = !comes || (s.tick === began ? goesNow(stationOf(scene), nth, lasts(scene) < KEEPS) : beginsTurn(s.tick, nth));
    // (Another may be through sooner than it said: a wait that has begun is a short one.)
    let until = nextTurn(s.tick, mine);
    while (s.tick !== began && until < most && !isFree(until)) until = nextTurn(until, mine);
    if (isTaken) return waiting(s, 'Waiting for the port to be free', 'Wait for the port to be free', until);
    if (!isTurn) return waiting(s, 'Waiting for its turn to dock', 'Wait for its turn to dock', until);
  }
  const params = { pair, gap: STAND, by: thrustersOf(s, caps, w) };
  const common = { needs: ['slide', 'attitude'], at: place, params, entry: orbital(s.body) };
  if (inside && gap < STAND + ROOM && way.tilt < STRAIGHT) return leg('dock', 'Docking', 'Dock', { ...common, exit: { frame: s.frame, engines: 'off' }, book: booked(300) });
  if (inside) return leg('approach-axis', 'Flying in to the port', 'Fly in to the port', { ...common, exit: orbital(s.body), book: booked(gap + 200) });
  if (away < keepOut(target, caps.size)) return out(scene);
  return { ...closing(scene, { kind: 'port', pair }), book: booked(away / 2 + 600) };
}

export const MEET: Ladder<Meet> = [(...at) => meet(null, ...at)];

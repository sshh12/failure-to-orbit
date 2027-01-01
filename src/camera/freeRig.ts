/**
 * THE CAMERA THAT FLIES BY ITSELF (mode 'free'), for whoever only looks on: the hands give it a direction and a lever that reaches from
 * a walk to a tenth of the way to a moon in a second, and by itself it goes from one thing to the next.
 *
 * IT STANDS IN A FRAME, and what it is at stands still in the picture: the ground turns with its body, a station goes round the world
 * with the camera beside it. The frame is that of the thing it came close to, or was sent to, until it is far off again; else of
 * the body below it; far from every body, one that does not turn. Where it is, how it looks and how it goes are held in the axes of
 * that frame, so another origin of ROOT is nothing to it. A change of frame moves nothing in the picture in which it happens: taken up
 * by a thing the camera goes with it at once, and what a thing that is left had given it dies away.
 *
 * NEAR A SURFACE IT IS SLOW: no faster than its height, or the gap to the nearest thing, in a second. So full speed from a pad
 * is a climb that grows, and full speed to a wall ends at the wall. It is never under the ground; where the heights of that are still
 * on their way it comes no lower than it is, and waits.
 */
import type { FrameRef, Pose } from '@/core/contracts/frames';
import type { DefLibrary } from '@/core/contracts/defs';
import type { CameraState } from '@/core/contracts/render';
import type { SimSnapshot } from '@/core/contracts/sim';
import type { TerrainProvider } from '@/core/contracts/terrain';
import type { View } from '@/core/contracts/view';
import { quat } from '@/core/math/quat';
import { clamp, DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { below, CLEAR, frameIn, levelled, levelling, radiusIn, roomAt, seenFrom, sightOf, sightsIn, speedOf, toldIn, turned, viewOf, within, type Aim, type Below, type Gaze, type Sight } from './aims';
import { approach, slerpDir, smoothBlend, viewForward, viewUp, type FlightCameraRig } from './cameraMath';
import { bodyUnder, sameRef } from './looker';

const FOV = 60 * DEG;
const FOV_RANGE = [20 * DEG, 85 * DEG] as const;
/** The lever's ends: 1 m/s and this many decades more. */
const DECADES = 7;
/** However near something is, it goes this fast, m/s: as somebody who runs. */
const SLOWEST = 3;
/** Time constants, s: of what the hands ask for, and of what is left of the speed of a thing that was left. */
const ANSWERS = 0.1;
const DIES = 0.4;
/** Slower than this, m/s, it stands. */
const STILL = 1e-3;
/**
 * A thing takes the camera along within so many of its own radii, or so many seconds of the speed it goes by at, for a camera slows down as it
 * comes near; but no further than this off, m. It is left beyond the other, m, or beyond so many radii where the ground is nearer.
 */
const TAKES = { radii: 3, seconds: 1.2, most: 15_000 };
const LEAVES = 20_000;
const LEAVES_LOW = 4;
/** Over the ground of a body by this share of its radius the camera turns with it no more, and below the other it does again. */
const OVER = [0.5, 0.6] as const;
/** What is gone to is looked at from so many of its radii, and from so far above the horizon; a whole body from further off. */
const STANDS_OFF = 2.6;
const BODY_OFF = 2.2;
const FROM_ABOVE = 25 * DEG;
/** The way there takes so long, s: a little, and more for every e-fold of the distance. */
const WAY = { least: 0.8, each: 0.28, most: 5 };
/** By this share of it the eye looks along the last of the way, and from this one on the session is told of the end of it: of a thing at once, for what it is not told to look at it leaves out. */
const TURNS = 0.6;
const TELLS = 0.3;
/** Its way leads round a body and not through it: so much of the distance to the nearer end it is up at least. */
const RISES = 0.15;

/** Where the camera is: in the axes of a frame. */
interface Spot extends Gaze {
  frame: FrameRef;
  p: Vec3;
}

/** On the way: about a point of the frame it ends in, by directions and the log of the distance. */
interface Way {
  from: Spot;
  /** Where that was about its body when it was last in the picture, in axes that do not turn, and how fast it went. */
  left: { at: Spot; v: Vec3 };
  to: Spot;
  about: Vec3;
  /** At `about` is a thing, and so no ground. */
  clear: boolean;
  seconds: number;
  t: number;
  /** It stands before ground whose heights are not in yet. */
  waits: boolean;
}

/** A place to go back to. `name`: of the thing it is beside. */
interface Stand {
  spot: Spot;
  name: string;
}

/** The same in ROOT axes, about a body, for a frame that is no more. */
interface Last {
  bodyId: string;
  p: Vec3;
  ahead: Vec3;
  up: Vec3;
}

export interface FreeRigOptions {
  defs: DefLibrary;
  terrain?: TerrainProvider;
  fovY?: number;
}

export interface FreeRig extends FlightCameraRig {
  /** What the hands push: to the right, ahead and up, -1..1 each, and the lever, 0..1. Said before every `update`. */
  fly(x: number, y: number, z: number, lever: number): void;
  /** To stand where another camera stands. */
  put(at: Pose, s: SimSnapshot): void;
  /** Said of every picture, whichever camera it is of: from that one it is taken over. */
  saw(s: SimSnapshot): void;
  /** Off to look at something. False: it is not in the picture; once it is, say so again. */
  goTo(aim: Aim, s: SimSnapshot): boolean;
  /** Back to where it was sent off from last. False: it never was, or that is beside what is not in the picture: once it is, say so again. */
  back(s: SimSnapshot): boolean;
  /** What is not in the picture and Back leads to; null: nothing. */
  behind(s: SimSnapshot): { craft: string; name: string } | null;
  /** What it was sent to does not come. Is what it was beside when it was sent there gone from the picture for it, Back leads there. */
  missed(s: SimSnapshot): void;
  /** Go with this from here on, however far off: with the nearest thing, or the ground. Null: as it comes, again. */
  keep(aim: Aim | null, s: SimSnapshot): boolean;
  readonly keeping: boolean;
  /** It is on its way to something by itself. */
  readonly going: boolean;
  /** How it goes in its frame, m/s, how high over the ground it is, m (NaN: the heights there are not in yet), and the room it is in. Of the last picture. */
  readonly speed: number;
  readonly height: number;
  readonly zone: string | null;
  /** What the session is to show for it; null before the first picture, and while no clock is known. */
  readonly view: View | null;
}

/** Whoever looks on, and is nobody. */
export const looksOn = (s: SimSnapshot): boolean => s.viewer !== undefined && s.viewer !== null && (s.viewer.mode === 'free' || s.viewer.mode === 'follow' || s.viewer.mode === 'menu') && s.viewer.person === null && s.viewer.station === null && s.activeVesselId === null;

export function createFreeRig(o: FreeRigOptions): FreeRig {
  const { defs, terrain } = o;
  const wide = o.fovY ?? FOV;
  let fovY = wide;
  let spot: Spot | null = null;
  let last: Last | null = null;
  let way: Way | null = null;
  let before: Stand | null = null;
  /** Where it was when it was sent to what was not in the picture: what it was beside there may be gone from it by the time it sets off. */
  let asked: Stand | null = null;
  let kept: FrameRef | null = null;
  let seen: SimSnapshot | null = null;
  let hand = { x: 0, y: 0, z: 0, lever: 0 };
  /** In the axes of the frame, m/s: by the hands, and left over from another frame. */
  let goes = v3.zero();
  let drifts = v3.zero();
  let shown = { speed: 0, height: 0, zone: null as string | null, view: null as View | null };

  const stop = (): void => {
    goes = v3.zero();
    drifts = v3.zero();
  };
  const freeOf = (bodyId: string, height: number, was: FrameRef | null): FrameRef => {
    const over = height / (defs.bodies[bodyId]?.radius ?? 1);
    const turns = over < OVER[0] || (over < OVER[1] && was?.kind === 'body' && was.body === bodyId);
    return turns ? { kind: 'body', body: bodyId } : { kind: 'orbit', body: bodyId };
  };
  /** A spot told in another frame. */
  const into = (s: SimSnapshot, x: Spot, frame: FrameRef): Spot | null => {
    const [a, b] = [frameIn(s, x.frame), frameIn(s, frame)];
    if (!a || !b) return null;
    const turn = (d: Vec3): Vec3 => quat.rotateInv(b.q, quat.rotate(a.q, d));
    return { frame, p: seenFrom(b, within(a, x.p)), ahead: turn(x.ahead), up: turn(x.up) };
  };
  /** The same place where its frame is gone, or there is none yet. */
  const found = (s: SimSnapshot): Spot => {
    if (spot && frameIn(s, spot.frame)) return spot;
    const body = s.bodies.find((b) => b.id === last?.bodyId);
    if (last && body) {
      const orbit: Spot = { frame: { kind: 'orbit', body: body.id }, p: last.p, ahead: last.ahead, up: last.up };
      const { bodyId, height } = below(defs, terrain, s, v3.add(body.rRoot, last.p));
      kept = null;
      stop();
      return into(s, orbit, freeOf(bodyId, height, null)) ?? orbit;
    }
    const at = s.viewer?.eyeRoot.p ?? v3.zero();
    const { id, rRoot } = s.bodies.find((b) => b.id === s.frame.origin.bodyId) ?? s.bodies[0]!;
    const far = v3.sub(at, rRoot);
    const { radius } = defs.bodies[id]!;
    const p = v3.len(far) > radius ? far : { x: BODY_OFF * radius, y: 0, z: 0 };
    return { frame: { kind: 'orbit', body: id }, p, ahead: v3.neg(v3.normalize(p)), up: v3.unitZ() };
  };

  /** What takes the camera along at a place: the thing it is with as long as that is not far, one it comes upon, the body. */
  const holds = (s: SimSnapshot, x: Spot, at: Vec3, under: Below, things: readonly Sight[], reach: number): FrameRef => {
    if (kept && frameIn(s, kept)) return kept;
    kept = null;
    const apart = (t: Sight): number => v3.dist(t.centre, at);
    if (x.frame.kind === 'part') {
      const { craft } = x.frame;
      const on = sightOf(defs, s, { kind: 'craft', craft });
      // (What has come to rest turns with the ground.)
      if (on && on.frame.kind === 'part' && apart(on) < LEAVES && (apart(on) < LEAVES_LOW * on.radius || apart(on) < under.height)) return x.frame;
    }
    if (v3.len(v3.new(hand.x, hand.y, hand.z)) > 0) {
      const here = speedOf(s, x.frame, at, under.bodyId);
      // (One that is faster than the camera flies goes by.)
      const comes = (t: Sight): boolean => {
        if (t.frame.kind !== 'part' || apart(t) >= under.height) return false;
        const by = v3.dist(speedOf(s, t.frame, at, t.bodyId), here) * s.time.rate;
        return by <= reach && apart(t) < Math.min(TAKES.most, Math.max(TAKES.radii * t.radius, TAKES.seconds * by));
      };
      const next = things.filter(comes).sort((a, b) => apart(a) - apart(b))[0];
      if (next) return next.frame;
    }
    return freeOf(under.bodyId, under.height, x.frame);
  };

  /** The same spot, now held by another frame. */
  const change = (s: SimSnapshot, x: Spot, frame: FrameRef, under: string): Spot => {
    if (sameRef(x.frame, frame)) return x;
    const next = into(s, x, frame);
    const [a, b] = [frameIn(s, x.frame), frameIn(s, frame)];
    if (!next || !a || !b) return x;
    const turn = (d: Vec3): Vec3 => quat.rotateInv(b.q, quat.rotate(a.q, d));
    goes = turn(goes);
    const at = within(a, x.p);
    drifts = frame.kind === 'part' ? v3.zero() : v3.add(turn(drifts), quat.rotateInv(b.q, v3.scale(v3.sub(speedOf(s, x.frame, at, under), speedOf(s, frame, at, under)), s.time.rate)));
    return next;
  };

  /** The hands' part of a picture. */
  const flown = (s: SimSnapshot, x: Spot, dt: number): Spot => {
    const axes = frameIn(s, x.frame)!;
    const at = within(axes, x.p);
    const under = below(defs, terrain, s, at);
    const things = sightsIn(s);
    const reach = 10 ** (DECADES * clamp(hand.lever, 0, 1));
    const gap = things.reduce((least, t) => Math.min(least, v3.dist(t.centre, at) - t.radius), under.room);
    const most = Math.min(reach, Math.max(SLOWEST, gap));
    const right = v3.normalize(v3.cross(x.ahead, x.up));
    const push = v3.add(v3.add(v3.scale(right, hand.x), v3.scale(x.ahead, hand.y)), v3.scale(x.up, hand.z));
    const hard = Math.max(1, v3.len(push));
    const wish = v3.scale(push, most / hard);
    goes = v3.lerp(goes, wish, approach(dt, ANSWERS));
    const fast = v3.len(goes);
    if (fast > most) goes = v3.scale(goes, most / fast);
    drifts = v3.scale(drifts, 1 - approach(dt, DIES));
    if (v3.len(wish) === 0 && v3.len(goes) < STILL) goes = v3.zero();
    if (v3.len(drifts) < STILL) drifts = v3.zero();
    const moves = v3.add(goes, drifts);
    let next = v3.len(moves) === 0 ? x : { ...x, p: v3.addScaled(x.p, moves, dt) };
    next = raised(s, next, at);
    // (Round a body the horizon stays where it was in the picture. In the frame of a thing nothing turns but what the hands turn.)
    if (next !== x && x.frame.kind !== 'part') {
      const round = quat.fromTo(v3.normalize(x.p), v3.normalize(next.p));
      next = { ...next, ahead: v3.normalize(quat.rotate(round, x.ahead)), up: v3.normalize(quat.rotate(round, x.up)) };
    }
    const there = within(axes, next.p);
    const now = below(defs, terrain, s, there);
    return change(s, next, holds(s, next, there, now, things, reach), now.bodyId);
  };

  /** Out of the ground, where a spot is in it. `clear`: places that are over it. */
  const raised = (s: SimSnapshot, x: Spot, ...clear: readonly Vec3[]): Spot => {
    const axes = frameIn(s, x.frame)!;
    const at = within(axes, x.p);
    const { centre, up, least } = below(defs, terrain, s, at, ...clear);
    return v3.dist(at, centre) >= least - 1e-6 ? x : { ...x, p: seenFrom(axes, v3.addScaled(centre, up, least)) };
  };

  /** Where a spot is about its body, and how fast what it is beside goes there. */
  const leftAt = (s: SimSnapshot, x: Spot): Way['left'] => {
    const at = within(frameIn(s, x.frame)!, x.p);
    const body = x.frame.kind === 'part' ? bodyUnder(s, radiusIn(defs), at) : x.frame.body;
    const frame: FrameRef = { kind: 'orbit', body };
    return { at: into(s, x, frame)!, v: v3.sub(speedOf(s, x.frame, at, body), speedOf(s, frame, at, body)) };
  };
  /** Where a way began, as of this picture. The session leaves out what one goes away from: that went on as it did. */
  const began = (s: SimSnapshot, w: Way, dt: number): Spot => {
    if (w.from.frame.kind !== 'part') return w.from;
    if (frameIn(s, w.from.frame)) {
      w.left = leftAt(s, w.from);
      return w.from;
    }
    const { at, v } = w.left;
    w.left = { at: { ...at, p: v3.addScaled(at.p, v, dt * s.time.rate) }, v };
    return w.left.at;
  };
  /** A place between two others, out of the body it would be in. */
  const arched = (s: SimSnapshot, p: Vec3, a: Vec3, b: Vec3): Vec3 => {
    const { id, rRoot } = s.bodies.find((o) => o.id === bodyUnder(s, radiusIn(defs), p))!;
    const out = v3.sub(p, rRoot);
    const least = Math.min(defs.bodies[id]!.radius, v3.dist(a, rRoot), v3.dist(b, rRoot)) + RISES * Math.min(v3.dist(p, a), v3.dist(p, b));
    return v3.len(out) >= least ? p : v3.addScaled(rRoot, v3.len(out) > 0 ? v3.normalize(out) : v3.unitZ(), least);
  };

  /** A share of the way to what it was sent to. */
  const along = (s: SimSnapshot, w: Way, from: Spot): Spot | null => {
    const [a, b] = [frameIn(s, from.frame), frameIn(s, w.to.frame)];
    if (!a || !b) return null;
    if (w.t >= 1) return w.to;
    const [start, end] = [within(a, from.p), within(b, w.to.p)];
    const pivot = within(b, w.about);
    const k = smoothBlend(w.t);
    const early = smoothBlend(Math.min(1, w.t / TURNS));
    const [ra, rb] = [v3.sub(start, pivot), v3.sub(end, pivot)];
    const [la, lb] = [v3.len(ra), v3.len(rb)];
    const da = la > 1e-3 ? v3.scale(ra, 1 / la) : v3.normalize(lb > 1e-3 ? rb : v3.unitZ());
    const dir = slerpDir(da, lb > 1e-3 ? v3.scale(rb, 1 / lb) : da, early);
    const far = Math.exp(Math.log(la + 1) + (Math.log(lb + 1) - Math.log(la + 1)) * k) - 1;
    const q = quat.slerp(viewOf(from, a.q), viewOf(w.to, b.q), early);
    return { frame: w.to.frame, p: seenFrom(b, arched(s, v3.addScaled(pivot, dir, far), start, end)), ahead: quat.rotateInv(b.q, viewForward(q)), up: quat.rotateInv(b.q, viewUp(q)) };
  };
  const setOff = (s: SimSnapshot, from: Spot, to: Spot, about: Vec3, clear: boolean): void => {
    const [a, b] = [frameIn(s, from.frame)!, frameIn(s, to.frame)!];
    const pivot = within(b, about);
    const folds = Math.abs(Math.log((v3.dist(within(a, from.p), pivot) + 1) / (v3.dist(within(b, to.p), pivot) + 1)));
    way = { from, left: leftAt(s, from), to, about, clear, seconds: Math.min(WAY.most, WAY.least + WAY.each * folds), t: 0, waits: false };
    stop();
  };
  /** The next picture of a way; null: what it leads to is not in the picture any more. */
  const onWay = (s: SimSnapshot, w: Way, x: Spot, dt: number): Spot | null => {
    const from = began(s, w, dt);
    const t = w.t;
    w.t = Math.min(1, t + dt / w.seconds);
    const on = along(s, w, from);
    if (!on) return null;
    const axes = frameIn(s, on.frame)!;
    const at = within(axes, on.p);
    const clear = [within(frameIn(s, x.frame)!, x.p), ...(w.clear ? [within(axes, w.about)] : [])];
    const under = below(defs, terrain, s, at, ...clear);
    if (!under.known && v3.dist(at, under.centre) < under.least) {
      w.t = t;
      w.waits = true;
      return x;
    }
    if (w.waits) {
      setOff(s, x, w.to, w.about, w.clear);
      return x;
    }
    return raised(s, on, ...clear);
  };

  const standOf = (s: SimSnapshot, spot: Spot): Stand => ({ spot, name: (spot.frame.kind === 'part' && sightOf(defs, s, { kind: 'craft', craft: spot.frame.craft })?.name) || '' });
  /** It sets off, and Back leads here from now on; if it was on the way to something, still to where that began. */
  const leave = (s: SimSnapshot, x: Spot): void => {
    if (!way) before = asked ?? standOf(s, x);
    asked = null;
  };
  /** What it is sent to is to be asked of the session first. */
  const ask = (s: SimSnapshot, x: Spot): false => {
    asked ??= way ? before : standOf(s, x);
    return false;
  };

  /** The session is told of a place in a frame that the server knows: of a ship that sails as a thing of the world, in that of the body. */
  const told = (s: SimSnapshot, x: Spot, v: Vec3): View | null => {
    const clock = s.time.clockId;
    if (clock === null) return null;
    const { frame } = x;
    if (frame.kind !== 'part' || s.vessels.some((o) => o.crafts.some((c) => c.id === frame.craft))) return { mode: 'free', clock, frame, pos: v3.toTuple(x.p), vel: v3.toTuple(v) };
    const axes = frameIn(s, frame);
    if (!axes) return null;
    const under = below(defs, terrain, s, within(axes, x.p)).bodyId;
    const on = into(s, x, { kind: 'body', body: under });
    return on && { mode: 'free', clock, frame: on.frame, pos: v3.toTuple(on.p), vel: [0, 0, 0] };
  };

  return {
    mode: 'free',
    kind: 'external',
    about: 'viewer',
    isAvailable: looksOn,
    fly(x, y, z, lever) {
      hand = { x, y, z, lever };
    },
    put(at, s) {
      const { bodyId, height } = below(defs, terrain, s, at.p);
      const frame = freeOf(bodyId, height, null);
      const axes = frameIn(s, frame)!;
      spot = { frame, p: seenFrom(axes, at.p), ahead: quat.rotateInv(axes.q, viewForward(at.q)), up: quat.rotateInv(axes.q, viewUp(at.q)) };
      way = before = asked = kept = null;
      stop();
    },
    saw(s) {
      seen = s;
    },
    goTo(aim, s) {
      const to = sightOf(defs, s, aim);
      const x = found(s);
      if (!to) return ask(s, x);
      const eye = within(frameIn(s, x.frame)!, x.p);
      const b = s.bodies.find((o) => o.id === to.bodyId);
      const frame = to.frame;
      const axes = frameIn(s, frame);
      if (!b || !axes) return false;
      const away = v3.sub(eye, to.centre);
      const dist = v3.len(away);
      let dir = dist > 1e-3 ? v3.scale(away, 1 / dist) : v3.unitX();
      let up = x.up;
      if (aim.kind === 'body') up = v3.unitZ();
      else {
        // (From beside it, whichever way one comes: from straight above there is no horizon.)
        up = v3.normalize(v3.sub(to.centre, b.rRoot));
        const level = v3.reject(dir, up);
        const flat = v3.len(level) > 1e-2 ? v3.normalize(level) : v3.anyOrthogonal(up);
        dir = v3.add(v3.scale(flat, Math.cos(FROM_ABOVE)), v3.scale(up, Math.sin(FROM_ABOVE)));
      }
      const about = seenFrom(axes, to.centre);
      const end: Spot = { frame, p: seenFrom(axes, v3.addScaled(to.centre, dir, (aim.kind === 'body' ? BODY_OFF : STANDS_OFF) * to.radius + CLEAR)), ahead: quat.rotateInv(axes.q, v3.neg(dir)), up: quat.rotateInv(axes.q, up) };
      leave(s, x);
      kept = null;
      setOff(s, x, end, about, aim.kind === 'craft');
      return true;
    },
    back(s) {
      if (!before) return false;
      const x = found(s);
      const { spot: to } = before;
      if (!frameIn(s, to.frame)) return ask(s, x);
      leave(s, x);
      kept = null;
      setOff(s, x, to, to.p, true);
      return true;
    },
    behind(s) {
      if (before?.spot.frame.kind !== 'part' || frameIn(s, before.spot.frame)) return null;
      return { craft: before.spot.frame.craft, name: before.name };
    },
    missed(s) {
      if (asked && !frameIn(s, asked.spot.frame)) before = asked;
      asked = null;
    },
    keep(aim, s) {
      const on = aim && sightOf(defs, s, aim);
      if (!on) {
        kept = null;
        return aim === null;
      }
      // (Also what stands on the ground still: it may set off.)
      const { aim: at } = on;
      const part = at.kind === 'craft' ? s.vessels.find((v) => v.crafts.some((c) => c.id === at.craft))?.parts.find((p) => p.craftId === at.craft) : undefined;
      const x = found(s);
      // (A whole body is kept as it is gone with there: near it, with its ground.)
      const ground = at.kind === 'body' ? freeOf(at.body, v3.dist(within(frameIn(s, x.frame)!, x.p), on.centre) - on.radius, x.frame) : on.frame;
      kept = part ? { kind: 'part', craft: part.craftId, part: part.instanceId } : ground;
      return true;
    },
    get keeping() {
      return kept !== null;
    },
    get going() {
      return way !== null;
    },
    get speed() {
      return shown.speed;
    },
    get height() {
      return shown.height;
    },
    get zone() {
      return shown.zone;
    },
    get view() {
      return shown.view;
    },
    activate(from, s) {
      fovY = wide;
      // (From the map one comes back to where one was.)
      if (from === null || from.kind === 'map') return;
      const held = { before, asked };
      const was = toldIn(seen, s);
      this.put({ p: from.positionRoot, q: from.qViewToRoot }, was);
      ({ before, asked } = held);
      // What the view was about goes on taking it along.
      const on = from.focusVesselId === null ? undefined : was.vessels.find((v) => v.id === from.focusVesselId)?.crafts[0]?.id;
      const thing = on === undefined ? null : sightOf(defs, was, { kind: 'craft', craft: on });
      if (spot && thing?.frame.kind === 'part') spot = into(was, spot, thing.frame) ?? spot;
    },
    update(s, input, realDt) {
      const dt = Math.max(0, realDt);
      let x = found(s);
      const pushed = v3.len(v3.new(hand.x, hand.y, hand.z)) > 0;
      if (pushed) asked = null;
      if (way && pushed) {
        // Whoever takes the stick has it from where the camera is, and beside what it was sent to goes on with that.
        const on = way.to.frame;
        way = null;
        const at = within(frameIn(s, x.frame)!, x.p);
        const under = below(defs, terrain, s, at);
        const t = on.kind === 'part' ? sightOf(defs, s, { kind: 'craft', craft: on.craft }) : null;
        if (!(t && v3.dist(t.centre, at) < LEAVES)) x = into(s, x, freeOf(under.bodyId, under.height, null)) ?? x;
      }
      const from = x;
      if (way) {
        const on = onWay(s, way, x, dt);
        // (What it was on its way to is not in the picture any more: it stays where it got to.)
        if (on) x = on;
        if (!on || way.t >= 1) way = null;
      } else {
        const g = turned(x, input.yaw, input.pitch);
        x = flown(s, g.ahead === x.ahead && g.up === x.up ? x : { ...x, ...g }, dt);
      }
      if (input.zoom > 0 && Number.isFinite(input.zoom)) fovY = clamp(fovY * input.zoom, FOV_RANGE[0], FOV_RANGE[1]);
      const axes = frameIn(s, x.frame)!;
      const eye = within(axes, x.p);
      const under = below(defs, terrain, s, eye);
      if (!way && under.height < (defs.bodies[under.bodyId]?.radius ?? 0)) {
        const upright = quat.rotateInv(axes.q, under.up);
        if (v3.dist(upright, x.up) > 1e-9) x = { ...x, ...turned(levelled(x, upright, levelling(dt)), 0, 0) };
      }
      spot = x;
      const body = s.bodies.find((b) => b.id === under.bodyId)!;
      last = { bodyId: body.id, p: v3.sub(eye, body.rRoot), ahead: quat.rotate(axes.q, x.ahead), up: quat.rotate(axes.q, x.up) };
      const v = way ? v3.zero() : v3.add(goes, drifts);
      const moved = way && dt > 0 && sameRef(from.frame, x.frame) ? v3.dist(x.p, from.p) / dt : v3.len(v);
      const room = roomAt(defs, s, eye);
      const leads = way && (way.waits || way.t >= TELLS || way.to.frame.kind === 'part');
      shown = { speed: moved, height: under.known || under.room > 0 ? under.height : NaN, zone: room?.zone ?? null, view: way ? told(s, leads ? way.to : way.from, v3.zero()) : told(s, x, v) };
      return {
        mode: 'free',
        kind: room ? 'interior' : 'external',
        positionRoot: eye,
        qViewToRoot: viewOf(x, axes.q),
        fovY,
        insideVesselId: room?.vesselId ?? null,
        focusVesselId: null,
        focusBodyId: under.bodyId,
        exposureCompensation: 0,
        minEv100: null,
        fillLight: 0,
      } satisfies CameraState;
    },
  };
}

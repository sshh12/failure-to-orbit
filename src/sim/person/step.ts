/**
 * ONE STEP OF A PERSON, 1/30 s, the same on both sides. They are stepped after everything that can carry them, over what their frame
 * has done since their last step.
 */
import type { StationDef } from '@/core/contracts/form';
import type { FrameRef, FrameState } from '@/core/contracts/frames';
import type { Person, PersonMode, PersonRules, SuitDef } from '@/core/contracts/person';
import { sameFrame } from '@/core/form/frame';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { goAfloat, HIPS, onFeet, turnBody, turnUpTo } from './afloat';
import { fly, frameOfTheLoose, handOver, placeIn, pullAtRest, speedIn } from './frames';
import { headingOf, look, setUp, uprightIn } from './heading';
import { air } from './modes/air';
import { down, fallDown } from './modes/down';
import { float, frameAfloat } from './modes/float';
import { ladder } from './modes/ladder';
import { path } from './modes/path';
import { FORESIGHT, stand } from './modes/stand';
import { sit, station } from './modes/station';
import { swim, waterOver } from './modes/swim';
import { GROUND, lower, newFloor, newNear, NOTHING, SOLE, soles, surround, type Size, type Walker } from './mover';
import type { BodyInput, Carried, PersonEvents, PersonWorld, Stride } from './stride';
import { sinCos, TURN, type SinCos } from './turns';

/** What each mode does with a step: those who move by themselves, and those who are carried. */
const MODES: Partial<Record<PersonMode, (s: Stride) => void>> = { stand, air, down, float, swim };
const CARRIED: Partial<Record<PersonMode, (c: Carried) => void>> = { ladder, path, station };

/** Felt weights under this are counted as this when a sideways share is taken, m/s^2. */
const LIGHT = 0.05;
const G = 9.80665;
/** Degrees/s with which a floating body rolls. */
const ROLL = 60;
/** Magnets in the soles: how near a floor they hold to must be, m, and what they pull with, m/s^2. */
const HOLDS = 0.4;
const MAGNET = 1.6;
/** Speed of a walk in them, m/s. */
const BOOTED = 0.8;
/** Whoever is in a hull has a floor of it this near under them, m, however high the sea stands outside. */
const HOLD = 2.5;

const near = newNear();
const sole = newFloor();
const sc: SinCos = { s: 0, c: 1 };
const stepsFor = (deg: number): number => Math.round((deg / 360) * TURN);
const cosOfDegrees = (deg: number): number => sinCos(stepsFor(deg), sc).c;

/**
 * `presence`: the clock runs faster than people do, so they walk in a frame that stands still while they step, under the weight the
 * frame has now.
 */
export function stepPerson(p: Person, input: BodyInput, world: PersonWorld, rules: PersonRules, dt: number, presence = false): PersonEvents {
  const out: PersonEvents = { blow: 0, surface: -1, jumped: false, landed: false, crossed: false, waits: false, frameLost: false };
  if (p.mode === 'float') turnBody(p, input.turn, input.tilt, stepsFor(input.roll * ROLL * dt));
  else look(p, input.turn, input.tilt);
  recover(p, dt);

  const f0 = world.frames.at(p.frame, -12);
  const f1 = world.frames.at(p.frame, 4);
  if (f1 === null) return orphan(p, f0, world, dt, out);
  if (f0 === null) {
    // Who is carried goes on all the same: a timed way ends when all were told it does.
    const carry = CARRIED[p.mode];
    if (carry) carry({ p, input, world, rules, dt, pull: v3.zero(), out });
    else out.waits = true;
    return out;
  }

  const g = meanGravity(p, f0, world, dt);
  // (Whoever is in free space falls with it: its axes do not, and nothing of what they show is weight.)
  let pull = p.frame.kind === 'orbit' ? v3.zero() : pullIn(p, f0, f1, g, dt);

  if (p.mode !== 'float') sway(p, pull, rules, dt);
  const carry = CARRIED[p.mode];
  if (carry) {
    carry({ p, input, world, rules, dt, pull, out });
    return out;
  }
  const magnet = p.body.boots && LOOSE.has(p.mode) ? magnetUnder(p, world, rules, f1) : null;
  if (magnet) pull = v3.add(pull, magnet);
  const felt = v3.len(pull);
  if (felt < rules.weight.letGo && p.mode !== 'float' && LOOSE.has(p.mode)) goAfloat(p);
  if (p.mode === 'stand' && tipped(p, pull, rules, dt)) fallDown(p);
  const room = world.room(p.frame, p.p);
  if (p.mode !== 'float') setUp(p, upright(p, pull, room?.up ?? null, rules, dt));
  else if (felt > rules.weight.stand) turnUpTo(p, upright(p, pull, room?.up ?? null, rules, dt));

  const mode = MODES[p.mode];
  if (mode) {
    const suit = p.body.suit === null ? null : (world.gear(p.body.suit) as SuitDef | null);
    const walkable = cosOfDegrees(suit?.slope ?? rules.size.slope);
    const ball = p.mode === 'float' ? (suit?.afloat ?? rules.size.afloat) : 0;
    const size: Size = ball > 0 ? { r: ball, h: 2 * ball, step: 0, snap: 0, walkable } : sizeOf(suit, rules, walkable);
    const axes = ball > 0 ? { right: quat.rotate(p.q!, v3.unitX()), ahead: quat.rotate(p.q!, v3.unitY()), up: quat.rotate(p.q!, v3.unitZ()) } : uprightIn(p.frame, p.up);
    // The lowest point of them, from where the step is counted: the soles, or that of the ball about the hips.
    const foot = v3.addScaled(p.p, axes.up, -ball);
    const inAxes = (a: Vec3): Vec3 => ({ x: v3.dot(axes.right, a), y: v3.dot(axes.ahead, a), z: v3.dot(axes.up, a) });
    const inFrame = (a: Vec3): Vec3 => ({
      x: axes.right.x * a.x + axes.ahead.x * a.y + axes.up.x * a.z,
      y: axes.right.y * a.x + axes.ahead.y * a.y + axes.up.y * a.z,
      z: axes.right.z * a.x + axes.ahead.z * a.y + axes.up.z * a.z,
    });
    const margin = (Math.sqrt(v3.lenSq(p.v)) + rules.speed.jump) * dt + 0.1;
    const land = p.frame.kind === 'body' ? f1 : world.frames.at({ kind: 'body', body: world.body }, 4);
    // (A ship's floors under the line of the water are dry.)
    const aboard = room !== null && p.mode !== 'float' && world.height(p.frame, p.p).ground < HOLD;
    const low = aboard ? HOLD : p.mode === 'stand' ? Math.max(rules.speed.snap, rules.edge.drop) : 0;
    const about = ball > 0 ? Math.max(margin, rules.float.near) : margin;
    const wide = p.mode === 'stand' ? Math.max(size.r + margin, rules.sway.rail + size.r, FORESIGHT) : size.r + about;
    surround(near, world.support, p.frame, foot, axes, wide, -low - about, size.h + about, f1, land);
    if (p.frame.kind === 'body' && !near.ground.known && world.height(p.frame, foot).ground <= margin) {
      // Ground that is not here yet could be met in this step. Standing still a moment is better than a fall through it.
      out.waits = true;
      return out;
    }

    const v = inAxes(p.v);
    const w: Walker = { x: 0, y: 0, z: 0, vx: v.x, vy: v.y, vz: v.z, grounded: false, floor: NOTHING, nx: 0, ny: 0, nz: 1, blow: 0 };
    if (p.mode !== 'float' && p.mode !== 'swim' && waterOver(near) > rules.swim.depth && !(aboard && lower(near, 0, 0, size.step + SOLE, SOLE, size.step + HOLD, sole) && sole.piece !== GROUND)) {
      p.mode = 'swim';
      p.timers.water = rules.rescue.after;
      w.blow = Math.max(0, -v.z);
    }
    const a = inAxes(pull);
    const weight = Math.max(0, -a.z);
    const light = weight < rules.low.below;
    const pace = paceOf(suit, light, rules);
    if (magnet) pace.walk = pace.run = pace.sprint = Math.min(pace.walk, BOOTED);
    const tool = p.body.tool === null ? null : world.gear(p.body.tool);
    const mayRun = !input.duck && p.timers.hurt <= 0 && p.k <= rules.sway.lean && (tool === null || tool.kind !== 'tool' || tool.runs);
    const push = Math.sqrt(input.moveX * input.moveX + input.moveY * input.moveY);
    const share = push > 1 ? 1 / push : 1;

    mode({
      p, input, world, rules, dt, size, pace, axes, pull: a, weight, mayRun, near, w, out,
      wanted(top = input.duck ? rules.speed.duck : input.run && mayRun ? pace.run : pace.walk) {
        sinCos(headingOf(p), sc);
        const k = top * share;
        return { x: k * (input.moveX * sc.c + input.moveY * sc.s), y: k * (input.moveY * sc.c - input.moveX * sc.s) };
      },
      halves() {
        if (presence) {
          const half = v3.scale(a, dt / 2);
          return { first: half, second: half };
        }
        const from = inFrame({ x: w.vx, y: w.vy, z: w.vz });
        const to = fly(p.p, from, f0, f1, g, dt);
        const mean = v3.scale(v3.sub(to.p, p.p), 1 / dt);
        const half = v3.scale(magnet ?? v3.zero(), dt / 2);
        return { first: inAxes(v3.add(v3.sub(mean, from), half)), second: inAxes(v3.add(v3.sub(to.v, mean), half)) };
      },
    });

    p.p = v3.add(p.p, inFrame(w));
    p.v = inFrame({ x: w.vx, y: w.vy, z: w.vz });
    out.blow = p.mode === 'swim' || (w.floor === GROUND && near.ground.water > 0) ? w.blow / rules.fall.waterTimes : w.blow;
    if (w.grounded) out.surface = w.floor === GROUND ? near.ground.surface : near.source[w.floor]!.surface;

    const to = w.grounded
      ? w.floor === GROUND ? { kind: 'body' as const, body: world.body } : near.source[w.floor]!.frame
      : p.mode === 'swim' ? { kind: 'body' as const, body: world.body } : ball > 0 ? frameAfloat(p, world, world.body) : world.room(p.frame, p.p) ? p.frame : frameOfTheLoose(p, world, world.body);
    if (changeTo(p, to, f1, world)) out.crossed = true;
  }
  return out;
}

/**
 * The same step for somebody who sits still in a seat that is there at both its ends: `f0` and `f1`, the frame of the part. They are carried,
 * so it asks for nothing that is about them. `seat` null: the part states no places for its crew.
 */
export function stepSeated(p: Person, input: Pick<BodyInput, 'turn' | 'tilt'>, seat: StationDef | null, f0: FrameState, f1: FrameState, gravity: Parameters<typeof pullAtRest>[3], rules: PersonRules, dt: number): void {
  look(p, input.turn, input.tilt);
  recover(p, dt);
  sway(p, pullAtRest(p.p, f0, f1, gravity, dt), rules, dt);
  sit(p, seat);
}

function recover(p: Person, dt: number): void {
  if (p.timers.hurt <= 0) return;
  p.timers.hurt = Math.max(0, p.timers.hurt - dt);
  if (p.timers.hurt === 0) p.body.hurt = 0;
}

/** What something let go at their place would do over the step, seen from the frame, m/s^2; `g`: the mean gravity. */
const pullIn = (p: Person, f0: FrameState, f1: FrameState, g: Vec3, dt: number): Vec3 => v3.scale(fly(p.p, v3.zero(), f0, f1, g, dt).v, 1 / dt);

/** Modes in which nothing but a floor holds a person: without weight they float. */
const LOOSE: ReadonlySet<PersonMode> = new Set<PersonMode>(['stand', 'air', 'down', 'float']);

/** How fast somebody goes as they are dressed, m/s; `light`: they weigh little here. */
export const paceOf = (suit: SuitDef | null, light: boolean, { speed, low }: PersonRules): Stride['pace'] =>
  suit
    ? { walk: suit.speed.walk, run: suit.speed.run, sprint: suit.speed.run, jump: suit.speed.jump }
    : { walk: light ? low.walk : speed.walk, run: light ? low.run : speed.run, sprint: light ? low.run : speed.sprint, jump: speed.jump };

const sizeOf = (suit: SuitDef | null, { size, speed }: PersonRules, walkable: number): Size => ({ r: suit?.r ?? size.r, h: suit?.h ?? size.h, step: suit?.step ?? size.step, snap: speed.snap, walkable });

/** What magnets in the soles add to the weight: towards the floor they hold to, if one is under them. */
function magnetUnder(p: Person, world: PersonWorld, rules: PersonRules, f1: FrameState): Vec3 | null {
  const size = sizeOf(null, rules, 0);
  const axes = uprightIn(p.frame, p.up);
  const feet = p.q === null ? p.p : v3.addScaled(p.p, p.up, -HIPS);
  surround(near, world.support, p.frame, feet, axes, 0.5, -HOLDS - 0.1, size.step + 0.1, f1, null);
  near.ground.known = false;
  if (!soles(near, size, 0, 0, 0, HOLDS, sole) || world.surfaces[near.source[sole.piece]!.surface]?.magnetic !== true) return null;
  const { right, ahead, up } = axes;
  return v3.scale(v3.add(v3.add(v3.scale(right, sole.nx), v3.scale(ahead, sole.ny)), v3.scale(up, sole.nz)), -MAGNET);
}

/** Mean over the step of what gravity does to somebody carried on at their speed. */
function meanGravity(p: Person, f0: FrameState, world: PersonWorld, dt: number): Vec3 {
  const x0 = placeIn(f0, p.p);
  return v3.scale(v3.add(world.gravity(x0, -12), world.gravity(v3.addScaled(x0, speedIn(f0, p.p, p.v), dt), 4)), 0.5);
}

/** At the end of the step into another frame, if it is another one and it is there. */
function changeTo(p: Person, to: FrameRef, from: FrameState, world: PersonWorld): boolean {
  const into = sameFrame(p.frame, to) ? null : world.frames.at(to, 4);
  if (into) handOver(p, to, from, into);
  return into !== null;
}

/**
 * The frame ended within the step: free flight from where it was last seen, and then to whatever craft they are at. Nothing is met on
 * the way: pieces are known at the end of the step only, and what flies along with the person would stand far ahead of them.
 */
function orphan(p: Person, last: FrameState | null, world: PersonWorld, dt: number, out: PersonEvents): PersonEvents {
  const body: FrameRef = { kind: 'body', body: world.body };
  const b0 = world.frames.at(body, -12);
  const b1 = world.frames.at(body, 4);
  if (last === null || b0 === null || b1 === null) {
    out.frameLost = true;
    return out;
  }
  onFeet(p);
  handOver(p, body, last, b0);
  const to = fly(p.p, p.v, b0, b1, meanGravity(p, b0, world, dt), dt);
  p.p = to.p;
  p.v = to.v;
  p.mode = 'air';
  p.hold = null;
  changeTo(p, frameOfTheLoose(p, world, world.body), b1, world);
  out.crossed = true;
  return out;
}

/** Mean sideways share of the felt weight: what makes people lean, brace and fall over. */
function sway(p: Person, pull: Vec3, rules: PersonRules, dt: number): void {
  const down = -v3.dot(pull, p.up);
  const side = Math.sqrt(Math.max(0, v3.lenSq(pull) - down * down));
  p.k += ((Math.min(1, side / Math.max(LIGHT, down)) - p.k) * dt) / rules.sway.mean;
}

/** Thrown about, or pressed down, harder than feet bear for longer than they do. */
function tipped(p: Person, pull: Vec3, { sway }: PersonRules, dt: number): boolean {
  const pressed = -v3.dot(pull, p.up) > sway.downG * G;
  const thrown = p.k > sway.push;
  p.timers.tip = pressed || thrown ? p.timers.tip + dt / (thrown ? sway.mean : sway.downFor) : 0;
  return p.timers.tip >= 1 - 1e-9;
}

/** Up for this step: that of the room while weight agrees with it, else against the weight; the body turns there no faster than a person can. */
function upright(p: Person, pull: Vec3, floor: Vec3 | null, rules: PersonRules, dt: number): Vec3 {
  const a = Math.sqrt(v3.lenSq(pull));
  let to: Vec3;
  if (a < rules.weight.letGo) to = floor ?? p.up;
  else {
    to = v3.scale(pull, -1 / a);
    if (floor && v3.dot(floor, to) >= cosOfDegrees(rules.weight.upWithin)) to = floor;
  }
  const most = sinCos(Math.round(((rules.weight.upRate * dt) / 360) * TURN), { s: 0, c: 1 });
  const c = v3.dot(to, p.up);
  if (c >= most.c) return to;
  let side = v3.addScaled(to, p.up, -c);
  let l = Math.sqrt(v3.lenSq(side));
  if (l < 1e-6) {
    side = uprightIn(p.frame, p.up).ahead;
    l = 1;
  }
  const up = v3.addScaled(v3.scale(p.up, most.c), side, most.s / l);
  return v3.scale(up, 1 / Math.sqrt(v3.lenSq(up)));
}

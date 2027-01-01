/**
 * ONE STEP OF A PERSON, 1/30 s, the same on both sides. They are stepped after everything that can carry them, over what their frame
 * has done since their last step.
 */
import type { FrameRef, FrameState } from '@/core/contracts/frames';
import type { Person, PersonMode, PersonRules, SuitDef } from '@/core/contracts/person';
import { sameFrame } from '@/core/form/frame';
import { v3, type Vec3 } from '@/core/math/vec3';
import { fly, frameOfTheLoose, handOver, placeIn, speedIn } from './frames';
import { headingOf, look, setUp, uprightIn } from './heading';
import { air } from './modes/air';
import { down, fallDown } from './modes/down';
import { ladder } from './modes/ladder';
import { path } from './modes/path';
import { FORESIGHT, stand } from './modes/stand';
import { station } from './modes/station';
import { GROUND, newNear, NOTHING, surround, type Size, type Walker } from './mover';
import type { BodyInput, Carried, PersonEvents, PersonWorld, Stride } from './stride';
import { sinCos, TURN, type SinCos } from './turns';

/** What each mode does with a step: those who move by themselves, and those who are carried. */
const MODES: Partial<Record<PersonMode, (s: Stride) => void>> = { stand, air, down };
const CARRIED: Partial<Record<PersonMode, (c: Carried) => void>> = { ladder, path, station };

/** Felt weights under this are counted as this when a sideways share is taken, m/s^2. */
const LIGHT = 0.05;
const G = 9.80665;

const near = newNear();
const sc: SinCos = { s: 0, c: 1 };
const cosOfDegrees = (deg: number): number => sinCos(Math.round((deg / 360) * TURN), sc).c;

/**
 * `presence`: the clock runs faster than people do, so they walk in a frame that stands still while they step, under the weight the
 * frame has now.
 */
export function stepPerson(p: Person, input: BodyInput, world: PersonWorld, rules: PersonRules, dt: number, presence = false): PersonEvents {
  const out: PersonEvents = { blow: 0, surface: -1, jumped: false, landed: false, crossed: false, waits: false, frameLost: false };
  if (p.mode !== 'float') look(p, input.turn, input.tilt);
  if (p.timers.hurt > 0) {
    p.timers.hurt = Math.max(0, p.timers.hurt - dt);
    if (p.timers.hurt === 0) p.body.hurt = 0;
  }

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
  const pull = v3.scale(fly(p.p, v3.zero(), f0, f1, g, dt).v, 1 / dt);

  sway(p, pull, rules, dt);
  const carry = CARRIED[p.mode];
  if (carry) {
    carry({ p, input, world, rules, dt, pull, out });
    return out;
  }
  if (p.mode === 'stand' && tipped(p, pull, rules, dt)) fallDown(p);
  const room = world.room(p.frame, p.p);
  setUp(p, upright(p, pull, room?.up ?? null, rules, dt));

  const mode = MODES[p.mode];
  if (mode) {
    const suit = p.body.suit === null ? null : (world.gear(p.body.suit) as SuitDef | null);
    const size: Size = {
      r: suit?.r ?? rules.size.r,
      h: suit?.h ?? rules.size.h,
      step: suit?.step ?? rules.size.step,
      snap: rules.speed.snap,
      walkable: cosOfDegrees(suit?.slope ?? rules.size.slope),
    };
    const axes = uprightIn(p.frame, p.up);
    const inAxes = (a: Vec3): Vec3 => ({ x: v3.dot(axes.right, a), y: v3.dot(axes.ahead, a), z: v3.dot(axes.up, a) });
    const inFrame = (a: Vec3): Vec3 => ({
      x: axes.right.x * a.x + axes.ahead.x * a.y + axes.up.x * a.z,
      y: axes.right.y * a.x + axes.ahead.y * a.y + axes.up.y * a.z,
      z: axes.right.z * a.x + axes.ahead.z * a.y + axes.up.z * a.z,
    });
    const margin = (Math.sqrt(v3.lenSq(p.v)) + rules.speed.jump) * dt + 0.1;
    const land = p.frame.kind === 'body' ? f1 : world.frames.at({ kind: 'body', body: world.body }, 4);
    const low = p.mode === 'stand' ? Math.max(rules.speed.snap, rules.edge.drop) : 0;
    const wide = p.mode === 'stand' ? Math.max(size.r + margin, rules.sway.rail + size.r, FORESIGHT) : size.r + margin;
    surround(near, world.support, p.frame, p.p, axes, wide, -low - margin, size.h + margin, f1, land);
    if (p.frame.kind === 'body' && !near.ground.known && world.height(p.frame, p.p).ground <= margin) {
      // Ground that is not here yet could be met in this step. Standing still a moment is better than a fall through it.
      out.waits = true;
      return out;
    }

    const v = inAxes(p.v);
    const w: Walker = { x: 0, y: 0, z: 0, vx: v.x, vy: v.y, vz: v.z, grounded: false, floor: NOTHING, nx: 0, ny: 0, nz: 1, blow: 0 };
    const a = inAxes(pull);
    const weight = Math.max(0, -a.z);
    const light = weight < rules.low.below;
    const pace = suit
      ? { walk: suit.speed.walk, run: suit.speed.run, sprint: suit.speed.run, jump: suit.speed.jump }
      : { walk: light ? rules.low.walk : rules.speed.walk, run: light ? rules.low.run : rules.speed.run, sprint: light ? rules.low.run : rules.speed.sprint, jump: rules.speed.jump };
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
        return { first: inAxes(v3.sub(mean, from)), second: inAxes(v3.sub(to.v, mean)) };
      },
    });

    p.p = v3.add(p.p, inFrame(w));
    p.v = inFrame({ x: w.vx, y: w.vy, z: w.vz });
    out.blow = w.floor === GROUND && near.ground.water > 0 ? w.blow / rules.fall.waterTimes : w.blow;
    if (w.grounded) out.surface = w.floor === GROUND ? near.ground.surface : near.source[w.floor]!.surface;

    const to = w.grounded
      ? w.floor === GROUND ? { kind: 'body' as const, body: world.body } : near.source[w.floor]!.frame
      : world.room(p.frame, p.p) ? p.frame : frameOfTheLoose(p, world, world.body);
    if (changeTo(p, to, f1, world)) out.crossed = true;
  }
  return out;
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
  handOver(p, body, last, b0);
  const to = fly(p.p, p.v, b0, b1, meanGravity(p, b0, world, dt), dt);
  p.p = to.p;
  p.v = to.v;
  p.mode = 'air';
  p.hold = null;
  p.q = null;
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

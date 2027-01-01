/**
 * A PERSON, DRAWN FROM WHAT IS KNOWN OF THEM: mode, speed, weight and what they hold become the places of sixteen rigid pieces. No clips and
 * no skin; both renderers and the sheet drawn on the processor ask the same function.
 */
import type { PersonMode } from '@/core/contracts/person';
import { DEG, clamp, lerp, saturate, smoothstep, wrapPi } from '@/core/math/scalar';
import { hash4, hashToUnit } from '@/core/math/hash';
import { bounce, carriage, gaitOf, newArms, newGait, runs, type Gait, type Manner } from './gait';
import { bend, bendDown, dieAway, drawIn, easeJoints, follow, hang, heldElbow, holdRail, keepDifference, kneesAhead, leanBody, live, lookTo, nearSide, reachOut, rungAt, rungOff, towards } from './layers';
import { BODY, CHEST, FOOT, FOOT_SIZE, HAND, HAND_SIZE, HEAD, HIPS, LEG, LEG_REACH, POSTURE_SIZE, SIDES, atHip, atShoulder, newPosture, placePieces, setAnkle, setElbow, setFoot, setKnee, setPalm, setTurn, signOf, type Posture } from './skeleton';
import { advance, land, lookFor, stepFeet, writeFeet, type Tread } from './steps';
import type { HumanInput, HumanMemory, HumanSeat } from './types';

/** Under this weight, m/s^2, nothing holds feet to a floor. */
export const WEIGHTLESS = 0.3;
/** The rungs are this far in front of a climber, m. */
export const LADDER_AHEAD = 0.36;
/** Seconds between two calls after which somebody is met anew instead of moved on. */
export const FORGOTTEN = 0.6;
/** Radians the trunk goes after a grip that is out of reach. */
const STOOPS = 0.35;

const posture = newPosture();
const other = newPosture();
const arms = newArms();
const gait: Gait = newGait();
const manner: Manner = { q: gait, speed: 0, ahead: 1, aside: 0, stir: 0, suited: false, hipYaw: 0 };
const tread: Tread = { q: gait, speed: 0, ahead: 1, aside: 0, stir: 0, suited: false, hipYaw: 0, front: 0, rear: 0, slope: 0, lean: 0, brace: 0, up: 0, hips: new Float64Array(6), movedX: 0, movedY: 0, movedZ: 0, turned: 0, floor: null, dt: 0 };
const spot = new Float64Array(3);
const CHAIR: HumanSeat = { pose: 'sit', back: 0, hands: null, feet: null };

/** A number of somebody's own, -1 .. 1. */
const own = (seed: number, k: number): number => 2 * hashToUnit(hash4(seed, k, 1, 7)) - 1;

/** The pose of the moment; `out` gets the pieces in the order of `PIECES`, `PIECE_SIZE` numbers each, in body axes. */
export function poseHuman(i: HumanInput, m: HumanMemory, out: Float32Array): void {
  const o = posture;
  const dt = Math.min(i.dt, FORGOTTEN);
  const rail = i.mode === 'ladder' && (i.hold === null || i.hold.rail !== null);
  const loose = i.mode === 'path' || rail;
  const afloat = i.mode === 'float' || (loose && i.g < WEIGHTLESS);
  const onFoot = i.mode === 'stand' || (loose && !afloat);
  const hips = afloat || i.mode === 'station' || (i.mode === 'path' && i.seat !== null && (i.path?.u ?? 0) > 0.5);
  const kind = (i.seat ? 1 + SEAT_POSES.indexOf(i.seat.pose) : 0) + (afloat ? 4 : 0) + (i.hold ? 8 : 0);
  m.struck = 0;
  if (m.fresh || i.dt > FORGOTTEN || Math.hypot(i.moved.x, i.moved.y) > 1 + 3 * Math.hypot(i.v.x, i.v.y) * dt) meet(i, m);
  const changed = !m.fresh && (i.mode !== m.mode || kind !== m.kind);
  if (changed) change(i, m, hips, onFoot);
  follows(i, m, dt);

  const anew = onFoot && stand(o, i, m, dt);
  switch (i.mode) {
    case 'path':
      if (afloat) float(o, i);
      onTheWay(o, i, m, afloat);
      break;
    case 'air':
      fall(o, i);
      break;
    case 'float':
      float(o, i);
      break;
    case 'ladder':
      if (afloat) float(o, i);
      else if (!rail) climb(o, i.hold!.s, i.hold!.rung, m);
      break;
    case 'station':
      sit(o, i.seat ?? CHAIR);
      break;
    case 'swim':
      swim(o, m, dt);
      break;
    case 'down':
      lie(o, i, m.fell);
      break;
  }

  if (i.mode !== 'down') lookTo(o, i.look.yaw, i.look.pitch);
  if (i.hold?.rail) holdRail(o, i.hold, i.mode === 'ladder');
  reachOut(o, m, i.reach, dt);
  const holds = i.hold !== null || i.mode === 'station';
  for (const side of SIDES) if (holds || m.reaching[side]! > 0) follow(o, side, STOOPS);
  live(o, i, i.mode === 'stand' ? 1 - m.stir : 0);

  if (anew && !changed) m.slow = 1;
  if ((changed || anew) && !m.fresh) {
    // How far the hips have come down for short legs is no part of the posture and stays.
    lower(m.last, i, m, -m.sag);
    keepDifference(m, o, onFoot);
    lower(m.last, i, m, m.sag);
  }
  dieAway(m, o, dt);
  if (onFoot) {
    bendDown(o, m, dt);
    lower(o, i, m, m.sag);
    drawIn(o, m);
  } else m.sag = m.sagV = 0;
  easeJoints(o, m, onFoot, i.mode === 'station', dt);

  if (dt > 0) for (let k = 0; k < POSTURE_SIZE; k++) m.rate[k] = m.fresh ? 0 : (o[k]! - m.last[k]!) / dt;
  m.last.set(o);
  m.mode = i.mode;
  m.kind = kind;
  m.hips = hips;
  m.onFoot = onFoot;
  m.fresh = false;
  placePieces(o, out);
}

/** The hips come down, and hands that hold nothing with them. */
function lower(o: Posture, i: HumanInput, m: HumanMemory, by: number): void {
  o[HIPS + 2]! -= by;
  const rail = i.hold?.rail ?? null;
  for (const side of SIDES) if (rail === null || (i.mode !== 'ladder' && side !== nearSide(rail))) o[HAND + side * HAND_SIZE + 2]! -= by * (1 - m.reaching[side]!);
}
const SEAT_POSES = ['sit', 'stand', 'lie'];
const SPRAWLING: readonly PersonMode[] = ['down', 'swim', 'float'];

/** Somebody comes into the picture, or was moved further than people move: nothing of what was is worth keeping. */
function meet(i: HumanInput, m: HumanMemory): void {
  m.fresh = true;
  m.vx = i.v.x;
  m.vy = i.v.y;
  m.ax = m.ay = m.pushX = m.pushY = m.leanX = m.leanY = m.climb = m.climbV = m.rises = m.slope = m.give = m.giveV = m.sag = m.sagV = 0;
  m.laid = smoothstep(0.25, 0.8, Math.hypot(i.v.x, i.v.y));
  m.stir = m.hipYaw = 0;
  m.getsUp = false;
  m.fell = i.v.x + 2 * i.down.x >= -0.2 ? 1 : -1;
  m.left.fill(0);
  m.leftV.fill(0);
  m.reaching.fill(0);
  m.steps.going = false;
  m.steps.spin = 0;
  for (const side of SIDES) land(m.steps, side, 0, signOf(side) * (BODY.hipY + 0.01), i.floor ? i.floor[side]! : 0, signOf(side) * 7 * DEG, 0);
}

function change(i: HumanInput, m: HumanMemory, hips: boolean, onFoot: boolean): void {
  if (hips !== m.hips) {
    // The origin goes from the soles to the hips or back; the hips themselves stay where they are.
    const x = -m.last[HIPS]!, y = -m.last[HIPS + 1]!, z = (hips ? 0 : LEG - 0.03) - m.last[HIPS + 2]!;
    for (const at of [HIPS, FOOT, FOOT + FOOT_SIZE, HAND, HAND + HAND_SIZE]) {
      m.last[at]! += x;
      m.last[at + 1]! += y;
      m.last[at + 2]! += z;
    }
  }
  m.getsUp = i.mode === 'path' && m.mode === 'down';
  // Where the whole body turns over it takes its time.
  m.slow = SPRAWLING.includes(i.mode) || SPRAWLING.includes(m.mode) ? 1.8 : 1;
  if (i.mode === 'down') m.fell = i.v.x + 2 * i.down.x >= -0.2 ? 1 : -1;
  if (onFoot && m.mode !== 'stand' && m.mode !== 'path') {
    if (m.mode === 'air') {
      m.giveV = 0.75 * clamp(-m.sink, 0, 7);
      m.struck = 3;
    }
    m.steps.going = false;
    m.climb = m.climbV = m.rises = m.slope = 0;
    for (const side of SIDES) {
      const f = FOOT + side * FOOT_SIZE;
      land(m.steps, side, m.last[f]!, m.last[f + 1]!, i.floor ? i.floor[side]! : 0, wrapPi(m.last[f + 3]!), m.last[f + 4]!);
    }
  }
}

/** What is smoothed runs on in every mode, so that nothing starts from nought after a change. */
function follows(i: HumanInput, m: HumanMemory, dt: number): void {
  m.sink = i.v.z;
  if (dt <= 0) return;
  const pace = towards(dt, 0.04);
  const vx = m.vx + (i.v.x - m.vx) * pace, vy = m.vy + (i.v.y - m.vy) * pace;
  const push = towards(dt, 0.1);
  m.ax += ((vx - m.vx) / dt - m.ax) * push;
  m.ay += ((vy - m.vy) / dt - m.ay) * push;
  m.vx = vx;
  m.vy = vy;
  const pull = Math.max(0.05, -i.down.z);
  const lean = m.fresh ? 1 : towards(dt, 0.12);
  m.leanX += (clamp(-Math.atan2(i.down.x, pull), -0.45, 0.45) - m.leanX) * lean;
  m.leanY += (clamp(-Math.atan2(i.down.y, pull), -0.45, 0.45) - m.leanY) * lean;
}

/** On their feet: resting, walking, running. True where a walk begins, at a phase that has nothing to do with the last one. */
function stand(o: Posture, i: HumanInput, m: HumanMemory, dt: number): boolean {
  const g = Math.max(WEIGHTLESS, i.g);
  const speed = Math.hypot(m.vx, m.vy);
  // Nobody goes over from a walk to a run between two pictures, however hard they start.
  const run = runs(speed, g, i.suited);
  m.run = m.fresh ? run : m.run + (run - m.run) * towards(dt, 0.09);
  const ahead = speed > 1e-3 ? m.vx / speed : 1, aside = speed > 1e-3 ? m.vy / speed : 0;
  climbs(m, m.onFoot && !m.fresh ? i.moved.z : 0, dt);
  m.slope += (clamp(m.rises / Math.max(speed, 0.4), -1, 1) - m.slope) * towards(dt, 0.15);
  const { slope } = m;
  const q = gaitOf(speed, g, i.suited, gait, m.run, ahead, slope);
  m.stir += ((m.steps.going ? 1 : 0) - m.stir) * towards(dt, 0.09);
  // The hips turn half way to where they go, or half way from where they come.
  m.back = ahead < (m.back ? 0.15 : -0.15);
  const way = m.back ? Math.atan2(-aside, -ahead) : Math.atan2(aside, ahead);
  m.hipYaw += (0.5 * m.stir * way - m.hipYaw) * towards(dt, 0.1);
  const thrown = Math.hypot(i.down.x, i.down.y) / Math.max(0.05, -i.down.z);
  const brace = smoothstep(0.08, 0.25, thrown);
  const pull = m.giveV + 14 * m.give, fade = Math.exp(-14 * dt);
  m.give = (m.give + pull * dt) * fade;
  m.giveV = (m.giveV - 14 * pull * dt) * fade;

  tread.speed = speed;
  tread.ahead = ahead;
  tread.aside = aside;
  tread.stir = m.stir;
  tread.suited = i.suited;
  tread.hipYaw = m.hipYaw;
  tread.brace = 0.1 * brace;
  tread.movedX = i.moved.x;
  tread.movedY = i.moved.y;
  tread.movedZ = m.fresh ? 0 : i.moved.z;
  tread.slope = slope;
  tread.turned = i.turned;
  tread.floor = i.floor;
  tread.dt = dt;
  const anew = advance(m.steps, tread);

  manner.speed = speed;
  manner.ahead = ahead;
  manner.aside = aside;
  manner.stir = m.stir;
  manner.suited = i.suited;
  manner.hipYaw = m.hipYaw;
  carriage(o, m.steps.phase, manner, arms);
  const lean = o[CHEST + 1]!;
  const up = m.stir * bounce(m.steps.phase, g, q, speed);
  // A stiff suit on a light body keeps the legs nearly straight.
  const crouch = lerp(0.007, (i.suited && g < 3 ? 0.03 : lerp(0.04, 0.075, q.run) + 0.03 * q.low) + 0.08 * Math.abs(slope), m.stir);
  // The way of a straight leg from where the hips are when a foot comes down: on its heel the ankle is a little higher, and behind it.
  const heel = Math.max(0, ahead);
  const over = LEG - crouch + m.stir * bounce(0, g, q, speed) - BODY.ankle - 0.01 * heel;
  tread.front = 0.02 * heel + stretch(over, slope);
  // Behind, the foot rolls up on its toe and gives the leg that much more.
  tread.rear = 0.2 + stretch(over, -slope);
  o[HIPS + 2] = LEG - crouch - 0.06 * brace + up + m.climb - m.give;
  // Into a start, back against a stop, and upright against the weight that is felt.
  const push = towards(dt, 0.07);
  m.pushX += (0.8 * clamp(Math.atan2(m.ax, g), -0.35, 0.35) - m.pushX) * push;
  m.pushY += (0.5 * clamp(Math.atan2(m.ay, g), -0.35, 0.35) - m.pushY) * push;
  leanBody(o, m.leanX + 0.3 * m.pushX, m.leanY + 0.3 * m.pushY);
  bend(o, CHEST, 0.7 * m.pushX, 0.7 * m.pushY);
  if (m.give > 0) bend(o, CHEST, 2 * m.give, 0);

  tread.lean = lean;
  tread.up = up;
  for (const side of SIDES) tread.hips.set(atHip(o, side, spot), 3 * side);
  m.struck |= stepFeet(m.steps, tread);
  writeFeet(m.steps, o);
  lookFor(m.steps, tread, m.probe);
  for (const side of SIDES) {
    const { due } = m.steps.feet[side]!;
    const then = m.steps.going ? m.stir * bounce((m.steps.phase + due / q.cycle) % 1, g, q, speed) : up * Math.pow(2, -due / 0.09);
    m.later[side] = then - up + m.rises * due;
  }
  for (const side of SIDES) hang(o, side, arms, true);
  kneesAhead(o);
  return anew;
}

/**
 * A stair is taken by the legs: the hips go up a flight evenly, at the pace the soles did it in the last moments, and are drawn to their
 * height over the soles by a spring that does not overshoot.
 */
function climbs(m: HumanMemory, rose: number, dt: number): void {
  if (dt <= 0) return;
  m.rises += (rose / dt - m.rises) * towards(dt, 0.2);
  const y = 12, fade = Math.exp(-y * dt);
  const x = clamp(m.climb + m.rises * dt - rose, -0.35, 0.35), pull = m.climbV + y * x;
  m.climb = (x + pull * dt) * fade;
  m.climbV = (m.climbV - y * pull * dt) * fade;
}

/** Metres along a slope that a leg reaches from hips `over` the ankle's height. */
function stretch(over: number, slope: number): number {
  const k = 1 + slope * slope, b = over * slope;
  return Math.max(0, (b + Math.sqrt(Math.max(0, b * b - k * (over * over - LEG_REACH * LEG_REACH)))) / k);
}

/** Between the floor and a seat, through a door that is lower than they are; or up from where they lay. */
function onTheWay(o: Posture, i: HumanInput, m: HumanMemory, afloat: boolean): void {
  const u = saturate(i.path?.u ?? 0);
  let there: number;
  if (m.getsUp && !afloat) {
    lie(other, i, m.fell);
    there = 1 - smoothstep(0, 1, u);
  } else if (i.seat) {
    sit(other, i.seat);
    there = smoothstep(afloat ? 0.4 : 0.5, 1, u);
    if (!afloat) {
      const stoop = Math.sin(Math.PI * u) * (1 - there);
      o[HIPS + 2]! -= 0.18 * stoop;
      bend(o, CHEST, 0.5 * stoop, 0);
      for (const side of SIDES) hang(o, side, arms, true);
    }
  } else return;
  for (let k = 0; k < POSTURE_SIZE; k++) o[k]! += (other[k]! - o[k]!) * there;
}

/** In the air with weight: the legs trail on the way up and come forward for the ground on the way down. */
function fall(o: Posture, i: HumanInput): void {
  const rises = saturate(i.v.z / 2.5), falls = saturate(-i.v.z / 4);
  const split = 0.1 + 0.05 * Math.min(4, Math.hypot(i.v.x, i.v.y));
  o[HIPS] = 0;
  o[HIPS + 1] = 0;
  o[HIPS + 2] = LEG - 0.05;
  setTurn(o, HIPS + 3, 0, 0.05 + 0.08 * rises, 0);
  setTurn(o, CHEST, 0, 0.1 + 0.14 * falls, 0);
  setTurn(o, HEAD, 0, 0.12 * falls, 0);
  for (const side of SIDES) {
    const lead = side === 0 ? 1 : -1;
    const x = lerp(lead * split, 0.12 + 0.04 * lead, falls) - 0.12 * rises;
    setAnkle(o, side, x, signOf(side) * 0.11, BODY.ankle + 0.2 - 0.12 * rises - 0.12 * falls + 0.04 * lead, signOf(side) * 0.1, 0.35 + 0.35 * rises - 0.2 * falls);
    arms.raise[side] = (12 + 8 * falls - 14 * lead * (1 - falls)) * DEG;
    arms.bend[side] = 52 * DEG;
    arms.out[side] = (26 + 26 * falls + 8 * own(i.seed, side)) * DEG;
    hang(o, side, arms, true);
  }
  kneesAhead(o);
}

/** Two rungs a limb, a hand with the foot of the other side; knees apart, since the ladder is where they would go. */
function climb(o: Posture, s: number, rung: number, m: HumanMemory): void {
  const turn = (Math.PI * s) / rung;
  o[HIPS] = -0.06;
  o[HIPS + 1] = 0.02 * Math.sin(turn);
  // As high as the lower foot lets the hips be just before it leaves its rung.
  o[HIPS + 2] = 0.9 - 1.1 * rung;
  setTurn(o, HIPS + 3, 0, 0.09, 0.07 * Math.sin(turn));
  setTurn(o, CHEST, 0.05 * Math.sin(turn), 0.14, -0.04 * Math.sin(turn));
  setTurn(o, HEAD, 0, -0.1, 0);
  const hands = Math.round((o[HIPS + 2]! + 0.6) / rung) * rung;
  for (const side of SIDES) {
    const sign = signOf(side), foot = side === 0 ? 0 : 0.5, hand = 0.5 - foot;
    setFoot(o, side, LADDER_AHEAD - BODY.ball - 0.12 * rungOff(s, rung, foot), sign * 0.11, rungAt(s, rung, foot, 0), sign * 0.1, 0);
    setPalm(o, side, LADDER_AHEAD - 0.1 * rungOff(s, rung, hand), sign * 0.2, rungAt(s, rung, hand, hands));
    heldElbow(o, side);
    setKnee(o, side, 0.6, 0.8 * sign, 0.1);
    const on = Math.floor(s / (2 * rung) + foot);
    if (m.mode === 'ladder' && on !== m.rungs[side]) m.struck |= 1 << side;
    m.rungs[side] = on;
  }
}

/** In a seat, strapped upright or lying: the hips are the station's, hands and feet go to its grips and pedals. */
function sit(o: Posture, seat: HumanSeat): void {
  const back = seat.back;
  const sits = seat.pose === 'sit';
  o[HIPS] = 0;
  o[HIPS + 1] = 0;
  o[HIPS + 2] = 0;
  setTurn(o, HIPS + 3, 0, -back, 0);
  setTurn(o, CHEST, 0, sits ? 0.04 - 0.95 * back : -back, 0);
  setTurn(o, HEAD, 0, sits ? -Math.max(0, back - 0.5) : -back, 0);
  for (const side of SIDES) {
    const sign = signOf(side);
    const pedal = seat.feet?.[side];
    if (pedal) {
      // The steeper the leg, the flatter the sole; the ball of the foot is where the pedal is.
      const pitch = -clamp(50 * DEG - Math.atan2(-pedal.z, Math.max(0.01, pedal.x)), 0, 55 * DEG);
      const c = Math.cos(pitch), s = Math.sin(pitch);
      setAnkle(o, side, pedal.x - BODY.ball * c + BODY.ankle * s, pedal.y, pedal.z + BODY.ball * s + BODY.ankle * c, 0.05 * sign, pitch);
    } else if (sits) {
      // Hanging from the edge of a chair; on a couch that lies on its back they lie on it as well.
      const up = Math.max(0, back - 0.5), c = Math.cos(up), s = Math.sin(up);
      setAnkle(o, side, (BODY.thigh + 0.02) * c + (BODY.shin - 0.03) * s, sign * 0.11, (BODY.thigh + 0.02) * s - (BODY.shin - 0.03) * c, 0.08 * sign, 0.12 - up);
    }
    else setAnkle(o, side, 0.86 * Math.sin(back), sign * 0.1, -0.86 * Math.cos(back), 0.08 * sign, -back);
    if (sits) setKnee(o, side, 0.4, 0.2 * sign, 1);
    else setKnee(o, side, 1, 0.1 * sign, 0);
    const grip = seat.hands?.[side];
    if (grip) setPalm(o, side, grip.x, grip.y, grip.z);
    else if (sits) setPalm(o, side, 0.3, sign * 0.1, 0.1);
    else {
      atShoulder(o, side, spot, 0.06, 0.05 * sign, -0.6);
      setPalm(o, side, spot[0]!, spot[1]!, spot[2]!);
    }
    heldElbow(o, side);
  }
}

/** Without weight hips and knees are half bent and the arms rise before the chest; everybody a little otherwise, and never quite still. */
function float(o: Posture, i: HumanInput): void {
  const drift = (k: number, size: number): number => size * Math.sin(0.7 * k * i.t + 3 * own(i.seed, 9) + k);
  o[HIPS] = 0;
  o[HIPS + 1] = 0;
  o[HIPS + 2] = 0;
  setTurn(o, HIPS + 3, 0, 0.12, 0);
  setTurn(o, CHEST, drift(0.6, 0.03), 0.24 + drift(0.8, 0.02), 0);
  setTurn(o, HEAD, 0, 0.1, 0);
  // Legs and arms are left behind a little when the body is pulled along.
  const lagX = clamp(0.06 * i.v.x, -0.15, 0.15), lagY = clamp(0.06 * i.v.y, -0.12, 0.12);
  for (const side of SIDES) {
    const sign = signOf(side);
    const thigh = (52 + 12 * own(i.seed, side)) * DEG + drift(1.1 + 0.1 * sign, 0.05);
    const shin = thigh - (67 + 12 * own(i.seed, 2 + side)) * DEG - drift(1.4 - 0.2 * sign, 0.05);
    setAnkle(o, side, BODY.thigh * Math.sin(thigh) + BODY.shin * Math.sin(shin) - lagX, sign * 0.15 - lagY, -BODY.thigh * Math.cos(thigh) - BODY.shin * Math.cos(shin), 0.12 * sign, 0.6);
    setKnee(o, side, 1, 0.25 * sign, 0);
    arms.raise[side] = (45 + 12 * own(i.seed, 4 + side)) * DEG + drift(0.9 + 0.15 * sign, 0.06);
    arms.bend[side] = (82 + 12 * own(i.seed, 6 + side)) * DEG;
    arms.out[side] = (24 + (i.suited ? 12 : 0)) * DEG;
    hang(o, side, arms, false);
  }
}

/** Slow, upright and treading water; with way on, laid forward with long strokes. The chest stays where the water holds it. */
function swim(o: Posture, m: HumanMemory, dt: number): void {
  const speed = Math.hypot(m.vx, m.vy);
  m.laid += (smoothstep(0.25, 0.8, speed) - m.laid) * towards(dt, 0.25);
  const laid = m.laid;
  m.stroke = (m.stroke + dt * (0.45 + 0.2 * speed)) % 1;
  const turn = 2 * Math.PI * m.stroke;
  const pitch = lerp(0.15, 1.15, laid);
  setTurn(o, HIPS + 3, 0, pitch, 0);
  setTurn(o, CHEST, 0, pitch - 0.1 * laid, 0);
  setTurn(o, HEAD, 0, 0.35 * laid, 0);
  o[HIPS] = -BODY.spine * Math.sin(pitch);
  o[HIPS + 1] = 0;
  o[HIPS + 2] = LEG + BODY.spine - BODY.spine * Math.cos(pitch) + 0.02 * Math.sin(turn);
  for (const side of SIDES) {
    const sign = signOf(side);
    const kick = Math.sin(2 * turn + Math.PI * side);
    const leg = pitch + lerp(-0.25, 0, laid) + lerp(0.3, 0.2, laid) * kick;
    const length = lerp(0.72, 0.83, laid);
    setAnkle(o, side, o[HIPS]! - length * Math.sin(leg), sign * lerp(0.16, 0.1, laid), o[HIPS + 2]! - length * Math.cos(leg), 0.1 * sign, pitch + 0.9);
    setKnee(o, side, 1, 0.3 * sign, 0);
    // Forward together, out and back, in under the chest; upright they only scull to and fro.
    const pull = Math.sin(turn), ahead = Math.cos(turn);
    atShoulder(o, side, spot);
    const x = lerp(0.36, 0.33 + 0.22 * ahead, laid), y = lerp(0.25 + 0.13 * ahead, 0.08 + 0.32 * Math.max(0, pull), laid), z = lerp(-0.22, -0.08 - 0.14 * Math.max(0, -pull), laid);
    setPalm(o, side, spot[0]! + x, spot[1]! + sign * y, spot[2]! + z);
    setElbow(o, side, -0.3, sign, -0.5, true);
  }
}

/** Knocked over: on the face (`fell` 1) or on the back (-1), feet where they stood. */
function lie(o: Posture, i: HumanInput, fell: number): void {
  const { seed } = i;
  const flat = fell * 86 * DEG;
  o[HIPS] = 0.3 * fell;
  o[HIPS + 1] = 0;
  // On the back in a suit they lie on its pack.
  o[HIPS + 2] = i.suited && fell < 0 ? 0.27 : 0.13;
  setTurn(o, HIPS + 3, 0, flat, 0);
  setTurn(o, CHEST, 0.12 * own(seed, 1), flat + 0.03, 0);
  setTurn(o, HEAD, 0.2 * own(seed, 2), fell > 0 ? flat - 0.25 : flat + 0.1, 0);
  for (const side of SIDES) {
    const sign = signOf(side);
    setAnkle(o, side, o[HIPS]! - fell * (0.84 - 0.1 * Math.abs(own(seed, 3 + side))), sign * (0.16 + 0.06 * own(seed, 5 + side)), 0.11, 0.2 * sign, fell > 0 ? 2.5 : -1.35);
    // Face down the knees lie flat beside each other, on the back they are drawn up a little.
    setKnee(o, side, fell > 0 ? 0 : 1, sign * (fell > 0 ? 1 : 0.5), 0);
    atShoulder(o, side, spot, 0, sign * 0.42, sign * own(seed, 7) > 0 ? 0.3 : -0.32);
    setPalm(o, side, spot[0]!, spot[1]!, Math.max(0.05, spot[2]! - 0.03));
    setElbow(o, side, -0.4 * fell, 0.7 * sign, -0.3, true);
  }
}

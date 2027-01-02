/**
 * What a pilot in orbit can do next, for the guide card: come home, meet another pilot, fly on to a moon. Every goal
 * is stated for the ship at hand and for what it does now: a step that is done is gone, and a key is shown only where it
 * does what the step says. Where the ship cannot do it the card says so and names one of the library that can.
 */
import { shipTitle } from '@/core/access/snapshotAccess';
import type { ButtonAction, SasMode } from '@/core/contracts/controls';
import type { BodyDef, DefLibrary, PartDef, VehicleDef } from '@/core/contracts/defs';
import type { PartSnapshot, SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import { quat } from '@/core/math/quat';
import { clamp, DEG, G0 } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { spanText } from '@/core/spans';
import { engineReady } from '@/pilot/generic/common';
import { entryShare, FAR, GENTLE_SHARE, LIGHTING_TIME } from '@/pilot/launchGuide';
import { nextRadiusCrossing } from '@/sim/orbit/events';
import { makeOrbit } from '@/sim/orbit/kepler';
import type { GuideGoal, GuideGoalStep } from '@/ui';

type ModuleType = DefLibrary['parts'][string]['modules'][number]['type'];
const has = (defs: DefLibrary, v: VehicleDef, type: ModuleType): boolean => v.parts.some((p) => defs.parts[p.def]!.modules.some((m) => m.type === type));

/** The ship to fly after the first one: offered to a new player, with a docking port and parachutes. */
export function secondShip(defs: DefLibrary): { id: string; title: string } | null {
  for (const v of Object.values(defs.vehicles)) {
    const words = defs.sections[`visuals/vehicles/${v.id}`] as { title: string; firstOffer?: boolean } | undefined;
    if (words?.firstOffer && has(defs, v, 'dockingPort') && has(defs, v, 'parachute')) return { id: v.id, title: words.title };
  }
  return null;
}

/** Speed to gain at `r` for a path that reaches out to `far`, m/s, from the one the ship has there (default: a round orbit's). */
export function transferDeltaV(mu: number, r: number, far: number, speed = Math.sqrt(mu / r)): number {
  return Math.max(0, Math.sqrt(mu * (2 / r - 2 / (r + far))) - speed);
}

/** Speed to lose at the end of that way to stop in a low ring round the moon there, m/s; to leave it again takes as much. */
export function captureDeltaV(mu: number, r: number, far: number, moon: { mu: number; radius: number }): number {
  const past = Math.sqrt(mu / far) - Math.sqrt(mu * (2 / far - 2 / (r + far)));
  const ring = 1.05 * moon.radius;
  return Math.sqrt(past * past + (2 * moon.mu) / ring) - Math.sqrt(moon.mu / ring);
}

/** Speed to lose at the top of an orbit to bring its lowest point down to radius `low`, m/s. */
function descentDeltaV(mu: number, top: number, bottom: number, low: number): number {
  const at = (r: number): number => Math.sqrt(mu * (2 / top - 2 / (top + r)));
  return Math.max(0, at(bottom) - at(low));
}

/** A path round a world: how low it comes, as a distance from the middle, m, and how far it is from round (its eccentricity). */
interface Path {
  low: number;
  e: number;
}

/** The path of a ship at `r` that flies at `v`, once it is faster by `dv` along its way, m/s. */
function pathWith(mu: number, r: Vec3, v: Vec3, dv: number): Path {
  const speed = v3.len(v);
  const p = (v3.len(v3.cross(r, v)) * (1 + dv / speed)) ** 2 / mu;
  const e = Math.sqrt(Math.max(0, 1 + (((speed + dv) ** 2 - (2 * mu) / v3.len(r)) * p) / mu));
  return { low: p / (1 + e), e };
}

/** How steeply a path comes down through the height `r` (a distance from the middle, m), rad: it decides how hard the fall is. */
function entryAngle(mu: number, { low, e }: Path, r: number): number {
  const p = low * (1 + e);
  return Math.acos(Math.min(1, Math.sqrt(mu * p) / (r * Math.sqrt(Math.max(0, mu * (2 / r - (1 - e * e) / p))))));
}

/** The least change of speed up to `most`, m/s, from which on `there` holds. */
function changeUntil(there: (dv: number) => boolean, most: number): number {
  let [short, enough] = [0, most];
  if (there(0)) return 0;
  for (let i = 0; i < 24; i++) {
    const dv = (short + enough) / 2;
    if (there(dv)) enough = dv;
    else short = dv;
  }
  return enough;
}

/**
 * The ship the player is on the way to in the shared universe, where faster time takes the player into the future alone and
 * the other ship goes out of view (`lost`): one with a pilot (`flown`) comes along when that one is invited, one that nobody
 * flies is there again when the player is close to it, unless it is another pilot's (`kept`): that one is in the present only. `ut`: when the player is to be there, s; `ahead`: it was the player who left.
 */
export interface Rendezvous {
  vesselId: string;
  craftId: string;
  name: string;
  flown: boolean;
  kept: boolean;
  ut: number;
  ahead: boolean;
  lost: boolean;
}

/** What is kept from one look at the ship to the next: a meeting with another pilot, and when the stage at the front of the stack last changed, s. */
export interface Trip {
  with: Rendezvous | null;
  stage: number | null;
  staged: number;
}
export const newTrip = (): Trip => ({ with: null, stage: null, staged: -Infinity });

/** From here on two ships are steered by their drift, m; before, by their orbits. */
const CLOSE = 5_000;
/** This long before two ships meet, s, time runs normally. */
const SOON = 300;
/** A meeting that is over for this long, s, has come to nothing. */
const MISSED = 1800;
/** The orbits over which the map looks for the place where two paths meet. */
const IN_SIGHT = 3;
/** A ship that catches up within this many orbits is on its way: more speed makes the meeting too fast to stop at. */
const MANY = 16;
/** Planes closer than this do for paths that meet as they are, rad. */
const SAME_PLANE = 0.5 * DEG;
/** Paths that do not meet yet never come close enough while one passes this far beside the other, m. */
const BESIDE = CLOSE / 2;
/** An orbit keeps this clear of the air, m. */
const LOWEST = 160_000;
/** A drift slower than this is a stop, m/s. */
const STOPPED = 0.5;
/** What the pull between two orbits adds to that while the nose turns to the other ship, m/s for each m between them. */
const PULL = 4e-4;
/** A ship is on its way to another one while less than this share of its speed goes past it. */
const ASTRAY = 0.6;
/** A hand on the throttle is this late, s. */
const HAND = 1.5;
/** A drift that the thrusters stop within this long, s, is theirs: an engine overshoots. */
const PATIENCE = 60;
/** The lever of "a little". */
const LITTLE = 0.15;
/** A planned burn is flown when this little is left of it, m/s: from the moon, 1 m/s moves the lowest point at home by 10 km. */
const CLOSE_ENOUGH = 0.2;
/** An engine at full power that ends a burn within this many times what a late hand adds is opened only a little. */
const STRONG = 8;
/** A throttle that is opened and cut at once adds this many times less than one that waits for its order. */
const SHORT_TAP = 5;
/** Thrusters that push a ship less than this, m/s^2, lose against the pull between two orbits a few km apart. */
const LEAST_PUSH = 0.035;
/** An engine that pushes the ship harder than this, m/s^2, is no use for a meeting. */
const TOO_STRONG = 10;

/** A nose this close to where it is to point is there, rad. */
const AIMED = 10 * DEG;
/** A ship that turns slower than this has come to rest, rad/s. */
const STEADY = 1 * DEG;
/** A path that passes a world lower than this, m, may end on its mountains. */
const LOW_PASS = 30_000;
/** A ring farther out than this share of the reach of a world's pull does not hold. */
const FAR_PASS = 0.3;
/** An orbit rounder than this is a ring. */
const RING = 0.25;
/**
 * Coming home. A path steeper than this in the upper air is put right while the ship is still far out, until it is this
 * share of it; one steeper than the third kills a crew, wherever the slowest hand ends the burn (rad).
 */
const STEEP = 4.2 * DEG;
const PUT_RIGHT = 0.85;
const DEADLY = 5.2 * DEG;
/** Of the height of the air: where a path comes down through it. */
const UPPER_AIR = 0.7;
/** Thrusters that take a path from far out into the air go on to under this share of the air's height. */
const LOWERED_SHARE = 0.51;
/** The order to cut comes when the burn is done, and the slowest hand adds this many times what a late one does. */
const SLOWEST = 4.5;
/** Between a way in that is too steep and none at all there are a few m/s: the burn that puts it right is cut this many times what a late hand adds before its end. */
const EARLY = 2;
/** A burn that costs this many times as much here as at the top of the path, and this much more, m/s, waits until the ship is there. */
const WASTE = 1.5;
const WASTED = 50;
/** Nobody holds a key for longer than this, s. */
const HOLDS = 600;

/** The ship is made ready for a burn or for the air this long before, s, and one whose thrusters are weak for it this much earlier. */
const READY = 300;
const SLUGGISH = 3;
/** Real seconds before an event under which time runs too fast for a hand, and over which it may run faster. */
const RUSH = 10;
const DULL = 120;

/** An action of the steps: a key that is pressed, the key that opens the throttle bit by bit, or the one that pushes forward with the thrusters. */
export type GoalAction = ButtonAction | 'throttleUp' | 'push';
type Step = (text: string, ...actions: GoalAction[]) => GuideGoalStep;
type Marker = keyof SimSnapshot['navball']['markers'] & SasMode;

/** The ship that is the target, or that the targeted port is on. */
function targetOf(s: SimSnapshot): VesselSnapshot | undefined {
  const ref = s.readouts.target?.ref;
  return s.vessels.find((x) => x.id === (ref?.kind === 'vessel' ? ref.id : ref?.kind === 'port' ? ref.vesselId : null));
}

/** What a block of thrusters pushes the ship with along its nose, N. */
const forward = (m: Extract<PartDef['modules'][number], { type: 'rcs' }>, p: PartSnapshot): number => m.thrusters.reduce((sum, t) => sum + t.thrust * Math.max(0, -quat.rotate(p.localRot, v3.new(...t.dir)).y), 0);

/**
 * How the ship moves by small steps. `push`: of its thrusters along the nose, m/s^2, `gives`: what they can add before they run
 * dry, m/s, and `dry` where they have.
 * `late`: the speed its engine still adds, opened that far, after the moment it should have been cut, m/s: the hand is late,
 * and the engine runs down (infinite without one).
 */
function handling(defs: DefLibrary, v: VesselSnapshot): { push: number; gives: number; dry: boolean; late: (lever: number) => number } {
  let push = 0;
  let dry = false;
  const tanks = new Map<string, number>();
  const engines: { thrust: number; least: number; for: number }[] = [];
  for (const p of v.parts) {
    defs.parts[p.def]!.modules.forEach((m, i) => {
      const state = p.modules[i];
      if (m.type === 'rcs' && state?.type === 'rcs' && state.enabled) {
        const thrust = forward(m, p);
        const holds = v.parts.reduce((sum, x) => sum + (x.craftId === p.craftId && x.stageGroup === p.stageGroup ? (x.resources[m.resource] ?? 0) : 0), 0);
        if (holds > 0 && thrust > 0) {
          push += thrust;
          tanks.set(`${p.craftId} ${p.stageGroup} ${m.resource}`, holds * m.isp * G0);
        } else dry ||= thrust > 0;
      }
      if (m.type === 'engine' && state?.type === 'engine' && state.active && !state.flameout) engines.push({ thrust: m.thrustVac, least: m.throttleable ? m.minThrottle : 1, for: HAND + m.spoolDown });
    });
  }
  return { push: push / v.mass, gives: [...tanks.values()].reduce((sum, x) => sum + x, 0) / v.mass, dry, late: (lever) => (engines.length > 0 ? engines.reduce((sum, e) => sum + e.thrust * (e.least + (1 - e.least) * lever) * e.for, 0) / v.mass : Infinity) };
}

/** What the thrusters push with once the stage in use is left behind and `next`, the one above it, has the ship, m/s^2. */
function pushAbove(defs: DefLibrary, v: VesselSnapshot, next: SimSnapshot['staging']['stages'][number]): number {
  const inUse = new Set(v.parts.filter((p) => p.modules.some((m) => m.type === 'engine' && m.active)).map((p) => p.stageGroup));
  const exhaust = (G0 * next.thrustVac) / next.weightFlowVac;
  const mass = (next.thrustVac * next.burnTime) / (exhaust * (1 - Math.exp(-next.deltaVVac / exhaust)));
  return v.parts.reduce((sum, p) => sum + (inUse.has(p.stageGroup) ? 0 : defs.parts[p.def]!.modules.reduce((x, m) => x + (m.type === 'rcs' ? forward(m, p) : 0), 0)), 0) / mass;
}

/** What the way to another ship is told with. */
interface Guide {
  step: Step;
  /** Time runs until `until`, s. `there`: the two ships are close to each other then. */
  pass(until: number, why: string, there?: boolean): GuideGoalStep[];
  /** The nose is where this hold turns it, and rests there. */
  aimed(mode: Marker): boolean;
  /** The other ship does not come along when time runs faster. */
  stays: boolean;
  /** The step that comes before any burn: the engine in use is no good for one. */
  lighter: GuideGoalStep | null;
  push: number;
  late(lever: number): number;
}

/** The way to a ship that is far off: into its plane, then along its orbit until the paths meet. */
function approach(s: SimSnapshot, v: VesselSnapshot, body: BodyDef, { step, pass, aimed, stays, lighter, push, late }: Guide): GuideGoalStep[] {
  const r = s.readouts;
  const { mu } = body;
  const t = r.target!;
  const it = targetOf(s);
  if (!it || it.bodyId !== v.bodyId || t.relativeInclination === null) return [step('It is at another world. Fly there first.')];
  const own = v3.normalize(v3.cross(v.r, v.v));
  const turn = (to: Vec3): number => Math.atan2(v3.dot(own, v3.cross(v.r, to)), v3.dot(v.r, to));
  const radius = v3.len(v.r);
  const pushes = s.appliedControls.translate.y > 0;
  const burning = r.throttle > 0 || pushes;
  const later = step('Then this card says when to burn.');
  /** The nose to where the burn goes, and the burn once it is there. */
  const burn = (mode: Marker, why: string, fire: GuideGoalStep): GuideGoalStep[] => [
    ...(s.warp.index > 0 ? [step('Slow time down to normal.', 'warpStop')] : []),
    ...(s.navball.mode === 'orbit' ? [] : [step('Press until the navball says Orbit.', 'toggleNavballMode')]),
    ...(r.rcsEnabled ? [] : [step('Switch the thrusters on: they turn the ship.', 'toggleRcs')]),
    step(`${why}, and wait until the nose is there.`, `sas:${mode}`),
    burning && r.sasMode === mode ? fire : aimed(mode) ? (lighter ?? fire) : later,
  ];
  const little = step('Open the throttle a little, until this card tells you to cut the engines.', 'throttleUp', 'throttleCut');
  const hold = step('Hold the key until this line is gone: the thrusters push gently.', 'push');

  const meeting = t.closestApproaches.find((x) => x.distance < CLOSE);
  const tilt = 2 * v3.len(v.v) * Math.sin(t.relativeInclination / 2);
  const flat = t.relativeInclination * radius < BESIDE;
  if (r.throttle > 0 && /normal/.test(r.sasMode) && (flat || tilt < late(r.throttle))) return [step('Cut the engines.', 'throttleCut')];
  if (meeting ? t.relativeInclination > SAME_PLANE : !flat) {
    const degrees = t.relativeInclination / DEG;
    if (tilt > 0.5 * r.deltaVTotal) return [step(`Its orbit is tilted ${degrees < 10 ? Number(degrees.toPrecision(2)) : Math.round(degrees)}° against yours, and this ship cannot turn that far. Launch again when your pad passes under its path.`)];
    // (The ship rises through the other plane on the far side of this line. A crossing just behind is still the one to burn at.)
    const down = turn(v3.cross(own, v3.normalize(v3.cross(it.r, it.v))));
    const sinks = down > -Math.PI / 4 && down < (3 * Math.PI) / 4;
    const wait = ((sinks ? down : down - Math.sign(down) * Math.PI) * radius * radius) / v3.len(v3.cross(v.r, v.v));
    const at = sinks ? 'DN' : 'AN';
    if (!burning && wait > READY) return pass(s.simUt + wait - READY, `First into its plane. The place for that burn is ${at} on the map, ${spanText(wait)} from here.`);
    const gently = tilt < 2 * PATIENCE * push;
    const starts = burning || wait < (gently ? tilt / push / 2 : tilt / late(1));
    return burn(sinks ? 'normal' : 'antinormal', 'First into its plane: point across the orbit', !starts ? step(`Wait: the burn starts at ${at} on the map.`) : tilt > STRONG * late(1) ? step('Full power, until this card tells you to cut the engines.', 'throttleFull', 'throttleCut') : gently ? hold : little);
  }
  if (meeting) {
    if (meeting.ut - s.simUt > SOON) return pass(meeting.ut - SOON, `Your paths meet in ${spanText(meeting.ut - s.simUt)}.`, true);
    return [s.warp.index > 0 ? step('Nearly there: slow time down to normal.', 'warpStop') : step('You are nearly there. Wait until this line changes.')];
  }
  const axis = (x: VesselSnapshot): number => 1 / (2 / v3.len(x.r) - v3.dot(x.v, x.v) / mu);
  const period = 2 * Math.PI * Math.sqrt(axis(v) ** 3 / mu);
  // (How far ahead it is along the orbit, and how much of that goes with every time round.)
  let gap = turn(it.r) * radius;
  const orbits = (): number => gap / (3 * Math.PI * (axis(it) - axis(v)));
  const sink = gap > 0 && r.periapsisAltitudeAsl > LOWEST + 5000;
  if (gap > 0 && !sink && orbits() < 0) gap -= 2 * Math.PI * radius;
  const left = orbits();
  // (One wait is all that a ship that stays behind is to cost: the paths are made to meet at once.)
  if (left > IN_SIGHT && (left < (stays ? 0 : MANY) || (gap > 0 && !sink))) return pass(s.simUt + (left - IN_SIGHT + 0.5) * period, `You gain on it with every orbit, and about ${Math.round(left)} are left.`);
  // (Two paths meet only where they are equally high: a burn anywhere else moves the meeting and brings it no nearer.)
  const theirs = v3.len(it.r);
  const [highest, lowest] = [body.radius + r.apoapsisAltitude, body.radius + r.periapsisAltitude];
  const below = highest < theirs - CLOSE / 2;
  if (below || lowest > theirs + CLOSE / 2)
    return burn(below ? 'prograde' : 'retrograde', `Your path does not reach its height yet. Point ${below ? 'forward' : 'backwards'}`, step(`Open the throttle a little, and cut when ${below ? 'Ap' : 'Pe'} on the map reads ${Math.round((theirs - lowest + r.periapsisAltitudeAsl) / 1000)} km.`, 'throttleUp', 'throttleCut'));
  // (Past each other in less than one time round, two ships are not where their paths are equally high at the same time: more of the same never brings them there.)
  const fast = left > 0 && left < 1;
  const way = sink !== fast ? 'retrograde' : 'prograde';
  const equal = Math.abs(radius - theirs) < (burning ? 2 * CLOSE : CLOSE / 2);
  if (!equal) {
    const orbit = makeOrbit(v.bodyId, mu, v.r, v.v, s.simUt);
    const { p, e } = orbit.conic;
    const there = clamp(theirs, p / (1 + e) + 1, p / (1 - e) - 1);
    const at = Math.min(...([1, -1] as const).map((d) => nextRadiusCrossing(orbit, there, d, s.simUt) ?? Infinity));
    if (at - s.simUt > READY) return pass(at - READY, `The next burn is where you are as high as it is, ${spanText(at - s.simUt)} from here.`);
  }
  // (The lowest point has come down as far as it may, or the ship is past the other one: never round with the engines running.)
  if (r.throttle > 0 && r.sasMode !== way) return [step('Cut the engines.', 'throttleCut')];
  const near = (Math.abs(gap) * (fast ? 1 / left - 1 : 1 / IN_SIGHT)) / (3 * period) < PATIENCE * push;
  return burn(
    way,
    fast ? `You pass each other too soon. Point ${way === 'prograde' ? 'forward' : 'backwards'}` : sink ? 'It is ahead of you, and lower is faster. Point backwards' : 'It is to come up from behind, and higher is slower. Point forward',
    !equal ? step('Wait: the burn starts where you are as high as it is.') : near || (left >= 1 && left <= IN_SIGHT) ? hold : little,
  );
}

/**
 * The next goals of the active ship, which is in orbit. `keyFor`: the label of the key of an action. `trip`: what is kept
 * from one look to the next.
 */
export function nextGoals(defs: DefLibrary, s: SimSnapshot, keyFor: (action: GoalAction) => string | null, trip: Trip = newTrip()): GuideGoal[] {
  const v = s.vessels.find((x) => x.id === s.activeVesselId);
  if (!v) return [];
  const step: Step = (text, ...actions) => ({ text, keys: actions.map(keyFor).filter((k): k is string => k !== null) });
  const r = s.readouts;
  const body = defs.bodies[v.bodyId]!;
  const vehicle = defs.vehicles[v.vehicleId];
  const second = secondShip(defs);
  const other = second && second.id !== v.vehicleId ? second.title : null;
  const { stages, nextStage } = s.staging;
  const ahead = stages.slice(nextStage);
  if (trip.stage !== null && trip.stage !== nextStage) trip.staged = s.simUt;
  trip.stage = nextStage;
  // (No engine runs yet, and the thrusters may be off: another press would drop the stage that is about to take over.)
  const starting = s.simUt - trip.staged < LIGHTING_TIME && (stages[nextStage - 1]?.thrustVac ?? 0) > 0 && (s.staging.lockout || !engineReady(v));
  const { push, gives, dry, late } = handling(defs, v);
  const thrusters = r.rcsEnabled ? [] : [step('Switch the thrusters on: they turn the ship.', 'toggleRcs')];

  const orbitBall = s.navball.mode === 'target' ? [step('Press until the navball says Orbit.', 'toggleNavballMode')] : [];
  // (A burn is ordered when the nose is there and stays there: a heavy ship swings past, and it is a burn to somewhere else.)
  const aimed = (mode: Marker): boolean => r.sasEnabled && r.sasMode === mode && v3.len(v.w) < STEADY && (s.navball.markers[mode]?.y ?? -1) > Math.cos(AIMED);
  const later = step('Then this card says when to burn.');
  const brakes = (text: string, action: GoalAction): GuideGoalStep => (aimed('retrograde') ? step(text, action) : later);
  /** Time runs faster and slower again until `wait` seconds are over; null when they are. */
  const ride = (wait: number): GuideGoalStep[] | null => {
    const { factor, index, maxIndex } = s.warp;
    if (wait <= 0) return index > 0 ? [step('Slow time down to normal.', 'warpStop')] : null;
    if (index > 0 && wait / factor < RUSH) return [wait < DULL ? step('Slow time down to normal.', 'warpStop') : step('Slow time down a little.', 'warpDown')];
    return [wait / factor > DULL && index < maxIndex ? step('Speed time up.', 'warpUp') : step('Wait until this line changes.')];
  };
  /** The part of the path that passes a world, and how low, m; null when it does not get there. */
  const passes = (id: string): { from: number; low: number } | null => {
    const patch = s.patches.current.find((x) => x.bodyId === id);
    return patch ? { from: patch.tStart, low: patch.conic.p / (1 + patch.conic.e) - defs.bodies[id]!.radius } : null;
  };

  const left = r.deltaVTotal;
  /** What is wrong with a path that passes a world this low, m, in words; null when it is good to stop from. */
  const astray = (low: number, world: BodyDef): string | null => {
    const reach = s.bodies.find((b) => b.id === world.id)?.soiRadius ?? Infinity;
    const what = low < LOW_PASS ? `ends on the ground of ${world.name}` : low > FAR_PASS * reach ? `passes ${world.name} too far out` : null;
    return what && `Your path ${what}. Plan a small burn on the map, an hour ahead, and pull its handles until the lowest point there (Pe) is about 100 km up.`;
  };

  const canopies = ahead.some((x) => x.actionKinds.includes('deployParachute'));
  const base = Object.values(defs.sites)[0]?.bodyId;
  const away = base !== undefined && base !== v.bodyId ? defs.bodies[base] : undefined;
  const radius = v3.len(v.r);
  const ground = radius - r.altitudeAsl;
  const top = body.radius + r.apoapsisAltitude;
  const fresh = engineReady(v) || !ahead.some((x) => x.thrustVac > 0 && x.deltaVVac > 0) ? [] : [step('The tank in use is empty: fire the next stage.', 'stage')];
  const inUse = stages.slice(0, nextStage).findLast((x) => x.thrustVac > 0);
  /** The stage in use left behind, where the engine above it takes over. (Only with the nose where the next burn goes: a ship that flies back runs into it.) */
  const lighter = inUse && ahead[0] && ahead[0].thrustVac > 0 && ahead[0].deltaVVac > 0 && ahead[0].actionKinds.includes('decouple') ? step('The engine in use is too strong for this. Leave its stage behind, and press once more if you are asked.', 'stage') : null;
  const countdown = r.nodeBurn?.timeToBurnStart ?? 0;
  const missing = r.nodeBurn?.dvRemainingMag ?? 0;
  const reads = (lever: number): string => `Cut when Δv remaining reads ${lever < 1 ? Math.max(1, Math.round(late(lever))) : 5 * Math.max(1, Math.round(late(lever) / 5))} m/s.`;
  /** The burn itself, with what is fine enough for it: an engine that adds too much ends it on another path. */
  const fires = (): GuideGoalStep[] => {
    if (missing > 2 * late(1)) return [step(`Full power now. ${reads(1)}`, 'throttleFull', 'throttleCut')];
    if (missing < 2 * PATIENCE * push) return [...thrusters, step('Hold the key until this line is gone: the thrusters do the rest of the burn.', 'push')];
    return [step(missing > late(LITTLE) ? `Open the throttle a little now. ${reads(LITTLE)}` : 'Open the throttle a little now, and cut it again at once.', 'throttleUp', 'throttleCut')];
  };
  const wanted = Math.hypot(...Object.values(s.nodes[0]?.dv ?? {}));
  /** What the engine is too strong for and the thrusters are too weak for is left to a small burn on the way. */
  const enough = countdown <= 0 && (missing < Math.min(CLOSE_ENOUGH, wanted / 8) || (missing < Math.min(late(LITTLE) / SHORT_TAP, wanted / 2) && missing > 2 * PATIENCE * push));
  /** A burn that is planned on the map: each order when its time has come, for a burn too early is a burn to somewhere else. */
  const planned = [
    ...fresh,
    ...(r.throttle > 0
      ? [step(late(r.throttle) < missing ? reads(r.throttle) : 'Cut the engines.', 'throttleCut')]
      : enough || countdown < -READY
        ? [step(enough ? 'That is close enough. Take the planned burn off the map.' : 'The time of the planned burn is over. Take it off the map.', 'toggleMap')]
        : !aimed('maneuver')
          ? [...thrusters, step('Point at the planned burn, and wait until the nose is there.', 'sas:maneuver'), later]
          : countdown > 0
            ? (ride(countdown - READY / 5) ?? [step('Wait: the burn starts when the countdown ends.')])
            : fires()),
  ];
  const back = away ? passes(away.id) : null;
  const air = body.atmosphere?.simTop ?? 0;
  const gentle = (b: BodyDef): string => `${Math.round((GENTLE_SHARE * (b.atmosphere?.simTop ?? 0)) / 5000) * 5} km`;
  // (With the ball on a target the hold goes by the drift to it.)
  const turned = (mode: 'prograde' | 'retrograde', why: string): GuideGoalStep[] => [...fresh, ...thrusters, ...orbitBall, step(`${why}, and wait until the nose is there.`, `sas:${mode}`)];
  /** Down from an orbit here: the burn that takes the path into the air, with what cannot take it too far, and the way in. */
  const descend = (): GuideGoalStep[] => {
    const angle = (dv: number): number => entryAngle(body.mu, pathWith(body.mu, v.r, v.v, dv), ground + UPPER_AIR * air);
    const pushes = s.appliedControls.translate.y > 0;
    const burns = (mode: 'prograde' | 'retrograde', why: string, burn: GuideGoalStep): GuideGoalStep[] => [...(ride(0) ?? []), ...turned(mode, why), fresh.length === 0 && (aimed(mode) || pushes) ? burn : later];
    /** A burn of `dv` m/s with the strongest engine whose slowest cut does no harm (`safe`: of what it then adds in all); else with the thrusters, or bit by bit. */
    const fire = (dv: number, safe: (most: number) => boolean): GuideGoalStep | null => {
      const [full, little] = [1, LITTLE].map((lever) => left > dv && safe(dv + SLOWEST * late(lever)));
      if (full) return step('Full power, until this card tells you to cut the engines.', 'throttleFull');
      if (little) return step('Open the throttle a little, until this card tells you to cut the engines.', 'throttleUp');
      if (lighter && ahead[0]!.deltaVVac > dv) return lighter;
      if (dv < gives && (dv < HOLDS * push || left < dv)) return step(`Hold the key for about ${spanText(Math.max(5, dv / push))}, until this line is gone: the thrusters push gently.`, 'push');
      return left > dv ? step('Open the throttle a little, and cut it again at once. This card says when it is enough.', 'throttleUp', 'throttleCut') : null;
    };
    const path = pathWith(body.mu, v.r, v.v, 0);
    const lowest = (pushes && top - ground > FAR ? LOWERED_SHARE : entryShare(top - ground)) * air;
    const cut = step('Cut the engines.', 'throttleCut');
    if (r.periapsisAltitude < lowest) {
      const lifts = r.sasMode === 'prograde' && (pushes || r.throttle > 0);
      const good = PUT_RIGHT * STEEP;
      if (angle(0) > (lifts ? good : STEEP)) {
        if (s.nodes.length > 0) return planned;
        if (r.throttle > 0) return [lifts && angle(EARLY * late(r.throttle)) > good ? step('Keep the engines running until this card tells you to cut them.') : cut];
        const dv = changeUntil((x) => angle(x) < good, v3.len(v.v));
        const burn = fire(dv, (most) => most < 2 * dv);
        if (burn) return burns('prograde', 'You come in too steeply: the fall would be too hard for the crew. Point forward', burn);
      }
      if (r.throttle > 0) return [cut];
      return [step('Your path goes through the air, and the air slows you down.'), ...(ride((r.timeToPeriapsis ?? 0) - 3 * READY) ?? [step('Nearly there: this card leads you down.')])];
    }
    // (Pushed forward, by a cut that came late or by mistake: no other order while that goes on.)
    if (r.throttle > 0 && r.sasMode === 'prograde') return [cut];
    const lose = changeUntil((dv) => pathWith(body.mu, v.r, v.v, -dv).low < ground + lowest, v3.len(v.v));
    const atTop = Number.isFinite(top) ? descentDeltaV(body.mu, top, path.low, ground + lowest) : lose;
    // (A path that ends before, at another body or out of the reach of this one, has no such point to wait for.)
    const first = s.patches.current[0];
    const ends = first !== undefined && first.tEnd > first.tStart && (first.endReason === 'soiExit' || first.endReason === 'soiEnter') ? first.tEnd - s.simUt : Infinity;
    const wait = (r.timeToApoapsis ?? 0) < ends ? (r.timeToApoapsis ?? 0) - READY : 0;
    if (r.throttle === 0 && !pushes && lose > WASTE * atTop + WASTED && wait > 0) return [step(`The burn home is at the highest point of your path (Ap on the map), ${spanText(wait + READY)} from here: there it takes the least.`), ...(ride(wait) ?? [])];
    // (From far out what is too steep is put right on the way: nothing that would have to be is begun there.)
    const burn = fire(lose, (most) => angle(-most) < (r.altitudeAsl > FAR ? STEEP : DEADLY));
    return burn ? [...burns('retrograde', 'Point backwards along your path', burn), step('From there this card leads you down, one step at a time.')] : [step('Nothing is left to slow this ship down with: it stays up here.')];
  };
  const home: GuideGoalStep[] = !canopies
    ? [step(`This ship has no parachutes: it stays up here.${other ? ` ${other} brings its crew home.` : ''}`)]
    : away
      ? s.nodes.length > 0
        ? planned
        : back !== null && back.low < away.radius // (The rest is put right on the way, where a short burst does it.)
          ? [step(`You are on your way to ${away.name}.`), ...(ride(back.from - s.simUt) ?? [])]
          : [step(`First back to ${away.name}: plan a burn on the map that brings the path down to ${gentle(away)} above it, no lower.`, 'toggleMap'), step('There this card leads you down.')]
      : descend();

  const t = r.target;
  const it = targetOf(s);
  const stays = s.time.clockId !== null;
  if (it && stays) trip.with = { vesselId: it.id, craftId: it.helm.craftId, name: shipTitle(it, v.helm.accountId), flown: it.helm.accountId !== null, kept: it.crafts.some((c) => c.ownerId !== null && c.ownerId !== v.helm.accountId), ut: s.simUt, ahead: false, lost: false };
  else if (t !== null || (trip.with !== null && s.simUt > trip.with.ut + MISSED)) trip.with = null;
  if (!it && trip.with) {
    const w = trip.with;
    const inView = s.vessels.some((x) => x.id === w.vesselId || x.crafts.some((c) => c.id === w.craftId));
    if (!inView) w.lost = true;
    if (s.warp.index > 0) w.ahead = true;
    // (One that was let go in view, one that two docked ships are now, or one that is no more.)
    if (!w.lost || (!w.flown && !w.ahead)) trip.with = null;
  }
  const gone = it ? null : trip.with;
  const pass = (until: number, why: string, there = false): GuideGoalStep[] => {
    if (!stays) return [step(why), ...(ride(until - s.simUt) ?? [])];
    const { flown, kept, name } = trip.with!;
    trip.with!.ut = until;
    if (until - s.simUt < SOON) return [step(why), s.warp.index > 0 ? step('Slow time down to normal.', 'warpStop') : step('Wait until this line changes.')];
    if (!flown && (kept || !there)) return [step(`${why} Do not speed time up: ${name} would go out of view.`), step('Wait until this line changes.')];
    return [step(`${why} You go there alone: ${flown ? `${name} is out of view until you invite them to your time, and this card says when` : `${name} is in view again when you are close to it`}.`), ...(ride(until - s.simUt) ?? [])];
  };
  /** On with a ship that went out of view. */
  const regain = ({ vesselId, flown, kept, name: who, ut, ahead: mine }: Rendezvous): GuideGoalStep[] => {
    if (s.vessels.some((x) => x.id === vesselId)) return [step(`${who} is in view again. Press until it is your target.`, 'cycleTarget')];
    if (!mine) return [step(`${who} is out of view now. Open the list of pilots: at another time than yours, the button beside the name brings you together.`, 'toggleRoster')];
    if (!flown && kept) return [step(`${who} belongs to another pilot and is only there on the live clock. Slow time down to normal, then press Back to live beside the clock.`, ...(s.warp.index > 0 ? (['warpStop'] as const) : []))];
    return [
      ...(ride(ut - s.simUt) ?? [flown ? step(`You are ahead of ${who} now. Open the list of pilots and press Invite beside the name: ${who} then comes to your time.`, 'toggleRoster') : step(`${who} is in view again when you are close to it. Wait until this line changes.`)]),
      step(`This card goes on when ${who} is there.`),
    ];
  };
  const meet: GuideGoalStep[] = [];
  const near = t !== null && t.relSpeed !== null;
  if (near && s.warp.index > 0 && t.range < CLOSE) meet.push(step('Slow time down to normal first.', 'warpStop'));
  /** The thrusters it closes in with: those of the ship above, where the stage in use is left behind first. */
  const nudge = Math.max(push, lighter ? pushAbove(defs, v, ahead[0]!) : 0);
  if (nudge === 0 && dry) meet.push(step('The thrusters of this ship are empty: it cannot close in on another one. Let the other ship come to you.'));
  else if (nudge < LEAST_PUSH) meet.push(step(`This ship is hard to bring close to another one: its thrusters are too weak. Stay in this orbit and let a lighter ship come to you${other ? `, such as ${other}` : ''}.`));
  else if (gone) meet.push(...regain(gone));
  else if (!near) meet.push(step('Target another ship: in the list of pilots, or with a click on the map.', 'toggleRoster', 'toggleMap'), step('This card then says how to get there.'));
  else {
    const strong = lighter && (push < LEAST_PUSH || inUse!.thrustVac / r.mass > TOO_STRONG) ? lighter : null;
    if (!strong) meet.push(...fresh);
    if (t.range > CLOSE) meet.push(...approach(s, v, body, { step, pass, aimed, stays, lighter: strong, push, late }));
    else {
      if (s.navball.mode !== 'target') meet.push(step('Press until the navball says Target: the ball and the holds then go by your drift against the other ship.', 'toggleNavballMode'));
      const speed = t.relSpeed!;
      // The speed to close in with: soon there, and stopped again by the same thrusters well before.
      const closing = clamp(Math.round(Math.min(t.range / 150, Math.sqrt((push * t.range) / 2))), 1, 10);
      const brakeAt = (0.75 * speed * speed) / push + 0.1 * t.range + 100;
      const aside = Math.sqrt(Math.max(0, speed * speed - t.rangeRate * t.rangeRate));
      // (A stop that was begun is brought to its end: the nose against the drift says that one was.)
      const stopping = s.navball.mode === 'target' && r.sasEnabled && r.sasMode === 'retrograde';
      const pointing = s.navball.mode === 'target' && r.sasEnabled && r.sasMode === 'target';
      const onCourse = speed <= STOPPED + (pointing ? PULL * t.range : 0) || (!stopping && t.rangeRate < 0 && aside < Math.max(ASTRAY * speed, 2 * STOPPED) && t.range > brakeAt && speed < closing + 2 && r.throttle === 0);
      if (!onCourse) {
        // (The engine is cut early by what it adds after the cut, and takes no drift that is smaller than its own least step.)
        const cut = Math.max(1, Math.round(late(LITTLE)));
        const brake = strong && r.throttle === 0 ? strong : step(`Open the throttle a little, and cut when the speed under the ball reads ${cut} m/s.`, 'throttleUp', 'throttleCut');
        meet.push(...thrusters, step('Point against the drift, and wait until the nose is there.', 'sas:retrograde'), ...(r.throttle > 0 || speed > Math.max(brake === strong ? 0 : 2 * cut, PATIENCE * push) ? [brake] : []), step('Hold the key until it reads near zero: the thrusters push gently.', 'push'));
      } else if (speed > 0.7 * closing) meet.push(step('You are closing in. Hands off until this line changes.'));
      else meet.push(...thrusters, step('Point at the other ship, and wait until the nose is there.', 'sas:target'), step(`Hold the key until the speed reads ${closing} m/s: the thrusters push you there.`, 'push'));
    }
  }
  // (A step that ends with a cut is gone as soon as its burn is enough: the cut is not.)
  const cutKey = keyFor('throttleCut');
  if (r.throttle > 0 && !meet.some((x) => cutKey !== null && x.keys.includes(cutKey))) meet.unshift(step('Cut the engines.', 'throttleCut'));
  if (nudge >= LEAST_PUSH) meet.push(vehicle && has(defs, vehicle, 'dockingPort') ? step('Then dock: within 200 m a card comes up here and shows you how.') : step(`This ship has no docking port.${other ? ` To dock, fly ${other}.` : ''}`));
  const goals: GuideGoal[] = [
    { id: 'home', title: 'Come home', steps: home },
    { id: 'meet', title: 'Meet another pilot', steps: meet },
  ];

  const kms = (x: number): string => `${(x / 1000).toFixed(1)} km/s`;
  if (away && (r.eccentricity >= 1 || (r.throttle > 0 && r.sasMode === 'retrograde'))) {
    const lowest = body.radius + r.periapsisAltitude;
    const brake = Math.max(0, Math.sqrt((body.mu * (1 + r.eccentricity)) / lowest) - Math.sqrt((body.mu * (1 + RING)) / lowest));
    const engines = stages.slice(Math.max(0, nextStage - 1)).find((x) => x.thrustVac > 0);
    const early = brake / 2 / ((engines?.thrustVac ?? 0) / r.mass);
    const until = (r.timeToPeriapsis ?? 0) - early;
    const ready = push < LEAST_PUSH ? SLUGGISH * READY : READY;
    const stay: GuideGoalStep[] =
      // (The order comes early by what a strong engine still does after it. A burn that began late brings the path down onto the ground.)
      r.eccentricity < RING || (r.throttle > 0 && fresh.length === 0 && (brake < late(r.throttle) || (r.eccentricity < 1 && r.periapsisAltitudeAsl < LOW_PASS)))
        ? [step('Cut the engines.', 'throttleCut')]
        : left < brake
          ? [step(`To stop here takes ${kms(brake)}, and this ship has ${kms(left)} left: it flies past.`)]
          : s.nodes.length > 0
            ? planned
            : r.verticalSpeed < 0 && r.throttle === 0 && astray(r.periapsisAltitudeAsl, body)
              ? [step(astray(r.periapsisAltitudeAsl, body)!, 'toggleMap')]
              : r.throttle > 0
                ? [...fresh, step('Brake until this card tells you to cut the engines.')]
                : r.verticalSpeed < 0 && until > ready
                  ? [...(ride(until - ready) ?? []), step('At the lowest point of your path you brake, and this card says how.')]
                  : [...(ride(0) ?? []), ...turned('retrograde', 'Point backwards along your path'), r.verticalSpeed < 0 && until > 0 ? step('Wait: at the lowest point of the path the burn starts.') : brake > STRONG * late(1) ? brakes('Full power, until this card tells you to cut the engines.', 'throttleFull') : brakes('Open the throttle a little, until this card tells you to cut the engines.', 'throttleUp')];
    goals.unshift({ id: 'stay', title: `Stop at ${body.name}`, steps: stay });
  }

  const moon = Object.values(defs.bodies)
    .filter((b) => b.parent === v.bodyId)
    .sort((a, b) => b.mu - a.mu)[0];
  const at = moon ? s.bodies.find((b) => b.id === moon.id) : undefined;
  const here = s.bodies.find((b) => b.id === v.bodyId);
  if (moon && at && here) {
    const far = v3.dist(at.rRoot, here.rRoot);
    // (Whoever is to come home again also has to leave from there.)
    const need = transferDeltaV(body.mu, radius, far, v3.len(v.v)) + (canopies ? 2 : 1) * captureDeltaV(body.mu, radius, far, moon);
    const speeds = `The trip ${canopies ? 'there and back' : 'there'} needs ${kms(need)}; this ship has ${kms(left)} left.`;
    const pass = passes(moon.id);
    const there: GuideGoalStep[] =
      s.nodes.length > 0 && (pass !== null || left >= need)
        ? planned
        : pass !== null
          ? astray(pass.low, moon)
            ? [step(astray(pass.low, moon)!, 'toggleMap')]
            : [step(`You are on your way to ${moon.name}.`), ...(ride(pass.from - s.simUt) ?? [])]
          : left < need
            ? [step(`${speeds} Launch a ship that carries more.`)]
            : [step(speeds), step('Open the map, click your orbit to plan a burn there, and pull the prograde handle until the path reaches it.', 'toggleMap'), step('Then this card leads you there.')];
    goals.push({ id: 'moon', title: `Reach another world: ${moon.name}`, steps: there });
  }
  return starting ? goals.map((g) => ({ ...g, steps: [step('The next engine starts. Hands off until this line changes.')] })) : goals;
}

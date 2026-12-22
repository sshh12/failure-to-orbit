/**
 * What a pilot in orbit can do next, for the guide card: come home, meet another pilot, fly on to a moon. Every goal
 * is stated for the ship at hand and for what it does now: a step that is done is gone, and a key is shown only where it
 * does what the step says. Where the ship cannot do it the card says so and names one of the library that can.
 */
import type { ButtonAction } from '@/core/contracts/controls';
import type { BodyDef, DefLibrary, VehicleDef } from '@/core/contracts/defs';
import type { SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import { quat } from '@/core/math/quat';
import { clamp, DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { engineReady } from '@/pilot/generic/common';
import { ENTRY_SHARE } from '@/pilot/launchGuide';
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

/** From here on two ships are steered by their drift, m; before, by their orbits. */
const CLOSE = 5_000;
/** This long before two ships meet, s, time runs normally. */
const SOON = 600;
/** The orbits over which the map looks for the place where two paths meet. */
const IN_SIGHT = 3;
/** A ship that catches up within this many orbits is on its way: more speed makes the meeting too fast to stop at. */
const MANY = 16;
/** Planes closer than this need no burn, rad. */
const SAME_PLANE = 0.5 * DEG;
/** An orbit keeps this clear of the air, m. */
const LOWEST = 160_000;
/** A drift slower than this is a stop, m/s. */
const STOPPED = 0.5;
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
/**
 * A path into the air from far out that goes down to under this share of its height kills a crew whose capsule happens to
 * lie so that its lift points down; at the second it does not, whichever way it lies.
 */
const STEEP_SHARE = 0.5;
const GENTLE_SHARE = 0.54;
/** An orbit rounder than this is a ring. */
const RING = 0.25;
/** The ship is made ready for a burn or for the air this long before, s, and one whose thrusters are weak for it this much earlier. */
const READY = 300;
const SLUGGISH = 3;
/** Real seconds before an event under which time runs too fast for a hand, and over which it may run faster. */
const RUSH = 10;
const DULL = 120;

/** An action of the steps: a key that is pressed, the key that opens the throttle bit by bit, or the one that pushes forward with the thrusters. */
export type GoalAction = ButtonAction | 'throttleUp' | 'push';
type Step = (text: string, ...actions: GoalAction[]) => GuideGoalStep;

/**
 * How the ship moves by small steps. `push`: of its thrusters along the nose, m/s^2, and `dry` where those have nothing left.
 * `late`: the speed its engine still adds, opened that far, after the moment it should have been cut, m/s: the hand is late,
 * and the engine runs down (infinite without one).
 */
function handling(defs: DefLibrary, v: VesselSnapshot): { push: number; dry: boolean; late: (lever: number) => number } {
  let push = 0;
  let dry = false;
  const engines: { thrust: number; least: number; for: number }[] = [];
  for (const p of v.parts) {
    defs.parts[p.def]!.modules.forEach((m, i) => {
      const state = p.modules[i];
      if (m.type === 'rcs' && state?.type === 'rcs' && state.enabled) {
        const forward = m.thrusters.reduce((sum, t) => sum + t.thrust * Math.max(0, -quat.rotate(p.localRot, v3.new(...t.dir)).y), 0);
        const fed = v.parts.some((x) => x.craftId === p.craftId && x.stageGroup === p.stageGroup && (x.resources[m.resource] ?? 0) > 0);
        if (fed) push += forward;
        else dry ||= forward > 0;
      }
      if (m.type === 'engine' && state?.type === 'engine' && state.active && !state.flameout) engines.push({ thrust: m.thrustVac, least: m.throttleable ? m.minThrottle : 1, for: HAND + m.spoolDown });
    });
  }
  return { push: push / v.mass, dry, late: (lever) => (engines.length > 0 ? engines.reduce((sum, e) => sum + e.thrust * (e.least + (1 - e.least) * lever) * e.for, 0) / v.mass : Infinity) };
}

/** The way to a ship that is far off: into its plane, then along its orbit until the paths meet. `push`: of the own thrusters, m/s^2. */
function approach(s: SimSnapshot, v: VesselSnapshot, mu: number, push: number, step: Step): GuideGoalStep[] {
  const r = s.readouts;
  const t = r.target!;
  const id = t.ref.kind === 'vessel' ? t.ref.id : t.ref.kind === 'port' ? t.ref.vesselId : null;
  const it = s.vessels.find((x) => x.id === id);
  if (!it || it.bodyId !== v.bodyId || t.relativeInclination === null) return [step('It is at another world. Fly there first.')];
  const own = v3.normalize(v3.cross(v.r, v.v));
  const turn = (to: Vec3): number => Math.atan2(v3.dot(own, v3.cross(v.r, to)), v3.dot(v.r, to));
  if (t.relativeInclination > SAME_PLANE) {
    if (2 * v3.len(v.v) * Math.sin(t.relativeInclination / 2) > 0.5 * r.deltaVTotal) return [step(`Its orbit is tilted ${Math.round(t.relativeInclination / DEG)}° against yours, and this ship cannot turn that far. Launch again when your pad passes under its path.`)];
    // (The ship rises through the other plane on the far side of this line. A crossing just behind is still the one to burn at.)
    const down = turn(v3.cross(own, v3.normalize(v3.cross(it.r, it.v))));
    const sinks = down > -Math.PI / 4 && down < (3 * Math.PI) / 4;
    const at = sinks ? 'DN' : 'AN';
    return [step(`First into its plane: when you pass ${at} on the map, burn ${sinks ? 'normal' : 'anti-normal'} until the angle beside ${at} is near 0°, then cut.`, sinks ? 'sas:normal' : 'sas:antinormal', 'throttleFull', 'throttleCut')];
  }
  const nearest = Math.min(Infinity, ...t.closestApproaches.map((x) => x.distance));
  const meeting = t.closestApproaches.find((x) => x.distance < CLOSE);
  if (meeting) {
    if (meeting.ut - s.simUt > SOON) return [step('Your paths meet. Speed time up until this line changes.', 'warpUp')];
    return [s.warp.index > 0 ? step('Nearly there: slow time down to normal.', 'warpStop') : step('You are nearly there. Wait until this line changes.')];
  }
  const radius = v3.len(v.r);
  const axis = (x: VesselSnapshot): number => 1 / (2 / v3.len(x.r) - v3.dot(x.v, x.v) / mu);
  // (How far ahead it is along the orbit, and how much of that goes with every time round.)
  let gap = turn(it.r) * radius;
  const orbits = (): number => gap / (3 * Math.PI * (axis(it) - axis(v)));
  const sink = gap > 0 && r.periapsisAltitudeAsl > LOWEST + 5000;
  if (gap > 0 && !sink && orbits() < 0) gap -= 2 * Math.PI * radius;
  const left = orbits();
  if (left > IN_SIGHT && (left < MANY || (gap > 0 && !sink))) return [step(`You gain on it with every orbit, and about ${Math.round(left)} are left. Speed time up.`, 'warpUp')];
  // (Two paths meet only where they are equally high: a burn anywhere else moves the meeting and brings it no nearer.)
  const height = v3.len(it.r) - radius + r.altitudeAsl;
  const below = r.apoapsisAltitudeAsl < height - CLOSE / 2;
  if (below || r.periapsisAltitudeAsl > height + CLOSE / 2)
    return [
      ...(s.navball.mode === 'orbit' ? [] : [step('Press until the navball says Orbit.', 'toggleNavballMode')]),
      step(`Your path does not reach its height yet. Point ${below ? 'forward' : 'backwards'}, and wait until the nose is there.`, below ? 'sas:prograde' : 'sas:retrograde'),
      step(`Open the throttle a little, and cut when ${below ? 'Ap' : 'Pe'} on the map reads ${Math.round(height / 1000)} km.`, 'throttleUp', 'throttleCut'),
    ];
  if (Math.abs(r.altitudeAsl - height) > CLOSE / 2) return [step('Speed time up until you are as high as it is: this line changes there.', 'warpUp')];
  const way = sink ? 'retrograde' : 'prograde';
  // (The lowest point has come down as far as it may, or the ship is past the other one: never round with the engines running.)
  if (r.throttle > 0 && r.sasMode !== way) return [step('Cut the engines.', 'throttleCut')];
  const near = Math.abs(gap) / (3 * IN_SIGHT * 2 * Math.PI * Math.sqrt(radius ** 3 / mu)) < PATIENCE * push;
  return [
    ...(s.navball.mode === 'orbit' ? [] : [step('Press until the navball says Orbit.', 'toggleNavballMode')]),
    ...(r.rcsEnabled ? [] : [step('Switch the thrusters on: they turn the ship.', 'toggleRcs')]),
    step(sink ? 'It is ahead of you, and lower is faster. Point backwards, and wait until the nose is there.' : 'It is to come up from behind, and higher is slower. Point forward, and wait until the nose is there.', `sas:${way}`),
    near || left > 0 && left <= IN_SIGHT
      ? step(`Hold the key until Target on the map reads under ${CLOSE / 1000} km: the thrusters push gently.`, 'push')
      : step('Open the throttle a little, until this card tells you to cut the engines.', 'throttleUp', 'throttleCut'),
  ];
}

/** The next goals of the active ship, which is in orbit. `keyFor`: the label of the key of an action. */
export function nextGoals(defs: DefLibrary, s: SimSnapshot, keyFor: (action: GoalAction) => string | null): GuideGoal[] {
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
  const { push, dry, late } = handling(defs, v);
  const thrusters = r.rcsEnabled ? [] : [step('Switch the thrusters on: they turn the ship.', 'toggleRcs')];

  const orbitBall = s.navball.mode === 'target' ? [step('Press until the navball says Orbit.', 'toggleNavballMode')] : [];
  // (A burn is ordered when the nose is there and stays there: a heavy ship swings past, and it is a burn to somewhere else.)
  const aimed = (mode: 'maneuver' | 'retrograde'): boolean => r.sasEnabled && r.sasMode === mode && v3.len(v.w) < STEADY && (s.navball.markers[mode]?.y ?? -1) > Math.cos(AIMED);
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
  const top = Number.isFinite(r.apoapsisAltitudeAsl) ? ground + r.apoapsisAltitudeAsl : radius;
  const short = body.atmosphere !== null && r.deltaVTotal < descentDeltaV(body.mu, top, ground + r.periapsisAltitudeAsl, ground + body.atmosphere.simTop / 2);
  const fresh = engineReady(v) || !ahead.some((x) => x.thrustVac > 0 && x.deltaVVac > 0) ? [] : [step('The tank in use is empty: fire the next stage.', 'stage')];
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
  const backwards = [
    ...fresh,
    ...thrusters,
    // (With the ball on a target the hold goes by the drift to it.)
    ...orbitBall,
    step('Point backwards along your path, and wait until the nose is there.', 'sas:retrograde'),
  ];
  const back = away ? passes(away.id) : null;
  const air = body.atmosphere?.simTop ?? 0;
  const gentle = (b: BodyDef): string => `${Math.round((GENTLE_SHARE * (b.atmosphere?.simTop ?? 0)) / 5000) * 5} km`;
  /** From far out the path home already goes through the air. */
  const falls = !away && r.periapsisAltitude < ENTRY_SHARE * air;
  const home: GuideGoalStep[] = !canopies
    ? [step(`This ship has no parachutes: it stays up here.${other ? ` ${other} brings its crew home.` : ''}`)]
    : away
      ? s.nodes.length > 0
        ? planned
        : back !== null && back.low < away.radius // (The rest is put right on the way, where a short burst does it.)
          ? [step(`You are on your way to ${away.name}.`), ...(ride(back.from - s.simUt) ?? [])]
          : [step(`First back to ${away.name}: plan a burn on the map that brings the path down to ${gentle(away)} above it, no lower.`, 'toggleMap'), step('There this card leads you down.')]
      : falls
        ? r.periapsisAltitude < STEEP_SHARE * air && top > 2 * ground && left > 0
          ? s.nodes.length > 0
            ? planned
            : [step(`You come in too steeply: the fall would be too hard for the crew. Plan a small burn on the map that lifts the lowest point of the path to ${gentle(body)}.`, 'toggleMap')]
          : [step('Your path goes through the air, and the air slows you down.'), ...(ride((r.timeToPeriapsis ?? 0) - 3 * READY) ?? [step('Nearly there: this card leads you down.')])]
        : short
          ? push === 0
            ? [step('Nothing is left to slow this ship down with: it stays up here.')]
            : [...backwards, step('This ship has no engine left, but its thrusters will do. Wait for the highest point of the path (Ap on the map).'), step('There hold the key for some minutes, until this card leads you down.', 'push')]
          : [...backwards, top > 2 * ground
              ? brakes('Open the throttle a little, until this card tells you to cut the engines: this far out a short burst does it.', 'throttleUp')
              : brakes('Full power, until this card tells you to cut the engines.', 'throttleFull'), step('From there this card leads you down, one step at a time.')];

  const t = r.target;
  const meet: GuideGoalStep[] = [];
  const near = t !== null && t.relSpeed !== null;
  if (near && s.warp.index > 0 && t.range < CLOSE) meet.push(step('Slow time down to normal first.', 'warpStop'));
  if (push === 0 && dry) meet.push(step('The thrusters of this ship are empty: it cannot close in on another one. Let the other ship come to you.'));
  else if (push < LEAST_PUSH) meet.push(step(`This ship is hard to bring close to another one: its thrusters are too weak. Stay in this orbit and let a lighter ship come to you${other ? `, such as ${other}` : ''}.`));
  else if (!near) meet.push(step('Target another ship: in the list of pilots, or with a click on the map.', 'toggleRoster', 'toggleMap'), step('This card then says how to get there.'));
  else {
    const inUse = stages.slice(0, nextStage).findLast((x) => x.thrustVac > 0);
    const next = ahead[0];
    if (inUse && next && next.thrustVac > 0 && next.actionKinds.includes('decouple') && inUse.thrustVac / r.mass > TOO_STRONG)
      meet.push(step('The engine in use is too strong for this. Leave its stage behind, and press once more if you are asked.', 'stage'));
    else meet.push(...fresh);
    if (t.range > CLOSE) meet.push(...approach(s, v, body.mu, push, step));
    else {
      if (s.navball.mode !== 'target') meet.push(step('Press until the navball says Target: the ball and the holds then go by your drift against the other ship.', 'toggleNavballMode'));
      const speed = t.relSpeed!;
      // The speed to close in with: soon there, and stopped again by the same thrusters well before.
      const closing = clamp(Math.round(Math.min(t.range / 150, Math.sqrt((push * t.range) / 2))), 1, 10);
      const brakeAt = (0.75 * speed * speed) / push + 0.1 * t.range + 100;
      const aside = Math.sqrt(Math.max(0, speed * speed - t.rangeRate * t.rangeRate));
      // (A stop that was begun is brought to its end: the nose against the drift says that one was.)
      const stopping = s.navball.mode === 'target' && r.sasEnabled && r.sasMode === 'retrograde';
      const onCourse = speed <= STOPPED || (!stopping && t.rangeRate < 0 && aside < Math.max(ASTRAY * speed, 2 * STOPPED) && t.range > brakeAt && speed < closing + 2 && r.throttle === 0);
      if (!onCourse) {
        // (The engine is cut early by what it adds after the cut, and takes no drift that is smaller than its own least step.)
        const cut = Math.max(1, Math.round(late(LITTLE)));
        meet.push(...thrusters, step('Point against the drift, and wait until the nose is there.', 'sas:retrograde'), ...(speed > Math.max(2 * cut, PATIENCE * push) || r.throttle > 0 ? [step(`Open the throttle a little, and cut when the speed under the ball reads ${cut} m/s.`, 'throttleUp', 'throttleCut')] : []), step('Hold the key until it reads near zero: the thrusters push gently.', 'push'));
      } else if (speed > 0.7 * closing) meet.push(step('You are closing in. Hands off until this line changes.'));
      else meet.push(...thrusters, step('Point at the other ship, and wait until the nose is there.', 'sas:target'), step(`Hold the key until the speed reads ${closing} m/s: the thrusters push you there.`, 'push'));
    }
  }
  // (A step that ends with a cut is gone as soon as its burn is enough: the cut is not.)
  const cutKey = keyFor('throttleCut');
  if (r.throttle > 0 && !meet.some((x) => cutKey !== null && x.keys.includes(cutKey))) meet.unshift(step('Cut the engines.', 'throttleCut'));
  if (push >= LEAST_PUSH) meet.push(vehicle && has(defs, vehicle, 'dockingPort') ? step('Then dock: within 200 m a card comes up here and shows you how.') : step(`This ship has no docking port.${other ? ` To dock, fly ${other}.` : ''}`));
  const goals: GuideGoal[] = [
    { id: 'home', title: 'Come home', steps: home },
    { id: 'meet', title: 'Meet another pilot', steps: meet },
  ];

  const kms = (x: number): string => `${(x / 1000).toFixed(1)} km/s`;
  if (away && (r.eccentricity >= 1 || (r.throttle > 0 && r.sasMode === 'retrograde'))) {
    const lowest = ground + r.periapsisAltitudeAsl;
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
                  : [...(ride(0) ?? []), ...backwards, r.verticalSpeed < 0 && until > 0 ? step('Wait: at the lowest point of the path the burn starts.') : brake > STRONG * late(1) ? brakes('Full power, until this card tells you to cut the engines.', 'throttleFull') : brakes('Open the throttle a little, until this card tells you to cut the engines.', 'throttleUp')];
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
  return goals;
}

/**
 * What a pilot in orbit can do next, for the guide card: come home, meet another pilot, fly on to a moon. Every goal
 * is stated for the ship at hand; where the ship cannot do it the card says so and names one of the library that can.
 */
import type { ButtonAction } from '@/core/contracts/controls';
import type { DefLibrary, VehicleDef } from '@/core/contracts/defs';
import type { SimSnapshot } from '@/core/contracts/sim';
import { v3 } from '@/core/math/vec3';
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

/** Speed to gain in a low orbit of radius `r` to reach the distance `far`, m/s. */
export function transferDeltaV(mu: number, r: number, far: number): number {
  return Math.sqrt(mu * (2 / r - 2 / (r + far))) - Math.sqrt(mu / r);
}

/** The next goals of the active ship, which is in orbit. `keyFor`: the label of the key of an action. */
export function nextGoals(defs: DefLibrary, s: SimSnapshot, keyFor: (action: ButtonAction) => string | null): GuideGoal[] {
  const v = s.vessels.find((x) => x.id === s.activeVesselId);
  if (!v) return [];
  const step = (text: string, ...actions: ButtonAction[]): GuideGoalStep => ({ text, keys: actions.map(keyFor).filter((k): k is string => k !== null) });
  const vehicle = defs.vehicles[v.vehicleId];
  const second = secondShip(defs);
  const other = second && second.id !== v.vehicleId ? second.title : null;
  const ahead = s.staging.stages.slice(s.staging.nextStage);

  const home: GuideGoalStep[] = ahead.some((x) => x.actionKinds.includes('deployParachute'))
    ? [
        step('Thrusters on, and point backwards along your path.', 'toggleRcs', 'sas:retrograde'),
        step('Full power until the periapsis reads 50 km, then cut.', 'throttleFull', 'throttleCut'),
        step('Drop everything below the capsule before the air: fire stages until only the parachutes are left.', 'stage'),
        step('Stay on retrograde: the heat shield goes first.', 'sas:retrograde'),
        step('When the chute light turns green, fire the drogues, then the mains.', 'stage'),
      ]
    : [step(`This ship has no parachutes: it stays up here.${other ? ` ${other} brings its crew home.` : ''}`)];

  const meet: GuideGoalStep[] = [
    step('Target another ship: in the list of pilots, or with a click on the map.', 'toggleRoster', 'toggleMap'),
    step('Wait for the same plane, then match its height: burn prograde to rise, retrograde to sink.', 'sas:prograde', 'sas:retrograde'),
    step('Close by, point against your drift and burn until the relative speed is near zero.', 'sas:retrograde'),
    ...(vehicle && has(defs, vehicle, 'dockingPort') ? [step('Then dock: within 200 m a card comes up here and shows you how.')] : other ? [step(`This ship has no docking port. To dock, fly ${other}.`)] : []),
  ];
  const goals: GuideGoal[] = [
    { id: 'home', title: 'Come home', steps: home },
    { id: 'meet', title: 'Meet another pilot', steps: meet },
  ];

  const moon = Object.values(defs.bodies)
    .filter((b) => b.parent === v.bodyId)
    .sort((a, b) => b.mu - a.mu)[0];
  const at = moon ? s.bodies.find((b) => b.id === moon.id) : undefined;
  const here = s.bodies.find((b) => b.id === v.bodyId);
  if (moon && at && here) {
    const need = transferDeltaV(defs.bodies[v.bodyId]!.mu, v3.len(v.r), v3.dist(at.rRoot, here.rRoot));
    const left = s.readouts.deltaVTotal;
    const speeds = `The trip needs ${(need / 1000).toFixed(1)} km/s; this ship has ${(left / 1000).toFixed(1)} km/s left.`;
    goals.push({
      id: 'moon',
      title: `Reach another world: ${moon.name}`,
      steps:
        left < need
          ? [step(`${speeds} Refuel, or launch a ship that carries more.`)]
          : [
              step(speeds),
              step('Open the map, click your orbit to plan a burn there, and pull the prograde handle until the path reaches it.', 'toggleMap'),
              step('Hold the maneuver marker and burn when the countdown ends.', 'sas:maneuver', 'throttleFull'),
              step('Speed time up on the way.', 'warpUp'),
            ],
    });
  }
  return goals;
}

/**
 * A first-time player who does only what the guide card says reaches orbit, in every vehicle that lifts off from a pad: in
 * those the menu offers a newcomer first with any hand, in the others with a slow, a rough and a late one; the card finds
 * the way back after a mistake, and warns before the ones that end a flight.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { LaunchGuide } from '@/pilot/launchGuide';
import { fliesFromPad } from '@/universe/kinds';
import { fly } from '../fleet/flights';
import { weakestJoint } from '../fleet/ascent';
import { HANDS, Novice } from './novice';

const defs: DefLibrary = await loadDefs(fsDefSource('data/defs'));
const offeredFirst = Object.keys(defs.vehicles).filter((id) => {
  const menu = defs.sections[`visuals/vehicles/${id}`] as { difficulty?: string; firstOffer?: boolean } | undefined;
  return menu?.firstOffer === true || menu?.difficulty === 'beginner';
});

/** The flight that starts each vehicle on its pad. */
const scenarioOf = (vehicle: string): string => (defs.scenarios[`fleet-${vehicle}`] ? `fleet-${vehicle}` : Object.values(defs.scenarios).find((s) => s.vehicle === vehicle && s.start.kind === 'pad')!.id);
const guideFor = (vehicle: string): LaunchGuide => new LaunchGuide({ airLoadLimit: weakestJoint(defs, vehicle) });

describe('following the card', () => {
  beforeAll(() => expect(offeredFirst.length).toBeGreaterThan(0));

  const launched = Object.keys(defs.vehicles).filter((id) => fliesFromPad(defs.vehicles[id]!.kind));
  const flights = launched.flatMap((vehicle) =>
    (offeredFirst.includes(vehicle)
      ? ([['tidy', 1], ['slow', 1], ['slow', 2], ['rough', 1], ['rough', 2], ['late', 1]] as const)
      : ([['slow', 9], ['rough', 1], ['late', 12]] as const)
    ).map(([hand, seed]) => ({ vehicle, hand, seed })),
  );
  for (const { vehicle, hand, seed } of flights) {
    it.concurrent(`${vehicle} reaches an orbit that stays up, whole and without a warning, with a ${hand} hand (${seed})`, async () => {
      const novice = new Novice(guideFor(vehicle), { hand: HANDS[hand], seed });
      const rec = await fly(defs, scenarioOf(vehicle), novice, { maxSimTime: 1500 });
      expect(rec.result.reason, `last: ${novice.story.at(-1)?.title}`).toBe('done');
      expect(rec.damage).toEqual([]);
      expect(rec.final.readouts.periapsisAltitude).toBeGreaterThan(150_000);
      expect(novice.story.filter((x) => x.tone === 'warn')).toEqual([]);
      // Well inside what the joints take: a hand worse than these gets there too.
      expect(rec.maxQAlpha).toBeLessThan(0.6 * weakestJoint(defs, vehicle));
      expect(novice.maxG).toBeLessThan(5.5);
    }, 180_000);
  }

  it.concurrent('thrusters that push all the time do not hide an empty tank', async () => {
    const guide = guideFor('azimuth-pathfinder');
    const novice = new Novice({ update: (s) => guide.update({ ...s, readouts: { ...s.readouts, thrust: s.readouts.thrust + 200 } }) });
    const rec = await fly(defs, 'fleet-azimuth-pathfinder', novice, { maxSimTime: 1500 });
    expect(rec.result.reason, `last: ${novice.story.at(-1)?.title}`).toBe('done');
    expect(novice.story.filter((x) => x.step === 'burnout').length).toBeGreaterThan(0);
  }, 180_000);
});

describe('after a mistake', () => {
  it.concurrent('a player who cuts the engines and switches the SAS off on the way still gets there', async () => {
    let cut = false;
    const novice = new Novice(guideFor('azimuth-pathfinder'), {
      mistake: (_a, c, t) => {
        if (t <= 90 || cut) return undefined;
        cut = true;
        c.setSasEnabled(false);
        return { throttle: 0 };
      },
    });
    const rec = await fly(defs, 'fleet-azimuth-pathfinder', novice, { maxSimTime: 1500 });
    const steps = novice.story.filter((x) => x.t > 90).map((x) => x.step);
    expect(steps[0]).toBe('sas');
    expect(steps).toContain('throttle');
    expect(rec.result.reason).toBe('done');
  });

  it.concurrent('holding the nose over low in the air is warned of before anything breaks', async () => {
    let warnedAt: number | null = null;
    const novice = new Novice(guideFor('azimuth-pathfinder'), {
      mistake: (a, _c, t) => {
        if (a?.step === 'airload') warnedAt ??= t;
        return t > 45 ? { yaw: 1 } : undefined;
      },
    });
    const rec = await fly(defs, 'fleet-azimuth-pathfinder', novice, { maxSimTime: 200, until: (s) => s.events.some((e) => e.type === 'jointBroken') });
    expect(warnedAt).not.toBeNull();
    expect(rec.final.events.some((e) => e.type === 'jointBroken')).toBe(true);
    expect(rec.result.simTime).toBeGreaterThan(warnedAt! + 0.7);
  });
});

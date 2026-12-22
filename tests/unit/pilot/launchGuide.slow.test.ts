/**
 * A first-time player who does only what the guide card says reaches orbit, in every vehicle the menu offers a newcomer
 * first, with a tidy hand and with a slow or a rough one; the card finds the way back after a mistake, and warns before
 * the ones that end a flight.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { LaunchGuide } from '@/pilot/launchGuide';
import { fly } from '../fleet/flights';
import { weakestJoint } from '../fleet/ascent';
import { HANDS, Novice } from './novice';

const defs: DefLibrary = await loadDefs(fsDefSource('data/defs'));
const offeredFirst = Object.keys(defs.vehicles).filter((id) => {
  const menu = defs.sections[`visuals/vehicles/${id}`] as { difficulty?: string; firstOffer?: boolean } | undefined;
  return menu?.firstOffer === true || menu?.difficulty === 'beginner';
});

const guideFor = (vehicle: string): LaunchGuide => new LaunchGuide({ airLoadLimit: weakestJoint(defs, vehicle) });

describe('following the card', () => {
  beforeAll(() => expect(offeredFirst.length).toBeGreaterThan(0));

  for (const vehicle of offeredFirst) {
    for (const [hand, seed] of [['tidy', 1], ['slow', 1], ['slow', 2], ['rough', 1], ['rough', 2]] as const) {
      it.concurrent(`${vehicle} reaches an orbit that stays up, whole and without a warning, with a ${hand} hand (${seed})`, async () => {
        const novice = new Novice(guideFor(vehicle), { hand: HANDS[hand], seed });
        const rec = await fly(defs, `fleet-${vehicle}`, novice, { maxSimTime: 1500 });
        expect(rec.result.reason, `last: ${novice.story.at(-1)?.title}`).toBe('done');
        expect(rec.damage).toEqual([]);
        expect(rec.final.readouts.periapsisAltitude).toBeGreaterThan(150_000);
        expect(rec.final.readouts.thrust).toBe(0);
        expect(novice.story.filter((x) => x.tone === 'warn')).toEqual([]);
        // Well inside what the joints take: a hand worse than these gets there too.
        expect(rec.maxQAlpha).toBeLessThan(0.6 * weakestJoint(defs, vehicle));
        expect(novice.maxG).toBeLessThan(5.5);
      }, 180_000);
    }
  }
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

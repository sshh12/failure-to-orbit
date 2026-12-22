/**
 * A first-time player who does only what the guide card says reaches orbit, in the vehicle a newcomer is given and in
 * others that fly differently; the card finds the way back after a mistake, and warns before the ones that end a flight.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { LaunchGuide } from '@/pilot/launchGuide';
import { fly } from '../fleet/flights';
import { weakestJoint } from '../fleet/ascent';
import { Novice } from './novice';

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadDefs(fsDefSource('data/defs'));
});

const guideFor = (vehicle: string): LaunchGuide => new LaunchGuide({ airLoadLimit: weakestJoint(defs, vehicle) });

describe('following the card', () => {
  for (const vehicle of ['azimuth-pathfinder', 'solstice-kestrel', 'meridian-egret']) {
    it.concurrent(`${vehicle} reaches an orbit that stays up, whole`, async () => {
      const novice = new Novice(guideFor(vehicle));
      const rec = await fly(defs, `fleet-${vehicle}`, novice, { maxSimTime: 1500 });
      expect(rec.result.reason, `last: ${novice.story.at(-1)?.title}`).toBe('done');
      expect(rec.damage).toEqual([]);
      expect(rec.final.readouts.periapsisAltitude).toBeGreaterThan(150_000);
      expect(rec.final.readouts.thrust).toBe(0);
      // Well inside what the joints take, so a clumsier hand gets there too.
      expect(rec.maxQAlpha).toBeLessThan(0.5 * weakestJoint(defs, vehicle));
      expect(novice.story.some((x) => x.step === 'airload' || x.step === 'overspeed' || x.step === 'tooFlat')).toBe(false);
    });
  }
});

describe('after a mistake', () => {
  it.concurrent('a player who cuts the engines and switches the SAS off on the way still gets there', async () => {
    let cut = false;
    const novice = new Novice(guideFor('azimuth-pathfinder'), (_s, _a, c, t) => {
      if (t > 90 && !cut) {
        cut = true;
        c.setSasEnabled(false);
        return { throttle: 0 };
      }
      return undefined;
    });
    const rec = await fly(defs, 'fleet-azimuth-pathfinder', novice, { maxSimTime: 1500 });
    const steps = novice.story.filter((x) => x.t > 90).map((x) => x.step);
    expect(steps[0]).toBe('sas');
    expect(steps).toContain('throttle');
    expect(rec.result.reason).toBe('done');
  });

  it.concurrent('holding the nose over low in the air is warned of before anything breaks', async () => {
    let warnedAt: number | null = null;
    const novice = new Novice(guideFor('azimuth-pathfinder'), (_s, a, _c, t) => {
      if (a?.step === 'airload') warnedAt ??= t;
      return t > 45 ? { pitch: 0, yaw: 1 } : undefined;
    });
    const rec = await fly(defs, 'fleet-azimuth-pathfinder', novice, { maxSimTime: 200, until: (s) => s.events.some((e) => e.type === 'jointBroken') });
    expect(warnedAt).not.toBeNull();
    expect(rec.final.events.some((e) => e.type === 'jointBroken')).toBe(true);
    expect(rec.result.simTime).toBeGreaterThan(warnedAt! + 0.7);
  });
});

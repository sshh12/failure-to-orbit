/**
 * A CRAFT WHOSE LEGS GIVE WAY MEETS THE GROUND (request contact-docking-7; contact-docking builder 14). Until the cure a
 * collapsed leg carried nothing and nothing else of the lander was a contact until its descent stage met the ground: it
 * fell on under gravity alone, its gear up to 1.05 m in the ground, until that stage's impact destroyed it; and the gear,
 * flung off as a piece of its own, fell 2.4 to 3.3 m in before its hinges met the ground. Now what is left of a collapsed
 * leg is a rigid structural contact at the length its strut had when it collapsed (dynamics/contact.ts), judged at its first
 * contact by its pad's own crash tolerance (builder 18; builder 14 judged it by the structural 6 m/s, and a touchdown between
 * 4 and 6 m/s left the craft whole on its rigid crushed gear: tests/unit/docking/hardFall.test.ts).
 *
 * THE FLIGHTS (crushedGear.ts): the lander of the landing cases dropped upright at 2.5, 3.8, 5.2, 8, 13 and 27 m/s onto flat
 * ground and onto a 10 degree slope of the Moon, and set down at 3.5 m/s under Earth's gravity (its struts pushed past their
 * stroke: the other way a leg collapses); every piece it makes is flown with it.
 *
 * THE LAW, at every tick of every flight: NO PART OF ANY VESSEL OF IT STANDS DEEPER THAN `BOUND` BELOW THE TERRAIN (a part's
 * lowest point: its contact geometry as it stands, crushedGear.ts), and the flight ends with every vessel of it asleep on
 * the ground or destroyed - none falls on through.
 * `BOUND` = 0.25 m IS THE CONTACT'S OWN TOLERANCE, from two causes every probe of every craft has: (1) a probe is looked at
 * at the start of each of a tick's four sub-steps, so a probe falling at v may stand up to v x 1/480 s in the ground at the
 * end of a tick before its first touch is judged (5.6 cm at 27 m/s; 9.9 cm for the capsule falling back at 47.7 m/s after
 * the blast); (2) a probe that holds gives while it takes the blow - about v x 0.0475 s when it carries the craft alone (the
 * vessel-scaled stiffness, 4e6 N/m for 20 t, damping ratio 0.3) and v x 0.0176 s when four share it: 8.7 cm for the
 * crushed gear at 5.2 m/s, 19.6 cm for the capsule's side as the lander topples onto it on the slope.
 *
 * THE SOFT LANDINGS (the legs hold) ARE THE BUILD'S BEFORE THE CURE TO THE BIT: the digest of the lander's state hash at
 * every tick of 15 s, recorded by the export of 1a7b0afa (before the cure: its src/sim is 229a52c0's; library
 * 526b7085c323ca6a). The state hash is of the simulation projection: a change of a definition's looks does not move it.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { dropUpright, earthFlat, fly, moonSlope, type Flight } from './crushedGear';
import { eventKey, loadLibrary } from './helpers';

const BOUND = 0.25;
/** Long enough for every piece the blasts throw up to come down: the last remnant lands 65 s after the touchdown. */
const HARD_SECONDS = 150;
const SOFT_SECONDS = 15;

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadLibrary();
});

const SOFT_DIGESTS: Record<string, string> = {
  '0 deg 2.5 m/s': '5bd87daa1038dca5',
  '0 deg 3.8 m/s': '1d027fbb66af751f',
  '10 deg 2.5 m/s': '3e0805c74997eac5',
  '10 deg 3.8 m/s': '9f03416da9ddb708',
};

const table: string[] = [];

function lawHolds(f: Flight, label: string): void {
  table.push(`${label}: ${f.table}`);
  expect(f.deepest, `${label}: ${f.deepestAt}`).toBeGreaterThan(-BOUND);
  for (let k = 0; k < f.set.length; k++) {
    const w = f.set[k]!;
    const done = w.destroyed || w.parts.length === 0 || (w.hold === 'asleep' && f.asleepAt[k]! >= 0);
    expect(done, `${label}: ${k === 0 ? 'the lander' : `piece ${k}`} neither asleep on the ground nor destroyed (${w.parts.length} parts, hold ${w.hold})`).toBe(true);
  }
}

const gearEvents = (f: Flight, type: string, v = f.set[0]!): number[] => f.events.filter((x) => x.e.type === type && 'partId' in x.e && x.e.partId === eventKey(v, 'landing-legs')).map((x) => x.tick);

describe('a craft whose legs give way meets the ground', () => {
  for (const slope of [0, 10]) {
    for (const speed of [2.5, 3.8]) {
      const label = `${slope} deg ${speed} m/s`;
      it(`${label}: the legs hold, the lander sleeps on them, and every tick is the build's before the cure`, () => {
        const env = moonSlope(slope);
        const f = fly(env, dropUpright(defs, env, slope, 0.02, speed), SOFT_SECONDS, true);
        lawHolds(f, label);
        expect(gearEvents(f, 'jointBroken')).toEqual([]);
        expect(f.set).toHaveLength(1);
        expect(f.set[0]!.parts).toHaveLength(9);
        expect(f.set[0]!.hold).toBe('asleep');
        expect(f.digest, label).toBe(SOFT_DIGESTS[label]);
      });
    }
    for (const speed of [5.2, 8, 13, 27]) {
      const label = `${slope} deg ${speed} m/s`;
      it(`${label}: the legs collapse at the touchdown, the gear is destroyed, and the craft breaks by the crash rules - it never falls through`, () => {
        const env = moonSlope(slope);
        const f = fly(env, dropUpright(defs, env, slope, 0.02, speed), HARD_SECONDS, false);
        lawHolds(f, label);
        const v = f.set[0]!;
        // The legs that touch first give way at the touchdown (four on flat ground, the two uphill on the slope).
        const collapsed = gearEvents(f, 'jointBroken', v);
        expect(collapsed.length, label).toBe(slope === 0 ? 4 : 2);
        expect(collapsed.every((t) => t === f.touchdown), label).toBe(true);
        // What is left of a leg that gave way at its pad's first touch meets the ground at the same speed, over the pad's own
        // tolerance (4 m/s): the gear is destroyed in the touchdown tick and the hull meets the ground next (builder 18: until
        // then it was judged by the structural 6 m/s, and at 5.2 m/s the craft rested whole on its rigid crushed gear).
        expect(gearEvents(f, 'partDestroyed', v), label).toEqual([f.touchdown]);
      });
    }
  }

  it("earth, 3.5 m/s: the struts are pushed past their stroke, collapse at that length, and the craft settles on them", () => {
    const env = earthFlat();
    const f = fly(env, dropUpright(defs, env, 0, 0.02, 3.5), HARD_SECONDS, false);
    lawHolds(f, 'earth 0 deg 3.5 m/s');
    const v = f.set[0]!;
    const collapsed = gearEvents(f, 'jointBroken', v);
    expect(collapsed).toHaveLength(4);
    expect(collapsed[0]!).toBeGreaterThan(f.touchdown);
    expect(gearEvents(f, 'partDestroyed', v)).toEqual([]);
    expect(v.parts).toHaveLength(9);
    expect(v.hold).toBe('asleep');
    const legs = v.parts.find((p) => p.instanceId === 'landing-legs')!.modules[0]!;
    if (legs.type !== 'legs') throw new Error('no legs');
    // Each kept at the length it gave way at: past the stroke (0.6 m) by the over-stroke (0.08 m), within one sub-step.
    for (const c of legs.compression) {
      expect(c).toBeGreaterThan(0.68);
      expect(c).toBeLessThan(0.69);
    }
    console.log(`THE TABLE (what breaks and when, ticks from the touchdown):\n${table.join('\n')}`);
  });
});

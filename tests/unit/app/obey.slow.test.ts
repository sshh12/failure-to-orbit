/**
 * No order on the screen and no single key ruins a climb: what the card says is done with the keys it shows, by a hand that
 * is slow, late or presses twice, from the state in which it is said; and the keys that would end a flight ask first.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { GUIDE_PREFS_KEY } from '@/app/assist';
import { HANDS } from '../pilot/novice';
import { crewed, defs, expectDown, inOrbit, launched, over, pad, vehicles } from './flights';
import { memory, Page } from './page';

describe('a single key', () => {
  const stage = (p: Page): number => p.snapshot.staging.nextStage;

  it('an abort in the climb acts at once', async () => {
    const page = await pad('solstice-kestrel');
    page.liftOff(12);
    page.frame(['abort']);
    page.run(0.5);
    expect(page.ship!.parts.some((p) => p.modules.some((m) => m.type === 'les' && m.fired))).toBe(true);
    expect(page.assist.card).toMatchObject({ tone: 'wait', title: 'Getting the crew away', key: null });
  });

  it('an abort in orbit is asked about first, whether the guide is there or not', async () => {
    for (const storage of [memory(), memory({ [GUIDE_PREFS_KEY]: 'hidden' })]) {
      const page = await Page.open(defs, 'fleet-kestrel-entry', { storage });
      page.run(1);
      const left = page.snapshot.readouts.deltaVTotal;
      page.frame(['abort']);
      page.run(1);
      expect(page.snapshot.readouts.deltaVTotal).toBeCloseTo(left, 0);
      expect(page.notes.at(-1)).toMatch(/leaves you only the capsule.*Press Backspace once more/);
      page.frame(['abort']);
      page.run(1);
      expect(page.snapshot.readouts.deltaVTotal).toBe(0);
    }
  });

  it('an abort in orbit of a ship without a capsule is told as what it is: the stage in use goes out, and the engine above it is still good', async () => {
    const page = await launched('solstice-pelican');
    const left = page.snapshot.readouts.deltaVTotal;
    page.frame(['abort']);
    page.run(1);
    expect(page.notes.at(-1)).toMatch(/engines of this stage off for good.*once more/);
    page.frame(['abort']);
    page.run(1);
    const now = page.snapshot.readouts.deltaVTotal;
    expect(now).toBeLessThan(left - 100);
    expect(now).toBeGreaterThan(left / 2);
  }, 60_000);

  it('an abort takes nothing from a cruiser in orbit, which has nothing to abort', async () => {
    const page = await Page.open(defs, 'fleet-albatross-departure');
    page.run(1);
    page.frame(['abort']);
    page.run(1);
    expect(page.notes.some((n) => /once more/.test(n))).toBe(false);
    page.frame(['throttleFull']);
    page.run(20);
    expect(page.snapshot.readouts.gLoad).toBeGreaterThan(0.05);
  });

  it('the parachutes stay where they are while there is no air to open them in', async () => {
    const page = await Page.open(defs, 'fleet-kestrel-entry');
    page.run(1);
    while (!page.snapshot.staging.stages[stage(page)]!.actionKinds.includes('deployParachute')) {
      page.frame(['stage']);
      page.run(1.5);
    }
    const drogues = stage(page);
    page.frame(['stage']);
    page.run(1);
    expect(stage(page)).toBe(drogues);
    expect(page.notes.at(-1)).toMatch(/no air/);
  });

  it('the engines keep running a moment after lift-off, where the ship would fall back before a hand could light them again', async () => {
    const page = await Page.open(defs, 'fleet-solstice-pelican');
    page.liftOff(6);
    page.frame(['throttleCut']);
    page.run(1);
    expect(page.snapshot.readouts.throttle).toBe(1);
    expect(page.notes.at(-1)).toMatch(/fall back/);
    page.frame(['throttleCut']);
    page.run(1);
    expect(page.snapshot.readouts.throttle).toBe(0);
  });

  it('a hold that would turn the nose out of the airflow does nothing while the air is thick, however often it is pressed', async () => {
    const page = await pad('meridian-egret');
    for (const at of [40, 100]) {
      page.follow(at - page.t);
      for (const mode of ['retrograde', 'normal', 'radialOut'] as const) {
        for (let press = 0; press < 3; press++) {
          page.frame([`sas:${mode}`]);
          page.run(1);
        }
        expect(page.notes.at(-1)).toMatch(/would break/);
        expect(page.snapshot.readouts.sasMode).not.toBe(mode);
        expect(Math.abs(page.snapshot.readouts.angleOfAttack)).toBeLessThan(0.1);
      }
    }
    expect(page.damage).toEqual([]);
    page.follow(900, { stop: (p) => over(p) || inOrbit(p) });
    expect(page.assist.card?.title).toBe('You are in orbit');
    page.frame(['sas:retrograde']);
    page.run(1);
    expect(page.snapshot.readouts.sasMode).toBe('retrograde');
  }, 60_000);

  it('a hold that would swing the nose off the way to orbit is asked about, and the card stops it where it is meant', async () => {
    for (const mode of ['radialIn', 'normal'] as const) {
      const page = await pad('solstice-pelican');
      page.follow(150);
      const before = page.snapshot.readouts.sasMode;
      page.frame([`sas:${mode}`]);
      page.run(1);
      expect(page.snapshot.readouts.sasMode).toBe(before);
      expect(page.notes.at(-1)).toMatch(/way to orbit/);
      page.frame([`sas:${mode}`]);
      page.run(1);
      expect(page.snapshot.readouts.sasMode).toBe(mode);
      expect(page.assist.card).toMatchObject({ tone: 'warn', title: 'The nose turns away' });
      page.follow(1500, { hand: HANDS.late, stop: (p) => over(p) || inOrbit(p) });
      expect(page.assist.card?.title).toBe('You are in orbit');
      expect(page.damage).toEqual([]);
    }
  }, 180_000);

  it('the navball key leaves the nose in the airflow while the air is thick', async () => {
    const page = await Page.open(defs, 'fleet-azimuth-pathfinder');
    page.liftOff(40);
    page.frame(['sas:prograde']);
    page.run(10);
    page.frame(['toggleNavballMode']);
    page.run(10);
    expect(page.snapshot.navball.mode).toBe('surface');
    expect(page.notes.at(-1)).toMatch(/airflow/);
    expect(page.damage).toEqual([]);
    expect(Math.abs(page.snapshot.readouts.angleOfAttack)).toBeLessThan(0.02);
  });
});

it('the flight goes on when nothing of the ship is left', async () => {
  const page = await pad('solstice-pelican');
  page.follow(15);
  page.session.commands.setSasMode('retrograde');
  page.run(120);
  expect(page.loss.loss).not.toBeNull();
}, 60_000);

describe('the card after an abort', () => {
  beforeAll(() => expect(crewed.length).toBeGreaterThan(0));
  for (const vehicle of crewed)
    for (const [at, hand] of [[0.5, 'slow'], [12, 'late'], [60, 'slow'], [150, 'rough']] as const)
      it(`${vehicle}, ${at} s after hand-over: it brings the crew down under the parachutes with a ${hand} hand`, async () => {
        const page = await pad(vehicle);
        page.follow(at);
        page.frame(['abort']);
        const from = page.story.length;
        page.follow(1500, { hand: HANDS[hand], stop: over });
        expectDown(page);
        expect(page.story.slice(from).map((x) => x.card.title)).toEqual(expect.arrayContaining(['Open the small parachutes', 'Open the big parachutes']));
      }, 180_000);

  for (const vehicle of crewed)
    for (const at of [200, 270, 340, 410])
      it(`${vehicle}, ${at} s after hand-over: where the capsule alone would fall too hard the engines slow the ship first, and the crew lives`, async () => {
        const page = await pad(vehicle);
        page.follow(at);
        page.frame(['abort']);
        page.run(0.2);
        if (at > 300) {
          expect(page.notes.at(-1)).toMatch(/too hard for the crew/);
          expect(page.assist.card?.heading).toBe('Autopilot flies');
        }
        page.follow(1800, { stop: over });
        expectDown(page);
        expect(page.maxG).toBeLessThan(13);
      }, 180_000);

  for (const vehicle of crewed)
    for (const at of [200, 270, 340, 410])
      it(`${vehicle}, ${at} s after hand-over, with the autopilot at the controls: a key hit twice in a fright does the crew no harm either`, async () => {
        const page = await pad(vehicle);
        page.run(1);
        page.frame(['ui:autopilot']);
        page.run(at - page.t);
        page.maxG = 0;
        page.frame(['abort']);
        page.run(0.4);
        page.frame(['abort']);
        page.run(0.2);
        if (at > 300) expect(page.assist.card).toMatchObject({ heading: 'Autopilot flies', title: 'Bringing the crew down' });
        page.follow(1800, { stop: over });
        expectDown(page);
        expect(page.maxG).toBeLessThan(13);
      }, 180_000);

  it('once more when the player has read what it means, the abort is done at once', async () => {
    const page = await pad('solstice-kestrel');
    page.run(1);
    page.frame(['ui:autopilot']);
    page.run(340);
    const left = page.snapshot.readouts.deltaVTotal;
    page.frame(['abort']);
    page.run(4);
    expect(page.notes.at(-1)).toMatch(/too hard for the crew.*Press Backspace once more/);
    expect(page.snapshot.readouts.deltaVTotal).toBeGreaterThan(left / 2);
    page.frame(['abort']);
    page.run(1);
    expect(page.snapshot.readouts.deltaVTotal).toBe(0);
  }, 60_000);

  it('a ship whose engines were switched off with fuel aboard is not told that its tank is empty', async () => {
    const page = await pad('solstice-pelican');
    page.follow(60);
    page.frame(['abort']);
    page.run(4);
    // (The stage above is still good, and thick air is no place to drop the one below.)
    expect(page.assist.card).toMatchObject({ title: 'The engines are off for good: not yet', key: null });
    page.follow(60, { stop: (p) => p.assist.card?.key != null });
    expect(page.assist.card).toMatchObject({ title: 'The engines are off for good', again: true });
    expect(page.damage).toEqual([]);
  }, 60_000);
});

describe('the card on the way up', () => {
  for (const { id } of vehicles)
    it(`${id} reaches orbit whole when every key is pressed twice`, async () => {
      const page = await launched(id, { twice: true });
      expect(page.snapshot.readouts.periapsisAltitude).toBeGreaterThan(150_000);
    }, 180_000);

  it('engines that were cut time and again come back, and no full tank is called empty', async () => {
    const page = await pad('azimuth-pathfinder');
    page.follow(60);
    for (let i = 0; i < 4; i++) {
      page.frame(['throttleCut']);
      page.run(2);
      page.frame(['throttleFull']);
      page.run(4);
    }
    expect(page.assist.card?.title).not.toMatch(/empty/i);
    page.follow(1500, { stop: (p) => over(p) || inOrbit(p) });
    expect(page.assist.card?.title).toBe('You are in orbit');
  }, 120_000);

  for (const [id, height, falls] of [
    ['azimuth-pathfinder', 8000, 20],
    ['meridian-lunar', 5000, 10],
  ] as const)
    it(`${id}: a climb straight up whose engines were off until it fell tail first is led to orbit, with one tilt that looks like one`, async () => {
      const page = await pad(id);
      page.liftOff(1);
      page.until((p) => p.snapshot.readouts.altitudeAsl > height, 300);
      page.frame(['throttleCut']);
      page.until((p) => p.snapshot.readouts.verticalSpeed < 0, 100);
      page.run(falls);
      expect(page.snapshot.readouts.angleOfAttack).toBeGreaterThan(Math.PI / 2);
      const from = page.story.length;
      page.follow(1500, { stop: (p) => over(p) || inOrbit(p) });
      expect(page.assist.card?.title).toBe('You are in orbit');
      expect(page.damage).toEqual([]);
      const said = page.story.slice(from).map((x) => x.card.title);
      expect(Math.max(...said.flatMap((title) => (/^Tilt (\d+)° east$/.exec(title) ?? []).slice(1).map(Number)))).toBeLessThan(45);
      expect(said.filter((title) => title === 'Follow the path').length).toBeLessThan(2);
    }, 180_000);

  for (const [id, falls] of [
    ['solstice-kestrel', 3],
    ['meridian-lunar', 10],
  ] as const)
    it(`${id}: a crew whose engines were cut by mistake low in the climb, and lit again in the fall, still comes to orbit`, async () => {
      const page = await pad(id);
      page.follow(300, { stop: (p) => p.snapshot.readouts.altitudeAsl > 3000 });
      page.frame(['throttleCut']);
      page.until((p) => p.snapshot.readouts.verticalSpeed < 0, 100);
      page.run(falls);
      page.follow(1500, { stop: (p) => over(p) || inOrbit(p) });
      expect(page.assist.card?.title).toBe('You are in orbit');
      expect(page.damage).toEqual([]);
    }, 180_000);

  it('engines too weak to stop the fall are not waited for: the capsule goes while its parachutes can still open', async () => {
    const page = await pad('meridian-lunar');
    page.liftOff(1);
    page.until((p) => p.snapshot.readouts.altitudeAsl > 12_000, 300);
    page.frame(['throttleCut']);
    // Hardly anything is left in the first stage, and the engine above it pushes less than its weight.
    const { id, parts } = page.ship!;
    const first = parts.find((p) => p.modules.some((m) => m.type === 'engine' && m.active))!.stageGroup;
    for (const p of parts.filter((x) => x.stageGroup === first)) for (const [name, kg] of Object.entries(p.resources)) page.session.debug.setResource(id, p.instanceId, name, 0.04 * kg);
    page.until((p) => p.snapshot.readouts.verticalSpeed < 0 && p.snapshot.readouts.dynamicPressure > 1500, 400);
    page.follow(900, { stop: over });
    expect(page.ship?.situation).toBe('splashed');
    expect(page.snapshot.mission.crewAlive).toBe(true);
  }, 180_000);
});

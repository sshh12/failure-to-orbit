/**
 * What the page does for the pilot in the seat: the SAS on at hand-over, the guide's card in the player's own keys, a
 * full tank not dropped by one stray press, the autopilot's button, and what is offered in orbit.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { breaks, GUIDE_PREFS_KEY, ruins, wastedTank } from '@/app/assist';
import { captureDeltaV, nextGoals, secondShip, transferDeltaV, type GoalAction } from '@/app/goals';
import type { DefLibrary } from '@/core/contracts/defs';
import { TICKS_PER_SECOND, type ShipRecord } from '@/core/contracts/net';
import type { Patch, SimSnapshot } from '@/core/contracts/sim';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { calledIn, cardForThumbs } from '@/app/thumbWords';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { joinScheme } from '@/input/schemes';
import { LaunchGuide } from '@/pilot/launchGuide';
import { planeOver } from '@/pilot/launchPlane';
import { KEYS } from '../../support/headlessThumbs';
import { memory, Page, shipKeys } from './page';

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadDefs(fsDefSource('data/defs'));
});

describe('hand-over on the pad', () => {
  for (const vehicle of ['azimuth-pathfinder', 'solstice-kestrel', 'solstice-atoll', 'solstice-pelican', 'meridian-albatross', 'meridian-egret', 'meridian-pelican-heavy']) {
    it(`${vehicle} stands with its SAS on, holding still`, async () => {
      const page = await Page.open(defs, `fleet-${vehicle}`);
      expect(page.snapshot.readouts.sasEnabled).toBe(false);
      page.run(1);
      expect(page.snapshot.readouts).toMatchObject({ sasEnabled: true, sasMode: 'stability' });
      expect(page.assist.card).toMatchObject({ title: 'Open the throttle' });
    });
  }

  it('the stick is gentle for whoever follows the guide, and is left alone for whoever put it away', async () => {
    const guided = await Page.open(defs, 'fleet-azimuth-pathfinder');
    guided.run(1);
    expect(guided.snapshot.readouts.fineControl).toBe(true);
    const alone = await Page.open(defs, 'fleet-azimuth-pathfinder', { storage: memory({ [GUIDE_PREFS_KEY]: 'hidden' }) });
    alone.run(1);
    expect(alone.snapshot.readouts).toMatchObject({ sasEnabled: true, fineControl: false });
  });

  it('a player who switches it off has it off', async () => {
    const page = await Page.open(defs, 'fleet-azimuth-pathfinder');
    page.run(1);
    page.frame(['toggleSas']);
    page.run(3);
    expect(page.snapshot.readouts.sasEnabled).toBe(false);
  });
});

describe('the guide card', () => {
  it('names what the player has in the hands, and moves on when the ship has done it', async () => {
    const keys = shipKeys(defs);
    const page = await Page.open(defs, 'fleet-azimuth-pathfinder', { names: { ...keys, key: (action) => (action === 'throttleFull' ? 'Thr top' : keys.key(action)) } });
    page.run(1);
    expect(page.assist.card).toMatchObject({ tone: 'do', key: { verb: 'Press', caps: ['Thr top'] } });
    page.frame(['throttleFull']);
    page.run(0.5);
    expect(page.assist.card).toMatchObject({ key: { verb: 'Press', caps: ['Space'] } });
  });

  it('hidden once it stays hidden on the next visit, and the key brings it back', async () => {
    const storage = memory();
    const first = await Page.open(defs, 'fleet-azimuth-pathfinder', { storage });
    first.run(1);
    expect(first.assist.card).not.toBeNull();
    first.frame(['ui:guide']);
    first.run(0.2);
    expect(first.assist.card).toBeNull();
    expect(storage.kept[GUIDE_PREFS_KEY]).toBeDefined();

    const next = await Page.open(defs, 'fleet-azimuth-pathfinder', { storage });
    next.run(1);
    expect(next.assist.card).toBeNull();
    next.frame(['ui:guide']);
    next.run(0.2);
    expect(next.assist.card).not.toBeNull();
  });

  it('is not there in the menu', async () => {
    const page = await Page.open(defs, 'fleet-azimuth-pathfinder');
    page.run(1);
    page.frame([], {}, false);
    expect(page.assist.card).toBeNull();
    expect(page.assist.autopilot).toBeNull();
  });

  it('holds back one press that would drop a full tank, and takes the second', async () => {
    const page = await Page.open(defs, 'fleet-azimuth-pathfinder');
    page.liftOff(15);
    expect(page.snapshot.staging.nextStage).toBe(1);
    page.frame(['stage']);
    page.run(1);
    expect(page.snapshot.staging.nextStage).toBe(1);
    expect(page.notes.at(-1)).toMatch(/still \d+ % full/);
    page.frame(['stage']);
    page.run(0.5);
    expect(page.snapshot.staging.nextStage).toBe(2);
  });

  it('tells a player with no fuel left so, whether the thrusters fire or not, and offers the launch again', async () => {
    const page = await Page.open(defs, 'fleet-azimuth-pathfinder');
    page.liftOff(30);
    expect(page.assist.card?.again).toBeFalsy();
    const { snapshot: s } = page;
    const dry = (after: number, thrust: number): SimSnapshot => ({
      ...s,
      simUt: s.simUt + after,
      readouts: { ...s.readouts, thrust },
      staging: { ...s.staging, nextStage: s.staging.stages.length, stages: s.staging.stages.map((x) => ({ ...x, deltaVVac: 0, propellantFraction: 0 })) },
      vessels: s.vessels.map((v) => ({ ...v, parts: v.parts.map((p) => ({ ...p, modules: p.modules.map((m) => (m.type === 'engine' ? { ...m, thrust: 0, flameout: m.active } : m)) })) })),
    });
    page.assist.update(dry(0, 0), 1, true);
    for (const [after, thrust] of [[60, 0], [61, 200], [62, 0]] as const) {
      page.assist.update(dry(after, thrust), 1, true);
      expect(page.assist.card).toMatchObject({ title: 'Out of fuel', tone: 'warn', again: true, key: null });
    }
  });

  it('tells a player whose ship came apart so, with the cause, and offers the launch again while the wreck still falls', async () => {
    const page = await Page.open(defs, 'fleet-azimuth-pathfinder');
    page.liftOff(40);
    for (let i = 0; i < 60 * 30 && !page.assist.card?.again; i++) page.frame([], { yaw: 1 });
    expect(page.snapshot.mission.failed).toBe(false);
    expect(page.assist.card).toMatchObject({ tone: 'warn', again: true, text: expect.stringMatching(/^Broke up: aerodynamic load.*cannot reach orbit\.$/), key: null });
    expect(page.assist.autopilot).toBeNull();
  });

  it('warns a player whose rocket flies sideways through thick air, and has one that falls straight back on its engines left as it is', async () => {
    const page = await Page.open(defs, 'fleet-azimuth-pathfinder');
    page.liftOff(40);
    page.frame(['sas:prograde']);
    const { id, bodyId, r, v, q } = page.ship!;
    const wind = v3.cross(page.snapshot.bodies.find((b) => b.id === bodyId)!.spinRoot, r);
    const nose = quat.rotate(q, v3.unitY());
    const speed = v3.len(v3.sub(v, wind));
    const flies = (way: Vec3): string | undefined => {
      page.session.debug.setVesselState(id, bodyId, r, v3.add(wind, v3.scale(way, speed)));
      page.run(0.2);
      return page.assist.card?.title;
    };
    expect(flies(v3.neg(nose))).toBe('Hold the attitude');
    expect(new LaunchGuide().update(page.snapshot)?.title, 'a page that is opened again in the fall').toBe('Hold the attitude');
    expect(page.damage).toEqual([]);
    expect(flies(v3.normalize(v3.anyOrthogonal(nose)))).toBe('Nose into the airflow');
  });

  it('a page that is opened again in the air goes on with the climb of a ship that climbs, and with the way home of one that comes home', async () => {
    const page = await Page.open(defs, 'fleet-solstice-kestrel');
    page.liftOff(40);
    const { id, bodyId, r, v, q } = page.ship!;
    const wind = v3.cross(page.snapshot.bodies.find((b) => b.id === bodyId)!.spinRoot, r);
    const nose = quat.rotate(q, v3.unitY());
    const opened = (at: Vec3, velocity: Vec3): string | undefined => {
      page.session.debug.setVesselState(id, bodyId, at, velocity);
      page.run(0.2);
      return new LaunchGuide({ air: { [bodyId]: defs.bodies[bodyId]!.atmosphere!.simTop } }).update(page.snapshot)?.title;
    };
    page.frame(['throttleCut']);
    page.until((p) => p.snapshot.readouts.thrust === 0, 5);
    expect(opened(r, v3.addScaled(wind, nose, -v3.len(v3.sub(v, wind)))), 'falls back on a first stage that is off').toBe('Open the throttle');

    const high = v3.scale(v3.normalize(v3.anyOrthogonal(nose)), v3.len(r) + 200_000);
    const sinking = v3.scale(high, -3 / v3.len(high));
    opened(high, v3.addScaled(sinking, nose, 6000));
    page.frame(['throttleFull']);
    page.session.commands.stage();
    page.until((p) => p.snapshot.readouts.thrust === 0, 5);
    const between = opened(high, v3.addScaled(sinking, nose, 6000));
    expect(['Cut the engines', 'Drop all but the capsule'], 'sinks a little between two stages').not.toContain(between);
    page.session.commands.stage();
    // (An engine: the thrusters that hold the nose while the stages part push too.)
    page.until((p) => p.ship!.parts.some((part) => part.modules.some((m) => m.type === 'engine' && m.thrust > 0)), 20);
    const inAir = v3.scale(high, (v3.len(r) + 50_000) / v3.len(high));
    expect(opened(inAir, v3.addScaled(v3.scale(inAir, 1200 / v3.len(inAir)), nose, -1500)), 'climbs, swung round by its staging').not.toBe('Cut the engines');
    expect(opened(high, v3.addScaled(sinking, nose, 6000)), 'sinks a little while it gains speed').not.toBe('Cut the engines');
    expect(opened(high, v3.addScaled(sinking, nose, -7700)), 'slows down out of its orbit').toBe('Cut the engines');
    page.frame(['throttleCut', 'sas:retrograde']);
    page.until((p) => p.snapshot.readouts.thrust === 0, 5);
    expect(opened(high, v3.addScaled(v3.neg(sinking), nose, -7700)), 'has slowed down and still rises a little').toBe('Drop all but the capsule');
  });

  it('leaves the engines off while the air still tears at a rocket that is too fast, and has them on again when it does not', async () => {
    const page = await Page.open(defs, 'fleet-azimuth-pathfinder');
    page.liftOff(40);
    const { id, bodyId, r, v, q } = page.ship!;
    const wind = v3.cross(page.snapshot.bodies.find((b) => b.id === bodyId)!.spinRoot, r);
    const speed = v3.len(v3.sub(v, wind)) * Math.sqrt(52_000 / page.snapshot.readouts.dynamicPressure);
    page.session.debug.setVesselState(id, bodyId, r, v3.addScaled(wind, quat.rotate(q, v3.unitY()), speed));
    page.run(0.2);
    expect(page.assist.card?.title).toBe('Too fast, too low');
    page.frame(['throttleCut']);
    page.until((p) => p.snapshot.readouts.thrust === 0, 5);
    page.run(0.2);
    expect(page.assist.card).toMatchObject({ title: 'Too fast, too low', key: null });
    page.until((p) => p.snapshot.readouts.dynamicPressure < 30_000, 60);
    page.run(0.5);
    expect(page.assist.card?.title).toBe('Open the throttle');
  });

  it('holds a turn back that the air would break the rocket in, and in a fall, where waiting does not help, asks first', async () => {
    const { snapshot: s } = await Page.open(defs, 'fleet-azimuth-pathfinder');
    const LIMIT = 3000;
    const flies = (nose: 'ahead' | 'behind', dynamicPressure: number, verticalSpeed: number, pressure = 0): SimSnapshot => {
      const flow = v3.new(0, nose === 'ahead' ? 1 : -1, 0);
      return {
        ...s,
        readouts: { ...s.readouts, throttle: 1, dynamicPressure, verticalSpeed, angleOfAttack: nose === 'ahead' ? 0 : Math.PI },
        navball: { ...s.navball, markers: { ...s.navball.markers, prograde: flow, retrograde: v3.neg(flow) } },
        vessels: s.vessels.map((v) => ({ ...v, situation: 'flying' as const, aero: { ...v.aero, pressure } })),
      };
    };
    expect(breaks('sas:retrograde', flies('ahead', 1500, 400), LIMIT)).toBeNull();
    expect(breaks('sas:retrograde', flies('ahead', 2500, 400), LIMIT)).toMatch(/too thick to turn/);
    expect(breaks('sas:prograde', flies('ahead', 2500, 400), LIMIT)).toBeNull();
    // Hardly any wind yet: low down the engines soon make one, and so high up that nothing comes of it they do not.
    expect(breaks('sas:retrograde', flies('ahead', 3, 5, 60_000), LIMIT)).toMatch(/too thick to turn/);
    expect(breaks('sas:retrograde', flies('ahead', 3, 5, 1200), LIMIT)).toBeNull();
    const asked = (mode: 'prograde' | 'retrograde', x: SimSnapshot): string | null => {
      expect(breaks(`sas:${mode}`, x, LIMIT)).toBeNull();
      return ruins(`sas:${mode}`, x, { climbs: false, abortTakes: null, keepsTanks: false, gravity: 9.8, airLoad: LIMIT });
    };
    expect(asked('retrograde', flies('ahead', 1500, -400))).toMatch(/can break/);
    expect(asked('prograde', flies('behind', 2500, -400))).toMatch(/can break/);
    expect(asked('prograde', flies('ahead', 2500, -400))).toBeNull();
  });

  it('asks before the upper stage goes as it asks before the first one', async () => {
    const page = await Page.open(defs, 'fleet-solstice-kestrel');
    const { snapshot: s } = page;
    // Above the shell: the next press parts the ship from the stage that burns, and shuts nothing down.
    const nextStage = s.staging.stages.findIndex((x, i) => i > 1 && x.thrustVac > 0);
    const burning = (left: number): SimSnapshot => ({ ...s, staging: { ...s.staging, nextStage, stages: s.staging.stages.map((x, i) => (i < nextStage ? { ...x, propellantFraction: left } : x)) } });
    expect(s.staging.stages[nextStage]!.actionKinds).not.toContain('shutdownEngines');
    expect(wastedTank(burning(0.8))).toBeCloseTo(0.8);
    expect(wastedTank(burning(0.01))).toBeNull();
  });

  it('a player who has put the guide away stages with one press', async () => {
    const page = await Page.open(defs, 'fleet-azimuth-pathfinder', { storage: memory({ [GUIDE_PREFS_KEY]: 'hidden' }) });
    page.liftOff(15);
    page.frame(['stage']);
    page.run(0.5);
    expect(page.snapshot.staging.nextStage).toBe(2);
  });
});

describe('the autopilot from the cockpit keys', () => {
  it('flies when asked, says what it does, and gives the ship back to any flight key with the lever where it was', async () => {
    const page = await Page.open(defs, 'fleet-azimuth-pathfinder');
    page.run(1);
    expect(page.assist.autopilot).toMatchObject({ on: false });
    page.frame(['ui:autopilot']);
    page.run(20);
    expect(page.assist.autopilot).toMatchObject({ on: true });
    expect(page.assist.card?.text).toContain('Next:');
    expect(page.snapshot.readouts.altitudeAsl).toBeGreaterThan(200);
    page.frame(['sas:stability']);
    expect(page.assist.autopilot).toMatchObject({ on: false });
    page.run(1);
    expect(page.snapshot.readouts.throttle).toBeGreaterThan(0.9);
  });

  it('asked for while the camera still flies to the pad, it has the ship as soon as the player does', async () => {
    const page = await Page.open(defs, 'fleet-azimuth-pathfinder');
    page.frame([], {}, false);
    page.assist.autopilotOnBoard();
    page.frame([], {}, false);
    expect(page.assist.autopilot).toBeNull();
    page.frame();
    expect(page.assist.autopilot).toMatchObject({ on: true });
    page.run(20);
    expect(page.snapshot.readouts.altitudeAsl).toBeGreaterThan(200);
  });

  it('a hold it refuses because the air is thick takes nothing from the autopilot', async () => {
    const page = await Page.open(defs, 'fleet-solstice-kestrel');
    page.run(1);
    page.frame(['ui:autopilot']);
    page.run(60);
    page.frame(['sas:normal']);
    page.run(1);
    expect(page.notes.at(-1)).toMatch(/would break/);
    expect(page.assist.autopilot).toMatchObject({ on: true });
  });

  it('the stick takes the ship back in the same frame', async () => {
    const page = await Page.open(defs, 'fleet-azimuth-pathfinder');
    page.run(1);
    page.frame(['ui:autopilot']);
    page.run(20);
    page.frame([], { yaw: 1 });
    expect(page.assist.autopilot).toMatchObject({ on: false });
    expect(page.session.peek().appliedControls.yaw).toBeGreaterThan(0);
  });
});

describe('the autopilot with a target selected', () => {
  /** On the pad with a station selected, in an orbit that passes over the pad `wait` s from now. */
  async function before(wait: number): Promise<Page> {
    const page = await Page.open(defs, 'fleet-azimuth-pathfinder');
    const { session } = page;
    const { bodies, vessels } = page.snapshot;
    const ship = vessels[0]!;
    const body = bodies.find((b) => b.id === ship.bodyId)!;
    const pole = quat.rotate(body.qFixedToRoot, { x: 0, y: 0, z: 1 });
    const there = quat.rotate(quat.fromAxisAngle(pole, v3.dot(body.spinRoot, pole) * wait), ship.r);
    const r = v3.scale(v3.normalize(there), v3.len(ship.r) + 400_000);
    const station = { ...ship, id: 'station', situation: 'orbiting' as const, r, v: v3.scale(v3.normalize(v3.cross(planeOver(there, pole, 51.6 * DEG), r)), 7670) };
    // (It is there for the pilot's eyes only: what it is does not matter to the climb.)
    const seen = (s: SimSnapshot): SimSnapshot => ({ ...s, vessels: [...s.vessels, station], readouts: { ...s.readouts, target: { ref: { kind: 'vessel', id: station.id }, name: 'Station' } as SimSnapshot['readouts']['target'] } });
    const [peek, snapshot] = [session.peek.bind(session), session.snapshot.bind(session)];
    Object.assign(session, { peek: () => seen(peek()), snapshot: () => seen(snapshot()) });
    page.run(1);
    return page;
  }

  it('hours from the window it lifts off at once, and says that it does not go into that plane and when a launch would', async () => {
    const page = await before(6 * 3600);
    page.frame(['ui:autopilot']);
    page.run(15);
    expect(page.notes.at(-1)).toMatch(/does not end in the plane of the orbit of Station: this pad passes under it in \d+:\d\d:\d\d/);
    expect(page.snapshot.readouts.altitudeAsl).toBeGreaterThan(100);
  });

  it('shortly before the window it waits for it, with the time that is left on the card, and then goes', async () => {
    const page = await before(240);
    page.frame(['ui:autopilot']);
    page.run(20);
    expect(page.ship!.situation).toBe('prelaunch');
    expect(page.assist.card).toMatchObject({ title: 'Waiting for the launch window', text: expect.stringMatching(/^Lift-off in 3:\d\d, when the pad passes under the orbit of Station/), key: { verb: 'Press', caps: ['Space'] } });
    expect(page.until((p) => p.ship!.situation === 'flying', 280)).toBe(true);
    expect(page.assist.autopilot).toMatchObject({ on: true });
  });

  it('does not wait for a window that opens after its time on the pad, as the server states it of a ship boarded again', async () => {
    const page = await before(240);
    const said = { vesselId: page.ship!.id, padUntilTick: Math.round((page.snapshot.simUt + 100) * TICKS_PER_SECOND) } as ShipRecord;
    Object.assign(page.session.stores.ships, { get: () => [said] });
    page.frame(['ui:autopilot']);
    page.run(15);
    expect(page.snapshot.readouts.altitudeAsl).toBeGreaterThan(100);
  });

  it('while it waits the stage key sends it off at once, and it still flies', async () => {
    const page = await before(240);
    page.frame(['ui:autopilot']);
    page.run(5);
    page.frame(['stage']);
    page.run(15);
    expect(page.assist.autopilot).toMatchObject({ on: true });
    expect(page.snapshot.readouts.altitudeAsl).toBeGreaterThan(100);
  });
});

describe('in orbit', () => {
  const key = (a: GoalAction): string => a;
  it('a crewed ferry can come home, meet somebody and dock', async () => {
    const page = await Page.open(defs, 'fleet-kestrel-entry');
    const goals = nextGoals(defs, page.snapshot, key);
    expect(goals.map((g) => g.id)).toEqual(['home', 'meet', 'moon']);
    expect(goals[0]!.steps.flatMap((s) => s.keys)).toContain('sas:retrograde');
    expect(goals[1]!.steps.at(-1)!.text).toMatch(/dock/);
  });

  it('the way home shows the key of the engine when the nose is where the burn is to go, and not before', async () => {
    const page = await Page.open(defs, 'fleet-kestrel-entry');
    page.frame(['sas:prograde']);
    page.run(60);
    const keys = (): readonly string[] => nextGoals(defs, page.snapshot, key)[0]!.steps.flatMap((s) => s.keys);
    page.frame(['sas:retrograde']);
    page.run(0.5);
    expect(keys()).not.toContain('throttleFull');
    page.run(60);
    expect(keys()).toContain('throttleFull');
  });

  it('the way home waits for the highest point of the path, but not for one that the ship leaves for elsewhere before', async () => {
    const page = await Page.open(defs, 'fleet-kestrel-entry');
    page.run(1);
    const s = page.snapshot, ship = page.ship!, body = defs.bodies[ship.bodyId]!;
    const low = v3.len(ship.r), high = 1.2e9, a = (low + high) / 2;
    const vessels = s.vessels.map((v) => (v === ship ? { ...v, v: v3.scale(v3.normalize(ship.v), Math.sqrt(body.mu * (2 / low - 1 / a))) } : v));
    const timeToApoapsis = Math.PI * Math.sqrt(a ** 3 / body.mu);
    const readouts = { ...s.readouts, apoapsisAltitude: high - body.radius, timeToApoapsis, periapsisAltitude: low - body.radius };
    const first = (end: Partial<Patch>): string => nextGoals(defs, { ...s, vessels, readouts, patches: { ...s.patches, current: [{ ...s.patches.current[0]!, tStart: s.simUt, ...end }] } }, key)[0]!.steps.map((x) => x.text).join(' ');
    expect(first({ endReason: 'closed', tEnd: s.simUt + 2 * timeToApoapsis })).toMatch(/highest point of your path/);
    for (const endReason of ['soiExit', 'soiEnter'] as const) expect(first({ endReason, tEnd: s.simUt + 0.4 * timeToApoapsis }), endReason).not.toMatch(/highest point/);
  });

  it('the way home names the key of the thrusters only while they are off', async () => {
    const page = await Page.open(defs, 'fleet-kestrel-entry');
    page.run(1);
    const home = (): readonly string[] => page.assist.card!.goals.find((g) => g.id === 'home')!.steps.flatMap((s) => s.keys);
    const { rcsEnabled } = page.snapshot.readouts;
    expect(home().includes('R')).toBe(!rcsEnabled);
    page.frame(['toggleRcs']);
    page.run(0.5);
    expect(home().includes('R')).toBe(rcsEnabled);
  });

  it('a phone is told all of it without a key or a click', async () => {
    const called = calledIn(joinScheme(defs.schemes!['rocket']!, defs.schemes!['common']!));
    let told = 0;
    for (const scenario of Object.keys(defs.scenarios)) {
      const page = await Page.open(defs, scenario);
      page.run(1);
      const goals = nextGoals(defs, page.snapshot, () => null);
      told += goals.length;
      const card = cardForThumbs({ tone: 'done', heading: '', stages: [], stage: 0, title: '', text: '', key: null, progress: null, goals }, called);
      for (const g of card.goals) for (const said of [g.title, ...g.steps.map((x) => x.text)]) expect(said, `${scenario}, ${g.id}`).not.toMatch(KEYS);
    }
    expect(told).toBeGreaterThan(50);
  });

  it('a probe is told which ship comes home and docks', async () => {
    const page = await Page.open(defs, 'fleet-azimuth-pathfinder');
    const second = secondShip(defs)!;
    expect(second.id).toBe('solstice-kestrel');
    const goals = nextGoals(defs, page.snapshot, key);
    expect(goals[0]!.steps[0]!.text).toContain(second.title);
    expect(goals[1]!.steps.at(-1)!.text).toContain(second.title);
  });

  it('the trip to the moon costs what everybody knows it costs', () => {
    expect(transferDeltaV(3.986e14, 6.571e6, 3.844e8)).toBeCloseTo(3130, -2);
    expect(captureDeltaV(3.986e14, 6.571e6, 3.844e8, { mu: 4.903e12, radius: 1.7374e6 })).toBeCloseTo(820, -2);
  });
});

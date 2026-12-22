/**
 * What the page does for the pilot in the seat: the SAS on at hand-over, the guide's card in the player's own keys, a
 * full tank not dropped by one stray press, the autopilot's button, and what is offered in orbit.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { createFlightAssist, GUIDE_PREFS_KEY, type FlightAssist } from '@/app/assist';
import { nextGoals, secondShip, transferDeltaV } from '@/app/goals';
import type { AxisAction, ButtonAction } from '@/core/contracts/controls';
import type { DefLibrary } from '@/core/contracts/defs';
import type { SimSnapshot } from '@/core/contracts/sim';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { createFlightController, DEFAULT_BINDINGS, type Binding, type FlightInputFrame, type UiAction } from '@/input';
import { FlightLossWatch } from '@/pilot/flightLoss';
import { createSession } from '@/session';
import { fleetTerrain } from '../fleet/flights';

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadDefs(fsDefSource('data/defs'));
});

const memory = (kept: Record<string, string> = {}): Pick<Storage, 'getItem' | 'setItem'> & { kept: Record<string, string> } => ({
  kept,
  getItem: (k) => kept[k] ?? null,
  setItem: (k, v) => void (kept[k] = v),
});

const NO_AXES: Record<AxisAction, number> = { pitch: 0, yaw: 0, roll: 0, translateX: 0, translateY: 0, translateZ: 0, throttleRate: 0, cameraYaw: 0, cameraPitch: 0, cameraZoom: 0 };

/** The page's frame loop as far as the assist is in it. */
class Page {
  readonly notes: string[] = [];
  private readonly loss = new FlightLossWatch();
  readonly assist: FlightAssist;
  readonly controller = createFlightController({ notify: (m) => this.notes.push(m) });
  snapshot: SimSnapshot;

  private constructor(readonly session: ReturnType<typeof createSession>, storage: ReturnType<typeof memory>, bindings: readonly Binding[]) {
    this.assist = createFlightAssist({ defs, session, bindings, storage, notify: (m) => this.notes.push(m), damage: () => this.loss.damage, setThrottle: (v) => this.controller.setThrottle(v) });
    this.snapshot = session.snapshot();
  }

  static async open(scenario: string, storage = memory(), bindings: readonly Binding[] = DEFAULT_BINDINGS): Promise<Page> {
    const session = createSession(defs, scenario, { terrain: fleetTerrain(defs) });
    await session.ready;
    return new Page(session, storage, bindings);
  }

  frame(press: readonly (ButtonAction | UiAction)[] = [], axes: Partial<Record<AxisAction, number>> = {}, flying = true): void {
    const ui = press.filter((a): a is UiAction => a.startsWith('ui:'));
    const pressed = press.filter((a): a is ButtonAction => !a.startsWith('ui:'));
    const f = { axes: { ...NO_AXES, ...axes }, pressed: new Set(pressed), ui: new Set(ui), pointer: { x: 0, y: 0, dx: 0, dy: 0, wheel: 0, buttons: 0, overUi: false }, keyboardLocked: false } as unknown as FlightInputFrame;
    if (flying) {
      const controls = this.controller.update(this.assist.input(f, this.snapshot), this.snapshot, this.session.commands, 1 / 60, { view: 'external', pointerCaptured: false });
      if (!this.assist.takes(controls)) this.session.setControls(controls);
    }
    this.session.advance(1 / 60, this.assist.onControlTick);
    this.snapshot = this.session.snapshot();
    this.loss.update(this.snapshot);
    this.assist.update(this.snapshot, 1 / 60, flying);
  }

  run(seconds: number): void {
    for (let i = 0; i < seconds * 60; i++) this.frame();
  }

  /** From the pad into the air at full power. */
  liftOff(seconds: number): void {
    this.run(0.5);
    this.frame(['throttleFull']);
    this.run(0.5);
    this.frame(['stage']);
    this.run(seconds);
  }
}

describe('hand-over on the pad', () => {
  for (const vehicle of ['azimuth-pathfinder', 'solstice-kestrel', 'solstice-atoll', 'solstice-pelican', 'meridian-albatross', 'meridian-egret', 'meridian-pelican-heavy']) {
    it(`${vehicle} stands with its SAS on, holding still`, async () => {
      const page = await Page.open(`fleet-${vehicle}`);
      expect(page.snapshot.readouts.sasEnabled).toBe(false);
      page.run(1);
      expect(page.snapshot.readouts).toMatchObject({ sasEnabled: true, sasMode: 'stability' });
      expect(page.assist.card).toMatchObject({ title: 'Open the throttle' });
    });
  }

  it('the stick is gentle for whoever follows the guide, and is left alone for whoever put it away', async () => {
    const guided = await Page.open('fleet-azimuth-pathfinder');
    guided.run(1);
    expect(guided.snapshot.readouts.fineControl).toBe(true);
    const alone = await Page.open('fleet-azimuth-pathfinder', memory({ [GUIDE_PREFS_KEY]: 'hidden' }));
    alone.run(1);
    expect(alone.snapshot.readouts).toMatchObject({ sasEnabled: true, fineControl: false });
  });

  it('a player who switches it off has it off', async () => {
    const page = await Page.open('fleet-azimuth-pathfinder');
    page.run(1);
    page.frame(['toggleSas']);
    page.run(3);
    expect(page.snapshot.readouts.sasEnabled).toBe(false);
  });
});

describe('the guide card', () => {
  it('names the key the player has bound, and moves on when the ship has done it', async () => {
    const mine = DEFAULT_BINDINGS.map((b): Binding => (b.kind === 'button' && b.action === 'throttleFull' ? { ...b, code: 'Insert' } : b));
    const page = await Page.open('fleet-azimuth-pathfinder', memory(), mine);
    page.run(1);
    expect(page.assist.card).toMatchObject({ tone: 'do', key: { verb: 'Press', caps: ['Insert'] } });
    page.frame(['throttleFull']);
    page.run(0.5);
    expect(page.assist.card).toMatchObject({ key: { verb: 'Press', caps: ['Space'] } });
  });

  it('hidden once it stays hidden on the next visit, and the key brings it back', async () => {
    const storage = memory();
    const first = await Page.open('fleet-azimuth-pathfinder', storage);
    first.run(1);
    expect(first.assist.card).not.toBeNull();
    first.frame(['ui:guide']);
    first.run(0.2);
    expect(first.assist.card).toBeNull();
    expect(storage.kept[GUIDE_PREFS_KEY]).toBeDefined();

    const next = await Page.open('fleet-azimuth-pathfinder', storage);
    next.run(1);
    expect(next.assist.card).toBeNull();
    next.frame(['ui:guide']);
    next.run(0.2);
    expect(next.assist.card).not.toBeNull();
  });

  it('is not there in the menu', async () => {
    const page = await Page.open('fleet-azimuth-pathfinder');
    page.run(1);
    page.frame([], {}, false);
    expect(page.assist.card).toBeNull();
    expect(page.assist.autopilot).toBeNull();
  });

  it('holds back one press that would drop a full tank, and takes the second', async () => {
    const page = await Page.open('fleet-azimuth-pathfinder');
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
    const page = await Page.open('fleet-azimuth-pathfinder');
    page.liftOff(30);
    expect(page.assist.card?.again).toBeFalsy();
    const { snapshot: s } = page;
    const dry = (after: number, thrust: number): SimSnapshot => ({
      ...s,
      simUt: s.simUt + after,
      readouts: { ...s.readouts, thrust },
      staging: { ...s.staging, nextStage: s.staging.stages.length, stages: s.staging.stages.map((x) => ({ ...x, deltaVVac: 0 })) },
      vessels: s.vessels.map((v) => ({ ...v, parts: v.parts.map((p) => ({ ...p, modules: p.modules.map((m) => (m.type === 'engine' ? { ...m, thrust: 0 } : m)) })) })),
    });
    page.assist.update(dry(0, 0), 1, true);
    for (const [after, thrust] of [[60, 0], [61, 200], [62, 0]] as const) {
      page.assist.update(dry(after, thrust), 1, true);
      expect(page.assist.card).toMatchObject({ title: 'Out of fuel', tone: 'warn', again: true, key: null });
    }
  });

  it('tells a player whose ship came apart so, with the cause, and offers the launch again while the wreck still falls', async () => {
    const page = await Page.open('fleet-azimuth-pathfinder');
    page.liftOff(40);
    for (let i = 0; i < 60 * 30 && !page.assist.card?.again; i++) page.frame([], { yaw: 1 });
    expect(page.snapshot.mission.failed).toBe(false);
    expect(page.assist.card).toMatchObject({ tone: 'warn', again: true, text: expect.stringMatching(/^Broke up: aerodynamic load.*cannot reach orbit\.$/), key: null });
    expect(page.assist.autopilot).toBeNull();
  });

  it('a player who has put the guide away stages with one press', async () => {
    const page = await Page.open('fleet-azimuth-pathfinder', memory({ [GUIDE_PREFS_KEY]: 'hidden' }));
    page.liftOff(15);
    page.frame(['stage']);
    page.run(0.5);
    expect(page.snapshot.staging.nextStage).toBe(2);
  });
});

describe('the autopilot from the cockpit keys', () => {
  it('flies when asked, says what it does, and gives the ship back to any flight key with the lever where it was', async () => {
    const page = await Page.open('fleet-azimuth-pathfinder');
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
    const page = await Page.open('fleet-azimuth-pathfinder');
    page.frame([], {}, false);
    page.assist.autopilotOnBoard();
    page.frame([], {}, false);
    expect(page.assist.autopilot).toBeNull();
    page.frame();
    expect(page.assist.autopilot).toMatchObject({ on: true });
    page.run(20);
    expect(page.snapshot.readouts.altitudeAsl).toBeGreaterThan(200);
  });

  it('the stick takes the ship back in the same frame', async () => {
    const page = await Page.open('fleet-azimuth-pathfinder');
    page.run(1);
    page.frame(['ui:autopilot']);
    page.run(20);
    page.frame([], { yaw: 1 });
    expect(page.assist.autopilot).toMatchObject({ on: false });
    expect(page.session.peek().appliedControls.yaw).toBeGreaterThan(0);
  });
});

describe('in orbit', () => {
  const key = (a: ButtonAction): string => a;
  it('a crewed ferry can come home, meet somebody and dock', async () => {
    const page = await Page.open('fleet-solstice-kestrel');
    const goals = nextGoals(defs, page.snapshot, key);
    expect(goals.map((g) => g.id)).toEqual(['home', 'meet', 'moon']);
    expect(goals[0]!.steps.flatMap((s) => s.keys)).toEqual(expect.arrayContaining(['sas:retrograde', 'stage']));
    expect(goals[1]!.steps.at(-1)!.text).toMatch(/dock/);
  });

  it('a probe is told which ship comes home and docks', async () => {
    const page = await Page.open('fleet-azimuth-pathfinder');
    const second = secondShip(defs)!;
    expect(second.id).toBe('solstice-kestrel');
    const goals = nextGoals(defs, page.snapshot, key);
    expect(goals[0]!.steps[0]!.text).toContain(second.title);
    expect(goals[1]!.steps.at(-1)!.text).toContain(second.title);
  });

  it('the trip to the moon costs what everybody knows it costs', () => {
    expect(transferDeltaV(3.986e14, 6.571e6, 3.844e8)).toBeCloseTo(3130, -2);
  });
});

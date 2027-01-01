/** A page of the shared universe without a browser, for tests of goals: its own link, picker and card, over the product's gateway and shard on a virtual clock. */
import { expect } from 'vitest';
import { createFlightSwitch, type FlightSwitch } from '@/app/flightSwitch';
import type { GameFrame, GameScene } from '@/app/gamePart';
import { createGoalDesk, type GoalDesk } from '@/app/goalDesk';
import { createUniverseLink, type UniverseLink } from '@/app/universeLink';
import { memoryStorage, type IdentityStorage } from '@/client/identity';
import { NEUTRAL_CONTROLS, type ControlInputs } from '@/core/contracts/controls';
import type { GoalRecord } from '@/core/contracts/plan';
import type { LocalUniverse } from '@/core/contracts/session';
import { createLocalSession } from '@/session';
import type { Planner } from '../../../server/shard/agents';
import { type PageLine, rigPlatform } from '../../net/client/harness/page';
import { ShardRig } from '../../net/client/harness/shard';
import { library, World } from '../../net/client/harness/world';
import { openPage, type Box, type HeadlessPage } from '../../support/headlessPage';
import { AccountService } from '../client/accountService';
import { flatTerrain } from '../session/fixtures';

const SCENARIO = 'qa-leo';
const STEP = 1 / 30;

export let world: World<ShardRig>;
let service: AccountService;
let storage: IdentityStorage;
let browser: Browser | null = null;
/** What the next page opened has to its server; null: nothing between them. */
let line: PageLine | null = null;
export const farAway = (rttMs: number): void => void (line = { rttMs, bytesPerMs: 1000 });

/** One page of the player's browser, from its opening to its being shut. */
export class Browser {
  readonly page: HeadlessPage = openPage('', { width: 390, height: 844 });
  readonly link: UniverseLink;
  readonly notes: string[] = [];
  /** What the player's hands hold. */
  hold: ControlInputs = { ...NEUTRAL_CONTROLS };
  private readonly home = createLocalSession(world.defs, SCENARIO, { terrain: flatTerrain(world.defs) }) as LocalUniverse;
  private readonly sim: FlightSwitch = createFlightSwitch(this.home);
  readonly desk: GoalDesk;
  private readonly card = document.createElement('div') as unknown as Box;

  constructor() {
    const { defs } = world;
    this.link = createUniverseLink({ defs: { hash: world.server.defsHash, rules: defs.rules ?? {} }, platform: rigPlatform(world, service, line, storage), reportError: (m) => expect.unreachable(m), onFlightEnd: () => undefined });
    void this.link.flightReady({ defs, terrain: flatTerrain(defs), ground: { sets: [], bakeOf: () => Promise.resolve(null) } });
    const scene = {
      deps: { defs, canvas: this.page.canvas, uiRoot: this.page.uiRoot, settings: { pilot: null, pilotWarp: true }, reportError: (m: string) => expect.unreachable(m) },
      link: this.link,
      home: this.home,
      sim: this.sim,
      terrain: flatTerrain(defs),
      input: { bindings: {} },
      embodiment: { controller: { setThrottle: (to: number) => void (this.hold = { ...this.hold, throttle: to }) }, assist: null, pointed: { took: false } },
      hud: { bindings: {}, words: (said: string) => said, card: (root: unknown) => void this.card.append(root as Box), hud: { root: this.page.uiRoot, phone: { boxes: null } } },
      snapshot: () => this.sim.snapshot(),
      notify: (m: string) => void this.notes.push(m),
    };
    this.page.uiRoot.append(this.card);
    this.desk = createGoalDesk(scene as unknown as GameScene);
  }

  /** Time passes, with the frames the game makes of it, until `done`; false when it did not come. (Keys are made outside the virtual clock: it may take a second of the real one.) */
  async runs(seconds: number, done?: () => boolean): Promise<boolean> {
    const real = process.hrtime.bigint() + (done ? 5_000_000_000n : 0n);
    for (let t = 0; t < seconds || process.hrtime.bigint() < real; t += STEP) {
      if (done?.()) return true;
      await world.run(STEP);
      await this.page.frames(1, STEP * 1000);
      const f = { now: world.scheduler.now(), realDt: STEP, menuCamera: null, inMenu: false, held: false, input: { pressed: new Set(), pointer: {} } } as unknown as GameFrame;
      this.link.advance(STEP);
      this.desk.input(f);
      this.sim.setControls(this.desk.hands(this.hold));
      this.sim.advance(STEP);
      this.desk.frame(f);
    }
    return done?.() ?? true;
  }

  /** The player takes their seat in the ship, as the menu does it. */
  async sits(vesselId: string): Promise<void> {
    expect(await this.runs(5, () => this.link.session !== null && this.link.stores.link.get().state === 'online')).toBe(true);
    let seat: unknown = null;
    void this.link.universe.attach(vesselId).then((r) => (seat = r));
    await this.runs(5, () => seat !== null);
    expect(seat, JSON.stringify(seat)).toMatchObject({ ok: true });
    this.link.fly({ vesselId, name: 'Kite' });
    expect(await this.runs(10, () => this.link.seatedIn(vesselId) !== null)).toBe(true);
    const { session } = this.link;
    this.sim.use(session!);
    this.link.shown(session);
    expect(await this.runs(10, () => this.desk.goals?.button != null)).toBe(true);
  }

  sees(selector: string): string {
    for (let e: Box | null = this.page.uiRoot.querySelector(selector); e; e = e.parentNode) if (e.hidden) return '';
    return this.page.uiRoot.querySelector(selector)?.written() ?? '';
  }
  async reads(selector: string, words: string | RegExp, seconds = 20): Promise<void> {
    await this.runs(seconds, () => (typeof words === 'string' ? this.sees(selector).includes(words) : words.test(this.sees(selector))));
    expect(this.sees(selector)).toMatch(words);
  }
  async taps(selector: string): Promise<void> {
    expect(this.sees(selector), `${selector} can be pressed`).not.toBe('');
    this.page.uiRoot.querySelector(selector)!.click();
    await this.runs(0.1);
  }
  /** The round button. (Pressed again at once it would have been pressed once.) */
  async auto(): Promise<void> {
    await this.runs(0.7);
    this.desk.goals!.press();
    await this.runs(0.1);
  }
  /** The line to the server breaks, for so long, s, and whatever `happens` meanwhile: both go on. */
  async isCutOff(seconds: number, happens?: () => Promise<void>): Promise<void> {
    world.server.reachable = false;
    for (const socket of (world.server as unknown as { open: Set<{ terminate(): void }> }).open) socket.terminate();
    await happens?.();
    await this.runs(seconds);
    world.server.reachable = true;
    expect(await this.runs(20, () => this.link.stores.link.get().state === 'online')).toBe(true);
  }
  get throttle(): number {
    return this.sim.snapshot().appliedControls.throttle;
  }

  shut(): void {
    this.desk.stop?.();
    this.link.dispose();
    this.home.dispose();
    this.page.close();
  }
}

export const PANEL = '.goal-panel';
export const CARD = '.gstep';
export const LIST = '[data-testid="goal-list"]';
export const on = (id: string): string => `[data-focus="goal-${id}"]`;
export const act = (id: string): string => `.gstep [data-act="${id}"]`;
export const ORBIT = on('row body earth orbit');
export const callOff = (b: Browser): string => on(`given ${b.link.orders.goals.get()[0]!.id}`);
/** The highest and the lowest point, typed. */
export async function heights(b: Browser, km: number): Promise<void> {
  const [low, high] = b.page.uiRoot.querySelectorAll('[data-row="body earth orbit"] input');
  for (const field of [high, low]) {
    (field as unknown as { value: string }).value = String(km);
    b.page.send(field!, 'change');
    await b.runs(0.1);
  }
}

/** A server that nobody has played on yet. */
export async function begins(): Promise<void> {
  line = null;
  service = new AccountService();
  storage = memoryStorage();
  world = await World.on({ scenario: SCENARIO, defs: await library() }, (context) => new ShardRig(context, service.accounts));
  await world.server.start();
}
/** The page is shut, and nothing of it runs on. */
export function shuts(): void {
  browser?.shut();
  browser = null;
}
/** A new page of the same browser. */
export const opens = (): Browser => (browser = new Browser());

/** The player has an account and sits in a ship of theirs in orbit, with so much of what its tanks hold; `ahead`: in a small one, with another that far in front of it, m. */
export async function aboard({ fuel = 1, ahead }: { fuel?: number; ahead?: number } = {}): Promise<{ b: Browser; vesselId: string; other: string }> {
  const b = opens();
  expect(await b.runs(5, () => b.link.stores.link.get().state === 'online')).toBe(true);
  const made = b.link.identity.create('heron-1');
  await b.runs(5, () => b.link.identity.callsign() !== null);
  await made;
  const own = service.tables.account[0]!.id;
  if (ahead !== undefined) {
    const { radius } = world.defs.bodies['earth']!;
    const orbit = (metres: number) => ({ bodyId: 'earth', periapsisAltitude: 400e3, apoapsisAltitude: 400e3, inclinationDeg: 20, lanDeg: 0, argPeDeg: 0, trueAnomalyDeg: ((metres / (radius + 400e3)) * 180) / Math.PI });
    const ship = { vehicleId: 'solstice-kestrel', stagesAlreadyFired: 3 };
    const { made } = await world.server.seed({ form: 'vehicles', orbit: orbit(0), crafts: [{ ...ship, ownerId: own, name: 'Kite' }] }, { form: 'vehicles', orbit: orbit(ahead), crafts: [{ ...ship, ownerId: 'mira', name: 'Heron' }] });
    const [mine, other] = made.map((m) => (m.ok ? m.vesselId : expect.unreachable(m.error)));
    await b.sits(mine!);
    return { b, vesselId: mine!, other: other! };
  }
  const { vesselId, vessel } = await world.server.addScenarioCraft(SCENARIO, own, { seated: false });
  for (const part of vessel.parts) part.def.resources?.forEach((_, i) => (part.resources[i]! *= fuel));
  await b.sits(vesselId);
  return { b, vesselId, other: '' };
}

/** The page is loaded anew, and its player sits in their ship again. */
export async function loadsAnew(vesselId: string): Promise<Browser> {
  shuts();
  await world.run(1);
  const b = opens();
  await b.sits(vesselId);
  return b;
}

/** What the server's own pilot is at. (A test's look into the shard.) */
const house = (): { runs: Map<string, { record: GoalRecord }>; pilot: { plan: Planner }; turnFor(): boolean } => (world.server.core as unknown as { house: ReturnType<typeof house> }).house;
export const kept = (): GoalRecord[] => [...house().runs.values()].map((r) => r.record);

/** From now on every way takes the server so long, s. */
export function takesSeconds(seconds: number): void {
  const { pilot } = house();
  const { plan } = pilot;
  pilot.plan = (from, turn) => new Promise((resolve) => void world.scheduler.setTimer(seconds * 1000, () => resolve(plan(from, turn))));
}

/** Others fly as many goals as the server has room for, until what comes back is called. */
export function noTurns(): () => void {
  const h = house();
  const { turnFor } = h;
  h.turnFor = () => false;
  return () => void (h.turnFor = turnFor);
}

/** From now on every way takes the server as long as the test wants: until what comes back is called. */
export function takesLong(): () => Promise<void> {
  const { pilot } = house();
  const { plan } = pilot;
  const waiting: (() => void)[] = [];
  pilot.plan = (from, turn) => new Promise((resolve) => void waiting.push(() => resolve(plan(from, turn))));
  return async () => {
    for (const go of waiting.splice(0)) go();
    await browser!.runs(1);
  };
}

/** An orbit is picked, and its plan is on the page. */
export async function picks(b: Browser, km: number): Promise<void> {
  await b.auto();
  await heights(b, km);
  await b.taps(ORBIT);
}
